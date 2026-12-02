// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import {
	createMemorySink,
	type PageSnapshot,
	type Report,
	type Sink,
	type Source,
	type Target,
} from '../../src/ingest.ts';
import { CONTENT, page, site, SITE } from './fakes.ts';

const KEY = `${CONTENT}:no`;
const FILE = 'dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb5180c9ca9ecc0b5b2dbb5908b8ed115ae7d';
const OTHER_FILE = '78169e40-362d-4a99-a771-d0ae4831a5e0:5ecf0e0d3662046c7f4a02755a15b1037ff858cb';
const pdf = `${SITE}/_/attachment/download/${FILE}/tall.pdf`;
const xlsx = `${SITE}/_/attachment/download/${OTHER_FILE}/tall.xlsx`;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const withFiles = page(
	`<p><a href="/_/attachment/download/${FILE}/tall.pdf">Tall (pdf)</a> <a href="/_/attachment/download/${OTHER_FILE}/tall.xlsx">(xls)</a> ` +
		'<a href="https://www.ssb.no/tabell.csv">SSB</a></p>'
);
const files = {
	[pdf]: { body: 'PDF', headers: { 'content-type': 'application/pdf' } },
	[xlsx]: { body: 'XLSX', headers: { 'content-type': 'application/vnd.ms-excel; charset=binary' } },
};

// Resolves when the callbacks that are waiting have run. It doesn't move the fake clock of a test that has one.
const untilPendingCallbacksHaveRun = () =>
	new Promise((resolve) => {
		setImmediate(resolve);
	});

// The answer for a page that has no content id in its meta tags, such as a page of another app than the frontend
const pageWithoutContentId = (text: string) => ({ body: `<html><body><main><p>${text}</p></main></body></html>` });

describe('capturing a page', () => {
	test('stores a snapshot with the parsed page and the gzipped HTML on the first capture', async () => {
		const served = page('<h1>AAP</h1><p>Innhold</p>');
		const { ingester, sink } = site({ [`${SITE}/aap`]: served });

		assert.deepEqual(await ingester.capture({ path: '/aap' }), {
			result: 'stored',
			key: KEY,
			status: 'page',
			filesStored: 0,
			filesMissing: 0,
		});

		const [snapshot] = sink.snapshots as [PageSnapshot];
		assert.equal(sink.snapshots.length, 1);
		assert.equal(snapshot.key, KEY);
		assert.equal(snapshot.number, 1);
		assert.equal(snapshot.status, 'page');
		assert.equal(snapshot.url, 'https://www.nav.no/aap');
		assert.equal(snapshot.cause, 'manual');
		assert.equal(snapshot.capturedAt, '2026-11-27T10:00:01.000Z');
		assert.equal(snapshot.html, '<main><h1>AAP</h1><p>Innhold</p></main>');
		assert.equal(snapshot.text, 'AAP\nInnhold');
		assert.match(snapshot.hash, /^1:[0-9a-f]{64}$/);
		assert.equal(snapshot.meta.contentId, CONTENT);
		assert.equal(
			gunzipSync(sink.gzippedHtml.get(`${KEY} ${snapshot.capturedAt}`) ?? new Uint8Array()).toString(),
			served.body
		);
	});

	test('returns unchanged, stores nothing and calls confirmUnchanged when the content hash matches the latest snapshot', async () => {
		const { ingester, sink } = site({ [`${SITE}/aap`]: page('<p>Innhold</p>') });

		await ingester.capture({ path: '/aap' });
		assert.deepEqual(await ingester.capture({ path: '/aap' }), {
			result: 'unchanged',
			key: KEY,
			filesStored: 0,
			filesMissing: 0,
		});

		assert.equal(sink.snapshots.length, 1);
		assert.equal(sink.confirmedAt.get(KEY), '2026-11-27T10:00:02.000Z');
	});

	test('returns unchanged and stores nothing when only class names and wrapper elements have changed', async () => {
		const { ingester, sink, serve } = site({ [`${SITE}/aap`]: page('<p class="A_a__11111">Innhold</p>') });

		await ingester.capture({ path: '/aap' });
		serve('/aap', page('<div class="B_b__22222"><div><p>Innhold</p></div></div>'));

		assert.equal((await ingester.capture({ path: '/aap' })).result, 'unchanged');
		assert.equal(sink.snapshots.length, 1);
	});

	test('stores a new snapshot, with the cause of the capture, when the text of the page has changed', async () => {
		const { ingester, sink, serve } = site({ [`${SITE}/aap`]: page('<p>Du kan få 66 prosent.</p>') });

		await ingester.capture({ path: '/aap' });
		serve('/aap', page('<p>Du kan få 70 prosent.</p>'));

		assert.equal((await ingester.capture({ path: '/aap' }, 'sweep')).result, 'stored');
		assert.deepEqual(
			sink.snapshots.map((snapshot) => [snapshot.cause, snapshot.status === 'page' && snapshot.text]),
			[
				['manual', 'Du kan få 66 prosent.'],
				['sweep', 'Du kan få 70 prosent.'],
			]
		);
	});

	test('returns unchanged with the same page key when a page with the same content id is captured at another URL', async () => {
		const { ingester, sink } = site({
			[`${SITE}/aap`]: page('<p>Innhold</p>'),
			[`${SITE}/ny-adresse`]: page('<p>Innhold</p>'),
		});

		await ingester.capture({ path: '/aap' });

		assert.deepEqual(await ingester.capture({ path: '/ny-adresse' }), {
			result: 'unchanged',
			key: KEY,
			filesStored: 0,
			filesMissing: 0,
		});
		assert.equal(sink.snapshots.length, 1);
	});

	test('uses path:<path> as the page key when the page has no content id', async () => {
		const { ingester } = site({
			[`${SITE}/uten-id`]: { body: '<html><body><main><p>Innhold</p></main></body></html>' },
		});

		assert.deepEqual(await ingester.capture({ path: '/uten-id' }), {
			result: 'stored',
			key: 'path:/uten-id',
			status: 'page',
			filesStored: 0,
			filesMissing: 0,
		});
	});

	test('includes the query string in the page key of a page that has no content id', async () => {
		const { ingester, sink } = site({
			[`${SITE}/sok?ord=aap`]: pageWithoutContentId('Treff for aap'),
			[`${SITE}/sok?ord=dagpenger`]: pageWithoutContentId('Treff for dagpenger'),
		});

		assert.equal((await ingester.capture({ path: '/sok?ord=aap' })).result, 'stored');
		assert.equal((await ingester.capture({ path: '/sok?ord=dagpenger' })).result, 'stored');
		assert.deepEqual(await ingester.capture({ path: '/sok?ord=aap' }), {
			result: 'unchanged',
			key: 'path:/sok?ord=aap',
			filesStored: 0,
			filesMissing: 0,
		});
		assert.deepEqual(
			sink.snapshots.map((snapshot) => snapshot.key),
			['path:/sok?ord=aap', 'path:/sok?ord=dagpenger']
		);
	});

	test('logs each warning from the parser, with the page URL, when it stores a snapshot', async () => {
		const { ingester, lines } = site({ [`${SITE}/aap`]: page('<p>Innhold</p>') });

		await ingester.capture({ path: '/aap' });

		assert.deepEqual(lines, [
			{
				level: 'warn',
				message: 'The page has no readable page data (__NEXT_DATA__), so its type and dates are unknown',
				details: [{ page: 'https://www.nav.no/aap' }],
			},
		]);
	});
});

