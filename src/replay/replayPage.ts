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
import type { Audit, LeftOut } from './audit.ts';
import type { UnreadContent, VersionToRender } from './renderTimes.ts';
import { attachmentOf } from './versionedFiles.ts';
import { isMissingCommitTimeError, type XpClient, type XpContent, type XpVersion } from './xpClient.ts';

/** A page whose history is to be replayed: its content id, and the layer it is in. */
export type PageToReplay = {
	id: string;
	locale: string;
	/** Where the site serves the page now, such as `/aap`. The lines of the page in the audit get it as `path`. */
	publicPath?: string;
};

/**
 * What the replay of one page did.
 *
 * @example
 * ```ts
 * { key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', versions: 3, renders: 5, stored: 4, unchanged: 1, skipped: 0, leftOut: 0, filesStored: 2, filesMissing: 0 }
 * ```
 */
export type PageOutcome = {
	/** The key of the page in the archive: `<content id>:<locale>` */
	key: string;
	/** How many versions XP listed for the page */
	versions: number;
	/** How many times a version was rendered and compared with the latest snapshot */
	renders: number;
	/** How many snapshots were stored: `page` snapshots, and `gone` snapshots for the times the page was unpublished */
	stored: number;
	/** How many renders had the same content hash as the latest snapshot, so that nothing was stored for them */
	unchanged: number;
	/**
	 * How many versions and renders were left out: a version that is not a page, a version that XP no longer has, a
	 * version that was never the published one, a version or a render that XP can't return because the next version
	 * was saved, and, with `skipFailedRenders`, a version that could not be fetched or rendered
	 */
	skipped: number;
	/**
	 * How many lines the audit got for something that was left out: each version and each render in `skipped`, the
	 * changes to shared content that could not be followed, and each file that could not be stored. A file, and shared
	 * content that could not be read, get one line for the page, also when several renders met them.
	 */
	leftOut: number;
	filesStored: number;
	/** How many times a file could not be fetched as it was at the time, or could not be stored */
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
	/**
	 * Returns the times to render a version at. `createRenderTimeFinder()` makes it. It calls `onUnread` for shared
	 * content that it could not read, and went on without.
	 */
	renderTimesOf: (version: VersionToRender, onUnread: (unread: UnreadContent) => void) => Promise<string[]>;
	/** Returns the function that fetches a file as it was at a time. `createVersionedFileFetcher()` makes it. */
	fetchFileAsOf: (locale: string, time: string) => (fileUrl: string) => Promise<DownloadedFile>;
	/**
	 * @default false
	 * What to do with a version that can't be fetched from XP or rendered by the frontend, after every attempt. When
	 * false, the replay of the page stops there, and a later run tries again. When true, that render is left out with
	 * a warning, and the replay goes on with the next one. It can't be added later: a snapshot is never stored before
	 * one that the page already has.
	 *
	 * An answer from XP that lists a version without the time of its commit stops the replay of the page also when this
	 * is true. Without the time, the snapshots would get the wrong dates, and a later run can continue the page. See
	 * `isMissingCommitTimeError()`.
	 */
	skipFailedRenders?: boolean;
	/**
	 * @default nothing is recorded
	 * Where a line is stored for everything that is left out. `openAuditFile()` and `createOpenSearchAudit()` make it.
	 */
	audit?: Audit;
	/** @default nothing is logged */
	logger?: Logger;
	/**
	 * @default never
	 * Stops the replay of the page. It is checked before each version and before each render, so the page stops after
	 * the render it is on. The outcome then has `error`, and a later run continues the page after its latest snapshot.
	 */
	signal?: AbortSignal;
	/**
	 * @default 60_000
	 * How many milliseconds a page is replayed before the line `Replaying a page` is logged, and between two such
	 * lines. A page with thousands of versions takes hours, and logs nothing else until it is done.
	 */
	progressLogInterval?: number;
	/** @default the system clock. The clock that `progressLogInterval` is measured with. */
	now?: () => Date;
};

const SILENT_LOGGER: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const NO_AUDIT: Audit = { record: async () => {} };

// Stores a line in the audit for something that was left out of one page, and counts it. With `once`, the page gets
// the line only the first time it is called with that value: a file that can't be stored, and shared content that
// can't be read, are met again at each render and each version of the page.
type RecordLeftOut = (entry: LeftOut, once?: string) => Promise<void>;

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

