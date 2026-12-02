// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Progress } from '../../src/replay/progress.ts';
import { FRAGMENT, OTHER_PAGE, PAGE, PAGE_TYPE, type FakeContent } from './fakeXp.ts';
import { replayLogger, setUp } from './setUp.ts';

const JANUARY = '2026-01-01T00:00:00.000Z';
const FEBRUARY = '2026-02-01T00:00:00.000Z';
const THIRD_PAGE = 'aaaaaaaa-0000-4000-8000-000000000003';

const page = (id: string, publicPath: string, rest: Partial<FakeContent> = {}): FakeContent => ({
	id,
	type: PAGE_TYPE,
	publicPath,
	versions: [{ id: `${publicPath}-v1`, time: JANUARY, html: `<h1>${publicPath}</h1>` }],
	...rest,
});

// Progress that is kept in memory, with the keys of the pages that are done
const memoryProgress = (done: string[] = []): Progress & { done: Set<string> } => {
	const keys = new Set(done);
	return {
		done: keys,
		isDone: (key) => keys.has(key),
		markDone: async (key) => {
			keys.add(key);
		},
	};
};

// A fragment that was changed on 1 February, in the Norwegian layer
const fragment: FakeContent = {
	id: FRAGMENT,
	type: 'portal:fragment',
	versions: [
		{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>Ring 55 55 33 33</p>' },
		{ id: 'f2', time: FEBRUARY, html: '<p>Ring 55 55 33 34</p>' },
	],
};

// A page in the English layer that uses the fragment
const englishPage = (): FakeContent => ({
	id: PAGE,
	type: PAGE_TYPE,
	locales: ['en'],
	publicPath: '/aap/en',
	versions: [{ id: 'v1', time: JANUARY, html: `<h1>AAP</h1>{${FRAGMENT}}` }],
});

// Three pages with a version from 1 January and one from 1 March, which all use the fragment
const threePagesWithAFragment = (): FakeContent[] => [
	...[PAGE, OTHER_PAGE, THIRD_PAGE].map((id, index) =>
		page(id, `/side-${index}`, {
			versions: [
				{ id: 'v1', time: JANUARY, html: `<h1>Side ${index}</h1>{${FRAGMENT}}` },
				{ id: 'v2', time: '2026-03-01T00:00:00Z', html: `<h1>Side ${index}, ny</h1>{${FRAGMENT}}` },
			],
		})
	),
	fragment,
];

describe('the pages that are replayed', () => {
	test('are the pages that XP lists in every layer: content with a public path', async () => {
		const { replay, sink } = setUp([
			page(PAGE, '/aap', { locales: ['no', 'en'] }),
			page(OTHER_PAGE, '/dagpenger'),
			{ id: FRAGMENT, type: 'portal:fragment', versions: [{ id: 'f1', time: JANUARY, html: '<p>Kontakt</p>' }] },
		]);

		const report = await replay();

		assert.deepEqual(sink.snapshots.map(({ key }) => key).toSorted(), [`${PAGE}:en`, `${PAGE}:no`, `${OTHER_PAGE}:no`]);
		assert.equal(report.pages, 3);
		assert.equal(report.replayed, 3);
	});

	test('are read from every batch of the list', async () => {
		const { replay, sink, xp } = setUp(
			[page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger'), page(THIRD_PAGE, '/sykepenger')],
			{
				nodesPerAnswer: 2,
			}
		);

		await replay();

		assert.equal(sink.snapshots.length, 3);
		assert.deepEqual(
			xp.requestsTo('nodeList').map(({ params }) => params.after),
			['', '2']
		);
	});

	test('do not include a page that XP does not list, such as one that is unpublished now', async () => {
		const { replay, sink } = setUp([page(PAGE, '/aap', { listed: false }), page(OTHER_PAGE, '/dagpenger')]);

		await replay();

		assert.deepEqual(
			sink.snapshots.map(({ key }) => key),
			[`${OTHER_PAGE}:no`]
		);
	});

	test('are only the pages of the layers in `locales`', async () => {
		const { replay, sink, xp } = setUp([page(PAGE, '/aap', { locales: ['no', 'en', 'nn'] })]);

		await replay({ locales: ['en', 'nn'], followSharedContent: false });

		assert.deepEqual(
			sink.snapshots.map(({ key }) => key),
			[`${PAGE}:en`, `${PAGE}:nn`]
		);
		assert.equal(xp.requestsTo('locales').length, 0);
		assert.deepEqual(
			xp.requestsTo('nodeList').map(({ params }) => params.locale),
			['en', 'nn']
		);
	});

	test('are only the pages with the ids in `contentIds`, and an id that XP lists no page for gives a warning', async () => {
		const { replay, sink, lines } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);

		const report = await replay({ contentIds: [OTHER_PAGE, FRAGMENT] });

		assert.deepEqual(
			sink.snapshots.map(({ key }) => key),
			[`${OTHER_PAGE}:no`]
		);
		assert.equal(report.pages, 1);
		assert.deepEqual(
			lines.filter(({ level }) => level === 'warn'),
			[{ level: 'warn', message: 'XP lists no page with this content id', details: [{ id: FRAGMENT }] }]
		);
	});

	test('are only the first `maxPages` pages, in the order XP lists them', async () => {
		const { replay, sink } = setUp([
			page(PAGE, '/aap'),
			page(OTHER_PAGE, '/dagpenger'),
			page(THIRD_PAGE, '/sykepenger'),
		]);

		const report = await replay({ maxPages: 2 });

		assert.deepEqual(
			sink.snapshots.map(({ key }) => key),
			[`${PAGE}:no`, `${OTHER_PAGE}:no`]
		);
		assert.equal(report.pages, 2);
	});

	test('get the URL of a snapshot from `publicOrigin`', async () => {
		const { replay, sink } = setUp([page(PAGE, '/aap')]);

		await replay({ publicOrigin: 'https://www.ekstern.dev.nav.no' });

		assert.equal(sink.snapshots[0]?.url, 'https://www.ekstern.dev.nav.no/aap');
	});
});

describe('shared content in the layers', () => {
	test('lists the default layer too, and finds the change to a fragment that is not localized in the layer of the page', async () => {
		const { replay, history, sink, xp } = setUp([englishPage(), fragment, page(OTHER_PAGE, '/dagpenger')]);

		await replay({ locales: ['en'] });

		assert.deepEqual(
			history(`${PAGE}:en`).map(({ capturedAt }) => capturedAt),
			[JANUARY, FEBRUARY]
		);
		// The Norwegian page is listed with the default layer, and is not replayed
		assert.deepEqual([...new Set(sink.snapshots.map(({ key }) => key))], [`${PAGE}:en`]);
		assert.deepEqual(
			xp.requestsTo('nodeList').map(({ params }) => params.locale),
			['en', 'no']
		);
	});

	test('reads the default layer that `defaultLocale` names', async () => {
		const inNynorsk = {
			...fragment,
			locales: ['nn'],
			versions: [...fragment.versions, { id: 'f3', time: '2026-03-01T00:00:00Z', html: '<p>Ring 55 55 33 35</p>' }],
		};
		const { replay, history } = setUp([englishPage(), inNynorsk]);

		await replay({ locales: ['en'], defaultLocale: 'nn' });

		// Any other layer than the Nynorsk one lists only the latest version of the fragment, the one from March
		assert.deepEqual(
			history(`${PAGE}:en`).map(({ capturedAt }) => capturedAt),
			[JANUARY, FEBRUARY, '2026-03-01T00:00:00.000Z']
		);
	});
});

describe('the report', () => {
	test('has the totals of every page, and no `stopped`', async () => {
		const { replay } = setUp([
			page(PAGE, '/aap', {
				versions: [
					{ id: 'v1', time: JANUARY, html: '<p>Første</p>' },
					{ id: 'v2', time: FEBRUARY, html: '<p>Første</p>' },
				],
			}),
			page(OTHER_PAGE, '/dagpenger', { versions: [{ id: 'v1', time: JANUARY, html: '<p>Lenke</p>', notAPage: true }] }),
		]);

		assert.deepEqual(await replay(), {
			pages: 2,
			replayed: 2,
			alreadyReplayed: 0,
			failed: 0,
			versions: 3,
			renders: 2,
			stored: 1,
			unchanged: 1,
			skipped: 1,
			filesStored: 0,
			filesMissing: 0,
		});
	});

	test('logs each page that was replayed, with its path and its place in the list', async () => {
		const { replay, lines } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);

		await replay();

		assert.deepEqual(
			lines.filter(({ message }) => message === 'Page replayed').map(({ details }) => details[0]),
			[
				{
					key: `${PAGE}:no`,
					versions: 1,
					renders: 1,
					stored: 1,
					unchanged: 0,
					skipped: 0,
					filesStored: 0,
					filesMissing: 0,
					path: '/aap',
					page: 1,
					of: 2,
				},
				{
					key: `${OTHER_PAGE}:no`,
					versions: 1,
					renders: 1,
					stored: 1,
					unchanged: 0,
					skipped: 0,
					filesStored: 0,
					filesMissing: 0,
					path: '/dagpenger',
					page: 2,
					of: 2,
				},
			]
		);
	});
});

