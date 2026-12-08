// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { PageSnapshot } from '../../src/ingest.ts';
import { createPageReplayer } from '../../src/replay/replayPage.ts';
import {
	FILE,
	FRAGMENT,
	GLOBAL_VALUE,
	linkTo,
	OTHER_PAGE,
	PAGE,
	PAGE_TYPE,
	PUBLIC_ORIGIN,
	type FakeVersion,
} from './fakeXp.ts';
import { setUp } from './setUp.ts';

const KEY = `${PAGE}:no`;
const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const JANUARY = '2026-01-01T00:00:00.000Z';
const FEBRUARY = '2026-02-01T00:00:00.000Z';
const MARCH = '2026-03-01T00:00:00.000Z';
const APRIL = '2026-04-01T00:00:00.000Z';

// A page at /dagpenger with the versions that are given
const page = (versions: Parameters<typeof setUp>[0][number]['versions'], rest: object = {}) => ({
	id: PAGE,
	type: PAGE_TYPE,
	publicPath: '/dagpenger',
	versions,
	...rest,
});

// A fragment that was changed on 1 February
const contactBox = {
	id: FRAGMENT,
	type: 'portal:fragment',
	versions: [
		{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>Ring 55 55 33 33</p>' },
		{ id: 'f2', time: FEBRUARY, html: '<p>Ring 55 55 33 34</p>' },
	],
};

// A page that uses the fragment, with a version from 1 January and one from 1 March
const pageWithContactBox = page([
	{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}` },
	{ id: 'v2', time: MARCH, html: `<h1>Dagpenger i dag</h1>{${FRAGMENT}}` },
]);

// A page with a version from 1 January, one from 1 February and one from 1 March
const threeVersions = () =>
	page([
		{ id: 'v1', time: JANUARY, html: '<p>Første</p>' },
		{ id: 'v2', time: FEBRUARY, html: '<p>Andre</p>' },
		{ id: 'v3', time: MARCH, html: '<p>Tredje</p>' },
	]);

// A PDF in XP with the versions that are given
const file = (versions: FakeVersion[]) => ({
	id: FILE,
	type: 'media:document',
	fileName: 'tall.pdf',
	mediaType: 'application/pdf',
	versions,
});

// A page that was unpublished on 20 January. Its next version was scheduled on 1 February for 1 March, and the page
// was unpublished again on 10 February. It was published on 1 April.
const withACancelledSchedule = () =>
	page([
		{ id: 'v1', time: JANUARY, html: '<p>Første</p>', unpublishedTime: '2026-01-20T00:00:00Z' },
		{ id: 'v2', time: FEBRUARY, publishFrom: MARCH, html: '<p>Planlagt</p>', unpublishedTime: '2026-02-10T00:00:00Z' },
		{ id: 'v3', time: APRIL, html: '<p>Tredje</p>' },
	]);

// A page with one version, from 1 January, that uses the fragment
const pageWithFragment = () => page([{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}` }]);

// A page with one version, from 1 March, that links to the file
const pageWithLink = () => page([{ id: 'v1', time: MARCH, html: `<p><a href="{file:${FILE}}">Tall</a></p>` }]);

describe('replaying the versions of a page', () => {
	test('stores a snapshot for each version, oldest first, dated with the time of the version', async () => {
		const { replay, sink, history } = setUp([
			page([
				{ id: 'v1', time: '2026-01-01T00:00:00Z', html: '<h1>Dagpenger</h1><p>Første</p>' },
				{ id: 'v2', time: '2026-03-01T00:00:00.123456789Z', html: '<h1>Dagpenger</h1><p>Andre</p>' },
			]),
		]);

		const report = await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Første</p></main>' },
			{ capturedAt: '2026-03-01T00:00:00.123Z', status: 'page', html: '<main><h1>Dagpenger</h1><p>Andre</p></main>' },
		]);
		assert.deepEqual(
			sink.snapshots.map(({ number }) => number),
			[1, 2]
		);
		assert.deepEqual(report, {
			pages: 1,
			replayed: 1,
			alreadyReplayed: 0,
			failed: 0,
			versions: 2,
			renders: 2,
			stored: 2,
			unchanged: 0,
			skipped: 0,
			leftOut: 0,
			filesStored: 0,
			filesMissing: 0,
		});
	});

	test('gives a snapshot the key, the cause "replay", the version, the public URL, the parsed page and the gzipped HTML', async () => {
		const { replay, sink, xp } = setUp([
			page([{ id: 'v1', time: '2026-01-01T00:00:00Z', html: '<h1>Dagpenger</h1>' }]),
		]);

		await replay();

		const [snapshot] = sink.snapshots as [PageSnapshot];
		assert.equal(snapshot.key, KEY);
		assert.equal(snapshot.cause, 'replay');
		assert.deepEqual(snapshot.version, { id: 'v1', time: JANUARY });
		assert.equal(snapshot.url, 'https://www.nav.no/dagpenger');
		assert.equal(snapshot.text, 'Dagpenger');
		assert.match(snapshot.hash, /^1:[0-9a-f]{64}$/);
		assert.equal(snapshot.meta.contentId, PAGE);
		// The frontend writes the layer from `contentLayer`, which the replay adds to the props it posts
		assert.equal(snapshot.meta.layer, 'no');
		assert.equal(snapshot.meta.type, PAGE_TYPE);
		// The page exactly as the frontend rendered it
		assert.equal(gunzipSync(sink.gzippedHtml.get(`${KEY} ${JANUARY}`) ?? new Uint8Array()).toString(), xp.rendered[0]);
		assert.match(xp.rendered[0] ?? '', /<meta name="contentLayer" content="no">/);
	});

	test('logs the warnings of the parser for a snapshot that is stored, with the URL and the time', async () => {
		const { replay, lines } = setUp([page([{ id: 'v1', time: JANUARY, html: '' }])]);

		await replay();

		assert.deepEqual(
			lines.filter(({ level }) => level === 'warn'),
			[
				{
					level: 'warn',
					message: 'The page has no text',
					details: [{ page: 'https://www.nav.no/dagpenger', asOf: JANUARY }],
				},
			]
		);
	});

	test('stores nothing for a version that has the same content as the snapshot before it', async () => {
		const { replay, history, sink } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Tekst</p>' },
				{ id: 'v2', time: FEBRUARY, html: '<div><span>Tekst</span></div>' },
				{ id: 'v3', time: MARCH, html: '<p>Ny tekst</p>' },
			]),
		]);

		const report = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, MARCH]
		);
		assert.equal(report.renders, 3);
		assert.equal(report.unchanged, 1);
		// The page has not moved, so there is no new URL to record
		assert.equal(sink.confirmedAt.size, 0);
	});

	test('asks XP for each version with the id and the layer of the version, and with its time in whole seconds', async () => {
		const { replay, xp } = setUp([
			page([
				// A version from before XP got layers has another content id and another layer
				{ id: 'v1', time: '2020-05-05T10:00:00.900Z', html: '<p>Gammel</p>', nodeId: OTHER_PAGE, locale: 'en' },
				{ id: 'v2', time: '2026-01-01T00:00:00.250Z', html: '<p>Ny</p>' },
			]),
		]);

		await replay();

		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => params),
			[
				{ id: PAGE, locale: 'no' },
				{ id: OTHER_PAGE, locale: 'en', versionId: 'v1', time: '2020-05-05T10:00:00Z' },
				{ id: PAGE, locale: 'no', versionId: 'v2', time: '2026-01-01T00:00:00Z' },
			]
		);
		// Both are rendered as pages of the layer that the page is in now
		assert.deepEqual(
			xp.requestsTo('render').map(({ props }) => props?.contentLayer),
			['no', 'no']
		);
	});

	test('leaves out a version that XP has render props for and no public path, without rendering it', async () => {
		const { replay, history, xp, lines } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Lenke</p>', publicPath: null },
				{ id: 'v2', time: FEBRUARY, html: '<p>Side</p>' },
			]),
		]);

		const report = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[FEBRUARY]
		);
		assert.equal(report.skipped, 1);
		assert.equal(xp.requestsTo('render').length, 1);
		assert.equal(lines.filter(({ message }) => message.startsWith('A version is not a page')).length, 1);
	});

	test('leaves out a version that XP has a public path for and no render props', async () => {
		const { replay, history, xp } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Første</p>', withoutRenderProps: true },
				{ id: 'v2', time: FEBRUARY, html: '<p>Andre</p>' },
			]),
		]);

		const report = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[FEBRUARY]
		);
		assert.equal(report.skipped, 1);
		assert.equal(report.failed, 0);
		assert.equal(xp.requestsTo('render').length, 1);
	});

	test('leaves out a version whose public path from XP is not a path on the site', async () => {
		const { replay, sink } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Første</p>', publicPath: '//example.com/dagpenger' },
				{ id: 'v2', time: FEBRUARY, html: '<p>Andre</p>', publicPath: 'https://example.com/dagpenger' },
				{ id: 'v3', time: MARCH, html: '<p>Tredje</p>' },
			]),
		]);

		const report = await replay();

		assert.deepEqual(
			sink.snapshots.map(({ url, capturedAt }) => `${capturedAt} ${url}`),
			[`${MARCH} https://www.nav.no/dagpenger`]
		);
		assert.equal(report.skipped, 2);
	});

	test('leaves out a version that XP has no render props for, and replays the versions after it', async () => {
		const { replay, history, lines } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Lenke</p>', notAPage: true },
				{ id: 'v2', time: FEBRUARY, html: '<p>Side</p>' },
			]),
		]);

		const report = await replay();

		assert.deepEqual(history(KEY), [{ capturedAt: FEBRUARY, status: 'page', html: '<main><p>Side</p></main>' }]);
		assert.equal(report.skipped, 1);
		assert.deepEqual(lines.find(({ message }) => message.startsWith('A version is not a page'))?.details, [
			{ key: KEY, version: 'v1' },
		]);
	});

	test('stores nothing for a page that XP has no content for', async () => {
		const { replay, sink, xp, lines } = setUp([page([{ id: 'v1', time: JANUARY, html: '<p>Tekst</p>' }])]);
		xp.fail(`content?id=${PAGE}`, 404);

		const report = await replay();

		assert.deepEqual(sink.snapshots, []);
		assert.equal(report.replayed, 1);
		assert.equal(report.versions, 0);
		assert.equal(lines.filter(({ level }) => level === 'warn').length, 1);
	});
});

