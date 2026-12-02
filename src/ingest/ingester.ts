// The ingester: captures pages, and stores a snapshot of a page when its content has changed.
import { setTimeout as sleepFor } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import PQueue from 'p-queue';
import pRetry from 'p-retry';
import { parsePage, type DataFile, type ParsedPage } from '../parser.ts';
import { createFileFetcher, type DownloadedFile } from './fileFetcher.ts';
import { createLinkedFileStorer } from './linkedFiles.ts';
import { messageOf, SILENT_LOGGER, type Logger } from './logger.ts';
import type { Scope } from './scope.ts';
import type { Cause, PageSnapshot, Sink, SnapshotSummary } from './sink.ts';
import {
	isSitePath,
	targetName,
	type FetchedGone,
	type FetchedPage,
	type FetchedRedirect,
	type Source,
	type Target,
} from './source.ts';

/**
 * The result of capturing one target.
 *
 * @example
 * ```ts
 * { result: 'stored', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', status: 'page', filesStored: 2, filesMissing: 0 }
 * { result: 'unchanged', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', filesStored: 0, filesMissing: 0 }
 * { result: 'skipped', reason: 'out-of-scope' }
 * { result: 'failed', error: 'https://www.nav.no/aap answered 500' }
 * ```
 */
export type Outcome =
	/**
	 * A new snapshot was stored. Either the archive had no snapshot of the page, or the page differs from its latest
	 * snapshot: the content changed, the page is gone, its URL redirects (or redirects to another URL than before), or
	 * the page exists again after it was gone or redirected.
	 *
	 * `status` is the kind of snapshot that was stored. `filesStored` is how many files were stored with it.
	 * `filesMissing` is how many of the files it links to could not be fetched or stored.
	 */
	| { result: 'stored'; key: string; status: 'page' | 'gone' | 'redirect'; filesStored: number; filesMissing: number }
	/**
	 * The page matched its latest snapshot, so no snapshot was stored. `filesStored` is how many files were stored
	 * anyway, because the archive didn't have them yet.
	 */
	| { result: 'unchanged'; key: string; filesStored: number; filesMissing: number }
	/**
	 * Nothing was captured.
	 *
	 * - `out-of-scope`: the scope excluded the target or the page
	 * - `not-a-page`: the target exists, but the frontend doesn't render it as a page
	 * - `never-seen`: the target answers 404 or 410, or redirects, and the sink has no page for it. With the OpenSearch
	 *   sink that includes the old URL of a page that has moved, because that sink finds a page only by the URL it was
	 *   last seen at.
	 * - `moved`: the URL answers 404 or 410, or redirects, and the page the sink has for it has since been seen at
	 *   another URL. The memory sink gives this for the old URL of a page that has moved. The directory sink does too,
	 *   until the process is restarted.
	 */
	| { result: 'skipped'; reason: 'out-of-scope' | 'not-a-page' | 'never-seen' | 'moved' }
	/** Every attempt failed. `error` is the message of the last error. */
	| { result: 'failed'; error: string };

/**
 * Totals for a number of captures: how many ended with each result, how many files were stored, and how many files
 * could not be fetched or stored.
 */
export type Report = {
	stored: number;
	unchanged: number;
	skipped: number;
	failed: number;
	filesStored: number;
	filesMissing: number;
};

/**
 * A cache invalidation event, as the revalidator proxy sends it to the frontend: the `paths` from the body of the
 * request, and the value of its `eventid` header.
 */
export type InvalidationEvent = { paths: string[]; eventId?: string };

/** A publish event from XP: the parameters of the request XP sends to the archive when content is published. */
export type PublishEvent = { id: string; locale: string; versionId?: string };

