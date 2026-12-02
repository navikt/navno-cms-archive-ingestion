import {
	createIngester,
	createMemorySink,
	createSiteSource,
	type IngesterOptions,
	type Logger,
} from '../../src/ingest.ts';
import { document } from '../parser/page.ts';

/** What a fake URL responds with. The status is 200 and the content type `text/html` when they aren't given. */
export type Answer = { status?: number; body?: string | Uint8Array; headers?: Record<string, string> };

/** The answer of one URL, or a function that makes the answer for each request to it. */
export type Route = Answer | ((url: string, init?: RequestInit) => Answer | Promise<Answer>);

/** One request that was made with a fake `fetch`. */
export type Call = { url: string; init?: RequestInit };

/**
 * Makes a `fetch` that answers from a table of URLs instead of the network, and records every request.
 *
 * A URL that isn't in the table answers 404. The table can be changed between requests, the way a site changes
 * between two captures.
 *
 * @example
 * ```ts
 * const { fetch, calls, requestsTo } = fakeFetch({ 'https://www.nav.no/aap': { body: '<p>Hei</p>' } });
 *
 * await fetch('https://www.nav.no/aap'); // 200, with the body '<p>Hei</p>'
 * await fetch('https://www.nav.no/annet'); // 404
 * calls.length; // 2
 * requestsTo('https://www.nav.no/aap'); // 1: how many requests were made to that URL
 * ```
 */
export const fakeFetch = (routes: Record<string, Route>) => {
	const calls: Call[] = [];

	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		calls.push({ url, ...(init ? { init } : {}) });

		const route = routes[url];
		const answer = typeof route === 'function' ? await route(url, init) : route;
		if (!answer) return new Response('Fant ikke siden', { status: 404, headers: { 'content-type': 'text/html' } });

		return new Response(answer.body ?? '', {
			status: answer.status ?? 200,
			headers: answer.headers ?? { 'content-type': 'text/html; charset=utf-8' },
		});
	};

	return { fetch, calls, requestsTo: (url: string) => calls.filter((call) => call.url === url).length };
};

export const SITE = 'https://www.nav.no';
export const CONTENT = 'aaaaaaaa-1111-2222-3333-444444444444';

/**
 * The answer for a page as the frontend serves it: a whole document with `content` in its content root, and the meta
 * tags for the content id and the layer.
 *
 * @example
 * `page('<p>Hei</p>', { layer: 'nn' })` → `{ body: '<!DOCTYPE html>…<meta name="contentLayer" content="nn">…<p>Hei</p>…' }`
 */
export const page = (content: string, { id = CONTENT, layer = 'no' } = {}): Answer => ({
	body: document(content, {
		head: `<meta name="contentId" content="${id}"><meta name="contentLayer" content="${layer}">`,
	}),
});

/**
 * Makes a logger that keeps what is logged in `lines`, so that a test can check it.
 *
 * @example
 * `logger.warn('Could not store a file', { file: 'a.pdf' })`
 * adds `{ level: 'warn', message: 'Could not store a file', details: [{ file: 'a.pdf' }] }` to `lines`
 */
export const recordingLogger = () => {
	const lines: { level: string; message: string; details: unknown[] }[] = [];
	const at =
		(level: string) =>
		(message: string, ...details: unknown[]) => {
			lines.push({ level, message, details });
		};
	const logger: Logger = { info: at('info'), warn: at('warn'), error: at('error') };
	return { logger, lines };
};

/**
 * Makes an ingester for a fake site, with everything a test needs to control it and to see what it did:
 *
 * - The site is a table of URLs and their answers (see `fakeFetch()`).
 * - The sink is a memory sink.
 * - The clock starts at 2026-11-27T10:00:00Z and moves one second forward each time it is read, so the first capture
 *   is at 10:00:01.
 * - Nothing waits: each call to `sleep` is recorded in `waits` and returns at once.
 *
 * @example
 * ```ts
 * const { ingester, sink, serve } = site({ 'https://www.nav.no/aap': page('<p>Hei</p>') });
 *
 * await ingester.capture({ path: '/aap' }); // stored
 * serve('/aap', page('<p>Hei igjen</p>'));
 * await ingester.capture({ path: '/aap' }); // stored again, because the content changed
 * sink.snapshots.length; // 2
 * ```
 *
 * @param routes The URLs of the site and their answers
 * @param options Options for `createIngester()` that replace the ones above
 */
export const site = (routes: Record<string, Route>, options: Partial<IngesterOptions> = {}) => {
	const table: Record<string, Route> = { ...routes };
	const web = fakeFetch(table);
	const sink = createMemorySink();
	const waits: number[] = [];
	const { logger, lines } = recordingLogger();
	let time = Date.parse('2026-11-27T10:00:00.000Z');

	const ingester = createIngester({
		source: createSiteSource({ origin: SITE, fetch: web.fetch }),
		sink,
		fetch: web.fetch,
		logger,
		now: () => new Date((time += 1000)),
		sleep: async (milliseconds) => {
			waits.push(milliseconds);
		},
		...options,
	});

	return {
		ingester,
		sink,
		waits,
		lines,
		...web,
		/** Changes what a path of the site answers from now on. Without a route, the path answers 404. */
		serve: (path: string, route: Route | undefined) => {
			if (route) table[SITE + path] = route;
			else delete table[SITE + path];
		},
	};
};