// The first run against XP, on 2026-12-01, logged nothing for the 5 minutes it took to list the content of a layer
describe('the log while XP lists its content', () => {
	test('has a line for each layer before it is listed, and a line with the number of nodes after each answer', async () => {
		const { replay, lines } = setUp(
			[page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger'), page(THIRD_PAGE, '/sykepenger')],
			{ nodesPerAnswer: 2 }
		);

		await replay();

		const listing = lines.filter(({ message }) => message === 'Listing the content of a layer in XP');
		assert.deepEqual(
			listing.map(({ details }) => details[0]),
			[{ locale: 'no' }, { locale: 'no', listed: 2 }, { locale: 'no', listed: 3 }]
		);
		// They are the first lines: nothing else is logged before every layer is listed
		assert.deepEqual(lines.slice(0, 4), [...listing, lines.find(({ message }) => message === 'Replay started')]);
	});
});

// The third and the fourth run against XP, on 2026-12-01, logged warnings with a detail named `time`. The log showed
// the time of a version as the time of the line.
test('the logger of these tests throws for a detail that has the name of a field of the log line itself', () => {
	const { logger, lines } = replayLogger();

	logger.warn('Could not render a version', { asOf: JANUARY });
	assert.deepEqual(lines, [{ level: 'warn', message: 'Could not render a version', details: [{ asOf: JANUARY }] }]);
	assert.throws(() => logger.warn('Could not render a version', { time: JANUARY }), {
		message: 'The log line "Could not render a version" has a detail named "time", which is a field of the line itself',
	});
	assert.throws(() => logger.info('Replay started', { pages: 3 }, { level: 'x' }), /a detail named "level"/);
});

describe('progress', () => {
	test('records each page that was replayed to the end, and not a page that failed', async () => {
		const { replay, xp } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);
		const progress = memoryProgress();
		xp.fail(`id=${OTHER_PAGE}`, 500);

		const report = await replay({ progress });

		assert.deepEqual([...progress.done], [`${PAGE}:no`]);
		assert.equal(report.replayed, 1);
		assert.equal(report.failed, 1);
	});

	test('leaves out a page that an earlier run replayed to the end, without asking XP for it', async () => {
		const { replay, xp } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);
		const progress = memoryProgress();
		await replay({ progress, maxPages: 1 });
		xp.requests.length = 0;

		const report = await replay({ progress });

		assert.equal(report.alreadyReplayed, 1);
		assert.equal(report.replayed, 1);
		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => params.id),
			[OTHER_PAGE, OTHER_PAGE]
		);
	});

	test('replays a page that is recorded as done when the archive has no snapshot of it', async () => {
		const { replay, sink } = setUp([page(PAGE, '/aap')]);

		// The record is from a run into another archive, or from before this archive was emptied
		const report = await replay({ progress: memoryProgress([`${PAGE}:no`]) });

		assert.equal(report.alreadyReplayed, 0);
		assert.equal(sink.snapshots.length, 1);
	});
});

