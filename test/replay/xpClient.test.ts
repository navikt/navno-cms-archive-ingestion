// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createXpClient, isMissingCommitTimeError, type XpClientOptions } from '../../src/replay/xpClient.ts';
import { fakeFetch, type Answer, type Call, type Route } from '../ingest/fakes.ts';
import { fakeXp, FRAGMENT, OTHER_PAGE, PAGE, PAGE_TYPE, RENDER, SECRET, XP } from './fakeXp.ts';
import { replayLogger } from './setUp.ts';

const SERVICES = `${XP}/_/service/no.nav.navno/externalArchive`;

const json = (body: unknown, status = 200): Answer => ({
	status,
	body: JSON.stringify(body),
	headers: { 'content-type': 'application/json' },
});

const header = (call: Call | undefined, name: string) => new Headers(call?.init?.headers).get(name);

// Parses the JSON body of a request that the fake fetch recorded
const sent = (call: Call | undefined) => {
	const body = call?.init?.body;
	return JSON.parse(typeof body === 'string' ? body : 'null') as { contentProps: Record<string, unknown> };
};

// A client for a table of URLs and their answers. A request that fails is sent again at once.
const clientFor = (routes: Record<string, Route>, retries = 0, options: Partial<XpClientOptions> = {}) => {
	const web = fakeFetch(routes);
	return {
		...web,
		client: createXpClient({
			origin: XP,
			renderUrl: RENDER,
			secret: SECRET,
			fetch: web.fetch,
			retries,
			retryDelay: 0,
			...options,
		}),
	};
};

const content = {
	contentRaw: { _id: PAGE, _versionKey: 'v2', data: {} },
	contentRenderProps: { _id: PAGE, type: PAGE_TYPE, data: { text: 'Innhold' } },
	versions: [
		{
			versionId: 'v2',
			nodeId: PAGE,
			locale: 'no',
			timestamp: '2026-11-03T15:07:37.045790143Z',
			committedTime: '2026-11-03T15:07:37.045790143Z',
		},
		{
			versionId: 'v1',
			nodeId: 'gammel-id',
			locale: 'en',
			timestamp: '2024-03-01T12:00:00Z',
			committedTime: '2024-03-01T12:00:00Z',
			unpublishedTime: '2024-06-01T08:30:00.5Z',
		},
	],
	publicPath: '/aap',
};

describe('listing content', () => {
	test('returns the locales that XP has, and sends the secret', async () => {
		const { client, calls } = clientFor({ [`${SERVICES}/locales`]: json({ locales: ['no', 'nn', 'en', 'se'] }) });

		assert.deepEqual(await client.locales(), ['no', 'nn', 'en', 'se']);
		assert.equal(header(calls[0], 'secret'), SECRET);
	});

	test('rejects when the answer has no list of locales', async () => {
		const { client } = clientFor({ [`${SERVICES}/locales`]: json({ message: 'Hei' }) });

		await assert.rejects(client.locales(), { message: "XP's locales service returned no list of locales" });
	});

	test('reads the list of nodes in batches of 2000, each from the nextAfter of the one before, while hasMore is true', async () => {
		const { client, calls } = clientFor({
			[`${SERVICES}/nodeList?locale=en&after=&count=2000`]: json({
				nodes: [{ id: PAGE, locale: 'en', path: '/aap', type: PAGE_TYPE, publicPath: '/aap/en' }],
				nextAfter: '/content/www.nav.no/aap',
				hasMore: true,
			}),
			[`${SERVICES}/nodeList?locale=en&after=%2Fcontent%2Fwww.nav.no%2Faap&count=2000`]: json({
				nodes: [{ id: FRAGMENT, locale: 'en', path: '/fragmenter/kontakt', type: 'portal:fragment' }],
				nextAfter: '/content/www.nav.no/fragmenter/kontakt',
				hasMore: false,
			}),
		});

		assert.deepEqual(await client.listNodes('en'), [
			{ id: PAGE, locale: 'en', type: PAGE_TYPE, publicPath: '/aap/en' },
			{ id: FRAGMENT, locale: 'en', type: 'portal:fragment' },
		]);
		assert.equal(calls.length, 2);
	});

	test('calls onBatch after each batch, with the number of nodes that are listed so far', async () => {
		const { client } = clientFor({
			[`${SERVICES}/nodeList?locale=en&after=&count=2000`]: json({
				nodes: [
					{ id: PAGE, locale: 'en', path: '/aap', type: PAGE_TYPE, publicPath: '/aap/en' },
					{ id: FRAGMENT, locale: 'en', path: '/fragmenter/kontakt', type: 'portal:fragment' },
				],
				nextAfter: '/content/www.nav.no/fragmenter/kontakt',
				hasMore: true,
			}),
			[`${SERVICES}/nodeList?locale=en&after=%2Fcontent%2Fwww.nav.no%2Ffragmenter%2Fkontakt&count=2000`]: json({
				nodes: [{ id: 'aaaaaaaa-0000-4000-8000-000000000009', locale: 'en', path: '/sok', type: PAGE_TYPE }],
				nextAfter: '/content/www.nav.no/sok',
				hasMore: false,
			}),
		});
		const listed: number[] = [];

		await client.listNodes('en', (count) => listed.push(count));

		assert.deepEqual(listed, [2, 3]);
	});

	test('stops when XP answers that there is more, and returns the same nextAfter again', async () => {
		const { client, calls } = clientFor({
			[`${SERVICES}/nodeList?locale=no&after=&count=2000`]: json({ nodes: [], nextAfter: '', hasMore: true }),
		});

		assert.deepEqual(await client.listNodes('no'), []);
		assert.equal(calls.length, 1);
	});

	test('rejects when the answer has no list of nodes', async () => {
		const { client } = clientFor({ [`${SERVICES}/nodeList?locale=no&after=&count=2000`]: json({ message: 'Hei' }) });

		await assert.rejects(client.listNodes('no'), { message: "XP's nodeList service returned no list of nodes for no" });
	});
});