const leadsTo = (location: string) => ({ status: 307, headers: { location } });

describe('gone and redirected pages', () => {
	test('stores a gone snapshot only on the first 404, and a page snapshot when the page is served again', async () => {
		const { ingester, sink, serve } = site({ [`${SITE}/aap`]: page('<p>Innhold</p>') });

		await ingester.capture({ path: '/aap' });
		serve('/aap', undefined);

		assert.deepEqual(await ingester.capture({ path: '/aap' }, 'invalidation'), {
			result: 'stored',
			key: KEY,
			status: 'gone',
			filesStored: 0,
			filesMissing: 0,
		});
		assert.deepEqual(await ingester.capture({ path: '/aap' }), {
			result: 'unchanged',
			key: KEY,
			filesStored: 0,
			filesMissing: 0,
		});

		serve('/aap', page('<p>Innhold</p>'));
		assert.deepEqual(await ingester.capture({ path: '/aap' }), {
			result: 'stored',
			key: KEY,
			status: 'page',
			filesStored: 0,
			filesMissing: 0,
		});

		assert.deepEqual(
			sink.snapshots.map((snapshot) => snapshot.status),
			['page', 'gone', 'page']
		);
		assert.deepEqual(sink.snapshots[1], {
			key: KEY,
			number: 2,
			status: 'gone',
			capturedAt: '2026-11-27T10:00:02.000Z',
			cause: 'invalidation',
			url: 'https://www.nav.no/aap',
		});
	});

	test('skips a 404 as never-seen and stores nothing when no page has been captured at the URL', async () => {
		const { ingester, sink } = site({});

		assert.deepEqual(await ingester.capture({ path: '/finnes-ikke' }), { result: 'skipped', reason: 'never-seen' });
		assert.equal(sink.snapshots.length, 0);
	});

	test('stores a redirect snapshot when the URL of a page answers 307, and another only when the location changes', async () => {
		const { ingester, sink, serve } = site({ [`${SITE}/gammel`]: page('<p>Innhold</p>') });

		await ingester.capture({ path: '/gammel' });
		serve('/gammel', leadsTo('/ny'));

		assert.deepEqual(await ingester.capture({ path: '/gammel' }), {
			result: 'stored',
			key: KEY,
			status: 'redirect',
			filesStored: 0,
			filesMissing: 0,
		});
		assert.equal((await ingester.capture({ path: '/gammel' })).result, 'unchanged');

		serve('/gammel', leadsTo('https://www.nav.no/nyere'));
		assert.equal((await ingester.capture({ path: '/gammel' })).result, 'stored');

		assert.deepEqual(
			sink.snapshots.map((snapshot) => snapshot.status === 'redirect' && snapshot.location),
			[false, 'https://www.nav.no/ny', 'https://www.nav.no/nyere']
		);
	});

	test('skips a path as not-a-page when it answers with a PDF instead of HTML', async () => {
		const { ingester } = site({
			[`${SITE}/tall.pdf`]: { body: 'PDF', headers: { 'content-type': 'application/pdf' } },
		});

		assert.deepEqual(await ingester.capture({ path: '/tall.pdf' }), { result: 'skipped', reason: 'not-a-page' });
	});
});

describe('linked files', () => {
	test('stores the two linked XP files but not the file on another host, and lists all three in the snapshot', async () => {
		const { ingester, sink } = site({ [`${SITE}/statistikk`]: withFiles, ...files });

		assert.deepEqual(await ingester.capture({ path: '/statistikk' }), {
			result: 'stored',
			key: KEY,
			status: 'page',
			filesStored: 2,
			filesMissing: 0,
		});

		assert.deepEqual(sink.files.get(FILE)?.file, {
			id: FILE,
			sha256: sha256('PDF'),
			name: 'tall.pdf',
			size: 3,
			url: pdf,
			storedAt: '2026-11-27T10:00:01.000Z',
			mediaType: 'application/pdf',
		});
		assert.equal(Buffer.from(sink.files.get(OTHER_FILE)?.bytes ?? []).toString(), 'XLSX');
		assert.equal(sink.files.get(OTHER_FILE)?.file.mediaType, 'application/vnd.ms-excel');

		// The snapshot lists every file the page links to, including the one on another host that is not stored
		const [snapshot] = sink.snapshots as [PageSnapshot];
		assert.deepEqual(
			snapshot.files.map((file) => [file.name, file.id]),
			[
				['tall.pdf', FILE],
				['tall.xlsx', OTHER_FILE],
				['tabell.csv', undefined],
			]
		);
		assert.deepEqual([...sink.files.keys()], [FILE, OTHER_FILE]);
		assert.equal(sink.files.get(OTHER_FILE)?.file.sha256, sha256('XLSX'));
	});

	test('fetches a linked file only once, across repeated captures and across pages that link to the same file', async () => {
		const { ingester, requestsTo } = site({
			[`${SITE}/statistikk`]: withFiles,
			[`${SITE}/arkiv`]: page(`<p>Arkiv: <a href="/_/attachment/inline/${FILE}/tall.pdf">Tall</a></p>`, {
				id: 'bbbbbbbb-1111-2222-3333-444444444444',
			}),
			...files,
		});

		await ingester.capture({ path: '/statistikk' });
		assert.deepEqual(await ingester.capture({ path: '/statistikk' }), {
			result: 'unchanged',
			key: KEY,
			filesStored: 0,
			filesMissing: 0,
		});
		assert.equal((await ingester.capture({ path: '/arkiv' })).result, 'stored');

		assert.equal(requestsTo(pdf), 1);
		assert.equal(requestsTo(xlsx), 1);
	});

	test('stores the snapshot when a file answers 500, logs and counts it as missing, and fetches it on the next capture', async () => {
		const { ingester, sink, serve, lines } = site({
			[`${SITE}/statistikk`]: withFiles,
			[pdf]: { status: 500 },
			[xlsx]: files[xlsx] ?? {},
		});

		assert.deepEqual(await ingester.capture({ path: '/statistikk' }), {
			result: 'stored',
			key: KEY,
			status: 'page',
			filesStored: 1,
			filesMissing: 1,
		});
		assert.deepEqual(
			lines.find((line) => line.message === 'Could not store a file'),
			{
				level: 'warn',
				message: 'Could not store a file',
				details: [{ file: pdf, page: 'https://www.nav.no/statistikk', reason: `${pdf} answered 500` }],
			}
		);

		serve(`/_/attachment/download/${FILE}/tall.pdf`, files[pdf]);
		assert.deepEqual(await ingester.capture({ path: '/statistikk' }), {
			result: 'unchanged',
			key: KEY,
			filesStored: 1,
			filesMissing: 0,
		});
		assert.ok(sink.files.has(FILE));
	});

	test('fetches and stores only the files that shouldStoreFile returns true for', async () => {
		const none = site({ [`${SITE}/statistikk`]: withFiles, ...files }, { shouldStoreFile: () => false });
		const spreadsheets = site(
			{ [`${SITE}/statistikk`]: withFiles, ...files },
			{ shouldStoreFile: (file) => file.name.endsWith('.xlsx') }
		);

		assert.equal((await none.ingester.capture({ path: '/statistikk' })).result, 'stored');
		assert.equal(none.sink.files.size, 0);
		assert.equal(none.requestsTo(pdf), 0);

		await spreadsheets.ingester.capture({ path: '/statistikk' });
		assert.deepEqual([...spreadsheets.sink.files.keys()], [OTHER_FILE]);
	});
});

