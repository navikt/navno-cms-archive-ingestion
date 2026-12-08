// Calls the archive services of Enonic XP, and has the frontend render a version of a page.
import pRetry, { AbortError } from 'p-retry';
import { z } from 'zod';
import { messageOf, type Logger } from '../ingest.ts';

/** The options of `createXpClient()`. */
export type XpClientOptions = {
	/** The origin of Enonic XP, such as `https://www.nav.no` */
	origin: string;
	/** The frontend's endpoint for rendering the props it is given, such as `http://nav-enonicxp-frontend/render-from-props` */
	renderUrl: string;
	/** The value XP and the frontend expect in the `secret` header */
	secret: string;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default 60_000
	 * How long to wait for one answer, in milliseconds
	 */
	timeout?: number;
	/**
	 * @default 2
	 * How many more times a request is sent after it has failed. An answer in the 400s is not asked for again, apart
	 * from 408 and 429: XP would answer the same.
	 */
	retries?: number;
	/**
	 * @default 1000
	 * How long to wait before the second attempt, in milliseconds. The wait before the third attempt is four times
	 * longer.
	 */
	retryDelay?: number;
	/**
	 * @default () => new Date()
	 * The clock. A version that XP has scheduled for a later time than this is not public yet.
	 */
	now?: () => Date;
	/**
	 * @default nothing is logged
	 * Where the client logs each answer from XP that lists a version without the time of its commit, and the answer
	 * after it that has the times
	 */
	logger?: Logger;
};

/**
 * One entry in XP's list of published content.
 *
 * @example
 * `{ id: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'en', type: 'no.nav.navno:content-page-with-sidemenus', publicPath: '/aap/en' }`
 *
 * `{ id: '0c1d2e3f-0000-4000-8000-000000000001', locale: 'no', type: 'portal:fragment' }`
 */
export type XpNode = {
	id: string;
	/** The layer the content is in. XP lists content only in the layers it is localized in. */
	locale: string;
	/** The content type, such as `no.nav.navno:main-article` or `portal:fragment` */
	type: string;
	/** Where the site serves the content, such as `/aap` or `/aap/en`. Only content that is a page has it. */
	publicPath?: string;
};

/**
 * One version of content in XP that has been the published one: the version that the site served.
 *
 * @example
 * A version that was saved on Monday 2 November 2026 and published the day after:
 *
 * `{ id: '0a1b2c', contentId: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no', publishedAt: '2026-11-03T08:00:00.000Z', savedAt: '2026-11-02T15:07:37.045Z' }`
 */
export type XpVersion = {
	/** The id of the version */
	id: string;
	/**
	 * The id and the layer of the content that the version is a version of. They are the ones to ask XP for the version
	 * with. For a version from before XP got layers, they differ from the id and the layer of the content as it is now.
	 */
	contentId: string;
	locale: string;
	/**
	 * When the version became the published one, as `2026-11-03T08:00:00.000Z`: the form the archive writes every time
	 * in. It is the time the version was published, or the time it was scheduled for when that is later. When the time
	 * of its commit can't be the time it was published, it is the time the version was saved: see `createXpClient()`.
	 */
	publishedAt: string;
	/** When the version was saved. It is the time that XP has as the `timestamp` of the version. */
	savedAt: string;
	/** When the content was unpublished, if that was the next thing that happened to it after this version */
	unpublishedAt?: string;
};

/**
 * A version that XP lists, and that has never been the published one.
 *
 * - `never-public`: the version was scheduled, and the content was unpublished, or its next version was published,
 *   before the time it was scheduled for.
 * - `not-public-yet`: the version is scheduled for a time that has not come.
 *
 * Its `publishedAt` is the time it was scheduled for.
 *
 * @example
 * A version that was saved on Monday 2 November 2026 and scheduled for the Friday, of content that was unpublished on
 * the Wednesday:
 *
 * `{ id: '0a1b2c', contentId: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no', publishedAt: '2026-11-06T07:00:00.000Z', savedAt: '2026-11-02T15:07:37.045Z', unpublishedAt: '2026-11-04T09:00:00.000Z', reason: 'never-public' }`
 */
export type NotPublicVersion = XpVersion & { reason: 'never-public' | 'not-public-yet' };

