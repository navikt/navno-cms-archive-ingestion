// A source that fetches content from Enonic XP by content id, and has the frontend render it.
import type { Fetched, Source } from './source.ts';
import { asObject, callService, DEFAULT_TIMEOUT_MS, type XpOptions } from './xp.ts';

/** The options of `createXpSource()`. */
export type XpSourceOptions = XpOptions & {
	/** The frontend's endpoint for rendering the props it is given, such as `http://nav-enonicxp-frontend/render-from-props` */
	renderUrl: string;
	/**
	 * @default 'https://www.nav.no'
	 * The origin the pages have in public
	 */
	publicOrigin?: string;
};

// What the `content` service of XP answers with, as far as this file reads it:
//
// {
// 	contentRaw: { _id, _path: '/content/www.nav.no/aap', _versionKey, data: { valueItems } },
// 	contentRenderProps: { …, data: { valueItems } },
// 	versions: [{ versionId, timestamp }, …],
// }
//
// - `contentRaw` is the content as XP stores it.
// - `contentRenderProps` is what the frontend renders the page from. It is null for content that can't be rendered as
//   a page.
// - `versions` are the published versions of the content.
//
// The answer is parsed JSON of unknown shape, so every field is checked before it is used.

// In XP, content is stored under the site: `/www.nav.no/aap`, or `/content/www.nav.no/aap`. The site is not part of
// the public path of a page, which is `/aap`.
const SITE_PREFIX = /^(\/content)?\/www\.nav\.no(?=\/|$)/;

// Returns the render props with the `valueItems` of the raw content, when the render props have an empty list of
// them. Returns the render props unchanged otherwise.
//
// A set of global values is rendered from its `valueItems`. For some versions XP sends an empty `valueItems` in the
// render props, although the raw content has the items. Render props that have no `valueItems` at all are left as
// they are. ContentService in xp-archive has the same workaround.
//
// `withValueItems({ data: { valueItems: [] } }, { data: { valueItems: [{ key: 'grunnbelop' }] } })`
// → `{ data: { valueItems: [{ key: 'grunnbelop' }] } }`
const withValueItems = (
	renderProps: Record<string, unknown>,
	rawContent: Record<string, unknown>
): Record<string, unknown> => {
	const renderData = asObject(renderProps.data);
	const rawValueItems = asObject(rawContent.data)?.valueItems;
	const hasEmptyValueItems = Array.isArray(renderData?.valueItems) && renderData.valueItems.length === 0;
	if (!renderData || !hasEmptyValueItems || !Array.isArray(rawValueItems)) return renderProps;
	return { ...renderProps, data: { ...renderData, valueItems: rawValueItems } };
};

// Finds the time of a version in the list of versions that XP sends with the content.
//
// `versionTimeOf([{ versionId: 'v-2', timestamp: '2026-11-03T15:07:37Z' }], 'v-2')` → `'2026-11-03T15:07:37Z'`
const versionTimeOf = (versions: unknown, versionId: string | undefined): string | undefined => {
	if (!Array.isArray(versions)) return undefined;
	const version = versions.map(asObject).find((candidate) => candidate?.versionId === versionId);
	return typeof version?.timestamp === 'string' ? version.timestamp : undefined;
};

