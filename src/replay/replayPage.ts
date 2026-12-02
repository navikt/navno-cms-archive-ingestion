// Replays the history of one page: renders each of its versions, and stores a snapshot for each change.
import { gzipSync } from 'node:zlib';
import {
	createLinkedFileStorer,
	messageOf,
	type DownloadedFile,
	type Logger,
	type PageSnapshot,
	type Sink,
	type SnapshotSummary,
} from '../ingest.ts';
import { parsePage, type DataFile } from '../parser.ts';
import type { VersionToRender } from './renderTimes.ts';
import { attachmentOf } from './versionedFiles.ts';
import type { XpClient, XpContent, XpVersion } from './xpClient.ts';

/** A page whose history is to be replayed: its content id, and the layer it is in. */
export type PageToReplay = { id: string; locale: string };

/**
 * What the replay of one page did.
 *
 * @example
 * ```ts
 * { key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', versions: 3, renders: 5, stored: 4, unchanged: 1, skipped: 0, filesStored: 2, filesMissing: 0 }
 * ```
 */
export type PageOutcome = {
	/** The key of the page in the archive: `<content id>:<locale>` */
	key: string;
	/** How many published versions XP listed for the page */
	versions: number;
	/** How many times a version was rendered and compared with the latest snapshot */
	renders: number;
	/** How many snapshots were stored: `page` snapshots, and `gone` snapshots for the times the page was unpublished */
	stored: number;
	/** How many renders had the same content hash as the latest snapshot, so that nothing was stored for them */
	unchanged: number;
	/**
	 * How many versions and renders were left out: a version that is not a page, a version that XP no longer has, and,
	 * with `skipFailedRenders`, a version that could not be fetched or rendered
	 */
	skipped: number;
	filesStored: number;
	/** How many files could not be fetched as they were at the time, or could not be stored */
	filesMissing: number;
	/**
	 * Why the replay of the page stopped before it was done. The snapshots that were stored before that are kept, and
	 * the next run continues after the last of them.
	 */
	error?: string;
};

/** The options of `createPageReplayer()`. */
export type PageReplayerOptions = {
	xp: XpClient;
	/** Where the snapshots and the files are stored */
	sink: Sink;
	/** The origin the pages have in public, such as `https://www.nav.no`. The URL of a snapshot is made from it. */
	publicOrigin: string;
	/** Returns the times to render a version at. `createRenderTimeFinder()` makes it. */
	renderTimesOf: (version: VersionToRender) => Promise<string[]>;
	/** Returns the function that fetches a file as it was at a time. `createVersionedFileFetcher()` makes it. */
	fetchFileAsOf: (locale: string, time: string) => (fileUrl: string) => Promise<DownloadedFile>;
	/**
	 * @default false
	 * What to do with a version that can't be fetched from XP or rendered by the frontend, after every attempt. When
	 * false, the replay of the page stops there, and a later run tries again. When true, that render is left out with
	 * a warning, and the replay goes on with the next one. It can't be added later: a snapshot is never stored before
	 * one that the page already has.
	 */
	skipFailedRenders?: boolean;
	/** @default nothing is logged */
	logger?: Logger;
};

const SILENT_LOGGER: Logger = { info: () => {}, warn: () => {}, error: () => {} };

// Only an attachment in XP can be fetched as it was at an earlier time. Any other file is listed in the snapshot and
// not stored by the replay. The live ingester stores such a file, if it is on the site, when it captures a page that
// links to it.
const isAttachmentInXp = (file: DataFile) => attachmentOf(file.url) !== undefined;

// Whether XP gave a version a public path that is a path on the site, such as `/aap`. Anything else is not used: a
// value such as `//example.com/aap` or a full URL would give the snapshot a URL on another host.
const isSitePath = (path: string | undefined): path is string =>
	path !== undefined && path.startsWith('/') && !path.startsWith('//');

// Returns what a page is rendered from in XP's answer for a version: its render props and its public path. Returns
// undefined when the answer is not a page: XP has no such version, has no render props for it, or gave it no public
// path on the site. Content that was a link or a redirect in an earlier version is not a page in that version.
const pageIn = (
	content: XpContent | undefined
): { renderProps: Record<string, unknown>; publicPath: string } | undefined =>
	content?.renderProps && isSitePath(content.publicPath)
		? { renderProps: content.renderProps, publicPath: content.publicPath }
		: undefined;

// Returns when a version stopped being the published version of the page, and whether that was because the page was
// unpublished. `until` is missing for the version that is published now.
//
// A version from 1 January, the next one from 1 March              → { until: 1 March }
// A version from 1 January, unpublished 1 February, next 1 March   → { until: 1 February, unpublishedAt: 1 February }
// The last version, never unpublished                              → {}
//
// An unpublishing that XP dates before the version, or at or after the next version, is not used.
const endOf = (version: XpVersion, next: XpVersion | undefined): { until?: string; unpublishedAt?: string } => {
	const { unpublishedAt } = version;
	if (unpublishedAt !== undefined && unpublishedAt > version.time && (!next || unpublishedAt < next.time)) {
		return { until: unpublishedAt, unpublishedAt };
	}
	return next ? { until: next.time } : {};
};