// Returns the second that a time is in. XP reads a time in whole seconds.
//
// `wholeSecondOf('2026-03-01T00:00:00.700Z')` → `'2026-03-01T00:00:00'`
const wholeSecondOf = (time: string): string => time.slice(0, 19);

// Returns when a version stopped being the published version of the page, and whether that was because the page was
// unpublished. `until` is missing for the version that is published now. The time of a version is the time it became
// the published one.
//
// A version from 1 January, the next one from 1 March              → { until: 1 March }
// A version from 1 January, unpublished 1 February, next 1 March   → { until: 1 February, unpublishedAt: 1 February }
// The last version, never unpublished                              → {}
//
// An unpublishing that XP dates before the version, or at or after the next version, is not used.
const endOf = (version: XpVersion, next: XpVersion | undefined): { until?: string; unpublishedAt?: string } => {
	const { unpublishedAt } = version;
	if (
		unpublishedAt !== undefined &&
		unpublishedAt > version.publishedAt &&
		(!next || unpublishedAt < next.publishedAt)
	) {
		return { until: unpublishedAt, unpublishedAt };
	}
	return next ? { until: next.publishedAt } : {};
};

/**
 * Makes a function that replays the history of one page: it goes through the versions of the page that XP has, oldest
 * first, and stores a snapshot for each time the page changed.
 *
 * For each version:
 *
 * 1. The version is fetched from XP as it was when it became the published one, and `renderTimesOf` returns the times
 *    to render it at.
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
 * The time of a version is the time it became the published one, which `createXpClient()` gives as `publishedAt`. A
 * version that was saved on a Monday and published on the Tuesday is rendered as of the Tuesday, and its snapshot has
 * that time. The version before it was the published one until then. The `version` of a snapshot has the time the
 * version was saved, which is the time XP has for it. A version that was never the published one is left out.
 *
 * A version is not rendered as of a time at or after the time the next version was saved. XP makes a page for a time
 * from the version that was saved last at that time, so it would answer with the next version, which was not
 * published yet. Example: a page has a version from 1 January. Its next version was saved on 1 March and published on
 * 10 March, and a fragment on the page was changed on 5 March. The page as visitors saw it on 5 March is the first
 * version with the new fragment, and XP has no way to return it. The render for 5 March is left out, and the snapshot
 * from 10 March has both changes.
 *
 * A time that is not after the `capturedAt` of the latest snapshot of the page is left out. That is how a run
 * continues a page that an earlier run stopped in the middle of: it goes on after the last snapshot. It also means
 * that the replay stores nothing for a page that the live ingester has captured.
 *
 * Everything that is left out gets a line in `audit` before the replay goes on: a version or a render that is left
 * out, a version that was never the published one, shared content that could not be read, a file that could not be
 * stored, and a page that XP has no content for.
 * `LeftOut` in audit.ts lists what a line can be. A version that is left out can't be added later, so the line is the
 * only record of it. If the line can't be stored, the replay of the page stops.
 *
 * The function never rejects. When XP, the frontend, the sink or the audit fails, the replay of the page stops, and
 * the outcome has the reason as `error`.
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
 * // { key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', versions: 2, renders: 3, stored: 3, unchanged: 0, skipped: 0, leftOut: 0, filesStored: 0, filesMissing: 0 }
 * ```
 */
