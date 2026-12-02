// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { logger } from '@navikt/navno-logger';
import { everyNight } from '../src/schedule.ts';

test('runs at 02:00 Norwegian time: 01:00 UTC in winter and 00:00 UTC in summer', (t) => {
	const job = everyNight(() => {});
	t.after(() => job.stop());

	assert.deepEqual(job.nextRun(new Date('2026-11-27T00:59:59Z')), new Date('2026-11-27T01:00:00Z'));
	assert.deepEqual(job.nextRun(new Date('2026-11-27T01:00:00Z')), new Date('2026-11-28T01:00:00Z'));
	assert.deepEqual(job.nextRun(new Date('2026-06-30T23:59:59Z')), new Date('2026-07-01T00:00:00Z'));
});

test('logs a run that throws, and still has a next run', async (t) => {
	const error = t.mock.method(logger, 'error', () => {});
	const failure = new Error('The sitemap answered 503');
	const job = everyNight(async () => {
		throw failure;
	});
	t.after(() => job.stop());

	await job.trigger();

	assert.deepEqual(
		error.mock.calls.map((call) => call.arguments),
		[['Scheduled job failed', failure]]
	);
	assert.ok(job.nextRun() instanceof Date);
});
