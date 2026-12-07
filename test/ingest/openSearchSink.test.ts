// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
	createIngester,
	createOpenSearchSink,
	createSiteSource,
	type PageSnapshot,
	type Snapshot,
} from '../../src/ingest.ts';
import { parsePage } from '../../src/parser.ts';
import { fakeBucket, fakeOpenSearch } from './fakeOpenSearch.ts';
import { CONTENT, fakeFetch, page, SITE } from './fakes.ts';

const KEY = `${CONTENT}:no`;
const PAGES = 'ingestion-pages-v1';
const SNAPSHOTS = 'ingestion-snapshots-v1';
const FILES = 'ingestion-files-v1';

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

const snapshot = (capturedAt: string, text = 'Innhold', number = 1): PageSnapshot => {
	const { files: _, ...parsed } = parsePage(
		`<html lang="no"><head><title>AAP - nav.no</title></head><body><main><p>${text}</p></main></body></html>`,
		{ url: `${SITE}/aap` }
	);
	return {
		key: KEY,
		number,
		status: 'page',
		capturedAt,
		cause: 'manual',
		url: `${SITE}/aap`,
		...parsed,
		files: [],
	};
};

const gone = (key: string, capturedAt: string, url: string, number = 1): Snapshot => ({
	key,
	number,
	status: 'gone',
	capturedAt,
	cause: 'sweep',
	url,
});

// A sink on a fake OpenSearch and a fake bucket. With `openSearch`, the sink uses that fake: two sinks on the same
// fake are two pods that share one OpenSearch.
const setUp = async (openSearch = fakeOpenSearch()) => {
	const { bucket, objects } = fakeBucket();
	const sink = await createOpenSearchSink({
		url: 'https://opensearch.test:26482',
		username: 'navno',
		password: 'hemmelig',
		bucket,
		fetch: openSearch.fetch,
	});
	return { sink, openSearch, objects };
};