/** The options of `createIngester()`. */
export type IngesterOptions = {
	/** Where pages are fetched from */
	source: Source;
	/** Where snapshots and files are stored */
	sink: Sink;
	/**
	 * @default everything is captured
	 * Limits what is captured
	 */
	scope?: Scope;
	/**
	 * @default files in XP, and files on the same host as the page
	 * Decides which of the files a page links to are downloaded and stored. Every file is listed in the snapshot,
	 * whether it is stored or not.
	 */
	shouldStoreFile?: (file: DataFile, page: ParsedPage) => boolean;
	/**
	 * @default none
	 * Lists every target there is. A full sweep captures them: `requestFullSweep()`, `resumeFullSweep()` and
	 * `captureAllTargets()` need it. Usually `() => fetchSitemapTargets({ url })`.
	 */
	listAllTargets?: () => Promise<Iterable<Target>> | Iterable<Target>;
	/**
	 * @default globalThis.fetch
	 * Used to fetch the files that pages link to. The source has its own `fetch` option.
	 */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default createFileFetcher({ fetch })
	 * Downloads a file that a page links to
	 */
	fetchFile?: (url: string) => Promise<DownloadedFile>;
	/**
	 * @default 2
	 * How many more times a capture is attempted after the source or the sink has failed. The ingester waits 1 second
	 * before the second attempt and 4 seconds before the third. A `TypeError` that is not a network error is a mistake
	 * in the code, and is not attempted again.
	 */
	retries?: number;
	/**
	 * @default 5_000
	 * How long to wait after an invalidation event before fetching the pages, in milliseconds. The frontend gets the
	 * same event at the same time. A page that is fetched before the frontend has dropped its cached copy is still the
	 * old page.
	 */
	invalidationDelay?: number;
	/**
	 * @default 0
	 * How long a sweep waits before each of its captures, in milliseconds. It limits the load that a sweep puts on the
	 * site. A capture for an event doesn't wait.
	 */
	sweepDelay?: number;
	/** @default nothing is logged */
	logger?: Logger;
	/** @default () => new Date() */
	now?: () => Date;
	/**
	 * @default setTimeout from node:timers/promises
	 * Waits `invalidationDelay` and `sweepDelay`. Tests replace it to avoid waiting. The waits between the attempts of
	 * a capture don't use it: p-retry does those with the global `setTimeout`.
	 */
	sleep?: (milliseconds: number) => Promise<unknown>;
	/** Called once for each capture, with its outcome, its target and why it was made. For metrics and progress output. */
	onOutcome?: (outcome: Outcome, target: Target, cause: Cause) => void;
	/**
	 * Called once when a full sweep is completed: when it has attempted a capture of every page that had not been
	 * checked since it was requested. It gets the totals of those captures. For metrics.
	 *
	 * It is not called for a full sweep that had no page to capture, that was stopped, or that failed. So
	 * `resumeFullSweep()` doesn't call it when every page was already checked, or when no full sweep was ever requested.
	 */
	onFullSweepCompleted?: (report: Report) => void;
};

