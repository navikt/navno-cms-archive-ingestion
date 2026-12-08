// The settings of the replay, read from environment variables. The replay doesn't use `src/env.ts`, which needs the
// variables of the app.
import { z } from 'zod';

// The four variables for storage on Nais
const NAIS_STORAGE_VARIABLES = [
	'OPEN_SEARCH_URI',
	'OPEN_SEARCH_USERNAME',
	'OPEN_SEARCH_PASSWORD',
	'BUCKET_NAME',
] as const;

/** Where the replay stores: in a directory, or in OpenSearch and a bucket. */
export type ReplayStorage =
	| { directory: string }
	| {
			openSearch: { url: string; username: string; password: string };
			bucketName: string;
			/** Written before the name of each index, so that a test run stores in indices of its own */
			indexPrefix?: string;
	  };

// A list in one variable, with commas between the values: `'no, en'` → `['no', 'en']`
const commaSeparated = z.string().transform((value) =>
	value
		.split(',')
		.map((item) => item.trim())
		.filter((item) => item !== '')
);

// A setting that is on or off: `'true'` → `true`, `'false'` → `false`
const onOrOff = (byDefault: 'true' | 'false') =>
	z
		.enum(['true', 'false'])
		.default(byDefault)
		.transform((value) => value === 'true');

const schema = z
	.object({
		// Enonic XP, such as https://www.nav.no, or https://www.dev.nav.no in dev
		XP_ORIGIN: z.url(),
		// The frontend's endpoint for rendering. It has no default, because the URL depends on where the replay runs.
		// On a machine on naisdevice it is the frontend's internal ingress, which in dev is
		// https://www.intern.dev.nav.no/render-from-props. In a pod it can be the frontend's name in the cluster, such as
		// http://nav-enonicxp-frontend-dev1/render-from-props
		RENDER_URL: z.url(),
		// The secret that XP and the frontend expect in the `secret` header
		SERVICE_SECRET: z.string().min(1),
		// The origin the pages have in public. The app has it as PUBLIC_ORIGIN, or as SITE_ORIGIN when the two are the
		// same, and the replay reads it the same way: its snapshots must have the URLs that the live ingester gives
		// the same pages.
		PUBLIC_ORIGIN: z.url().optional(),
		SITE_ORIGIN: z.url().optional(),
		// OpenSearch and the bucket, as Nais sets them for the app
		OPEN_SEARCH_URI: z.url().optional(),
		OPEN_SEARCH_USERNAME: z.string().min(1).optional(),
		OPEN_SEARCH_PASSWORD: z.string().min(1).optional(),
		BUCKET_NAME: z.string().min(1).optional(),
		// A directory to store in instead of OpenSearch and the bucket
		ARCHIVE_DIR: z.string().min(1).optional(),
		// Written before the name of each index in OpenSearch. OpenSearch allows lower case letters, digits, `-` and
		// `_` in the name of an index, and not `-` or `_` first.
		REPLAY_INDEX_PREFIX: z
			.string()
			.regex(/^[a-z0-9][a-z0-9_-]*$/)
			.optional(),
		// The layers to replay. Every layer when not set.
		REPLAY_LOCALES: commaSeparated.optional(),
		// Replay only the pages with these content ids
		REPLAY_CONTENT_IDS: commaSeparated.optional(),
		// Replay only this many pages
		REPLAY_MAX_PAGES: z.coerce.number().int().positive().optional(),
		// Whether a version is also rendered at each time that shared content it uses changed
		REPLAY_SHARED_CONTENT: onOrOff('true'),
		// Whether a version that can't be fetched or rendered is left out, so that the replay of its page goes on. An
		// answer from XP that lists a version without the time of its commit stops the replay of the page anyway.
		REPLAY_SKIP_FAILED_RENDERS: onOrOff('false'),
		// How many pages are replayed at the same time
		REPLAY_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
		// The locale of XP's default layer
		REPLAY_DEFAULT_LOCALE: z.string().min(1).default('no'),
		// The file that the replayed pages are recorded in
		REPLAY_PROGRESS_FILE: z.string().min(1).optional(),
	})
	.transform((values, context) => {
		const publicOrigin = values.PUBLIC_ORIGIN ?? values.SITE_ORIGIN;
		if (!publicOrigin) {
			context.addIssue({ code: 'custom', path: ['PUBLIC_ORIGIN'], message: 'Required when SITE_ORIGIN is not set' });
			return z.NEVER;
		}

		const {
			ARCHIVE_DIR: directory,
			OPEN_SEARCH_URI: url,
			OPEN_SEARCH_USERNAME: username,
			OPEN_SEARCH_PASSWORD: password,
			BUCKET_NAME: bucketName,
			REPLAY_INDEX_PREFIX: indexPrefix,
		} = values;
		let storage: ReplayStorage;
		if (directory) {
			storage = { directory };
		} else if (url && username && password && bucketName) {
			storage = { openSearch: { url, username, password }, bucketName, ...(indexPrefix ? { indexPrefix } : {}) };
		} else {
			for (const name of NAIS_STORAGE_VARIABLES.filter((variable) => !values[variable])) {
				context.addIssue({ code: 'custom', path: [name], message: 'Required when ARCHIVE_DIR is not set' });
			}
			return z.NEVER;
		}

		return {
			xpOrigin: values.XP_ORIGIN,
			renderUrl: values.RENDER_URL,
			secret: values.SERVICE_SECRET,
			publicOrigin,
			storage,
			defaultLocale: values.REPLAY_DEFAULT_LOCALE,
			followSharedContent: values.REPLAY_SHARED_CONTENT,
			skipFailedRenders: values.REPLAY_SKIP_FAILED_RENDERS,
			concurrency: values.REPLAY_CONCURRENCY,
			// A variable that is set to nothing gives an empty list, which is the same as a variable that is not set
			...(values.REPLAY_LOCALES?.length ? { locales: values.REPLAY_LOCALES } : {}),
			...(values.REPLAY_CONTENT_IDS?.length ? { contentIds: values.REPLAY_CONTENT_IDS } : {}),
			...(values.REPLAY_MAX_PAGES === undefined ? {} : { maxPages: values.REPLAY_MAX_PAGES }),
			...(values.REPLAY_PROGRESS_FILE ? { progressFile: values.REPLAY_PROGRESS_FILE } : {}),
		};
	});

