import { logger } from '@navikt/navno-logger';
import { internal, traceRoutes } from '@navikt/navno-server';
import { Hono } from 'hono';
import { z } from 'zod';
import { metricsRegistry } from './metrics.ts';

export type AppOptions = {
	/** The secret that the revalidator proxy sends with every event, in the `secret` header */
	secret: string;
	/** Returns whether the pod is ready: whether the proxy has accepted a heartbeat from it in the last 10 seconds. */
	isReady: () => boolean;
	/** Callback for a paths event from XP. It is not awaited, so it must handle its own errors. */
	onPaths: (event: { paths: string[]; eventId?: string }) => void;
	/** Callback for a wipe-all event. It is not awaited, so it must handle its own errors. */
	onWipeAll: (event: { eventId?: string }) => void;
};

const pathsSchema = z.object({ paths: z.array(z.string()) });

/**
 * Makes the HTTP server of the app, without starting it.
 *
 * The revalidator proxy sends the two kinds of event to port 3000 of every pod that sends it a heartbeat, with the
 * secret in the `secret` header and the id of the event in the `eventid` header:
 *
 * - `POST /invalidate` with `{ "paths": ["/aap", "/dagpenger"] }` → `onPaths({ paths: ['/aap', '/dagpenger'], eventId })`
 * - `GET /invalidate/wipe-all` → `onWipeAll({ eventId })`
 *
 * Both are answered with 200 right away, before any page is captured. The proxy only logs an error when the response is
 * not 2xx, and doesn't send an event again. An event without the secret is answered with 401, and a paths event
 * without an array of strings in `paths` with 400.
 */
export const createApp = ({ secret, isReady, onPaths, onWipeAll }: AppOptions) => {
	const app = new Hono({ strict: false });
	app.use(traceRoutes());

	const eventRoutes = new Hono();

	eventRoutes.use(async (c, next) => {
		if (c.req.header('secret') !== secret) {
			logger.warn('An event without the right secret was answered with 401', { path: c.req.path });
			return c.text('Not authorized', 401);
		}
		return next();
	});

	// The proxy sends an empty `eventid` header for an event that has no id
	eventRoutes.post('/', async (c) => {
		const eventId = c.req.header('eventid') || undefined;
		const body = pathsSchema.safeParse(await c.req.json().catch(() => undefined));
		if (!body.success) {
			logger.error('A paths event had no array of paths', { eventId });
			return c.text('Body field "paths" is required and must be an array of strings', 400);
		}

		onPaths({ paths: body.data.paths, ...(eventId ? { eventId } : {}) });
		return c.text(`Received ${body.data.paths.length} paths`);
	});

	eventRoutes.get('/wipe-all', (c) => {
		const eventId = c.req.header('eventid') || undefined;
		onWipeAll(eventId ? { eventId } : {});
		return c.text('Received wipe-all');
	});

	app.route('/invalidate', eventRoutes);
	app.route('/internal', internal({ registry: metricsRegistry, ready: isReady }));

	app.onError((err, c) => {
		logger.error('Request failed', { method: c.req.method, path: c.req.path }, err);
		return c.text('Internal server error', 500);
	});

	return app;
};