/** What XP answers for one piece of content, or for one version of it. */
export type XpContent = {
	/** The content as XP stores it. It has the ids of the other content it uses. */
	raw: Record<string, unknown>;
	/** What the frontend renders the page from. Missing for content that can't be rendered as a page. */
	renderProps?: Record<string, unknown>;
	/** The versions of the content that have been the published one, oldest first */
	versions: XpVersion[];
	/** The versions that XP lists, and that have never been the published one, oldest first */
	notPublic: NotPublicVersion[];
	/** Where the site served this version, such as `/aap` or `/aap/en`. Missing for content that is not a page. */
	publicPath?: string;
};

/** What `createXpClient()` returns. */
export type XpClient = {
	/** Lists the layers XP has, by their locales: `['no', 'nn', 'en', 'se']`. */
	locales: () => Promise<string[]>;
	/**
	 * Lists all content that is published in a layer now, and localized in it.
	 *
	 * XP answers with at most 2000 nodes at a time, and looks up each of them, so a layer takes minutes. `onBatch` is
	 * called after each answer, with the number of nodes that are listed so far.
	 */
	listNodes: (locale: string, onBatch?: (listed: number) => void) => Promise<XpNode[]>;
	/**
	 * Fetches content. Without `version`, XP answers with the version that is published now, or the last one that was.
	 * With `version`, it answers with that version, and with everything the version uses (fragments, global values
	 * and so on) as it was at `version.time`.
	 *
	 * XP makes the render props for a time from the version of the content that was the last one saved at that time.
	 * They are the render props of the version that was asked for only when `version.time` is before the time the next
	 * version of the content was saved.
	 *
	 * Every version that XP lists has a commit, and XP sends the time of it. An answer that lists a version without that
	 * time is a failed answer, and is asked for again like one. When no attempt gets the times, the method rejects with
	 * an error that `isMissingCommitTimeError()` returns true for.
	 *
	 * @returns Undefined if XP has no such content or no such version
	 */
	content: (id: string, locale: string, version?: { id: string; time: string }) => Promise<XpContent | undefined>;
	/** Fetches the bytes of one version of a media item, such as a PDF. */
	attachment: (id: string, locale: string, versionId: string) => Promise<{ bytes: Uint8Array; mediaType?: string }>;
	/**
	 * Has the frontend render a page from its render props, and returns the HTML.
	 *
	 * @param locale The layer the page is in. The rendered page gets it in its `contentLayer` meta tag.
	 */
	render: (renderProps: Record<string, unknown>, locale: string) => Promise<string>;
};

// The path of the services that nav-enonicxp has for the archive. They all require the same secret.
const ARCHIVE_SERVICES_PATH = '/_/service/no.nav.navno/externalArchive/';

// The most entries XP returns in one answer from `nodeList`
const NODES_PER_REQUEST = 2000;

const localesSchema = z.object({ locales: z.array(z.string()) });

const nodeListSchema = z.object({
	nodes: z.array(z.object({ id: z.string(), locale: z.string(), type: z.string(), publicPath: z.string().optional() })),
	nextAfter: z.string(),
	hasMore: z.boolean(),
});

const contentSchema = z.object({
	contentRaw: z.record(z.string(), z.unknown()),
	contentRenderProps: z.record(z.string(), z.unknown()).nullish(),
	versions: z.array(
		z.object({
			versionId: z.string(),
			nodeId: z.string().optional(),
			locale: z.string().optional(),
			timestamp: z.string(),
			unpublishedTime: z.string().optional(),
			// XP sends the `publish.from` of the version as `publishFromTime`, and the time of its commit as
			// `committedTime`. It sends no `committedTime` when it can't read the commit, and XP on a branch without
			// `withCommittedTime()` sends none at all.
			publishFromTime: z.string().nullish(),
			committedTime: z.string().nullish(),
			// The id of the commit. Only the error and the log for a version without the time of its commit use it.
			commitId: z.string().nullish(),
		})
	),
	publicPath: z.string().optional(),
});

// One version as XP's `content` service lists it
type SentVersion = z.infer<typeof contentSchema>['versions'][number];

// Whether XP sent the time of the commit of a version
const hasCommitTime = (sent: SentVersion): sent is SentVersion & { committedTime: string } =>
	typeof sent.committedTime === 'string' && sent.committedTime !== '';

