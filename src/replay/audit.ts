// The audit of a replay: what each run did with each page, and everything that it left out, with the reason.
//
// A run stores four kinds of lines:
//
// | `kind`        | When it is stored                                 | What it has                                   |
// | ------------- | ------------------------------------------------- | --------------------------------------------- |
// | `run-started` | Before the run asks XP for anything               | The settings of the run, as `settings`        |
// | `left-out`    | When something is left out, before the run goes   | The page, and what was left out and why: the  |
// |               | on                                                | fields of `LeftOut`                           |
// | `page`        | When the run is done with a page                  | The page, its `outcome`, and its counts       |
// | `run-ended`   | When the run has gone through its pages, or has   | The totals of the run, and `notStarted`. Also |
// |               | stopped                                           | `stopped`, when the run stopped before it had |
// |               |                                                   | gone through every page                       |
//
// The `outcome` of a page is `replayed` (the run replayed it to the end), `stopped` (the replay of the page stopped at
// an error, which is the `detail`, and a later run continues it) or `already-replayed` (an earlier run replayed it to
// the end, and this run did nothing for it).
//
// What the `what` and the `reason` of a `left-out` line mean:
//
// | `what` and `reason`             | What happened, and what the archive lacks because of it                        |
// | ------------------------------- | ------------------------------------------------------------------------------ |
// | `page` `not-listed`             | `contentIds` asked for the id, and XP lists no page with it. The archive lacks |
// |                                 | the page.                                                                      |
// | `page` `no-content`             | XP listed the page, and returned no content for it. The archive lacks the      |
// |                                 | page.                                                                          |
// | `version` `not-read`            | XP could not return the version. The archive lacks the page as it was while    |
// |                                 | the version was the published one.                                             |
// | `version` `no-content`          | XP listed the version, and returned nothing for it. The archive lacks the      |
// |                                 | same.                                                                          |
// | `version` `not-a-page`          | The version has no render props, or no public path on the site: the content    |
// |                                 | was a link or a redirect then. The archive lacks nothing that was a page.      |
// | `version` `never-public`        | The version was scheduled, and the page was unpublished, or its next version   |
// |                                 | was published, at or before the time it was scheduled for, which is `asOf`.    |
// |                                 | The archive lacks nothing that was on the site.                                |
// | `version` `not-public-yet`      | The version is scheduled for `asOf`, which had not come when the run asked XP  |
// |                                 | for the page. The archive lacks nothing that has been on the site.             |
// | `version` `next-version-saved`  | The next version of the page was saved before this version became the          |
// |                                 | published one, at `asOf`, or in the same second, and was published after that. |
// |                                 | As a rule the version was scheduled for `asOf`. XP makes a page for a time     |
// |                                 | from the version that was saved last at that time, so it can't return this     |
// |                                 | version as of a time at which it was the published one. The archive lacks the  |
// |                                 | page as it was from `asOf` until the next version was published.               |
// | `render` `not-rendered`         | XP or the frontend failed for the version as of `asOf`: the time of the        |
// |                                 | version, or a time that shared content which it uses changed. The archive      |
// |                                 | lacks the change to the page at that time.                                     |
// | `render` `no-content`           | XP returned nothing for the version as of `asOf`, a time that shared content   |
// |                                 | which it uses changed. The archive lacks the same.                             |
// | `render` `not-a-page`           | As of that time, the version has no render props or no public path. The        |
// |                                 | archive lacks the same.                                                        |
// | `render` `next-version-saved`   | Shared content that the version uses changed at `asOf`. The version was the    |
// |                                 | published one then, and the next version of the page was saved by then, or     |
// |                                 | later in that second, and was published after that. XP can't return this       |
// |                                 | version as of `asOf`. The archive lacks the change to the page at that time.   |
// |                                 | It has the change from the time the next version was published.                |
// | `shared-content` `not-read`     | XP could not list the versions of shared content, or could not return one      |
// |                                 | version of it. The archive lacks the changes to the page from the times that   |
// |                                 | content, or what it uses, changed.                                             |
// | `shared-content` `not-followed` | The times to render a version at could not be found. The archive lacks the     |
// |                                 | changes to the page from the times shared content changed while that version   |
// |                                 | was the published one.                                                         |
// | `file` `not-stored`             | A file that the page links to could not be fetched as it was at `asOf`, or     |
// |                                 | could not be stored. The archive lacks the file. The snapshot lists it.        |
//
// `not-read`, `not-rendered` and `not-followed` are only stored by a run with `skipFailedRenders`. Without it, the
// replay of the page stops there, and the page gets the outcome `stopped`.
//
// An answer from XP that lists a version of the page, or of shared content, without the time of its commit gets no
// `left-out` line. The replay of the page stops for it also with `skipFailedRenders`, and the error is the `detail` of
// the `page` line. For a file, the answer gives a `file` `not-stored` line, and the replay goes on. See
// `isMissingCommitTimeError()` in `xpClient.ts`.
import { appendFile, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { ReplayStorage } from './config.ts';

/** One line of the audit, as the replay gives it to `Audit.record()`. */
export type AuditLine = { kind: 'run-started' | 'left-out' | 'page' | 'run-ended'; [field: string]: unknown };

/**
 * Something that a run did not store, and why. The table at the top of this file has what each `what` and `reason`
 * means.
 *
 * @example
 * ```ts
 * {
 * 	what: 'render',
 * 	reason: 'not-rendered',
 * 	version: 'c74d032e-9935-4d4e-aea8-a53b3f7f372a',
 * 	asOf: '2023-04-26T10:11:12.000Z',
 * 	detail: "XP's content service answered 500 for baf59cae-…:no:c74d032e-…: Feilside - www.nav.no",
 * }
 * ```
 */
export type LeftOut =
	| { what: 'page'; reason: 'not-listed' | 'no-content' }
	| {
			what: 'version';
			reason: 'not-read' | 'no-content' | 'not-a-page' | 'never-public' | 'not-public-yet' | 'next-version-saved';
			/** The id of the version of the page in XP */
			version: string;
			/** The time of the version: when it became the published one, or the time it was scheduled for */
			asOf: string;
			/** What XP answered */
			detail?: string;
	  }
	| {
			what: 'render';
			reason: 'not-rendered' | 'no-content' | 'not-a-page' | 'next-version-saved';
			version: string;
			/** The time the version was to be rendered as of: its own time, or a time that shared content it uses changed */
			asOf: string;
			/** What XP or the frontend answered */
			detail?: string;
	  }
	| {
			what: 'shared-content';
			reason: 'not-read' | 'not-followed';
			/** The first version of the page that the replay met this for */
			version: string;
			/** The shared content, as `<content id>:<locale>`. Missing for `not-followed`. */
			content?: string;
			/** The id of the version of the shared content that XP could not return. Missing when XP could not list them. */
			contentVersion?: string;
			detail: string;
	  }
	| {
			what: 'file';
			reason: 'not-stored';
			/** The version of the page that was rendered when the file was first not stored */
			version: string;
			asOf: string;
			/** The URL of the file, as the page links to it */
			url: string;
			/** Why the file could not be fetched or stored */
			detail: string;
	  };

/** What `openAuditFile()` and `createOpenSearchAudit()` return. */
export type Audit = {
	/**
	 * Stores one line. The audit adds two fields to it: `run`, the time the run started, which is the same in every
	 * line of a run, and `at`, the time the line was stored.
	 *
	 * Rejects if the line can't be stored. The replay then stops what it was doing, so that it leaves nothing out
	 * without a line.
	 */
	record: (line: AuditLine) => Promise<void>;
};

// Ends the last line of a file, if a run that was killed had written only part of it. The next line must not be
// joined to it.
const endLastLine = async (file: string): Promise<void> => {
	const handle = await open(file, 'r');
	try {
		const { size } = await handle.stat();
		if (size === 0) return;
		const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
		if (buffer.toString() !== '\n') await appendFile(file, '\n');
	} finally {
		await handle.close();
	}
};

/**
 * Opens the file that a run stores its audit in, and makes it if it doesn't exist. Each line of the file is one line of
 * the audit, as JSON. A run adds its lines after the lines of the runs before it, and never changes a line.
 *
 * @example
 * ```ts
 * const audit = await openAuditFile('captures/replay-dev/replay-audit.jsonl');
 * await audit.record({ kind: 'page', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', outcome: 'replayed' });
 * // The file has one more line:
 * // {"kind":"page","key":"baf59cae-…:no","outcome":"replayed","run":"2026-12-03T14:00:00.000Z",
 * //  "at":"2026-12-03T14:00:07.512Z"}
 * ```
 *
 * @param options.now The clock. `() => new Date()` when not given.
 */
export const openAuditFile = async (
	file: string,
	{ now = () => new Date() }: { now?: () => Date } = {}
): Promise<Audit> => {
	await mkdir(dirname(file), { recursive: true });
	// Appending nothing makes the file, if there is none
	await appendFile(file, '');
	await endLastLine(file);

	const run = now().toISOString();
	return {
		record: async (line) => {
			await appendFile(file, `${JSON.stringify({ ...line, run, at: now().toISOString() })}\n`);
		},
	};
};

/**
 * The index with one document for each line of the audit. The id of a document is the `run` of the line, and the
 * number of the line in the run: `2026-12-03T14:00:00.000Z:1`.
 */
export const AUDIT_INDEX = 'ingestion-replay-audit-v1';

// The fields that OpenSearch indexes. The index is made with `dynamic: false`, as the indices of the sink are: any
// other field of a line, such as `detail` and the counts of a page, is stored with the line and can't be searched on.
const AUDIT_PROPERTIES = {
	kind: { type: 'keyword' },
	run: { type: 'date' },
	at: { type: 'date' },
	key: { type: 'keyword' },
	path: { type: 'keyword' },
	outcome: { type: 'keyword' },
	what: { type: 'keyword' },
	reason: { type: 'keyword' },
	version: { type: 'keyword' },
	asOf: { type: 'date' },
	url: { type: 'keyword' },
	content: { type: 'keyword' },
	leftOut: { type: 'integer' },
};

const errorSchema = z.object({ error: z.object({ type: z.string() }) });

/** The options of `createOpenSearchAudit()`. */
export type OpenSearchAuditOptions = {
	/** The URI of the OpenSearch instance. Nais sets it as `OPEN_SEARCH_URI`. */
	url: string;
	/** The username for basic authentication. Nais sets it as `OPEN_SEARCH_USERNAME`. */
	username: string;
	/** The password for basic authentication. Nais sets it as `OPEN_SEARCH_PASSWORD`. */
	password: string;
	/** The name of the index to store in: `AUDIT_INDEX`, with the prefix of the other indices of the run before it */
	index: string;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default 20_000
	 * How long to wait for OpenSearch to answer, in milliseconds
	 */
	timeout?: number;
	/** @default () => new Date() */
	now?: () => Date;
};

/**
 * Makes an audit that stores each line as a document in an index in OpenSearch, next to the indices that the sink
 * stores the snapshots in. It makes the index if it doesn't exist.
 *
 * A pod on Nais has no directory that is kept when the pod is replaced, so a run there stores its audit here. A line
 * is stored so that it is only stored if no document has its id: a line never replaces another line.
 *
 * @example
 * ```ts
 * const audit = await createOpenSearchAudit({
 * 	url: process.env.OPEN_SEARCH_URI,
 * 	username: process.env.OPEN_SEARCH_USERNAME,
 * 	password: process.env.OPEN_SEARCH_PASSWORD,
 * 	index: 'replay-test-ingestion-replay-audit-v1',
 * });
 * await audit.record({ kind: 'page', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', outcome: 'replayed' });
 * // PUT /replay-test-ingestion-replay-audit-v1/_create/2026-12-03T14%3A00%3A00.000Z%3A1
 * // {"kind":"page","key":"baf59cae-…:no","outcome":"replayed","run":"2026-12-03T14:00:00.000Z",
 * //  "at":"2026-12-03T14:00:07.512Z"}
 * ```
 *
 * @throws If OpenSearch can't be reached, or can't make the index
 */
export const createOpenSearchAudit = async ({
	url,
	username,
	password,
	index,
	fetch = globalThis.fetch,
	timeout = 20_000,
	now = () => new Date(),
}: OpenSearchAuditOptions): Promise<Audit> => {
	const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

	// Sends one PUT request to OpenSearch, and returns the status and the JSON of the answer. Throws if the status is
	// not 2xx and not one of `alsoAccept`.
	const put = async (
		path: string,
		body: unknown,
		alsoAccept: number[] = []
	): Promise<{ status: number; json: unknown }> => {
		const response = await fetch(new URL(path, url), {
			method: 'PUT',
			headers: { authorization, 'content-type': 'application/json' },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeout),
		});
		if (!response.ok && !alsoAccept.includes(response.status)) {
			throw new Error(`OpenSearch answered ${response.status} for PUT ${path}`);
		}
		return { status: response.status, json: await response.json() };
	};

	// OpenSearch answers 400 with the error type `resource_already_exists_exception` for an index that exists
	const { status, json } = await put(
		`/${index}`,
		{ mappings: { dynamic: false, properties: AUDIT_PROPERTIES } },
		[400]
	);
	if (status === 400) {
		const errorType = errorSchema.safeParse(json).data?.error.type;
		if (errorType !== 'resource_already_exists_exception') {
			throw new Error(`OpenSearch could not make the index ${index}: ${errorType ?? 'unknown error'}`);
		}
	}

	const run = now().toISOString();
	let lines = 0;
	return {
		record: async (line) => {
			// The number is taken before the request is sent, and is not used again when the request fails. Two lines
			// that are stored at the same time then get a number each. So does the line after a request that OpenSearch
			// stored and answered too late for: with the same number again, that line would be rejected.
			lines += 1;
			// `_create` stores the document only if no document has the id, and answers 409 if one has
			await put(`/${index}/_create/${encodeURIComponent(`${run}:${lines}`)}`, {
				...line,
				run,
				at: now().toISOString(),
			});
		},
	};
};