/** The checked settings of the replay, as `parseReplayConfig()` returns them. */
export type ReplayConfig = z.infer<typeof schema>;

/**
 * Checks the environment variables of the replay, and returns its settings. Every other variable is left out. When
 * `ARCHIVE_DIR` is set, the replay stores in that directory, also when the four variables for Nais are set.
 *
 * @example
 * ```ts
 * parseReplayConfig({
 * 	XP_ORIGIN: 'https://www.dev.nav.no',
 * 	RENDER_URL: 'https://www.intern.dev.nav.no/render-from-props',
 * 	SERVICE_SECRET: 'hemmelig',
 * 	PUBLIC_ORIGIN: 'https://www.ekstern.dev.nav.no',
 * 	ARCHIVE_DIR: 'replay-dev',
 * 	REPLAY_LOCALES: 'no,en',
 * 	REPLAY_MAX_PAGES: '5',
 * });
 * // {
 * // 	xpOrigin: 'https://www.dev.nav.no',
 * // 	renderUrl: 'https://www.intern.dev.nav.no/render-from-props',
 * // 	secret: 'hemmelig',
 * // 	publicOrigin: 'https://www.ekstern.dev.nav.no',
 * // 	storage: { directory: 'replay-dev' },
 * // 	defaultLocale: 'no',
 * // 	followSharedContent: true,
 * // 	skipFailedRenders: false,
 * // 	concurrency: 1,
 * // 	locales: ['no', 'en'],
 * // 	maxPages: 5,
 * // }
 * ```
 *
 * @throws An error that lists each variable that is missing or invalid, without its value. Without `XP_ORIGIN` the
 *   message is `Invalid environment variables:\n✖ Invalid input: expected string, received undefined\n  → at XP_ORIGIN`.
 */
export const parseReplayConfig = (source: Record<string, string | undefined>): ReplayConfig => {
	const parsed = schema.safeParse(source);

	if (!parsed.success) {
		throw new Error(`Invalid environment variables:\n${z.prettifyError(parsed.error)}`);
	}

	return parsed.data;
};
