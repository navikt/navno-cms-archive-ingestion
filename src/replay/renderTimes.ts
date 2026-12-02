// Finds the times to render a version of a page at: its own time, and each time shared content that it uses changed.
import { messageOf, type Logger } from '../ingest.ts';
import { cached } from './cache.ts';
import type { NodeIndex } from './nodeIndex.ts';
import type { XpClient, XpVersion } from './xpClient.ts';

/**
 * The content types that pages show and that change without the page: a page gets no new version in XP when content
 * of one of these types changes. The list is XP's `contentTypesWithDeepReferences`.
 */
export const SHARED_TYPES: ReadonlySet<string> = new Set([
	'portal:fragment',
	'no.nav.navno:content-list',
	'no.nav.navno:global-value-set',
	'no.nav.navno:global-case-time-set',
	'no.nav.navno:product-details',
	'no.nav.navno:payout-dates',
	'no.nav.navno:contact-information',
	'no.nav.navno:form-details',
]);

// The type of the page that an office page shows the content of. There is one editorial page for each kind of office
// and language, and every office page of that kind and language shows it. An office page gets no new version in XP
// when its editorial page changes, so the editorial page is followed in the same way as the types in `SHARED_TYPES`.
//
// It is not one of them, because it is found in another way. XP finds the editorial page with a query when it makes
// the render props of an office page (office-callback.ts in nav-enonicxp), so its id is in the render props, as
// `editorial._id`, and not in the raw content of the office page.
const EDITORIAL_PAGE_TYPE = 'no.nav.navno:office-editorial-page';

// A content id in XP is a UUID
const CONTENT_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Finds every content id in the raw content of a version. Raw content refers to other content by id in three places,
 * and all three are found: `fragment.id` in a component, a field that points to other content, and a macro in a text.
 *
 * It finds every UUID, so the result can also have ids that are not content, such as the id of the version itself.
 *
 * @example
 * ```ts
 * contentIdsIn({
 * 	page: { regions: { main: { components: [{ type: 'fragment', fragment: { id: '11111111-aaaa-4bbb-8ccc-000000000001' } }] } } },
 * 	data: {
 * 		contactInformation: '22222222-aaaa-4bbb-8ccc-000000000002',
 * 		text: '<p>Satsen er [global-value key="gv_sats::33333333-aaaa-4bbb-8ccc-000000000003"/] kroner.</p>',
 * 	},
 * });
 * // Set { '11111111-aaaa-4bbb-8ccc-000000000001', '22222222-aaaa-4bbb-8ccc-000000000002', '33333333-aaaa-4bbb-8ccc-000000000003' }
 * ```
 */
export const contentIdsIn = (raw: unknown): Set<string> =>
	new Set((JSON.stringify(raw) ?? '').match(CONTENT_ID)?.map((id) => id.toLowerCase()));

/** The options of `createRenderTimeFinder()`. */
export type RenderTimeFinderOptions = {
	xp: XpClient;
	/** The types and the layers of the content in XP, from `indexNodes()` */
	nodes: NodeIndex;
	/**
	 * @default true
	 * Whether to add the times that shared content changed. Without it, a version is rendered at its own time only.
	 */
	followSharedContent?: boolean;
	/**
	 * @default false
	 * What to do when XP can't return the versions of shared content, or one of its versions, after every attempt.
	 * When false, the finder rejects. When true, it logs a warning and goes on without what it could not read: content
	 * whose versions XP can't list is taken to have no changes, and a version that XP can't return is taken to use no
	 * shared content. XP is not asked for the same thing again.
	 */
	skipUnreadableContent?: boolean;
	/** @default nothing is logged */
	logger?: Logger;
};

const SILENT_LOGGER: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** One version of a page, as `createRenderTimeFinder()` needs it. */
export type VersionToRender = {
	/** The raw content of the version, which has the ids of the content it uses */
	raw: Record<string, unknown>;
	/**
	 * What the frontend renders the version from, as XP made it for the time the version was saved. The render props of
	 * an office page have the id of the editorial page that it shows, as `editorial._id`. The raw content doesn't.
	 */
	renderProps?: Record<string, unknown>;
	/** The layer the page is in */
	locale: string;
	/** When the version was saved */
	time: string;
	/**
	 * When the version stopped being the published one: when the next version was saved, or when the page was
	 * unpublished. Missing for the version that is published now.
	 */
	until?: string;
};