describe('fetching content', () => {
	test('returns the raw content, the render props, the public path, and the versions oldest first with their times in three decimals', async () => {
		const { client } = clientFor({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: json(content) });

		assert.deepEqual(await client.content(PAGE, 'no'), {
			raw: content.contentRaw,
			renderProps: content.contentRenderProps,
			versions: [
				{
					id: 'v1',
					// The id and the layer that XP gave the version, which are the ones to ask for it with
					contentId: 'gammel-id',
					locale: 'en',
					publishedAt: '2024-03-01T12:00:00.000Z',
					savedAt: '2024-03-01T12:00:00.000Z',
					unpublishedAt: '2024-06-01T08:30:00.500Z',
				},
				{
					id: 'v2',
					contentId: PAGE,
					locale: 'no',
					publishedAt: '2026-11-03T15:07:37.045Z',
					savedAt: '2026-11-03T15:07:37.045Z',
				},
			],
			notPublic: [],
			publicPath: '/aap',
		});
	});

	test('asks for a version as of a time with versionId, and with time in whole seconds', async () => {
		const { client, calls } = clientFor({});

		await client.content(PAGE, 'no', { id: 'v1', time: '2026-02-01T09:30:15.999Z' });

		assert.equal(calls[0]?.url, `${SERVICES}/content?id=${PAGE}&locale=no&versionId=v1&time=2026-02-01T09%3A30%3A15Z`);
	});

	test('returns undefined when XP answers 404', async () => {
		const { client } = clientFor({});

		assert.equal(await client.content(PAGE, 'no'), undefined);
	});

	test('returns no render props and no public path for content that is not a page', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${FRAGMENT}&locale=no`]: json({
				contentRaw: { _id: FRAGMENT },
				contentRenderProps: null,
				versions: [],
			}),
		});

		assert.deepEqual(await client.content(FRAGMENT, 'no'), { raw: { _id: FRAGMENT }, versions: [], notPublic: [] });
	});

	test('uses the id and the locale that were asked for, for a version that XP gives neither', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=nn`]: json({
				contentRaw: {},
				versions: [{ versionId: 'v1', timestamp: '2026-01-01T00:00:00Z', committedTime: '2026-01-01T00:00:00Z' }],
			}),
		});

		assert.deepEqual((await client.content(PAGE, 'nn'))?.versions, [
			{
				id: 'v1',
				contentId: PAGE,
				locale: 'nn',
				publishedAt: '2026-01-01T00:00:00.000Z',
				savedAt: '2026-01-01T00:00:00.000Z',
			},
		]);
	});

	test('takes the valueItems of the raw content when the render props have an empty list of them', async () => {
		const valueItems = [{ key: 'grunnbelop', numberValue: 130160 }];
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: json({
				contentRaw: { data: { valueItems } },
				contentRenderProps: { data: { valueItems: [], title: 'Grunnbeløp' } },
				versions: [],
			}),
		});

		assert.deepEqual((await client.content(PAGE, 'no'))?.renderProps, { data: { valueItems, title: 'Grunnbeløp' } });
	});

	test('leaves the render props as they are when their valueItems is not empty, and when they have none', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: json({
				contentRaw: { data: { valueItems: [{ key: 'fra-innholdet' }] } },
				contentRenderProps: { data: { valueItems: [{ key: 'fra-props' }] } },
				versions: [],
			}),
			[`${SERVICES}/content?id=${FRAGMENT}&locale=no`]: json({
				contentRaw: { data: { valueItems: [{ key: 'fra-innholdet' }] } },
				contentRenderProps: { data: { title: 'Uten liste' } },
				versions: [],
			}),
		});

		assert.deepEqual((await client.content(PAGE, 'no'))?.renderProps, { data: { valueItems: [{ key: 'fra-props' }] } });
		assert.deepEqual((await client.content(FRAGMENT, 'no'))?.renderProps, { data: { title: 'Uten liste' } });
	});

	test('rejects when the answer is not content, without asking again, or has a version with a time that cannot be read', async () => {
		const { client, requestsTo } = clientFor(
			{
				[`${SERVICES}/content?id=${PAGE}&locale=no`]: json({ versions: 'ingen' }),
				[`${SERVICES}/content?id=${FRAGMENT}&locale=no`]: json({
					contentRaw: {},
					versions: [{ versionId: 'v1', timestamp: 'i går', committedTime: '2026-01-01T00:00:00Z' }],
				}),
			},
			2
		);

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP answered something that isn't content for ${PAGE}:no`,
		});
		assert.equal(requestsTo(`${SERVICES}/content?id=${PAGE}&locale=no`), 1);
		await assert.rejects(client.content(FRAGMENT, 'no'), {
			message: `XP sent a time that can't be read for ${FRAGMENT}:no: i går`,
		});
	});
});

// The week of Monday 1 June 2026
const MONDAY = '2026-06-01T14:00:00Z';
const TUESDAY = '2026-06-02T09:00:00Z';
const WEDNESDAY = '2026-06-03T09:00:00Z';
const FRIDAY = '2026-06-05T08:00:00Z';
const SATURDAY = '2026-06-06T10:00:00Z';

