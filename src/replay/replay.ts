// The replay: lists the pages that XP has, and replays the history of each one into the archive.
import PQueue from 'p-queue';
import { messageOf, type Logger, type Sink } from '../ingest.ts';
import type { Audit, LeftOut } from './audit.ts';
import { indexNodes } from './nodeIndex.ts';
import type { Progress } from './progress.ts';
import { createRenderTimeFinder } from './renderTimes.ts';
import { createPageReplayer, type PageOutcome } from './replayPage.ts';
import { createVersionedFileFetcher } from './versionedFiles.ts';
import type { XpClient, XpNode } from './xpClient.ts';

/** The options of `runReplay()`. */
export type ReplayOptions = {
	xp: XpClient;
	/** Where the snapshots and the files are stored. The archive should be empty, or have only what a replay stored. */
	sink: Sink;
	/** The origin the pages have in public, such as `https://www.nav.no` */
	publicOrigin: string;
	/**
	 * @default 'no'
	 * The locale of XP's default layer. Content that is not localized in a layer is read from this one.
	 */
	defaultLocale?: string;
	/**
	 * @default every locale XP has
	 * The layers to replay the pages of
	 */
	locales?: string[];
	/**
	 * @default every page
	 * Replays only the pages with these content ids, for a test run
	 */
	contentIds?: string[];
	/**
	 * @default no limit
	 * Replays only this many pages: the first ones in the order XP lists them. For a test run.
	 */
	maxPages?: number;
	/**
	 * @default true
	 * Whether a version is also rendered at each time that shared content it uses changed. See
	 * `createRenderTimeFinder()`.
	 */
	followSharedContent?: boolean;
	/**
	 * @default false
	 * Whether a version that can't be fetched or rendered is left out, and shared content that XP can't return is not
	 * followed. See `createPageReplayer()` and `createRenderTimeFinder()`. An answer from XP that lists a version without
	 * the time of its commit stops the replay of the page also when this is true.
	 */
	skipFailedRenders?: boolean;
	/**
	 * @default 1
	 * How many pages are replayed at the same time. The versions of one page are always replayed one at a time, in
	 * order.
	 */
	concurrency?: number;
	/**
	 * @default 10
	 * The run stops when this many pages in a row could not be replayed to the end. That many in a row means that XP,
	 * the frontend or the archive is not answering, and the pages that are left would fail for the same reason.
	 */
	maxFailuresInARow?: number;
	/**
	 * @default none
	 * Where the pages that were replayed to the end are recorded. A page that is recorded there, and that the archive
	 * has a snapshot of, is left out.
	 */
	progress?: Progress;
	/**
	 * @default nothing is recorded
	 * Where the run stores what it did with each page, and a line for everything that it left out. audit.ts lists the
	 * lines. `openAuditFile()` and `createOpenSearchAudit()` make it.
	 */
	audit?: Audit;
	/** @default nothing is logged */
	logger?: Logger;
	/**
	 * @default never
	 * Stops the run. No page is started after it is aborted, and each page that is being replayed stops after the render
	 * it is on. The run then ends as a run that stopped for another reason does: `stopped` in the report and in the
	 * last line of the audit has the message of the reason of the abort. Aborted while XP lists its content, the run
	 * rejects with that reason. `stopOnSignals()` makes a signal that is aborted at SIGTERM.
	 */
	signal?: AbortSignal;
	/**
	 * @default 60_000
	 * How many milliseconds a page is replayed before it logs where it is. See `createPageReplayer()`.
	 */
	progressLogInterval?: number;
	/** @default the system clock */
	now?: () => Date;
};

/**
 * What a run did: the number of pages, and the totals of the outcomes of the pages it replayed.
 *
 * @example
 * ```ts
 * { pages: 3, replayed: 2, alreadyReplayed: 1, failed: 0, versions: 5, renders: 7, stored: 6, unchanged: 1, skipped: 0, leftOut: 0, filesStored: 2, filesMissing: 0 }
 * ```
 */