describe('a page that moves or is unpublished', () => {
	test('stores a snapshot with the URL that the site served each version at', async () => {
		const { replay, sink } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Første</p>', publicPath: '/no/person/dagpenger' },
				{ id: 'v2', time: FEBRUARY, html: '<p>Andre</p>' },
			]),
		]);

		await replay();

		assert.deepEqual(
			sink.snapshots.map(({ url }) => url),
			['https://www.nav.no/no/person/dagpenger', 'https://www.nav.no/dagpenger']
		);
	});

	test('stores no snapshot for a version with the same content at another URL, and records the new URL', async () => {
		const { replay, sink } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Tekst</p>', publicPath: '/no/person/dagpenger' },
				{ id: 'v2', time: FEBRUARY, html: '<p>Tekst</p>' },
			]),
		]);

		await replay();

		assert.equal(sink.snapshots.length, 1);
		assert.equal(sink.confirmedAt.get(KEY), FEBRUARY);
		assert.equal((await sink.latestSnapshot(KEY))?.lastSeenUrl, 'https://www.nav.no/dagpenger');
		assert.equal(await sink.keyForUrl('https://www.nav.no/dagpenger'), KEY);
	});

	test('stores a "gone" snapshot at the time XP says a version was unpublished, and a page again for the next version', async () => {
		const { replay, sink, history } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Tekst</p>', unpublishedTime: '2026-02-01T00:00:00Z' },
				{ id: 'v2', time: MARCH, html: '<p>Tekst</p>' },
			]),
		]);

		const report = await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><p>Tekst</p></main>' },
			{ capturedAt: FEBRUARY, status: 'gone' },
			// The same content as before the page was unpublished. It is stored, because the page exists again.
			{ capturedAt: MARCH, status: 'page', html: '<main><p>Tekst</p></main>' },
		]);
		assert.deepEqual(sink.snapshots[1], {
			key: KEY,
			number: 2,
			status: 'gone',
			capturedAt: FEBRUARY,
			cause: 'replay',
			url: 'https://www.nav.no/dagpenger',
		});
		assert.equal(report.stored, 3);
	});

	test('stores a "gone" snapshot for a page whose last version was unpublished', async () => {
		const { replay, history } = setUp([
			page([{ id: 'v1', time: JANUARY, html: '<p>Tekst</p>', unpublishedTime: FEBRUARY }]),
		]);

		await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${JANUARY}`, `gone ${FEBRUARY}`]
		);
	});

	test('does not use an unpublishing that XP dates before the version, or at or after the next version', async () => {
		const { replay, history } = setUp([
			page([
				{ id: 'v1', time: FEBRUARY, html: '<p>Første</p>', unpublishedTime: JANUARY },
				{ id: 'v2', time: MARCH, html: '<p>Andre</p>', unpublishedTime: APRIL },
				{ id: 'v3', time: APRIL, html: '<p>Tredje</p>' },
			]),
		]);

		await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${FEBRUARY}`, `page ${MARCH}`, `page ${APRIL}`]
		);
	});

	test('stores one "gone" snapshot when two versions in a row were unpublished, and the second is not a page', async () => {
		const { replay, history } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Tekst</p>', unpublishedTime: FEBRUARY },
				{ id: 'v2', time: MARCH, html: '<p>Lenke</p>', notAPage: true, unpublishedTime: APRIL },
			]),
		]);

		await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${JANUARY}`, `gone ${FEBRUARY}`]
		);
	});

	test('never stores a "gone" snapshot from before the latest snapshot, whatever times a version is rendered at', async () => {
		const { client, sink, history } = setUp([
			page([{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}`, unpublishedTime: FEBRUARY }]),
			{
				...contactBox,
				versions: [contactBox.versions[0], { id: 'f2', time: '2026-02-15T00:00:00Z', html: '<p>Ny</p>' }],
			},
		]);
		const replayPage = createPageReplayer({
			xp: client,
			sink,
			publicOrigin: PUBLIC_ORIGIN,
			// Returns a time from after the page was unpublished, which createRenderTimeFinder() never does
			renderTimesOf: async ({ time }) => [time, MARCH],
			fetchFileAsOf: () => async () => {
				throw new Error('The page links to no file');
			},
		});

		await replayPage({ id: PAGE, locale: 'no' });

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${JANUARY}`, `page ${MARCH}`]
		);
	});

	test('stores no "gone" snapshot for a page that the archive has no snapshot of', async () => {
		const { replay, sink } = setUp([
			page([{ id: 'v1', time: JANUARY, html: '<p>Lenke</p>', notAPage: true, unpublishedTime: FEBRUARY }]),
		]);

		await replay();

		assert.deepEqual(sink.snapshots, []);
	});
});

describe('a version that was published later than it was saved', () => {
	test('gets a snapshot with the time of the commit that published it, and is asked for as of that time', async () => {
		const { replay, sink, xp, history } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Første</p>' },
				// Saved on 1 February, and published on 10 February
				{ id: 'v2', time: FEBRUARY, committedTime: '2026-02-10T08:00:00.500Z', html: '<p>Andre</p>' },
			]),
		]);

		await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><p>Første</p></main>' },
			{ capturedAt: '2026-02-10T08:00:00.500Z', status: 'page', html: '<main><p>Andre</p></main>' },
		]);
		// The version of a snapshot has the time XP has for the version, which is the time it was saved
		assert.deepEqual((sink.snapshots[1] as PageSnapshot).version, { id: 'v2', time: FEBRUARY });
		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => params.time),
			[undefined, '2026-01-01T00:00:00Z', '2026-02-10T08:00:00Z']
		);
	});

	test('gets a snapshot with the time it was scheduled for, when it was scheduled', async () => {
		const { replay, history } = setUp([
			// Saved and scheduled on 1 January, for 1 February
			page([{ id: 'v1', time: JANUARY, publishFrom: FEBRUARY, html: '<p>Planlagt</p>' }]),
		]);

		await replay();

		assert.deepEqual(history(KEY), [{ capturedAt: FEBRUARY, status: 'page', html: '<main><p>Planlagt</p></main>' }]);
	});

	test('is rendered with shared content as it was when the version was published, and not at a change from before that', async () => {
		const { replay, history } = setUp([
			// Saved on 1 January, and published on 1 March. The fragment was changed on 1 February.
			page([{ id: 'v1', time: JANUARY, committedTime: MARCH, html: `<h1>Dagpenger</h1>{${FRAGMENT}}` }]),
			contactBox,
		]);

		const report = await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: MARCH, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 34</p></main>' },
		]);
		assert.equal(report.renders, 1);
	});

	test('leaves the version before it as the published one until then, and does not render that version as of a time after the next one was saved', async () => {
		const { replay, sink, history, leftOut, xp, slowAudit } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}` },
				// Saved on 1 March, and published on 10 March
				{
					id: 'v2',
					time: MARCH,
					committedTime: '2026-03-10T00:00:00Z',
					html: `<h1>Dagpenger i dag</h1>{${FRAGMENT}}`,
				},
			]),
			{
				...contactBox,
				versions: [
					...contactBox.versions,
					// The fragment was changed again at the time the second version of the page was saved, and on 5 March
					{ id: 'f3', time: MARCH, html: '<p>Ring 55 55 33 35</p>' },
					{ id: 'f4', time: '2026-03-05T00:00:00Z', html: '<p>Ring 55 55 33 36</p>' },
				],
			},
		]);
		const notWaitedFor = slowAudit();

		const report = await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 33</p></main>' },
			{ capturedAt: FEBRUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 34</p></main>' },
			// Visitors got the first version with the new fragment from 1 March to 10 March. XP makes the page for
			// those times from the second version, so they are not rendered.
			{
				capturedAt: '2026-03-10T00:00:00.000Z',
				status: 'page',
				html: '<main><h1>Dagpenger i dag</h1><p>Ring 55 55 33 36</p></main>',
			},
		]);
		assert.deepEqual(
			sink.snapshots.map((snapshot) => (snapshot as PageSnapshot).version?.id),
			['v1', 'v1', 'v2']
		);
		assert.deepEqual(leftOut(), [
			{ key: KEY, path: '/dagpenger', what: 'render', reason: 'next-version-saved', version: 'v1', asOf: MARCH },
			{
				key: KEY,
				path: '/dagpenger',
				what: 'render',
				reason: 'next-version-saved',
				version: 'v1',
				asOf: '2026-03-05T00:00:00.000Z',
			},
		]);
		assert.equal(report.skipped, 2);
		assert.equal(report.leftOut, 2);
		assert.equal(report.renders, 3);
		assert.deepEqual(notWaitedFor, []);
		assert.deepEqual(
			xp.requestsTo('content').flatMap(({ params }) => (params.versionId === 'v1' ? [params.time] : [])),
			['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z']
		);
	});

	test('is not rendered as of a time in the same second as its next version was saved, because XP reads a time in whole seconds', async () => {
		const { replay, history, leftOut } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}` },
				// Saved 0.7 seconds into 1 March, and published on 10 March
				{
					id: 'v2',
					time: '2026-03-01T00:00:00.700Z',
					committedTime: '2026-03-10T00:00:00Z',
					html: `<h1>Dagpenger i dag</h1>{${FRAGMENT}}`,
				},
			]),
			{
				...contactBox,
				versions: [
					...contactBox.versions,
					// The fragment was changed 0.2 seconds into 1 March: before the second version of the page was saved,
					// and in the same second
					{ id: 'f3', time: '2026-03-01T00:00:00.200Z', html: '<p>Ring 55 55 33 35</p>' },
				],
			},
		]);

		await replay();

		// For 1 March at 00:00:00, XP makes the page from the second version, which was published on 10 March
		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 33</p></main>' },
			{ capturedAt: FEBRUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 34</p></main>' },
			{
				capturedAt: '2026-03-10T00:00:00.000Z',
				status: 'page',
				html: '<main><h1>Dagpenger i dag</h1><p>Ring 55 55 33 35</p></main>',
			},
		]);
		assert.deepEqual(leftOut(), [
			{
				key: KEY,
				path: '/dagpenger',
				what: 'render',
				reason: 'next-version-saved',
				version: 'v1',
				asOf: '2026-03-01T00:00:00.200Z',
			},
		]);
	});

	test('is left out when it was scheduled, and the next version was saved before that time and published after it', async () => {
		const { replay, history, leftOut, xp, lines, slowAudit } = setUp([
			page([
				// Scheduled on 1 January, for 1 March
				{ id: 'v1', time: JANUARY, publishFrom: MARCH, html: '<p>Planlagt</p>' },
				// An edit of it that was saved on 1 February, and published on 1 April
				{ id: 'v2', time: FEBRUARY, committedTime: APRIL, publishFrom: MARCH, html: '<p>Endret</p>' },
			]),
		]);
		const notWaitedFor = slowAudit();

		const report = await replay();

		// The first version was the published one from 1 March to 1 April. XP makes the page for 1 March from the
		// second version.
		assert.deepEqual(history(KEY), [{ capturedAt: APRIL, status: 'page', html: '<main><p>Endret</p></main>' }]);
		assert.deepEqual(leftOut(), [
			{ key: KEY, path: '/dagpenger', what: 'version', reason: 'next-version-saved', version: 'v1', asOf: MARCH },
		]);
		assert.equal(report.skipped, 1);
		assert.equal(report.leftOut, 1);
		assert.deepEqual(notWaitedFor, []);
		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => params.versionId),
			[undefined, 'v2']
		);
		assert.deepEqual(
			lines.filter(({ level }) => level === 'warn'),
			[
				{
					level: 'warn',
					message: 'XP can not return a version as it was when it was the published one. It was left out.',
					details: [{ key: KEY, version: 'v1', asOf: MARCH }],
				},
			]
		);
	});

	test('is rendered as of the time it was published only, when the times to render it at can not be found, with skipFailedRenders', async () => {
		const { client, sink, history, xp } = setUp([
			// Saved on 1 January, and published on 1 February
			page([{ id: 'v1', time: JANUARY, committedTime: FEBRUARY, html: '<p>Tekst</p>' }]),
		]);
		const replayPage = createPageReplayer({
			xp: client,
			sink,
			publicOrigin: PUBLIC_ORIGIN,
			renderTimesOf: async () => {
				throw new Error('Fant ikke tidene');
			},
			fetchFileAsOf: () => async () => {
				throw new Error('The page links to no file');
			},
			skipFailedRenders: true,
		});

		await replayPage({ id: PAGE, locale: 'no' });

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[FEBRUARY]
		);
		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => params.time),
			[undefined, '2026-02-01T00:00:00Z']
		);
	});

	test('has the time it was published in its line of the audit, when it is not a page and when XP fails for it', async () => {
		const { replay, leftOut, xp } = setUp([
			page([
				{ id: 'v1', time: JANUARY, committedTime: '2026-01-10T00:00:00Z', html: '<p>Lenke</p>', notAPage: true },
				{ id: 'v2', time: FEBRUARY, committedTime: '2026-02-10T00:00:00Z', html: '<p>Side</p>' },
			]),
		]);
		xp.fail('versionId=v2', 500);

		await replay({ skipFailedRenders: true });

		assert.deepEqual(
			leftOut().map(({ reason, version, asOf }) => ({ reason, version, asOf })),
			[
				{ reason: 'not-a-page', version: 'v1', asOf: '2026-01-10T00:00:00.000Z' },
				{ reason: 'not-read', version: 'v2', asOf: '2026-02-10T00:00:00.000Z' },
			]
		);
	});

	test('gets a "gone" snapshot at the time the page was unpublished after it', async () => {
		const { replay, history } = setUp([
			page([
				// Saved on 1 January, published on 1 February, and unpublished on 1 March
				{ id: 'v1', time: JANUARY, committedTime: FEBRUARY, html: '<p>Tekst</p>', unpublishedTime: MARCH },
			]),
		]);

		await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${FEBRUARY}`, `gone ${MARCH}`]
		);
	});
});