// What the client makes of a list of versions as XP sends them: the versions that have been the published one, each
// as its id and the time it became that, and the others, each as its id and the reason. A version that is given no
// `committedTime` gets the time it was saved, as a version that was published when it was saved has.
const dated = async (listed: Record<string, string | null>[], now?: () => Date) => {
	const versions = listed.map((version) =>
		'committedTime' in version ? version : { ...version, committedTime: version.timestamp ?? null }
	);
	const web = fakeFetch({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: json({ contentRaw: {}, versions }) });
	const client = createXpClient({
		origin: XP,
		renderUrl: RENDER,
		secret: SECRET,
		fetch: web.fetch,
		retries: 0,
		...(now ? { now } : {}),
	});
	const answer = await client.content(PAGE, 'no');
	return {
		published: answer?.versions.map(({ id, publishedAt }) => `${id} ${publishedAt}`),
		notPublic: answer?.notPublic.map(({ id, reason }) => `${id} ${reason}`),
	};
};

describe('the time a version became the published one', () => {
	test('is the time of its commit, for a version that was published later than it was saved', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: json({
				contentRaw: {},
				versions: [
					{ versionId: 'v2', timestamp: MONDAY, committedTime: '2026-06-02T09:00:00.123456789Z' },
					{ versionId: 'v1', timestamp: '2026-01-01T00:00:00Z', committedTime: '2026-01-01T00:00:01Z' },
				],
			}),
		});

		assert.deepEqual((await client.content(PAGE, 'no'))?.versions, [
			{
				id: 'v1',
				contentId: PAGE,
				locale: 'no',
				publishedAt: '2026-01-01T00:00:01.000Z',
				savedAt: '2026-01-01T00:00:00.000Z',
			},
			{
				id: 'v2',
				contentId: PAGE,
				locale: 'no',
				publishedAt: '2026-06-02T09:00:00.123Z',
				savedAt: '2026-06-01T14:00:00.000Z',
			},
		]);
	});

	test('is its publish.from, for a version that was scheduled for a later time than it was committed', async () => {
		assert.deepEqual(
			await dated([
				{ versionId: 'v1', timestamp: MONDAY, committedTime: '2026-06-01T14:00:01Z', publishFromTime: FRIDAY },
			]),
			{ published: ['v1 2026-06-05T08:00:00.000Z'], notPublic: [] }
		);
	});

	test('is the time of its commit when its publish.from is earlier, as it is for an edit of content that is online', async () => {
		assert.deepEqual(
			await dated([
				{ versionId: 'v1', timestamp: MONDAY, committedTime: TUESDAY, publishFromTime: '2026-01-01T00:00:00Z' },
			]),
			{ published: ['v1 2026-06-02T09:00:00.000Z'], notPublic: [] }
		);
	});

	test('is the time of its commit when XP sends null for its publish.from', async () => {
		assert.deepEqual(
			await dated([{ versionId: 'v1', timestamp: MONDAY, committedTime: TUESDAY, publishFromTime: null }]),
			{ published: ['v1 2026-06-02T09:00:00.000Z'], notPublic: [] }
		);
	});

	test('is the time it was saved when the commit is from before that', async () => {
		assert.deepEqual(await dated([{ versionId: 'v1', timestamp: TUESDAY, committedTime: MONDAY }]), {
			published: ['v1 2026-06-02T09:00:00.000Z'],
			notPublic: [],
		});
	});

	test('is the time it was saved when the commit is from the time the next version was saved, or later', async () => {
		assert.deepEqual(
			await dated([
				{ versionId: 'v3', timestamp: FRIDAY },
				// Committed again after the next version was saved, so the commit is not the publish of the version
				{ versionId: 'v2', timestamp: WEDNESDAY, committedTime: SATURDAY },
				{ versionId: 'v1', timestamp: MONDAY, committedTime: WEDNESDAY },
			]),
			{
				published: ['v1 2026-06-01T14:00:00.000Z', 'v2 2026-06-03T09:00:00.000Z', 'v3 2026-06-05T08:00:00.000Z'],
				notPublic: [],
			}
		);
	});

	test('is the time it was saved when the commit is from the time the content was unpublished, or later', async () => {
		const unpublished = (committedTime: string) =>
			dated([{ versionId: 'v1', timestamp: MONDAY, committedTime, unpublishedTime: WEDNESDAY }]);

		assert.deepEqual(await unpublished(WEDNESDAY), { published: ['v1 2026-06-01T14:00:00.000Z'], notPublic: [] });
		assert.deepEqual(await unpublished(FRIDAY), { published: ['v1 2026-06-01T14:00:00.000Z'], notPublic: [] });
		// A commit from before the content was unpublished is used
		assert.deepEqual(await unpublished(TUESDAY), { published: ['v1 2026-06-02T09:00:00.000Z'], notPublic: [] });
	});

	test('is the time of its commit also when XP dates an unpublishing before the version was saved', async () => {
		assert.deepEqual(
			await dated([{ versionId: 'v1', timestamp: TUESDAY, committedTime: WEDNESDAY, unpublishedTime: MONDAY }]),
			{ published: ['v1 2026-06-03T09:00:00.000Z'], notPublic: [] }
		);
	});

	test('can not be found when the time of its commit or its publish.from cannot be read, and the client rejects', async () => {
		await assert.rejects(dated([{ versionId: 'v1', timestamp: MONDAY, committedTime: 'i morgen' }]), {
			message: `XP sent a time that can't be read for ${PAGE}:no: i morgen`,
		});
		await assert.rejects(dated([{ versionId: 'v1', timestamp: MONDAY, publishFromTime: 'på fredag' }]), {
			message: `XP sent a time that can't be read for ${PAGE}:no: på fredag`,
		});
	});
});