// The key of a version in the cache of what each version uses
const versionKey = (version: XpVersion) => `${version.contentId}:${version.locale}:${version.id}`;

// Returns the later of two times.
const laterOf = (a: string, b: string) => (a > b ? a : b);

// Returns the earlier of two times. A time that is missing counts as later than any time.
//
// `earlierOf('2026-03-01T00:00:00.000Z', undefined)` → `'2026-03-01T00:00:00.000Z'`
const earlierOf = (a: string | undefined, b: string | undefined) =>
	a !== undefined && (b === undefined || a < b) ? a : b;

/**
 * Makes a function that returns the times to render one version of a page at, in order.
 *
 * The first is always the time of the version itself. The others are the times that shared content changed while the
 * version was the published one. Shared content is a fragment, a global value, or content of one of the other types
 * in `SHARED_TYPES`. A page shows such content, and gets no new version in XP when the content changes. So the page as
 * visitors saw it changed at those times as well.
 *
 * It finds what a version uses from the content ids in its raw content, and follows chains: for a fragment that the
 * version uses, it reads each version of the fragment that was published in that time, and the shared content that
 * each of those uses. It can return a time at which the page didn't change. The page is then rendered once more than
 * needed, and no snapshot is stored for it, because its content hash is the same.
 *
 * An office page shows the content of an editorial page, and the id of that page is only in the render props of the
 * office page, as `editorial._id`. The editorial page is followed like a fragment: the times it changed are added,
 * and so are the times that shared content which it uses changed.
 *
 * The versions of shared content are fetched from XP once, and kept in memory for the next page that uses the same
 * content.
 *
 * XP can fail for one version of shared content every time it is asked. On 2026-12-01, XP in dev answered 500 for one
 * version of a form that /aap shows. Without `skipUnreadableContent`, the finder rejects for every version of a page
 * that used the form in that time. With it, the time of that version of the form is still returned. Only the changes
 * to what that version of the form uses are left out.
 *
 * @example
 * ```ts
 * const renderTimesOf = createRenderTimeFinder({ xp, nodes });
 *
 * // The page has versions from 1 January and 1 March. The first one uses a fragment that was changed on 1 February
 * // and on 1 April.
 * await renderTimesOf({ raw, locale: 'no', time: '2026-01-01T00:00:00.000Z', until: '2026-03-01T00:00:00.000Z' });
 * // ['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z']
 * ```
 */
