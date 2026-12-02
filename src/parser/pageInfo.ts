// Reads the parts of a page that are not its content: the title, the language and the metadata.
import {
	findAllByTag,
	findByTag,
	findElement,
	getAttribute,
	scriptTextOf,
	textContentOf,
	type DomNode,
} from './dom.ts';
import { normalizeText } from './text.ts';
import { resolveUrl } from './urls.ts';

/**
 * The metadata of a page. A field is missing when the page doesn't have it.
 *
 * The dates are ISO 8601 strings exactly as XP wrote them, with up to nine decimals:
 * `'2026-11-03T15:07:37.045790143Z'`.
 */
export type PageMeta = {
	/** The id of the content in Enonic XP */
	contentId?: string;
	/** The XP layer the content is in, which is also its locale: `no`, `nn`, `en` or `se` */
	layer?: string;
	/** The content type, such as `no.nav.navno:main-article` */
	type?: string;
	/** For an article, the kind of article: `news`, `pressRelease` or `lastingContent` */
	articleType?: string;
	/** The path of the content in XP, without the site name: `/aap` */
	path?: string;
	/** The name editors gave the content */
	displayName?: string;
	/** The language of the content. In a layer, this can differ from the language of the layer. */
	language?: string;
	/** When the content was created */
	createdTime?: string;
	/** When the content was last modified */
	modifiedTime?: string;
	/** When the content was first published */
	publishedFirst?: string;
	/** When the currently published version was published */
	publishedFrom?: string;
	/** When the content will be unpublished, if that is scheduled */
	publishedTo?: string;
	/** The id of the frontend build that rendered the page */
	build?: string;
	/** The canonical URL of the page, from `<link rel="canonical">` */
	canonical?: string;
	/** The description for search engines, from `<meta name="description">` */
	description?: string;
};

/**
 * What `readPageInfo()` returns: the title and the language of a page, and its metadata.
 */
export type PageInfo = {
	meta: PageMeta;
	/** The text of `<title>` */
	title: string;
	/** The `lang` attribute of `<html>` */
	lang?: string;
	/** Whether the page had Next.js page data that could be read. Without it, the content type and the dates are unknown. */
	hasPageData: boolean;
};

// Returns `value` if it is an object, and `{}` if it is anything else. Fields can then be read from unknown JSON
// without a check at every level.
//
// `asObject({ a: 1 })` → `{ a: 1 }`, `asObject('x')` → `{}`, `asObject(null)` → `{}`
const asObject = (value: unknown): Record<string, unknown> =>
	typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

// Returns `value` if it is a string with something in it, and undefined if it is anything else.
//
// `asNonEmptyString('no')` → `'no'`, `asNonEmptyString('')` → `undefined`, `asNonEmptyString(42)` → `undefined`
const asNonEmptyString = (value: unknown): string | undefined =>
	typeof value === 'string' && value !== '' ? value : undefined;

// Returns a copy of an object without the fields that are undefined, so that a missing value gives a missing field.
//
// `withoutUndefined({ a: 1, b: undefined })` → `{ a: 1 }`
const withoutUndefined = <T extends Record<string, unknown>>(values: T): T =>
	Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as T;

/**
 * Reads the page data that Next.js embeds in a page, in `<script id="__NEXT_DATA__">`, for the browser to hydrate
 * from. On nav.no, `props.pageProps.content` in it is the content as XP returned it.
 *
 * This is only used for metadata such as the content type and the dates, never for the content of the page. A frontend
 * built on the App Router has no such script, and the archive must have the same content with or without it.
 *
 * @example
 * `<script id="__NEXT_DATA__">{"buildId":"abc","props":{"pageProps":{"content":{"type":"no.nav.navno:main-article"}}}}</script>`
 * → `{ xpContent: { type: 'no.nav.navno:main-article' }, build: 'abc' }`
 *
 * @returns Undefined when the script is missing or isn't valid JSON
 */