describe('a version that has never been the published one', () => {
	test('is a version that was scheduled, of content that was unpublished before that time', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: json({
				contentRaw: {},
				versions: [
					{
						versionId: 'v1',
						timestamp: MONDAY,
						committedTime: MONDAY,
						publishFromTime: FRIDAY,
						unpublishedTime: WEDNESDAY,
					},
				],
			}),
		});

		const answer = await client.content(PAGE, 'no');

		assert.deepEqual(answer?.versions, []);
		assert.deepEqual(answer?.notPublic, [
			{
				id: 'v1',
				contentId: PAGE,
				locale: 'no',
				// The time it was scheduled for
				publishedAt: '2026-06-05T08:00:00.000Z',
				savedAt: '2026-06-01T14:00:00.000Z',
				unpublishedAt: '2026-06-03T09:00:00.000Z',
				reason: 'never-public',
			},
		]);
	});

	test('is a version that was scheduled, whose next version was pushed before that time', async () => {
		assert.deepEqual(
			await dated([
				// An edit of the scheduled content, published on the Wednesday. It has the same publish.from.
				{ versionId: 'v2', timestamp: WEDNESDAY, publishFromTime: FRIDAY },
				{ versionId: 'v1', timestamp: MONDAY, publishFromTime: FRIDAY },
			]),
			{ published: ['v2 2026-06-05T08:00:00.000Z'], notPublic: ['v1 never-public'] }
		);
	});

	test('is not a version whose next version was saved before the time it was scheduled for, and pushed after it', async () => {
		assert.deepEqual(
			await dated([
				{ versionId: 'v2', timestamp: WEDNESDAY, committedTime: SATURDAY, publishFromTime: FRIDAY },
				{ versionId: 'v1', timestamp: MONDAY, publishFromTime: FRIDAY },
			]),
			{ published: ['v1 2026-06-05T08:00:00.000Z', 'v2 2026-06-06T10:00:00.000Z'], notPublic: [] }
		);
	});

	test('is a version of content that was unpublished at the very time the version was scheduled for', async () => {
		assert.deepEqual(
			await dated([{ versionId: 'v1', timestamp: MONDAY, publishFromTime: FRIDAY, unpublishedTime: FRIDAY }]),
			{ published: [], notPublic: ['v1 never-public'] }
		);
	});

	test('is not a version of content that XP dates an unpublishing of at the very time the version was saved', async () => {
		assert.deepEqual(await dated([{ versionId: 'v1', timestamp: MONDAY, unpublishedTime: MONDAY }]), {
			published: ['v1 2026-06-01T14:00:00.000Z'],
			notPublic: [],
		});
	});

	test('is a version that is scheduled for a time after the clock, and not one that is scheduled for that very time', async () => {
		const scheduled = [{ versionId: 'v1', timestamp: MONDAY, publishFromTime: FRIDAY }];

		assert.deepEqual(await dated(scheduled, () => new Date(WEDNESDAY)), {
			published: [],
			notPublic: ['v1 not-public-yet'],
		});
		assert.deepEqual(await dated(scheduled, () => new Date(FRIDAY)), {
			published: ['v1 2026-06-05T08:00:00.000Z'],
			notPublic: [],
		});
	});

	test('is decided with the clock of the machine when no clock is given', async () => {
		assert.deepEqual(
			await dated([
				{ versionId: 'v2', timestamp: '2020-02-01T00:00:00Z', publishFromTime: '2999-01-01T00:00:00Z' },
				{
					versionId: 'v1',
					timestamp: '2020-01-01T00:00:00Z',
					publishFromTime: '2020-01-02T00:00:00Z',
					unpublishedTime: '2020-01-20T00:00:00Z',
				},
			]),
			{ published: ['v1 2020-01-02T00:00:00.000Z'], notPublic: ['v2 not-public-yet'] }
		);
	});

	test('is "never-public", and not "not-public-yet", when the content was unpublished before a time that has not come', async () => {
		assert.deepEqual(
			await dated(
				[{ versionId: 'v1', timestamp: MONDAY, publishFromTime: FRIDAY, unpublishedTime: WEDNESDAY }],
				() => new Date(TUESDAY)
			),
			{ published: [], notPublic: ['v1 never-public'] }
		);
	});

	test('is listed oldest first, with the others', async () => {
		assert.deepEqual(
			await dated(
				[
					{ versionId: 'v3', timestamp: '2026-06-10T00:00:00Z', publishFromTime: '2026-06-12T00:00:00Z' },
					{ versionId: 'v2', timestamp: WEDNESDAY, publishFromTime: FRIDAY, unpublishedTime: '2026-06-04T00:00:00Z' },
					{ versionId: 'v1', timestamp: MONDAY, unpublishedTime: TUESDAY },
				],
				() => new Date('2026-06-11T00:00:00Z')
			),
			{ published: ['v1 2026-06-01T14:00:00.000Z'], notPublic: ['v2 never-public', 'v3 not-public-yet'] }
		);
	});
});

// The time the clock of the tests below gives: 13:40 on 8 December 2026
const AT = '2026-12-08T13:40:00.000Z';
const clockAtAT = () => new Date(AT);

// A clock that gives AT the first time it is read, and one second later each time after that
const ticking = () => {
	let reads = 0;
	return () => {
		reads += 1;
		return new Date(Date.parse(AT) + (reads - 1) * 1000);
	};
};