export const createPageReplayer = ({
	xp,
	sink,
	publicOrigin,
	renderTimesOf,
	fetchFileAsOf,
	skipFailedRenders = false,
	audit = NO_AUDIT,
	logger = SILENT_LOGGER,
	signal,
	progressLogInterval = 60_000,
	now = () => new Date(),
}: PageReplayerOptions) => {
	// Ends the replay of the page when `signal` is aborted. The error is the `error` of the outcome.
	const stopIfAborted = () => {
		if (signal?.aborted) {
			throw new Error(`The run was stopped before the page was done: ${messageOf(signal.reason)}`);
		}
	};
	// Parses a rendered page, stores its files, and stores a snapshot of it if its content hash differs from the hash
	// of the latest snapshot. Returns the summary of the latest snapshot of the page after that.
	const storeIfChanged = async (
		page: PageToReplay,
		version: XpVersion,
		rendered: { html: string; url: string; time: string },
		latest: SnapshotSummary | undefined,
		outcome: PageOutcome,
		leftOut: RecordLeftOut
	): Promise<SnapshotSummary> => {
		const { html, url, time } = rendered;
		const parsed = parsePage(html, { url });

		// Why each file could not be fetched or stored, by the URL of the file. `createLinkedFileStorer()` logs and
		// counts such a file, and doesn't return which file it was. The reason is therefore taken at the three calls
		// that can fail for a file: the archive is asked for it, it is fetched, and it is stored.
		const reasonNotStored = new Map<string, string>();
		const urlOfFile = new Map(parsed.files.map((file) => [file.id ?? file.url, file.url]));
		const noting = async <Result>(fileUrl: string, call: () => Promise<Result>): Promise<Result> => {
			try {
				return await call();
			} catch (error) {
				reasonNotStored.set(fileUrl, messageOf(error));
				throw error;
			}
		};
		const fetchFile = fetchFileAsOf(page.locale, time);

		// The files are stored before the hashes are compared, as the live ingester does. A file that could not be
		// fetched for an earlier render is then tried again, also when the page has not changed.
		const storeLinkedFiles = createLinkedFileStorer({
			sink: {
				...sink,
				getFile: (id) => noting(urlOfFile.get(id) ?? id, () => sink.getFile(id)),
				putFile: (file, bytes) => noting(file.url, () => sink.putFile(file, bytes)),
			},
			fetchFile: (fileUrl) => noting(fileUrl, () => fetchFile(fileUrl)),
			shouldStoreFile: isAttachmentInXp,
			logger,
		});
		const { filesStored, filesMissing } = await storeLinkedFiles(parsed, url, time);
		outcome.filesStored += filesStored;
		outcome.filesMissing += filesMissing;
		for (const [fileUrl, detail] of reasonNotStored) {
			// oxlint-disable-next-line no-await-in-loop -- the lines of a page are stored in order
			await leftOut(
				{ what: 'file', reason: 'not-stored', version: version.id, asOf: time, url: fileUrl, detail },
				`file ${fileUrl}`
			);
		}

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
			// The time XP has for the version, which is the time it was saved. `capturedAt` has the time it was
			// rendered as of.
			version: { id: version.id, time: version.savedAt },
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
	//
	// `until` is when the version stopped being the published one, and `nextSavedAt` is when the next version of the
	// page was saved. The second is before the first when the next version was saved before it was published.
	const replayVersion = async (
		page: PageToReplay,
		version: XpVersion,
		until: string | undefined,
		nextSavedAt: string | undefined,
		latestBefore: SnapshotSummary | undefined,
		outcome: PageOutcome,
		leftOut: RecordLeftOut,
		logProgress: () => void
	): Promise<SnapshotSummary | undefined> => {
		const fetchAt = (time: string) => xp.content(version.contentId, version.locale, { id: version.id, time });

		// Whether XP can return the version as of a time: only for a time before the second in which the next version
		// was saved. XP makes a page for a time from the version that was saved last at that time, and it reads both
		// times in whole seconds. From the second in which the next version was saved, it answers with the page as that
		// version has it, and that version was not published yet.
		//
		// Example: the next version was saved on 1 March at 00:00:00.700, and published on 10 March. XP can return this
		// version as of 28 February, and not as of 1 March at 00:00:00.200 or as of 5 March.
		const canBeRenderedAsOf = (time: string) =>
			nextSavedAt === undefined || wholeSecondOf(time) < wholeSecondOf(nextSavedAt);

		// Leaves out the version, or one render of it, after XP or the frontend failed for it: with a line in the
		// audit, a warning and a count. That is with `skipFailedRenders`. Without it, and when XP sent no time of a
		// commit, the error is thrown again, and the replay of the page stops.
		const leaveOut = async (error: unknown, entry: LeftOut & { asOf: string; detail: string }): Promise<void> => {
			if (!skipFailedRenders || isMissingCommitTimeError(error)) throw error;
			await leftOut(entry);
			logger.warn('Could not render a version. It was left out.', {
				key: outcome.key,
				version: version.id,
				asOf: entry.asOf,
				reason: entry.detail,
			});
			outcome.skipped += 1;
		};

		// A version whose next version was saved before it became the published one, or in the same second, and was
		// published after that. As a rule it is a version that was scheduled, and edited before the time it was scheduled
		// for. XP can return it as of no time at which it was the published one.
		if (!canBeRenderedAsOf(version.publishedAt)) {
			await leftOut({
				what: 'version',
				reason: 'next-version-saved',
				version: version.id,
				asOf: version.publishedAt,
			});
			logger.warn('XP can not return a version as it was when it was the published one. It was left out.', {
				key: outcome.key,
				version: version.id,
				asOf: version.publishedAt,
			});
			outcome.skipped += 1;
			return latestBefore;
		}

		// The version as it was when it became the published one. Its raw content has the ids of the shared content it
		// uses, and its render props have the id of the editorial page that an office page shows.
		let atOwnTime: XpContent | undefined;
		try {
			atOwnTime = await fetchAt(version.publishedAt);
		} catch (error) {
			const detail = messageOf(error);
			await leaveOut(error, {
				what: 'version',
				reason: 'not-read',
				version: version.id,
				asOf: version.publishedAt,
				detail,
			});
			return latestBefore;
		}
		const pageAtOwnTime = pageIn(atOwnTime);
		if (!atOwnTime || !pageAtOwnTime) {
			await leftOut({
				what: 'version',
				reason: atOwnTime ? 'not-a-page' : 'no-content',
				version: version.id,
				asOf: version.publishedAt,
			});
			logger.info('A version is not a page. It was left out.', { key: outcome.key, version: version.id });
			outcome.skipped += 1;
			return latestBefore;
		}

		let times = [version.publishedAt];
		// The shared content that the version uses and that XP could not return
		const unread: UnreadContent[] = [];
		try {
			times = await renderTimesOf(
				{
					raw: atOwnTime.raw,
					renderProps: pageAtOwnTime.renderProps,
					locale: page.locale,
					time: version.publishedAt,
					until,
				},
				(content) => {
					unread.push(content);
				}
			);
		} catch (error) {
			if (!skipFailedRenders || isMissingCommitTimeError(error)) throw error;
			const reason = messageOf(error);
			await leftOut({ what: 'shared-content', reason: 'not-followed', version: version.id, detail: reason });
			logger.warn(
				'Could not find the changes to the shared content of a version. It is rendered at its own time only.',
				{
					key: outcome.key,
					version: version.id,
					reason,
				}
			);
		}
		for (const { content, version: contentVersion, reason } of unread) {
			// oxlint-disable-next-line no-await-in-loop -- the lines of a page are stored in order
			await leftOut(
				{
					what: 'shared-content',
					reason: 'not-read',
					version: version.id,
					content,
					...(contentVersion === undefined ? {} : { contentVersion }),
					detail: reason,
				},
				`shared content ${content} ${contentVersion ?? ''}`
			);
		}

		let latest = latestBefore;
		for (const time of times) {
			stopIfAborted();
			// The archive already has the page as it was at this time, or at a later time
			if (latest && time <= latest.capturedAt) continue;
			// A change to shared content from after the next version was saved, and before it was published
			if (!canBeRenderedAsOf(time)) {
				// oxlint-disable-next-line no-await-in-loop -- the lines of a page are stored in order
				await leftOut({ what: 'render', reason: 'next-version-saved', version: version.id, asOf: time });
				outcome.skipped += 1;
				continue;
			}

			// What XP has for the version as of this time. It is undefined until XP has answered.
			let atTime: XpContent | undefined;
			let rendered: { html: string; url: string; time: string } | undefined;
			try {
				// oxlint-disable-next-line no-await-in-loop -- the renders of a page are stored in order
				atTime = time === version.publishedAt ? atOwnTime : await fetchAt(time);
				const pageAtTime = pageIn(atTime);
				if (pageAtTime) {
					// oxlint-disable-next-line no-await-in-loop -- the renders of a page are stored in order
					const html = await xp.render(pageAtTime.renderProps, page.locale);
					rendered = { html, url: new URL(pageAtTime.publicPath, publicOrigin).href, time };
				}
			} catch (error) {
				const detail = messageOf(error);
				// oxlint-disable-next-line no-await-in-loop -- the renders of a page are stored in order
				await leaveOut(error, { what: 'render', reason: 'not-rendered', version: version.id, asOf: time, detail });
				continue;
			}
			if (!rendered) {
				// oxlint-disable-next-line no-await-in-loop -- the renders of a page are stored in order
				await leftOut({
					what: 'render',
					reason: atTime ? 'not-a-page' : 'no-content',
					version: version.id,
					asOf: time,
				});
				outcome.skipped += 1;
				continue;
			}

			outcome.renders += 1;
			// oxlint-disable-next-line no-await-in-loop -- the renders of a page are stored in order
			latest = await storeIfChanged(page, version, rendered, latest, outcome, leftOut);
			logProgress();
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

	const replayVersions = async (page: PageToReplay, outcome: PageOutcome, leftOut: RecordLeftOut): Promise<void> => {
		// When the replay of the page started, or when it last logged where it is
		let loggedAt = now().getTime();
		const current = await xp.content(page.id, page.locale);
		if (!current) {
			await leftOut({ what: 'page', reason: 'no-content' });
			logger.warn('XP has no content for a page. Nothing was replayed for it.', { key: outcome.key });
			return;
		}
		const { versions, notPublic } = current;
		outcome.versions = versions.length + notPublic.length;

		let latest = await sink.latestSnapshot(outcome.key);
		for (const { id, publishedAt, reason } of notPublic) {
			// The archive has the page from the time the version was scheduled for, or from a later time, so an
			// earlier run has gone through the version
			if (latest && publishedAt <= latest.capturedAt) continue;

			// oxlint-disable-next-line no-await-in-loop -- the lines of a page are stored in order
			await leftOut({ what: 'version', reason, version: id, asOf: publishedAt });
			logger.info('A version has never been the published one. It was left out.', {
				key: outcome.key,
				version: id,
				reason,
			});
			outcome.skipped += 1;
		}

		// Logs where the replay of the page is, when it has gone on for `progressLogInterval` since it started or since the
		// last such line. It is called after each render and after each version.
		//
		// → Replaying a page { key: 'db0621fa-…:no', path: '/no/…/nav-okonomi-stonad', atVersion: 150, ofVersions: 3000, renders: 149, stored: 14, unchanged: 135, skipped: 0 }
		let atVersion = 0;
		const logProgress = () => {
			const time = now().getTime();
			if (time - loggedAt < progressLogInterval) return;
			loggedAt = time;
			const { key, renders, stored, unchanged, skipped } = outcome;
			logger.info('Replaying a page', {
				key,
				...(page.publicPath === undefined ? {} : { path: page.publicPath }),
				atVersion,
				ofVersions: versions.length,
				renders,
				stored,
				unchanged,
				skipped,
			});
		};

		for (const [index, version] of versions.entries()) {
			stopIfAborted();
			atVersion = index + 1;
			const next = versions[index + 1];
			const { until, unpublishedAt } = endOf(version, next);
			// The archive already has everything from the time this version was the published one
			if (latest && until !== undefined && until <= latest.capturedAt) continue;

			// oxlint-disable-next-line no-await-in-loop -- the versions of a page are replayed in order
			latest = await replayVersion(page, version, until, next?.savedAt, latest, outcome, leftOut, logProgress);
			// oxlint-disable-next-line no-await-in-loop -- the versions of a page are replayed in order
			if (unpublishedAt) latest = await recordUnpublishing(unpublishedAt, latest, outcome);
			logProgress();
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
			leftOut: 0,
			filesStored: 0,
			filesMissing: 0,
		};
		// What the page has a line for, of the things that get one line for a page
		const recordedOnce = new Set<string>();
		const leftOut: RecordLeftOut = async (entry, once) => {
			if (once !== undefined) {
				if (recordedOnce.has(once)) return;
				recordedOnce.add(once);
			}
			await audit.record({
				kind: 'left-out',
				key: outcome.key,
				...(page.publicPath === undefined ? {} : { path: page.publicPath }),
				...entry,
			});
			outcome.leftOut += 1;
		};

		try {
			await replayVersions(page, outcome, leftOut);
		} catch (error) {
			outcome.error = messageOf(error);
			logger.error('Could not replay a page', { key: outcome.key, reason: outcome.error });
		}
		return outcome;
	};
};