/** The name of the file that a run into a directory stores its audit in, in that directory. */
export const AUDIT_FILE_NAME = 'replay-audit.jsonl';

/**
 * Opens the audit of a run next to what the run stores: a file in the directory that it stores in, or an index in the
 * OpenSearch that it stores in, with the prefix that its other indices have.
 *
 * | `storage`                                      | Where the audit is stored                           |
 * | ---------------------------------------------- | --------------------------------------------------- |
 * | A directory                                    | The file `replay-audit.jsonl` in the directory      |
 * | OpenSearch, with the index prefix replay-test- | The index `replay-test-ingestion-replay-audit-v1`   |
 * | OpenSearch, with no index prefix               | The index `ingestion-replay-audit-v1`               |
 *
 * @example
 * ```ts
 * const { audit, storedIn } = await openAudit({ directory: 'captures/replay-dev' });
 * storedIn; // 'captures/replay-dev/replay-audit.jsonl'
 * ```
 *
 * @param options.fetch For the requests to OpenSearch. `globalThis.fetch` when not given.
 * @param options.now The clock. `() => new Date()` when not given.
 * @returns The audit, and the file or the index that it is stored in, as `storedIn`
 */
export const openAudit = async (
	storage: ReplayStorage,
	options: { fetch?: typeof globalThis.fetch; now?: () => Date } = {}
): Promise<{ audit: Audit; storedIn: string }> => {
	if ('directory' in storage) {
		const file = join(storage.directory, AUDIT_FILE_NAME);
		return { audit: await openAuditFile(file, options), storedIn: file };
	}
	const index = `${storage.indexPrefix ?? ''}${AUDIT_INDEX}`;
	return { audit: await createOpenSearchAudit({ ...storage.openSearch, index, ...options }), storedIn: index };
};
