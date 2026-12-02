// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { startHeartbeat } from '../src/heartbeat.ts';
import { fakeFetch, recordingLogger, type Answer } from './ingest/fakes.ts';

const LIVENESS = 'http://proxy.test/liveness?address=10.6.1.17';

// Resolves when the callbacks that are waiting have run. The requests that were just sent are answered by then.
const untilPendingCallbacksHaveRun = () =>
	new Promise((resolve) => {
		setImmediate(resolve);
	});

// Starts a heartbeat to a fake proxy, with a clock that only the test moves. `proxy.answer` is what the proxy answers
// a heartbeat with, and can be changed during the test.
const start = async (t: TestContext, firstAnswer: Answer = { body: '10.6.1.17 liveness updated' }) => {
	t.mock.timers.enable({ apis: ['setInterval'] });
	const proxy = { answer: firstAnswer };
	const web = fakeFetch({ [LIVENESS]: () => proxy.answer });
	const { logger, lines } = recordingLogger();
	let time = 1_000_000;
	let accepted = 0;

	const heartbeat = startHeartbeat({
		proxyOrigin: 'http://proxy.test',
		podIp: '10.6.1.17',
		secret: 'hemmelig',
		logger,
		fetch: web.fetch,
		now: () => time,
		onAccepted: () => {
			accepted += 1;
		},
	});
	t.after(() => heartbeat.stop());
	await untilPendingCallbacksHaveRun();

	return {
		heartbeat,
		proxy,
		lines,
		calls: web.calls,
		accepted: () => accepted,
		// Moves the clock, and lets the heartbeats that are due in that time be sent and answered
		advance: async (milliseconds: number) => {
			time += milliseconds;
			t.mock.timers.tick(milliseconds);
			await untilPendingCallbacksHaveRun();
		},
	};
};

test('sends GET /liveness?address=<pod IP> with the secret header at once, and again every 5 seconds', async (t) => {
	const { calls, advance } = await start(t);

	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.url, LIVENESS);
	assert.equal(new Headers(calls[0]?.init?.headers).get('secret'), 'hemmelig');

	await advance(4999);
	assert.equal(calls.length, 1);
	await advance(1);
	assert.equal(calls.length, 2);
	await advance(5000);
	assert.equal(calls.length, 3);
});

test('is registered for 10 seconds after the proxy accepted a heartbeat, and calls onAccepted for each one', async (t) => {
	const { heartbeat, proxy, accepted, advance } = await start(t);
	assert.equal(heartbeat.isRegistered(), true);
	assert.equal(accepted(), 1);

	// The proxy starts answering 503. The heartbeat it accepted counts for 10 seconds.
	proxy.answer = { status: 503 };
	await advance(5000);
	await advance(4999);
	assert.equal(heartbeat.isRegistered(), true);
	await advance(1);
	assert.equal(heartbeat.isRegistered(), false);
	assert.equal(accepted(), 1);

	proxy.answer = { body: 'ok' };
	await advance(5000);
	assert.equal(heartbeat.isRegistered(), true);
	assert.equal(accepted(), 2);
});

test('is not registered when the proxy answers 401, and logs a warning for the 1st and the 13th failure in a row', async (t) => {
	const { heartbeat, lines, advance } = await start(t, { status: 401, body: 'Not authorized' });

	assert.equal(heartbeat.isRegistered(), false);
	assert.deepEqual(lines, [
		{
			level: 'warn',
			message: 'The revalidator proxy did not accept the heartbeat',
			details: [{ failuresInARow: 1, reason: 'The proxy answered 401' }],
		},
	]);

	for (let heartbeatNumber = 2; heartbeatNumber <= 12; heartbeatNumber += 1) {
		// oxlint-disable-next-line no-await-in-loop -- the heartbeats are sent one after the other
		await advance(5000);
	}
	assert.equal(lines.length, 1);

	await advance(5000);
	assert.equal(lines.length, 2);
	assert.deepEqual(lines[1]?.details, [{ failuresInARow: 13, reason: 'The proxy answered 401' }]);
});

test('logs a warning with the error when the proxy can not be reached', async (t) => {
	t.mock.timers.enable({ apis: ['setInterval'] });
	const { logger, lines } = recordingLogger();
	const heartbeat = startHeartbeat({
		proxyOrigin: 'http://proxy.test',
		podIp: '10.6.1.17',
		secret: 'hemmelig',
		logger,
		fetch: async () => {
			throw new TypeError('fetch failed');
		},
	});
	t.after(() => heartbeat.stop());
	await untilPendingCallbacksHaveRun();

	assert.equal(heartbeat.isRegistered(), false);
	assert.deepEqual(lines[0]?.details, [{ failuresInARow: 1, reason: 'fetch failed' }]);
});

test('sends no more heartbeats after stop()', async (t) => {
	const { heartbeat, calls, advance } = await start(t);

	heartbeat.stop();
	await advance(15_000);

	assert.equal(calls.length, 1);
});