// Writes a time from XP in the form the archive writes every time in: ISO 8601 in UTC with three decimals. XP writes
// a time with no, three, six or nine decimals. The archive compares times as strings, and that only compares the
// times when they all have the same form.
//
// `toArchiveTime('2026-11-03T15:07:37.045790143Z')` → `'2026-11-03T15:07:37.045Z'`
// `toArchiveTime('2026-11-03T15:07:37Z')` → `'2026-11-03T15:07:37.000Z'`
const toArchiveTime = (time: string, what: string): string => {
	const date = new Date(time);
	if (Number.isNaN(date.getTime())) throw new Error(`XP sent a time that can't be read for ${what}: ${time}`);
	return date.toISOString();
};

// Writes a time for the `time` parameter of XP's `content` service: in whole seconds, with the `Z`.
//
// XP cuts a time at its first `.` before it reads it (getUnixTimeFromDateTimeString in nav-enonicxp). So it compares
// times in whole seconds, and a time with decimals loses its `Z` as well. A time without a `Z` is UTC to the runtime
// XP has now, and local time to a runtime that follows the JavaScript standard of today. A time in whole seconds is
// not cut, so it is the same time to both.
//
// `toXpTime('2026-11-03T15:07:37.045Z')` → `'2026-11-03T15:07:37Z'`
const toXpTime = (time: string): string => `${time.slice(0, 19)}Z`;

// One version as XP lists it, with its times in the form the archive writes every time in
type ListedVersion = {
	id: string;
	contentId: string;
	locale: string;
	savedAt: string;
	// The time of the commit of the version. A publish makes a commit for the versions that it pushes to master.
	committedAt: string;
	// The `publish.from` of the version
	publishFrom?: string;
	unpublishedAt?: string;
};

// Returns the earlier of two times. A time that is missing counts as later than any time.
//
// `earlierOf('2026-03-01T00:00:00.000Z', undefined)` → `'2026-03-01T00:00:00.000Z'`
const earlierOf = (a: string | undefined, b: string | undefined) =>
	a !== undefined && (b === undefined || a < b) ? a : b;

// Sorts the versions that XP lists by the time they were saved, and splits them into the versions that have been the
// published one, each with the time it became that, and the versions that have not.
//
// XP has three times for a version: the time it was saved, the time of the commit that pushed it to master, and its
// `publish.from`. Content that is online gets no new version when an edit of it is published: the version that was
// saved is pushed as it is, which can be days later. Content that is scheduled is pushed when it is scheduled, and the
// site serves it from its `publish.from`. A version therefore became the published one at the later of the time it was
// pushed and its `publish.from`.
//
// Saved Monday 14:00, committed Tuesday 09:00, `publish.from` in January   → published Tuesday 09:00
// Saved Monday 14:00, committed Monday 14:00, `publish.from` Friday 08:00  → published Friday 08:00
// The second one, when the content was unpublished on the Wednesday        → `never-public`
// The second one, when it is Wednesday now                                 → `not-public-yet`
//
// The time of a commit is used only when it can be the time the version was published: after the version was saved,
// before the next version was saved, and before the content was unpublished. A publish pushes the version that was
// saved last, so a version was not published after the next one was saved. XP gives a version the id of a later
// commit when the version is committed again, and such a commit is not the publish of the version. For a commit that
// is not used, the version counts as pushed when it was saved.
//
// A version was never public when the content was unpublished, or the next version was pushed, at or before the time
// the version would have become the published one.
const datedVersions = (listed: ListedVersion[], now: string): Pick<XpContent, 'versions' | 'notPublic'> => {
	// XP lists the newest version first
	const sorted = listed.toSorted((a, b) => a.savedAt.localeCompare(b.savedAt));

	// Each version with the time it was pushed to master, and the time the content was unpublished after it
	const pushes = sorted.map((listedVersion, index) => {
		const { savedAt, committedAt, unpublishedAt } = listedVersion;
		// An unpublishing that XP dates at or before the time the version was saved is not an unpublishing of it
		const unpublishedAfterSave = unpublishedAt !== undefined && unpublishedAt > savedAt ? unpublishedAt : undefined;
		const savedNextOrUnpublishedAt = earlierOf(sorted[index + 1]?.savedAt, unpublishedAfterSave);
		const isPublishOfVersion =
			committedAt > savedAt && (savedNextOrUnpublishedAt === undefined || committedAt < savedNextOrUnpublishedAt);
		return { listedVersion, pushedAt: isPublishOfVersion ? committedAt : savedAt, unpublishedAfterSave };
	});

	const versions: XpVersion[] = [];
	const notPublic: NotPublicVersion[] = [];
	for (const [index, { listedVersion, pushedAt, unpublishedAfterSave }] of pushes.entries()) {
		const { id, contentId, locale, savedAt, publishFrom, unpublishedAt } = listedVersion;
		const publishedAt = publishFrom !== undefined && publishFrom > pushedAt ? publishFrom : pushedAt;
		// When the version stopped being the one in master
		const replacedAt = earlierOf(unpublishedAfterSave, pushes[index + 1]?.pushedAt);
		const version: XpVersion = {
			id,
			contentId,
			locale,
			publishedAt,
			savedAt,
			...(unpublishedAt === undefined ? {} : { unpublishedAt }),
		};

		if (replacedAt !== undefined && publishedAt >= replacedAt) notPublic.push({ ...version, reason: 'never-public' });
		else if (publishedAt > now) notPublic.push({ ...version, reason: 'not-public-yet' });
		else versions.push(version);
	}
	return { versions, notPublic };
};

