// A sink that stores snapshots, pages and file records in OpenSearch, and the bytes of files and pages in a bucket.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { z } from 'zod';
import type { Bucket } from './bucket.ts';
import type { PageRecord, Sink, Snapshot, SnapshotSummary } from './sink.ts';

/** The options of `createOpenSearchSink()`. */
export type OpenSearchSinkOptions = {
	/** The URI of the OpenSearch instance. Nais sets it as `OPEN_SEARCH_URI`. */
	url: string;
	/** The username for basic authentication. Nais sets it as `OPEN_SEARCH_USERNAME`. */
	username: string;
	/** The password for basic authentication. Nais sets it as `OPEN_SEARCH_PASSWORD`. */
	password: string;
	/** Where the bytes of the files, and of the pages as they were served, are stored */
	bucket: Bucket;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default 20_000
	 * How long to wait for OpenSearch to answer, in milliseconds
	 */
	timeout?: number;
	/**
	 * @default ''
	 * Written before the name of each of the four indices: with `'test-'`, the pages are stored in
	 * `test-ingestion-pages-v1`. A test run can then store in indices of its own, next to the ones the app uses.
	 */
	indexPrefix?: string;
};

/** The index with one document for each page: the summary of its latest snapshot. The id of a document is the page key. */
export const PAGES_INDEX = 'ingestion-pages-v1';
/** The index with one document for each snapshot. The id of a document is `<page key>:<number>`. */
export const SNAPSHOTS_INDEX = 'ingestion-snapshots-v1';
/** The index with one document for each stored file: its record. The id of a document is the file id. */
export const FILES_INDEX = 'ingestion-files-v1';
/** The index with the document `sweep`, which has the time a full sweep was last requested. */
export const STATE_INDEX = 'ingestion-state-v1';

// How many pages `listPages()` asks for in each request
const PAGES_PER_REQUEST = 1000;

// The fields that OpenSearch indexes in each index. The indices are made with `dynamic: false`: a field that is not
// listed here is stored with the document, and can be read from it, but can't be searched or sorted on.
//
// The sink makes an index only when it doesn't exist, so a field that is added here is not indexed in an index that
// exists. To index it there, add the field with `PUT /<index>/_mapping`, and then index the documents again with
// `POST /<index>/_update_by_query`.
//
// On 2026-12-04, three things were added for the viewer: the copy `norwegian` of `title` and `text`, `version.id` and
// `links.href`. An index that was made before that day has none of them.

// A full-text field that is indexed twice. The field itself has OpenSearch's standard analysis, which finds the exact
// word. Its copy, `<field>.norwegian`, has the analyzer `norwegian`, which removes the endings of Norwegian words: a
// search for `dagpenger` in `text.norwegian` also finds a page that has `dagpengene`. The analyzer also leaves out the
// most common Norwegian words, such as `er` and `ved`, so they can't be searched for in the copy.
//
// `norwegian` is made for bokmål, and OpenSearch has no analyzer for nynorsk. The copy has every page analyzed as
// bokmål, whatever its language. Its rules remove the usual endings of nynorsk too: `dagpengar` and `dagpengane` are
// indexed as `dagpenger` is. A page in another language is still found by its exact words, in the field itself.
const FULL_TEXT = { type: 'text', fields: { norwegian: { type: 'text', analyzer: 'norwegian' } } };

// The longest keyword that is indexed, in characters. OpenSearch rejects a whole document when one of its keywords is
// longer than 32 766 bytes. A character is at most 4 bytes, so a keyword of 8191 characters is under that. With this
// as the `ignore_above` of a field, a longer value is left out of the index, and the document is stored with it.
const LONGEST_INDEXED_KEYWORD = 8191;

const PAGE_PROPERTIES = {
	key: { type: 'keyword' },
	number: { type: 'integer' },
	status: { type: 'keyword' },
	capturedAt: { type: 'date' },
	checkedAt: { type: 'date' },
	lastSeenUrl: { type: 'keyword' },
	title: FULL_TEXT,
};