const readPageData = (document: DomNode): { xpContent: Record<string, unknown>; build?: string } | undefined => {
	const script = findElement(
		document,
		(element) => element.tagName === 'script' && getAttribute(element, 'id') === '__NEXT_DATA__'
	);
	if (!script) return undefined;

	try {
		const data = asObject(JSON.parse(scriptTextOf(script)));
		const xpContent = asObject(asObject(asObject(data.props).pageProps).content);
		return withoutUndefined({ xpContent, build: asNonEmptyString(data.buildId) });
	} catch {
		return undefined;
	}
};

/**
 * Reads the title, the language and the metadata of a page, from its `<title>`, the `lang` of `<html>`, its `<meta>`
 * tags, its canonical `<link>` and its Next.js page data.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * ```html
 * <html lang="no">
 *   <head>
 *     <title>Arbeidsavklarings&shy;penger (AAP) - nav.no</title>
 *     <meta name="contentId" content="baf59cae-6de9-48fb-b8fb-4d873a275112">
 *     <meta name="contentLayer" content="no">
 *     <link rel="canonical" href="/aap">
 *   </head>
 * ```
 *
 * gives
 *
 * ```ts
 * {
 * 	meta: { contentId: 'baf59cae-6de9-48fb-b8fb-4d873a275112', layer: 'no', canonical: 'https://www.nav.no/aap' },
 * 	title: 'Arbeidsavklaringspenger (AAP) - nav.no',
 * 	lang: 'no',
 * 	hasPageData: false,
 * }
 * ```
 *
 * @param pageUrl The public URL of the page. Relative URLs are resolved against it.
 */
export const readPageInfo = (document: DomNode, pageUrl: URL): PageInfo => {
	const htmlElement = findByTag(document, 'html');
	const headElement = findByTag(document, 'head') ?? document;
	const titleElement = findByTag(headElement, 'title');

	// The `content` of each `<meta name="…">` and `<meta property="…">`, by name. If a name is repeated, the first one
	// is used.
	const metaContentByName = new Map<string, string>();
	for (const metaTag of findAllByTag(headElement, 'meta')) {
		const name = getAttribute(metaTag, 'name') ?? getAttribute(metaTag, 'property');
		const value = getAttribute(metaTag, 'content');
		if (name && value && !metaContentByName.has(name)) metaContentByName.set(name, value);
	}

	const canonicalLink = findAllByTag(document, 'link').find((link) => getAttribute(link, 'rel') === 'canonical');

	const pageData = readPageData(document);
	const xpContent = pageData?.xpContent ?? {};
	const publish = asObject(xpContent.publish);

	return withoutUndefined({
		// The meta tags are tried before the page data. The frontend writes the meta tags to be read by others, while
		// the page data is internal to it and can change shape with any release.
		meta: withoutUndefined({
			contentId: asNonEmptyString(metaContentByName.get('contentId')) ?? asNonEmptyString(xpContent._id),
			layer: asNonEmptyString(metaContentByName.get('contentLayer')) ?? asNonEmptyString(xpContent.contentLayer),
			type: asNonEmptyString(xpContent.type),
			articleType: asNonEmptyString(asObject(xpContent.data).contentType),
			path: asNonEmptyString(xpContent._path),
			displayName: asNonEmptyString(xpContent.displayName),
			language: asNonEmptyString(xpContent.language),
			createdTime: asNonEmptyString(xpContent.createdTime),
			modifiedTime: asNonEmptyString(xpContent.modifiedTime),
			publishedFirst: asNonEmptyString(publish.first),
			publishedFrom: asNonEmptyString(publish.from),
			publishedTo: asNonEmptyString(publish.to),
			build: pageData?.build,
			// Undefined if the `<link>` has no `href`, or if the `href` can't be parsed as a URL
			canonical: canonicalLink && resolveUrl(getAttribute(canonicalLink, 'href'), pageUrl)?.href,
			description: asNonEmptyString(normalizeText(metaContentByName.get('description') ?? '')),
		}),
		title: normalizeText(titleElement ? textContentOf(titleElement) : ''),
		lang: htmlElement && asNonEmptyString(getAttribute(htmlElement, 'lang')),
		hasPageData: pageData !== undefined,
	});
};
