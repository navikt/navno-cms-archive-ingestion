import { Counter, Gauge, Registry } from '@prometheus-io/client';
import type { Cause, Outcome } from './ingest.ts';

/**
 * The registry with the metrics of this app. It is not the global default registry, so `/internal/metrics` has only
 * these metrics.
 */
export const metricsRegistry = new Registry();

const PREFIX = 'navno_cms_archive_ingestion_';

const causes: Cause[] = ['invalidation', 'publish', 'sweep', 'manual'];
const results: Outcome['result'][] = ['stored', 'unchanged', 'skipped', 'failed'];

const capturesCounter = new Counter({
	name: `${PREFIX}captures_total`,
	help: 'Captures of a page, by cause (why the capture was made: invalidation is a paths event from XP) and by result. A capture has the result failed when every attempt failed.',
	labelNames: ['cause', 'result'] as const,
	registers: [metricsRegistry],
});

// Sets every combination of the labels to 0, so that rate() and increase() work from the first scrape
for (const cause of causes) {
	for (const result of results) {
		capturesCounter.inc({ cause, result }, 0);
	}
}

const filesCounter = new Counter({
	name: `${PREFIX}files_total`,
	help: 'Files that pages link to: stored, or missing when the file could not be fetched or stored. A missing file is tried again at the next capture of the page.',
	labelNames: ['result'] as const,
	registers: [metricsRegistry],
});

filesCounter.inc({ result: 'stored' }, 0);
filesCounter.inc({ result: 'missing' }, 0);

/**
 * Counts one capture, and the files that were stored or missing in it. It is the `onOutcome` of the ingester.
 *
 * @example
 * `recordCapture({ result: 'stored', key, status: 'page', filesStored: 2, filesMissing: 1 }, target, 'invalidation')`
 * adds 1 to `captures_total{cause="invalidation",result="stored"}`, 2 to `files_total{result="stored"}` and 1 to
 * `files_total{result="missing"}`
 */
export const recordCapture = (outcome: Outcome, _target: unknown, cause: Cause) => {
	capturesCounter.inc({ cause, result: outcome.result });
	if (outcome.result === 'stored' || outcome.result === 'unchanged') {
		filesCounter.inc({ result: 'stored' }, outcome.filesStored);
		filesCounter.inc({ result: 'missing' }, outcome.filesMissing);
	}
};

const eventsCounter = new Counter({
	name: `${PREFIX}events_total`,
	help: 'Events from the revalidator proxy, by kind: paths (the pages that a change affects) or wipe_all (starts a full sweep)',
	labelNames: ['kind'] as const,
	registers: [metricsRegistry],
});

eventsCounter.inc({ kind: 'paths' }, 0);
eventsCounter.inc({ kind: 'wipe_all' }, 0);

/** Counts one event from the revalidator proxy. `recordEvent('wipe_all')` adds 1 to `events_total{kind="wipe_all"}`. */
export const recordEvent = (kind: 'paths' | 'wipe_all') => {
	eventsCounter.inc({ kind });
};

// 0 until the proxy has accepted the first heartbeat of this pod
const heartbeatGauge = new Gauge({
	name: `${PREFIX}heartbeat_last_accepted_timestamp_seconds`,
	help: 'Unix time of the last heartbeat that the revalidator proxy accepted. The proxy sends events to a pod for 10 seconds after one.',
	registers: [metricsRegistry],
});

/** Sets `heartbeat_last_accepted_timestamp_seconds` to the time now. It is the `onAccepted` of the heartbeat. */
export const recordHeartbeatAccepted = () => {
	heartbeatGauge.setToCurrentTime();
};

// 0 until this pod has completed a full sweep itself. A pod that starts and finds no full sweep to continue leaves it
// at 0, so the alert in .nais/alerts.yml reads the highest value that any pod has had in the last 3 days.
const fullSweepGauge = new Gauge({
	name: `${PREFIX}full_sweep_last_completed_timestamp_seconds`,
	help: 'Unix time when this pod last completed a full sweep: a capture was attempted for every page that had not been checked since the sweep was requested. The captures that failed are in captures_total. 0 until this pod has completed one.',
	registers: [metricsRegistry],
});

/** Sets `full_sweep_last_completed_timestamp_seconds` to the time now. It is the `onFullSweepCompleted` of the ingester. */
export const recordFullSweepCompleted = () => {
	fullSweepGauge.setToCurrentTime();
};
