// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createApp } from '../src/app.ts';

// The app with handlers that record the events they are given
const setUp = (isReady = () => true) => {
	const pathsEvents: { paths: string[]; eventId?: string }[] = [];
	const wipeAllEvents: { eventId?: string }[] = [];
	const app = createApp({
		secret: 'hemmelig',
		isReady,
		onPaths: (event) => pathsEvents.push(event),
		onWipeAll: (event) => wipeAllEvents.push(event),
	});
	return { app, pathsEvents, wipeAllEvents };
};

// A paths event as the revalidator proxy sends it. Each part can be replaced.
const pathsEvent = ({
	secret = 'hemmelig',
	eventid = 'abc-1',
	body = JSON.stringify({ paths: ['/aap', '/dagpenger'] }),
} = {}): RequestInit => ({
	method: 'POST',
	headers: { secret, eventid, 'content-type': 'application/json', cache_key: 'k', cache_ts: '1' },
	body,
});

describe('POST /invalidate', () => {
	test('answers 200 and passes the paths and the event id to onPaths', async () => {
		const { app, pathsEvents } = setUp();

		const response = await app.request('/invalidate', pathsEvent());

		assert.equal(response.status, 200);
		assert.equal(await response.text(), 'Received 2 paths');
		assert.deepEqual(pathsEvents, [{ paths: ['/aap', '/dagpenger'], eventId: 'abc-1' }]);
	});

	test('passes no event id when the eventid header is empty, as the proxy sends it for an event without an id', async () => {
		const { app, pathsEvents } = setUp();

		await app.request('/invalidate', pathsEvent({ eventid: '' }));

		assert.deepEqual(pathsEvents, [{ paths: ['/aap', '/dagpenger'] }]);
	});

	test('answers 401 and calls no handler when the secret is wrong or missing', async () => {
		const { app, pathsEvents } = setUp();

		const wrong = await app.request('/invalidate', pathsEvent({ secret: 'feil' }));
		const missing = await app.request('/invalidate', { method: 'POST', body: '{"paths":["/aap"]}' });

		assert.deepEqual([wrong.status, missing.status], [401, 401]);
		assert.deepEqual(pathsEvents, []);
	});

	for (const body of ['{"paths":"/aap"}', '{"paths":[1]}', '{}', 'ikke json']) {
		test(`answers 400 and calls no handler for the body ${body}`, async () => {
			const { app, pathsEvents } = setUp();

			const response = await app.request('/invalidate', pathsEvent({ body }));

			assert.equal(response.status, 400);
			assert.deepEqual(pathsEvents, []);
		});
	}
});

describe('GET /invalidate/wipe-all', () => {
	test('answers 200 and passes the event id to onWipeAll', async () => {
		const { app, wipeAllEvents } = setUp();

		const response = await app.request('/invalidate/wipe-all', { headers: { secret: 'hemmelig', eventid: 'wipe-1' } });

		assert.equal(response.status, 200);
		assert.deepEqual(wipeAllEvents, [{ eventId: 'wipe-1' }]);
	});

	test('answers 401 and calls no handler without the secret', async () => {
		const { app, wipeAllEvents } = setUp();

		const response = await app.request('/invalidate/wipe-all');

		assert.equal(response.status, 401);
		assert.deepEqual(wipeAllEvents, []);
	});
});

describe('/internal', () => {
	test('answers 200 on /internal/ready when isReady returns true, and 503 when it returns false', async () => {
		let ready = false;
		const { app } = setUp(() => ready);

		assert.equal((await app.request('/internal/ready')).status, 503);
		ready = true;
		assert.equal((await app.request('/internal/ready')).status, 200);
	});

	test('answers 200 on /internal/alive whether the app is ready or not, and needs no secret', async () => {
		const { app } = setUp(() => false);

		assert.equal((await app.request('/internal/alive')).status, 200);
	});

	test('has the counters of captures and events on /internal/metrics, at 0 before anything has happened', async () => {
		const { app } = setUp();

		const metrics = await (await app.request('/internal/metrics')).text();

		assert.match(metrics, /^navno_cms_archive_ingestion_captures_total\{cause="invalidation",result="stored"\} 0$/m);
		assert.match(metrics, /^navno_cms_archive_ingestion_events_total\{kind="wipe_all"\} 0$/m);
		assert.match(metrics, /^navno_cms_archive_ingestion_heartbeat_last_accepted_timestamp_seconds 0$/m);
		assert.match(metrics, /^navno_cms_archive_ingestion_full_sweep_last_completed_timestamp_seconds 0$/m);
	});
});