export type ReplayReport = {
	/** How many pages the run was to replay: the pages XP listed, after `locales`, `contentIds` and `maxPages` */
	pages: number;
	/** How many pages this run replayed to the end */
	replayed: number;
	/** How many pages were left out because an earlier run had replayed them to the end */
	alreadyReplayed: number;
	/** How many pages could not be replayed to the end. A later run continues them. */
	failed: number;
	versions: number;
	renders: number;
	stored: number;
	unchanged: number;
	skipped: number;
	/** How many lines the run stored in the audit for something that it left out */
	leftOut: number;
	filesStored: number;
	filesMissing: number;
	/** Why the run stopped before it had gone through every page. Missing when it went through them all. */
	stopped?: string;
};

const SILENT_LOGGER: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const NO_AUDIT: Audit = { record: async () => {} };

/**
 * Replays the history that XP has into the archive: for each page that XP lists as published, it goes through the
 * versions of the page, oldest first, and stores a snapshot for each time the page changed. `createPageReplayer()`
 * describes what happens for one page.
 *
 * It is meant to run once, on an empty archive, before the live ingester starts. The snapshots of a page are numbered
 * in the order they are stored, and the live ingester compares a page with its latest snapshot, so the past has to be
 * stored first.
 *
 * A run that is stopped can be started again. With `progress`, it leaves out the pages that were replayed to the end.
 * A page that was stopped in the middle is continued after its latest snapshot.
 *
 * It never rejects for one page: a page that can't be replayed is counted as `failed`, and the run goes on. It rejects
 * when XP can't list its locales or its content. It also rejects when a line of the audit that is not about one of the
 * pages can't be stored: the first line of the run, or the line for an id in `contentIds` that XP lists no page for.
 *
 * With `audit`, the run stores a line when it starts, a line for everything that it leaves out, a line for each page
 * when it is done with the page, and a line when it ends. The comment at the top of audit.ts has what is in each line.
 * A page that is still in the queue when the run stops gets no line: the last line of the run has the number of those
 * pages, as `notStarted`. A page gets its line before it is recorded in `progress`. If the line can't be stored, the
 * page counts as `failed`, and a later run goes through it again.
 *
 * @example
 * ```ts
 * // XP lists three pages. Each has two versions, and a fragment on it that was changed between the two.
 * await runReplay({
 * 	xp: createXpClient({ origin: 'https://www.nav.no', renderUrl: 'http://nav-enonicxp-frontend/render-from-props', secret }),
 * 	sink: await createDirectorySink({ dir: 'replay-dev' }),
 * 	publicOrigin: 'https://www.nav.no',
 * 	progress: await openProgress('replay-dev/replay-progress.jsonl'),
 * });
 * // { pages: 3, replayed: 3, alreadyReplayed: 0, failed: 0, versions: 6, renders: 9, stored: 9, unchanged: 0, skipped: 0, leftOut: 0, filesStored: 0, filesMissing: 0 }
 * ```
 */