/** What `createIngester()` returns. */
export type Ingester = {
	/**
	 * Captures one target.
	 *
	 * Captures run one at a time, in the order they were requested. A capture that fails doesn't reject the promise: the
	 * failure is reported as the outcome `failed`. The only errors that come out of `capture()` are the ones that
	 * `scope.includeTarget` or `onOutcome` throws. An error that `scope.includePage` throws gives the outcome `failed`.
	 *
	 * @example
	 * ```ts
	 * await ingester.capture({ path: '/aap' });
	 * // { result: 'stored', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', status: 'page', filesStored: 0, filesMissing: 0 }
	 * ```
	 *
	 * @param cause Why the capture is made. It is stored with the snapshot. `'manual'` when not given.
	 */
	capture: (target: Target, cause?: Cause) => Promise<Outcome>;
	/**
	 * Captures every target in a list, one at a time, and resolves with the totals when all of them are done. It waits
	 * `sweepDelay` before each capture.
	 *
	 * It takes any list of targets: the CLI calls it with the cause `'manual'` for the URLs it is given. To check every
	 * page of the site every night, use `requestFullSweep()`. A full sweep that is stopped before it is done can be
	 * continued. A `sweep()` can't.
	 *
	 * @example
	 * ```ts
	 * await ingester.sweep([{ path: '/aap' }, { path: '/dagpenger' }]);
	 * // { stored: 1, unchanged: 1, skipped: 0, failed: 0, filesStored: 0, filesMissing: 0 }
	 * ```
	 *
	 * @param cause Why the captures are made. `'sweep'` when not given.
	 */
	sweep: (targets: Iterable<Target> | AsyncIterable<Target>, cause?: Cause) => Promise<Report>;
	/**
	 * Starts a full sweep: records in the sink that every page must be checked again from now, and then checks them.
	 * Run it every night, to find the changes that no event reported.
	 *
	 * A full sweep captures two lists:
	 *
	 * - every target that `listAllTargets` returns
	 * - every page whose latest snapshot is a `page` snapshot, and whose path `listAllTargets` no longer returns. Such
	 *   a page is usually unpublished. The site then answers 404 for it, and the capture stores a `gone` snapshot.
	 *
	 * A page that was checked after the sweep was requested is left out. A full sweep that is stopped before it is done
	 * therefore continues with the pages that are left when `resumeFullSweep()` is called, in the same process or in a
	 * new one.
	 *
	 * Only one full sweep runs at a time. If this is called while one runs, the call is ignored: nothing is stored, and
	 * the promise resolves with the totals of the running sweep. The pages that the running sweep has already checked
	 * are then not checked again until the next full sweep. A call after `stopSweeps()` is ignored too.
	 *
	 * @example
	 * ```ts
	 * // `listAllTargets` returns 15 226 paths. 12 of the pages have changed since they were last captured.
	 * await ingester.requestFullSweep();
	 * // { stored: 12, unchanged: 15214, skipped: 0, failed: 0, filesStored: 4, filesMissing: 0 }
	 * ```
	 *
	 * @throws If the ingester has no `listAllTargets`, or if `listAllTargets` or the sink fails on every attempt
	 */
	requestFullSweep: () => Promise<Report>;
	/**
	 * Continues the full sweep that was last requested: captures the pages that have not been checked since the
	 * request. Call it when the process starts. It captures nothing if no full sweep was ever requested.
	 *
	 * @example
	 * ```ts
	 * // A full sweep was requested at 02:00. The process was replaced at 02:20, when 5 000 of the 15 226 pages had
	 * // been checked. In the new process:
	 * await ingester.resumeFullSweep(); // captures the other 10 226 pages
	 * ```
	 *
	 * @throws If a full sweep was requested and the ingester has no `listAllTargets`, or if `listAllTargets` or the
	 *   sink fails on every attempt
	 */
	resumeFullSweep: () => Promise<Report>;
	/**
	 * Stops every sweep: after this call, `sweep()` and a full sweep start no new capture, and a request for a full
	 * sweep is ignored. A capture that is running finishes, and captures for events still run. Call it when the process
	 * gets SIGTERM.
	 */
	stopSweeps: () => void;
	/**
	 * Handles a cache invalidation event: waits `invalidationDelay`, and then captures the page at each path in the
	 * event, one at a time. A value in `paths` that is not a path, such as `https://example.com/aap`, is left out and
	 * logged in a warning.
	 *
	 * nav-enonicxp sends this event to the frontend through the revalidator proxy on every publish, unpublish and
	 * scheduled publish. Its paths are all the pages that the change affects. For a change to a fragment, that is every
	 * page that uses the fragment.
	 *
	 * An event that arrives twice is handled twice. The second time costs one request to the site for each path and
	 * stores nothing, because no page has changed.
	 *
	 * @example
	 * ```ts
	 * // The revalidator proxy calls POST /invalidate with { paths } in the body and an `eventid` header
	 * await ingester.captureInvalidated({ paths: ['/aap', '/dagpenger'], eventId: 'abc-123' });
	 * // { stored: 1, unchanged: 1, skipped: 0, failed: 0, filesStored: 0, filesMissing: 0 }
	 * ```
	 */
	captureInvalidated: (event: InvalidationEvent) => Promise<Report>;
	/**
	 * Handles a "wipe all" event: waits `invalidationDelay`, and then starts a full sweep, as `requestFullSweep()` does.
	 *
	 * XP sends this event instead of a list of paths when a change affects more than 300 pages, and when its search for
	 * the affected pages fails. Without `listAllTargets`, a warning is logged and nothing is captured.
	 *
	 * @example
	 * ```ts
	 * // The revalidator proxy calls GET /invalidate/wipe-all with an `eventid` header
	 * await ingester.captureAllTargets({ eventId: 'abc-124' });
	 * ```
	 */
	captureAllTargets: (event?: { eventId?: string }) => Promise<Report>;
	/**
	 * Handles a publish event from XP: captures the content that was published. The source must be one that fetches by
	 * content id, such as `createXpSource()`.
	 *
	 * @example
	 * ```ts
	 * await ingester.capturePublished({ id: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no', versionId: '0a1b2c' });
	 * // { result: 'stored', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', status: 'page', filesStored: 0, filesMissing: 0 }
	 * ```
	 */
	capturePublished: (event: PublishEvent) => Promise<Outcome>;
	/**
	 * Resolves when no capture is waiting or running, and no sweep or event is still being handled. An event that is
	 * waiting for `invalidationDelay` is still being handled.
	 *
	 * After `stopSweeps()` it doesn't wait for the sweeps: it resolves when the capture that is running is done and the
	 * pages of every paths event are captured.
	 */
	idle: () => Promise<void>;
	/** Returns the totals for every capture this ingester has made so far. */
	report: () => Report;
};

const emptyReport = (): Report => ({
	stored: 0,
	unchanged: 0,
	skipped: 0,
	failed: 0,
	filesStored: 0,
	filesMissing: 0,
});

const addToReport = (report: Report, outcome: Outcome) => {
	report[outcome.result] += 1;
	if (outcome.result === 'stored' || outcome.result === 'unchanged') {
		report.filesStored += outcome.filesStored;
		report.filesMissing += outcome.filesMissing;
	}
};