describe('retries and failures', () => {
	test('retries a failed capture after 1 s and then 4 s, and stores the page on the third attempt', async (t) => {
		// p-retry waits with setTimeout. The test moves a fake clock, so that it doesn't have to wait.
		t.mock.timers.enable({ apis: ['setTimeout'] });
		let asked = 0;
		const { ingester } = site({
			[`${SITE}/aap`]: () => ((asked += 1) < 3 ? { status: 503 } : page('<p>Innhold</p>')),
		});

		const capture = ingester.capture({ path: '/aap' });
		await untilPendingCallbacksHaveRun();
		assert.equal(asked, 1);

		t.mock.timers.tick(999);
		await untilPendingCallbacksHaveRun();
		assert.equal(asked, 1);
		t.mock.timers.tick(1);
		await untilPendingCallbacksHaveRun();
		assert.equal(asked, 2);

		t.mock.timers.tick(3999);
		await untilPendingCallbacksHaveRun();
		assert.equal(asked, 2);
		t.mock.timers.tick(1);

		assert.equal((await capture).result, 'stored');
		assert.equal(asked, 3);
	});

	test('retries after a network error, which fetch reports as a TypeError', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		let asked = 0;
		const { ingester } = site({
			[`${SITE}/aap`]: () => {
				if ((asked += 1) < 2) throw new TypeError('fetch failed');
				return page('<p>Innhold</p>');
			},
		});

		const capture = ingester.capture({ path: '/aap' });
		await untilPendingCallbacksHaveRun();
		t.mock.timers.tick(1000);

		assert.equal((await capture).result, 'stored');
		assert.equal(asked, 2);
	});

	test('does not retry after a TypeError that is not a network error, because it is a mistake in the code', async () => {
		let asked = 0;
		const source: Source = {
			fetch: async () => {
				asked += 1;
				throw new TypeError("Cannot read properties of undefined (reading 'html')");
			},
		};
		const { ingester, lines } = site({}, { source });

		assert.equal((await ingester.capture({ path: '/aap' })).result, 'failed');
		assert.equal(asked, 1);
		assert.deepEqual(lines.at(-1)?.details, [
			{ target: '/aap', tries: 1, reason: "Cannot read properties of undefined (reading 'html')" },
		]);
	});

	test('returns failed with the last error after 3 failed attempts, logs an error and stores nothing', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const { ingester, sink, lines } = site({ [`${SITE}/aap`]: { status: 503 } });

		const capture = ingester.capture({ path: '/aap' });
		await untilPendingCallbacksHaveRun();
		t.mock.timers.tick(1000);
		await untilPendingCallbacksHaveRun();
		t.mock.timers.tick(4000);

		assert.deepEqual(await capture, {
			result: 'failed',
			error: 'https://www.nav.no/aap answered 503',
		});
		assert.equal(sink.snapshots.length, 0);
		assert.deepEqual(lines.at(-1), {
			level: 'error',
			message: 'Could not capture',
			details: [{ target: '/aap', tries: 3, reason: 'https://www.nav.no/aap answered 503' }],
		});
	});

	test('returns failed with the error message when putSnapshot throws', async () => {
		const { ingester, sink } = site({ [`${SITE}/aap`]: page('<p>Innhold</p>') }, { retries: 0 });
		sink.putSnapshot = async () => {
			throw new Error('The index is read-only');
		};

		assert.deepEqual(await ingester.capture({ path: '/aap' }), { result: 'failed', error: 'The index is read-only' });
	});
});

describe('scope', () => {
	test('skips a target as out-of-scope without fetching it when includeTarget returns false', async () => {
		const { ingester, calls } = site(
			{ [`${SITE}/aap`]: page('<p>Innhold</p>') },
			{ scope: { includeTarget: (target) => !('path' in target) } }
		);

		assert.deepEqual(await ingester.capture({ path: '/aap' }), { result: 'skipped', reason: 'out-of-scope' });
		assert.deepEqual(calls, []);
	});

	test('stores only the pages that includePage returns true for, and skips the others as out-of-scope', async () => {
		const { ingester, sink } = site(
			{ [`${SITE}/aap`]: page('<p>Innhold</p>'), [`${SITE}/nn/aap`]: page('<p>Innhald</p>', { layer: 'nn' }) },
			{ scope: { includePage: (parsed) => parsed.meta.layer === 'nn' } }
		);

		assert.deepEqual(await ingester.capture({ path: '/aap' }), { result: 'skipped', reason: 'out-of-scope' });
		assert.equal((await ingester.capture({ path: '/nn/aap' })).result, 'stored');
		assert.deepEqual(
			sink.snapshots.map((snapshot) => snapshot.key),
			[`${CONTENT}:nn`]
		);
	});
});

