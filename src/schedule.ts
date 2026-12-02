import { logger } from '@navikt/navno-logger';
import { Cron } from 'croner';

/**
 * Runs a job every night at 02:00 Oslo-time
 *
 * @example
 * ```ts
 * const nightlySweep = everyNight(async () => {
 * 	await ingester.requestFullSweep();
 * });
 * nightlySweep.nextRun(new Date('2026-11-27T00:59:59Z')); // 2026-11-27T01:00:00.000Z
 * nightlySweep.stop(); // when the process stops
 * ```
 *
 * @returns The croner job. Call `stop()` on it when the process stops.
 */
export const everyNight = (job: () => void | Promise<void>) =>
	new Cron('0 0 2 * * *', { timezone: 'Europe/Oslo', catch: (e) => logger.error('Scheduled job failed', e) }, job);