describe('a version that has never been the published one', () => {
	test('is left out with a line when it was scheduled, and the page was unpublished before that time', async () => {
		const { replay, history, leftOut, xp, lines, slowAudit } = setUp([withACancelledSchedule()]);
		const notWaitedFor = slowAudit();

		const report = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${JANUARY}`, 'gone 2026-01-20T00:00:00.000Z', `page ${APRIL}`]
		);
		assert.deepEqual(leftOut(), [
			{ key: KEY, path: '/dagpenger', what: 'version', reason: 'never-public', version: 'v2', asOf: MARCH },
		]);
		assert.equal(report.versions, 3);
		assert.equal(report.skipped, 1);
		assert.equal(report.leftOut, 1);
		assert.equal(report.renders, 2);
		assert.deepEqual(notWaitedFor, []);
		// XP is not asked for the version
		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => params.versionId),
			[undefined, 'v1', 'v3']
		);
		assert.deepEqual(
			lines.find(({ message }) => message.startsWith('A version has never been the published one'))?.details,
			[{ key: KEY, version: 'v2', reason: 'never-public' }]
		);
	});

	test('gets no line from a later run, when the archive has the page from the time the version was scheduled for, or later', async () => {
		const laterTime = setUp([withACancelledSchedule()]);
		const sameTime = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Første</p>', unpublishedTime: '2026-01-20T00:00:00Z' },
				// Scheduled for 1 March, and unpublished on 10 February
				{
					id: 'v2',
					time: FEBRUARY,
					publishFrom: MARCH,
					html: '<p>Planlagt</p>',
					unpublishedTime: '2026-02-10T00:00:00Z',
				},
				// Published at the very time the version before it was scheduled for
				{ id: 'v3', time: MARCH, html: '<p>Tredje</p>' },
			]),
		]);

		for (const { replay, leftOut } of [laterTime, sameTime]) {
			// oxlint-disable-next-line no-await-in-loop -- one replay at a time
			await replay();
			// oxlint-disable-next-line no-await-in-loop -- one replay at a time
			const again = await replay();

			assert.equal(leftOut().length, 1);
			assert.equal(again.skipped, 0);
			assert.equal(again.leftOut, 0);
		}
	});

	test('is left out with another reason when it is scheduled for a time that has not come, in each run until then', async () => {
		const { replay, history, leftOut } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Første</p>', unpublishedTime: FEBRUARY },
				{ id: 'v2', time: MARCH, publishFrom: '2999-01-01T00:00:00Z', html: '<p>Kommer</p>' },
			]),
		]);

		const report = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${JANUARY}`, `gone ${FEBRUARY}`]
		);
		const line = {
			key: KEY,
			path: '/dagpenger',
			what: 'version',
			reason: 'not-public-yet',
			version: 'v2',
			asOf: '2999-01-01T00:00:00.000Z',
		};
		assert.deepEqual(leftOut(), [line]);
		assert.equal(report.skipped, 1);

		// The archive has nothing from that time or later, so the next run stores the line again
		await replay();
		assert.deepEqual(leftOut(), [line, line]);
	});
});