const SNAPSHOT_PROPERTIES = {
	key: { type: 'keyword' },
	number: { type: 'integer' },
	status: { type: 'keyword' },
	capturedAt: { type: 'date' },
	cause: { type: 'keyword' },
	url: { type: 'keyword' },
	location: { type: 'keyword' },
	hash: { type: 'keyword' },
	lang: { type: 'keyword' },
	title: FULL_TEXT,
	// The full text of the page
	text: FULL_TEXT,
	meta: {
		properties: {
			contentId: { type: 'keyword' },
			layer: { type: 'keyword' },
			type: { type: 'keyword' },
			articleType: { type: 'keyword' },
			path: { type: 'keyword' },
		},
	},
	// The name of the object in the bucket with the page as it was served, to find the snapshot of an object
	rawHtmlObject: { type: 'keyword' },
	// The files that the page links to, to find the pages that link to a file by the id or the URL of the file
	files: { properties: { id: { type: 'keyword' }, url: { type: 'keyword' } } },
	// The id of the version in XP that the snapshot was rendered from, to find the snapshots of a version: a link to
	// today's viewer of XP content has that id. Only a `page` snapshot from a source that fetches from XP has a version,
	// which is every `page` snapshot from the replay. A snapshot of a page that was fetched from the site has none.
	version: { properties: { id: { type: 'keyword' } } },
	// The URL of each link in the page, to find the pages that linked to a page. The URL is the whole URL of the link,
	// with its query string and its fragment: a link to `/aap#sok` on www.nav.no is `https://www.nav.no/aap#sok`, and a
	// search for `https://www.nav.no/aap` doesn't find it. A link to a place on the page itself has only the fragment,
	// such as `#hvem`. The URL of a link can be of any length, so a URL that is too long to be indexed is left out of
	// the index, and doesn't stop the snapshot from being stored.
	links: { properties: { href: { type: 'keyword', ignore_above: LONGEST_INDEXED_KEYWORD } } },
};

const FILE_PROPERTIES = {
	id: { type: 'keyword' },
	sha256: { type: 'keyword' },
	name: { type: 'keyword' },
	mediaType: { type: 'keyword' },
	size: { type: 'long' },
	url: { type: 'keyword' },
	storedAt: { type: 'date' },
};

const STATE_PROPERTIES = { requestedAt: { type: 'date' } };

const statusSchema = z.enum(['page', 'gone', 'redirect']);

// The document of a page in PAGES_INDEX
const pageSchema = z.object({
	key: z.string(),
	number: z.number(),
	status: statusSchema,
	capturedAt: z.string(),
	checkedAt: z.string(),
	lastSeenUrl: z.string(),
	hash: z.string().optional(),
	location: z.string().optional(),
	title: z.string().optional(),
});
type PageDocument = z.infer<typeof pageSchema>;

// The fields of a snapshot that the document of its page is made from
const snapshotFieldsSchema = z.object({
	key: z.string(),
	number: z.number(),
	status: statusSchema,
	capturedAt: z.string(),
	url: z.string(),
	hash: z.string().optional(),
	location: z.string().optional(),
	title: z.string().optional(),
});

const fileSchema = z.object({
	id: z.string(),
	sha256: z.string(),
	name: z.string(),
	mediaType: z.string().optional(),
	size: z.number(),
	url: z.string(),
	storedAt: z.string(),
});

// What OpenSearch answers when a document is read by its id. `_source` is the document as it was written.
const documentSchema = z.object({ _source: z.unknown() });

// Makes the schema of what OpenSearch answers to a search, for hits whose document matches `source`
const searchAnswerSchema = <Source extends z.ZodType>(source: Source) =>
	z.object({ hits: z.object({ hits: z.array(z.object({ _source: source, sort: z.array(z.unknown()).optional() })) }) });

const errorSchema = z.object({ error: z.object({ type: z.string() }) });

const sha256Of = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

/**
 * Turns a page key, a snapshot id or a file id into the id of a document. OpenSearch allows an id of at most 512
 * bytes, so a longer value is replaced by its SHA-256.
 *
 * @example
 * `documentId('baf59cae-6de9-48fb-b8fb-4d873a275112:no')` → `'baf59cae-6de9-48fb-b8fb-4d873a275112:no'`
 *
 * `documentId('https://www.nav.no/' + 'a'.repeat(600))` → `'sha256:3b96…'`, which is 71 characters
 */
const documentId = (value: string): string => (Buffer.byteLength(value) <= 512 ? value : `sha256:${sha256Of(value)}`);

// Returns the path of a document in the API of OpenSearch.
//
// `documentPath('ingestion-pages-v1', '_doc', 'path:/sok?ord=aap')` → `'/ingestion-pages-v1/_doc/path%3A%2Fsok%3Ford%3Daap'`
const documentPath = (index: string, endpoint: '_doc' | '_create' | '_update', id: string) =>
	`/${index}/${endpoint}/${encodeURIComponent(documentId(id))}`;

