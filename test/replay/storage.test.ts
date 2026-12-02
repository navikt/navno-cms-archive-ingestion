// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createOpenSearchSink } from '../../src/ingest.ts';
import { fakeBucket, fakeOpenSearch } from '../ingest/fakeOpenSearch.ts';
import { FILE, PAGE, PAGE_TYPE } from './fakeXp.ts';
import { setUp } from './setUp.ts';

const KEY = `${PAGE}:no`;
const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

// The sink the app uses on Nais, on a fake OpenSearch and a fake bucket
const openSearchSink = async (indexPrefix?: string) => {
	const openSearch = fakeOpenSearch();
	const { bucket, objects } = fakeBucket();
	const sink = await createOpenSearchSink({
		url: 'https://opensearch.test:26482',
		username: 'navno',
		password: 'hemmelig',
		bucket,
		fetch: openSearch.fetch,
		...(indexPrefix === undefined ? {} : { indexPrefix }),
	});
	return { sink, openSearch, objects };
};

const contents = () => [
	{
		id: PAGE,
		type: PAGE_TYPE,
		publicPath: '/dagpenger',
		versions: [
			{
				id: 'v1',
				time: '2026-01-01T00:00:00Z',
				html: `<p><a href="{file:${FILE}}">Tall</a></p>`,
				publicPath: '/no/dagpenger',
			},
			// The same content at another URL: the page has moved
			{
				id: 'v2',
				time: '2026-02-01T00:00:00Z',
				html: `<p><a href="{file:${FILE}}">Tall</a></p>`,
				unpublishedTime: '2026-03-01T00:00:00Z',
			},
			{ id: 'v3', time: '2026-04-01T00:00:00Z', html: '<p>Ny tekst</p>' },
		],
	},
	{
		id: FILE,
		type: 'media:document',
		fileName: 'tall.pdf',
		versions: [{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF' }],
	},
];

test('a replay into OpenSearch and a bucket stores the snapshots, the page, the file record and the bytes', async () => {
	const { sink, openSearch, objects } = await openSearchSink();
	const { replay, xp } = setUp(contents());

	const report = await replay({ sink });

	assert.equal(report.failed, 0);
	const snapshots = openSearch.documents('ingestion-snapshots-v1');
	assert.deepEqual([...snapshots.keys()], [`${KEY}:1`, `${KEY}:2`, `${KEY}:3`]);
	assert.deepEqual(
		[...snapshots.values()].map(({ status, capturedAt, cause, url }) => ({ status, capturedAt, cause, url })),
		[
			{
				status: 'page',
				capturedAt: '2026-01-01T00:00:00.000Z',
				cause: 'replay',
				url: 'https://www.nav.no/no/dagpenger',
			},
			{ status: 'gone', capturedAt: '2026-03-01T00:00:00.000Z', cause: 'replay', url: 'https://www.nav.no/dagpenger' },
			{ status: 'page', capturedAt: '2026-04-01T00:00:00.000Z', cause: 'replay', url: 'https://www.nav.no/dagpenger' },
		]
	);
	// The page as the frontend rendered it is in the bucket, under the name that its snapshot has
	const { rawHtmlObject } = snapshots.get(`${KEY}:1`) as { rawHtmlObject: string };
	assert.equal(gunzipSync(objects.get(rawHtmlObject)?.bytes ?? new Uint8Array()).toString(), xp.rendered[0]);

	// The document of the page describes its latest snapshot
	const pageDocument = openSearch.documents('ingestion-pages-v1').get(KEY);
	assert.equal(pageDocument?.number, 3);
	assert.equal(pageDocument?.capturedAt, '2026-04-01T00:00:00.000Z');
	assert.equal(pageDocument?.lastSeenUrl, 'https://www.nav.no/dagpenger');

	const fileId = `${FILE}:${sha1('PDF')}`;
	assert.equal(openSearch.documents('ingestion-files-v1').get(fileId)?.sha256, sha256('PDF'));
	assert.equal(Buffer.from(objects.get(`files/${sha256('PDF')}.pdf`)?.bytes ?? []).toString(), 'PDF');
});

test('with an index prefix, a replay stores in indices of its own, and sends no request to the indices of the app', async () => {
	const { sink, openSearch } = await openSearchSink('replay-test-');
	const { replay } = setUp(contents());

	await replay({ sink });

	assert.deepEqual(
		openSearch.requests
			.filter(({ method, path }) => method === 'PUT' && path.split('/').length === 2)
			.map(({ path }) => path)
			.toSorted(),
		[
			'/replay-test-ingestion-files-v1',
			'/replay-test-ingestion-pages-v1',
			'/replay-test-ingestion-snapshots-v1',
			'/replay-test-ingestion-state-v1',
		]
	);
	assert.equal(openSearch.documents('replay-test-ingestion-snapshots-v1').size, 3);
	assert.equal(openSearch.documents('replay-test-ingestion-pages-v1').size, 1);
	assert.equal(openSearch.documents('replay-test-ingestion-files-v1').size, 1);
	assert.equal(typeof openSearch.documents('replay-test-ingestion-state-v1').get('stylesheet')?.css, 'string');
	assert.deepEqual(
		openSearch.requests.filter(({ path }) => !path.startsWith('/replay-test-ingestion-')),
		[]
	);
});

test('a second replay into the same OpenSearch stores nothing more', async () => {
	const { sink, openSearch } = await openSearchSink();
	const { replay } = setUp(contents());
	await replay({ sink });

	const report = await replay({ sink });

	assert.equal(report.stored, 0);
	assert.equal(report.failed, 0);
	assert.equal(openSearch.documents('ingestion-snapshots-v1').size, 3);
});
