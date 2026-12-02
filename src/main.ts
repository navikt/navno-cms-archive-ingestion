// The app. It captures the pages that are listed in the events from XP, and checks every page in a full sweep each
// night.
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { logger } from '@navikt/navno-logger';
import { serve } from '@navikt/navno-server';
import { createApp } from './app.ts';
import { env } from './env.ts';
import { startHeartbeat } from './heartbeat.ts';
import {
	createBucket,
	createDirectorySink,
	createFileFetcher,
	createIngester,
	createOpenSearchSink,
	createSiteSource,
	fetchSitemapTargets,
	messageOf,
	type Report,
	type Sink,
} from './ingest.ts';
import { recordCapture, recordEvent, recordFullSweepCompleted, recordHeartbeatAccepted } from './metrics.ts';
import { everyNight } from './schedule.ts';

// How long after a full sweep has failed it is started again
const START_FAILED_FULL_SWEEP_AGAIN_AFTER_MS = 10 * 60_000;

const createSink = (): Promise<Sink> => {
	if ('directory' in env.storage) return createDirectorySink({ dir: env.storage.directory });
	return createOpenSearchSink({ ...env.storage.openSearch, bucket: createBucket({ name: env.storage.bucketName }) });
};

// A pod that can't make its sink exits, and Kubernetes starts it again. The OpenSearch sink makes its indices here, so
// this fails when OpenSearch can't be reached. The bucket is not called until something is stored in it: a pod that
// can't write to the bucket starts, and its captures fail. The heartbeat starts after this, so during a deploy the old
// pod keeps getting the events until this has worked.
const sink = await createSink().catch((e: unknown) => {
	logger.error('Server failed to start', e);
	return process.exit(1);
});

const publicOrigin = env.PUBLIC_ORIGIN ?? env.SITE_ORIGIN;

const ingester = createIngester({
	source: createSiteSource({ origin: env.SITE_ORIGIN, publicOrigin }),
	sink,
	// The sitemap is fetched from where the pages are fetched from, and lists the pages by their public URLs
	listAllTargets: () =>
		fetchSitemapTargets({ url: new URL('/sitemap.xml', env.SITE_ORIGIN).href, host: new URL(publicOrigin).host }),
	// The files of the site are fetched from where the pages are fetched from
	fetchFile: createFileFetcher({ origin: env.SITE_ORIGIN, publicOrigin }),
	sweepDelay: env.SWEEP_DELAY_MS,
	invalidationDelay: env.INVALIDATION_DELAY_MS,
	// The ingester logs when a full sweep starts and when it is completed, and neither when it had no page to capture
	logger,
	onOutcome: recordCapture,
	onFullSweepCompleted: recordFullSweepCompleted,
});

// True from the time the process gets SIGTERM or SIGINT
let isStopping = false;

// Calls `start`, which starts a full sweep or continues one. If it rejects, the error is logged, and `start` is called
// again 10 minutes later, until it resolves. It rejects when the sitemap or the sink has failed on every attempt.
// Without this, one night's full sweep would be left out because the sitemap answered 503 for five seconds at 02:00.
//
// `startedBy` says what started it, for the log of a failure: 'the nightly schedule', 'a wipe-all event' or 'the start
// of the pod'.
const runFullSweep = async (startedBy: string, start: () => Promise<Report>) => {
	for (;;) {
		if (isStopping) return;
		try {
			// oxlint-disable-next-line no-await-in-loop -- one attempt at a time
			await start();
			return;
		} catch (e) {
			logger.error('Full sweep failed. It is started again in 10 minutes.', { startedBy, reason: messageOf(e) }, e);
		}
		// `ref: false` lets the process exit while this waits
		// oxlint-disable-next-line no-await-in-loop -- the wait between two attempts
		await sleep(START_FAILED_FULL_SWEEP_AGAIN_AFTER_MS, undefined, { ref: false });
	}
};

const heartbeat = startHeartbeat({
	proxyOrigin: env.REVALIDATOR_PROXY_ORIGIN,
	podIp: env.POD_IP,
	secret: env.SERVICE_SECRET,
	logger,
	onAccepted: recordHeartbeatAccepted,
});

const app = createApp({
	secret: env.SERVICE_SECRET,
	// Ready when the proxy has accepted a heartbeat from this pod in the last 10 seconds. During a deploy, Kubernetes
	// stops the old pod only when the new pod is ready, so the proxy always has a pod to send the events to.
	isReady: heartbeat.isRegistered,
	onPaths: (event) => {
		recordEvent('paths');
		logger.info('Paths event received', { eventId: event.eventId, paths: event.paths.length });
		ingester
			.captureInvalidated(event)
			.then((report) => logger.info('Paths event handled', { eventId: event.eventId, ...report }))
			.catch((e: unknown) => logger.error('Paths event failed', { eventId: event.eventId }, e));
	},
	onWipeAll: (event) => {
		recordEvent('wipe_all');
		logger.info('Wipe-all event received', { eventId: event.eventId });
		void runFullSweep('a wipe-all event', () => ingester.captureAllTargets(event));
	},
});

// Check if a full-sweep is resumable from the previous pod.
// This is a no-op when there's no resumable sweep: nothing is captured, nothing is logged, and the gauge of the last
// completed full sweep is not set.
void runFullSweep('the start of the pod', () => ingester.resumeFullSweep());

const nightlySweep = everyNight(() => runFullSweep('the nightly schedule', () => ingester.requestFullSweep()));

const server = serve(app, {
	port: env.PORT,
	overrideGlobalObjects: false,
	// The server goes on answering for 10 seconds after the signal. The heartbeat stops at the signal, and the proxy
	// sends the pod events for 10 seconds after the last heartbeat it accepted.
	closeDelay: 10_000,
	// `serve()` ends the process this long after the signal if it has not exited by then, with exit code 1. Nais gives
	// the pod 180 seconds to stop (terminationGracePeriodSeconds in .nais/config.yml) and uses 5 of them before it sends
	// the signal, which leaves 175. The last 5 are a margin before Kubernetes kills the process.
	drainTimeout: 170_000,
	onShutdown: async () => {
		isStopping = true;
		heartbeat.stop();
		nightlySweep.stop();
		ingester.stopSweeps();

		// Waits until the server has closed. `serve()` stops listening 10 seconds after the signal (closeDelay), and no
		// event arrives after that.
		await once(server, 'close');

		// Waits until the pages of the events that did arrive are captured. `serve()` exits when this function resolves.
		// A paths event has at most 300 paths, which took 36 seconds when it was measured. If the captures are not done
		// when `serve()` ends the process (drainTimeout), the rest are dropped, and the next full sweep captures those
		// changes.
		await ingester.idle();
	},
});
