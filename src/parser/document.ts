// Wraps an archived page in an HTML document that a browser can show.
import { raw } from '@itsy/html';
import { frame } from '@itsy/html/frame';

/** The options of `renderDocument()`. */
export type DocumentOptions = {
	/** The stylesheet to show the page with, as CSS text. `archive.css` in this package is written for this. */
	css: string;
	/**
	 * @default 'closed'
	 * Whether every `<details>` in the page is open or closed when the document is shown. The accordion items of a
	 * page are `<details>` elements, and nav.no shows them closed.
	 *
	 * With `archive.css`, a closed `<details>` is still printed with its content. That rule applies to print media. A
	 * browser prints with print media, and Chromium writes a PDF with it too, so `page.pdf()` in Puppeteer gives a PDF
	 * with everything in it.
	 *
	 * A PDF that is made after `page.emulateMediaType('screen')`, as `PdfService` in xp-archive makes them, has only
	 * what is shown on screen. It needs `'open'`.
	 */
	details?: 'open' | 'closed';
};

// Opens or closes every <details> in archived HTML. It relies on how `toHtml()` writes a tag: `<` and `>` are escaped
// everywhere else, and an attribute without a value is written as `open=""`.
//
// `setDetails('<details open=""><summary>…', 'closed')` → `'<details><summary>…'`
// `setDetails('<details id="a"><summary>…', 'open')` → `'<details id="a" open=""><summary>…'`
const setDetails = (html: string, state: 'open' | 'closed'): string =>
	html.replaceAll(/<details\b[^>]*>/g, (tag) => {
		const closedTag = tag.replace(' open=""', '');
		return state === 'closed' ? closedTag : closedTag.replace(/>$/, ' open="">');
	});

/**
 * Wraps an archived page in a complete HTML document, which can be opened in a browser or shown in an iframe.
 *
 * @example
 * ```ts
 * const css = await readFile(new URL(import.meta.resolve('navno-cms-archive-ingestion/archive.css')), 'utf8');
 * renderDocument({ html: '<main><h1>AAP</h1></main>', title: 'AAP - nav.no', lang: 'no' }, { css });
 * ```
 *
 * returns this, on one line:
 *
 * ```html
 * <!doctype html><html lang="no"><head><meta charset="utf-8">
 * <meta name="viewport" content="width=device-width, initial-scale=1"><title>AAP - nav.no</title>
 * <style>…the css…</style></head><body><main><h1>AAP</h1></main></body></html>
 * ```
 *
 * `frame()` from `@itsy/html` writes the document, and escapes the title and the language.
 *
 * The accordions of the page are closed in the document. With `details: 'open'` they are open:
 *
 * ```ts
 * const page = { html: '<main><details open=""><summary><h2>Hvem kan få?</h2></summary><p>Alle.</p></details></main>', title: 'AAP' };
 *
 * renderDocument(page, { css });
 * // … <main><details><summary><h2>Hvem kan få?</h2></summary><p>Alle.</p></details></main> …
 *
 * renderDocument(page, { css, details: 'open' });
 * // … <main><details open=""><summary><h2>Hvem kan få?</h2></summary><p>Alle.</p></details></main> …
 * ```
 *
 * @param page The result of `parsePage()`, or the stored fields of it. `lang` is `no` when it isn't given.
 */
export const renderDocument = (
	page: { html: string; title: string; lang?: string },
	{ css, details = 'closed' }: DocumentOptions
): string =>
	frame({
		lang: page.lang ?? 'no',
		title: page.title,
		head: { tag: 'style', body: raw(css) },
		// The archived HTML is markup already, and it has its own <main>
		content: raw(setDetails(page.html, details)),
		main: false,
	}).markup;