describe('events and sweeps', () => {
	const pages = {
		[`${SITE}/aap`]: page('<p>AAP</p>'),
		[`${SITE}/dagpenger`]: page('<p>Dagpenger</p>', { id: 'bbbbbbbb-1111-2222-3333-444444444444' }),
	};

	test('waits the default invalidationDelay of 5 s, then captures every path with cause invalidation and returns the totals', async () => {
		const { ingester, sink, waits } = site({ ...pages });

		assert.deepEqual(
			await ingester.captureInvalidated({ paths: ['/aap', '/dagpenger', '/slettet'], eventId: 'abc-no-1' }),
			{
				stored: 2,
				unchanged: 0,
				skipped: 1,
				failed: 0,
				filesStored: 0,
				filesMissing: 0,
			}
		);
		assert.deepEqual(waits, [5000]);
		assert.deepEqual(
			sink.snapshots.map((snapshot) => [snapshot.url, snapshot.cause]),
			[
				['https://www.nav.no/aap', 'invalidation'],
				['https://www.nav.no/dagpenger', 'invalidation'],
			]
		);
	});

	test('logs a warning for invalidation paths that do not start with a single slash, and captures only the rest', async () => {
		const { ingester, calls, lines, waits } = site({ ...pages }, { invalidationDelay: 0 });

		const report = await ingester.captureInvalidated({
			paths: ['/aap', 'https://example.com/aap', '//example.com', ''],
			eventId: 'e-2',
		});

		assert.deepEqual(report, { stored: 1, unchanged: 0, skipped: 0, failed: 0, filesStored: 0, filesMissing: 0 });
		assert.ok(
			calls.every((call) => call.url.startsWith('https://www.nav.no/') || call.url.startsWith('https://cdn.nav.no/'))
		);
		assert.deepEqual(waits, []);
		assert.deepEqual(lines[0], {
			level: 'warn',
			message: 'An invalidation event had values that are not paths. They were left out.',
			details: [{ eventId: 'e-2', notPaths: ['https://example.com/aap', '//example.com', ''] }],
		});
	});

	test('handles an invalidation event again when it arrives twice, and stores nothing the second time', async () => {
		const { ingester, sink, requestsTo } = site({ ...pages }, { invalidationDelay: 0 });

		await ingester.captureInvalidated({ paths: ['/aap'], eventId: 'abc-no-1' });
		assert.deepEqual(await ingester.captureInvalidated({ paths: ['/aap'], eventId: 'abc-no-1' }), {
			stored: 0,
			unchanged: 1,
			skipped: 0,
			failed: 0,
			filesStored: 0,
			filesMissing: 0,
		});

		assert.equal(requestsTo(`${SITE}/aap`), 2);
		assert.equal(sink.snapshots.length, 1);
	});

	test('waits invalidationDelay and then starts a full sweep on captureAllTargets(), and only warns without listAllTargets', async () => {
		const withListAllTargets = site(
			{ ...pages },
			{ listAllTargets: async () => [{ path: '/aap' }, { path: '/dagpenger' }] }
		);
		const withoutListAllTargets = site({ ...pages }, { invalidationDelay: 0 });

		assert.equal((await withListAllTargets.ingester.captureAllTargets({ eventId: 'wipe-1' })).stored, 2);
		assert.deepEqual(withListAllTargets.waits, [5000]);
		assert.deepEqual(
			withListAllTargets.sink.snapshots.map((snapshot) => snapshot.cause),
			['sweep', 'sweep']
		);
		// The same event again: every page is checked again, and none has changed
		assert.deepEqual(await withListAllTargets.ingester.captureAllTargets({ eventId: 'wipe-1' }), {
			stored: 0,
			unchanged: 2,
			skipped: 0,
			failed: 0,
			filesStored: 0,
			filesMissing: 0,
		});

		assert.equal((await withoutListAllTargets.ingester.captureAllTargets()).stored, 0);
		assert.deepEqual(withoutListAllTargets.calls, []);
		assert.equal(withoutListAllTargets.lines[0]?.level, 'warn');
	});

	test('does not resolve idle() while an invalidation event is still waiting for invalidationDelay', async () => {
		const delay = Promise.withResolvers<void>();
		const { ingester, sink } = site({ ...pages }, { sleep: () => delay.promise });

		const handled = ingester.captureInvalidated({ paths: ['/aap'] });
		let isIdle = false;
		const idle = (async () => {
			await ingester.idle();
			isIdle = true;
		})();
		// Every promise that can resolve now has resolved after this
		await untilPendingCallbacksHaveRun();
		assert.equal(isIdle, false);

		delay.resolve();
		await idle;
		assert.equal(sink.snapshots.length, 1);
		assert.equal((await handled).stored, 1);
	});

	test('captures the targets of an async iterable in a sweep, and returns the same totals as report()', async () => {
		const { ingester } = site({ ...pages });
		const targets = (async function* () {
			yield { path: '/aap' };
			yield { path: '/dagpenger' };
			yield { path: '/aap' };
		})();

		assert.deepEqual(await ingester.sweep(targets), {
			stored: 2,
			unchanged: 1,
			skipped: 0,
			failed: 0,
			filesStored: 0,
			filesMissing: 0,
		});
		assert.deepEqual(ingester.report(), {
			stored: 2,
			unchanged: 1,
			skipped: 0,
			failed: 0,
			filesStored: 0,
			filesMissing: 0,
		});
	});

	test('captures a target again when it is requested while it is being captured, and never runs both captures at once', async () => {
		let inFlight = 0;
		let mostAtOnce = 0;
		const slow = async () => {
			inFlight += 1;
			mostAtOnce = Math.max(mostAtOnce, inFlight);
			await untilPendingCallbacksHaveRun();
			inFlight -= 1;
			return page('<p>AAP</p>');
		};
		const { ingester, requestsTo } = site({ [`${SITE}/aap`]: slow });

		const first = ingester.capture({ path: '/aap' });
		// The first capture has sent its request when the second capture is requested
		await untilPendingCallbacksHaveRun();
		assert.equal(requestsTo(`${SITE}/aap`), 1);
		const second = ingester.capture({ path: '/aap' });

		// The second request may be for a change made after the first fetch, so it gets a capture of its own
		assert.equal((await first).result, 'stored');
		assert.equal((await second).result, 'unchanged');
		assert.equal(requestsTo(`${SITE}/aap`), 2);
		assert.equal(mostAtOnce, 1);
	});

	test('does not resolve idle() before a capture that was requested with capture() has finished', async () => {
		const { ingester, sink } = site({ [`${SITE}/aap`]: page('<p>AAP</p>') });

		void ingester.capture({ path: '/aap' });
		await ingester.idle();

		assert.equal(sink.snapshots.length, 1);
	});

	test('captures one page at a time when five captures are requested at once', async () => {
		let inFlight = 0;
		let mostAtOnce = 0;
		const slow = async () => {
			inFlight += 1;
			mostAtOnce = Math.max(mostAtOnce, inFlight);
			await untilPendingCallbacksHaveRun();
			inFlight -= 1;
			return page('<p>Side</p>');
		};
		const paths = ['/a', '/b', '/c', '/d', '/e'];
		const { ingester } = site(Object.fromEntries(paths.map((path) => [SITE + path, slow])));

		const outcomes = await Promise.all(paths.map((path) => ingester.capture({ path })));

		// The five paths serve the same page, so only the first capture stores a snapshot
		assert.deepEqual(
			outcomes.map((outcome) => outcome.result),
			['stored', 'unchanged', 'unchanged', 'unchanged', 'unchanged']
		);
		assert.equal(mostAtOnce, 1);
	});

	test('captures the page of an event after the capture that is running, and before the rest of a sweep', async () => {
		const fetched: string[] = [];
		const firstPageOfSweep = Promise.withResolvers<void>();
		const served = (path: string, id: string) => async () => {
			fetched.push(path);
			if (path === '/a') await firstPageOfSweep.promise;
			return page(`<p>${path}</p>`, { id });
		};
		const { ingester } = site(
			{
				[`${SITE}/a`]: served('/a', 'a'),
				[`${SITE}/b`]: served('/b', 'b'),
				[`${SITE}/c`]: served('/c', 'c'),
				[`${SITE}/hendelse`]: served('/hendelse', 'hendelse'),
			},
			{ invalidationDelay: 0 }
		);

		const sweep = ingester.sweep([{ path: '/a' }, { path: '/b' }, { path: '/c' }]);
		await untilPendingCallbacksHaveRun();
		assert.deepEqual(fetched, ['/a']);

		const event = ingester.captureInvalidated({ paths: ['/hendelse'] });
		await untilPendingCallbacksHaveRun();
		firstPageOfSweep.resolve();
		await Promise.all([sweep, event]);

		assert.deepEqual(fetched, ['/a', '/hendelse', '/b', '/c']);
	});

	test('waits sweepDelay before each capture of a sweep, and calls onOutcome with the outcome, the target and the cause', async () => {
		const outcomes: string[] = [];
		const { ingester, waits } = site(
			{ ...pages },
			{
				sweepDelay: 250,
				onOutcome: (outcome, target, cause) =>
					outcomes.push(`${'path' in target ? target.path : target.id} ${outcome.result} ${cause}`),
			}
		);

		await ingester.sweep([{ path: '/aap' }, { path: '/slettet' }]);

		assert.deepEqual(waits, [250, 250]);
		assert.deepEqual(outcomes, ['/aap stored sweep', '/slettet skipped sweep']);
	});

	test('does not wait sweepDelay before the captures of an event', async () => {
		const { ingester, waits } = site({ ...pages }, { sweepDelay: 250, invalidationDelay: 0 });

		await ingester.captureInvalidated({ paths: ['/aap', '/dagpenger'] });

		assert.deepEqual(waits, []);
	});

	test('starts no new capture in a sweep after stopSweeps(), and still captures the pages of an event', async () => {
		const stopped = site(
			{ ...pages },
			// Stops the sweeps when the first capture is done
			{ invalidationDelay: 0, onOutcome: () => stopped.ingester.stopSweeps() }
		);

		const report = await stopped.ingester.sweep([{ path: '/aap' }, { path: '/dagpenger' }]);

		assert.equal(report.stored, 1);
		assert.equal(stopped.requestsTo(`${SITE}/dagpenger`), 0);
		assert.equal((await stopped.ingester.captureInvalidated({ paths: ['/dagpenger'] })).stored, 1);
	});
});