const PAGE_URL = `${SERVICES}/content?id=${PAGE}&locale=no`;
const FRAGMENT_URL = `${SERVICES}/content?id=${FRAGMENT}&locale=no`;

// An answer that lists one version as XP in dev listed the versions of a page on 2026-12-08: with the id of its
// commit, and with null as the time of the commit
const oneWithoutCommitTime = json({
	contentRaw: {},
	versions: [{ versionId: 'v1', commitId: 'c1', timestamp: '2026-01-01T00:00:00Z', committedTime: null }],
});

// An answer for the fragment that lists two versions. The first has the time of its commit, and the second has
// `secondCommittedTime`.
const fragmentVersions = (secondCommittedTime: string | null) =>
	json({
		contentRaw: {},
		versions: [
			{ versionId: 'f2', commitId: 'c-f2', timestamp: '2026-02-01T00:00:00Z', committedTime: secondCommittedTime },
			{ versionId: 'f1', commitId: 'c-f1', timestamp: '2026-01-01T00:00:00Z', committedTime: '2026-01-01T00:00:00Z' },
		],
	});
const fragmentWithCommitTimes = fragmentVersions('2026-02-01T00:00:00Z');

// The error that a promise rejects with
const rejectionOf = async (promise: Promise<unknown>): Promise<Error> => {
	const error = await promise.then(
		() => undefined,
		(rejected: unknown) => rejected
	);
	assert.ok(error instanceof Error, 'The promise did not reject with an error');
	return error;
};