describe('createOpenSearchSink', () => {
	test('makes the four indices when it is made, with text and title of a snapshot as full-text fields', async () => {
		const { openSearch } = await setUp();

		assert.deepEqual(openSearch.requests.map(({ method, path }) => `${method} ${path}`).toSorted(), [
			'PUT /ingestion-files-v1',
			'PUT /ingestion-pages-v1',
			'PUT /ingestion-snapshots-v1',
			'PUT /ingestion-state-v1',
			// The stylesheet, which the next test is about
			'PUT /ingestion-state-v1/_doc/stylesheet',
		]);
		const requestForSnapshotsIndex = openSearch.requests.find(({ path }) => path === `/${SNAPSHOTS}`);
		assert.ok(requestForSnapshotsIndex);
		const { mappings } = requestForSnapshotsIndex.body as {
			mappings: { dynamic: boolean; properties: Record<string, { type: string }> };
		};
		assert.equal(mappings.dynamic, false);
		assert.equal(mappings.properties.text?.type, 'text');
		assert.equal(mappings.properties.title?.type, 'text');
	});

	test('indexes the title and the text a second time, analyzed for Norwegian, as <field>.norwegian', async () => {
		const { openSearch } = await setUp();

		const propertiesOf = (index: string) => {
			const request = openSearch.requests.find(({ path }) => path === `/${index}`);
			assert.ok(request);
			return (request.body as { mappings: { properties: Record<string, unknown> } }).mappings.properties;
		};
		// The field itself is searched for the exact word. In the copy, `dagpenger` also finds `dagpengene`.
		const fullText = { type: 'text', fields: { norwegian: { type: 'text', analyzer: 'norwegian' } } };
		assert.deepEqual(propertiesOf(SNAPSHOTS).text, fullText);
		assert.deepEqual(propertiesOf(SNAPSHOTS).title, fullText);
		assert.deepEqual(propertiesOf(PAGES).title, fullText);
	});

	test('indexes the id of the XP version of a snapshot, and the URL of each link that is at most 8191 characters', async () => {
		const { openSearch } = await setUp();

		const requestForSnapshotsIndex = openSearch.requests.find(({ path }) => path === `/${SNAPSHOTS}`);
		assert.ok(requestForSnapshotsIndex);
		const { mappings } = requestForSnapshotsIndex.body as { mappings: { properties: Record<string, unknown> } };
		// To find the snapshots of a version in XP, by `version.id`
		assert.deepEqual(mappings.properties.version, { properties: { id: { type: 'keyword' } } });
		// To find the pages that linked to a page, by `links.href`. OpenSearch rejects a document with a keyword of
		// more than 32 766 bytes, and 8191 characters are at most 32 764 bytes.
		assert.deepEqual(mappings.properties.links, {
			properties: { href: { type: 'keyword', ignore_above: 8191 } },
		});
	});

	test('stores the XP version and the links of a snapshot in its document, which version.id and links.href are indexed from', async () => {
		const { sink, openSearch } = await setUp();
		const { files: _, ...parsed } = parsePage(
			'<html lang="no"><head><title>Side - nav.no</title></head><body><main><p><a href="/aap#sok">Søk AAP</a></p></main></body></html>',
			{ url: `${SITE}/side` }
		);
		const version = { id: 'f1022c4c-f478-4224-a25a-f1030ad7c091', time: '2025-07-31T08:15:09.052Z' };

		await sink.putSnapshot({
			key: KEY,
			number: 1,
			status: 'page',
			capturedAt: '2025-08-01T06:00:00.000Z',
			cause: 'replay',
			url: `${SITE}/side`,
			...parsed,
			files: [],
			version,
		});

		const document = openSearch.documents(SNAPSHOTS).get(`${KEY}:1`);
		assert.deepEqual(document?.version, version);
		// The URL of a link has its fragment. A search for the URL of the page that the link points to doesn't find it.
		assert.deepEqual(document?.links, [{ href: `${SITE}/aap#sok`, text: 'Søk AAP', kind: 'page' }]);
	});

	test('indexes the name of the object of a snapshot, and the id and the URL of each file the page links to', async () => {
		const { openSearch } = await setUp();

		const requestForSnapshotsIndex = openSearch.requests.find(({ path }) => path === `/${SNAPSHOTS}`);
		assert.ok(requestForSnapshotsIndex);
		const { mappings } = requestForSnapshotsIndex.body as { mappings: { properties: Record<string, unknown> } };
		// To find the snapshot of an object in the bucket
		assert.deepEqual(mappings.properties.rawHtmlObject, { type: 'keyword' });
		// To find the pages that link to a file, by `files.id` or `files.url`
		assert.deepEqual(mappings.properties.files, { properties: { id: { type: 'keyword' }, url: { type: 'keyword' } } });
	});

	test('stores the text of src/archive.css as the document `stylesheet` when it is made, in place of the one that was there', async () => {
		const openSearch = fakeOpenSearch();
		// What an earlier version of the app stored
		openSearch.documents('ingestion-state-v1').set('stylesheet', { css: 'main { color: red }' });

		await setUp(openSearch);

		const css = await readFile(new URL('../../src/archive.css', import.meta.url), 'utf8');
		assert.deepEqual(openSearch.documents('ingestion-state-v1').get('stylesheet'), { css });
		// The stylesheet has a rule for the placeholder of an image or a video, which only an archived page has
		assert.ok(css.includes('[data-media]'));
	});

	test('accepts that the indices exist, and keeps their documents, when a second sink is made', async () => {
		const first = await setUp();
		await first.sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));

		const second = await setUp(first.openSearch);

		assert.equal((await second.sink.latestSnapshot(KEY))?.number, 1);
	});

	test('throws when OpenSearch answers 403 to the request that makes an index', async () => {
		const openSearch = fakeOpenSearch();
		openSearch.failWith(403);

		await assert.rejects(setUp(openSearch), /OpenSearch answered 403 for PUT \/ingestion-/);
	});

	test('throws with the type of the error when OpenSearch answers 400 for another reason than that the index exists', async () => {
		const openSearch = fakeOpenSearch();
		openSearch.failWith(400);

		await assert.rejects(setUp(openSearch), /^Error: OpenSearch could not make the index ingestion-\S+: fake_failure$/);
	});

	test('sends the username and the password with every request, as basic authentication', async () => {
		const { sink, openSearch } = await setUp();
		await sink.latestSnapshot(KEY);

		const expected = `Basic ${Buffer.from('navno:hemmelig').toString('base64')}`;
		assert.ok(openSearch.requests.every((request) => request.authorization === expected));
	});

	test('stores a snapshot as <key>:<number>, the gzipped HTML in the bucket with the key, URL and time of the snapshot, and the summary as the document of the page', async () => {
		const { sink, openSearch, objects } = await setUp();
		const stored = snapshot('2026-11-27T10:00:01.000Z');
		const gzippedHtml = gzipSync('<html>som servert</html>');

		await sink.putSnapshot(stored, { gzippedHtml });

		const rawHtmlObject = `pages/${sha256(gzippedHtml)}.html.gz`;
		assert.deepEqual(openSearch.documents(SNAPSHOTS).get(`${KEY}:1`), { ...stored, rawHtmlObject });
		assert.deepEqual(objects.get(rawHtmlObject), {
			bytes: gzippedHtml,
			contentType: 'application/gzip',
			customMetadata: { key: KEY, url: `${SITE}/aap`, capturedAt: '2026-11-27T10:00:01.000Z' },
		});
		assert.deepEqual(openSearch.documents(PAGES).get(KEY), {
			key: KEY,
			number: 1,
			status: 'page',
			capturedAt: '2026-11-27T10:00:01.000Z',
			checkedAt: '2026-11-27T10:00:01.000Z',
			lastSeenUrl: `${SITE}/aap`,
			hash: stored.hash,
			title: 'AAP - nav.no',
		});
	});

	test('returns the latest snapshot for a page key and the page key for a URL, or undefined if none is stored', async () => {
		const { sink } = await setUp();

		assert.equal(await sink.latestSnapshot(KEY), undefined);
		assert.equal(await sink.keyForUrl(`${SITE}/aap`), undefined);

		await sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		await sink.putSnapshot(snapshot('2026-11-27T11:00:00.000Z', 'Nytt innhold', 2));
		await sink.confirmUnchanged(KEY, '2026-11-27T12:00:00.000Z', `${SITE}/aap-ny`);

		assert.deepEqual(await sink.latestSnapshot(KEY), {
			number: 2,
			status: 'page',
			capturedAt: '2026-11-27T11:00:00.000Z',
			lastSeenUrl: `${SITE}/aap-ny`,
			hash: snapshot('', 'Nytt innhold').hash,
		});
		assert.equal(await sink.keyForUrl(`${SITE}/aap-ny`), KEY);
		assert.equal(await sink.keyForUrl(`${SITE}/aap`), undefined);
	});

	test('returns the location of a redirect snapshot, and no hash', async () => {
		const { sink } = await setUp();
		await sink.putSnapshot({
			key: 'path:/gammel',
			number: 1,
			status: 'redirect',
			capturedAt: '2026-11-27T10:00:02.000Z',
			cause: 'sweep',
			url: `${SITE}/gammel`,
			location: `${SITE}/ny`,
		});

		assert.deepEqual(await sink.latestSnapshot('path:/gammel'), {
			number: 1,
			status: 'redirect',
			capturedAt: '2026-11-27T10:00:02.000Z',
			lastSeenUrl: `${SITE}/gammel`,
			location: `${SITE}/ny`,
		});
	});

	test('returns the page that was checked last from keyForUrl() when two pages were last seen at the URL', async () => {
		const { sink } = await setUp();
		await sink.putSnapshot(gone('path:/a', '2026-11-27T10:00:00.000Z', `${SITE}/x`));
		await sink.putSnapshot(gone('path:/b', '2026-11-27T11:00:00.000Z', `${SITE}/x`));
		assert.equal(await sink.keyForUrl(`${SITE}/x`), 'path:/b');

		await sink.confirmUnchanged('path:/a', '2026-11-27T12:00:00.000Z', `${SITE}/x`);
		assert.equal(await sink.keyForUrl(`${SITE}/x`), 'path:/a');
	});

	test('rejects a snapshot with a number that the page already has, and leaves the stored one as it is', async () => {
		const { sink, openSearch } = await setUp();
		const first = snapshot('2026-11-27T10:00:01.000Z');
		await sink.putSnapshot(first);

		await assert.rejects(sink.putSnapshot(snapshot('2026-11-27T10:00:02.000Z', 'Annet innhold')), {
			message: `${KEY} already has a snapshot with the number 1`,
		});

		assert.deepEqual(openSearch.documents(SNAPSHOTS).get(`${KEY}:1`), first);
		assert.equal((await sink.latestSnapshot(KEY))?.capturedAt, '2026-11-27T10:00:01.000Z');
	});

	test('makes the document of the page describe the snapshot that another pod stored, when it rejects a snapshot', async () => {
		const { sink, openSearch } = await setUp();
		await sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		// Another pod stored snapshot number 2, and was stopped before it wrote the document of the page
		const fromOtherPod = snapshot('2026-11-27T11:00:00.000Z', 'Nytt innhold', 2);
		openSearch.documents(SNAPSHOTS).set(`${KEY}:2`, { ...fromOtherPod });
		assert.equal((await sink.latestSnapshot(KEY))?.number, 1);

		await assert.rejects(sink.putSnapshot(snapshot('2026-11-27T11:00:05.000Z', 'Nytt innhold', 2)));

		assert.deepEqual(await sink.latestSnapshot(KEY), {
			number: 2,
			status: 'page',
			capturedAt: '2026-11-27T11:00:00.000Z',
			lastSeenUrl: `${SITE}/aap`,
			hash: fromOtherPod.hash,
		});
	});

	test('rejects a gone snapshot with a number that the page already has', async () => {
		const { sink } = await setUp();
		await sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));

		await assert.rejects(sink.putSnapshot(gone(KEY, '2026-11-27T10:00:02.000Z', `${SITE}/aap`)), {
			message: `${KEY} already has a snapshot with the number 1`,
		});

		assert.equal((await sink.latestSnapshot(KEY))?.status, 'page');
	});

	test('leaves the document of the page as it is when the rejected snapshot has a lower number than the page', async () => {
		const { sink } = await setUp();
		await sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		await sink.putSnapshot(snapshot('2026-11-27T11:00:00.000Z', 'Nytt innhold', 2));
		await sink.confirmUnchanged(KEY, '2026-11-27T12:00:00.000Z', `${SITE}/aap-ny`);

		await assert.rejects(sink.putSnapshot(snapshot('2026-11-27T13:00:00.000Z', 'For sent', 1)));

		const latest = await sink.latestSnapshot(KEY);
		assert.equal(latest?.number, 2);
		assert.equal(latest?.lastSeenUrl, `${SITE}/aap-ny`);
	});

	test('stores the bytes of a file as files/<sha256>.<ext> in the bucket with its id and URL, and returns its record from getFile()', async () => {
		const { sink, openSearch, objects } = await setUp();
		const bytes = new TextEncoder().encode('XLSX');
		const file = {
			id: 'dd43500e:17abb518',
			sha256: sha256(bytes),
			name: 'Tall 2019.XLSX',
			mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
			size: 4,
			url: `${SITE}/x`,
			storedAt: '2026-11-27T10:00:01.000Z',
		};

		assert.equal(await sink.getFile(file.id), undefined);
		await sink.putFile(file, bytes);

		const object = `files/${file.sha256}.xlsx`;
		assert.deepEqual(await sink.getFile(file.id), file);
		assert.deepEqual(objects.get(object), {
			bytes,
			contentType: file.mediaType,
			customMetadata: { id: file.id, url: file.url },
		});
		assert.deepEqual(openSearch.documents(FILES).get(file.id), { ...file, object });
	});

	test('uses the SHA-256 of an id as the document id when the id is longer than 512 bytes', async () => {
		const { sink, openSearch } = await setUp();
		const url = `https://example.com/${'a'.repeat(600)}.pdf`;
		const file = { id: url, sha256: 'a'.repeat(64), name: 'a.pdf', size: 3, url, storedAt: '2026-11-27T10:00:01.000Z' };

		await sink.putFile(file, new TextEncoder().encode('PDF'));

		assert.deepEqual([...openSearch.documents(FILES).keys()], [`sha256:${sha256(url)}`]);
		assert.deepEqual(await sink.getFile(url), file);
	});

	test('lists each page with its status, its last URL and the time it was last checked', async () => {
		const { sink } = await setUp();
		await sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		await sink.putSnapshot(gone('path:/borte', '2026-11-27T10:00:02.000Z', `${SITE}/borte`));
		await sink.confirmUnchanged(KEY, '2026-11-27T12:00:00.000Z', `${SITE}/aap-ny`);

		assert.deepEqual(await sink.listPages(), [
			{ key: KEY, status: 'page', lastSeenUrl: `${SITE}/aap-ny`, checkedAt: '2026-11-27T12:00:00.000Z' },
			{ key: 'path:/borte', status: 'gone', lastSeenUrl: `${SITE}/borte`, checkedAt: '2026-11-27T10:00:02.000Z' },
		]);
	});

	test('lists 2 500 pages with three searches of 1 000, each one after the last key of the search before it', async () => {
		const { sink, openSearch } = await setUp();
		const keys = Array.from({ length: 2500 }, (_, index) => `path:/side-${String(index).padStart(4, '0')}`);
		for (const key of keys) {
			openSearch.documents(PAGES).set(key, {
				key,
				number: 1,
				status: 'page',
				capturedAt: '2026-11-27T10:00:00.000Z',
				checkedAt: '2026-11-27T10:00:00.000Z',
				lastSeenUrl: `${SITE}${key.slice('path:'.length)}`,
			});
		}

		const pages = await sink.listPages();

		assert.deepEqual(
			pages.map((listed) => listed.key),
			keys
		);
		const searches = openSearch.requests.filter(({ path }) => path === `/${PAGES}/_search`);
		assert.deepEqual(
			searches.map(({ body }) => (body as { search_after?: unknown[] }).search_after),
			[undefined, ['path:/side-0999'], ['path:/side-1999']]
		);
	});

	test('returns when a full sweep was last requested, also from a second sink, and undefined before the first request', async () => {
		const first = await setUp();

		assert.equal(await first.sink.getSweepRequestedAt(), undefined);
		await first.sink.setSweepRequestedAt('2026-11-27T02:00:00.000Z');

		assert.equal(await first.sink.getSweepRequestedAt(), '2026-11-27T02:00:00.000Z');
		assert.equal(await (await setUp(first.openSearch)).sink.getSweepRequestedAt(), '2026-11-27T02:00:00.000Z');
	});

	test('throws with the status, the method and the path when OpenSearch answers with an error', async () => {
		const { sink, openSearch } = await setUp();
		openSearch.failWith(503);

		await assert.rejects(sink.latestSnapshot('path:/aap'), {
			message: 'OpenSearch answered 503 for GET /ingestion-pages-v1/_doc/path%3A%2Faap',
		});
	});
});