// Returns the key of a page that has a content id. The layer of content in XP is the same as its locale.
//
// `contentKey('baf59cae', 'no')` → `'baf59cae:no'`
// `contentKey('baf59cae', undefined)` → `'baf59cae'`
const contentKey = (contentId: string, layer: string | undefined) => (layer ? `${contentId}:${layer}` : contentId);

// Returns the path and the query string of a URL, or undefined for a string that is not a URL.
//
// `pathOf('https://www.nav.no/aap')` → `'/aap'`
// `pathOf('https://www.nav.no/sok?ord=aap')` → `'/sok?ord=aap'`
const pathOf = (url: string): string | undefined => {
	const parsed = URL.parse(url);
	return parsed ? parsed.pathname + parsed.search : undefined;
};

/**
 * Returns the key that identifies a page through all its snapshots.
 *
 * It is made from the content id and the layer, so that a page keeps its history when it moves to another URL. A page
 * without a content id gets a key made from its path and its query string instead.
 *
 * @example
 * Content id `baf59cae-6de9-48fb-b8fb-4d873a275112` in the layer `no` → `'baf59cae-6de9-48fb-b8fb-4d873a275112:no'`
 *
 * No content id, fetched at `https://www.nav.no/aap` → `'path:/aap'`
 *
 * No content id, fetched at `https://www.nav.no/sok?ord=aap` → `'path:/sok?ord=aap'`
 */
const pageKeyOf = (fetched: FetchedPage, page: ParsedPage): string => {
	// The content id and the layer from XP (in `fetched.contentInfo`) are used when the source has them. The ones in
	// the meta tags of the page are used otherwise.
	const contentId = fetched.contentInfo?.contentId ?? page.meta.contentId;
	const layer = fetched.contentInfo?.layer ?? page.meta.layer;
	if (contentId) return contentKey(contentId, layer);

	// The query string is part of the key: `/sok?ord=aap` and `/sok?ord=dagpenger` are two pages
	const { pathname, search } = new URL(fetched.url);
	return `path:${pathname}${search}`;
};

// Throws if the latest snapshot of a page was captured after this capture started. That happens only when another
// process stored a snapshot while this capture waited for the site. The page that was fetched here may then be
// older than that snapshot, and would be stored as the newer one. The capture is attempted again, and fetches the
// page again.
//
// Example: this capture started at 10:00:00 and got the page as it was before a change. Another pod started at
// 10:00:01, got the page after the change, and stored it as snapshot 6. Without this check, the page from before
// the change would be stored as snapshot 7.
const failIfCapturedBefore = (latest: SnapshotSummary | undefined, capturedAt: string, key: string) => {
	if (latest && latest.capturedAt > capturedAt) {
		throw new Error(`Another process stored a snapshot of ${key} after this capture of it had started`);
	}
};

// Adds the promise of an event or a sweep to one of the two sets, and removes it when it has resolved or rejected.
// Returns the same promise.
const trackUntilDone = <T>(unfinished: Set<Promise<unknown>>, eventOrSweep: Promise<T>): Promise<T> => {
	unfinished.add(eventOrSweep);
	const remove = () => unfinished.delete(eventOrSweep);
	eventOrSweep.then(remove, remove);
	return eventOrSweep;
};

/**
 * Makes an ingester. An ingester captures pages: it fetches a page, checks whether its content has changed, and
 * stores a new snapshot if it has.
 *
 * A capture goes like this:
 *
 * 1. The source fetches the page.
 * 2. `parsePage()` parses it, which also gives the hash of its content.
 * 3. The files that the page links to are downloaded and stored, unless the archive has them.
 * 4. The hash is compared with the hash of the latest snapshot of the page in the sink.
 * 5. If the hashes differ, a new snapshot is stored. If they are the same, no snapshot is stored, and
 *    `sink.confirmUnchanged()` is called with the time and the URL of the fetch.
 *
 * Capturing a page that hasn't changed stores no snapshot. It costs one request to the site with
 * `createSiteSource()`, and two with `createXpSource()`: one to XP and one to the frontend. The sink is read once and
 * written once, and read once more for each file the page links to. The same page can therefore be captured as often
 * as there is a reason to: on every event, and in a nightly sweep that finds the changes no event reported.
 *
 * Captures run one at a time. The ingester keeps no data about the pages in memory between captures: in each capture
 * it reads the latest snapshot of the page from the sink. The time a full sweep was requested is stored in the sink
 * too, so a full sweep continues after the process is replaced.
 *
 * @example
 * ```ts
 * const ingester = createIngester({
 * 	source: createSiteSource({ origin: 'https://www.nav.no' }),
 * 	sink: await createDirectorySink({ dir: 'captures' }),
 * });
 *
 * await ingester.capture({ path: '/aap' });
 * // { result: 'stored', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', status: 'page', filesStored: 0, filesMissing: 0 }
 *
 * await ingester.capture({ path: '/aap' });
 * // { result: 'unchanged', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', filesStored: 0, filesMissing: 0 }
 * ```
 */