describe('an answer that lists a version without the time of its commit', () => {
	test('makes the client reject with an error that names the versions and their commits', async () => {
		const { client } = clientFor(
			{
				[PAGE_URL]: json({
					contentRaw: {},
					versions: [
						{
							versionId: 'v4',
							commitId: 'c4',
							timestamp: '2026-04-01T00:00:00Z',
							committedTime: '2026-04-01T00:00:00Z',
						},
						{ versionId: 'v3', commitId: 'c3', timestamp: '2026-03-01T00:00:00Z', committedTime: null },
						{ versionId: 'v2', commitId: 'c2', timestamp: '2026-02-01T00:00:00Z', committedTime: '' },
						// Without the id of a commit too
						{ versionId: 'v1', timestamp: '2026-01-01T00:00:00Z' },
					],
				}),
			},
			0,
			{ now: clockAtAT }
		);

		const error = await rejectionOf(client.content(PAGE, 'no'));

		assert.equal(
			error.message,
			`XP sent no time of the commit for 3 of the 4 versions in its answer for ${PAGE}:no, in 1 answer, at ${AT}. ` +
				'Versions without it: v3 (commit c3), v2 (commit c2), v1 (no commit). ' +
				'No answer in this run has had the times of the commits.'
		);
		assert.equal(isMissingCommitTimeError(error), true);
	});

	test('makes an error about the last such answer, when the answers differ', async () => {
		const answers = [
			oneWithoutCommitTime,
			json({
				contentRaw: {},
				versions: [
					{ versionId: 'v2', commitId: 'c2', timestamp: '2026-02-01T00:00:00Z', committedTime: null },
					{ versionId: 'v1', commitId: 'c1', timestamp: '2026-01-01T00:00:00Z', committedTime: null },
				],
			}),
		];
		const { client } = clientFor({ [PAGE_URL]: () => answers.shift() ?? { status: 404 } }, 1, { now: clockAtAT });

		const error = await rejectionOf(client.content(PAGE, 'no'));

		assert.ok(
			error.message.startsWith(
				`XP sent no time of the commit for 2 of the 2 versions in its answer for ${PAGE}:no, in 2 answers, from ${AT} ` +
					`to ${AT}. Versions without it: v2 (commit c2), v1 (commit c1). `
			)
		);
	});

	test('makes an error that isMissingCommitTimeError() tells from other errors, also from one with the same message', async () => {
		const { client } = clientFor({ [PAGE_URL]: oneWithoutCommitTime, [FRAGMENT_URL]: { status: 502 } });

		const error = await rejectionOf(client.content(PAGE, 'no'));
		const otherError = await rejectionOf(client.content(FRAGMENT, 'no'));

		assert.equal(isMissingCommitTimeError(error), true);
		assert.equal(isMissingCommitTimeError(otherError), false);
		assert.equal(isMissingCommitTimeError(new Error(error.message)), false);
		assert.equal(isMissingCommitTimeError(error.message), false);
	});

	test('is asked for again, and each such answer is logged with three of its versions, their commits and its headers without cookies', async () => {
		const { logger, lines } = replayLogger();
		const { client, requestsTo } = clientFor(
			{
				[PAGE_URL]: {
					body: JSON.stringify({
						contentRaw: {},
						versions: [
							{ versionId: 'v4', commitId: 'c4', timestamp: '2026-04-01T00:00:00Z', committedTime: null },
							{ versionId: 'v3', commitId: 'c3', timestamp: '2026-03-01T00:00:00Z', committedTime: null },
							{ versionId: 'v2', timestamp: '2026-02-01T00:00:00Z', committedTime: null },
							{ versionId: 'v1', commitId: 'c1', timestamp: '2026-01-01T00:00:00Z', committedTime: null },
						],
					}),
					headers: { 'content-type': 'application/json', 'x-served-by': 'xp-1', 'set-cookie': 'JSESSIONID=1a2b' },
				},
			},
			1,
			{ logger, now: ticking() }
		);

		const error = await rejectionOf(client.content(PAGE, 'no'));

		assert.equal(requestsTo(PAGE_URL), 2);
		const logged = {
			content: `${PAGE}:no`,
			listed: 4,
			withoutCommitTime: 4,
			versions: [
				{ version: 'v4', commit: 'c4', savedAt: '2026-04-01T00:00:00Z' },
				{ version: 'v3', commit: 'c3', savedAt: '2026-03-01T00:00:00Z' },
				{ version: 'v2', commit: null, savedAt: '2026-02-01T00:00:00Z' },
			],
			headers: { 'content-type': 'application/json', 'x-served-by': 'xp-1' },
		};
		assert.deepEqual(lines, [
			{
				level: 'warn',
				message: 'XP listed versions without the time of their commit',
				details: [{ ...logged, attempt: 1 }],
			},
			{
				level: 'warn',
				message: 'XP listed versions without the time of their commit',
				details: [{ ...logged, attempt: 2 }],
			},
		]);
		assert.equal(
			error.message,
			`XP sent no time of the commit for 4 of the 4 versions in its answer for ${PAGE}:no, in 2 answers, from ` +
				'2026-12-08T13:40:00.000Z to 2026-12-08T13:40:01.000Z. Versions without it: v4 (commit c4), v3 (commit c3), ' +
				'v2 (no commit), and 1 more. No answer in this run has had the times of the commits.'
		);
	});

	test('is asked for again, and the versions are returned with their times when the next answer has them, with a warning', async () => {
		const { logger, lines } = replayLogger();
		const answers = [
			oneWithoutCommitTime,
			json({
				contentRaw: {},
				versions: [
					{ versionId: 'v1', commitId: 'c1', timestamp: '2026-01-01T00:00:00Z', committedTime: '2026-01-02T09:00:00Z' },
				],
			}),
		];
		const { client } = clientFor({ [PAGE_URL]: () => answers.shift() ?? { status: 404 } }, 1, { logger });

		const answer = await client.content(PAGE, 'no');

		assert.deepEqual(
			answer?.versions.map(({ id, publishedAt }) => `${id} ${publishedAt}`),
			['v1 2026-01-02T09:00:00.000Z']
		);
		assert.deepEqual(
			lines.map(({ message }) => message),
			[
				'XP listed versions without the time of their commit',
				'XP sent the time of every commit when it was asked again',
			]
		);
		assert.deepEqual(lines[1]?.details, [{ content: `${PAGE}:no`, attempt: 2 }]);
	});

	test('is the only kind of answer that is logged: content with the time of every commit logs nothing', async () => {
		const { logger, lines } = replayLogger();
		const { client } = clientFor({ [FRAGMENT_URL]: fragmentWithCommitTimes }, 1, { logger });

		await client.content(FRAGMENT, 'no');

		assert.deepEqual(lines, []);
	});

	test('makes an error with the reason the last attempt failed, when that attempt failed in another way', async () => {
		const answers: Answer[] = [oneWithoutCommitTime, { status: 500 }];
		const { client } = clientFor({ [PAGE_URL]: () => answers.shift() ?? { status: 404 } }, 1, { now: clockAtAT });

		const error = await rejectionOf(client.content(PAGE, 'no'));

		assert.equal(
			error.message,
			`XP sent no time of the commit for 1 of the 1 versions in its answer for ${PAGE}:no, in 1 answer, at ${AT}. ` +
				'Versions without it: v1 (commit c1). No answer in this run has had the times of the commits. ' +
				`The last attempt failed: XP's content service answered 500 for ${PAGE}:no`
		);
		assert.equal(isMissingCommitTimeError(error), true);
	});

	test('is the same for an answer for a version as of a time', async () => {
		const { client } = clientFor({ [`${PAGE_URL}&versionId=v1&time=2026-02-01T00%3A00%3A00Z`]: oneWithoutCommitTime });

		const error = await rejectionOf(client.content(PAGE, 'no', { id: 'v1', time: '2026-02-01T00:00:00.000Z' }));

		assert.ok(
			error.message.startsWith(
				`XP sent no time of the commit for 1 of the 1 versions in its answer for ${PAGE}:no:v1, `
			)
		);
		assert.equal(isMissingCommitTimeError(error), true);
	});
});

// Asks for the fragment, whose first answer has the time of every commit, and then for the page, whose answers
// have none. `fragmentNow` is what XP answers when the client asks for the fragment again. Returns the end of the
// error, which is what XP sent for the fragment then, and how many times the fragment was asked for.
const errorAfter = async (fragmentNow: Answer) => {
	const answers = [fragmentWithCommitTimes, fragmentNow];
	const { client, requestsTo } = clientFor(
		{ [FRAGMENT_URL]: () => answers.shift() ?? { status: 404 }, [PAGE_URL]: oneWithoutCommitTime },
		2,
		{ now: clockAtAT }
	);
	await client.content(FRAGMENT, 'no');
	const error = await rejectionOf(client.content(PAGE, 'no'));
	return { end: error.message.split('Versions without it: v1 (commit c1). ')[1], asked: requestsTo(FRAGMENT_URL) };
};

