// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { stopOnSignals } from '../../src/replay/signals.ts';
import { replayLogger } from './setUp.ts';

// A process that a test sends signals to, and that records the code it was ended with
const fakeProcess = () => {
	const emitter = new EventEmitter();
	const exits: number[] = [];
	return {
		emitter,
		exits,
		target: {
			on: (signal: NodeJS.Signals, listener: () => void) => emitter.on(signal, listener),
			off: (signal: NodeJS.Signals, listener: () => void) => emitter.off(signal, listener),
			exit: (code: number) => {
				exits.push(code);
			},
		},
	};
};

test('aborts the signal at SIGTERM, with an error that names the signal, and logs a warning', () => {
	const { emitter, target, exits } = fakeProcess();
	const { logger, lines } = replayLogger();
	const signal = stopOnSignals({ logger, target });

	assert.equal(signal.aborted, false);
	emitter.emit('SIGTERM');

	assert.equal(signal.aborted, true);
	assert.equal((signal.reason as Error).message, 'The process got SIGTERM');
	assert.deepEqual(lines, [
		{
			level: 'warn',
			message: 'The replay got a signal to stop. It stops after the render that each page is on.',
			details: [{ signal: 'SIGTERM' }],
		},
	]);
	assert.deepEqual(exits, []);
});

test('aborts the signal at SIGINT, which Ctrl-C sends', () => {
	const { emitter, target } = fakeProcess();
	const signal = stopOnSignals({ logger: replayLogger().logger, target });

	emitter.emit('SIGINT');

	assert.equal((signal.reason as Error).message, 'The process got SIGINT');
});

test('handles only the first signal, so that a second one ends the process at once', () => {
	const { emitter, target } = fakeProcess();
	const signal = stopOnSignals({ logger: replayLogger().logger, target });

	emitter.emit('SIGINT');

	assert.equal(emitter.listenerCount('SIGINT'), 0);
	assert.equal(emitter.listenerCount('SIGTERM'), 0);
	assert.equal((signal.reason as Error).message, 'The process got SIGINT');
});

test('ends the process with code 1, after a line in the log, when the replay has not stopped 150 seconds after the signal', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { emitter, target, exits } = fakeProcess();
	const { logger, lines } = replayLogger();
	stopOnSignals({ logger, target });

	emitter.emit('SIGTERM');
	t.mock.timers.tick(149_999);
	assert.deepEqual(exits, []);
	t.mock.timers.tick(1);

	assert.deepEqual(exits, [1]);
	assert.deepEqual(lines.at(-1), {
		level: 'error',
		message: 'The replay did not stop in time after the signal. The process is ended.',
		details: [{ signal: 'SIGTERM', timeout: 150_000 }],
	});
});

test('ends the process after `timeout`, when it is given', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { emitter, target, exits } = fakeProcess();
	stopOnSignals({ logger: replayLogger().logger, timeout: 10, target });

	emitter.emit('SIGTERM');
	t.mock.timers.tick(10);

	assert.deepEqual(exits, [1]);
});

test('does nothing before a signal', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { target, exits } = fakeProcess();
	const { logger, lines } = replayLogger();
	const signal = stopOnSignals({ logger, target });

	t.mock.timers.tick(1_000_000);

	assert.equal(signal.aborted, false);
	assert.deepEqual(exits, []);
	assert.deepEqual(lines, []);
});