// Returns the render props with the `valueItems` of the raw content, when the render props have an empty list of
// them. Returns the render props unchanged otherwise.
//
// A set of global values is rendered from its `valueItems`. For some versions XP sends an empty `valueItems` in the
// render props, although the raw content has the items. `createXpSource()` and the viewer have the same workaround.
//
// `withValueItems({ data: { valueItems: [] } }, { data: { valueItems: [{ key: 'grunnbelop' }] } })`
// → `{ data: { valueItems: [{ key: 'grunnbelop' }] } }`
const withValueItems = (
	renderProps: Record<string, unknown>,
	rawContent: Record<string, unknown>
): Record<string, unknown> => {
	const renderData = z.record(z.string(), z.unknown()).safeParse(renderProps.data).data;
	const rawValueItems = z.object({ valueItems: z.array(z.unknown()) }).safeParse(rawContent.data).data?.valueItems;
	const hasEmptyValueItems = Array.isArray(renderData?.valueItems) && renderData.valueItems.length === 0;
	if (!renderData || !hasEmptyValueItems || !rawValueItems) return renderProps;
	return { ...renderProps, data: { ...renderData, valueItems: rawValueItems } };
};

// The most characters of the body of a failed answer that are put in the message of an error
const MAX_REASON_LENGTH = 300;