describe('the end of the error for an answer without the time of a commit', () => {
	test('is that XP sends the times now for the content of the last answer that had them, when it does', async () => {
		assert.deepEqual(await errorAfter(fragmentWithCommitTimes), {
			end: `XP sent the times for ${FRAGMENT}:no at ${AT}, and sends them for it now.`,
			asked: 2,
		});
	});

	test('is for how many versions of that content XP sends no time of a commit now, when it sends none for some', async () => {
		assert.deepEqual(await errorAfter(fragmentVersions(null)), {
			end: `XP sent the times for ${FRAGMENT}:no at ${AT}, and now sends none for 1 of its 2 versions.`,
			asked: 2,
		});
	});

	test('is that XP sent no list of versions for that content, when it answers 404 or with something that is not content', async () => {
		const end = `XP sent the times for ${FRAGMENT}:no at ${AT}, and sent no list of versions for it now.`;

		assert.deepEqual(await errorAfter({ status: 404 }), { end, asked: 2 });
		assert.deepEqual(await errorAfter(json({ versions: 'ingen' })), { end, asked: 2 });
	});

	test('is how the request for that content failed, when it failed, and the request is sent once', async () => {
		assert.deepEqual(await errorAfter({ status: 500 }), {
			end:
				`XP sent the times for ${FRAGMENT}:no at ${AT}, and failed when it was asked for it now: ` +
				`XP's content service answered 500 for ${FRAGMENT}:no`,
			asked: 2,
		});
	});

	test('is about the content of the last answer that had the times', async () => {
		const { client, requestsTo } = clientFor(
			{
				[FRAGMENT_URL]: fragmentWithCommitTimes,
				[`${SERVICES}/content?id=${OTHER_PAGE}&locale=en`]: fragmentWithCommitTimes,
				[PAGE_URL]: oneWithoutCommitTime,
			},
			0,
			{ now: clockAtAT }
		);
		await client.content(FRAGMENT, 'no');
		await client.content(OTHER_PAGE, 'en');

		const error = await rejectionOf(client.content(PAGE, 'no'));

		assert.ok(error.message.endsWith(`XP sent the times for ${OTHER_PAGE}:en at ${AT}, and sends them for it now.`));
		assert.equal(requestsTo(`${SERVICES}/content?id=${OTHER_PAGE}&locale=en`), 2);
		assert.equal(requestsTo(FRAGMENT_URL), 1);
	});

	test('is that no answer had the times, when the answers before it listed no versions', async () => {
		const { client, requestsTo } = clientFor({
			[FRAGMENT_URL]: json({ contentRaw: {}, versions: [] }),
			[PAGE_URL]: oneWithoutCommitTime,
		});
		await client.content(FRAGMENT, 'no');

		const error = await rejectionOf(client.content(PAGE, 'no'));

		assert.ok(error.message.endsWith('No answer in this run has had the times of the commits.'));
		assert.equal(requestsTo(FRAGMENT_URL), 1);
	});
});

describe('fetching a file', () => {
	test('returns the bytes of a version of a file, and its media type without parameters', async () => {
		const { client, calls } = clientFor({
			[`${SERVICES}/attachment?id=${PAGE}&locale=no&versionId=m1`]: {
				body: 'PDF',
				headers: { 'content-type': 'application/pdf; charset=binary' },
			},
		});

		const file = await client.attachment(PAGE, 'no', 'm1');

		assert.deepEqual(file, { bytes: new Uint8Array(Buffer.from('PDF')), mediaType: 'application/pdf' });
		assert.equal(header(calls[0], 'secret'), SECRET);
	});

	test('rejects when XP has no file for the version, and does not ask again', async () => {
		const { client, calls } = clientFor({}, 2);

		await assert.rejects(client.attachment(PAGE, 'no', 'm1'), { message: `XP has no file for ${PAGE}:no:m1` });
		assert.equal(calls.length, 1);
	});
});

describe('rendering', () => {
	test('posts the render props to the frontend with the layer and noRedirect, and returns the HTML', async () => {
		const { client, calls } = clientFor({ [RENDER]: { body: '<html><p>Innhold</p></html>' } });

		const html = await client.render({ _id: PAGE, data: { text: 'Innhold' } }, 'nn');

		assert.equal(html, '<html><p>Innhold</p></html>');
		assert.equal(calls[0]?.init?.method, 'POST');
		assert.equal(header(calls[0], 'secret'), SECRET);
		assert.equal(header(calls[0], 'content-type'), 'application/json');
		assert.deepEqual(sent(calls[0]), {
			contentProps: { contentLayer: 'nn', _id: PAGE, data: { text: 'Innhold' }, noRedirect: true },
		});
	});

	test('keeps the contentLayer that XP has put in the render props', async () => {
		const { client, calls } = clientFor({ [RENDER]: { body: '' } });

		await client.render({ _id: PAGE, contentLayer: 'no' }, 'nn');

		assert.equal(sent(calls[0]).contentProps.contentLayer, 'no');
	});

	test('rejects with the status when the frontend answers with an error', async () => {
		const { client } = clientFor({ [RENDER]: { status: 500 } });

		await assert.rejects(client.render({ _id: PAGE }, 'no'), {
			message: `The frontend answered 500 when rendering ${PAGE}`,
		});
	});

	test('rejects at once when the frontend answers 404, which it does for a wrong secret', async () => {
		const { client, calls } = clientFor({}, 2);

		await assert.rejects(client.render({ _id: PAGE }, 'no'), /answered 404 when rendering .* wrong secret/);
		assert.equal(calls.length, 1);
	});
});