/**
 * Makes a function that replays the history of one page: it goes through the versions of the page that XP has, oldest
 * first, and stores a snapshot for each time the page changed.
 *
 * For each version:
 *
 * 1. The version is fetched from XP as it was when it was saved, and `renderTimesOf` returns the times to render it
 *    at.
 * 2. For each of those times, XP returns the version with everything it uses as it was at that time, the frontend
 *    renders it, and `parsePage()` parses it.
 * 3. The files that the page links to are stored, each as it was at that time.
 * 4. If the content hash differs from the hash of the latest snapshot of the page, a snapshot is stored. Its
 *    `capturedAt` is the time the page was rendered as of, and not the time of the run.
 * 5. If the page was unpublished after the version, a `gone` snapshot is stored at that time.
 *
 * The key of a snapshot is `<content id>:<locale>`, the key the live ingester gives the same page. The live ingester
 * therefore continues the history that the replay stored.
 *
 * A time that is not after the `capturedAt` of the latest snapshot of the page is left out. That is how a run
 * continues a page that an earlier run stopped in the middle of: it goes on after the last snapshot. It also means
 * that the replay stores nothing for a page that the live ingester has captured.
 *
 * The function never rejects. When XP, the frontend or the sink fails, the replay of the page stops, and the outcome
 * has the reason as `error`.
 *
 * @example
 * ```ts
 * const replayPage = createPageReplayer({
 * 	xp,
 * 	sink,
 * 	publicOrigin: 'https://www.nav.no',
 * 	renderTimesOf: createRenderTimeFinder({ xp, nodes }),
 * 	fetchFileAsOf: createVersionedFileFetcher({ xp, nodes }),
 * });
 *
 * // The page has versions from 1 January and 1 March, and a fragment on it was changed on 1 February
 * await replayPage({ id: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no' });
 * // { key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', versions: 2, renders: 3, stored: 3, unchanged: 0, skipped: 0, filesStored: 0, filesMissing: 0 }
 * ```
 */