export const createIngester = ({
	source,
	sink,
	scope = {},
	shouldStoreFile,
	listAllTargets,
	fetch = globalThis.fetch,
	fetchFile = createFileFetcher({ fetch }),
	retries = 2,
	invalidationDelay = 5_000,
	sweepDelay = 0,
	logger = SILENT_LOGGER,
	now = () => new Date(),
	sleep = (milliseconds) => sleepFor(milliseconds),
	onOutcome,
	onFullSweepCompleted,
}: IngesterOptions): Ingester => {
	// Runs one capture at a time, in the order they were added. Two captures therefore never compare and store for the
	// same page at the same time, and never download the same file at the same time. When two processes capture the
	// same page, the sink rejects the snapshot of the one that stores last (see `Sink.putSnapshot`).
	const queue = new PQueue({ concurrency: 1 });
	const totals = emptyReport();
	const storeLinkedFiles = createLinkedFileStorer({ sink, fetchFile, shouldStoreFile, logger });

	// Returns the key of the page that was at a target, for a target that is now gone or redirects.
	//
	// `{ id: 'baf59cae', locale: 'no' }` → `'baf59cae:no'`. A page key is made from a content id and a locale, and the
	// target has both.
	// `{ path: '/aap' }`, fetched at https://www.nav.no/aap → the key of the page that was last seen at that URL, from
	// `sink.keyForUrl()`. Undefined if no page was seen there, or if the source returned no URL.
	const keyOfFormerPage = async (target: Target, url: string | undefined): Promise<string | undefined> => {
		if ('id' in target) return contentKey(target.id, target.locale);
		return url ? sink.keyForUrl(url) : undefined;
	};

	// Handles a target that is gone or that redirects. If the archive has snapshots of the page that was there, a
	// `gone` or a `redirect` snapshot is stored for that page, once. If the archive never had the page, there is nothing
	// to record, and the target is skipped.
	//
	// Example: the archive has a snapshot of a page that was last seen at https://www.nav.no/aap.
	//   /aap answers 404                                      → a `gone` snapshot is stored
	//   /aap answers 404 again                                → `unchanged`
	//   /aap redirects to /ny                                 → a `redirect` snapshot with the location https://www.nav.no/ny is stored
	//   /aap redirects to /ny again                           → `unchanged`
	//   the page was since seen at /ny, and /aap answers 404  → skipped as `moved` (as `never-seen` with the OpenSearch sink)
	//   /finnes-ikke answers 404, and no page was seen there  → skipped as `never-seen`
	const captureGoneOrRedirect = async (
		target: Target,
		fetched: FetchedGone | FetchedRedirect,
		cause: Cause,
		capturedAt: string
	): Promise<Outcome> => {
		const key = await keyOfFormerPage(target, fetched.url);
		if (!key) return { result: 'skipped', reason: 'never-seen' };

		const latest = await sink.latestSnapshot(key);
		if (!latest) return { result: 'skipped', reason: 'never-seen' };
		failIfCapturedBefore(latest, capturedAt, key);
		// The page was last seen at another URL, so it has moved. Example: it was seen at /a, then at /b with the same
		// content, and now /a answers 404. The 404 shows only that /a is no longer the URL of the page. The page exists
		// at /b, so no `gone` snapshot is stored.
		if ('path' in target && latest.lastSeenUrl !== fetched.url) return { result: 'skipped', reason: 'moved' };

		// The XP source returns `gone` without a URL. The snapshot then gets the URL the page was last seen at.
		const url = fetched.url ?? latest.lastSeenUrl;
		const location = fetched.status === 'redirect' ? fetched.location : undefined;
		if (latest.status === fetched.status && latest.location === location) {
			await sink.confirmUnchanged(key, capturedAt, url);
			return { result: 'unchanged', key, filesStored: 0, filesMissing: 0 };
		}

		const number = latest.number + 1;
		await sink.putSnapshot(
			fetched.status === 'redirect'
				? { key, number, status: 'redirect', capturedAt, cause, url, location: fetched.location }
				: { key, number, status: 'gone', capturedAt, cause, url }
		);
		return { result: 'stored', key, status: fetched.status, filesStored: 0, filesMissing: 0 };
	};

	// Parses a fetched page. Stores the files that the page links to and the archive doesn't have, and stores a snapshot
	// of the page if its content hash differs from the hash of its latest snapshot.
	//
	// The archive has no snapshot of the page, or the hash differs → { result: 'stored', key, status: 'page', … }
	// The hash is the same → `sink.confirmUnchanged()` is called: { result: 'unchanged', key, … }
	// `scope.includePage` returns false → nothing is stored: { result: 'skipped', reason: 'out-of-scope' }
	const capturePage = async (fetched: FetchedPage, cause: Cause, capturedAt: string): Promise<Outcome> => {
		const page = parsePage(fetched.html, { url: fetched.url });
		if (scope.includePage && !scope.includePage(page)) return { result: 'skipped', reason: 'out-of-scope' };

		const key = pageKeyOf(fetched, page);
		const latest = await sink.latestSnapshot(key);
		failIfCapturedBefore(latest, capturedAt, key);
		// The files are stored before the hashes are compared. A file that could not be fetched during an earlier
		// capture is then fetched now, also when the page has not changed.
		const { filesStored, filesMissing } = await storeLinkedFiles(page, fetched.url, capturedAt);

		if (latest?.status === 'page' && latest.hash === page.hash) {
			// confirmUnchanged() also records the URL the page was fetched at. A page with the same content at a new URL
			// has moved, and a move alone is not stored as a snapshot. If it was, a page that is served at both /a and /b
			// would get two new snapshots in every sweep: one when /a is captured and one when /b is.
			await sink.confirmUnchanged(key, capturedAt, fetched.url);
			return { result: 'unchanged', key, filesStored, filesMissing };
		}

		const { versionId, versionTime } = fetched.contentInfo ?? {};
		const version = versionId ? { id: versionId, ...(versionTime ? { time: versionTime } : {}) } : undefined;

		const snapshot: PageSnapshot = {
			key,
			// The first snapshot of a page is number 1. If another process has stored a snapshot with this number since
			// `latestSnapshot()` was read, `putSnapshot()` rejects, and the capture is attempted again.
			number: (latest?.number ?? 0) + 1,
			status: 'page',
			capturedAt,
			cause,
			url: fetched.url,
			...page,
			...(version ? { version } : {}),
		};
		await sink.putSnapshot(snapshot, { gzippedHtml: gzipSync(fetched.html) });

		// The warnings of the parser are logged only when a snapshot is stored. If they were logged for every capture,
		// the same warning would be logged again in every sweep.
		for (const warning of page.diagnostics.warnings) logger.warn(warning, { page: fetched.url });
		return { result: 'stored', key, status: 'page', filesStored, filesMissing };
	};

	// Makes one attempt at capturing a target: fetches it, and stores a snapshot if it differs from the latest one.
	//
	// Throws if the source fails, or if the sink fails to read or store a snapshot, so that captureWithRetries() tries
	// again. A file that can't be fetched or stored doesn't make it throw: it is counted as missing.
	const attemptCapture = async (target: Target, cause: Cause): Promise<Outcome> => {
		// The time is read before the page is fetched. Example: the page is fetched at 02:00:00, a change is published and
		// a full sweep is requested at 02:00:01, and the capture is done at 02:00:02. The fetched page is from before
		// the change. With 02:00:00 as its time, the full sweep captures the page again. With 02:00:02, the full sweep
		// would leave it out.
		const capturedAt = now().toISOString();
		const fetched = await source.fetch(target);

		if (fetched.status === 'not-a-page') return { result: 'skipped', reason: 'not-a-page' };
		if (fetched.status !== 'page') return captureGoneOrRedirect(target, fetched, cause, capturedAt);
		return capturePage(fetched, cause, capturedAt);
	};

	// The options that every retry in the ingester uses. p-retry waits 1 second before the second attempt and 4 before
	// the third: four times longer each time. It doesn't try again after a `TypeError` that is not a network error,
	// because that is a mistake in the code.
	const retryOptions = { retries, factor: 4, minTimeout: 1000 };

	// Captures a target, and tries again when that fails. This function never throws: when the last attempt has failed,
	// the outcome is `failed`.
	const captureWithRetries = async (target: Target, cause: Cause): Promise<Outcome> => {
		let tries = 0;
		try {
			return await pRetry((attemptNumber) => {
				tries = attemptNumber;
				return attemptCapture(target, cause);
			}, retryOptions);
		} catch (error) {
			logger.error('Could not capture', { target: targetName(target), tries, reason: messageOf(error) });
			return { result: 'failed', error: messageOf(error) };
		}
	};

	// Adds an outcome to the totals and passes it to `onOutcome`
	const recordOutcome = (outcome: Outcome, target: Target, cause: Cause): Outcome => {
		addToReport(totals, outcome);
		onOutcome?.(outcome, target, cause);
		return outcome;
	};

	const capture = (target: Target, cause: Cause = 'manual'): Promise<Outcome> => {
		if (scope.includeTarget && !scope.includeTarget(target)) {
			return Promise.resolve(recordOutcome({ result: 'skipped', reason: 'out-of-scope' }, target, cause));
		}
		return queue.add(async () => recordOutcome(await captureWithRetries(target, cause), target, cause));
	};

	// True after stopSweeps() is called
	let sweepsAreStopped = false;

	// Captures every target in a list, one at a time, and resolves with the totals of those captures.
	//
	// A capture is added to the queue when the capture before it has finished. So when an event arrives during a sweep
	// of 15 000 pages, its first capture waits for one capture of the sweep, not for 15 000. Two events that are being
	// handled at the same time alternate in the same way: one capture of the first event, then one capture of the
	// second.
	//
	// With `asSweep`, it waits `sweepDelay` before each capture, and it captures no more after stopSweeps() is called.
	// The wait is outside the queue, so a capture for an event can run in that time.
	const captureEach = async (
		targets: Iterable<Target> | AsyncIterable<Target>,
		cause: Cause,
		{ asSweep = false }: { asSweep?: boolean } = {}
	): Promise<Report> => {
		const report = emptyReport();
		for await (const target of targets) {
			if (asSweep && sweepDelay > 0) await sleep(sweepDelay);
			if (asSweep && sweepsAreStopped) break;
			addToReport(report, await capture(target, cause));
		}
		return report;
	};

	const captureInvalidated = async ({ paths, eventId }: InvalidationEvent): Promise<Report> => {
		// Anything that isn't a path is left out. Capturing it could only fail, after all the retries and the waits
		// between them.
		const notPaths = paths.filter((path) => !isSitePath(path));
		if (notPaths.length > 0) {
			logger.warn('An invalidation event had values that are not paths. They were left out.', { eventId, notPaths });
		}

		if (invalidationDelay > 0) await sleep(invalidationDelay);
		return captureEach(
			paths.filter(isSitePath).map((path) => ({ path })),
			'invalidation'
		);
	};

	// Lists the targets that a full sweep has not checked yet. `requestedAt` is when the full sweep was requested.
	//
	// Example: the full sweep was requested at 02:00, and `listAllTargets` returns /a, /b and /ny.
	//   /a       was last checked at 02:10                                       → left out: this sweep has checked it
	//   /b       was last checked at 01:00                                       → captured
	//   /ny      is not in the archive                                           → captured
	//   /borte   is not listed, was last checked at 01:00, latest snapshot `page` → captured. If the page is unpublished,
	//            the site answers 404, and the capture stores a `gone` snapshot.
	//   /gammel  is not listed, was last checked at 01:00, latest snapshot `gone` → left out
	//
	// A listed target that is not a path can't be matched with a page in the archive, so it is always captured.
	const targetsNotCheckedSince = async (requestedAt: string): Promise<Target[]> => {
		if (!listAllTargets) throw new Error('A full sweep needs `listAllTargets`');
		const listTargets = listAllTargets;
		const [listedTargets, pages] = await Promise.all([
			pRetry(async () => [...(await listTargets())], retryOptions),
			pRetry(() => sink.listPages(), retryOptions),
		]);

		// When the page at each path was last checked. If two pages were last seen at the same path, the latest check
		// counts. The timestamps are ISO 8601 in UTC, so comparing them as strings compares the times.
		const checkedAtByPath = new Map<string, string>();
		for (const page of pages) {
			const path = pathOf(page.lastSeenUrl);
			if (path && page.checkedAt > (checkedAtByPath.get(path) ?? '')) checkedAtByPath.set(path, page.checkedAt);
		}
		const isChecked = (path: string) => (checkedAtByPath.get(path) ?? '') >= requestedAt;

		const listedPaths = new Set(listedTargets.flatMap((target) => ('path' in target ? [target.path] : [])));
		const listedAndNotChecked = listedTargets.filter((target) => !('path' in target) || !isChecked(target.path));

		const unlistedPaths = new Set<string>();
		for (const page of pages) {
			const path = pathOf(page.lastSeenUrl);
			if (path && page.status === 'page' && !listedPaths.has(path) && !isChecked(path)) unlistedPaths.add(path);
		}

		return [...listedAndNotChecked, ...[...unlistedPaths].map((path) => ({ path }))];
	};

	// The events and the sweeps that are being handled. The promise of each one is in its set from the time it is
	// called until it is done. For part of that time its captures are not in the queue yet: while an event waits for
	// `invalidationDelay`, while a sweep waits for `sweepDelay`, and while the targets of a full sweep are being listed.
	//
	// They are in two sets because idle() waits for the events always, and for the sweeps only until they are stopped.
	const unfinishedEvents = new Set<Promise<unknown>>();
	const unfinishedSweeps = new Set<Promise<unknown>>();

	// The full sweep that is running, if one is
	let runningFullSweep: Promise<Report> | undefined;

	// Captures the targets that have not been checked since the full sweep was requested, one at a time.
	//
	// It logs when it starts and when it is completed, and calls `onFullSweepCompleted`. It does none of that when it
	// has no page to capture: resumeFullSweep() is called each time the process starts, and usually finds that every
	// page has been checked.
	const runFullSweep = async (): Promise<Report> => {
		try {
			const requestedAt = await pRetry(() => sink.getSweepRequestedAt(), retryOptions);
			if (!requestedAt || sweepsAreStopped) return emptyReport();

			const targets = await targetsNotCheckedSince(requestedAt);
			if (targets.length === 0) return emptyReport();

			logger.info('Full sweep started', { requestedAt, pages: targets.length });
			const report = await captureEach(targets, 'sweep', { asSweep: true });
			if (sweepsAreStopped) return report;

			logger.info('Full sweep completed', report);
			onFullSweepCompleted?.(report);
			return report;
		} finally {
			runningFullSweep = undefined;
		}
	};

	const resumeFullSweep = (): Promise<Report> => {
		runningFullSweep ??= trackUntilDone(unfinishedSweeps, runFullSweep());
		return runningFullSweep;
	};

	const requestFullSweep = async (): Promise<Report> => {
		if (!listAllTargets) throw new Error('A full sweep needs `listAllTargets`');

		// A request that comes while a full sweep runs is ignored. Example: the nightly full sweep starts at 02:00, and
		// a wipe-all event comes at 02:20. The pages that the sweep has not reached yet are captured after 02:20 anyway.
		// The pages it checked between 02:00 and 02:20 are not checked again until the next full sweep.
		if (runningFullSweep) {
			logger.info('A full sweep was requested while one is running. The request is ignored.');
			return runningFullSweep;
		}
		// A request that comes after stopSweeps() is ignored too: the process is about to exit
		if (sweepsAreStopped) {
			logger.info('A full sweep was requested after the sweeps were stopped. The request is ignored.');
			return emptyReport();
		}

		const requestedAt = now().toISOString();
		await pRetry(() => sink.setSweepRequestedAt(requestedAt), retryOptions);
		return resumeFullSweep();
	};

	const captureAllTargets = async ({ eventId }: { eventId?: string } = {}): Promise<Report> => {
		if (!listAllTargets) {
			logger.warn('Got a wipe-all event, but `listAllTargets` is not set, so nothing was captured.', { eventId });
			return emptyReport();
		}

		// The request is recorded after the wait. A page that a running sweep checks during the wait may still be the
		// copy that the frontend had cached, so it has to be checked again.
		if (invalidationDelay > 0) await sleep(invalidationDelay);
		return requestFullSweep();
	};

	const capturePublished = ({ id, locale, versionId }: PublishEvent): Promise<Outcome> =>
		capture(versionId ? { id, locale, versionId } : { id, locale }, 'publish');

	// Returns the events and sweeps that idle() waits for. A sweep that is stopped starts no new capture. What is left
	// of it is listing its targets, which can take a minute when the sitemap is slow, so idle() doesn't wait for it.
	const eventsAndSweepsToWaitFor = () =>
		sweepsAreStopped ? [...unfinishedEvents] : [...unfinishedEvents, ...unfinishedSweeps];

	const idle = async (): Promise<void> => {
		await Promise.allSettled(eventsAndSweepsToWaitFor());
		await queue.onIdle();
		// A sweep or an event may have started while this waited
		if (eventsAndSweepsToWaitFor().length > 0) await idle();
	};

	return {
		capture,
		sweep: (targets, cause = 'sweep') =>
			trackUntilDone(unfinishedSweeps, captureEach(targets, cause, { asSweep: true })),
		requestFullSweep: () => trackUntilDone(unfinishedSweeps, requestFullSweep()),
		resumeFullSweep,
		stopSweeps: () => {
			sweepsAreStopped = true;
		},
		captureInvalidated: (event) => trackUntilDone(unfinishedEvents, captureInvalidated(event)),
		captureAllTargets: (event) => trackUntilDone(unfinishedSweeps, captureAllTargets(event)),
		capturePublished,
		idle,
		report: () => ({ ...totals }),
	};
};