export const createRenderTimeFinder = ({
	xp,
	nodes,
	followSharedContent = true,
	skipUnreadableContent = false,
	logger = SILENT_LOGGER,
}: RenderTimeFinderOptions) => {
	// The versions of each piece of shared content, by `<content id>:<locale>`
	const versionsByContent = new Map<string, Promise<XpVersion[]>>();
	// The ids of the shared content that each version of shared content uses, by `<content id>:<locale>:<version id>`.
	// Only the ids are kept, and not the raw content they were found in: there can be 100 000 versions.
	const sharedIdsByVersion = new Map<string, Promise<string[]>>();

	const sharedIdsIn = (raw: Record<string, unknown>): string[] =>
		[...contentIdsIn(raw)].filter((id) => SHARED_TYPES.has(nodes.typeOf(id) ?? ''));

	// Returns the id of the editorial page that an office page shows, in a list. The list is empty for render props
	// without an editorial page, and for an `editorial` that XP doesn't list as an editorial page.
	//
	// `editorialPageIdsIn({ type: 'no.nav.navno:office-page', editorial: { _id: 'f08b05e2-57bd-4e26-a992-c90da3b68056' } })`
	// → `['f08b05e2-57bd-4e26-a992-c90da3b68056']`
	const editorialPageIdsIn = (renderProps: Record<string, unknown> | undefined): string[] => {
		const editorial = renderProps?.editorial;
		const id = typeof editorial === 'object' && editorial !== null && '_id' in editorial ? editorial._id : undefined;
		return typeof id === 'string' && nodes.typeOf(id) === EDITORIAL_PAGE_TYPE ? [id] : [];
	};

	// Reads something about shared content from XP. When XP fails and `skipUnreadableContent` is set, it logs the
	// warning that is given and returns an empty list. That list is kept like an answer from XP, so XP is asked once,
	// and the warning is logged once.
	const readOrSkip = async <Item>(
		read: () => Promise<Item[]>,
		warning: string,
		details: Record<string, string>
	): Promise<Item[]> => {
		try {
			return await read();
		} catch (error) {
			if (!skipUnreadableContent) throw error;
			logger.warn(warning, { ...details, reason: messageOf(error) });
			return [];
		}
	};

	const versionsOf = (id: string, locale: string): Promise<XpVersion[]> =>
		cached(versionsByContent, `${id}:${locale}`, () =>
			readOrSkip(
				async () => {
					const content = await xp.content(id, locale);
					if (!content) return [];

					// XP answered with the raw content of one of the versions too, so that version needs no request of
					// its own
					const answered = content.versions.find((version) => version.id === content.raw._versionKey);
					if (answered) sharedIdsByVersion.set(versionKey(answered), Promise.resolve(sharedIdsIn(content.raw)));
					return content.versions;
				},
				'Could not list the versions of shared content. Its changes are not followed.',
				{ content: `${id}:${locale}` }
			)
		);

	const sharedIdsUsedBy = (version: XpVersion): Promise<string[]> =>
		cached(sharedIdsByVersion, versionKey(version), () =>
			readOrSkip(
				async () => {
					const content = await xp.content(version.contentId, version.locale, {
						id: version.id,
						time: version.time,
					});
					return content ? sharedIdsIn(content.raw) : [];
				},
				'Could not read a version of shared content. The changes to what it uses are not followed.',
				// Not `time`: in a log line, that is the time of the line
				{ content: `${version.contentId}:${version.locale}`, version: version.id, versionTime: version.time }
			)
		);

	// Adds to `times` each time that one of the shared pieces of content in `sharedIds` changed after `from` and
	// before `until`, and each time that shared content which they use changed in that period.
	//
	// Example: a fragment has versions from 1 December, 1 February and 1 April, and the period is 1 January to
	// 1 March.
	//   1 December: was the published version from 1 January to 1 February. It is not a change in the period. What
	//               it uses is followed from 1 January to 1 February.
	//   1 February: added. What it uses is followed from 1 February to 1 March.
	//   1 April:    after the period, so it is left out.
	//
	// `path` has the ids that led here. A fragment that uses itself, directly or through other content, is not
	// followed a second time.
	const addChanges = async (
		sharedIds: string[],
		locale: string,
		from: string,
		until: string | undefined,
		path: string[],
		times: Set<string>
	): Promise<void> => {
		for (const id of sharedIds) {
			if (path.includes(id)) continue;

			// oxlint-disable-next-line no-await-in-loop -- one request to XP at a time
			const versions = await versionsOf(id, nodes.layerOf(id, locale));
			for (const [index, version] of versions.entries()) {
				// The part of the period in which this version was the published one
				const start = laterOf(version.time, from);
				const end = earlierOf(versions[index + 1]?.time, until);
				if (end !== undefined && start >= end) continue;

				if (version.time > from) times.add(version.time);
				// oxlint-disable-next-line no-await-in-loop -- one request to XP at a time
				await addChanges(await sharedIdsUsedBy(version), locale, start, end, [...path, id], times);
			}
		}
	};

	return async ({ raw, renderProps, locale, time, until }: VersionToRender): Promise<string[]> => {
		const changes = new Set<string>();
		if (followSharedContent) {
			const followedIds = [...sharedIdsIn(raw), ...editorialPageIdsIn(renderProps)];
			await addChanges(followedIds, locale, time, until, [], changes);
		}
		// The times all have the same form, so sorting them as strings sorts them by time
		return [time, ...[...changes].toSorted()];
	};
};