export const createPageReplayer = ({
	xp,
	sink,
	publicOrigin,
	renderTimesOf,
	fetchFileAsOf,
	skipFailedRenders = false,
	logger = SILENT_LOGGER,
}: PageReplayerOptions) => {
	// Parses a rendered page, stores its files, and stores a snapshot of it if its content hash differs from the hash
	// of the latest snapshot. Returns the summary of the latest snapshot of the page after that.
	const storeIfChanged = async (
		page: PageToReplay,
		version: XpVersion,
		rendered: { html: string; url: string; time: string },
		latest: SnapshotSummary | undefined,
		outcome: PageOutcome
	): Promise<SnapshotSummary> => {
		const { html, url, time } = rendered;
		const parsed = parsePage(html, { url });

		// The files are stored before the hashes are compared, as the live ingester does. A file that could not be
		// fetched for an earlier render is then tried again, also when the page has not changed.
		const storeLinkedFiles = createLinkedFileStorer({
			sink,
			fetchFile: fetchFileAsOf(page.locale, time),
			shouldStoreFile: isAttachmentInXp,
			logger,
		});
		const { filesStored, filesMissing } = await storeLinkedFiles(parsed, url, time);
		outcome.filesStored += filesStored;
		outcome.filesMissing += filesMissing;

		if (latest?.status === 'page' && latest.hash === parsed.hash) {
			outcome.unchanged += 1;
			if (latest.lastSeenUrl === url) return latest;
			// The same content at another URL: the page has moved. The live ingester stores no snapshot for a move
			// either, and records the new URL in the same way.
			await sink.confirmUnchanged(outcome.key, time, url);
			return { ...latest, lastSeenUrl: url };
		}

		const snapshot: PageSnapshot = {
			key: outcome.key,
			// The first snapshot of a page is number 1. The sink rejects a number that the page already has.
			number: (latest?.number ?? 0) + 1,
			status: 'page',
			capturedAt: time,
			cause: 'replay',
			url,
			...parsed,
			version: { id: version.id, time: version.time },
		};
		await sink.putSnapshot(snapshot, { gzippedHtml: gzipSync(html) });
		outcome.stored += 1;

		// The time is logged as `asOf`. The logger of the app writes the details into the line itself, where `time` is
		// the time of the line: a detail with that name would replace it.
		for (const warning of parsed.diagnostics.warnings) logger.warn(warning, { page: url, asOf: time });
		return { number: snapshot.number, status: 'page', hash: parsed.hash, capturedAt: time, lastSeenUrl: url };
	};

	// Renders one version at each of its times, and stores what has changed. Returns the summary of the latest
	// snapshot of the page after that.
	const replayVersion = async (
		page: PageToReplay,
		version: XpVersion,
		until: string | undefined,
		latestBefore: SnapshotSummary | undefined,
		outcome: PageOutcome
	): Promise<SnapshotSummary | undefined> => {
		const fetchAt = (time: string) => xp.content(version.contentId, version.locale, { id: version.id, time });

		// Logs that a render was left out, and counts it. With `skipFailedRenders` that is all. Without it, the
		// error is thrown again, and the replay of the page stops.
		const leaveOut = (error: unknown, time: string) => {
			if (!skipFailedRenders) throw error;
			logger.warn('Could not render a version. It was left out.', {
				key: outcome.key,
				version: version.id,
				asOf: time,
				reason: messageOf(error),
			});
			outcome.skipped += 1;
		};

		// The version as it was when it was saved. Its raw content has the ids of the shared content it uses, and its
		// render props have the id of the editorial page that an office page shows.
		let atOwnTime: XpContent | undefined;
		try {
			atOwnTime = await fetchAt(version.time);
		} catch (error) {
			leaveOut(error, version.time);
			return latestBefore;
		}
		const pageAtOwnTime = pageIn(atOwnTime);
		if (!atOwnTime || !pageAtOwnTime) {
			logger.info('A version is not a page. It was left out.', { key: outcome.key, version: version.id });
			outcome.skipped += 1;
			return latestBefore;
		}

		let times = [version.time];
		try {
			times = await renderTimesOf({
				raw: atOwnTime.raw,
				renderProps: pageAtOwnTime.renderProps,
				locale: page.locale,
				time: version.time,
				until,
			});
		} catch (error) {
			if (!skipFailedRenders) throw error;
			logger.warn(
				'Could not find the changes to the shared content of a version. It is rendered at its own time only.',
				{
					key: outcome.key,
					version: version.id,
					reason: messageOf(error),
				}
			);
		}

		let latest = latestBefore;
		for (const time of times) {
			// The archive already has the page as it was at this time, or at a later time
			if (latest && time <= latest.capturedAt) continue;

			let rendered: { html: string; url: string; time: string } | undefined;
			try {
				// oxlint-disable-next-line no-await-in-loop -- the renders of a page are stored in order
				const pageAtTime = time === version.time ? pageAtOwnTime : pageIn(await fetchAt(time));
				if (pageAtTime) {
					// oxlint-disable-next-line no-await-in-loop -- the renders of a page are stored in order
					const html = await xp.render(pageAtTime.renderProps, page.locale);
					rendered = { html, url: new URL(pageAtTime.publicPath, publicOrigin).href, time };
				}
			} catch (error) {
				leaveOut(error, time);
				continue;
			}
			if (!rendered) {
				outcome.skipped += 1;
				continue;
			}

			outcome.renders += 1;
			// oxlint-disable-next-line no-await-in-loop -- the renders of a page are stored in order
			latest = await storeIfChanged(page, version, rendered, latest, outcome);
		}
		return latest;
	};

	// Stores a `gone` snapshot for the time a page was unpublished, unless the archive has no snapshot of the page, or
	// already has one from that time or later. Returns the summary of the latest snapshot of the page after that.
	const recordUnpublishing = async (
		unpublishedAt: string,
		latest: SnapshotSummary | undefined,
		outcome: PageOutcome
	): Promise<SnapshotSummary | undefined> => {
		if (!latest || latest.status === 'gone' || unpublishedAt <= latest.capturedAt) return latest;

		const number = latest.number + 1;
		const url = latest.lastSeenUrl;
		await sink.putSnapshot({
			key: outcome.key,
			number,
			status: 'gone',
			capturedAt: unpublishedAt,
			cause: 'replay',
			url,
		});
		outcome.stored += 1;
		return { number, status: 'gone', capturedAt: unpublishedAt, lastSeenUrl: url };
	};

	const replayVersions = async (page: PageToReplay, outcome: PageOutcome): Promise<void> => {
		const current = await xp.content(page.id, page.locale);
		if (!current) {
			logger.warn('XP has no content for a page. Nothing was replayed for it.', { key: outcome.key });
			return;
		}
		const { versions } = current;
		outcome.versions = versions.length;

		let latest = await sink.latestSnapshot(outcome.key);
		for (const [index, version] of versions.entries()) {
			const { until, unpublishedAt } = endOf(version, versions[index + 1]);
			// The archive already has everything from the time this version was the published one
			if (latest && until !== undefined && until <= latest.capturedAt) continue;

			// oxlint-disable-next-line no-await-in-loop -- the versions of a page are replayed in order
			latest = await replayVersion(page, version, until, latest, outcome);
			// oxlint-disable-next-line no-await-in-loop -- the versions of a page are replayed in order
			if (unpublishedAt) latest = await recordUnpublishing(unpublishedAt, latest, outcome);
		}
	};

	return async (page: PageToReplay): Promise<PageOutcome> => {
		const outcome: PageOutcome = {
			key: `${page.id}:${page.locale}`,
			versions: 0,
			renders: 0,
			stored: 0,
			unchanged: 0,
			skipped: 0,
			filesStored: 0,
			filesMissing: 0,
		};

		try {
			await replayVersions(page, outcome);
		} catch (error) {
			outcome.error = messageOf(error);
			logger.error('Could not replay a page', { key: outcome.key, reason: outcome.error });
		}
		return outcome;
	};
};