// The messages that were logged at the level info, in order. The parser's warnings about a page are left out.
const infoMessages = (lines: { level: string; message: string }[]) =>
	lines.filter((line) => line.level === 'info').map((line) => line.message);

// What `listAllTargets` returns in the tests of full sweeps
const bothPages = async (): Promise<Target[]> => [{ path: '/aap' }, { path: '/dagpenger' }];

describe('full sweeps', () => {
	const OTHER_CONTENT = 'bbbbbbbb-1111-2222-3333-444444444444';
	const pages = {
		[`${SITE}/aap`]: page('<p>AAP</p>'),
		[`${SITE}/dagpenger`]: page('<p>Dagpenger</p>', { id: OTHER_CONTENT }),
	};
	const noCaptures = { stored: 0, unchanged: 0, skipped: 0, failed: 0, filesStored: 0, filesMissing: 0 };

	test('records the request in the sink, and captures every target from listAllTargets with the cause sweep', async () => {
		const { ingester, sink } = site({ ...pages }, { listAllTargets: bothPages });

		assert.deepEqual(await ingester.requestFullSweep(), { ...noCaptures, stored: 2 });

		assert.equal(await sink.getSweepRequestedAt(), '2026-11-27T10:00:01.000Z');
		assert.deepEqual(
			sink.snapshots.map((snapshot) => [snapshot.url, snapshot.cause]),
			[
				['https://www.nav.no/aap', 'sweep'],
				['https://www.nav.no/dagpenger', 'sweep'],
			]
		);
	});

	test('captures only the pages that were not checked after the request when another process resumes the full sweep', async () => {
		const sink = createMemorySink();
		// The first process stops its sweeps when it has captured one page
		const first = site({ ...pages }, { sink, listAllTargets: bothPages, onOutcome: () => first.ingester.stopSweeps() });
		assert.deepEqual(await first.ingester.requestFullSweep(), { ...noCaptures, stored: 1 });

		const second = site(
			{ ...pages },
			{ sink, listAllTargets: bothPages, now: () => new Date('2026-11-27T10:05:00.000Z') }
		);
		assert.deepEqual(await second.ingester.resumeFullSweep(), { ...noCaptures, stored: 1 });

		assert.equal(second.requestsTo(`${SITE}/aap`), 0);
		assert.equal(second.requestsTo(`${SITE}/dagpenger`), 1);
		// Every page has now been checked after the request, so there is nothing left to capture
		assert.deepEqual(await second.ingester.resumeFullSweep(), noCaptures);
		assert.equal(second.requestsTo(`${SITE}/dagpenger`), 1);
	});

	test('captures nothing on resumeFullSweep() when no full sweep was ever requested', async () => {
		const { ingester, calls } = site({ ...pages }, { listAllTargets: bothPages });

		assert.deepEqual(await ingester.resumeFullSweep(), noCaptures);
		assert.deepEqual(calls, []);
	});

	test('stores a gone snapshot for a page that is no longer listed and answers 404, and leaves it out of the next full sweep', async () => {
		let listed: Target[] = [{ path: '/aap' }, { path: '/dagpenger' }];
		const { ingester, sink, serve, requestsTo } = site({ ...pages }, { listAllTargets: async () => listed });
		await ingester.requestFullSweep();

		// /dagpenger is unpublished, and no event reported it
		listed = [{ path: '/aap' }];
		serve('/dagpenger', undefined);
		assert.deepEqual(await ingester.requestFullSweep(), { ...noCaptures, stored: 1, unchanged: 1 });

		const latest = sink.snapshots.at(-1);
		assert.deepEqual(
			[latest?.key, latest?.number, latest?.status, latest?.url],
			[`${OTHER_CONTENT}:no`, 2, 'gone', 'https://www.nav.no/dagpenger']
		);

		// The latest snapshot of the page is now `gone`, so a full sweep doesn't fetch it again
		assert.deepEqual(await ingester.requestFullSweep(), { ...noCaptures, unchanged: 1 });
		assert.equal(requestsTo(`${SITE}/dagpenger`), 2);
	});

	test('captures a page that is still published but no longer listed, and stores nothing when it has not changed', async () => {
		let listed: Target[] = [{ path: '/aap' }, { path: '/dagpenger' }];
		const { ingester, sink } = site({ ...pages }, { listAllTargets: async () => listed });
		await ingester.requestFullSweep();

		listed = [{ path: '/aap' }];
		assert.deepEqual(await ingester.requestFullSweep(), { ...noCaptures, unchanged: 2 });
		assert.equal(sink.snapshots.length, 2);
	});

	test('ignores a full sweep that is requested while one runs: it fetches no page again, and keeps the time of the first request', async () => {
		const firstPage = Promise.withResolvers<void>();
		const completed: Report[] = [];
		const { ingester, sink, requestsTo, lines } = site(
			{
				...pages,
				[`${SITE}/aap`]: async () => {
					await firstPage.promise;
					return page('<p>AAP</p>');
				},
			},
			{ listAllTargets: bothPages, onFullSweepCompleted: (report) => completed.push(report) }
		);

		const first = ingester.requestFullSweep();
		// The full sweep has sent its request for /aap to the site when the second full sweep is requested
		await untilPendingCallbacksHaveRun();
		assert.equal(requestsTo(`${SITE}/aap`), 1);
		const second = ingester.requestFullSweep();
		await untilPendingCallbacksHaveRun();
		firstPage.resolve();

		// Both calls resolve with the totals of the one full sweep that ran
		assert.deepEqual(await first, { ...noCaptures, stored: 2 });
		assert.deepEqual(await second, { ...noCaptures, stored: 2 });
		assert.equal(requestsTo(`${SITE}/aap`), 1);
		assert.equal(requestsTo(`${SITE}/dagpenger`), 1);
		assert.equal(await sink.getSweepRequestedAt(), '2026-11-27T10:00:01.000Z');
		assert.deepEqual(completed, [{ ...noCaptures, stored: 2 }]);
		assert.deepEqual(infoMessages(lines), [
			'Full sweep started',
			'A full sweep was requested while one is running. The request is ignored.',
			'Full sweep completed',
		]);
	});

	test('logs when a full sweep starts and when it is completed, and calls onFullSweepCompleted once with the totals', async () => {
		const completed: Report[] = [];
		const { ingester, lines } = site(
			{ ...pages },
			{ listAllTargets: bothPages, onFullSweepCompleted: (report) => completed.push(report) }
		);

		await ingester.requestFullSweep();

		assert.deepEqual(completed, [{ ...noCaptures, stored: 2 }]);
		assert.deepEqual(
			lines.filter((line) => line.level === 'info'),
			[
				{
					level: 'info',
					message: 'Full sweep started',
					details: [{ requestedAt: '2026-11-27T10:00:01.000Z', pages: 2 }],
				},
				{ level: 'info', message: 'Full sweep completed', details: [{ ...noCaptures, stored: 2 }] },
			]
		);
	});

	test('logs nothing and does not call onFullSweepCompleted when resumeFullSweep() has no page to capture', async () => {
		const completed: Report[] = [];
		const { ingester, lines } = site(
			{ ...pages },
			{ listAllTargets: bothPages, onFullSweepCompleted: (report) => completed.push(report) }
		);

		// No full sweep was ever requested, as in a pod that starts with an empty archive
		await ingester.resumeFullSweep();
		assert.deepEqual([completed.length, infoMessages(lines).length], [0, 0]);

		// A full sweep is requested and completed. After that every page is checked, as in a pod that starts later.
		await ingester.requestFullSweep();
		await ingester.resumeFullSweep();
		assert.equal(completed.length, 1);
		assert.deepEqual(infoMessages(lines), ['Full sweep started', 'Full sweep completed']);
	});

	test('does not log a completed full sweep or call onFullSweepCompleted when the full sweep was stopped', async () => {
		const completed: Report[] = [];
		const stopped = site(
			{ ...pages },
			{
				listAllTargets: bothPages,
				// Stops the sweeps when the first capture is done
				onOutcome: () => stopped.ingester.stopSweeps(),
				onFullSweepCompleted: (report) => completed.push(report),
			}
		);

		await stopped.ingester.requestFullSweep();

		assert.deepEqual(completed, []);
		assert.deepEqual(infoMessages(stopped.lines), ['Full sweep started']);
	});

	test('rejects when listAllTargets fails, and captures the pages when the full sweep is resumed', async () => {
		let fails = true;
		const { ingester } = site(
			{ ...pages },
			{
				retries: 0,
				listAllTargets: async () => {
					if (fails) throw new Error('The sitemap answered 503');
					return bothPages();
				},
			}
		);

		await assert.rejects(ingester.requestFullSweep(), { message: 'The sitemap answered 503' });
		fails = false;
		assert.deepEqual(await ingester.resumeFullSweep(), { ...noCaptures, stored: 2 });
	});

	test('rejects requestFullSweep() without listAllTargets', async () => {
		const { ingester } = site({ ...pages });

		await assert.rejects(ingester.requestFullSweep(), { message: 'A full sweep needs `listAllTargets`' });
	});

	test('stores the time of the request again when the sink fails the first time', async (t) => {
		// p-retry waits 1 second before the second attempt. The test moves a fake clock, so that it doesn't have to wait.
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const { ingester, sink } = site({ ...pages }, { listAllTargets: bothPages });
		const { setSweepRequestedAt } = sink;
		let attempts = 0;
		sink.setSweepRequestedAt = async (requestedAt) => {
			attempts += 1;
			if (attempts === 1) throw new Error('OpenSearch answered 503 for PUT /ingestion-state-v1/_doc/sweep');
			return setSweepRequestedAt(requestedAt);
		};

		const fullSweep = ingester.requestFullSweep();
		await untilPendingCallbacksHaveRun();
		t.mock.timers.tick(1000);

		assert.deepEqual(await fullSweep, { ...noCaptures, stored: 2 });
		assert.equal(attempts, 2);
	});

	test('does not wait in idle() for a stopped full sweep that is listing its targets, and does wait for the page of an event', async () => {
		const listing = Promise.withResolvers<Target[]>();
		const { ingester, sink } = site({ ...pages }, { invalidationDelay: 0, listAllTargets: () => listing.promise });
		await sink.setSweepRequestedAt('2026-11-27T02:00:00.000Z');

		const fullSweep = ingester.resumeFullSweep();
		// The full sweep is now waiting for the list of its targets
		await untilPendingCallbacksHaveRun();
		void ingester.captureInvalidated({ paths: ['/aap'] });
		ingester.stopSweeps();
		await ingester.idle();

		assert.equal(sink.snapshots.length, 1);
		// The stopped full sweep gets its list, and captures nothing
		listing.resolve(await bothPages());
		assert.deepEqual(await fullSweep, noCaptures);
		assert.equal(sink.snapshots.length, 1);
	});

	test('ignores a wipe-all event and a requested full sweep after stopSweeps(): nothing is stored and nothing is fetched', async () => {
		const { ingester, sink, calls, lines } = site({ ...pages }, { invalidationDelay: 0, listAllTargets: bothPages });
		ingester.stopSweeps();

		assert.deepEqual(await ingester.captureAllTargets({ eventId: 'wipe-1' }), noCaptures);
		assert.deepEqual(await ingester.requestFullSweep(), noCaptures);
		await ingester.idle();

		assert.equal(await sink.getSweepRequestedAt(), undefined);
		assert.deepEqual(calls, []);
		assert.deepEqual(infoMessages(lines), [
			'A full sweep was requested after the sweeps were stopped. The request is ignored.',
			'A full sweep was requested after the sweeps were stopped. The request is ignored.',
		]);
	});
});