describe('shared content', () => {
	test('also stores a snapshot for the time a fragment on the page was changed: 1 January, 1 February and 1 March', async () => {
		const { replay, sink, history } = setUp([pageWithContactBox, contactBox]);

		const report = await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 33</p></main>' },
			{ capturedAt: FEBRUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 34</p></main>' },
			{ capturedAt: MARCH, status: 'page', html: '<main><h1>Dagpenger i dag</h1><p>Ring 55 55 33 34</p></main>' },
		]);
		// The snapshot from 1 February is the version from 1 January, with the fragment as it was on 1 February
		assert.deepEqual((sink.snapshots[1] as PageSnapshot).version, { id: 'v1', time: JANUARY });
		assert.equal(report.renders, 3);
	});

	test('renders each version only at the changes from the time it was the published one', async () => {
		const { replay, sink, history } = setUp([
			pageWithContactBox,
			// The fragment was changed on 1 February, and again on 1 April
			{ ...contactBox, versions: [...contactBox.versions, { id: 'f3', time: APRIL, html: '<p>Ring 55 55 33 35</p>' }] },
		]);

		await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 33</p></main>' },
			{ capturedAt: FEBRUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 34</p></main>' },
			{ capturedAt: MARCH, status: 'page', html: '<main><h1>Dagpenger i dag</h1><p>Ring 55 55 33 34</p></main>' },
			{ capturedAt: APRIL, status: 'page', html: '<main><h1>Dagpenger i dag</h1><p>Ring 55 55 33 35</p></main>' },
		]);
		assert.deepEqual(
			sink.snapshots.map((snapshot) => (snapshot as PageSnapshot).version?.id),
			['v1', 'v1', 'v2', 'v2']
		);
	});

	test('does not render a version at a change to shared content from after the page was unpublished', async () => {
		const { replay, history } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}`, unpublishedTime: '2026-01-15T00:00:00Z' },
				{ id: 'v2', time: MARCH, html: `<h1>Dagpenger i dag</h1>{${FRAGMENT}}` },
			]),
			contactBox,
		]);

		await replay();

		// The fragment was changed on 1 February, when the page was unpublished
		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${JANUARY}`, 'gone 2026-01-15T00:00:00.000Z', `page ${MARCH}`]
		);
	});

	test('follows the shared content of a version until the next version when XP dates its unpublishing before the version', async () => {
		const { replay, history } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}`, unpublishedTime: '2025-06-01T00:00:00Z' },
				{ id: 'v2', time: MARCH, html: `<h1>Dagpenger i dag</h1>{${FRAGMENT}}` },
			]),
			contactBox,
		]);

		await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${JANUARY}`, `page ${FEBRUARY}`, `page ${MARCH}`]
		);
	});

	test('renders each version at its own time only when followSharedContent is false, and misses the change in February', async () => {
		const { replay, history, xp } = setUp([pageWithContactBox, contactBox]);

		await replay({ followSharedContent: false });

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, MARCH]
		);
		assert.equal(xp.requestsTo('content').filter(({ params }) => params.id === FRAGMENT).length, 0);
	});

	// Found by the first run against XP, on 2026-12-01: an editorial page was changed twice between two versions of the
	// office page that shows it. The office page then had both changes first in the snapshot of its next version.
	test('also stores a snapshot of an office page for each time its editorial page was changed', async () => {
		const EDITORIAL = 'ffffffff-0000-4000-8000-000000000001';
		const { replay, sink, history } = setUp([
			{
				id: PAGE,
				type: 'no.nav.navno:office-page',
				publicPath: '/kontor/nav-agder',
				editorial: EDITORIAL,
				versions: [
					{ id: 'v1', time: JANUARY, html: '<h1>Nav Agder</h1>' },
					{ id: 'v2', time: APRIL, html: '<h1>Nav Agder</h1><p>Ny adresse</p>' },
				],
			},
			{
				id: EDITORIAL,
				type: 'no.nav.navno:office-editorial-page',
				publicPath: '/kontor/editorial-mappe/lokalkontor',
				versions: [
					{ id: 'e1', time: '2025-12-01T00:00:00Z', html: '<h2>Hva kan vi hjelpe med?</h2>' },
					{ id: 'e2', time: FEBRUARY, html: '<h2>Hva kan vi hjelpe deg med?</h2>' },
					{ id: 'e3', time: MARCH, html: '<h2>Dette kan vi hjelpe deg med</h2>' },
				],
			},
		]);

		await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><h1>Nav Agder</h1><h2>Hva kan vi hjelpe med?</h2></main>' },
			{
				capturedAt: FEBRUARY,
				status: 'page',
				html: '<main><h1>Nav Agder</h1><h2>Hva kan vi hjelpe deg med?</h2></main>',
			},
			{
				capturedAt: MARCH,
				status: 'page',
				html: '<main><h1>Nav Agder</h1><h2>Dette kan vi hjelpe deg med</h2></main>',
			},
			{
				capturedAt: APRIL,
				status: 'page',
				html: '<main><h1>Nav Agder</h1><p>Ny adresse</p><h2>Dette kan vi hjelpe deg med</h2></main>',
			},
		]);
		// The snapshots from February and March are the version from January, with the editorial page as it was then
		const ofOfficePage = sink.snapshots.filter((snapshot) => snapshot.key === KEY) as PageSnapshot[];
		assert.deepEqual(
			ofOfficePage.map((snapshot) => snapshot.version?.id),
			['v1', 'v1', 'v1', 'v2']
		);
		// The editorial page is a page too, and has a history of its own
		assert.equal(history(`${EDITORIAL}:no`).length, 3);
	});

	test('stores a snapshot for a change that reaches the page through a chain: a global value in a fragment', async () => {
		const { replay, history } = setUp([
			page([{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}` }]),
			{
				id: FRAGMENT,
				type: 'portal:fragment',
				versions: [{ id: 'f1', time: '2025-12-01T00:00:00Z', html: `<p>Satsen er {${GLOBAL_VALUE}} kroner</p>` }],
			},
			{
				id: GLOBAL_VALUE,
				type: 'no.nav.navno:global-value-set',
				versions: [
					{ id: 'g1', time: '2025-11-01T00:00:00Z', html: '600' },
					{ id: 'g2', time: MARCH, html: '650' },
				],
			},
		]);

		await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Satsen er 600 kroner</p></main>' },
			{ capturedAt: MARCH, status: 'page', html: '<main><h1>Dagpenger</h1><p>Satsen er 650 kroner</p></main>' },
		]);
	});
});

describe('shared content that was published later than it was saved', () => {
	test('changes the page at the time the fragment was published, and not at the time it was saved', async () => {
		const { replay, history } = setUp([
			pageWithFragment(),
			{
				id: FRAGMENT,
				type: 'portal:fragment',
				versions: [
					{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>Ring 55 55 33 33</p>' },
					// Saved on 1 February, and published on 10 February
					{ id: 'f2', time: FEBRUARY, committedTime: '2026-02-10T00:00:00Z', html: '<p>Ring 55 55 33 34</p>' },
				],
			},
		]);

		await replay();

		assert.deepEqual(history(KEY), [
			{ capturedAt: JANUARY, status: 'page', html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 33</p></main>' },
			{
				capturedAt: '2026-02-10T00:00:00.000Z',
				status: 'page',
				html: '<main><h1>Dagpenger</h1><p>Ring 55 55 33 34</p></main>',
			},
		]);
	});

	test('changes the page at the time the fragment was scheduled for', async () => {
		const { replay, history } = setUp([
			pageWithFragment(),
			{
				id: FRAGMENT,
				type: 'portal:fragment',
				versions: [
					{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>Ring 55 55 33 33</p>' },
					// Scheduled on 1 February, for 1 March
					{ id: 'f2', time: FEBRUARY, publishFrom: MARCH, html: '<p>Ring 55 55 33 34</p>' },
				],
			},
		]);

		await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, MARCH]
		);
	});

	test('does not change the page when the version of the fragment was never public', async () => {
		const { replay, history } = setUp([
			pageWithFragment(),
			{
				id: FRAGMENT,
				type: 'portal:fragment',
				versions: [
					{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>Ring 55 55 33 33</p>' },
					// Scheduled on 1 February for 1 April, and unpublished on 1 March
					{ id: 'f2', time: FEBRUARY, publishFrom: APRIL, unpublishedTime: MARCH, html: '<p>Ring 55 55 33 34</p>' },
				],
			},
		]);

		const report = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY]
		);
		assert.equal(report.renders, 1);
	});
});

describe('the files that a page links to', () => {
	test('stores a file as it was at the time of the render, from the attachment service', async () => {
		const { replay, sink, xp } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` },
				{ id: 'v2', time: MARCH, html: `<p><a href="{file:${FILE}}">Tall for mars</a></p>` },
			]),
			file([
				{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' },
				{ id: 'm2', time: FEBRUARY, bytes: 'PDF fra februar' },
			]),
		]);

		const report = await replay({ followSharedContent: false });

		const december = linkTo(FILE, 'PDF fra desember', 'tall.pdf');
		const february = linkTo(FILE, 'PDF fra februar', 'tall.pdf');
		assert.deepEqual(
			sink.snapshots.map((snapshot) => (snapshot as PageSnapshot).files.map(({ url }) => url)),
			[[december], [february]]
		);
		assert.deepEqual(
			[...sink.files.values()].map(({ file: stored }) => stored),
			[
				{
					id: `${FILE}:${sha1('PDF fra desember')}`,
					sha256: sha256('PDF fra desember'),
					name: 'tall.pdf',
					size: 16,
					url: december,
					// The time the page was rendered as of
					storedAt: JANUARY,
					mediaType: 'application/pdf',
				},
				{
					id: `${FILE}:${sha1('PDF fra februar')}`,
					sha256: sha256('PDF fra februar'),
					name: 'tall.pdf',
					size: 15,
					url: february,
					storedAt: MARCH,
					mediaType: 'application/pdf',
				},
			]
		);
		assert.deepEqual(
			[...sink.files.values()].map(({ bytes }) => Buffer.from(bytes).toString()),
			['PDF fra desember', 'PDF fra februar']
		);
		assert.deepEqual(
			xp.requestsTo('attachment').map(({ params }) => params.versionId),
			['m1', 'm2']
		);
		assert.equal(report.filesStored, 2);
		assert.equal(report.filesMissing, 0);
	});

	test('stores a file as it was at the time of a render for a change to shared content, and not as it was when the version was saved', async () => {
		const { replay, sink } = setUp([
			page([{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>{${FRAGMENT}}` }]),
			// The fragment was changed on 1 February
			contactBox,
			file([
				{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' },
				{ id: 'm2', time: '2026-01-15T00:00:00Z', bytes: 'PDF fra januar' },
			]),
		]);

		const report = await replay();

		// The page as it was on 1 February links to the file from 15 January
		assert.deepEqual(
			[...sink.files.keys()],
			[`${FILE}:${sha1('PDF fra desember')}`, `${FILE}:${sha1('PDF fra januar')}`]
		);
		assert.equal(sink.files.get(`${FILE}:${sha1('PDF fra januar')}`)?.file.storedAt, FEBRUARY);
		assert.equal(report.filesMissing, 0);
	});

	test('counts a file as missing, and stores nothing, when the link has the fingerprint of another version of the file', async () => {
		// XP writes the link in the version from January with the fingerprint that the file has today
		const { replay, sink, lines } = setUp(
			[
				page([{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` }]),
				file([
					{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' },
					{ id: 'm2', time: FEBRUARY, bytes: 'PDF fra februar' },
				]),
			],
			{ linkFingerprints: 'latest' }
		);

		const report = await replay();

		assert.equal(sink.files.size, 0);
		assert.equal(report.filesMissing, 1);
		// The page is stored, and its snapshot lists the file
		assert.equal((sink.snapshots[0] as PageSnapshot).files[0]?.id, `${FILE}:${sha1('PDF fra februar')}`);
		assert.deepEqual(lines.find(({ message }) => message === 'Could not store a file')?.details, [
			{
				file: linkTo(FILE, 'PDF fra februar', 'tall.pdf'),
				page: 'https://www.nav.no/dagpenger',
				reason: `The link has the fingerprint ${sha1('PDF fra februar')}, and the version of the file from 2025-12-01T00:00:00.000Z has ${sha1('PDF fra desember')}`,
			},
		]);
	});

	// Found by the third run against XP, on 2026-12-01: a page from 2019 with six files, and none of them was stored.
	// XP had no version of the files from the time of the version of the page, or from before it.
	test('stores a file whose only version in XP is from after the version of the page that links to it', async () => {
		const { replay, sink } = setUp(
			[
				page([{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` }]),
				file([{ id: 'm1', time: '2026-01-01T00:00:07Z', bytes: 'PDF fra januar' }]),
			],
			{ linkFingerprints: 'latest' }
		);

		const report = await replay();

		assert.equal(report.filesStored, 1);
		assert.equal(report.filesMissing, 0);
		assert.deepEqual([...sink.files.keys()], [`${FILE}:${sha1('PDF fra januar')}`]);
	});

	test('stores a file whose link has the fingerprint of today when the file has not been replaced', async () => {
		const { replay, sink } = setUp(
			[
				page([{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` }]),
				file([{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' }]),
			],
			{ linkFingerprints: 'latest' }
		);

		await replay();

		assert.deepEqual([...sink.files.keys()], [`${FILE}:${sha1('PDF fra desember')}`]);
	});

	test('does not fetch a file that the archive already has', async () => {
		const { replay, xp } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` },
				{ id: 'v2', time: FEBRUARY, html: `<p><a href="{file:${FILE}}">Tall</a> for i år</p>` },
			]),
			file([{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' }]),
		]);

		await replay();

		assert.equal(xp.requestsTo('attachment').length, 1);
	});

	test('lists a file that is not an attachment in XP in the snapshot, and neither stores it nor counts it as missing', async () => {
		const { replay, sink, xp } = setUp([
			page([
				{
					id: 'v1',
					time: JANUARY,
					html: '<p><a href="/no/statistikk/tall.pdf">Tall</a> <a href="https://www.ssb.no/tabell.csv">SSB</a></p>',
				},
			]),
		]);

		const report = await replay();

		assert.deepEqual(
			(sink.snapshots[0] as PageSnapshot).files.map(({ url }) => url),
			['https://www.nav.no/no/statistikk/tall.pdf', 'https://www.ssb.no/tabell.csv']
		);
		assert.equal(sink.files.size, 0);
		assert.equal(report.filesMissing, 0);
		assert.equal(xp.requestsTo('attachment').length, 0);
	});
});

describe('a file whose version was published later than it was saved', () => {
	test('is fetched as the version that was saved last at the time of the render, which XP writes the link from', async () => {
		const { replay, sink, xp } = setUp([
			pageWithLink(),
			file([
				{ id: 'm1', time: JANUARY, bytes: 'PDF fra januar' },
				// Saved on 1 February, and published on 1 April
				{ id: 'm2', time: FEBRUARY, committedTime: APRIL, bytes: 'PDF fra februar' },
			]),
		]);

		const report = await replay({ followSharedContent: false });

		assert.deepEqual(
			xp.requestsTo('attachment').map(({ params }) => params.versionId),
			['m2']
		);
		assert.deepEqual(
			[...sink.files.values()].map(({ bytes }) => Buffer.from(bytes).toString()),
			['PDF fra februar']
		);
		assert.equal(report.filesStored, 1);
		assert.equal(report.filesMissing, 0);
	});

	test('is not stored as a version that was never public', async () => {
		const { replay, sink, leftOut } = setUp([
			pageWithLink(),
			file([
				{ id: 'm1', time: JANUARY, bytes: 'PDF fra januar' },
				// Scheduled on 1 February for 1 May, and unpublished on 1 April. XP writes the link from this version.
				{
					id: 'm2',
					time: FEBRUARY,
					publishFrom: '2026-05-01T00:00:00Z',
					unpublishedTime: APRIL,
					bytes: 'PDF som aldri ble publisert',
				},
			]),
		]);

		const report = await replay({ followSharedContent: false });

		assert.equal(sink.files.size, 0);
		assert.equal(report.filesStored, 0);
		assert.equal(report.filesMissing, 1);
		assert.deepEqual(
			leftOut().map(({ what, reason, detail }) => ({ what, reason, detail })),
			[
				{
					what: 'file',
					reason: 'not-stored',
					detail: `The link has the fingerprint ${sha1('PDF som aldri ble publisert')}, and the version of the file from ${JANUARY} has ${sha1('PDF fra januar')}`,
				},
			]
		);
	});
});

describe('a run that is started again', () => {
	test('stores nothing the second time, and renders nothing that is at or before the latest snapshot', async () => {
		const { replay, sink, xp } = setUp([threeVersions()]);
		await replay();
		xp.requests.length = 0;

		const report = await replay();

		assert.equal(sink.snapshots.length, 3);
		assert.equal(report.stored, 0);
		assert.equal(xp.requestsTo('render').length, 0);
		// XP is asked for the list of versions, and for the last version, which is the published one until now. It is
		// not asked for the two versions whose time in the archive has ended.
		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => params.versionId),
			[undefined, 'v3']
		);
	});

	test('continues a page after its latest snapshot when the run before it stopped in the middle of the page', async () => {
		const { replay, xp, history } = setUp([threeVersions()]);
		xp.fail('versionId=v3', 500);
		const stopped = await replay();
		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, FEBRUARY]
		);
		assert.equal(stopped.failed, 1);

		xp.recover();
		const continued = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, FEBRUARY, MARCH]
		);
		assert.equal(continued.renders, 1);
		assert.equal(continued.stored, 1);
	});

	test('stores a page that is published again as it was, also when the sink has the hash of the page for its "gone" snapshot', async () => {
		const { replay, sink, xp, history } = setUp([
			page([{ id: 'v1', time: JANUARY, html: '<p>Tekst</p>', unpublishedTime: FEBRUARY }]),
		]);
		await replay();
		// A sink may keep the hash of the last page in its summary of a `gone` snapshot
		const { hash } = sink.snapshots[0] as PageSnapshot;
		const { latestSnapshot } = sink;
		sink.latestSnapshot = async (key) => {
			const summary = await latestSnapshot(key);
			return summary?.status === 'gone' ? { ...summary, hash } : summary;
		};
		xp.contents[0]?.versions.push({ id: 'v2', time: MARCH, html: '<p>Tekst</p>' });

		await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, status }) => `${status} ${capturedAt}`),
			[`page ${JANUARY}`, `gone ${FEBRUARY}`, `page ${MARCH}`]
		);
	});

	test('stores nothing for a page that the live ingester has captured', async () => {
		const { replay, sink } = setUp([threeVersions()]);
		await sink.putSnapshot({
			key: KEY,
			number: 1,
			status: 'gone',
			capturedAt: '2026-12-01T10:00:00.000Z',
			cause: 'sweep',
			url: 'https://www.nav.no/dagpenger',
		});

		const report = await replay();

		assert.equal(sink.snapshots.length, 1);
		assert.equal(report.renders, 0);
		assert.equal(report.stored, 0);
	});

	test('continues in the middle of a version: renders it only at the changes of shared content after the latest snapshot', async () => {
		const { replay, xp, history } = setUp([
			page([{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}` }]),
			{
				id: FRAGMENT,
				type: 'portal:fragment',
				versions: [
					{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>A</p>' },
					{ id: 'f2', time: FEBRUARY, html: '<p>B</p>' },
				],
			},
		]);
		// XP fails for the page as it was when the fragment was changed
		xp.fail('time=2026-02-01', 500);
		await replay();
		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY]
		);

		xp.recover();
		const continued = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt, html }) => `${capturedAt} ${html}`),
			[`${JANUARY} <main><h1>Dagpenger</h1><p>A</p></main>`, `${FEBRUARY} <main><h1>Dagpenger</h1><p>B</p></main>`]
		);
		assert.equal(continued.renders, 1);
	});
});

