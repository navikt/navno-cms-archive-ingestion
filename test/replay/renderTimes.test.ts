// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { indexNodes } from '../../src/replay/nodeIndex.ts';
import { contentIdsIn, createRenderTimeFinder, SHARED_TYPES } from '../../src/replay/renderTimes.ts';
import { createXpClient, isMissingCommitTimeError } from '../../src/replay/xpClient.ts';
import {
	fakeXp,
	FRAGMENT,
	GLOBAL_VALUE,
	OTHER_PAGE,
	PAGE,
	PAGE_TYPE,
	RENDER,
	SECRET,
	XP,
	type FakeContent,
} from './fakeXp.ts';
import { replayLogger } from './setUp.ts';

const DECEMBER = '2025-12-01T00:00:00.000Z';
const JANUARY = '2026-01-01T00:00:00.000Z';
const FEBRUARY = '2026-02-01T00:00:00.000Z';
const MARCH = '2026-03-01T00:00:00.000Z';
const APRIL = '2026-04-01T00:00:00.000Z';
const MAY = '2026-05-01T00:00:00.000Z';

const OTHER_FRAGMENT = 'bbbbbbbb-0000-4000-8000-000000000002';
const OTHER_VALUE = 'cccccccc-0000-4000-8000-000000000002';

// A finder for a fake XP with the content that is given. The index of nodes is made from the same content, as the
// replay makes it from XP's list.
const finderFor = (
	contents: FakeContent[],
	options: { followSharedContent?: boolean; skipUnreadableContent?: boolean } = {}
) => {
	const xp = fakeXp(contents);
	const client = createXpClient({ origin: XP, renderUrl: RENDER, secret: SECRET, fetch: xp.fetch, retries: 0 });
	const nodes = indexNodes(
		contents.flatMap(({ id, type, locales = ['no'] }) => locales.map((locale) => ({ id, locale, type }))),
		'no'
	);
	const { logger, lines } = replayLogger();
	return { xp, lines, renderTimesOf: createRenderTimeFinder({ xp: client, nodes, logger, ...options }) };
};

const fragment = (versions: FakeContent['versions'], id = FRAGMENT): FakeContent => ({
	id,
	type: 'portal:fragment',
	versions,
});

// A fragment with a version from 1 December and one from 1 February
const twoVersions = () =>
	fragment([
		{ id: 'f1', time: DECEMBER, html: 'A' },
		{ id: 'f2', time: FEBRUARY, html: 'B' },
	]);

// A fragment and a global value. The fragment uses the global value in its version from December, and no longer in
// its version from April.
const chain = (): FakeContent[] => [
	fragment([
		{ id: 'f1', time: DECEMBER, html: `Satsen er {${GLOBAL_VALUE}}` },
		{ id: 'f2', time: APRIL, html: 'Satsen er endret' },
	]),
	{
		id: GLOBAL_VALUE,
		type: 'no.nav.navno:global-value-set',
		versions: [
			{ id: 'g1', time: DECEMBER, html: '600' },
			{ id: 'g2', time: FEBRUARY, html: '650' },
			{ id: 'g3', time: MAY, html: '700' },
		],
	},
];

// A fragment that used a global value in its version from February, and a global value that was changed in March
const fragmentThatUsedAValue = (): FakeContent[] => [
	fragment([
		{ id: 'f1', time: DECEMBER, html: 'Satsen kommer' },
		{ id: 'f2', time: FEBRUARY, html: `Satsen er {${GLOBAL_VALUE}}` },
		{ id: 'f3', time: APRIL, html: 'Satsen er endret' },
	]),
	{
		id: GLOBAL_VALUE,
		type: 'no.nav.navno:global-value-set',
		versions: [
			{ id: 'g1', time: DECEMBER, html: '600' },
			{ id: 'g2', time: MARCH, html: '650' },
		],
	},
];

// The raw content of a version of a page that uses the content with the ids that are given
const rawWith = (...ids: string[]) => ({ _id: PAGE, data: { html: ids.map((id) => `{${id}}`).join('') } });