// Makes the document of a page from the fields of its latest snapshot.
//
// `{ key: 'baf59cae-…:no', number: 2, status: 'page', capturedAt: '2026-11-27T10:00:01.000Z', url: 'https://www.nav.no/aap', hash: '1:3dfa…', title: 'AAP' }`
// → `{ key: 'baf59cae-…:no', number: 2, status: 'page', capturedAt: '2026-11-27T10:00:01.000Z', checkedAt: '2026-11-27T10:00:01.000Z', lastSeenUrl: 'https://www.nav.no/aap', hash: '1:3dfa…', title: 'AAP' }`
const pageDocumentOf = (snapshot: z.infer<typeof snapshotFieldsSchema>): PageDocument => ({
	key: snapshot.key,
	number: snapshot.number,
	status: snapshot.status,
	capturedAt: snapshot.capturedAt,
	checkedAt: snapshot.capturedAt,
	lastSeenUrl: snapshot.url,
	...(snapshot.hash === undefined ? {} : { hash: snapshot.hash }),
	...(snapshot.location === undefined ? {} : { location: snapshot.location }),
	...(snapshot.title === undefined ? {} : { title: snapshot.title }),
});

/**
 * Makes a sink that stores in OpenSearch and in a bucket. This is the sink the app uses on Nais.
 *
 * ```
 * ingestion-pages-v1/<page key>               the summary of the latest snapshot of a page, and when it was last checked
 * ingestion-snapshots-v1/<page key>:<number>  a snapshot. `rawHtmlObject` is the name of the object with the page as
 *                                             it was served.
 * ingestion-files-v1/<file id>                the record of a file. `object` is the name of the object with its bytes.
 * ingestion-state-v1/sweep                    when a full sweep was last requested
 * ingestion-state-v1/stylesheet               the stylesheet for archived pages: the text of `src/archive.css`, as `css`
 * <bucket>/pages/<sha256>.html.gz             a page as it was served, gzipped, named by the SHA-256 of the gzipped bytes.
 *                                             Its custom metadata is the `key`, the `url` and the `capturedAt` of the
 *                                             snapshot.
 * <bucket>/files/<sha256>.<ext>               the bytes of a file, named by their SHA-256. Its custom metadata is the
 *                                             `id` and the `url` of the file.
 * ```
 *
 * It makes the four indices if they don't exist. `text` and `title` of a snapshot are indexed for full-text search,
 * and a second time as `text.norwegian` and `title.norwegian`, where a search for `dagpenger` also finds `dagpengene`.
 * With `indexPrefix`, the name of each index has the prefix before it, and the indices above are not used.
 *
 * An object in the bucket is found from OpenSearch: a file by `sha256` in `ingestion-files-v1`, and a page by
 * `rawHtmlObject` in `ingestion-snapshots-v1`. The pages that link to a file are found by `files.id` or `files.url` in
 * `ingestion-snapshots-v1`. The pages that linked to a page are found there by `links.href`, and the snapshots of a
 * version in XP by `version.id`. The custom metadata of an object identifies it without OpenSearch. The bucket stores
 * the same bytes once, so an object that two snapshots or two files share has the custom metadata of the one that was
 * stored first.
 *
 * It also stores the stylesheet, `src/archive.css`, each time it is made, which is each time the app starts. The
 * `html` of a snapshot has no styles in it. The viewer reads the stylesheet from the document `stylesheet`, and puts
 * it in the HTML document that it shows a snapshot in. Every archived page, old and new, is then shown with the
 * stylesheet of the version of the app that started last.
 *
 * The latest snapshot of a page is read from the document of the page by its id, and not found with a search. A read
 * by id returns what was last written. A search can miss a document that was written in the last second, and
 * `keyForUrl()` and `listPages()` are searches.
 *
 * A snapshot is written so that it is only stored if no document has its id. That is how `putSnapshot()` rejects a
 * snapshot with a number the page already has, when two pods capture the same page at the same time.
 *
 * @example
 * ```ts
 * const sink = await createOpenSearchSink({
 * 	url: process.env.OPEN_SEARCH_URI,
 * 	username: process.env.OPEN_SEARCH_USERNAME,
 * 	password: process.env.OPEN_SEARCH_PASSWORD,
 * 	bucket: createBucket({ name: 'navno-cms-archive-ingestion-prod' }),
 * });
 * await createIngester({ source, sink }).capture({ path: '/aap' });
 * ```
 *
 * @throws If OpenSearch can't be reached, can't make an index, or can't store the stylesheet
 */
