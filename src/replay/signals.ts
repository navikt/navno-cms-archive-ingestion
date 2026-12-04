// Stops the replay when the process is asked to stop, as Kubernetes asks a pod with SIGTERM.
import type { Logger } from '../ingest.ts';

// What `stopOnSignals()` needs of the process. `process` has it, and a test gives an `EventEmitter` with `exit`.
type SignalTarget = {
	on: (signal: NodeJS.Signals, listener: () => void) => unknown;
	off: (signal: NodeJS.Signals, listener: () => void) => unknown;
	exit: (code: number) => void;
};

/** The options of `stopOnSignals()`. */
export type StopOnSignalsOptions = {
	logger: Logger;
	/**
	 * @default 150_000
	 * How many milliseconds the replay has to stop after the signal, before the process is ended. Nais gives the pod
	 * 180 seconds (`terminationGracePeriodSeconds` in .nais/replay.yml) before it kills it, and kills it without a word
	 * in the log.
	 */
	timeout?: number;
	/** @default the process */
	target?: SignalTarget;
};

const SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];

/**
 * Returns an `AbortSignal` that is aborted when the process gets SIGTERM or SIGINT. The reason of the abort is an
 * error that names the signal. `runReplay()` takes the signal, and stops: it starts no new page, and each page that is
 * being replayed stops after the render it is on.
 *
 * If the replay has not ended the process within `timeout`, the process is ended with code 1, after a line in the log.
 * A render can take minutes when XP doesn't answer, and the pod is killed when its grace period is over.
 *
 * The first signal is handled, and the next one is not: a second Ctrl-C ends the process at once. That is also why the
 * replay has to handle SIGTERM itself. In the image the replay is process 1, and Linux ignores a signal that process 1
 * has no handler for. Without the handler, a pod that got SIGTERM went on replaying until it was killed, and its log
 * ended without a word about why.
 *
 * @example
 * ```ts
 * const signal = stopOnSignals({ logger });
 * const report = await runReplay({ ...options, signal });
 * // After SIGTERM: { pages: 15063, replayed: 812, …, stopped: 'The process got SIGTERM' }
 * ```
 */
export const stopOnSignals = ({ logger, timeout = 150_000, target = process }: StopOnSignalsOptions): AbortSignal => {
	const controller = new AbortController();
	const listeners = new Map<NodeJS.Signals, () => void>();

	const stop = (signal: NodeJS.Signals) => {
		for (const [name, listener] of listeners) target.off(name, listener);
		logger.warn('The replay got a signal to stop. It stops after the render that each page is on.', { signal });
		controller.abort(new Error(`The process got ${signal}`));

		// `unref()`, so that the timer doesn't keep the process going when the replay has stopped before it
		setTimeout(() => {
			logger.error('The replay did not stop in time after the signal. The process is ended.', { signal, timeout });
			target.exit(1);
		}, timeout).unref();
	};

	for (const name of SIGNALS) {
		const listener = () => stop(name);
		listeners.set(name, listener);
		target.on(name, listener);
	}
	return controller.signal;
};
