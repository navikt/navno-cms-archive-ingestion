// The replay: lists the pages that XP has, and replays the history of each one into the archive.
import PQueue from 'p-queue';
import { messageOf, type Logger, type Sink } from '../ingest.ts';
import { indexNodes } from './nodeIndex.ts';
import type { Progress } from './progress.ts';
import { createRenderTimeFinder } from './renderTimes.ts';
import { createPageReplayer } from './replayPage.ts';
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
	 * followed. See `createPageReplayer()` and `createRenderTimeFinder()`.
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
	/** @default nothing is logged */
	logger?: Logger;
};

/**
 * What a run did: the number of pages, and the totals of the outcomes of the pages it replayed.
 *
 * @example
 * ```ts
 * { pages: 3, replayed: 2, alreadyReplayed: 1, failed: 0, versions: 5, renders: 7, stored: 6, unchanged: 1, skipped: 0, filesStored: 2, filesMissing: 0 }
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
	filesStored: number;
	filesMissing: number;
	/** Why the run stopped before it had gone through every page. Missing when it went through them all. */
	stopped?: string;
};

const SILENT_LOGGER: Logger = { info: () => {}, warn: () => {}, error: () => {} };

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
 * when XP can't list its locales or its content.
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
 * // { pages: 3, replayed: 3, alreadyReplayed: 0, failed: 0, versions: 6, renders: 9, stored: 9, unchanged: 0, skipped: 0, filesStored: 0, filesMissing: 0 }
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
	logger = SILENT_LOGGER,
}: ReplayOptions): Promise<ReplayReport> => {
	const localesToReplay = locales ?? (await xp.locales());
	// Shared content that is not localized in the layer of a page is read from the default layer, and its type is
	// read from the list of that layer
	const localesToList = followSharedContent ? [...new Set([...localesToReplay, defaultLocale])] : localesToReplay;

	// Listing a layer takes minutes, and no page is replayed before every layer is listed. A line is logged for each
	// answer from XP, so that the log shows what the replay is doing in that time.
	const nodes: XpNode[] = [];
	for (const locale of localesToList) {
		logger.info('Listing the content of a layer in XP', { locale });
		// oxlint-disable-next-line no-await-in-loop -- one request to XP at a time
		const listed = await xp.listNodes(locale, (count) => {
			logger.info('Listing the content of a layer in XP', { locale, listed: count });
		});
		for (const node of listed) nodes.push(node);
	}

	const wantedIds = contentIds && new Set(contentIds);
	const listedPages = nodes.filter(
		(node) =>
			node.publicPath !== undefined &&
			localesToReplay.includes(node.locale) &&
			(wantedIds === undefined || wantedIds.has(node.id))
	);
	const pages = maxPages === undefined ? listedPages : listedPages.slice(0, maxPages);
	logger.info('Replay started', { locales: localesToReplay, listed: nodes.length, pages: pages.length });
	for (const id of wantedIds ?? []) {
		if (!listedPages.some((page) => page.id === id)) logger.warn('XP lists no page with this content id', { id });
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
		logger,
	});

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
		filesStored: 0,
		filesMissing: 0,
	};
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

	// Replays one page, unless an earlier run replayed it to the end, and adds its outcome to the report.
	// `number` is the place of the page in the list, for the log.
	const replayOne = async (page: XpNode, number: number): Promise<void> => {
		const key = `${page.id}:${page.locale}`;
		try {
			// The archive is asked as well. If it has no snapshot of the page, the record of the page is from another
			// archive, or from before this one was emptied, and the page is replayed.
			if (progress?.isDone(key) && (await sink.latestSnapshot(key))) {
				report.alreadyReplayed += 1;
				return;
			}

			const { error, ...counts } = await replayPage(page);
			report.versions += counts.versions;
			report.renders += counts.renders;
			report.stored += counts.stored;
			report.unchanged += counts.unchanged;
			report.skipped += counts.skipped;
			report.filesStored += counts.filesStored;
			report.filesMissing += counts.filesMissing;
			if (error !== undefined) {
				countFailure(error);
				return;
			}

			await progress?.markDone(key);
			report.replayed += 1;
			failuresInARow = 0;
			logger.info('Page replayed', { ...counts, path: page.publicPath, page: number, of: pages.length });
		} catch (error) {
			// The sink could not be read, or the progress could not be recorded
			logger.error('Could not replay a page', { key, reason: messageOf(error) });
			countFailure(messageOf(error));
		}
	};

	for (const [index, page] of pages.entries()) {
		// `replayOne()` never rejects, and `add()` resolves when the queue has run it or dropped it
		void queue.add(() => replayOne(page, index + 1));
	}
	await queue.onIdle();

	if (report.stopped !== undefined) logger.error('Replay stopped', { reason: report.stopped });
	return report;
};