export const createOpenSearchSink = async ({
	url,
	username,
	password,
	bucket,
	fetch = globalThis.fetch,
	timeout = 20_000,
	indexPrefix = '',
}: OpenSearchSinkOptions): Promise<Sink> => {
	const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
	// The names of the four indices this sink stores in
	const pagesIndex = indexPrefix + PAGES_INDEX;
	const snapshotsIndex = indexPrefix + SNAPSHOTS_INDEX;
	const filesIndex = indexPrefix + FILES_INDEX;
	const stateIndex = indexPrefix + STATE_INDEX;

	// Sends one request to OpenSearch, and returns the status and the JSON of the answer. Throws if the status is not
	// 2xx and not one of `alsoAccept`.
	//
	// `request('GET', '/ingestion-pages-v1/_doc/finnes-ikke', { alsoAccept: [404] })` → `{ status: 404, json: { found: false, … } }`
	const request = async (
		method: 'GET' | 'PUT' | 'POST',
		path: string,
		{ body, alsoAccept = [] }: { body?: unknown; alsoAccept?: number[] } = {}
	): Promise<{ status: number; json: unknown }> => {
		const response = await fetch(new URL(path, url), {
			method,
			headers: { authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: AbortSignal.timeout(timeout),
		});
		if (!response.ok && !alsoAccept.includes(response.status)) {
			throw new Error(`OpenSearch answered ${response.status} for ${method} ${path}`);
		}
		return { status: response.status, json: await response.json() };
	};

	// Makes an index with its field types, unless the index exists. OpenSearch answers 400 with the error type
	// `resource_already_exists_exception` for an index that exists.
	const createIndexIfMissing = async (index: string, properties: Record<string, unknown>) => {
		const { status, json } = await request('PUT', `/${index}`, {
			body: { mappings: { dynamic: false, properties } },
			alsoAccept: [400],
		});
		if (status !== 400) return;

		const errorType = errorSchema.safeParse(json).data?.error.type;
		if (errorType !== 'resource_already_exists_exception') {
			throw new Error(`OpenSearch could not make the index ${index}: ${errorType ?? 'unknown error'}`);
		}
	};

	await Promise.all([
		createIndexIfMissing(pagesIndex, PAGE_PROPERTIES),
		createIndexIfMissing(snapshotsIndex, SNAPSHOT_PROPERTIES),
		createIndexIfMissing(filesIndex, FILE_PROPERTIES),
		createIndexIfMissing(stateIndex, STATE_PROPERTIES),
	]);

	// Stores the stylesheet in place of the one that an earlier start of the app stored. `css` is not a field that
	// OpenSearch indexes: the document is only read by its id.
	const css = await readFile(new URL('../archive.css', import.meta.url), 'utf8');
	await request('PUT', documentPath(stateIndex, '_doc', 'stylesheet'), { body: { css } });

	// Reads a document by its id, and checks it against a schema. Undefined if there is no such document.
	const readDocument = async <Source extends z.ZodType>(
		index: string,
		id: string,
		schema: Source
	): Promise<z.output<Source> | undefined> => {
		const { status, json } = await request('GET', documentPath(index, '_doc', id), { alsoAccept: [404] });
		return status === 404 ? undefined : schema.parse(documentSchema.parse(json)._source);
	};

	const readPage = (key: string) => readDocument(pagesIndex, key, pageSchema);

	const writePage = async (page: PageDocument) => {
		await request('PUT', documentPath(pagesIndex, '_doc', page.key), { body: page });
	};

	// Writes the document of a page again from snapshot `number`, unless the document already describes that snapshot
	// or a later one.
	//
	// `putSnapshot()` writes the snapshot first and the document of the page second. Example: a pod stores snapshot 6
	// and is stopped before it writes the document of the page, which still has 5 as the number of the latest
	// snapshot. Every later capture would read 5, try to store number 6, and be rejected. `putSnapshot()` therefore
	// calls this when OpenSearch rejects a snapshot: the document of the page is written from snapshot 6, and the next
	// attempt reads 6.
	const bringPageUpToDate = async (key: string, number: number) => {
		const [snapshot, page] = await Promise.all([
			readDocument(snapshotsIndex, `${key}:${number}`, snapshotFieldsSchema),
			readPage(key),
		]);
		if (snapshot && (page?.number ?? 0) < number) await writePage(pageDocumentOf(snapshot));
	};

	return {
		latestSnapshot: async (key): Promise<SnapshotSummary | undefined> => {
			const page = await readPage(key);
			if (!page) return undefined;
			return {
				number: page.number,
				status: page.status,
				capturedAt: page.capturedAt,
				lastSeenUrl: page.lastSeenUrl,
				...(page.hash === undefined ? {} : { hash: page.hash }),
				...(page.location === undefined ? {} : { location: page.location }),
			};
		},

		keyForUrl: async (pageUrl) => {
			// If two pages were last seen at the URL, the one that was checked last is the page that is there now
			const { json } = await request('POST', `/${pagesIndex}/_search`, {
				body: { size: 1, query: { term: { lastSeenUrl: pageUrl } }, sort: [{ checkedAt: 'desc' }], _source: ['key'] },
			});
			return searchAnswerSchema(z.object({ key: z.string() })).parse(json).hits.hits[0]?._source.key;
		},

		putSnapshot: async (snapshot: Snapshot, options) => {
			// The page as it was served is stored first, under a name made from its own bytes. If the snapshot is then
			// rejected, the bucket has an object that no snapshot refers to, and the archive is still correct.
			const rawHtmlObject = options?.gzippedHtml ? `pages/${sha256Of(options.gzippedHtml)}.html.gz` : undefined;
			if (options?.gzippedHtml && rawHtmlObject) {
				// The time of the capture is only in the custom metadata and in OpenSearch. The time Cloud Storage gives an
				// object is when it was uploaded, which for a replayed snapshot is the time of the replay.
				await bucket.put(rawHtmlObject, options.gzippedHtml, 'application/gzip', {
					key: snapshot.key,
					url: snapshot.url,
					capturedAt: snapshot.capturedAt,
				});
			}

			// `_create` stores the document only if no document has the id, and answers 409 if one has
			const snapshotId = `${snapshot.key}:${snapshot.number}`;
			const { status } = await request('PUT', documentPath(snapshotsIndex, '_create', snapshotId), {
				body: rawHtmlObject ? { ...snapshot, rawHtmlObject } : snapshot,
				alsoAccept: [409],
			});
			if (status === 409) {
				await bringPageUpToDate(snapshot.key, snapshot.number);
				throw new Error(`${snapshot.key} already has a snapshot with the number ${snapshot.number}`);
			}

			await writePage(pageDocumentOf(snapshot));
		},

		confirmUnchanged: async (key, confirmedAt, pageUrl) => {
			// Changes the two fields and leaves the rest of the document as it is. `retry_on_conflict` makes OpenSearch
			// try again if another write to the document comes in between.
			await request('POST', `${documentPath(pagesIndex, '_update', key)}?retry_on_conflict=3`, {
				body: { doc: { checkedAt: confirmedAt, lastSeenUrl: pageUrl } },
			});
		},

		getFile: (id) => readDocument(filesIndex, id, fileSchema),

		putFile: async (file, bytes) => {
			// The bytes are named by their own hash, so a file that has two ids is still stored once
			const object = `files/${file.sha256}${extname(file.name).toLowerCase()}`;
			await bucket.put(object, bytes, file.mediaType ?? 'application/octet-stream', { id: file.id, url: file.url });
			await request('PUT', documentPath(filesIndex, '_doc', file.id), { body: { ...file, object } });
		},

		listPages: async (): Promise<PageRecord[]> => {
			const pages: PageRecord[] = [];
			let lastSortValues: unknown[] | undefined;
			for (;;) {
				// Each request asks for the pages that come after the last page of the request before it, by key
				// oxlint-disable-next-line no-await-in-loop -- a request needs the last key of the request before it
				const { json } = await request('POST', `/${pagesIndex}/_search`, {
					body: {
						size: PAGES_PER_REQUEST,
						sort: [{ key: 'asc' }],
						_source: ['key', 'status', 'lastSeenUrl', 'checkedAt'],
						...(lastSortValues ? { search_after: lastSortValues } : {}),
					},
				});
				const { hits } = searchAnswerSchema(
					pageSchema.pick({ key: true, status: true, lastSeenUrl: true, checkedAt: true })
				).parse(json).hits;
				for (const hit of hits) pages.push(hit._source);

				lastSortValues = hits.at(-1)?.sort;
				if (hits.length < PAGES_PER_REQUEST || !lastSortValues) return pages;
			}
		},

		getSweepRequestedAt: async () =>
			(await readDocument(stateIndex, 'sweep', z.object({ requestedAt: z.string() })))?.requestedAt,

		setSweepRequestedAt: async (requestedAt) => {
			await request('PUT', documentPath(stateIndex, '_doc', 'sweep'), { body: { requestedAt } });
		},
	};
};
