import type { Bucket } from '../../src/ingest.ts';

type Document = Record<string, unknown>;

/** One request that was made to the fake OpenSearch. */
export type OpenSearchRequest = { method: string; path: string; body?: unknown; authorization: string | null };

const answer = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const compare = (a: unknown, b: unknown) => String(a).localeCompare(String(b));

/**
 * Makes a `fetch` that answers like the parts of OpenSearch that the sink uses, from documents it keeps in memory.
 *
 * It has these requests, with the statuses OpenSearch answers them with:
 *
 * - `PUT /<index>` makes an index: 200, or 400 `resource_already_exists_exception`
 * - `GET /<index>/_doc/<id>`: 200 with `_source`, or 404
 * - `PUT /<index>/_doc/<id>` stores a document, also when one has the id: 201 when none had it, and 200 when one had
 * - `PUT /<index>/_create/<id>` stores a document only if none has the id: 201, or 409
 * - `POST /<index>/_update/<id>` with `{ doc }` changes fields of a document: 200, or 404
 * - `POST /<index>/_search` with `size`, a `term` query on one field, a sort on one field, and `search_after`
 *
 * A search here finds a document as soon as it is written. In OpenSearch it can take a second.
 *
 * @example
 * ```ts
 * const openSearch = fakeOpenSearch();
 * await openSearch.fetch('https://opensearch.test/pages', { method: 'PUT', body: '{}' }); // 200
 * await openSearch.fetch('https://opensearch.test/pages/_create/a', { method: 'PUT', body: '{"n":1}' }); // 201
 * await openSearch.fetch('https://opensearch.test/pages/_create/a', { method: 'PUT', body: '{"n":2}' }); // 409
 * openSearch.documents('pages').get('a'); // { n: 1 }
 * ```
 */
export const fakeOpenSearch = () => {
	const indices = new Map<string, Map<string, Document>>();
	const requests: OpenSearchRequest[] = [];
	// When set, every request is answered with this status
	let failingStatus: number | undefined;

	const search = (documents: Map<string, Document>, body: Document) => {
		const {
			query,
			sort,
			size = 10,
			search_after: searchAfter,
		} = body as {
			query?: { term?: Record<string, unknown> };
			sort?: Record<string, 'asc' | 'desc'>[];
			size?: number;
			search_after?: unknown[];
		};
		const [termField, termValue] = Object.entries(query?.term ?? {})[0] ?? [];
		const [sortField, direction] = Object.entries(sort?.[0] ?? {})[0] ?? [];

		let found = [...documents.values()];
		if (termField) found = found.filter((document) => document[termField] === termValue);
		if (sortField) {
			found.sort((a, b) => compare(a[sortField], b[sortField]) * (direction === 'desc' ? -1 : 1));
			if (searchAfter) found = found.filter((document) => compare(document[sortField], searchAfter[0]) > 0);
		}

		const hits = found
			.slice(0, size)
			.map((document) => (sortField ? { _source: document, sort: [document[sortField]] } : { _source: document }));
		return answer(200, { hits: { hits } });
	};

	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = init?.method ?? 'GET';
		const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
		const path = url.pathname + url.search;
		requests.push({
			method,
			path,
			...(body === undefined ? {} : { body }),
			authorization: new Headers(init?.headers).get('authorization'),
		});
		if (failingStatus) return answer(failingStatus, { error: { type: 'fake_failure' } });

		const [index = '', endpoint, encodedId = ''] = url.pathname.slice(1).split('/');
		const id = decodeURIComponent(encodedId);

		if (endpoint === undefined) {
			if (indices.has(index)) return answer(400, { error: { type: 'resource_already_exists_exception' } });
			indices.set(index, new Map());
			return answer(200, { acknowledged: true });
		}

		const documents = indices.get(index);
		if (!documents) return answer(404, { error: { type: 'index_not_found_exception' } });
		const existing = documents.get(id);

		if (endpoint === '_search') return search(documents, body as Document);
		if (endpoint === '_doc' && method === 'GET') {
			return existing ? answer(200, { found: true, _source: existing }) : answer(404, { found: false });
		}
		if (endpoint === '_doc' && method === 'PUT') {
			documents.set(id, body as Document);
			return answer(existing ? 200 : 201, { result: existing ? 'updated' : 'created' });
		}
		if (endpoint === '_create') {
			if (existing) return answer(409, { error: { type: 'version_conflict_engine_exception' } });
			documents.set(id, body as Document);
			return answer(201, { result: 'created' });
		}
		if (endpoint === '_update') {
			if (!existing) return answer(404, { error: { type: 'document_missing_exception' } });
			documents.set(id, { ...existing, ...(body as { doc: Document }).doc });
			return answer(200, { result: 'updated' });
		}
		return answer(400, { error: { type: 'not_in_the_fake' } });
	};

	return {
		fetch,
		requests,
		/** The documents of an index, by id. A test can read them, and write to them as another pod would. */
		documents: (index: string) => {
			const documents = indices.get(index) ?? new Map<string, Document>();
			indices.set(index, documents);
			return documents;
		},
		/** Makes every request from now on answer with `status`. Undefined makes the fake answer as usual again. */
		failWith: (status: number | undefined) => {
			failingStatus = status;
		},
	};
};

/**
 * Makes a `Bucket` that keeps its objects in memory. Like the real one, it keeps the object it has, with the custom
 * metadata it has, when a name is stored again.
 *
 * @example
 * ```ts
 * const { bucket, objects } = fakeBucket();
 * await bucket.put('files/abc.pdf', new TextEncoder().encode('PDF'), 'application/pdf', { id: 'abc' });
 * objects.get('files/abc.pdf'); // { bytes: Uint8Array [80, 68, 70], contentType: 'application/pdf', customMetadata: { id: 'abc' } }
 * ```
 */
export const fakeBucket = () => {
	const objects = new Map<
		string,
		{ bytes: Uint8Array; contentType: string; customMetadata?: Record<string, string> }
	>();
	const bucket: Bucket = {
		put: async (name, bytes, contentType, customMetadata) => {
			if (!objects.has(name)) objects.set(name, { bytes, contentType, ...(customMetadata ? { customMetadata } : {}) });
		},
	};
	return { bucket, objects };
};
