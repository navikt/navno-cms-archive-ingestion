import { logger } from '@navikt/navno-logger';
import { z } from 'zod';

// The four variables for storage on Nais
const NAIS_STORAGE_VARIABLES = [
	'OPEN_SEARCH_URI',
	'OPEN_SEARCH_USERNAME',
	'OPEN_SEARCH_PASSWORD',
	'BUCKET_NAME',
] as const;

/** Where the app stores: in a directory, or in OpenSearch and a bucket. */
export type Storage =
	| { directory: string }
	| { openSearch: { url: string; username: string; password: string }; bucketName: string };

const schema = z
	.object({
		// The revalidator proxy always calls port 3000 of a pod. Another port is only for running the app locally,
		// next to something else on 3000.
		PORT: z.coerce.number().int().positive().default(3000),
		// The IP address of the pod, which the proxy sends the events to. .nais/config.yml reads it from status.podIP.
		POD_IP: z.string().min(1),
		// The revalidator proxy, such as http://nav-enonicxp-frontend-revalidator-proxy
		REVALIDATOR_PROXY_ORIGIN: z.url(),
		// The secret that XP, the proxy and the pods share. It is sent with every heartbeat, and every event has it.
		SERVICE_SECRET: z.string().min(1),
		// Where the pages and the sitemap are fetched from: https://www.nav.no, or the frontend inside the cluster,
		// such as http://nav-enonicxp-frontend-dev1
		SITE_ORIGIN: z.url(),
		// The origin the pages have in public. Only needed when SITE_ORIGIN is inside the cluster.
		PUBLIC_ORIGIN: z.url().optional(),
		// How long a sweep waits before each capture, in milliseconds
		SWEEP_DELAY_MS: z.coerce.number().int().min(0).default(250),
		// How long to wait after an event before its pages are fetched, in milliseconds. The frontend gets the same
		// event at the same time, and needs the time to drop its cached copies of the pages.
		INVALIDATION_DELAY_MS: z.coerce.number().int().min(0).default(5000),
		// OpenSearch. Nais sets these three for `openSearch` in .nais/config.yml.
		OPEN_SEARCH_URI: z.url().optional(),
		OPEN_SEARCH_USERNAME: z.string().min(1).optional(),
		OPEN_SEARCH_PASSWORD: z.string().min(1).optional(),
		// The bucket in `gcp.buckets` in .nais/config.yml
		BUCKET_NAME: z.string().min(1).optional(),
		// A directory to store in instead of OpenSearch and the bucket, for running the app locally
		ARCHIVE_DIR: z.string().min(1).optional(),
	})
	// Storage is either a directory, or OpenSearch and the bucket. The result has it as `storage`:
	// `{ ARCHIVE_DIR: 'captures' }` → `{ storage: { directory: 'captures' } }`
	// the four variables for Nais → `{ storage: { openSearch: { url, username, password }, bucketName } }`
	.transform((values, context) => {
		const {
			ARCHIVE_DIR: directory,
			OPEN_SEARCH_URI: url,
			OPEN_SEARCH_USERNAME: username,
			OPEN_SEARCH_PASSWORD: password,
			BUCKET_NAME: bucketName,
			...rest
		} = values;
		const directoryStorage: Storage | undefined = directory ? { directory } : undefined;
		if (directoryStorage) return { ...rest, storage: directoryStorage };

		if (!url || !username || !password || !bucketName) {
			for (const name of NAIS_STORAGE_VARIABLES.filter((variable) => !values[variable])) {
				context.addIssue({ code: 'custom', path: [name], message: 'Required when ARCHIVE_DIR is not set' });
			}
			return z.NEVER;
		}
		const naisStorage: Storage = { openSearch: { url, username, password }, bucketName };
		return { ...rest, storage: naisStorage };
	});

/** The checked environment variables, as `parseEnv()` returns them. */
export type Env = z.infer<typeof schema>;

/**
 * Checks the environment variables, and returns the ones the app uses: numbers as numbers, and where to store as
 * `storage`. Every other variable is left out. When `ARCHIVE_DIR` is set, the app stores in that directory, also when
 * the four variables for Nais are set.
 *
 * @example
 * ```ts
 * parseEnv({
 * 	POD_IP: '10.6.1.17',
 * 	REVALIDATOR_PROXY_ORIGIN: 'http://nav-enonicxp-frontend-revalidator-proxy',
 * 	SERVICE_SECRET: 'hemmelig',
 * 	SITE_ORIGIN: 'https://www.nav.no',
 * 	ARCHIVE_DIR: 'captures',
 * 	PATH: '/usr/bin',
 * });
 * // {
 * // 	PORT: 3000,
 * // 	POD_IP: '10.6.1.17',
 * // 	REVALIDATOR_PROXY_ORIGIN: 'http://nav-enonicxp-frontend-revalidator-proxy',
 * // 	SERVICE_SECRET: 'hemmelig',
 * // 	SITE_ORIGIN: 'https://www.nav.no',
 * // 	SWEEP_DELAY_MS: 250,
 * // 	INVALIDATION_DELAY_MS: 5000,
 * // 	storage: { directory: 'captures' },
 * // }
 * ```
 *
 * @throws An error that lists each variable that is missing or invalid, without its value. Without `POD_IP` the
 *   message is `Invalid environment variables:\n✖ Invalid input: expected string, received undefined\n  → at POD_IP`.
 */
export const parseEnv = (source: Record<string, string | undefined>): Env => {
	const parsed = schema.safeParse(source);

	if (!parsed.success) {
		throw new Error(`Invalid environment variables:\n${z.prettifyError(parsed.error)}`);
	}

	return parsed.data;
};

const readEnv = () => {
	try {
		return parseEnv(process.env);
	} catch (e) {
		// main.ts imports this file, so this runs before any code in main.ts. The error is logged and the process exits
		// here. If it were thrown, Node would print it as plain text and not as a log line.
		logger.error('Server failed to start', e);
		return process.exit(1);
	}
};

/**
 * The environment variables of this process, checked when this module loads. A pod with a missing or invalid variable
 * logs the error and exits here, before it sends a heartbeat.
 */
export const env = readEnv();