describe('contentIdsIn', () => {
	test('finds the id of a fragment in a component, an id in a field that points to other content, and an id in a macro', () => {
		const raw = {
			_id: PAGE,
			page: { regions: { main: { components: [{ type: 'fragment', fragment: { id: FRAGMENT } }] } } },
			data: {
				contactInformation: OTHER_FRAGMENT,
				text: `<p>Satsen er [global-value key="gv_sats::${GLOBAL_VALUE}"/] kroner.</p>`,
			},
		};

		assert.deepEqual(contentIdsIn(raw), new Set([PAGE, FRAGMENT, OTHER_FRAGMENT, GLOBAL_VALUE]));
	});

	test('returns each id once, in lower case, and nothing for content without ids', () => {
		assert.deepEqual(contentIdsIn({ a: FRAGMENT, b: [FRAGMENT.toUpperCase()] }), new Set([FRAGMENT]));
		assert.deepEqual(contentIdsIn({ data: { text: 'Ingen' } }), new Set());
		assert.deepEqual(contentIdsIn(undefined), new Set());
	});
});

test('the shared types are the eight in contentTypesWithDeepReferences of nav-enonicxp', () => {
	assert.deepEqual([...SHARED_TYPES].toSorted(), [
		'no.nav.navno:contact-information',
		'no.nav.navno:content-list',
		'no.nav.navno:form-details',
		'no.nav.navno:global-case-time-set',
		'no.nav.navno:global-value-set',
		'no.nav.navno:payout-dates',
		'no.nav.navno:product-details',
		'portal:fragment',
	]);
});

describe('the times to render a version at', () => {
	test('are the time of the version, and each time a fragment it uses was changed before the next version', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: DECEMBER, html: 'A' },
				{ id: 'f2', time: FEBRUARY, html: 'B' },
				{ id: 'f3', time: APRIL, html: 'C' },
			]),
		]);

		// The page has versions from 1 January and 1 March
		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY, until: MARCH }), [
			JANUARY,
			FEBRUARY,
		]);
		// The last version is the published one until now, so every later change counts
		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: MARCH }), [MARCH, APRIL]);
	});

	test('leave out a change at the time of the version, and a change at the time the version ended', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: JANUARY, html: 'A' },
				{ id: 'f2', time: MARCH, html: 'B' },
			]),
		]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY, until: MARCH }), [
			JANUARY,
		]);
	});

	test('include the time a fragment got its first version, when that is after the version of the page', async () => {
		const { renderTimesOf } = finderFor([fragment([{ id: 'f1', time: FEBRUARY, html: 'A' }])]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY, until: MARCH }), [
			JANUARY,
			FEBRUARY,
		]);
	});

	test('are in order, each once, when two fragments were changed', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: DECEMBER, html: 'A' },
				{ id: 'f2', time: MARCH, html: 'B' },
			]),
			fragment(
				[
					{ id: 'o1', time: DECEMBER, html: 'A' },
					{ id: 'o2', time: FEBRUARY, html: 'B' },
					{ id: 'o3', time: MARCH, html: 'C' },
				],
				OTHER_FRAGMENT
			),
		]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT, OTHER_FRAGMENT), locale: 'no', time: JANUARY }), [
			JANUARY,
			FEBRUARY,
			MARCH,
		]);
	});

	test('are only the time of the version when followSharedContent is false, and XP is not asked', async () => {
		const { renderTimesOf, xp } = finderFor(
			[
				fragment([
					{ id: 'f1', time: DECEMBER, html: 'A' },
					{ id: 'f2', time: FEBRUARY, html: 'B' },
				]),
			],
			{ followSharedContent: false }
		);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), [JANUARY]);
		assert.deepEqual(xp.requests, []);
	});

	test('do not follow content of another type than the shared ones, such as a page that is linked to', async () => {
		const { renderTimesOf, xp } = finderFor([
			{
				id: OTHER_PAGE,
				type: PAGE_TYPE,
				publicPath: '/aap',
				versions: [
					{ id: 'p1', time: DECEMBER, html: 'A' },
					{ id: 'p2', time: FEBRUARY, html: 'B' },
				],
			},
		]);

		// The second id is one that XP doesn't list at all
		const raw = rawWith(OTHER_PAGE, 'eeeeeeee-0000-4000-8000-000000000009');
		assert.deepEqual(await renderTimesOf({ raw, locale: 'no', time: JANUARY }), [JANUARY]);
		assert.deepEqual(xp.requests, []);
	});
});