describe('pages that fail', () => {
	test('do not stop the run: the pages after a page that failed are replayed', async () => {
		const { replay, sink, xp } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);
		xp.fail(`id=${PAGE}`, 500);

		const report = await replay();

		assert.deepEqual(
			sink.snapshots.map(({ key }) => key),
			[`${OTHER_PAGE}:no`]
		);
		assert.equal(report.failed, 1);
		assert.equal(report.stopped, undefined);
	});

	test('stop the run when `maxFailuresInARow` pages in a row have failed, with the last reason', async () => {
		const { replay, xp, lines } = setUp([
			page(PAGE, '/aap'),
			page(OTHER_PAGE, '/dagpenger'),
			page(THIRD_PAGE, '/sykepenger'),
		]);
		xp.fail('/content', 503);

		const report = await replay({ maxFailuresInARow: 2 });

		assert.equal(report.failed, 2);
		assert.equal(
			report.stopped,
			`2 pages in a row could not be replayed. The last reason: XP's content service answered 503 for ${OTHER_PAGE}:no: Fake failure`
		);
		// The third page was not started
		assert.equal(xp.requestsTo('content').length, 2);
		assert.equal(lines.at(-1)?.message, 'Replay stopped');
	});

	test('do not stop the run when a page between them was replayed', async () => {
		const { replay, xp } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger'), page(THIRD_PAGE, '/sykepenger')]);
		xp.fail(`id=${PAGE}`, 500);
		xp.fail(`id=${THIRD_PAGE}`, 500);

		const report = await replay({ maxFailuresInARow: 2 });

		assert.equal(report.failed, 2);
		assert.equal(report.replayed, 1);
		assert.equal(report.stopped, undefined);
	});

	test('include a page whose latest snapshot the sink could not read', async () => {
		const { replay, sink, lines } = setUp([page(PAGE, '/aap')]);
		sink.latestSnapshot = async () => {
			throw new Error('OpenSearch answered 503 for GET /ingestion-pages-v1/_doc/x');
		};

		const report = await replay({ progress: memoryProgress([`${PAGE}:no`]) });

		assert.equal(report.failed, 1);
		assert.deepEqual(lines.find(({ level }) => level === 'error')?.details, [
			{ key: `${PAGE}:no`, reason: 'OpenSearch answered 503 for GET /ingestion-pages-v1/_doc/x' },
		]);
	});
});