/**
 * Makes a source that fetches content from Enonic XP by content id, locale and, optionally, version, and has the
 * frontend render it.
 *
 * It asks XP's archive service for the content together with the props the frontend needs, and posts those props to
 * the frontend's render endpoint. The archive did the same before this package existed. It is the only way to capture
 * an earlier version, or content that is no longer published.
 *
 * An earlier version that is rendered now is not exactly the page that visitors saw at the time, for two reasons.
 *
 * A page shows content that is stored elsewhere in XP: fragments, and global values such as an amount. For a target
 * with a `versionId`, XP uses each fragment and value as it was when that version of the page was last modified. XP
 * does that only for content that it gets by id or by path. Content that it finds with a query is rendered as it is
 * now.
 *
 * A page also changes when one of its fragments changes, and it gets no new version in XP when that happens. How the
 * page looked after such a change can't be recreated afterwards. It has to be captured when the change happens.
 *
 * @example
 * ```ts
 * const source = createXpSource({
 * 	origin: 'https://www.nav.no',
 * 	renderUrl: 'http://nav-enonicxp-frontend/render-from-props',
 * 	secret: env.SERVICE_SECRET,
 * });
 *
 * await source.fetch({ id: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no' });
 * // {
 * // 	status: 'page',
 * // 	url: 'https://www.nav.no/aap',
 * // 	html: '<!DOCTYPE html>…',
 * // 	contentInfo: { contentId: 'baf59cae-6de9-48fb-b8fb-4d873a275112', layer: 'no', versionId: '0a1b2c', versionTime: '2026-11-03T15:07:37Z' },
 * // }
 *
 * await source.fetch({ id: '<the id of a folder>', locale: 'no' });
 * // { status: 'not-a-page', url: 'https://www.nav.no/no/person' }
 *
 * await source.fetch({ id: '<an id that XP does not have>', locale: 'no' });
 * // { status: 'gone' }. XP answered 404. There is no `url`, because XP didn't send the path of the content.
 * ```
 *
 * Content that has been unpublished is not `gone`: XP sends its last published version.
 *
 * `fetch()` throws for a target that is a path, when XP answers with an error other than 404 or with something that
 * isn't content, and when the frontend answers with an error.
 */
export const createXpSource = ({ renderUrl, publicOrigin = 'https://www.nav.no', ...xp }: XpSourceOptions): Source => {
	const { secret, fetch = globalThis.fetch, timeout = DEFAULT_TIMEOUT_MS } = xp;

	// Posts render props to the frontend, and returns the HTML that the frontend renders from them
	const renderPage = async (renderProps: Record<string, unknown>, contentId: string): Promise<string> => {
		const response = await fetch(renderUrl, {
			method: 'POST',
			headers: { secret, accept: 'text/html', 'content-type': 'application/json' },
			// Without `noRedirect`, the frontend renders some kinds of content, such as a link or product details, as
			// an empty page with a script that sends the browser somewhere else
			body: JSON.stringify({ contentProps: { ...renderProps, noRedirect: true } }),
			signal: AbortSignal.timeout(timeout),
		});
		if (!response.ok) throw new Error(`The frontend answered ${response.status} when rendering ${contentId}`);
		return response.text();
	};

	return {
		fetch: async (target): Promise<Fetched> => {
			if (!('id' in target)) throw new Error('The XP source fetches by content id, and was given a path');

			const response = await callService(xp, 'content', {
				id: target.id,
				locale: target.locale,
				versionId: target.versionId,
			});
			if (response.status === 404) return { status: 'gone' };
			if (!response.ok) throw new Error(`XP answered ${response.status} for ${target.id}`);

			const body = asObject(await response.json());
			const rawContent = asObject(body?.contentRaw);
			if (!rawContent || typeof rawContent._id !== 'string' || typeof rawContent._path !== 'string') {
				throw new Error(`XP answered something that isn't content for ${target.id}`);
			}

			const url = new URL(rawContent._path.replace(SITE_PREFIX, '') || '/', publicOrigin).href;
			// XP sends no render props for content that can't be rendered as a page, such as a folder or a fragment
			const renderProps = asObject(body?.contentRenderProps);
			if (!renderProps) return { status: 'not-a-page', url };

			const html = await renderPage(withValueItems(renderProps, rawContent), target.id);

			// XP sends the id of the version it answered with, also when the target had no `versionId`
			const versionId = typeof rawContent._versionKey === 'string' ? rawContent._versionKey : target.versionId;
			const versionTime = versionTimeOf(body?.versions, versionId);

			return {
				status: 'page',
				url,
				html,
				contentInfo: {
					contentId: rawContent._id,
					// XP has one layer for each locale, so the locale that was asked for is the layer of the content
					layer: target.locale,
					...(versionId ? { versionId } : {}),
					...(versionTime === undefined ? {} : { versionTime }),
				},
			};
		},
	};
};