describe('a chain of shared content', () => {
	test('adds the time a global value was changed, when a fragment on the page uses it', async () => {
		const { renderTimesOf } = finderFor(chain());

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY, until: MARCH }), [
			JANUARY,
			FEBRUARY,
		]);
	});

	test('follows what each version of the fragment uses only for the time that version was the published one', async () => {
		const { renderTimesOf } = finderFor(chain());

		// From April the fragment doesn't use the global value, so the change in May is not a change to the page
		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), [
			JANUARY,
			FEBRUARY,
			APRIL,
		]);
	});

	test('leaves out a change to a global value from after the fragment stopped using it, also when the version of the page lasted longer', async () => {
		const { renderTimesOf } = finderFor(chain());

		// The version of the page was the published one until June. The fragment used the global value until April.
		const until = '2026-06-01T00:00:00.000Z';
		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY, until }), [
			JANUARY,
			FEBRUARY,
			APRIL,
		]);
	});

	test('leaves out a change to a global value from before the version of the page, although the fragment used it then', async () => {
		const { renderTimesOf } = finderFor([
			fragment([{ id: 'f1', time: DECEMBER, html: `Satsen er {${GLOBAL_VALUE}}` }]),
			{
				id: GLOBAL_VALUE,
				type: 'no.nav.navno:global-value-set',
				versions: [
					{ id: 'g1', time: '2025-11-01T00:00:00Z', html: '600' },
					// After the version of the fragment, and before the version of the page
					{ id: 'g2', time: '2025-12-15T00:00:00Z', html: '650' },
				],
			},
		]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), [JANUARY]);
	});

	test('ends for a fragment that uses itself, directly or through another fragment', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: DECEMBER, html: `{${FRAGMENT}}{${OTHER_FRAGMENT}}` },
				{ id: 'f2', time: FEBRUARY, html: `{${FRAGMENT}}{${OTHER_FRAGMENT}}!` },
			]),
			fragment([{ id: 'o1', time: MARCH, html: `{${FRAGMENT}}` }], OTHER_FRAGMENT),
		]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), [
			JANUARY,
			FEBRUARY,
			MARCH,
		]);
	});
});