describe('a version that XP or the frontend fails for', () => {
	test('stops the replay of the page, keeps what was stored before it, and gives the reason', async () => {
		const { replay, xp, history, lines } = setUp([threeVersions()]);
		xp.fail('versionId=v2', 500);

		const report = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY]
		);
		assert.equal(report.failed, 1);
		assert.equal(report.replayed, 0);
		assert.deepEqual(lines.find(({ level }) => level === 'error')?.details, [
			{ key: KEY, reason: `XP's content service answered 500 for ${PAGE}:no:v2: Fake failure` },
		]);
	});

	test('stops the replay of the page when the frontend fails to render a version', async () => {
		const { replay, xp, history, lines } = setUp([threeVersions()]);
		xp.fail('/render-from-props', 500);

		const report = await replay();

		assert.deepEqual(history(KEY), []);
		assert.equal(report.failed, 1);
		assert.deepEqual(lines.find(({ level }) => level === 'error')?.details, [
			{ key: KEY, reason: `The frontend answered 500 when rendering ${PAGE}: Fake failure` },
		]);
	});

	test('leaves the version out with a warning, and replays the versions after it, with skipFailedRenders', async () => {
		const { replay, xp, history, lines } = setUp([threeVersions()]);
		xp.fail('versionId=v2', 500);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, MARCH]
		);
		assert.equal(report.failed, 0);
		assert.equal(report.replayed, 1);
		assert.equal(report.skipped, 1);
		assert.deepEqual(lines.find(({ level }) => level === 'warn')?.details, [
			{
				key: KEY,
				version: 'v2',
				asOf: FEBRUARY,
				reason: `XP's content service answered 500 for ${PAGE}:no:v2: Fake failure`,
			},
		]);
	});

	test('stops the replay of the page when the sink fails, also with skipFailedRenders', async () => {
		const { replay, sink, lines } = setUp([threeVersions()]);
		sink.putSnapshot = async () => {
			throw new Error('OpenSearch answered 503 for PUT /ingestion-snapshots-v1/_create/x');
		};

		const report = await replay({ skipFailedRenders: true });

		assert.equal(report.failed, 1);
		assert.match(JSON.stringify(lines.find(({ level }) => level === 'error')?.details), /OpenSearch answered 503/);
	});

	test('stops the replay of the page when XP fails for the versions of a fragment that a version uses', async () => {
		const { replay, xp, history } = setUp([pageWithContactBox, contactBox]);
		xp.fail(`id=${FRAGMENT}`, 500);

		const report = await replay();

		assert.deepEqual(history(KEY), []);
		assert.equal(report.failed, 1);
	});

	test('replays the page without the changes to a fragment that XP fails for, with one warning, with skipFailedRenders', async () => {
		const { replay, xp, history, lines } = setUp([pageWithContactBox, contactBox]);
		xp.fail(`id=${FRAGMENT}`, 500);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, MARCH]
		);
		assert.equal(report.failed, 0);
		// One warning, although both versions of the page use the fragment
		assert.deepEqual(
			lines.filter(({ level }) => level === 'warn').map(({ message, details }) => ({ message, details })),
			[
				{
					message: 'Could not list the versions of shared content. Its changes are not followed.',
					details: [
						{ content: `${FRAGMENT}:no`, reason: `XP's content service answered 500 for ${FRAGMENT}:no: Fake failure` },
					],
				},
			]
		);
	});

	test('renders a version at its own time only, with a warning, when the times to render it at can not be found, with skipFailedRenders', async () => {
		const { client, sink, logger, lines, history } = setUp([pageWithContactBox, contactBox]);
		const replayPage = createPageReplayer({
			xp: client,
			sink,
			publicOrigin: PUBLIC_ORIGIN,
			renderTimesOf: async () => {
				throw new Error('Fant ikke tidene');
			},
			fetchFileAsOf: () => async () => {
				throw new Error('The page links to no file');
			},
			skipFailedRenders: true,
			logger,
		});

		const outcome = await replayPage({ id: PAGE, locale: 'no' });

		assert.equal(outcome.error, undefined);
		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, MARCH]
		);
		assert.deepEqual(
			lines.filter(({ level }) => level === 'warn').map(({ message, details }) => ({ message, details })),
			['v1', 'v2'].map((version) => ({
				message: 'Could not find the changes to the shared content of a version. It is rendered at its own time only.',
				details: [{ key: KEY, version, reason: 'Fant ikke tidene' }],
			}))
		);
	});

	test('leaves out a render, and counts it, when XP has the version at its own time and not at a later time', async () => {
		const { replay, xp, history } = setUp([pageWithContactBox, contactBox]);
		// XP answers 404 for the page as it was when the fragment was changed
		xp.fail('time=2026-02-01', 404);

		const report = await replay();

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY, MARCH]
		);
		assert.equal(report.skipped, 1);
		assert.equal(report.failed, 0);
	});
});