describe('XP targets', () => {
	// A source that fetches by content id and returns contentInfo with the page, as createXpSource() does
	const source: Source = {
		fetch: async (target) => {
			if (!('id' in target)) throw new Error('by id only');
			if (target.id === 'slettet') return { status: 'gone' };
			return {
				status: 'page',
				url: 'https://www.nav.no/aap',
				html: page('<p>Innhold</p>', { id: 'what-the-page-says' }).body as string,
				contentInfo: {
					contentId: target.id,
					layer: target.locale,
					...(target.versionId ? { versionId: target.versionId, versionTime: '2024-03-01T12:00:00Z' } : {}),
				},
			};
		},
	};

	test('stores a snapshot with cause publish, and takes its page key and version from contentInfo, not the meta tags', async () => {
		const { ingester, sink } = site({}, { source });

		assert.deepEqual(await ingester.capturePublished({ id: CONTENT, locale: 'en', versionId: 'v-7' }), {
			result: 'stored',
			key: `${CONTENT}:en`,
			status: 'page',
			filesStored: 0,
			filesMissing: 0,
		});

		const [snapshot] = sink.snapshots as [PageSnapshot];
		assert.equal(snapshot.cause, 'publish');
		assert.deepEqual(snapshot.version, { id: 'v-7', time: '2024-03-01T12:00:00Z' });
	});

	test('skips a gone XP target as never-seen, or stores a gone snapshot if its page key <id>:<locale> has a snapshot', async () => {
		const { ingester, sink } = site({}, { source });

		assert.deepEqual(await ingester.capturePublished({ id: 'slettet', locale: 'no' }), {
			result: 'skipped',
			reason: 'never-seen',
		});

		await sink.putSnapshot({
			key: 'slettet:no',
			number: 1,
			status: 'redirect',
			capturedAt: '2026-01-01T00:00:00.000Z',
			cause: 'sweep',
			url: 'https://www.nav.no/x',
			location: 'https://www.nav.no/y',
		});
		assert.deepEqual(await ingester.capturePublished({ id: 'slettet', locale: 'no' }), {
			result: 'stored',
			key: 'slettet:no',
			status: 'gone',
			filesStored: 0,
			filesMissing: 0,
		});
	});
});