// Found by the first run against XP, on 2026-12-01. An editorial page was changed on 10 and 16 December
// 2025, and the office page that shows it had those changes first in its snapshot from 18 December, when the office
// page itself was changed.
describe('the editorial page that an office page shows', () => {
	const EDITORIAL = 'ffffffff-0000-4000-8000-000000000001';

	const editorialPage = (
		versions: FakeContent['versions'],
		type = 'no.nav.navno:office-editorial-page'
	): FakeContent => ({ id: EDITORIAL, type, publicPath: '/kontor/editorial-mappe/lokalkontor', versions });

	// A version of an office page, saved on 1 January. Only its render props have the id of the editorial page.
	const officePage = (editorial: unknown = { _id: EDITORIAL, type: 'no.nav.navno:office-editorial-page' }) => ({
		raw: { _id: PAGE, type: 'no.nav.navno:office-page', data: { html: '<h1>Nav Agder</h1>' } },
		renderProps: { _id: PAGE, type: 'no.nav.navno:office-page', editorial },
		locale: 'no',
		time: JANUARY,
	});

	test('adds each time the editorial page was changed before the next version of the office page', async () => {
		const { renderTimesOf } = finderFor([
			editorialPage([
				{ id: 'e1', time: DECEMBER, html: 'A' },
				{ id: 'e2', time: FEBRUARY, html: 'B' },
				{ id: 'e3', time: APRIL, html: 'C' },
			]),
		]);

		assert.deepEqual(await renderTimesOf({ ...officePage(), until: MARCH }), [JANUARY, FEBRUARY]);
		assert.deepEqual(await renderTimesOf(officePage()), [JANUARY, FEBRUARY, APRIL]);
	});

	test('adds the time a fragment on the editorial page was changed', async () => {
		const { renderTimesOf } = finderFor([
			editorialPage([{ id: 'e1', time: DECEMBER, html: `{${FRAGMENT}}` }]),
			twoVersions(),
		]);

		assert.deepEqual(await renderTimesOf(officePage()), [JANUARY, FEBRUARY]);
	});

	test('is not followed when XP lists it as another type than an editorial page', async () => {
		const { renderTimesOf, xp } = finderFor([
			editorialPage(
				[
					{ id: 'e1', time: DECEMBER, html: 'A' },
					{ id: 'e2', time: FEBRUARY, html: 'B' },
				],
				PAGE_TYPE
			),
		]);

		assert.deepEqual(await renderTimesOf(officePage()), [JANUARY]);
		assert.deepEqual(xp.requests, []);
	});

	test('is not looked for in render props whose "editorial" is not content with an id', async () => {
		const { renderTimesOf } = finderFor([
			editorialPage([
				{ id: 'e1', time: DECEMBER, html: 'A' },
				{ id: 'e2', time: FEBRUARY, html: 'B' },
			]),
		]);

		for (const editorial of [null, '<p>Tekst</p>', {}, { _id: 5 }, [EDITORIAL]]) {
			// oxlint-disable-next-line no-await-in-loop -- one case at a time
			assert.deepEqual(await renderTimesOf(officePage(editorial)), [JANUARY]);
		}
		// Render props without "editorial", as every page that is not an office page has
		assert.deepEqual(await renderTimesOf({ ...officePage(), renderProps: { _id: PAGE } }), [JANUARY]);
	});

	test('is not followed when followSharedContent is false', async () => {
		const { renderTimesOf, xp } = finderFor(
			[
				editorialPage([
					{ id: 'e1', time: DECEMBER, html: 'A' },
					{ id: 'e2', time: FEBRUARY, html: 'B' },
				]),
			],
			{ followSharedContent: false }
		);

		assert.deepEqual(await renderTimesOf(officePage()), [JANUARY]);
		assert.deepEqual(xp.requests, []);
	});
});