describe('the run as a whole', () => {
	test('rejects when XP cannot list its locales or its content', async () => {
		const first = setUp([page(PAGE, '/aap')]);
		first.xp.fail('/locales', 500);
		await assert.rejects(first.replay(), {
			message: "XP's locales service answered 500 for the list of locales: Fake failure",
		});

		const second = setUp([page(PAGE, '/aap')]);
		second.xp.fail('/nodeList', 500);
		await assert.rejects(second.replay(), { message: "XP's nodeList service answered 500 for no: Fake failure" });
	});

	test('stores the same history for each page when two pages are replayed at the same time', async () => {
		const oneAtATime = setUp(threePagesWithAFragment());
		const twoAtATime = setUp(threePagesWithAFragment());

		await oneAtATime.replay();
		const report = await twoAtATime.replay({ concurrency: 2 });

		for (const id of [PAGE, OTHER_PAGE, THIRD_PAGE]) {
			assert.deepEqual(twoAtATime.history(`${id}:no`), oneAtATime.history(`${id}:no`));
			assert.equal(twoAtATime.history(`${id}:no`).length, 3);
		}
		assert.equal(report.stored, 9);
		assert.equal(oneAtATime.xp.mostInFlight(), 1);
		assert.equal(twoAtATime.xp.mostInFlight(), 2);
		// The versions of the fragment were asked for once, although the pages needed them at the same time
		assert.equal(
			twoAtATime.xp.requestsTo('content').filter(({ params }) => params.id === FRAGMENT && !params.versionId).length,
			1
		);
	});
});