// Found by a review of the first version: the ingester handled each of these cases incorrectly
describe('moved pages', () => {
	test('records the new URL of a moved page without a new snapshot, and skips the 404 at its old URL as moved', async () => {
		const { ingester, sink, serve } = site({ [`${SITE}/a`]: page('<p>Innhold</p>') });
		await ingester.capture({ path: '/a' });

		serve('/a', undefined);
		serve('/b', page('<p>Innhold</p>'));

		assert.deepEqual(await ingester.capture({ path: '/b' }), {
			result: 'unchanged',
			key: KEY,
			filesStored: 0,
			filesMissing: 0,
		});
		assert.deepEqual(await ingester.capture({ path: '/a' }), { result: 'skipped', reason: 'moved' });
		assert.deepEqual(await ingester.capture({ path: '/b' }), {
			result: 'unchanged',
			key: KEY,
			filesStored: 0,
			filesMissing: 0,
		});

		assert.equal(sink.snapshots.length, 1);
		assert.equal((await sink.latestSnapshot(KEY))?.lastSeenUrl, 'https://www.nav.no/b');
		assert.equal(await sink.keyForUrl('https://www.nav.no/b'), KEY);
	});

	test('stores a redirect snapshot and a page snapshot only once when the old URL of a moved page is captured first', async () => {
		const { ingester, sink, serve } = site({ [`${SITE}/a`]: page('<p>Innhold</p>') });
		await ingester.capture({ path: '/a' });

		serve('/a', leadsTo('/b'));
		serve('/b', page('<p>Innhold</p>'));

		const rounds = [];
		for (let round = 0; round < 3; round += 1) {
			// oxlint-disable-next-line no-await-in-loop -- the captures have to run one after the other
			rounds.push([(await ingester.capture({ path: '/a' })).result, (await ingester.capture({ path: '/b' })).result]);
		}

		assert.deepEqual(rounds, [
			['stored', 'stored'],
			['skipped', 'unchanged'],
			['skipped', 'unchanged'],
		]);
		assert.deepEqual(
			sink.snapshots.map((snapshot) => [snapshot.status, snapshot.url]),
			[
				['page', 'https://www.nav.no/a'],
				['redirect', 'https://www.nav.no/a'],
				['page', 'https://www.nav.no/b'],
			]
		);
	});
});

describe('two URLs of one page, and two pages with one file', () => {
	test('stores one snapshot and counts one unchanged when two URLs of the same page are captured in one sweep', async () => {
		const { ingester, sink } = site({ [`${SITE}/a`]: page('<p>Innhold</p>'), [`${SITE}/b`]: page('<p>Innhold</p>') });

		assert.deepEqual(await ingester.sweep([{ path: '/a' }, { path: '/b' }]), {
			stored: 1,
			unchanged: 1,
			skipped: 0,
			failed: 0,
			filesStored: 0,
			filesMissing: 0,
		});
		assert.equal(sink.snapshots.length, 1);
	});

	test('fetches and counts a file once when two pages that link to it are captured in one sweep', async () => {
		const link = `<p><a href="/_/attachment/download/${FILE}/tall.pdf">Tall (pdf)</a></p>`;
		const { ingester, sink, requestsTo } = site({
			[`${SITE}/en`]: page(`<h1>En</h1>${link}`),
			[`${SITE}/to`]: page(`<h1>To</h1>${link}`, { id: 'bbbbbbbb-1111-2222-3333-444444444444' }),
			[pdf]: async () => {
				await untilPendingCallbacksHaveRun();
				return files[pdf] ?? {};
			},
		});

		const report = await ingester.sweep([{ path: '/en' }, { path: '/to' }]);

		assert.equal(requestsTo(pdf), 1);
		assert.equal(report.filesStored, 1);
		assert.equal(sink.files.size, 1);
	});
});