// Found by the third run against XP, on 2026-12-01: XP answered 500 for one version of a form that /aap shows, each
// time it was asked
describe('shared content that XP fails for, with skipUnreadableContent', () => {
	const version = { raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY };

	test('still has the time of a version that XP can not return, and not the changes to what that version uses', async () => {
		const readable = finderFor(fragmentThatUsedAValue(), { skipUnreadableContent: true });
		assert.deepEqual(await readable.renderTimesOf(version), [JANUARY, FEBRUARY, MARCH, APRIL]);

		const { renderTimesOf, xp } = finderFor(fragmentThatUsedAValue(), { skipUnreadableContent: true });
		xp.fail('versionId=f2', 500);

		assert.deepEqual(await renderTimesOf(version), [JANUARY, FEBRUARY, APRIL]);
	});

	test('warns once and asks XP once for a version that XP can not return, for any number of pages', async () => {
		const { renderTimesOf, xp, lines } = finderFor(fragmentThatUsedAValue(), { skipUnreadableContent: true });
		xp.fail('versionId=f2', 500);

		await renderTimesOf(version);
		await renderTimesOf(version);

		assert.deepEqual(lines, [
			{
				level: 'warn',
				message: 'Could not read a version of shared content. The changes to what it uses are not followed.',
				details: [
					{
						content: `${FRAGMENT}:no`,
						version: 'f2',
						versionTime: FEBRUARY,
						reason: `XP's content service answered 500 for ${FRAGMENT}:no:f2: Fake failure`,
					},
				],
			},
		]);
		assert.equal(xp.requestsTo('content').filter(({ params }) => params.versionId === 'f2').length, 1);
	});

	test('follows the rest when XP can not list the versions of one fragment, and warns once', async () => {
		const { renderTimesOf, xp, lines } = finderFor(
			[
				twoVersions(),
				fragment(
					[
						{ id: 'o1', time: DECEMBER, html: 'A' },
						{ id: 'o2', time: MARCH, html: 'B' },
					],
					OTHER_FRAGMENT
				),
			],
			{ skipUnreadableContent: true }
		);
		xp.fail(`id=${FRAGMENT}`, 500);
		const both = { raw: rawWith(FRAGMENT, OTHER_FRAGMENT), locale: 'no', time: JANUARY };

		assert.deepEqual(await renderTimesOf(both), [JANUARY, MARCH]);
		assert.deepEqual(await renderTimesOf(both), [JANUARY, MARCH]);

		assert.deepEqual(lines, [
			{
				level: 'warn',
				message: 'Could not list the versions of shared content. Its changes are not followed.',
				details: [
					{ content: `${FRAGMENT}:no`, reason: `XP's content service answered 500 for ${FRAGMENT}:no: Fake failure` },
				],
			},
		]);
		assert.equal(xp.requestsTo('content').filter(({ params }) => params.id === FRAGMENT).length, 1);
	});

	test('tells what it went on without each time a version depends on it, also when XP was asked for an earlier page', async () => {
		const { renderTimesOf, xp } = finderFor(fragmentThatUsedAValue(), { skipUnreadableContent: true });
		xp.fail('versionId=f2', 500);
		const unread: unknown[] = [];

		await renderTimesOf(version, (content) => unread.push(content));
		await renderTimesOf(version, (content) => unread.push(content));

		const f2 = {
			content: `${FRAGMENT}:no`,
			version: 'f2',
			reason: `XP's content service answered 500 for ${FRAGMENT}:no:f2: Fake failure`,
		};
		assert.deepEqual(unread, [f2, f2]);
	});

	test('tells of content whose versions XP can not list without a version, and not of the content it could read', async () => {
		const { renderTimesOf, xp } = finderFor(
			[twoVersions(), fragment([{ id: 'o1', time: DECEMBER, html: 'A' }], OTHER_FRAGMENT)],
			{ skipUnreadableContent: true }
		);
		xp.fail(`id=${FRAGMENT}`, 500);
		const unread: unknown[] = [];

		await renderTimesOf({ raw: rawWith(FRAGMENT, OTHER_FRAGMENT), locale: 'no', time: JANUARY }, (content) =>
			unread.push(content)
		);

		assert.deepEqual(unread, [
			{ content: `${FRAGMENT}:no`, reason: `XP's content service answered 500 for ${FRAGMENT}:no: Fake failure` },
		]);
	});

	test('tells of content that a fragment uses, and does not tell of a version from a time the page did not use it', async () => {
		const { renderTimesOf, xp } = finderFor(fragmentThatUsedAValue(), { skipUnreadableContent: true });
		xp.fail(`id=${GLOBAL_VALUE}`, 500);
		// The version of the fragment from December was the published one in January. XP can not return it.
		xp.fail('versionId=f1', 500);
		const unreadInJanuary: unknown[] = [];
		const unreadInMay: unknown[] = [];

		// A version of the page from 1 January, and one from 1 May, when the fragment no longer used the global value
		await renderTimesOf(version, (content) => unreadInJanuary.push(content));
		await renderTimesOf({ ...version, time: MAY }, (content) => unreadInMay.push(content));

		assert.deepEqual(
			unreadInJanuary.map((content) => {
				const { reason: _, ...what } = content as { reason: string };
				return what;
			}),
			[{ content: `${FRAGMENT}:no`, version: 'f1' }, { content: `${GLOBAL_VALUE}:no` }]
		);
		assert.deepEqual(unreadInMay, []);
	});

	test('tells nothing, and rejects, without skipUnreadableContent', async () => {
		const { renderTimesOf, xp } = finderFor(fragmentThatUsedAValue());
		xp.fail('versionId=f2', 500);
		const unread: unknown[] = [];

		await assert.rejects(renderTimesOf(version, (content) => unread.push(content)));

		assert.deepEqual(unread, []);
	});
});