// A page with a version from 1 January that links to a file, and one from 1 March that links to the same file with
// other text around the link. The file is replaced on 1 April, and XP writes every link with the fingerprint that the
// file has today, so neither version of the page gets the file that its link names.
const pageWithAReplacedFile = () => [
	page([
		{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` },
		{ id: 'v2', time: MARCH, html: `<p><a href="{file:${FILE}}">Tall for mars</a></p>` },
	]),
	file([
		{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' },
		{ id: 'm2', time: APRIL, bytes: 'PDF fra april' },
	]),
];

// A page with one version, which links to a file that has one version
const pageWithAFile = () => [
	page([{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` }]),
	file([{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' }]),
];

// The tests that make the audit slow check that the replay waited for every line: a line is stored before the replay
// goes on to what comes after it.
describe('the audit of what is left out of a page', () => {
	test('has no line for a page that nothing was left out of', async () => {
		const { replay, leftOut } = setUp([pageWithContactBox, contactBox]);

		const report = await replay();

		assert.deepEqual(leftOut(), []);
		assert.equal(report.leftOut, 0);
	});

	test('has a line for a version that is not a page, with the page, its path, the version and the time of the version', async () => {
		const { replay, leftOut, slowAudit, history } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Lenke</p>', notAPage: true },
				{ id: 'v2', time: FEBRUARY, html: '<p>Side</p>' },
			]),
		]);
		const notWaitedFor = slowAudit();

		const report = await replay();

		assert.deepEqual(leftOut(), [
			{ key: KEY, path: '/dagpenger', what: 'version', reason: 'not-a-page', version: 'v1', asOf: JANUARY },
		]);
		assert.equal(report.leftOut, 1);
		assert.deepEqual(notWaitedFor, []);
		assert.equal(history(KEY).length, 1);
	});

	test('has the same line for a version without a public path, and for a version without render props', async () => {
		const { replay, leftOut } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Lenke</p>', publicPath: null },
				{ id: 'v2', time: FEBRUARY, html: '<p>Side</p>', withoutRenderProps: true },
			]),
		]);

		const report = await replay();

		assert.deepEqual(
			leftOut().map(({ what, reason, version, asOf }) => ({ what, reason, version, asOf })),
			[
				{ what: 'version', reason: 'not-a-page', version: 'v1', asOf: JANUARY },
				{ what: 'version', reason: 'not-a-page', version: 'v2', asOf: FEBRUARY },
			]
		);
		assert.equal(report.leftOut, 2);
		assert.equal(report.skipped, 2);
	});

	test('has a line for a version that XP lists and returns nothing for', async () => {
		const { replay, leftOut, slowAudit, xp, history } = setUp([threeVersions()]);
		const notWaitedFor = slowAudit();
		xp.fail('versionId=v2', 404);

		const report = await replay();

		assert.deepEqual(leftOut(), [
			{ key: KEY, path: '/dagpenger', what: 'version', reason: 'no-content', version: 'v2', asOf: FEBRUARY },
		]);
		assert.equal(report.leftOut, 1);
		assert.equal(report.skipped, 1);
		assert.deepEqual(notWaitedFor, []);
		assert.equal(history(KEY).length, 2);
	});

	test('has a line for a page that XP lists and has no content for', async () => {
		const { replay, leftOut, slowAudit, xp, pageLines } = setUp([
			page([{ id: 'v1', time: JANUARY, html: '<p>Tekst</p>' }]),
		]);
		const notWaitedFor = slowAudit();
		xp.fail(`content?id=${PAGE}`, 404);

		const report = await replay();

		assert.deepEqual(leftOut(), [{ key: KEY, path: '/dagpenger', what: 'page', reason: 'no-content' }]);
		assert.equal(report.leftOut, 1);
		// The line of the page has the count, so the replay waited for the line
		assert.equal(pageLines()[0]?.leftOut, 1);
		assert.deepEqual(notWaitedFor, []);
	});

	test('has a line for a version that XP fails for, with what XP answered, with skipFailedRenders', async () => {
		const { replay, leftOut, slowAudit, xp, history } = setUp([threeVersions()]);
		const notWaitedFor = slowAudit();
		xp.fail('versionId=v2', 500);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(leftOut(), [
			{
				key: KEY,
				path: '/dagpenger',
				what: 'version',
				reason: 'not-read',
				version: 'v2',
				asOf: FEBRUARY,
				detail: `XP's content service answered 500 for ${PAGE}:no:v2: Fake failure`,
			},
		]);
		assert.equal(report.leftOut, 1);
		assert.deepEqual(notWaitedFor, []);
		assert.equal(history(KEY).length, 2);
	});

	test('has no line for a version that XP fails for without skipFailedRenders: the replay of the page stops there', async () => {
		const { replay, leftOut, xp } = setUp([threeVersions()]);
		xp.fail('versionId=v2', 500);

		const report = await replay();

		assert.deepEqual(leftOut(), []);
		assert.equal(report.leftOut, 0);
		assert.equal(report.failed, 1);
	});

	test('has a line for a render that the frontend fails for, at the time of the version, with skipFailedRenders', async () => {
		const { replay, leftOut, slowAudit, xp, history } = setUp([threeVersions()]);
		const notWaitedFor = slowAudit();
		xp.fail('/render-from-props', 500, 1);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(leftOut(), [
			{
				key: KEY,
				path: '/dagpenger',
				what: 'render',
				reason: 'not-rendered',
				version: 'v1',
				asOf: JANUARY,
				detail: `The frontend answered 500 when rendering ${PAGE}: Fake failure`,
			},
		]);
		assert.equal(report.leftOut, 1);
		assert.deepEqual(notWaitedFor, []);
		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[FEBRUARY, MARCH]
		);
	});

	test('has a line for a render that XP fails for, at the time shared content changed, with skipFailedRenders', async () => {
		const { replay, leftOut, xp } = setUp([pageWithContactBox, contactBox]);
		// XP answers 500 for the page as it was when the fragment was changed
		xp.fail('time=2026-02-01', 500);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(leftOut(), [
			{
				key: KEY,
				path: '/dagpenger',
				what: 'render',
				reason: 'not-rendered',
				version: 'v1',
				asOf: FEBRUARY,
				detail: `XP's content service answered 500 for ${PAGE}:no:v1: Fake failure`,
			},
		]);
		assert.equal(report.leftOut, 1);
		assert.equal(report.skipped, 1);
	});

	test('has a line for a render that XP returns nothing for, at the time shared content changed', async () => {
		const { replay, leftOut, slowAudit, xp, history } = setUp([pageWithContactBox, contactBox]);
		const notWaitedFor = slowAudit();
		xp.fail('time=2026-02-01', 404);

		const report = await replay();

		assert.deepEqual(leftOut(), [
			{ key: KEY, path: '/dagpenger', what: 'render', reason: 'no-content', version: 'v1', asOf: FEBRUARY },
		]);
		assert.equal(report.leftOut, 1);
		assert.deepEqual(notWaitedFor, []);
		assert.equal(history(KEY).length, 2);
	});

	test('has a line for a render of a version that is a page at its own time, and not at the time shared content changed', async () => {
		const { client, sink, audit, leftOut, history } = setUp([pageWithContactBox, contactBox]);
		const replayPage = createPageReplayer({
			// As of 1 February, XP has no render props for the version
			xp: {
				...client,
				content: async (id, locale, version) => {
					const content = await client.content(id, locale, version);
					if (!content || version?.time !== FEBRUARY) return content;
					const { renderProps: _, ...withoutRenderProps } = content;
					return withoutRenderProps;
				},
			},
			sink,
			publicOrigin: PUBLIC_ORIGIN,
			renderTimesOf: async ({ time }) => (time === JANUARY ? [JANUARY, FEBRUARY] : [time]),
			fetchFileAsOf: () => async () => {
				throw new Error('The page links to no file');
			},
			audit,
		});

		const outcome = await replayPage({ id: PAGE, locale: 'no' });

		// The page was given without its path, so the line has none
		assert.deepEqual(leftOut(), [{ key: KEY, what: 'render', reason: 'not-a-page', version: 'v1', asOf: FEBRUARY }]);
		assert.equal(outcome.leftOut, 1);
		assert.equal(outcome.skipped, 1);
		assert.equal(history(KEY).length, 2);
	});

	test('has one line for shared content whose versions XP can not list, although two versions of the page use it, with skipFailedRenders', async () => {
		const { replay, leftOut, slowAudit, xp } = setUp([pageWithContactBox, contactBox]);
		const notWaitedFor = slowAudit();
		xp.fail(`id=${FRAGMENT}`, 500);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(leftOut(), [
			{
				key: KEY,
				path: '/dagpenger',
				what: 'shared-content',
				reason: 'not-read',
				// The first version of the page that uses it
				version: 'v1',
				content: `${FRAGMENT}:no`,
				detail: `XP's content service answered 500 for ${FRAGMENT}:no: Fake failure`,
			},
		]);
		assert.equal(report.leftOut, 1);
		// Not a version or a render: the versions of the page were rendered at their own times
		assert.equal(report.skipped, 0);
		assert.deepEqual(notWaitedFor, []);
	});

	test('has a line for each page that uses shared content that XP fails for, although XP is asked for it once', async () => {
		const { replay, leftOut, xp } = setUp([
			pageWithContactBox,
			page([{ id: 'w1', time: JANUARY, html: `<h1>AAP</h1>{${FRAGMENT}}` }], { id: OTHER_PAGE, publicPath: '/aap' }),
			contactBox,
		]);
		xp.fail(`id=${FRAGMENT}`, 500);

		await replay({ skipFailedRenders: true });

		assert.deepEqual(
			leftOut().map(({ key, version, content }) => ({ key, version, content })),
			[
				{ key: KEY, version: 'v1', content: `${FRAGMENT}:no` },
				{ key: `${OTHER_PAGE}:no`, version: 'w1', content: `${FRAGMENT}:no` },
			]
		);
		assert.equal(xp.requestsTo('content').filter(({ params }) => params.id === FRAGMENT).length, 1);
	});

	test('has a line with the version of shared content that XP can not return, with skipFailedRenders', async () => {
		const { replay, leftOut, xp, history } = setUp([pageWithContactBox, contactBox]);
		// The version of the fragment from December was the published one when the page got its version from January
		xp.fail('versionId=f1', 500);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(leftOut(), [
			{
				key: KEY,
				path: '/dagpenger',
				what: 'shared-content',
				reason: 'not-read',
				version: 'v1',
				content: `${FRAGMENT}:no`,
				contentVersion: 'f1',
				detail: `XP's content service answered 500 for ${FRAGMENT}:no:f1: Fake failure`,
			},
		]);
		assert.equal(report.leftOut, 1);
		// The change to the fragment itself is still followed
		assert.equal(history(KEY).length, 3);
	});

	test('has a line for each version of shared content that XP can not return', async () => {
		const { replay, leftOut, xp } = setUp([
			page([{ id: 'v1', time: '2025-11-15T00:00:00Z', html: `<h1>Dagpenger</h1>{${FRAGMENT}}` }]),
			// Each of the two first versions was the published one for a time after the version of the page
			{
				...contactBox,
				versions: [{ id: 'f0', time: '2025-11-01T00:00:00Z', html: '<p>Ring oss</p>' }, ...contactBox.versions],
			},
		]);
		xp.fail('versionId=f0', 500);
		xp.fail('versionId=f1', 500);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(
			leftOut().map(({ reason, content, contentVersion }) => ({ reason, content, contentVersion })),
			[
				{ reason: 'not-read', content: `${FRAGMENT}:no`, contentVersion: 'f0' },
				{ reason: 'not-read', content: `${FRAGMENT}:no`, contentVersion: 'f1' },
			]
		);
		assert.equal(report.leftOut, 2);
	});

	test('has a line for shared content that the page uses through other shared content: a global value in a fragment', async () => {
		const { replay, leftOut, xp } = setUp([
			page([{ id: 'v1', time: JANUARY, html: `<h1>Dagpenger</h1>{${FRAGMENT}}` }]),
			{
				id: FRAGMENT,
				type: 'portal:fragment',
				versions: [{ id: 'f1', time: '2025-12-01T00:00:00Z', html: `<p>Satsen er {${GLOBAL_VALUE}} kroner</p>` }],
			},
			{
				id: GLOBAL_VALUE,
				type: 'no.nav.navno:global-value-set',
				versions: [
					{ id: 'g1', time: '2025-11-01T00:00:00Z', html: '600' },
					{ id: 'g2', time: MARCH, html: '650' },
				],
			},
		]);
		// Only the request for the versions of the global value: the page as of a time has no `id=` with this id
		xp.fail(`content?id=${GLOBAL_VALUE}`, 500);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(leftOut(), [
			{
				key: KEY,
				path: '/dagpenger',
				what: 'shared-content',
				reason: 'not-read',
				version: 'v1',
				content: `${GLOBAL_VALUE}:no`,
				detail: `XP's content service answered 500 for ${GLOBAL_VALUE}:no: Fake failure`,
			},
		]);
		assert.equal(report.leftOut, 1);
		// The change to the global value in March was not found
		assert.equal(report.stored, 1);
	});

	test('has a line for each version whose times to render at could not be found, with skipFailedRenders', async () => {
		const { client, sink, audit, leftOut, slowAudit, history } = setUp([pageWithContactBox, contactBox]);
		const notWaitedFor = slowAudit();
		const replayPage = createPageReplayer({
			xp: client,
			sink,
			publicOrigin: PUBLIC_ORIGIN,
			renderTimesOf: async () => {
				throw new Error('Fant ikke tidene');
			},
			fetchFileAsOf: () => async () => {
				throw new Error('The page links to no file');
			},
			skipFailedRenders: true,
			audit,
		});

		const outcome = await replayPage({ id: PAGE, locale: 'no', publicPath: '/dagpenger' });

		assert.deepEqual(
			leftOut(),
			['v1', 'v2'].map((version) => ({
				key: KEY,
				path: '/dagpenger',
				what: 'shared-content',
				reason: 'not-followed',
				version,
				detail: 'Fant ikke tidene',
			}))
		);
		assert.equal(outcome.leftOut, 2);
		assert.deepEqual(notWaitedFor, []);
		assert.equal(history(KEY).length, 2);
	});

	test('has a line for a file that was not stored, with its URL, the render it was first met in, and the reason', async () => {
		const { replay, leftOut, slowAudit, sink } = setUp(
			[
				page([{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` }]),
				file([
					{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' },
					{ id: 'm2', time: FEBRUARY, bytes: 'PDF fra februar' },
				]),
			],
			{ linkFingerprints: 'latest' }
		);
		const notWaitedFor = slowAudit();

		const report = await replay();

		assert.deepEqual(leftOut(), [
			{
				key: KEY,
				path: '/dagpenger',
				what: 'file',
				reason: 'not-stored',
				version: 'v1',
				asOf: JANUARY,
				url: linkTo(FILE, 'PDF fra februar', 'tall.pdf'),
				detail: `The link has the fingerprint ${sha1('PDF fra februar')}, and the version of the file from 2025-12-01T00:00:00.000Z has ${sha1('PDF fra desember')}`,
			},
		]);
		assert.equal(report.leftOut, 1);
		assert.equal(report.filesMissing, 1);
		// The snapshot was stored after the line
		assert.deepEqual(notWaitedFor, []);
		assert.equal(sink.snapshots.length, 1);
	});

	test('has one line for a file that two versions of the page link to, and counts the file as missing twice', async () => {
		const { replay, leftOut } = setUp(pageWithAReplacedFile(), { linkFingerprints: 'latest' });

		const report = await replay();

		assert.deepEqual(
			leftOut().map(({ what, version, asOf, url }) => ({ what, version, asOf, url })),
			[{ what: 'file', version: 'v1', asOf: JANUARY, url: linkTo(FILE, 'PDF fra april', 'tall.pdf') }]
		);
		assert.equal(report.leftOut, 1);
		assert.equal(report.filesMissing, 2);
		assert.equal(report.stored, 2);
	});

	test('has a line for a file that the sink could not store, and for a file that the sink could not be asked for', async () => {
		const url = linkTo(FILE, 'PDF fra desember', 'tall.pdf');

		const notStored = setUp(pageWithAFile());
		notStored.sink.putFile = async () => {
			throw new Error('The bucket answered 503');
		};
		const reportOfNotStored = await notStored.replay();
		assert.deepEqual(
			notStored.leftOut().map(({ reason, url: fileUrl, detail }) => ({ reason, url: fileUrl, detail })),
			[{ reason: 'not-stored', url, detail: 'The bucket answered 503' }]
		);
		assert.equal(reportOfNotStored.filesMissing, 1);
		assert.equal(reportOfNotStored.filesStored, 0);

		const notAskedFor = setUp(pageWithAFile());
		notAskedFor.sink.getFile = async () => {
			throw new Error('OpenSearch answered 503 for GET /ingestion-files-v1/_doc/x');
		};
		const reportOfNotAskedFor = await notAskedFor.replay();
		assert.deepEqual(
			notAskedFor.leftOut().map(({ reason, url: fileUrl, detail }) => ({ reason, url: fileUrl, detail })),
			// The URL of the file, and not the id that the sink was asked for
			[{ reason: 'not-stored', url, detail: 'OpenSearch answered 503 for GET /ingestion-files-v1/_doc/x' }]
		);
		assert.equal(reportOfNotAskedFor.filesMissing, 1);
		// The file was not fetched and stored without knowing whether the archive has it
		assert.equal(notAskedFor.sink.files.size, 0);
		assert.equal(notAskedFor.xp.requestsTo('attachment').length, 0);
	});

	test('has no line for a file that was stored, and none for a file that the archive already has', async () => {
		const { replay, leftOut } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: `<p><a href="{file:${FILE}}">Tall</a></p>` },
				{ id: 'v2', time: FEBRUARY, html: `<p><a href="{file:${FILE}}">Tall</a> for i år</p>` },
			]),
			file([{ id: 'm1', time: '2025-12-01T00:00:00Z', bytes: 'PDF fra desember' }]),
		]);

		const report = await replay();

		assert.deepEqual(leftOut(), []);
		assert.equal(report.filesStored, 1);
	});

	test('has the line for a version that was left out in the run that left it out only: a later run does not ask XP for it', async () => {
		const { replay, audit, leftOut, pageLines, xp } = setUp([threeVersions()]);
		xp.fail('versionId=v2', 500);
		const first = await replay({ skipFailedRenders: true });
		assert.equal(first.leftOut, 1);
		audit.lines.length = 0;
		xp.requests.length = 0;

		const second = await replay({ skipFailedRenders: true });

		// The archive has a snapshot from after the version, so the version is not gone through again
		assert.deepEqual(leftOut(), []);
		assert.equal(second.leftOut, 0);
		assert.equal(pageLines()[0]?.outcome, 'replayed');
		assert.equal(pageLines()[0]?.leftOut, 0);
		assert.deepEqual(
			xp.requestsTo('content').filter(({ params }) => params.versionId === 'v2'),
			[]
		);
	});

	test('has a line in each run for what is left out of the version that is published now', async () => {
		const { replay, leftOut } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Side</p>' },
				{ id: 'v2', time: FEBRUARY, html: '<p>Lenke</p>', notAPage: true },
			]),
		]);

		await replay();
		await replay();

		assert.deepEqual(
			leftOut().map(({ reason, version }) => ({ reason, version })),
			[
				{ reason: 'not-a-page', version: 'v2' },
				{ reason: 'not-a-page', version: 'v2' },
			]
		);
	});

	test('stops the replay of the page when a line can not be stored, so that nothing is left out without a line', async () => {
		const { replay, audit, history, lines } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Lenke</p>', notAPage: true },
				{ id: 'v2', time: FEBRUARY, html: '<p>Side</p>' },
			]),
		]);
		const { record } = audit;
		audit.record = async (line) => {
			if (line.kind === 'left-out') throw new Error('No space left on device');
			await record(line);
		};

		const report = await replay();

		// The version from February was not replayed
		assert.deepEqual(history(KEY), []);
		assert.equal(report.failed, 1);
		assert.equal(report.replayed, 0);
		// Nothing was counted as left out, because no line was stored for it
		assert.equal(report.leftOut, 0);
		assert.equal(report.skipped, 0);
		assert.deepEqual(lines.find(({ level }) => level === 'error')?.details, [
			{ key: KEY, reason: 'No space left on device' },
		]);
	});

	test('stops the replay of the page when the line for a failed render can not be stored, also with skipFailedRenders', async () => {
		const { replay, audit, xp, history, lines } = setUp([threeVersions()]);
		xp.fail('versionId=v2', 500);
		const { record } = audit;
		audit.record = async (line) => {
			if (line.kind === 'left-out') throw new Error('No space left on device');
			await record(line);
		};

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY]
		);
		assert.equal(report.failed, 1);
		assert.equal(report.skipped, 0);
		// No warning says that the version was left out
		assert.deepEqual(
			lines.filter(({ level }) => level === 'warn'),
			[]
		);
	});

	test('stores no line when no audit is given', async () => {
		const { client, sink, history } = setUp([
			page([
				{ id: 'v1', time: JANUARY, html: '<p>Lenke</p>', notAPage: true },
				{ id: 'v2', time: FEBRUARY, html: '<p>Side</p>' },
			]),
		]);
		const replayPage = createPageReplayer({
			xp: client,
			sink,
			publicOrigin: PUBLIC_ORIGIN,
			renderTimesOf: async ({ time }) => [time],
			fetchFileAsOf: () => async () => {
				throw new Error('The page links to no file');
			},
		});

		const outcome = await replayPage({ id: PAGE, locale: 'no' });

		// What was left out is still counted
		assert.equal(outcome.leftOut, 1);
		assert.equal(outcome.error, undefined);
		assert.equal(history(KEY).length, 1);
	});
});

// Found by the full run in dev on 2026-12-08: XP in dev sent the time of each commit during the night, and none for the
// same page the afternoon after. Without the time, a version that was published later than it was saved got the time
// it was saved.
describe('an answer from XP that lists a version without the time of its commit', () => {
	test('stops the replay of the page before anything is stored, also with skipFailedRenders, with the error in the audit', async () => {
		const { replay, xp, history, pageLines, leftOut, lines } = setUp([threeVersions()]);
		xp.omitCommitTimes(`content?id=${PAGE}&locale=no`);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(history(KEY), []);
		assert.equal(report.failed, 1);
		assert.deepEqual(leftOut(), []);
		assert.equal(pageLines()[0]?.outcome, 'stopped');
		assert.match(
			String(pageLines()[0]?.detail),
			new RegExp(
				`^XP sent no time of the commit for 3 of the 3 versions in its answer for ${PAGE}:no, in 1 answer, at \\S+\\. ` +
					'Versions without it: v3 \\(commit commit-v3\\), v2 \\(commit commit-v2\\), v1 \\(commit commit-v1\\)\\. ' +
					'No answer in this run has had the times of the commits\\.$'
			)
		);
		assert.deepEqual(
			lines.filter(({ level }) => level === 'warn').map(({ message }) => message),
			['XP listed versions without the time of their commit']
		);
	});

	test('stops the replay of the page at the version that it is an answer for, also with skipFailedRenders', async () => {
		const { replay, xp, history, pageLines, leftOut } = setUp([threeVersions()]);
		xp.omitCommitTimes('versionId=v2');

		const report = await replay({ skipFailedRenders: true });

		// The version before it is stored, and a later run continues after it
		assert.deepEqual(
			history(KEY).map(({ capturedAt }) => capturedAt),
			[JANUARY]
		);
		assert.equal(report.failed, 1);
		assert.equal(report.skipped, 0);
		assert.deepEqual(leftOut(), []);
		// XP was asked for the page without a version then, and sent the times for it
		assert.match(
			String(pageLines()[0]?.detail),
			new RegExp(
				`in its answer for ${PAGE}:no:v2, .* XP sent the times for ${PAGE}:no at \\S+, and sends them for it now\\.$`
			)
		);
	});

	test('stops the replay of the page when it is for shared content that the page uses, also with skipFailedRenders', async () => {
		const { replay, xp, history, pageLines, leftOut } = setUp([pageWithContactBox, contactBox]);
		xp.omitCommitTimes(`id=${FRAGMENT}`);

		const report = await replay({ skipFailedRenders: true });

		assert.deepEqual(history(KEY), []);
		assert.equal(report.failed, 1);
		// No line for shared content that XP failed for: the page is replayed again by a later run
		assert.deepEqual(leftOut(), []);
		assert.match(String(pageLines()[0]?.detail), new RegExp(`in its answer for ${FRAGMENT}:no, `));
	});

	test('only leaves out the file, with the error in the audit, when it is for a file that the page links to', async () => {
		const { replay, xp, history, leftOut, sink } = setUp(pageWithAFile());
		xp.omitCommitTimes(`id=${FILE}`);

		const report = await replay();

		assert.equal(history(KEY).length, 1);
		assert.equal(report.failed, 0);
		assert.equal(report.filesMissing, 1);
		assert.equal(sink.files.size, 0);
		assert.deepEqual(
			leftOut().map(({ what, reason }) => ({ what, reason })),
			[{ what: 'file', reason: 'not-stored' }]
		);
		assert.match(
			String(leftOut()[0]?.detail),
			new RegExp(`^XP sent no time of the commit for 1 of the 1 versions in its answer for ${FILE}:no, `)
		);
	});
});