describe('two processes that capture the same page', () => {
	test('stores the change once: the process that stores last is rejected, captures again and returns unchanged', async (t) => {
		// p-retry waits 1 second before the second attempt. The test moves a fake clock, so that it doesn't have to wait.
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const sink = createMemorySink();
		const firstProcess = site({ [`${SITE}/aap`]: page('<p>Innhold</p>') }, { sink });

		// The second process reads that the page has no snapshot. Before it stores one, the first process captures the
		// page and stores snapshot number 1.
		let firstProcessHasCaptured = false;
		const sinkOfSecondProcess: Sink = {
			...sink,
			latestSnapshot: async (key) => {
				const latest = await sink.latestSnapshot(key);
				if (!firstProcessHasCaptured) {
					firstProcessHasCaptured = true;
					await firstProcess.ingester.capture({ path: '/aap' });
				}
				return latest;
			},
		};
		const secondProcess = site({ [`${SITE}/aap`]: page('<p>Innhold</p>') }, { sink: sinkOfSecondProcess });

		const capture = secondProcess.ingester.capture({ path: '/aap' });
		await untilPendingCallbacksHaveRun();
		assert.equal(secondProcess.requestsTo(`${SITE}/aap`), 1);
		t.mock.timers.tick(1000);

		assert.deepEqual(await capture, { result: 'unchanged', key: KEY, filesStored: 0, filesMissing: 0 });
		assert.equal(secondProcess.requestsTo(`${SITE}/aap`), 2);
		assert.deepEqual(
			sink.snapshots.map((snapshot) => snapshot.number),
			[1]
		);
	});

	test('fetches the page again when another process has stored a snapshot that was captured after this capture started', async (t) => {
		// p-retry waits 1 second before the second attempt. The test moves a fake clock, so that it doesn't have to wait.
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const sink = createMemorySink();
		// The other process starts its capture half a second after this process, gets the page as it is after a change,
		// and stores it before this process has read the latest snapshot
		const otherProcess = site(
			{ [`${SITE}/aap`]: page('<p>Etter endringen</p>') },
			{ sink, now: () => new Date('2026-11-27T10:00:01.500Z') }
		);
		let otherProcessHasCaptured = false;
		const sinkOfThisProcess: Sink = {
			...sink,
			latestSnapshot: async (key) => {
				if (!otherProcessHasCaptured) {
					otherProcessHasCaptured = true;
					await otherProcess.ingester.capture({ path: '/aap' });
				}
				return sink.latestSnapshot(key);
			},
		};
		// This process starts its capture at 10:00:01, and gets the page as it was before the change
		let fetches = 0;
		const thisProcess = site(
			{
				[`${SITE}/aap`]: () => {
					fetches += 1;
					return page(fetches === 1 ? '<p>Før endringen</p>' : '<p>Etter endringen</p>');
				},
			},
			{ sink: sinkOfThisProcess }
		);

		const capture = thisProcess.ingester.capture({ path: '/aap' });
		await untilPendingCallbacksHaveRun();
		assert.equal(fetches, 1);
		t.mock.timers.tick(1000);

		assert.deepEqual(await capture, { result: 'unchanged', key: KEY, filesStored: 0, filesMissing: 0 });
		assert.equal(fetches, 2);
		// The page from before the change was not stored as the latest snapshot
		assert.deepEqual(
			sink.snapshots.map((snapshot) => (snapshot.status === 'page' ? snapshot.text : snapshot.status)),
			['Etter endringen']
		);
	});

	test('numbers the snapshots of a page 1, 2, 3 as its content changes', async () => {
		const { ingester, sink, serve } = site({ [`${SITE}/aap`]: page('<p>En</p>') });

		await ingester.capture({ path: '/aap' });
		serve('/aap', page('<p>To</p>'));
		await ingester.capture({ path: '/aap' });
		await ingester.capture({ path: '/aap' });
		serve('/aap', undefined);
		await ingester.capture({ path: '/aap' });

		assert.deepEqual(
			sink.snapshots.map((snapshot) => [snapshot.number, snapshot.status]),
			[
				[1, 'page'],
				[2, 'page'],
				[3, 'gone'],
			]
		);
		assert.equal((await sink.latestSnapshot(KEY))?.number, 3);
	});
});

describe('files listed in a snapshot', () => {
	test('lists files in the snapshot without recording which are stored, and getFile returns a file once it is stored', async () => {
		const { ingester, sink, serve } = site({
			[`${SITE}/statistikk`]: withFiles,
			[pdf]: { status: 503 },
			[xlsx]: files[xlsx] ?? {},
		});

		assert.deepEqual(await ingester.capture({ path: '/statistikk' }), {
			result: 'stored',
			key: KEY,
			status: 'page',
			filesStored: 1,
			filesMissing: 1,
		});
		serve(`/_/attachment/download/${FILE}/tall.pdf`, files[pdf]);
		assert.deepEqual(await ingester.capture({ path: '/statistikk' }), {
			result: 'unchanged',
			key: KEY,
			filesStored: 1,
			filesMissing: 0,
		});

		// The snapshot needs no update when the file is stored later: only the sink records which files are stored
		const [snapshot] = sink.snapshots as [PageSnapshot];
		assert.deepEqual(
			snapshot.files.map((file) => Object.keys(file).toSorted()),
			[
				['id', 'name', 'text', 'url'],
				['id', 'name', 'text', 'url'],
				['name', 'text', 'url'],
			]
		);
		assert.equal((await sink.getFile(FILE))?.name, 'tall.pdf');
		assert.equal(ingester.report().filesMissing, 1);
	});
});

describe('gone XP targets', () => {
	test('stores a gone snapshot with the URL of the latest snapshot when the source returns gone without a URL', async () => {
		let there = true;
		const source: Source = {
			fetch: async (target) => {
				if (!('id' in target)) throw new Error('by id only');
				if (!there) return { status: 'gone' };
				return {
					status: 'page',
					url: 'https://www.nav.no/aap',
					html: page('<p>Innhold</p>').body as string,
					contentInfo: { contentId: target.id, layer: target.locale },
				};
			},
		};
		const { ingester, sink } = site({}, { source });

		await ingester.capturePublished({ id: CONTENT, locale: 'no' });
		there = false;
		await ingester.capturePublished({ id: CONTENT, locale: 'no' });

		assert.deepEqual(
			sink.snapshots.map((snapshot) => [snapshot.status, snapshot.url]),
			[
				['page', 'https://www.nav.no/aap'],
				['gone', 'https://www.nav.no/aap'],
			]
		);
	});
});