// Found by the full run in dev on 2026-12-08: XP in dev sent the time of each commit during the night, and none the
// afternoon after
describe('shared content that XP lists without the time of a commit', () => {
	const version = { raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY };

	test('makes the finder reject also with skipUnreadableContent, and is not passed to onUnread as content that could not be read', async () => {
		// XP sends no times in its list of the versions of the fragment, which is the first request for the fragment
		const listing = finderFor(fragmentThatUsedAValue(), { skipUnreadableContent: true });
		listing.xp.omitCommitTimes(`id=${FRAGMENT}&locale=no`, 1);
		// XP sends no times in its answer for a version of the fragment as of a time
		const versionAsOf = finderFor(fragmentThatUsedAValue(), { skipUnreadableContent: true });
		versionAsOf.xp.omitCommitTimes('versionId=f2');
		const unread: unknown[] = [];

		const listingError = await listing
			.renderTimesOf(version, (content) => unread.push(content))
			.catch((error: unknown) => error);
		const versionError = await versionAsOf
			.renderTimesOf(version, (content) => unread.push(content))
			.catch((error: unknown) => error);

		assert.equal(isMissingCommitTimeError(listingError), true);
		assert.equal(isMissingCommitTimeError(versionError), true);
		assert.deepEqual(unread, []);
		assert.deepEqual([...listing.lines, ...versionAsOf.lines], []);
	});
});

describe('what is asked of XP', () => {
	test('is the versions of a fragment once, and each version that XP did not answer with once, for any number of pages', async () => {
		const { renderTimesOf, xp } = finderFor([twoVersions()]);

		await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY });
		await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: DECEMBER });
		await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: MARCH });

		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => params),
			[
				// XP answers the list of versions with the raw content of the latest one, f2
				{ id: FRAGMENT, locale: 'no' },
				{ id: FRAGMENT, locale: 'no', versionId: 'f1', time: '2025-12-01T00:00:00Z' },
			]
		);
	});

	test('is the versions in the layer of the page when the fragment is localized there, and in the default layer when not', async () => {
		const localized = 'bbbbbbbb-0000-4000-8000-000000000003';
		const { renderTimesOf, xp } = finderFor([
			twoVersions(),
			{ ...fragment([{ id: 'l1', time: MARCH, html: 'A' }], localized), locales: ['no', 'en'] },
		]);

		const times = await renderTimesOf({ raw: rawWith(FRAGMENT, localized), locale: 'en', time: JANUARY });

		// In the English layer XP lists only the latest version of the fragment that is not localized there. The
		// change in February is found because the Norwegian layer was asked.
		assert.deepEqual(times, [JANUARY, FEBRUARY, MARCH]);
		assert.deepEqual(
			xp.requestsTo('content').map(({ params }) => `${params.id}:${params.locale}`),
			[`${FRAGMENT}:no`, `${FRAGMENT}:no`, `${localized}:en`]
		);
	});

	test('is asked again by the next page after a request that failed', async () => {
		const { renderTimesOf, xp } = finderFor([twoVersions()]);
		xp.fail(`id=${FRAGMENT}`, 500, 1);

		await assert.rejects(renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), /answered 500/);
		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), [JANUARY, FEBRUARY]);
	});

	test('is nothing more for a fragment that XP has no content for', async () => {
		const { renderTimesOf, xp } = finderFor([twoVersions()]);
		xp.fail(`id=${FRAGMENT}`, 404);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), [JANUARY]);
	});
});