export const runReplay = async ({
	xp,
	sink,
	publicOrigin,
	defaultLocale = 'no',
	locales,
	contentIds,
	maxPages,
	followSharedContent = true,
	skipFailedRenders = false,
	concurrency = 1,
	maxFailuresInARow = 10,
	progress,
	audit = NO_AUDIT,
	logger = SILENT_LOGGER,
	signal,
	progressLogInterval,
	now,
}: ReplayOptions): Promise<ReplayReport> => {
	// The first thing the run does. A run that is killed while XP lists its content has then left a line.
	await audit.record({
		kind: 'run-started',
		settings: {
			publicOrigin,
			defaultLocale,
			...(locales ? { locales } : {}),
			...(contentIds ? { contentIds } : {}),
			...(maxPages === undefined ? {} : { maxPages }),
			followSharedContent,
			skipFailedRenders,
			concurrency,
			maxFailuresInARow,
		},
	});

	// Stores the last line of the run. It doesn't reject: when the line can't be stored, the run has still done what
	// the line would have described. A run that has a first line and no last line was killed, or could not store it.
	const recordEnd = async (line: Record<string, unknown>): Promise<void> => {
		try {
			await audit.record({ kind: 'run-ended', ...line });
		} catch (error) {
			logger.error('Could not store the last line of the run in the audit', { reason: messageOf(error) });
		}
	};

	// Returns the layers to replay the pages of, and the content of every layer that the replay reads from
	const listContent = async (): Promise<{ localesToReplay: string[]; nodes: XpNode[] }> => {
		const localesToReplay = locales ?? (await xp.locales());
		// Shared content that is not localized in the layer of a page is read from the default layer, and its type is
		// read from the list of that layer
		const localesToList = followSharedContent ? [...new Set([...localesToReplay, defaultLocale])] : localesToReplay;

		// Listing a layer takes minutes, and no page is replayed before every layer is listed. A line is logged for
		// each answer from XP, so that the log shows what the replay is doing in that time.
		const nodes: XpNode[] = [];
		for (const locale of localesToList) {
			signal?.throwIfAborted();
			logger.info('Listing the content of a layer in XP', { locale });
			// oxlint-disable-next-line no-await-in-loop -- one request to XP at a time
			const listed = await xp.listNodes(locale, (count) => {
				// A layer takes minutes, so the listing stops between two answers from XP
				signal?.throwIfAborted();
				logger.info('Listing the content of a layer in XP', { locale, listed: count });
			});
			for (const node of listed) nodes.push(node);
		}
		return { localesToReplay, nodes };
	};

	const { localesToReplay, nodes } = await listContent().catch(async (error: unknown) => {
		// The run replays nothing. Its last line has the reason, as the last line of a run that stopped later has.
		await recordEnd({ stopped: messageOf(error) });
		throw error;
	});

	const wantedIds = contentIds && new Set(contentIds);
	const listedPages = nodes.filter(
		(node) =>
			node.publicPath !== undefined &&
			localesToReplay.includes(node.locale) &&
			(wantedIds === undefined || wantedIds.has(node.id))
	);
	const pages = maxPages === undefined ? listedPages : listedPages.slice(0, maxPages);
	logger.info('Replay started', { locales: localesToReplay, listed: nodes.length, pages: pages.length });

	const report: ReplayReport = {
		pages: pages.length,
		replayed: 0,
		alreadyReplayed: 0,
		failed: 0,
		versions: 0,
		renders: 0,
		stored: 0,
		unchanged: 0,
		skipped: 0,
		leftOut: 0,
		filesStored: 0,
		filesMissing: 0,
	};

	const notListed: LeftOut = { what: 'page', reason: 'not-listed' };
	for (const id of wantedIds ?? []) {
		if (listedPages.some((page) => page.id === id)) continue;
		// oxlint-disable-next-line no-await-in-loop -- the lines of a run are stored in order
		await audit.record({ kind: 'left-out', contentId: id, ...notListed });
		report.leftOut += 1;
		logger.warn('XP lists no page with this content id', { id });
	}

	const nodeIndex = indexNodes(nodes, defaultLocale);
	const replayPage = createPageReplayer({
		xp,
		sink,
		publicOrigin,
		renderTimesOf: createRenderTimeFinder({
			xp,
			nodes: nodeIndex,
			followSharedContent,
			skipUnreadableContent: skipFailedRenders,
			logger,
		}),
		fetchFileAsOf: createVersionedFileFetcher({ xp, nodes: nodeIndex }),
		skipFailedRenders,
		audit,
		logger,
		...(signal ? { signal } : {}),
		...(progressLogInterval === undefined ? {} : { progressLogInterval }),
		...(now ? { now } : {}),
	});

	const queue = new PQueue({ concurrency });
	let failuresInARow = 0;

	// Counts a page that could not be replayed to the end, and stops the run when too many in a row could not
	const countFailure = (reason: string) => {
		report.failed += 1;
		failuresInARow += 1;
		if (failuresInARow < maxFailuresInARow || report.stopped !== undefined) return;

		report.stopped = `${failuresInARow} pages in a row could not be replayed. The last reason: ${reason}`;
		// The pages that have not started are taken out of the queue. The ones that are running are finished.
		queue.clear();
	};

	// Replays one page, unless an earlier run replayed it to the end, adds its outcome to the report, and stores the
	// line of the page in the audit. `number` is the place of the page in the list, for the log.
	const replayOne = async (page: XpNode, number: number): Promise<void> => {
		const key = `${page.id}:${page.locale}`;
		// What the replay of the page did. It is undefined until the page has been replayed.
		let outcome: PageOutcome | undefined;
		// A page gets one line in a run
		let hasLine = false;

		// Stores the line of the page: what was done with it, the counts of the page if it was replayed, and, for a
		// page that stopped, the reason as `detail`.
		const recordPage = async (result: 'replayed' | 'stopped' | 'already-replayed', detail?: string): Promise<void> => {
			const { error: _, ...counts } = outcome ?? {};
			const line = { kind: 'page', key, path: page.publicPath, outcome: result, ...counts } as const;
			await audit.record(detail === undefined ? line : { ...line, detail });
			hasLine = true;
		};

		try {
			// The archive is asked as well. If it has no snapshot of the page, the record of the page is from another
			// archive, or from before this one was emptied, and the page is replayed.
			if (progress?.isDone(key) && (await sink.latestSnapshot(key))) {
				await recordPage('already-replayed');
				report.alreadyReplayed += 1;
				return;
			}

			outcome = await replayPage(page);
			const { error, ...counts } = outcome;
			report.versions += counts.versions;
			report.renders += counts.renders;
			report.stored += counts.stored;
			report.unchanged += counts.unchanged;
			report.skipped += counts.skipped;
			report.leftOut += counts.leftOut;
			report.filesStored += counts.filesStored;
			report.filesMissing += counts.filesMissing;
			if (error !== undefined) {
				await recordPage('stopped', error);
				countFailure(error);
				return;
			}

			// The line is stored before the page is recorded as done. A page that is recorded as done is not replayed
			// again, so it would never get the line. If the progress then can't be recorded, the page has the line
			// `replayed` and is counted as `failed`: every version of it was replayed, and a later run goes through it
			// again.
			await recordPage('replayed');
			await progress?.markDone(key);
			report.replayed += 1;
			failuresInARow = 0;
			logger.info('Page replayed', { ...counts, path: page.publicPath, page: number, of: pages.length });
		} catch (error) {
			// The sink could not be read, the line of the page could not be stored, or the progress could not be
			// recorded
			const reason = messageOf(error);
			logger.error('Could not replay a page', { key, reason });
			countFailure(reason);
			if (hasLine) return;

			// The page gets the line `stopped`: a later run goes through it again. The reason is the reason its replay
			// stopped, when it did, and not the reason the line could not be stored the first time.
			try {
				await recordPage('stopped', outcome?.error ?? reason);
			} catch (auditError) {
				logger.error('Could not store the line of a page in the audit', { key, reason: messageOf(auditError) });
			}
		}
	};

	// Stops the run when `signal` is aborted. The pages that have not started are taken out of the queue, and the
	// pages that are running stop after the render they are on.
	const stopRun = () => {
		report.stopped ??= messageOf(signal?.reason);
		queue.clear();
	};
	if (signal?.aborted) {
		stopRun();
	} else {
		signal?.addEventListener('abort', stopRun, { once: true });
		for (const [index, page] of pages.entries()) {
			// `replayOne()` never rejects, and `add()` resolves when the queue has run it or dropped it
			void queue.add(() => replayOne(page, index + 1));
		}
	}
	await queue.onIdle();
	signal?.removeEventListener('abort', stopRun);

	if (report.stopped !== undefined) logger.error('Replay stopped', { reason: report.stopped });
	await recordEnd({
		...report,
		// The pages that were still in the queue when the run stopped. They have no line of their own.
		notStarted: report.pages - report.replayed - report.alreadyReplayed - report.failed,
	});
	return report;
};
