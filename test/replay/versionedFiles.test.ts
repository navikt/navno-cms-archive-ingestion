// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { indexNodes } from '../../src/replay/nodeIndex.ts';
import { attachmentOf, createVersionedFileFetcher } from '../../src/replay/versionedFiles.ts';
import { createXpClient, type XpClient, type XpContent } from '../../src/replay/xpClient.ts';
import { fakeXp, FILE, linkTo, RENDER, SECRET, XP, type FakeContent } from './fakeXp.ts';

const JANUARY = '2026-01-01T00:00:00.000Z';
const FEBRUARY = '2026-02-01T00:00:00.000Z';
const MARCH = '2026-03-01T00:00:00.000Z';

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// A file with a version from 1 January and one from 1 March
const spreadsheet = (locales = ['no']): FakeContent => ({
	id: FILE,
	type: 'media:spreadsheet',
	locales,
	fileName: 'tall.xlsx',
	mediaType: 'application/vnd.ms-excel',
	versions: [
		{ id: 'm1', time: JANUARY, bytes: 'Tall fra januar' },
		{ id: 'm2', time: MARCH, bytes: 'Tall fra mars' },
	],
});

const fetcherFor = (contents: FakeContent[]) => {
	const xp = fakeXp(contents);
	const client = createXpClient({ origin: XP, renderUrl: RENDER, secret: SECRET, fetch: xp.fetch, retries: 0 });
	const nodes = indexNodes(
		contents.flatMap(({ id, type, locales = ['no'] }) => locales.map((locale) => ({ id, locale, type }))),
		'no'
	);
	return { xp, fetchFileAsOf: createVersionedFileFetcher({ xp: client, nodes }) };
};

// An XP client that answers `content` with `content` for any file, and `attachment` with the bytes `Tall`. It records
// the version id of each request to `attachment` in `attachmentRequests`.
const stubXp = (content: XpContent, attachmentRequests: string[] = []): XpClient => ({
	locales: async () => ['no'],
	listNodes: async () => [],
	content: async () => content,
	attachment: async (_id, _locale, versionId) => {
		attachmentRequests.push(versionId);
		return { bytes: new Uint8Array(Buffer.from('Tall')) };
	},
	render: async () => '',
});

describe('attachmentOf', () => {
	test('reads the content id and the fingerprint from the URL of an attachment, with inline or download', () => {
		assert.deepEqual(
			attachmentOf('https://www.nav.no/_/attachment/download/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518/tall.xlsx'),
			{ id: 'dd43500e-b26c-4b88-bdaf-1038b63c7ef4', fingerprint: '17abb518' }
		);
		assert.deepEqual(
			attachmentOf(
				'https://www.dev.nav.no/_/attachment/inline/DD43500E-B26C-4B88-BDAF-1038B63C7EF4:17ABB518/tall%20i%20dag.xlsx?a=1'
			),
			{ id: 'dd43500e-b26c-4b88-bdaf-1038b63c7ef4', fingerprint: '17abb518' }
		);
	});

	test('reads them from the URL of an attachment in another layer, which has the locale after /_/', () => {
		assert.deepEqual(
			attachmentOf('https://www.nav.no/_/en/attachment/inline/a0c97ea9-2c95-44c5-bb6c-8628d25207b6:a1bad08d/liste.pdf'),
			{ id: 'a0c97ea9-2c95-44c5-bb6c-8628d25207b6', fingerprint: 'a1bad08d' }
		);
	});

	test('returns undefined for a URL that is not an attachment in XP, has no fingerprint, or is not a URL', () => {
		assert.equal(attachmentOf('https://www.nav.no/tall.xlsx'), undefined);
		assert.equal(
			attachmentOf('https://www.nav.no/_/attachment/inline/dd43500e-b26c-4b88-bdaf-1038b63c7ef4/tall.xlsx'),
			undefined
		);
		assert.equal(
			attachmentOf('https://www.nav.no/_/image/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518/width-768/a.png'),
			undefined
		);
		assert.equal(attachmentOf('ikke en URL'), undefined);
		// The path of an attachment in the query string of another URL
		assert.equal(
			attachmentOf(
				'https://example.com/vis?fil=https://www.nav.no/_/attachment/download/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518/tall.xlsx'
			),
			undefined
		);
	});
});

