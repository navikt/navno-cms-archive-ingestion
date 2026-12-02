// parsePage(), the entry point of the parser, and the types of what it returns.
import { parse } from 'parse5';
import { createElement, toHtml } from './archiveTree.ts';
import { readContent, type DataFile, type Dropped, type Link, type Media } from './content.ts';
import { findByTag, findElement, getAttribute, type DomNode } from './dom.ts';
import { hashOf } from './hash.ts';
import { readPageInfo, type PageMeta } from './pageInfo.ts';
import { headingsOf, toText, type Heading } from './text.ts';

export type ParseOptions = {
	/**
	 * The public URL of the page, such as `https://www.nav.no/aap`. Relative links are resolved against it, and a link
	 * to its host counts as a link to the same site.
	 *
	 * Give the public URL also when the page was fetched from somewhere else, such as from inside the cluster.
	 */
	url: string;
};

/**
 * How the content root was found. The content root is the element that contains the content of the page.
 *
 * `id` is the normal case. Any other value means that the frontend has changed, and that the parser may be reading
 * more or less than the content.
 *
 * - `id`: the element with `id="maincontent"`
 * - `role`: the element with `role="main"`
 * - `main`: the `<main>` element
 * - `body`: none of the above, so the whole `<body>` was read
 */
export type FoundBy = 'id' | 'role' | 'main' | 'body';

/**
 * Information about how the parsing went. AGENTS.md describes how to use it when the frontend changes.
 *
 * @example
 * For the page in `test/fixtures/pages/aap.html`:
 *
 * ```ts
 * {
 * 	foundBy: 'id',
 * 	components: ['AktuelleMalgrupper', 'AngleIcon', …],
 * 	classPrefix: 'aksel',
 * 	dropped: { textLength: 0, elements: { svg: 94, img: 4 } },
 * 	warnings: [],
 * }
 * ```
 */
export type Diagnostics = {
	foundBy: FoundBy;
	/**
	 * The names of the frontend components on the page. A name that hasn't been seen before means a new kind of
	 * content.
	 */
	components: string[];
	/** The class prefix of the design system the page uses: `aksel` from Aksel 8, `navds` before that */
	classPrefix?: 'aksel' | 'navds';
	dropped: Dropped;
	/** Problems a person should look at. Empty when the page was read as expected. */
	warnings: string[];
};

/** A page in the form the archive stores it. */
export type ParsedPage = {
	/**
	 * The content as HTML: a `<main>` element with headings, paragraphs, lists, tables and links in it, and no classes,
	 * styles, scripts or controls. An image or a video is a `<span data-media="…">`.
	 */
	html: string;
	/** The content as plain text with one line per block, for full-text search. Text inside `<nav>` is left out. */
	text: string;
	/** A hash of the content. Two renderings that only differ in markup have the same hash. See `hashOf()`. */
	hash: string;
	/** The text of `<title>` */
	title: string;
	/** The `lang` attribute of `<html>` */
	lang?: string;
	/** Every heading in the content, in document order */
	headings: Heading[];
	/** Every link in the content, in document order. A link that is repeated is listed each time. */
	links: Link[];
	/** The documents and data files the page links to, each listed once */
	files: DataFile[];
	/** The images, videos and embeds that were replaced by placeholders, in document order */
	media: Media[];
	/** The metadata of the page, from its meta tags and its Next.js page data */
	meta: PageMeta;
	diagnostics: Diagnostics;
};

// Finds the content root: the element that contains the content of the page.
//
// The decorator's skip link points to #maincontent, so every app that uses the decorator has an element with that id.
// `role="main"` and `<main>` are fallbacks for the same element, in case the id is ever removed.
//
// `<div id="maincontent" role="main">…</div>` → `{ root: that <div>, foundBy: 'id' }`
// A page with a `<main>` and no such id or role → `{ root: the <main>, foundBy: 'main' }`
// A page with none of the three → `{ root: the <body>, foundBy: 'body' }`
const findContentRoot = (document: DomNode): { root: DomNode; foundBy: FoundBy } => {
	const byId = findElement(document, (element) => getAttribute(element, 'id') === 'maincontent');
	if (byId) return { root: byId, foundBy: 'id' };

	const byRole = findElement(document, (element) => getAttribute(element, 'role') === 'main');
	if (byRole) return { root: byRole, foundBy: 'role' };

	const main = findByTag(document, 'main');
	if (main) return { root: main, foundBy: 'main' };

	return { root: findByTag(document, 'body') ?? document, foundBy: 'body' };
};

// The warning for a content root that was not found by its id
const CONTENT_ROOT_WARNINGS: Record<Exclude<FoundBy, 'id'>, string> = {
	role: 'No element has id="maincontent". The content was read from the element with role="main".',
	main: 'No element has id="maincontent" or role="main". The content was read from the <main> element.',
	body: 'No content root was found. The whole <body> was read.',
};

/**
 * Parses a rendered nav.no page into the form the archive stores it in.
 *
 * It needs no browser. The frontend renders everything on the server, including what is inside a closed accordion, so
 * nothing has to be run or clicked.
 *
 * It is a pure function: no network requests, nothing read from the environment and nothing remembered between calls.
 * The same HTML and URL always give the same result.
 *
 * @example
 * ```ts
 * const response = await fetch('https://www.nav.no/aap');
 * const page = parsePage(await response.text(), { url: 'https://www.nav.no/aap' });
 *
 * page.html; // '<main><article><header><p>Pengestøtte</p><h1>…'
 * page.text; // 'Pengestøtte\nArbeidsavklaringspenger (AAP)\nSikrer deg inntekt…'
 * page.hash; // '1:650cff7c…'
 * page.meta.contentId; // 'baf59cae-6de9-48fb-b8fb-4d873a275112'
 * page.media; // [{ kind: 'video', label: 'Hva er AAP?' }]
 * ```
 *
 * @param html The page as the frontend served it
 * @throws If `url` isn't a valid URL
 */
export const parsePage = (html: string, { url }: ParseOptions): ParsedPage => {
	const pageUrl = new URL(url);
	const document = parse(html);

	const { root, foundBy } = findContentRoot(document);
	const content = readContent(root, pageUrl);
	const info = readPageInfo(document, pageUrl);
	const text = toText(content.nodes);

	const warnings: string[] = [];
	if (foundBy !== 'id') warnings.push(CONTENT_ROOT_WARNINGS[foundBy]);
	if (text === '') warnings.push('The page has no text');
	if (!info.meta.contentId) {
		warnings.push('The page has no content id: neither <meta name="contentId"> nor __NEXT_DATA__ has one');
	}
	if (!info.hasPageData) {
		warnings.push('The page has no readable page data (__NEXT_DATA__), so its type and dates are unknown');
	}

	return {
		html: toHtml(createElement('main', {}, content.nodes)),
		text,
		hash: hashOf({ text, links: content.links, media: content.media }, pageUrl),
		title: info.title,
		...(info.lang ? { lang: info.lang } : {}),
		headings: headingsOf(content.nodes),
		links: content.links,
		files: content.files,
		media: content.media,
		meta: info.meta,
		diagnostics: {
			foundBy,
			components: content.components,
			...(content.classPrefix ? { classPrefix: content.classPrefix } : {}),
			dropped: content.dropped,
			warnings,
		},
	};
};
