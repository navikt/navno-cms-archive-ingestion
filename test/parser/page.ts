// Helpers for the parser tests: they build pages and read fixtures.
import { readFileSync } from 'node:fs';
import { parsePage } from '../../src/parser.ts';

/** The URL that `parse()` and `html()` give every page they parse. */
export const PAGE = 'https://www.nav.no/side';

/**
 * Builds a whole HTML document with the same structure as a page from the frontend: the decorator's header and footer
 * around the app, and the content inside `<div id="maincontent">`.
 *
 * @example
 * `document('<p>Hei</p>')`
 * → `'<!DOCTYPE html><html lang="no"><head>…</head><body>…<div id="maincontent" role="main" tabindex="-1"><p>Hei</p></div>…</body></html>'`
 *
 * @param content The HTML to put in the content root
 * @param options.head Extra HTML for the end of `<head>`, such as meta tags
 * @param options.tail Extra HTML for the end of `<body>`, such as the `__NEXT_DATA__` script
 */
export const document = (content: string, { head = '', tail = '' } = {}) =>
	[
		`<!DOCTYPE html><html lang="no"><head><meta charset="utf-8"><title>Tittel - nav.no</title>${head}</head><body>`,
		'<header id="decorator-header"><decorator-header><a href="#maincontent">Hopp til hovedinnhold</a></decorator-header></header>',
		`<div id="__next"><div><div id="maincontent" role="main" tabindex="-1">${content}</div></div></div>`,
		'<div id="decorator-footer"><decorator-footer><footer>Bunn</footer></decorator-footer></div>',
		`${tail}</body></html>`,
	].join('');

/** Parses `content` as the content of a page with the URL `PAGE`. */
export const parse = (content: string, around?: { head?: string; tail?: string }) =>
	parsePage(document(content, around), { url: PAGE });

/**
 * Parses `content` and returns the archived HTML, without the `<main>` element that `parsePage()` always puts around
 * it.
 *
 * @example
 * `html('<div><div>En</div><div>To</div></div>')` → `'<p>En</p><p>To</p>'`
 */
export const html = (content: string) => parse(content).html.replace(/^<main>|<\/main>$/g, '');

/**
 * Reads a fixture: a page as nav.no served it, and the URL it was served at. The URL is read from the `og:url` meta
 * tag of the page.
 *
 * @example
 * `fixture('aap')` → `{ source: '<!DOCTYPE html><html lang="no">…', url: 'https://www.nav.no/aap' }`
 */
export const fixture = (name: string) => {
	const source = readFileSync(new URL(`../fixtures/pages/${name}.html`, import.meta.url), 'utf8');
	const url = /<meta property="og:url" content="([^"]+)"/.exec(source)?.[1];
	if (!url) throw new Error(`${name} doesn't say where it is from`);
	return { source, url };
};

/** The id of an image in XP, as `<content id>:<fingerprint>`. */
export const XP_IMAGE = '596b70e3-7ea0-46d8-985e-bd935a07c501:f0b68a67408bd35254281d9f8d7798cae056dd6f';

/**
 * The URL the frontend gives an `<img>` for an image in XP. It points to the Next.js image optimizer, and has the URL
 * of the image itself in its `url` parameter. The result is escaped for use in an HTML attribute.
 *
 * @example
 * `optimized('figur.png')`
 * → `'https://www.nav.no/_next/image?url=https%3A%2F%2Fwww.nav.no%2F_%2Fimage%2F596b70e3-…%2Fwidth-768%2Ffigur.png&amp;w=1440&amp;q=90'`
 */
export const optimized = (name: string, { id = XP_IMAGE, width = 768, w = 1440, q = 90 } = {}) =>
	`https://www.nav.no/_next/image?url=${encodeURIComponent(`https://www.nav.no/_/image/${id}/width-${width}/${name}`)}&amp;w=${w}&amp;q=${q}`;