// An ingester for a fake site. Every ingester made with the same `openSearch` is a pod that shares it.
const pod = async (openSearch: ReturnType<typeof fakeOpenSearch>, routes: Parameters<typeof fakeFetch>[0]) => {
	const web = fakeFetch(routes);
	const { sink } = await setUp(openSearch);
	const ingester = createIngester({
		source: createSiteSource({ origin: SITE, fetch: web.fetch }),
		sink,
		fetch: web.fetch,
		retries: 1,
	});
	return { ingester, sink, routes };
};

describe('an ingester that stores in OpenSearch', () => {
	test('stores a snapshot when the page is new, when it has changed and when it is gone, and none when it is unchanged', async () => {
		const openSearch = fakeOpenSearch();
		const { ingester, routes } = await pod(openSearch, { [`${SITE}/aap`]: page('<p>En</p>') });

		const results = [];
		results.push((await ingester.capture({ path: '/aap' })).result);
		results.push((await ingester.capture({ path: '/aap' })).result);
		routes[`${SITE}/aap`] = page('<p>To</p>');
		results.push((await ingester.capture({ path: '/aap' })).result);
		delete routes[`${SITE}/aap`];
		results.push((await ingester.capture({ path: '/aap' })).result);
		results.push((await ingester.capture({ path: '/aap' })).result);

		assert.deepEqual(results, ['stored', 'unchanged', 'stored', 'stored', 'unchanged']);
		assert.deepEqual(
			[...openSearch.documents(SNAPSHOTS)].map(([id, document]) => [id, document.status]),
			[
				[`${KEY}:1`, 'page'],
				[`${KEY}:2`, 'page'],
				[`${KEY}:3`, 'gone'],
			]
		);
	});

	test('stores a change once when two pods capture it at the same time: the second pod returns unchanged', async (t) => {
		// p-retry waits 1 second before the second attempt. The test moves a fake clock, so that it doesn't have to wait.
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const openSearch = fakeOpenSearch();
		const first = await pod(openSearch, { [`${SITE}/aap`]: page('<p>Innhold</p>') });
		const second = await pod(openSearch, { [`${SITE}/aap`]: page('<p>Innhold</p>') });

		// The second pod reads that the page has no snapshot. Before it stores one, the first pod stores number 1.
		const { latestSnapshot } = second.sink;
		let firstPodHasCaptured = false;
		second.sink.latestSnapshot = async (key) => {
			const latest = await latestSnapshot(key);
			if (!firstPodHasCaptured) {
				firstPodHasCaptured = true;
				await first.ingester.capture({ path: '/aap' });
			}
			return latest;
		};

		const capture = second.ingester.capture({ path: '/aap' });
		// Lets the first attempt of the second pod run until it is rejected
		for (let turn = 0; turn < 20; turn += 1) {
			// oxlint-disable-next-line no-await-in-loop -- each turn lets the requests that are waiting be answered
			await new Promise((resolve) => {
				setImmediate(resolve);
			});
		}
		t.mock.timers.tick(1000);

		assert.deepEqual(await capture, { result: 'unchanged', key: KEY, filesStored: 0, filesMissing: 0 });
		assert.deepEqual([...openSearch.documents(SNAPSHOTS).keys()], [`${KEY}:1`]);
	});
});
