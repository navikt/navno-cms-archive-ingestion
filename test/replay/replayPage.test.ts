// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { PageSnapshot } from '../../src/ingest.ts';
import { createPageReplayer } from '../../src/replay/replayPage.ts';
import { FILE, FRAGMENT, GLOBAL_VALUE, linkTo, OTHER_PAGE, PAGE, PAGE_TYPE, PUBLIC_ORIGIN } from './fakeXp.ts';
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
const file = (versions: { id: string; time: string; bytes: string }[]) => ({
	id: FILE,
	type: 'media:document',
	fileName: 'tall.pdf',
	mediaType: 'application/pdf',
	versions,
});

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