describe('fetching a file as it was at a time', () => {
	test('fetches the version that was the published one at the time, and returns its bytes, SHA-256 and media type', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([spreadsheet()]);

		const inFebruary = await fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall fra januar', 'tall.xlsx'));
		const inMarch = await fetchFileAsOf('no', MARCH)(linkTo(FILE, 'Tall fra mars', 'tall.xlsx'));

		assert.deepEqual(inFebruary, {
			bytes: new Uint8Array(Buffer.from('Tall fra januar')),
			sha256: sha256('Tall fra januar'),
			mediaType: 'application/vnd.ms-excel',
		});
		assert.equal(Buffer.from(inMarch.bytes).toString(), 'Tall fra mars');
		assert.deepEqual(
			xp.requestsTo('attachment').map(({ params }) => params),
			[
				{ id: FILE, locale: 'no', versionId: 'm1' },
				{ id: FILE, locale: 'no', versionId: 'm2' },
			]
		);
	});

	test('rejects when the bytes are not the ones the fingerprint in the link is made from', async () => {
		const { fetchFileAsOf } = fetcherFor([spreadsheet()]);

		// The link has the fingerprint of the file from March, and the time is in February
		await assert.rejects(fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall fra mars', 'tall.xlsx')), {
			message: `The link has the fingerprint ${sha1('Tall fra mars')}, and the version of the file from ${JANUARY} has ${sha1('Tall fra januar')}`,
		});
	});

	test('fetches the version that was saved last at the time, also when that version was published after the time', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([
			{
				...spreadsheet(),
				versions: [
					{ id: 'm1', time: JANUARY, bytes: 'Tall fra januar' },
					// Saved on 1 February, and published on 1 March
					{ id: 'm2', time: FEBRUARY, committedTime: MARCH, bytes: 'Tall fra februar' },
				],
			},
		]);

		const file = await fetchFileAsOf('no', '2026-02-15T00:00:00.000Z')(linkTo(FILE, 'Tall fra februar', 'tall.xlsx'));

		assert.equal(Buffer.from(file.bytes).toString(), 'Tall fra februar');
		assert.deepEqual(
			xp.requestsTo('attachment').map(({ params }) => params.versionId),
			['m2']
		);
	});

	test('has the time the version was saved in the reason for rejecting, also for a version that was published later', async () => {
		const { fetchFileAsOf } = fetcherFor([
			{
				...spreadsheet(),
				versions: [
					// Saved on 1 January, and published on 10 January
					{ id: 'm1', time: JANUARY, committedTime: '2026-01-10T00:00:00Z', bytes: 'Tall fra januar' },
					{ id: 'm2', time: MARCH, bytes: 'Tall fra mars' },
				],
			},
		]);

		await assert.rejects(fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall fra mars', 'tall.xlsx')), {
			message: `The link has the fingerprint ${sha1('Tall fra mars')}, and the version of the file from ${JANUARY} has ${sha1('Tall fra januar')}`,
		});
	});

	test('does not fetch a version that was never public', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([
			{
				...spreadsheet(),
				versions: [
					{ id: 'm1', time: JANUARY, bytes: 'Tall fra januar' },
					// Scheduled on 1 February for 1 April, and unpublished on 1 March
					{
						id: 'm2',
						time: FEBRUARY,
						publishFrom: '2026-04-01T00:00:00Z',
						unpublishedTime: MARCH,
						bytes: 'Tall som aldri ble publisert',
					},
				],
			},
		]);

		await assert.rejects(
			fetchFileAsOf('no', '2026-02-15T00:00:00.000Z')(linkTo(FILE, 'Tall som aldri ble publisert', 'tall.xlsx')),
			{
				message: `The link has the fingerprint ${sha1('Tall som aldri ble publisert')}, and the version of the file from ${JANUARY} has ${sha1('Tall fra januar')}`,
			}
		);
		assert.deepEqual(
			xp.requestsTo('attachment').map(({ params }) => params.versionId),
			['m1']
		);
	});

	// Found by the third run against XP, on 2026-12-01. A page had one version, from 2019-12-01T19:46:03.057Z, and XP
	// had no version from that time or earlier of any of the six files that the page links to.
	test('fetches the oldest version when every version that XP has of the file is from after the time', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([spreadsheet()]);

		const file = await fetchFileAsOf('no', '2025-06-01T00:00:00.000Z')(linkTo(FILE, 'Tall fra januar'));

		assert.equal(Buffer.from(file.bytes).toString(), 'Tall fra januar');
		assert.deepEqual(
			xp.requestsTo('attachment').map(({ params }) => params.versionId),
			['m1']
		);
	});

	test('rejects when the oldest version is not the file that the link has the fingerprint of', async () => {
		const { fetchFileAsOf } = fetcherFor([spreadsheet()]);

		await assert.rejects(fetchFileAsOf('no', '2025-06-01T00:00:00.000Z')(linkTo(FILE, 'Tall fra mars')), {
			message: `The link has the fingerprint ${sha1('Tall fra mars')}, and the version of the file from ${JANUARY} has ${sha1('Tall fra januar')}`,
		});
	});

	test('rejects when XP has no content with the id of the file, after asking twice', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([]);

		await assert.rejects(fetchFileAsOf('no', MARCH)(linkTo(FILE, 'Tall fra januar')), {
			message: 'XP has no content with the id of the file: it answered 404, also when it was asked again',
		});
		assert.equal(xp.requestsTo('content').length, 2);
		assert.equal(xp.requestsTo('attachment').length, 0);
	});

	test('rejects when XP lists no version of the file, and says so', async () => {
		const fetchFileAsOf = createVersionedFileFetcher({
			xp: stubXp({ raw: { _id: FILE }, versions: [], notPublic: [] }),
			nodes: indexNodes([], 'no'),
		});

		await assert.rejects(fetchFileAsOf('no', MARCH)(linkTo(FILE, 'Tall fra januar')), {
			message: 'XP lists no version of the file, also when it was asked again',
		});
	});

	test('rejects when every version that XP lists of the file was never public, and says how many it lists', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([
			{
				...spreadsheet(),
				// Scheduled on 1 January for 1 April, and unpublished on 1 March
				versions: [
					{
						id: 'm1',
						time: JANUARY,
						publishFrom: '2026-04-01T00:00:00Z',
						unpublishedTime: MARCH,
						bytes: 'Tall som aldri ble publisert',
					},
				],
			},
		]);

		await assert.rejects(fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall som aldri ble publisert')), {
			message:
				'XP lists no version of the file that was published, also when it was asked again. It lists versions that never were: 1.',
		});
		assert.equal(xp.requestsTo('attachment').length, 0);
	});

	// Found by the replay of 2026-12-04 in dev. XP answered 404 or listed no version for 25 files that it listed versions
	// of on 2026-12-07, and the answer was kept, so each of them was missing for every page after it in the run.
	test('asks XP again when it answers 404 for a file, and fetches the file', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([spreadsheet()]);
		xp.fail(`content?id=${FILE}`, 404, 1);

		const file = await fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall fra januar'));

		assert.equal(Buffer.from(file.bytes).toString(), 'Tall fra januar');
		assert.equal(xp.requestsTo('content').length, 2);
	});

	test('does not keep an answer without versions for the next page', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([spreadsheet()]);
		xp.fail(`content?id=${FILE}`, 404, 3);

		await assert.rejects(fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall fra januar')));
		// XP is asked twice again, and answers the second time
		const file = await fetchFileAsOf('no', MARCH)(linkTo(FILE, 'Tall fra mars'));

		assert.equal(Buffer.from(file.bytes).toString(), 'Tall fra mars');
		assert.equal(xp.requestsTo('content').length, 4);
	});

	test('keeps the versions that XP lists when it is asked again, for the next page', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([spreadsheet()]);
		xp.fail(`content?id=${FILE}`, 404, 1);

		await fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall fra januar'));
		await fetchFileAsOf('no', MARCH)(linkTo(FILE, 'Tall fra mars'));

		assert.equal(xp.requestsTo('content').length, 2);
	});

	// Found by the replay of 2026-12-04 in dev. Six spreadsheets of the statistics of February 2026 were scheduled,
	// unpublished before that time, and published again minutes later as they were. XP listed only the version that
	// was scheduled.
	test('fetches the version that is published now when XP leaves it out of its list', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([
			{
				...spreadsheet(),
				versions: [
					// Scheduled on 1 January for 1 April, and unpublished on 1 February
					{
						id: 'm1',
						time: JANUARY,
						publishFrom: '2026-04-01T00:00:00Z',
						unpublishedTime: FEBRUARY,
						bytes: 'Tall fra januar',
					},
					// Published again on 1 March as it was
					{ id: 'm2', time: MARCH, unlisted: true, bytes: 'Tall fra januar' },
				],
			},
		]);

		// A page from before the file was published again links to it
		const file = await fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall fra januar'));

		assert.equal(Buffer.from(file.bytes).toString(), 'Tall fra januar');
		assert.deepEqual(
			xp.requestsTo('attachment').map(({ params }) => params.versionId),
			['m2']
		);
	});

	test('picks the version that is published now by the time it was saved, as it picks the versions that XP lists', async () => {
		const attachmentRequests: string[] = [];
		const fetchFileAsOf = createVersionedFileFetcher({
			xp: stubXp(
				{
					// Saved on 1 March, and published on 1 May
					raw: {
						_id: FILE,
						_versionKey: 'm2',
						_ts: '2026-03-01T00:00:00.123456789Z',
						publish: { from: '2026-05-01T00:00:00Z' },
					},
					versions: [
						{
							id: 'm3',
							contentId: FILE,
							locale: 'no',
							savedAt: '2026-04-01T00:00:00.000Z',
							publishedAt: '2026-04-01T00:00:00.000Z',
						},
					],
					notPublic: [],
				},
				attachmentRequests
			),
			nodes: indexNodes([], 'no'),
		});

		// After it was saved, and before it was published
		await fetchFileAsOf('no', '2026-03-15T00:00:00.000Z')(linkTo(FILE, 'Tall'));
		// Before every version: the oldest, which is the one that was saved first
		await fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall'));
		// After the version that XP lists was saved
		await fetchFileAsOf('no', '2026-04-15T00:00:00.000Z')(linkTo(FILE, 'Tall'));

		assert.deepEqual(attachmentRequests, ['m2', 'm2', 'm3']);
		// The time it was saved is written as the archive writes every time
		await assert.rejects(fetchFileAsOf('no', '2026-03-15T00:00:00.000Z')(linkTo(FILE, 'Annet')), {
			message: `The link has the fingerprint ${sha1('Annet')}, and the version of the file from 2026-03-01T00:00:00.123Z has ${sha1('Tall')}`,
		});
	});

	test('adds no version from the raw content without a publish.from, or when XP lists it', async () => {
		const withoutPublishFrom = createVersionedFileFetcher({
			xp: stubXp({ raw: { _id: FILE, _versionKey: 'm2', _ts: MARCH }, versions: [], notPublic: [] }),
			nodes: indexNodes([], 'no'),
		});
		await assert.rejects(withoutPublishFrom('no', MARCH)(linkTo(FILE, 'Tall')), {
			message: 'XP lists no version of the file, also when it was asked again',
		});

		// The version is listed as never public, and is not added as published
		const neverPublic = {
			id: 'm2',
			contentId: FILE,
			locale: 'no',
			savedAt: MARCH,
			publishedAt: '2026-04-01T00:00:00.000Z',
			reason: 'never-public' as const,
		};
		const listedAsNeverPublic = createVersionedFileFetcher({
			xp: stubXp({
				raw: { _id: FILE, _versionKey: 'm2', _ts: MARCH, publish: { from: '2026-04-01T00:00:00Z' } },
				versions: [],
				notPublic: [neverPublic],
			}),
			nodes: indexNodes([], 'no'),
		});
		await assert.rejects(listedAsNeverPublic('no', MARCH)(linkTo(FILE, 'Tall')), {
			message:
				'XP lists no version of the file that was published, also when it was asked again. It lists versions that never were: 1.',
		});
	});

	test('rejects for a URL that is not an attachment in XP, without asking XP', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([spreadsheet()]);

		await assert.rejects(fetchFileAsOf('no', MARCH)('https://www.nav.no/tall.xlsx'), {
			message: 'https://www.nav.no/tall.xlsx is not an attachment in XP',
		});
		assert.deepEqual(xp.requests, []);
	});

	test('asks XP for the versions of a file once, for any number of pages and times', async () => {
		const { fetchFileAsOf, xp } = fetcherFor([spreadsheet()]);

		await fetchFileAsOf('no', FEBRUARY)(linkTo(FILE, 'Tall fra januar'));
		await fetchFileAsOf('no', MARCH)(linkTo(FILE, 'Tall fra mars'));

		assert.equal(xp.requestsTo('content').length, 1);
	});

	test('reads the versions in the layer of the page when the file is localized there, and in the default layer when not', async () => {
		const notLocalized = fetcherFor([spreadsheet(['no'])]);
		await notLocalized.fetchFileAsOf('en', FEBRUARY)(linkTo(FILE, 'Tall fra januar'));
		assert.equal(notLocalized.xp.requestsTo('content')[0]?.params.locale, 'no');

		const localized = fetcherFor([spreadsheet(['no', 'en'])]);
		await localized.fetchFileAsOf('en', FEBRUARY)(linkTo(FILE, 'Tall fra januar'));
		assert.equal(localized.xp.requestsTo('content')[0]?.params.locale, 'en');
	});
});