// Returns what the body of a failed answer says about why it failed, as one line of text for the message of an error.
// XP's services answer with JSON that has the reason as `msg` or `message`. An HTML page gives its title, or its text
// when it has no title.
//
// A body of `{"msg":"Invalid locale specified: xx"}` → `'Invalid locale specified: xx'`
// A body of `<html><head><title>Feilside - www.nav.no</title></head><body>…</body></html>` → `'Feilside - www.nav.no'`
// A body of `<html><body><h1>500</h1><p>TypeError: x is undefined</p></body></html>` → `'500 TypeError: x is undefined'`
// An empty body, or a body that can't be read → `''`
//
// On 2026-12-01, XP in dev answered each 500 with the error page of the site, which has nothing about the error. Its
// first 300 characters were its menu, so the title is what is used of a page that has one.
const reasonIn = async (response: Response): Promise<string> => {
	const body = await response.text().catch(() => '');
	let reason = body;
	try {
		const { msg, message } = JSON.parse(body) as { msg?: unknown; message?: unknown };
		if (typeof msg === 'string') reason = msg;
		else if (typeof message === 'string') reason = message;
	} catch {
		// Not JSON. The body is read as text or as an HTML page.
	}

	const title = /<title[^>]*>([^<]*)<\/title>/i.exec(reason)?.[1];
	const line = (title ?? reason)
		.replace(/<!--[^]*?-->/g, ' ')
		.replace(/<(script|style)\b[^]*?<\/\1>/gi, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	return line.length > MAX_REASON_LENGTH ? `${line.slice(0, MAX_REASON_LENGTH)}…` : line;
};

const SILENT_LOGGER: Logger = { info: () => {}, warn: () => {}, error: () => {} };

// The most versions without the time of a commit that the error and a warning name
const MAX_NAMED_VERSIONS = 3;

// An answer from XP's `content` service that listed a version without the time of its commit
type AnswerWithoutCommitTimes = {
	// When the answer came, by the clock of the client
	at: string;
	// How many versions the answer listed
	listed: number;
	// The versions that had no time of a commit, newest first, as XP lists them
	versions: SentVersion[];
};

// Returns the headers of an answer, for the log. They can show which server, or which cache, answered. `set-cookie` is
// left out: a cookie can identify a session.
//
// The headers `content-type: application/json` and `set-cookie: JSESSIONID=1a2b` → `{ 'content-type': 'application/json' }`
const headersOf = (response: Response): Record<string, string> =>
	Object.fromEntries([...response.headers].filter(([header]) => header !== 'set-cookie'));

// Names the first versions in a list of versions without the time of a commit, each with its commit, for the error.
//
// `namedVersions([{ versionId: 'v2', commitId: 'c2', timestamp: … }, { versionId: 'v1', timestamp: … }])`
// → `'v2 (commit c2), v1 (no commit)'`
const namedVersions = (versions: SentVersion[]): string => {
	const named = versions
		.slice(0, MAX_NAMED_VERSIONS)
		.map(({ versionId, commitId }) => `${versionId} (${commitId ? `commit ${commitId}` : 'no commit'})`)
		.join(', ');
	const more = versions.length - MAX_NAMED_VERSIONS;
	return more > 0 ? `${named}, and ${more} more` : named;
};

// The errors that `content()` has rejected with for answers that listed a version without the time of its commit
const missingCommitTimeErrors = new WeakSet<Error>();

/**
 * Tells whether an error is the one that `XpClient.content()` rejects with when XP has listed a version without the
 * time of its commit. The replay stops the page for such an error, also when it leaves out what XP fails for in other
 * ways: without the time, the snapshots would get the wrong dates, and a later run can continue the page.
 *
 * @example
 * ```ts
 * // XP lists the versions of the page without `committedTime` in every answer
 * const error = await xp.content('7135fcc5-e9f6-4c55-93d0-dcaba21c2beb', 'en').catch((error: unknown) => error);
 * isMissingCommitTimeError(error); // true
 *
 * isMissingCommitTimeError(new Error("XP's content service answered 500 for 7135fcc5-…:en")); // false
 * ```
 */
export const isMissingCommitTimeError = (error: unknown): boolean =>
	error instanceof Error && missingCommitTimeErrors.has(error);

// Makes the error that `content()` rejects with when it got answers that listed a version without the time of its
// commit, and no answer with the times. `elsewhere` is what XP sent when it was asked for other content after that.
// `lastAttempt` is the reason the last attempt failed, when that was not such an answer.
//
// `XP sent no time of the commit for 34 of the 34 versions in its answer for 7135fcc5-…:en, in 3 answers, from
// 2026-12-08T13:40:01.123Z to 2026-12-08T13:40:06.456Z. Versions without it: a491e3bf-… (commit 4f3e…), …, and 31
// more. XP sent the times for 0c1d…:no at 2026-12-08T13:39:58.000Z, and sends them for it now.`
const missingCommitTimeError = (
	name: string,
	answers: { count: number; first: AnswerWithoutCommitTimes; last: AnswerWithoutCommitTimes },
	elsewhere: string,
	lastAttempt: string | undefined
): Error => {
	const { count, first, last } = answers;
	const when = count === 1 ? `in 1 answer, at ${first.at}` : `in ${count} answers, from ${first.at} to ${last.at}`;
	const error = new Error(
		`XP sent no time of the commit for ${last.versions.length} of the ${last.listed} versions in its answer for ` +
			`${name}, ${when}. Versions without it: ${namedVersions(last.versions)}. ${elsewhere}` +
			(lastAttempt === undefined ? '' : ` The last attempt failed: ${lastAttempt}`)
	);
	missingCommitTimeErrors.add(error);
	return error;
};

/**
 * Makes a client for the services that the replay uses: XP's `locales`, `nodeList`, `content` and `attachment`, and
 * the frontend's `/render-from-props`. Every request has the secret in its `secret` header.
 *
 * A request that fails is sent again, twice by default. That covers a timeout, a network error and an answer in the
 * 500s. After the last attempt the method rejects with the error.
 *
 * Every time that the client returns is written as the archive writes it, with three decimals. A time that is sent to
 * XP is written in whole seconds, because XP reads no more of it.
 *
 * The dates in the archive are made from the time of the commit of each version, which XP's `content` service sends as
 * `committedTime`. An answer that lists a version without it is a failed answer, as an answer of 500 is, and is asked
 * for again. Each such answer is logged as a warning, with the versions, their commits and the headers of the answer.
 * When no answer has the times, the client asks XP once for the content of the last answer that had them, to tell a
 * problem with all of XP from a problem with some content. It then rejects with an error that has what it found, and
 * that `isMissingCommitTimeError()` returns true for. On 2026-12-08, XP in dev had sent the times for a run during the
 * night, and none for the same page that afternoon.
 *
 * `content()` returns the versions of the content in two lists. `versions` has the ones that have been the published
 * one, each with the time it became that as `publishedAt`: the time of the commit that published it, or its
 * `publish.from` when that is later. A version that was saved on a Monday and published on the Tuesday has the Tuesday,
 * and a version that was scheduled for a Friday has the Friday. `notPublic` has the versions that XP lists and that
 * were never the published one: a version that was scheduled, of content that was unpublished or changed before that
 * time, and a version that is scheduled for a time after `now`.
 *
 * @example
 * ```ts
 * const xp = createXpClient({
 * 	origin: 'https://www.nav.no',
 * 	renderUrl: 'http://nav-enonicxp-frontend/render-from-props',
 * 	secret: process.env.SERVICE_SECRET,
 * });
 *
 * const current = await xp.content('baf59cae-6de9-48fb-b8fb-4d873a275112', 'no');
 * // XP lists two versions. The second was saved on 2 November 2026, and the commit that published it is from the day
 * // after.
 * current?.versions;
 * // [{ id: '7d1e', contentId: 'baf59cae-…', locale: 'no', publishedAt: '2024-03-01T12:00:00.000Z', savedAt: '2024-03-01T12:00:00.000Z' },
 * //  { id: '0a1b', contentId: 'baf59cae-…', locale: 'no', publishedAt: '2026-11-03T08:00:00.000Z', savedAt: '2026-11-02T15:07:37.045Z' }]
 * current?.notPublic; // []
 *
 * // The first version, with its fragments and global values as they were on 1 June 2024
 * const version = await xp.content('baf59cae-…', 'no', { id: '7d1e', time: '2024-06-01T00:00:00.000Z' });
 * // Requests …/externalArchive/content?id=baf59cae-…&locale=no&versionId=7d1e&time=2024-06-01T00%3A00%3A00Z
 *
 * if (version?.renderProps) await xp.render(version.renderProps, 'no'); // '<!DOCTYPE html>…'
 * ```
 */
export const createXpClient = ({
	origin,
	renderUrl,
	secret,
	fetch = globalThis.fetch,
	timeout = 60_000,
	retries = 2,
	retryDelay = 1000,
	now = () => new Date(),
	logger = SILENT_LOGGER,
}: XpClientOptions): XpClient => {
	// Runs one request, with the reading of its answer, until it resolves: at most `retries` more times after the
	// first. The answer is read inside the attempt, so an answer that is cut short is asked for again. The attempt gets
	// its number, which is 1 for the first.
	const withRetries = <Result>(attempt: (attemptNumber: number) => Promise<Result>): Promise<Result> =>
		pRetry(attempt, { retries, factor: 4, minTimeout: retryDelay });

	// The content of the last answer from the `content` service that listed versions, each with the time of its commit,
	// and when that answer came
	let lastWithCommitTimes: { id: string; locale: string; at: string } | undefined;

	// Sends one request, and returns the answer if it is 2xx or 404. 404 is an answer and not a failure: XP has no
	// such content.
	//
	// For any other answer, and when no answer comes, it throws an error with the message that `describeFailure`
	// makes from what happened: `answered 500`, or `did not answer (fetch failed)` for a network error or a timeout.
	// What the body of the answer says about why comes after it: `XP's content service answered 500 for baf59cae-…:no:
	// TypeError: x is undefined`. Without it, the reason for a 500 is only in the log of XP.
	// An answer in the 400s is the same on the next attempt, apart from 408 and 429, so it ends the attempts.
	const send = async (
		url: URL | string,
		init: { method?: string; headers?: Record<string, string>; body?: string },
		describeFailure: (whatHappened: string) => string
	): Promise<Response> => {
		const response = await fetch(url, {
			...init,
			headers: { secret, ...init.headers },
			signal: AbortSignal.timeout(timeout),
		}).catch((error: unknown) => {
			// The message of a network error or a timeout doesn't have what was asked for
			throw new Error(describeFailure(`did not answer (${messageOf(error)})`));
		});
		if (response.ok || response.status === 404) return response;

		const reason = await reasonIn(response);
		const error = new Error(describeFailure(`answered ${response.status}`) + (reason === '' ? '' : `: ${reason}`));
		const isSameNextTime = response.status < 500 && response.status !== 408 && response.status !== 429;
		throw isSameNextTime ? new AbortError(error) : error;
	};

	// Calls one of XP's archive services, and returns the answer. `name` is what was asked for. It is the last part of
	// the error for a request that failed: `XP's content service answered 500 for baf59cae-…:no`.
	const callService = (
		service: string,
		params: Record<string, string | undefined>,
		name: string
	): Promise<Response> => {
		const url = new URL(ARCHIVE_SERVICES_PATH + service, origin);
		for (const [parameter, value] of Object.entries(params)) {
			if (value !== undefined) url.searchParams.set(parameter, value);
		}
		return send(url, {}, (whatHappened) => `XP's ${service} service ${whatHappened} for ${name}`);
	};

	// Calls one of XP's archive services, and returns the JSON of the answer. Undefined when XP answers 404.
	const fetchJson = (service: string, params: Record<string, string | undefined>, name: string): Promise<unknown> =>
		withRetries(async () => {
			const response = await callService(service, params, name);
			if (response.status === 404) {
				await response.body?.cancel();
				return undefined;
			}
			return response.json();
		});

	// Asks XP once for the content of the last answer that had the time of every commit, and returns what XP sent, as a
	// sentence for the error about content that XP sent no times for. When XP sends the times for the other content, it
	// has stopped sending them for some content only.
	//
	// `XP sent the times for 0c1d…:no at 2026-12-08T13:39:58.000Z, and sends them for it now.`
	const askElsewhere = async (): Promise<string> => {
		const elsewhere = lastWithCommitTimes;
		if (!elsewhere) return 'No answer in this run has had the times of the commits.';

		const name = `${elsewhere.id}:${elsewhere.locale}`;
		const before = `XP sent the times for ${name} at ${elsewhere.at}`;
		try {
			const response = await callService('content', { id: elsewhere.id, locale: elsewhere.locale }, name);
			if (response.status === 404) await response.body?.cancel();
			const answer = response.status === 404 ? undefined : contentSchema.safeParse(await response.json()).data;
			if (!answer) return `${before}, and sent no list of versions for it now.`;

			const without = answer.versions.filter((sent) => !hasCommitTime(sent)).length;
			return without === 0
				? `${before}, and sends them for it now.`
				: `${before}, and now sends none for ${without} of its ${answer.versions.length} versions.`;
		} catch (error) {
			return `${before}, and failed when it was asked for it now: ${messageOf(error)}`;
		}
	};

	return {
		locales: async () => {
			const answer = localesSchema.safeParse(await fetchJson('locales', {}, 'the list of locales'));
			if (!answer.success) throw new Error("XP's locales service returned no list of locales");
			return answer.data.locales;
		},

		listNodes: async (locale, onBatch) => {
			const nodes: XpNode[] = [];
			// The list comes in batches. The `nextAfter` of a batch is where the next batch starts.
			let after: string | undefined = '';
			while (after !== undefined) {
				const answer = nodeListSchema.safeParse(
					// oxlint-disable-next-line no-await-in-loop -- the next batch can't be requested before this one has arrived
					await fetchJson('nodeList', { locale, after, count: String(NODES_PER_REQUEST) }, locale)
				);
				if (!answer.success) throw new Error(`XP's nodeList service returned no list of nodes for ${locale}`);

				for (const { id, type, publicPath } of answer.data.nodes) {
					nodes.push({ id, locale, type, ...(publicPath ? { publicPath } : {}) });
				}
				onBatch?.(nodes.length);
				// A `nextAfter` that is the same as the last one would return the same batch again, without end
				const { hasMore, nextAfter } = answer.data;
				after = hasMore && nextAfter !== after ? nextAfter : undefined;
			}
			return nodes;
		},

		content: async (id, locale, version) => {
			const name = version ? `${id}:${locale}:${version.id}` : `${id}:${locale}`;
			const params = { id, locale, versionId: version?.id, time: version ? toXpTime(version.time) : undefined };
			// The answers that listed a version without the time of its commit, in the order they came
			const answersWithout: AnswerWithoutCommitTimes[] = [];
			// Whether the last attempt got such an answer. When it failed in another way, the error has that reason too.
			let lastAttemptLackedTimes = false;

			const attempt = async (attemptNumber: number) => {
				lastAttemptLackedTimes = false;
				const response = await callService('content', params, name);
				if (response.status === 404) {
					await response.body?.cancel();
					return undefined;
				}
				const answer = contentSchema.safeParse(await response.json());
				if (!answer.success) throw new AbortError(`XP answered something that isn't content for ${name}`);

				const { versions } = answer.data;
				if (!versions.every(hasCommitTime)) {
					const without = versions.filter((sent) => !hasCommitTime(sent));
					answersWithout.push({ at: now().toISOString(), listed: versions.length, versions: without });
					lastAttemptLackedTimes = true;
					logger.warn('XP listed versions without the time of their commit', {
						content: name,
						attempt: attemptNumber,
						listed: versions.length,
						withoutCommitTime: without.length,
						versions: without.slice(0, MAX_NAMED_VERSIONS).map(({ versionId, commitId, timestamp }) => ({
							version: versionId,
							commit: commitId ?? null,
							savedAt: timestamp,
						})),
						headers: headersOf(response),
					});
					throw new Error(`XP listed versions without the time of their commit for ${name}`);
				}

				if (answersWithout.length > 0) {
					logger.warn('XP sent the time of every commit when it was asked again', {
						content: name,
						attempt: attemptNumber,
					});
				}
				// An answer without versions doesn't show that XP sends the times
				if (versions.length > 0) lastWithCommitTimes = { id, locale, at: now().toISOString() };
				return { ...answer.data, versions };
			};

			let answer: Awaited<ReturnType<typeof attempt>>;
			try {
				answer = await withRetries(attempt);
			} catch (error) {
				const [first] = answersWithout;
				const last = answersWithout.at(-1);
				if (!first || !last) throw error;
				throw missingCommitTimeError(
					name,
					{ count: answersWithout.length, first, last },
					await askElsewhere(),
					lastAttemptLackedTimes ? undefined : messageOf(error)
				);
			}
			if (answer === undefined) return undefined;
			const { contentRaw, contentRenderProps, versions, publicPath } = answer;

			const listed = versions.map((sent) => {
				const listedVersion: ListedVersion = {
					id: sent.versionId,
					contentId: sent.nodeId ?? id,
					locale: sent.locale ?? locale,
					savedAt: toArchiveTime(sent.timestamp, name),
					committedAt: toArchiveTime(sent.committedTime, name),
				};
				if (sent.publishFromTime) listedVersion.publishFrom = toArchiveTime(sent.publishFromTime, name);
				if (sent.unpublishedTime) listedVersion.unpublishedAt = toArchiveTime(sent.unpublishedTime, name);
				return listedVersion;
			});

			return {
				raw: contentRaw,
				...(contentRenderProps ? { renderProps: withValueItems(contentRenderProps, contentRaw) } : {}),
				...datedVersions(listed, now().toISOString()),
				...(publicPath ? { publicPath } : {}),
			};
		},

		attachment: (id, locale, versionId) =>
			withRetries(async () => {
				const name = `${id}:${locale}:${versionId}`;
				const response = await callService('attachment', { id, locale, versionId }, name);
				if (response.status === 404) {
					await response.body?.cancel();
					throw new AbortError(`XP has no file for ${name}`);
				}
				const bytes = new Uint8Array(await response.arrayBuffer());
				const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim();
				return { bytes, ...(mediaType ? { mediaType } : {}) };
			}),

		render: (renderProps, locale) =>
			withRetries(async () => {
				const name = typeof renderProps._id === 'string' ? renderProps._id : 'a page';
				const init = {
					method: 'POST',
					headers: { accept: 'text/html', 'content-type': 'application/json' },
					body: JSON.stringify({
						contentProps: {
							// XP's `sitecontent` service, which the site gets its pages from, sets `contentLayer`. The
							// `content` service doesn't. The frontend writes it in the `contentLayer` meta tag, and the
							// parser reads the layer of the page from that tag.
							contentLayer: locale,
							...renderProps,
							// Without `noRedirect`, the frontend renders some kinds of content, such as a link or
							// product details, as an empty page with a script that sends the browser somewhere else
							noRedirect: true,
						},
					}),
				};
				const response = await send(
					renderUrl,
					init,
					(whatHappened) => `The frontend ${whatHappened} when rendering ${name}`
				);
				if (response.status === 404) {
					await response.body?.cancel();
					// The frontend answers 404 at this endpoint when the secret is not the one it has
					throw new AbortError(`The frontend answered 404 when rendering ${name}. It does that for a wrong secret.`);
				}
				return response.text();
			}),
	};
};