describe('shared content that was published later than it was saved', () => {
	test('changed at the time its version was published, and not at the time the version was saved', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: DECEMBER, html: 'A' },
				// Saved on 1 February, and published on 10 February
				{ id: 'f2', time: FEBRUARY, committedTime: '2026-02-10T00:00:00Z', html: 'B' },
			]),
		]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY, until: MARCH }), [
			JANUARY,
			'2026-02-10T00:00:00.000Z',
		]);
	});

	test('changed while a version of the page was the published one, when its version was saved before that time and published in it', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: '2025-11-01T00:00:00Z', html: 'A' },
				// Saved on 1 December, and published on 10 January
				{ id: 'f2', time: DECEMBER, committedTime: '2026-01-10T00:00:00Z', html: 'B' },
			]),
		]);

		// The version of the page is from 1 January
		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY, until: MARCH }), [
			JANUARY,
			'2026-01-10T00:00:00.000Z',
		]);
	});

	test('changed at the time its version was scheduled for', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: DECEMBER, html: 'A' },
				// Scheduled on 1 February, for 20 February
				{ id: 'f2', time: FEBRUARY, publishFrom: '2026-02-20T00:00:00Z', html: 'B' },
			]),
		]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY, until: MARCH }), [
			JANUARY,
			'2026-02-20T00:00:00.000Z',
		]);
	});

	test('did not change at a version that was never public', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: DECEMBER, html: 'A' },
				// Scheduled on 1 February for 1 April, and unpublished on 1 March
				{ id: 'f2', time: FEBRUARY, publishFrom: APRIL, unpublishedTime: MARCH, html: 'B' },
			]),
		]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), [JANUARY]);
	});

	test('has the time its version was published in the warning for a version that XP can not return', async () => {
		const { renderTimesOf, xp, lines } = finderFor(
			[
				fragment([
					{ id: 'f1', time: DECEMBER, html: 'A' },
					// Saved on 1 February, and published on 10 February
					{ id: 'f2', time: FEBRUARY, committedTime: '2026-02-10T00:00:00Z', html: 'B' },
					{ id: 'f3', time: APRIL, html: 'C' },
				]),
			],
			{ skipUnreadableContent: true }
		);
		xp.fail('versionId=f2', 500);

		await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY });

		assert.deepEqual(
			lines.map(({ details }) => details),
			[
				[
					{
						content: `${FRAGMENT}:no`,
						version: 'f2',
						versionTime: '2026-02-10T00:00:00.000Z',
						reason: `XP's content service answered 500 for ${FRAGMENT}:no:f2: Fake failure`,
					},
				],
			]
		);
	});

	test('is followed for what each version uses from the time that version was published until the next one was', async () => {
		const { renderTimesOf } = finderFor([
			fragment([
				{ id: 'f1', time: DECEMBER, html: `Satsen er {${GLOBAL_VALUE}}` },
				// Saved on 1 February, and published on 1 March. It uses another global value.
				{ id: 'f2', time: FEBRUARY, committedTime: MARCH, html: `Satsen er {${OTHER_VALUE}}` },
			]),
			{
				id: GLOBAL_VALUE,
				type: 'no.nav.navno:global-value-set',
				versions: [
					{ id: 'g1', time: DECEMBER, html: '600' },
					// The first version of the fragment was still the published one
					{ id: 'g2', time: '2026-02-10T00:00:00Z', html: '650' },
					// The second version of the fragment was the published one, and it doesn't use this value
					{ id: 'g3', time: '2026-03-10T00:00:00Z', html: '700' },
				],
			},
			{
				id: OTHER_VALUE,
				type: 'no.nav.navno:global-value-set',
				versions: [
					{ id: 'h1', time: DECEMBER, html: '1' },
					// The second version of the fragment was saved, and not published yet
					{ id: 'h2', time: '2026-02-20T00:00:00Z', html: '2' },
					{ id: 'h3', time: '2026-03-20T00:00:00Z', html: '3' },
				],
			},
		]);

		assert.deepEqual(await renderTimesOf({ raw: rawWith(FRAGMENT), locale: 'no', time: JANUARY }), [
			JANUARY,
			'2026-02-10T00:00:00.000Z',
			MARCH,
			'2026-03-20T00:00:00.000Z',
		]);
	});
});
