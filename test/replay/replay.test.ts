// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Progress } from '../../src/replay/progress.ts';
import { createXpClient } from '../../src/replay/xpClient.ts';
import { FRAGMENT, OTHER_PAGE, PAGE, PAGE_TYPE, RENDER, SECRET, XP, type FakeContent } from './fakeXp.ts';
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
			leftOut: 1,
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
					leftOut: 0,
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
					leftOut: 0,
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

// A client for the fake XP of `setUp()` that calls `beforeRequest` with the URL of each request before it is sent
const hookedClient = (xp: ReturnType<typeof setUp>['xp'], beforeRequest: (url: string) => void) =>
	createXpClient({
		origin: XP,
		renderUrl: RENDER,
		secret: SECRET,
		retries: 0,
		fetch: async (input, init) => {
			beforeRequest(input instanceof Request ? input.url : String(input));
			return xp.fetch(input, init);
		},
	});

// A page at /aap with one version, from 1 January, that uses a fragment that was changed on 1 February, 1 March and
// 1 April. The page is rendered four times.
const pageWithFourRenders = (): FakeContent[] => [
	page(PAGE, '/aap', { versions: [{ id: 'v1', time: JANUARY, html: `<h1>AAP</h1>{${FRAGMENT}}` }] }),
	{
		id: FRAGMENT,
		type: 'portal:fragment',
		versions: [
			{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>Desember</p>' },
			{ id: 'f2', time: FEBRUARY, html: '<p>Februar</p>' },
			{ id: 'f3', time: '2026-03-01T00:00:00Z', html: '<p>Mars</p>' },
			{ id: 'f4', time: '2026-04-01T00:00:00Z', html: '<p>April</p>' },
		],
	},
];

// The pod was drained on 2026-12-04, and its log ended in the middle of the run without a word about why
describe('a run that is stopped with `signal`', () => {
	const SIGTERM = 'The process got SIGTERM';

	test('starts no new page, stops the page that is running after the render it is on, and ends with the reason', async () => {
		const { replay, xp, audit, pageLines, history } = setUp([
			page(PAGE, '/aap', {
				versions: [
					{ id: 'v1', time: JANUARY, html: '<p>Januar</p>' },
					{ id: 'v2', time: FEBRUARY, html: '<p>Februar</p>' },
					{ id: 'v3', time: '2026-03-01T00:00:00Z', html: '<p>Mars</p>' },
				],
			}),
			page(OTHER_PAGE, '/dagpenger'),
			page(THIRD_PAGE, '/sykepenger'),
		]);
		const controller = new AbortController();
		let renders = 0;
		const client = hookedClient(xp, (url) => {
			// The signal comes while the second version is being rendered
			if (url === RENDER && ++renders === 2) controller.abort(new Error(SIGTERM));
		});

		const report = await replay({ xp: client, signal: controller.signal });

		// The render that was going on was stored, and the third version was not rendered, nor asked XP for
		assert.equal(xp.requestsTo('render').length, 2);
		assert.equal(history(`${PAGE}:no`).length, 2);
		assert.ok(!xp.requestsTo('content').some(({ params }) => params.versionId === 'v3'));
		// The two other pages were not started
		assert.ok(xp.requestsTo('content').every(({ params }) => params.id === PAGE));
		assert.equal(report.stopped, SIGTERM);
		assert.equal(report.failed, 1);
		assert.equal(report.replayed, 0);
		assert.deepEqual(
			pageLines().map(({ key, outcome, detail, stored }) => ({ key, outcome, detail, stored })),
			[
				{
					key: `${PAGE}:no`,
					outcome: 'stopped',
					detail: `The run was stopped before the page was done: ${SIGTERM}`,
					stored: 2,
				},
			]
		);
		assert.deepEqual(audit.lines.at(-1), { kind: 'run-ended', ...report, notStarted: 2 });
	});

	test('stops a page between two renders of the same version', async () => {
		const { replay, xp, history } = setUp(pageWithFourRenders());
		const controller = new AbortController();
		let renders = 0;
		const client = hookedClient(xp, (url) => {
			if (url === RENDER && ++renders === 2) controller.abort(new Error(SIGTERM));
		});

		const report = await replay({ xp: client, signal: controller.signal });

		assert.equal(xp.requestsTo('render').length, 2);
		assert.equal(history(`${PAGE}:no`).length, 2);
		assert.equal(report.stopped, SIGTERM);
	});

	test('keeps the reason the run stopped for first', async () => {
		const { replay, xp } = setUp([
			page(PAGE, '/aap'),
			page(OTHER_PAGE, '/dagpenger', {
				versions: [
					{ id: 'v1', time: JANUARY, html: '<p>Januar</p>' },
					{ id: 'v2', time: FEBRUARY, html: '<p>Februar</p>' },
				],
			}),
		]);
		xp.fail(`id=${PAGE}`, 500);
		const controller = new AbortController();
		const client = hookedClient(xp, (url) => {
			// The first page has failed, and stopped the run, when the second is rendered
			if (url === RENDER) controller.abort(new Error(SIGTERM));
		});

		const report = await replay({ xp: client, signal: controller.signal, concurrency: 2, maxFailuresInARow: 1 });

		assert.equal(
			report.stopped,
			`1 pages in a row could not be replayed. The last reason: XP's content service answered 500 for ${PAGE}:no: Fake failure`
		);
		assert.equal(report.failed, 2);
	});

	test('replays no page when it is stopped after XP has listed the content, before the first page starts', async () => {
		const { replay, xp, audit, pageLines } = setUp([page(PAGE, '/aap')]);
		const controller = new AbortController();
		const { record } = audit;
		// The line for an id that XP lists no page for is stored after the listing, and before the pages start
		audit.record = async (line) => {
			if (line.kind === 'left-out') controller.abort(new Error(SIGTERM));
			await record(line);
		};

		const report = await replay({
			contentIds: [PAGE, 'eeeeeeee-0000-4000-8000-000000000001'],
			signal: controller.signal,
		});

		assert.deepEqual(xp.requestsTo('content'), []);
		assert.deepEqual(pageLines(), []);
		assert.equal(report.stopped, SIGTERM);
		assert.equal(audit.lines.at(-1)?.notStarted, 1);
	});

	test('asks XP for no content, and rejects with the reason, when it is stopped before it starts', async () => {
		const { replay, xp, audit } = setUp([page(PAGE, '/aap')]);

		await assert.rejects(replay({ signal: AbortSignal.abort(new Error(SIGTERM)) }), { message: SIGTERM });

		assert.deepEqual(xp.requestsTo('nodeList'), []);
		assert.deepEqual(audit.lines.at(-1), { kind: 'run-ended', stopped: SIGTERM });
	});

	test('stops listing the content of a layer after the answer from XP that it is waiting for, and rejects', async () => {
		const { replay, xp, audit } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')], { nodesPerAnswer: 1 });
		const controller = new AbortController();
		const client = hookedClient(xp, (url) => {
			if (url.includes('/nodeList')) controller.abort(new Error(SIGTERM));
		});

		await assert.rejects(replay({ xp: client, signal: controller.signal }), { message: SIGTERM });

		assert.equal(xp.requestsTo('nodeList').length, 1);
		assert.deepEqual(audit.lines.at(-1), { kind: 'run-ended', stopped: SIGTERM });
	});
});

// Two office pages with 3000 versions each took six hours on 2026-12-02, and logged nothing until they were done
describe('a page that takes long', () => {
	test('logs where it is when it has been replayed for a minute, and again a minute after that', async () => {
		const { replay, xp, lines } = setUp(pageWithFourRenders());
		// Each render takes 30 seconds
		let time = Date.parse(JANUARY);
		const client = hookedClient(xp, (url) => {
			if (url === RENDER) time += 30_000;
		});

		await replay({ xp: client, now: () => new Date(time) });

		const counts = { key: `${PAGE}:no`, path: '/aap', atVersion: 1, ofVersions: 1, unchanged: 0, skipped: 0 };
		assert.deepEqual(
			lines.filter(({ message }) => message === 'Replaying a page').map(({ details }) => details[0]),
			[
				// After the second render, 60 seconds after the page started
				{ ...counts, renders: 2, stored: 2 },
				// After the fourth render, 60 seconds after the line before
				{ ...counts, renders: 4, stored: 4 },
			]
		);
	});

	test('logs where it is after a version that has no render, and after `progressLogInterval`', async () => {
		const { replay, xp, lines } = setUp([
			page(PAGE, '/aap', {
				versions: [
					{ id: 'v1', time: JANUARY, html: '<p>Januar</p>' },
					{ id: 'v2', time: FEBRUARY, html: '<p>Februar</p>' },
				],
			}),
		]);
		xp.fail('versionId=v1', 500);
		// XP takes 35 seconds to answer that it can't return the first version
		let time = Date.parse(JANUARY);
		const client = hookedClient(xp, (url) => {
			if (url.includes('versionId=v1')) time += 35_000;
		});

		await replay({ xp: client, now: () => new Date(time), progressLogInterval: 30_000, skipFailedRenders: true });

		assert.deepEqual(
			lines.filter(({ message }) => message === 'Replaying a page').map(({ details }) => details[0]),
			[
				{
					key: `${PAGE}:no`,
					path: '/aap',
					atVersion: 1,
					ofVersions: 2,
					renders: 0,
					stored: 0,
					unchanged: 0,
					skipped: 1,
				},
			]
		);
	});

	test('logs nothing for a page that is done within a minute', async () => {
		const { replay, lines } = setUp(pageWithFourRenders());

		await replay();

		assert.deepEqual(
			lines.filter(({ message }) => message === 'Replaying a page'),
			[]
		);
	});
});

describe('the audit of a run', () => {
	// The counts of a page with one version that was stored
	const oneStored = {
		versions: 1,
		renders: 1,
		stored: 1,
		unchanged: 0,
		skipped: 0,
		leftOut: 0,
		filesStored: 0,
		filesMissing: 0,
	};
	// The counts of a page that nothing was done for
	const nothing = { ...oneStored, versions: 0, renders: 0, stored: 0 };

	test('starts with a line that has the settings of the run, and stores it before XP is asked for anything', async () => {
		const { replay, audit, xp, slowAudit } = setUp([page(PAGE, '/aap')]);
		const notWaitedFor = slowAudit();

		await replay();

		assert.deepEqual(audit.lines[0], {
			kind: 'run-started',
			settings: {
				publicOrigin: 'https://www.nav.no',
				defaultLocale: 'no',
				followSharedContent: true,
				skipFailedRenders: false,
				concurrency: 1,
				maxFailuresInARow: 10,
			},
		});
		assert.deepEqual(notWaitedFor, []);
		assert.ok(xp.requests.length > 0);
	});

	test('has every setting that the run was given in its first line', async () => {
		const { replay, audit } = setUp([page(PAGE, '/aap', { locales: ['no', 'nn'] })]);

		await replay({
			defaultLocale: 'nn',
			locales: ['nn'],
			contentIds: [PAGE],
			maxPages: 5,
			followSharedContent: false,
			skipFailedRenders: true,
			concurrency: 2,
			maxFailuresInARow: 3,
		});

		assert.deepEqual(audit.lines[0], {
			kind: 'run-started',
			settings: {
				publicOrigin: 'https://www.nav.no',
				defaultLocale: 'nn',
				locales: ['nn'],
				contentIds: [PAGE],
				maxPages: 5,
				followSharedContent: false,
				skipFailedRenders: true,
				concurrency: 2,
				maxFailuresInARow: 3,
			},
		});
	});

	test('has a line for each page when the run is done with it: replayed with its counts, or stopped with the reason', async () => {
		const { replay, pageLines, xp, slowAudit } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);
		const notWaitedFor = slowAudit();
		xp.fail(`id=${PAGE}`, 500);

		await replay();

		assert.deepEqual(pageLines(), [
			{
				key: `${PAGE}:no`,
				path: '/aap',
				outcome: 'stopped',
				...nothing,
				detail: `XP's content service answered 500 for ${PAGE}:no: Fake failure`,
			},
			{ key: `${OTHER_PAGE}:no`, path: '/dagpenger', outcome: 'replayed', ...oneStored },
		]);
		// The next page was started when the line of the page that stopped was stored
		assert.deepEqual(notWaitedFor, []);
	});

	test('has the counts of what was stored before a page stopped in the line of the page', async () => {
		const { replay, pageLines, xp } = setUp([
			page(PAGE, '/aap', {
				versions: [
					{ id: 'v1', time: JANUARY, html: '<p>Første</p>' },
					{ id: 'v2', time: FEBRUARY, html: '<p>Andre</p>' },
				],
			}),
		]);
		xp.fail('versionId=v2', 500);

		await replay();

		assert.deepEqual(pageLines(), [
			{
				key: `${PAGE}:no`,
				path: '/aap',
				outcome: 'stopped',
				...oneStored,
				versions: 2,
				detail: `XP's content service answered 500 for ${PAGE}:no:v2: Fake failure`,
			},
		]);
	});

	test('has the line `already-replayed` for a page that an earlier run replayed to the end', async () => {
		const { replay, pageLines, audit, slowAudit } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);
		const progress = memoryProgress();
		await replay({ progress, maxPages: 1 });
		audit.lines.length = 0;
		const notWaitedFor = slowAudit();

		const report = await replay({ progress });

		assert.deepEqual(pageLines(), [
			{ key: `${PAGE}:no`, path: '/aap', outcome: 'already-replayed' },
			{ key: `${OTHER_PAGE}:no`, path: '/dagpenger', outcome: 'replayed', ...oneStored },
		]);
		assert.equal(report.alreadyReplayed, 1);
		assert.deepEqual(notWaitedFor, []);
	});

	test('counts a page as failed, and not as already replayed, when its line `already-replayed` can not be stored', async () => {
		const { replay, audit } = setUp([page(PAGE, '/aap')]);
		const progress = memoryProgress();
		await replay({ progress });
		audit.record = async (line) => {
			if (line.kind === 'page') throw new Error('No space left on device');
		};

		const report = await replay({ progress });

		assert.equal(report.failed, 1);
		assert.equal(report.alreadyReplayed, 0);
	});

	test('ends with a line that has the report, and no page that was not started, when it went through every page', async () => {
		const { replay, audit } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);

		const report = await replay();

		assert.deepEqual(audit.lines.at(-1), {
			kind: 'run-ended',
			pages: 2,
			replayed: 2,
			alreadyReplayed: 0,
			failed: 0,
			...oneStored,
			versions: 2,
			renders: 2,
			stored: 2,
			notStarted: 0,
		});
		assert.deepEqual(audit.lines.at(-1), { kind: 'run-ended', ...report, notStarted: 0 });
		assert.deepEqual(
			audit.lines.map(({ kind }) => kind),
			['run-started', 'page', 'page', 'run-ended']
		);
	});

	test('ends with a line that has the reason the run stopped, and the number of pages that were not started', async () => {
		const { replay, audit, pageLines, xp } = setUp([
			page(PAGE, '/aap'),
			page(OTHER_PAGE, '/dagpenger'),
			page(THIRD_PAGE, '/sykepenger'),
			page('aaaaaaaa-0000-4000-8000-000000000004', '/uforetrygd'),
		]);
		xp.fail('/content', 503);

		const report = await replay({ maxFailuresInARow: 2 });

		assert.deepEqual(audit.lines.at(-1), {
			kind: 'run-ended',
			pages: 4,
			replayed: 0,
			alreadyReplayed: 0,
			failed: 2,
			...nothing,
			stopped: `2 pages in a row could not be replayed. The last reason: XP's content service answered 503 for ${OTHER_PAGE}:no: Fake failure`,
			notStarted: 2,
		});
		assert.equal(report.stopped, audit.lines.at(-1)?.stopped);
		// The two pages that were not started have no line of their own
		assert.deepEqual(
			pageLines().map(({ key, outcome }) => `${String(key)} ${String(outcome)}`),
			[`${PAGE}:no stopped`, `${OTHER_PAGE}:no stopped`]
		);
	});

	test('counts a page that an earlier run replayed as started, in the number of pages that were not started', async () => {
		const { replay, audit, xp } = setUp([
			page(PAGE, '/aap'),
			page(OTHER_PAGE, '/dagpenger'),
			page(THIRD_PAGE, '/sykepenger'),
		]);
		const progress = memoryProgress();
		await replay({ progress, maxPages: 1 });
		xp.fail('/content', 503);

		await replay({ progress, maxFailuresInARow: 1 });

		const last = audit.lines.at(-1);
		assert.deepEqual(
			{
				pages: last?.pages,
				alreadyReplayed: last?.alreadyReplayed,
				failed: last?.failed,
				notStarted: last?.notStarted,
			},
			{ pages: 3, alreadyReplayed: 1, failed: 1, notStarted: 1 }
		);
	});

	test('has a line for an id in `contentIds` that XP lists no page for, and counts it as left out', async () => {
		const { replay, leftOut, audit, slowAudit } = setUp([page(PAGE, '/aap'), page(OTHER_PAGE, '/dagpenger')]);
		const notWaitedFor = slowAudit();

		const report = await replay({ contentIds: [OTHER_PAGE, FRAGMENT] });

		assert.deepEqual(leftOut(), [{ contentId: FRAGMENT, what: 'page', reason: 'not-listed' }]);
		assert.equal(report.leftOut, 1);
		assert.equal(audit.lines.at(-1)?.leftOut, 1);
		// Before the first page is replayed
		assert.deepEqual(
			audit.lines.map(({ kind }) => kind),
			['run-started', 'left-out', 'page', 'run-ended']
		);
		assert.deepEqual(notWaitedFor, []);
	});

	test('has the total of what the pages left out in the report, with the ids that XP lists no page for', async () => {
		const notAPage = { id: 'v1', time: JANUARY, html: '<p>Lenke</p>', notAPage: true };
		const { replay, leftOut, pageLines } = setUp([
			page(PAGE, '/aap', { versions: [notAPage] }),
			page(OTHER_PAGE, '/dagpenger', { versions: [notAPage] }),
		]);

		const report = await replay({ contentIds: [PAGE, OTHER_PAGE, FRAGMENT] });

		assert.equal(report.leftOut, 3);
		assert.equal(leftOut().length, 3);
		assert.deepEqual(
			pageLines().map((line) => line.leftOut),
			[1, 1]
		);
	});

	test('stores the line of a page before it records the page as done', async () => {
		const { replay, pageLines, slowAudit } = setUp([page(PAGE, '/aap')]);
		slowAudit();
		const progress = memoryProgress();
		const { markDone } = progress;
		const linesWhenDone: number[] = [];
		progress.markDone = async (key) => {
			linesWhenDone.push(pageLines().length);
			await markDone(key);
		};

		await replay({ progress });

		assert.deepEqual(linesWhenDone, [1]);
	});

	test('does not record a page as done when its line can not be stored, and counts it as failed', async () => {
		const { replay, audit, pageLines, lines } = setUp([page(PAGE, '/aap')]);
		const progress = memoryProgress();
		const { record } = audit;
		audit.record = async (line) => {
			if (line.kind === 'page') throw new Error('No space left on device');
			await record(line);
		};

		const report = await replay({ progress });

		assert.deepEqual([...progress.done], []);
		assert.equal(report.failed, 1);
		assert.equal(report.replayed, 0);
		assert.deepEqual(pageLines(), []);
		assert.deepEqual(
			lines.filter(({ level }) => level === 'error').map(({ message, details }) => ({ message, details })),
			[
				{ message: 'Could not replay a page', details: [{ key: `${PAGE}:no`, reason: 'No space left on device' }] },
				{
					message: 'Could not store the line of a page in the audit',
					details: [{ key: `${PAGE}:no`, reason: 'No space left on device' }],
				},
			]
		);
		// The run still has its last line
		assert.equal(audit.lines.at(-1)?.kind, 'run-ended');
	});

	test('gives a page the line `stopped` at a second attempt when its line `replayed` could not be stored', async () => {
		const { replay, audit, pageLines } = setUp([page(PAGE, '/aap')]);
		const progress = memoryProgress();
		const { record } = audit;
		let failures = 1;
		audit.record = async (line) => {
			if (line.kind === 'page' && failures > 0) {
				failures -= 1;
				throw new Error('OpenSearch answered 503 for PUT /ingestion-replay-audit-v1/_create/x');
			}
			await record(line);
		};

		const report = await replay({ progress });

		assert.deepEqual(pageLines(), [
			{
				key: `${PAGE}:no`,
				path: '/aap',
				outcome: 'stopped',
				...oneStored,
				detail: 'OpenSearch answered 503 for PUT /ingestion-replay-audit-v1/_create/x',
			},
		]);
		// A later run goes through the page again
		assert.deepEqual([...progress.done], []);
		assert.equal(report.failed, 1);
		assert.equal(report.replayed, 0);
	});

	test('keeps the reason a page stopped in its line when the line is stored at the second attempt, and counts the page once', async () => {
		const { replay, audit, pageLines, xp } = setUp([page(PAGE, '/aap')]);
		xp.fail(`id=${PAGE}`, 500);
		const { record } = audit;
		let failures = 1;
		audit.record = async (line) => {
			if (line.kind === 'page' && failures > 0) {
				failures -= 1;
				throw new Error('OpenSearch answered 503 for PUT /ingestion-replay-audit-v1/_create/x');
			}
			await record(line);
		};

		const report = await replay();

		assert.deepEqual(pageLines(), [
			{
				key: `${PAGE}:no`,
				path: '/aap',
				outcome: 'stopped',
				...nothing,
				detail: `XP's content service answered 500 for ${PAGE}:no: Fake failure`,
			},
		]);
		assert.equal(report.failed, 1);
	});

	test('gives a page the line `stopped`, with the reason, when the sink could not be read for it', async () => {
		const { replay, sink, pageLines } = setUp([page(PAGE, '/aap')]);
		sink.latestSnapshot = async () => {
			throw new Error('OpenSearch answered 503 for GET /ingestion-pages-v1/_doc/x');
		};

		await replay({ progress: memoryProgress([`${PAGE}:no`]) });

		assert.deepEqual(pageLines(), [
			{
				key: `${PAGE}:no`,
				path: '/aap',
				outcome: 'stopped',
				detail: 'OpenSearch answered 503 for GET /ingestion-pages-v1/_doc/x',
			},
		]);
	});

	test('gives a page one line, `replayed`, and counts it as failed, when its progress could not be recorded', async () => {
		const { replay, pageLines } = setUp([page(PAGE, '/aap')]);
		const progress = memoryProgress();
		progress.markDone = async () => {
			throw new Error('No space left on device');
		};

		const report = await replay({ progress });

		assert.deepEqual(pageLines(), [{ key: `${PAGE}:no`, path: '/aap', outcome: 'replayed', ...oneStored }]);
		assert.equal(report.failed, 1);
		assert.equal(report.replayed, 0);
	});

	test('rejects when its first line can not be stored, and asks XP for nothing', async () => {
		const { replay, audit, xp } = setUp([page(PAGE, '/aap')]);
		audit.record = async () => {
			throw new Error('No space left on device');
		};

		await assert.rejects(replay(), { message: 'No space left on device' });

		assert.deepEqual(xp.requests, []);
	});

	test('rejects when the line for an id that XP lists no page for can not be stored, and replays no page', async () => {
		const { replay, audit, xp, sink } = setUp([page(PAGE, '/aap')]);
		const { record } = audit;
		audit.record = async (line) => {
			if (line.kind === 'left-out') throw new Error('No space left on device');
			await record(line);
		};

		await assert.rejects(replay({ contentIds: [PAGE, FRAGMENT] }), { message: 'No space left on device' });

		assert.deepEqual(xp.requestsTo('content'), []);
		assert.deepEqual(sink.snapshots, []);
	});

	test('has the reason in its last line when XP can not list its content, and still rejects', async () => {
		const { replay, audit, xp } = setUp([page(PAGE, '/aap')]);
		xp.fail('/nodeList', 500);

		await assert.rejects(replay(), { message: "XP's nodeList service answered 500 for no: Fake failure" });

		assert.deepEqual(audit.lines.slice(1), [
			{ kind: 'run-ended', stopped: "XP's nodeList service answered 500 for no: Fake failure" },
		]);
	});

	test('returns the report, and logs an error, when its last line can not be stored', async () => {
		const { replay, audit, lines } = setUp([page(PAGE, '/aap')]);
		const { record } = audit;
		audit.record = async (line) => {
			if (line.kind === 'run-ended') throw new Error('No space left on device');
			await record(line);
		};

		const report = await replay();

		assert.equal(report.replayed, 1);
		assert.deepEqual(lines.at(-1), {
			level: 'error',
			message: 'Could not store the last line of the run in the audit',
			details: [{ reason: 'No space left on device' }],
		});
	});

	test('has one line for each page, and the totals of them, when two pages are replayed at the same time', async () => {
		const { replay, audit, pageLines } = setUp(threePagesWithAFragment());

		await replay({ concurrency: 2 });

		assert.deepEqual(
			pageLines()
				.map(({ key, outcome, stored }) => `${String(key)} ${String(outcome)} ${String(stored)}`)
				.toSorted(),
			[`${PAGE}:no replayed 3`, `${OTHER_PAGE}:no replayed 3`, `${THIRD_PAGE}:no replayed 3`]
		);
		assert.equal(audit.lines.at(-1)?.kind, 'run-ended');
		assert.equal(audit.lines.at(-1)?.stored, 9);
	});

	test('stores nothing in an audit when none is given', async () => {
		const { replay, audit } = setUp([page(PAGE, '/aap')]);

		// `undefined` replaces the audit of these tests, so the run has none
		const report = await replay({ audit: undefined });

		assert.equal(report.replayed, 1);
		assert.deepEqual(audit.lines, []);
	});
});
