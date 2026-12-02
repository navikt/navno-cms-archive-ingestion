// Sends heartbeats to the revalidator proxy. The proxy sends the events from XP only to pods that send it heartbeats.
import { messageOf, type Logger } from './ingest.ts';

// How often a heartbeat is sent.
const HEARTBEAT_INTERVAL = 5000;

// How long the proxy sends events to a pod after a heartbeat from it (`clientStaleTime` in the proxy's clients.ts)
const REGISTRATION_DURATION = 10_000;

/** The options of `startHeartbeat()`. */
export type HeartbeatOptions = {
	/** The revalidator proxy, such as `http://nav-enonicxp-frontend-revalidator-proxy` */
	proxyOrigin: string;
	/** The IP address of this pod. The proxy sends the events to port 3000 of it. */
	podIp: string;
	/** The secret that the proxy requires of a heartbeat */
	secret: string;
	logger: Logger;
	/** Called each time the proxy has accepted a heartbeat. For metrics. */
	onAccepted?: () => void;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/** @default Date.now */
	now?: () => number;
};

/** What `startHeartbeat()` returns. */
export type Heartbeat = {
	/**
	 * Returns whether the proxy has accepted a heartbeat from this pod in the last 10 seconds. The proxy sends events to
	 * the pod for that long after a heartbeat.
	 */
	isRegistered: () => boolean;
	/** Stops sending heartbeats. The proxy stops sending events to the pod 10 seconds after the last one. */
	stop: () => void;
};

/**
 * Sends a heartbeat to the revalidator proxy now, and then every 5 seconds, as every frontend pod does. A heartbeat is
 * `GET /liveness?address=<pod IP>` with the secret in the `secret` header.
 *
 * The proxy keeps its list of pods in memory, and a pod gets on the list only by sending a heartbeat. A pod that sends
 * no heartbeat gets no events, and nothing logs an error. `isRegistered()` is therefore what the app answers on
 * `/internal/ready`. The alert in `.nais/alerts.yml` reads the time of the last accepted heartbeat, which `onAccepted`
 * records in the metrics.
 *
 * A heartbeat that fails is not sent again. The next heartbeat is sent 5 seconds after the failed one was sent. A
 * warning is logged for the first failure in a row, and then for every twelfth, which is once a minute.
 *
 * @example
 * ```ts
 * const heartbeat = startHeartbeat({
 * 	proxyOrigin: 'http://nav-enonicxp-frontend-revalidator-proxy',
 * 	podIp: '10.6.1.17',
 * 	secret,
 * 	logger,
 * });
 * // Sends GET http://nav-enonicxp-frontend-revalidator-proxy/liveness?address=10.6.1.17 every 5 seconds
 *
 * heartbeat.isRegistered(); // true when the proxy has answered 200 to one of them in the last 10 seconds
 * heartbeat.stop();
 * ```
 */
export const startHeartbeat = ({
	proxyOrigin,
	podIp,
	secret,
	logger,
	onAccepted,
	fetch = globalThis.fetch,
	now = Date.now,
}: HeartbeatOptions): Heartbeat => {
	const url = new URL('/liveness', proxyOrigin);
	url.searchParams.set('address', podIp);

	let lastAcceptedAt = -Infinity;
	let failuresInARow = 0;

	const sendHeartbeat = async () => {
		try {
			// Aborted after 5 seconds, which is when the next heartbeat is sent
			const response = await fetch(url, { headers: { secret }, signal: AbortSignal.timeout(HEARTBEAT_INTERVAL) });
			if (!response.ok) throw new Error(`The proxy answered ${response.status}`);

			lastAcceptedAt = now();
			failuresInARow = 0;
			onAccepted?.();
		} catch (error) {
			failuresInARow += 1;
			if (failuresInARow % 12 === 1) {
				logger.warn('The revalidator proxy did not accept the heartbeat', { failuresInARow, reason: messageOf(error) });
			}
		}
	};

	void sendHeartbeat();
	const timer = setInterval(() => void sendHeartbeat(), HEARTBEAT_INTERVAL);

	return {
		isRegistered: () => now() - lastAcceptedAt < REGISTRATION_DURATION,
		stop: () => clearInterval(timer),
	};
};
