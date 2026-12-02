// What the tests of the replay share: a replay that runs against a fake XP and stores in memory.
import { createMemorySink, type Logger } from '../../src/ingest.ts';
import { runReplay, type ReplayOptions } from '../../src/replay/replay.ts';
import { createXpClient } from '../../src/replay/xpClient.ts';
import { recordingLogger } from '../ingest/fakes.ts';
import { fakeXp, PUBLIC_ORIGIN, RENDER, SECRET, XP, type FakeContent } from './fakeXp.ts';

// The fields that a log line of the app has of its own. The logger of the app writes the details of a line into the
// line itself, so a detail with one of these names replaces the field.
const FIELDS_OF_A_LOG_LINE = ['time', 'level', 'message', 'pid', 'hostname'];

// Wraps one method of a logger, so that it throws for a detail that has the name of a field of the log line itself
const checked =
	(log: Logger['info']): Logger['info'] =>
	(message, ...details) => {
		for (const detail of details) {
			const taken = FIELDS_OF_A_LOG_LINE.find(
				(field) => typeof detail === 'object' && detail !== null && field in detail
			);
			if (taken !== undefined) {
				throw new Error(`The log line "${message}" has a detail named "${taken}", which is a field of the line itself`);
			}
		}
		log(message, ...details);
	};

/**
 * Makes a logger that records its lines, as `recordingLogger()` does, and that throws when a detail has the name of a
 * field that a log line has of its own.
 *
 * The third and the fourth run against XP, on 2026-12-01, logged warnings with a detail named `time`. The log showed
 * the time of the version as the time of the line, and the detail was missing.
 *
 * @example
 * ```ts
 * const { logger, lines } = replayLogger();
 * logger.warn('Could not render a version', { asOf: '2026-01-01T00:00:00.000Z' });
 * lines; // [{ level: 'warn', message: 'Could not render a version', details: [{ asOf: '2026-01-01T00:00:00.000Z' }] }]
 *
 * logger.warn('Could not render a version', { time: '2026-01-01T00:00:00.000Z' });
 * // throws: The log line "Could not render a version" has a detail named "time", which is a field of the line itself
 * ```
 */
export const replayLogger = () => {
	const { logger, lines } = recordingLogger();
	return {
		logger: { info: checked(logger.info), warn: checked(logger.warn), error: checked(logger.error) } satisfies Logger,
		lines,
	};
};

/**
 * Makes a replay for a fake XP, with everything a test needs to run it and to see what it did:
 *
 * - XP and the frontend are the fake from `fakeXp()`, with the content that is given.
 * - The sink is a memory sink.
 * - A request that fails is not sent again, so a test of a failure doesn't wait.
 *
 * @example
 * ```ts
 * const { replay, sink } = setUp([
 * 	{ id: PAGE, type: PAGE_TYPE, publicPath: '/aap', versions: [{ id: 'v1', time: '2026-01-01T00:00:00Z', html: '<p>Hei</p>' }] },
 * ]);
 *
 * await replay(); // { pages: 1, replayed: 1, …, stored: 1, … }
 * sink.snapshots.length; // 1
 * ```
 *
 * @param fake Options for `fakeXp()`
 */
export const setUp = (contents: FakeContent[], fake?: Parameters<typeof fakeXp>[1]) => {
	const xp = fakeXp(contents, fake);
	const sink = createMemorySink();
	const { logger, lines } = replayLogger();
	const client = createXpClient({ origin: XP, renderUrl: RENDER, secret: SECRET, fetch: xp.fetch, retries: 0 });

	return {
		xp,
		client,
		sink,
		logger,
		lines,
		/** Runs the replay. `options` replace the ones above. */
		replay: (options: Partial<ReplayOptions> = {}) =>
			runReplay({ xp: client, sink, publicOrigin: PUBLIC_ORIGIN, logger, ...options }),
		/** The snapshots of a page, in the order they were stored, each as its time, its status and its HTML */
		history: (key: string) =>
			sink.snapshots
				.filter((snapshot) => snapshot.key === key)
				.map((snapshot): { capturedAt: string; status: string; html?: string } =>
					snapshot.status === 'page'
						? { capturedAt: snapshot.capturedAt, status: snapshot.status, html: snapshot.html }
						: { capturedAt: snapshot.capturedAt, status: snapshot.status }
				),
	};
};