describe('a request that fails', () => {
	test('is sent again, and the answer of the attempt that works is returned', async () => {
		let attempts = 0;
		const { client } = clientFor(
			{
				[`${SERVICES}/locales`]: () => {
					attempts += 1;
					return attempts < 3 ? { status: 503 } : json({ locales: ['no'] });
				},
			},
			2
		);

		assert.deepEqual(await client.locales(), ['no']);
		assert.equal(attempts, 3);
	});

	// Found by the third run against XP, on 2026-12-01: XP answered 500 for one version of a form, and the log had the
	// status and nothing about why
	test('adds what a failed answer says about why: the msg or the message of its JSON', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=xx`]: json({ msg: 'Invalid locale specified: xx' }, 400),
			[`${SERVICES}/locales`]: json({ message: 'Not authorized' }, 401),
			[`${SERVICES}/nodeList?locale=no&after=&count=2000`]: json({ error: 'Annet' }, 500),
		});

		await assert.rejects(client.content(PAGE, 'xx'), {
			message: `XP's content service answered 400 for ${PAGE}:xx: Invalid locale specified: xx`,
		});
		await assert.rejects(client.locales(), {
			message: "XP's locales service answered 401 for the list of locales: Not authorized",
		});
		// JSON with neither of the two is added as it is
		await assert.rejects(client.listNodes('no'), {
			message: 'XP\'s nodeList service answered 500 for no: {"error":"Annet"}',
		});
	});

	// As XP in dev answered each 500 in the fourth run, on 2026-12-01: with the error page of the site. The first 300
	// characters of its text were its menu.
	test('adds only the title of an HTML error page that has one', async () => {
		const errorPage =
			'<!DOCTYPE html><html lang="no"><head><meta charset="utf-8"><title>\n  Feilside - www.nav.no </title></head><body>' +
			'<ul><li>Høykontrast</li><li>Skriftstørrelse</li></ul><h1>Oops, noe gikk galt</h1></body></html>';
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: {
				status: 500,
				body: errorPage,
				headers: { 'content-type': 'text/html' },
			},
		});

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP's content service answered 500 for ${PAGE}:no: Feilside - www.nav.no`,
		});
	});

	test('adds the text of an HTML error page without a title as one line, without its markup, comments, script and styles', async () => {
		const errorPage =
			'<html><head><style>h1 { color: red }</style><script>if (1 < 2) report("<p>")</script></head>\n<body>' +
			'<!--[if lt IE 9]> <p>Gammel nettleser</p> <![endif]-->' +
			'<h1>500 - Internal Server Error</h1>\n\t<p>TypeError: Cannot read property "data" from undefined</p></body></html>';
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: {
				status: 500,
				body: errorPage,
				headers: { 'content-type': 'text/html' },
			},
		});

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP's content service answered 500 for ${PAGE}:no: 500 - Internal Server Error TypeError: Cannot read property "data" from undefined`,
		});
	});

	test('adds at most the first 300 characters of what a failed answer says', async () => {
		const { client } = clientFor({ [RENDER]: { status: 500, body: 'x'.repeat(301) } });

		await assert.rejects(client.render({ _id: PAGE }, 'no'), {
			message: `The frontend answered 500 when rendering ${PAGE}: ${'x'.repeat(300)}…`,
		});
	});

	test('rejects with the service, the status and what was asked for when every attempt has failed', async () => {
		const { client, calls } = clientFor({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: { status: 502 } }, 2);

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP's content service answered 502 for ${PAGE}:no`,
		});
		assert.equal(calls.length, 3);
	});

	test('is sent again when the answer is cut short, so that its JSON cannot be read', async () => {
		let attempts = 0;
		const { client } = clientFor(
			{
				[`${SERVICES}/locales`]: () => {
					attempts += 1;
					return attempts === 1
						? { body: '{"locales":["no"', headers: { 'content-type': 'application/json' } }
						: json({ locales: ['no'] });
				},
			},
			1
		);

		assert.deepEqual(await client.locales(), ['no']);
	});

	test('is sent again when no answer comes, and rejects with what was asked for and the reason', async () => {
		let attempts = 0;
		const client = createXpClient({
			origin: XP,
			renderUrl: RENDER,
			secret: SECRET,
			fetch: async () => {
				attempts += 1;
				throw new TypeError('fetch failed');
			},
			retries: 2,
			retryDelay: 0,
		});

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP's content service did not answer (fetch failed) for ${PAGE}:no`,
		});
		assert.equal(attempts, 3);
		await assert.rejects(client.render({ _id: PAGE }, 'no'), {
			message: `The frontend did not answer (fetch failed) when rendering ${PAGE}`,
		});
	});

	test('gives up on an answer that has not come after `timeout` milliseconds', async () => {
		const client = createXpClient({
			origin: XP,
			renderUrl: RENDER,
			secret: SECRET,
			// Answers only when the request is given up
			fetch: (_, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
				}),
			timeout: 5,
			retries: 0,
		});

		await assert.rejects(
			client.locales(),
			/^Error: XP's locales service did not answer \(.*timeout.*\) for the list of locales$/
		);
	});

	test('is not sent again for an answer in the 400s, which would be the same the next time', async () => {
		const { client, calls } = clientFor({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: { status: 400 } }, 2);

		await assert.rejects(client.content(PAGE, 'no'), /answered 400/);
		assert.equal(calls.length, 1);
	});

	test('is sent again for 429', async () => {
		const { client, calls } = clientFor({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: { status: 429 } }, 1);

		await assert.rejects(client.content(PAGE, 'no'), /answered 429/);
		assert.equal(calls.length, 2);
	});
});

test('the fake XP answers 401 without the secret, as XP does', async () => {
	const xp = fakeXp([]);
	const client = createXpClient({ origin: XP, renderUrl: RENDER, secret: 'feil', fetch: xp.fetch, retries: 0 });

	await assert.rejects(client.locales(), {
		message: "XP's locales service answered 401 for the list of locales: Not authorized",
	});
});
