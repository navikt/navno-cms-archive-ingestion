// What xpSource.ts and xpTargets.ts share: the options for reaching Enonic XP, and how its archive services are called.

/** How to reach Enonic XP. `createXpSource()` and `fetchXpTargets()` both take these options. */
export type XpOptions = {
	/** The origin of Enonic XP, such as `https://www.nav.no` */
	origin: string;
	/** The value XP and the frontend expect in the `secret` header */
	secret: string;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default 30_000
	 * How long to wait for a response, in milliseconds
	 */
	timeout?: number;
};

/** How long `callService()` and `createXpSource()` wait for a response when `timeout` isn't given, in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 30_000;

// The path of the services that nav-enonicxp has for the archive. They all require the same secret.
const ARCHIVE_SERVICES_PATH = '/_/service/no.nav.navno/externalArchive/';

/**
 * Returns a value from a parsed JSON response if it is an object, so that its fields can be read. Returns undefined if
 * it is an array, null or anything else.
 *
 * @example
 * `asObject({ a: 1 })` → `{ a: 1 }`
 * `asObject([1])` → `undefined`
 */
export const asObject = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * Calls one of the archive services in XP, and returns the response as it is.
 *
 * @example
 * `callService(xp, 'content', { id: 'baf59cae', locale: 'no', versionId: undefined })` requests
 * `<origin>/_/service/no.nav.navno/externalArchive/content?id=baf59cae&locale=no` with the `secret` header
 *
 * @param params The query parameters. A parameter that is undefined is left out.
 */
export const callService = async (
	{ origin, secret, fetch = globalThis.fetch, timeout = DEFAULT_TIMEOUT_MS }: XpOptions,
	service: string,
	params: Record<string, string | undefined>
): Promise<Response> => {
	const url = new URL(ARCHIVE_SERVICES_PATH + service, origin);
	for (const [name, value] of Object.entries(params)) {
		if (value !== undefined) url.searchParams.set(name, value);
	}
	return fetch(url, { headers: { secret }, signal: AbortSignal.timeout(timeout) });
};
