// The lists of tag names that decide what happens to each element of a page. `convert()` in content.ts checks them in
// this order:
//
// | The tag is in          | What happens to the element                                           |
// | ---------------------- | --------------------------------------------------------------------- |
// | `IGNORED_TAGS`         | Skipped with everything inside it. Not counted.                       |
// | `DROPPED_TAGS`         | Removed with everything inside it. Counted in `diagnostics.dropped`.  |
// | `MEDIA_KIND_BY_TAG`    | Replaced by a media placeholder.                                      |
// | `KEPT_TAGS`            | Kept, with the attributes in `KEPT_ATTRIBUTES_BY_TAG`.                |
// | `INLINE_WRAPPER_TAGS`  | Unwrapped: replaced by its children, which stay in the line of text.  |
// | none of them           | Unwrapped: replaced by its children, which become blocks.             |
//
// `<a>`, `<button>`, `<img>`, `<svg>`, `<picture>` and `<label>` need more than a list. Their rules are in content.ts.
//
// `INLINE_TAGS`, `PARAGRAPH_LIKE_TAGS`, `CELL_LIKE_TAGS` and `VOID_TAGS` are about the elements of the archive tree,
// not the elements of the page. `keepElement()` in elements.ts uses them to decide what an element may contain.
// `isBlock()` in archiveTree.ts uses `INLINE_TAGS`, and `toHtml()` uses `VOID_TAGS`.
//
// No rule looks at a class name. Class names belong to the frontend and change with every build. The rules are based
// on tag names and on ARIA attributes.

/**
 * Code and metadata, which a visitor never sees. These elements are skipped with everything inside them, and are not
 * counted in `diagnostics.dropped`.
 */
export const IGNORED_TAGS = new Set([
	'script',
	'style',
	'link',
	'meta',
	'noscript',
	'template',
	'head',
	'title',
	'base',
	'slot',
]);

/**
 * Controls and other elements that only do something in a live page: forms and form fields, dialogs, progress bars
 * and meters, and the parts of a media element that are not content by themselves (an image map, a `<source>`, a
 * `<track>`, a `<param>`).
 *
 * These elements are removed with everything inside them, and are counted in `diagnostics.dropped`: the number of
 * elements per tag in `elements`, and the number of characters of text in them in `textLength`.
 */
export const DROPPED_TAGS = new Set([
	// Forms
	'form',
	'input',
	'select',
	'textarea',
	'option',
	'optgroup',
	'datalist',
	'fieldset',
	'legend',
	// Other interactive elements
	'dialog',
	'progress',
	'meter',
	'output',
	// Parts of media: an image map, and the sources and tracks of a <video>, an <audio>, a <picture> or an <object>
	'map',
	'area',
	'param',
	'source',
	'track',
]);

/**
 * The elements that embed media, and the kind of placeholder that replaces each: an `<iframe>` becomes
 * `<span data-media="embed">`.
 */
export const MEDIA_KIND_BY_TAG = new Map<string, 'video' | 'audio' | 'embed'>([
	['video', 'video'],
	['audio', 'audio'],
	['iframe', 'embed'],
	['object', 'embed'],
	['embed', 'embed'],
	['canvas', 'embed'],
]);

/** Landmark elements. They keep their `aria-label`, which is the name of the landmark. */
export const LANDMARK_TAGS = new Set(['main', 'article', 'section', 'nav', 'aside', 'header', 'footer']);

// The inline elements that are kept. Listed once because both KEPT_TAGS and INLINE_TAGS need them.
const KEPT_INLINE_TAGS = [
	'a',
	'strong',
	'b',
	'em',
	'i',
	'u',
	's',
	'small',
	'sub',
	'sup',
	'mark',
	'abbr',
	'cite',
	'q',
	'time',
	'del',
	'ins',
	'code',
	'kbd',
	'samp',
	'var',
	'br',
	'wbr',
];

/**
 * The tags that are kept: an element of the page with one of these tags becomes an element of the archived page.
 *
 * These are the tags that have a meaning of their own: `<h2>` is a heading, `<ul>` is a list, `<td>` is a table cell.
 * A `<div>` or a `<span>` has none. It is only there to be styled, and the archive doesn't keep the frontend's
 * stylesheets.
 *
 * An element with any other tag is unwrapped (replaced by its children), replaced by a media placeholder, or removed.
 * Two tags that are not in this list are also in an archived page, in elements that the parser creates itself:
 * `<span data-media>` as a media placeholder, and `<span id>` or `<div id>` for a link on the page to point to, when
 * the element that had the id was not kept.
 */
export const KEPT_TAGS = new Set([
	// Sections
	...LANDMARK_TAGS,
	'address',
	// Headings and text
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'p',
	'blockquote',
	'pre',
	'hr',
	// Figures, lists and details
	'figure',
	'figcaption',
	'ul',
	'ol',
	'li',
	'dl',
	'dt',
	'dd',
	'details',
	'summary',
	// Tables
	'table',
	'caption',
	'colgroup',
	'col',
	'thead',
	'tbody',
	'tfoot',
	'tr',
	'th',
	'td',
	...KEPT_INLINE_TAGS,
]);

/**
 * Tags of the page that are not kept and that are part of a line of text. When an element with one of these tags is
 * unwrapped, its content stays in the line.
 *
 * Any other element that isn't kept is treated like a `<div>`: its content becomes a block of its own. For an unknown
 * element that is the safer guess, since splitting one sentence in two is a smaller mistake than joining two
 * paragraphs into one sentence.
 */
export const INLINE_WRAPPER_TAGS = new Set([
	'span',
	'font',
	'label',
	'big',
	'tt',
	'nobr',
	'acronym',
	'dfn',
	'data',
	'bdi',
	'bdo',
	'ruby',
	'rt',
	'rp',
]);

/**
 * The inline tags of the archive tree: an element with one of these tags is part of a line of text. An element with
 * any other tag is a block.
 *
 * These are the kept inline tags and `span`. A `<span>` of the page is never kept (it is in `INLINE_WRAPPER_TAGS`),
 * but the parser creates `<span>` elements of its own: `<span data-media>` as a media placeholder, and `<span id>`
 * for a link on the page to point to.
 */
export const INLINE_TAGS = new Set([...KEPT_INLINE_TAGS, 'span']);

/**
 * Tags that the archive only allows inline content in (text, links, emphasis), like `<p>`. If the page has a block
 * inside one, `keepElement()` does one of two things:
 *
 * - A block that only groups content, such as a `<div>`, becomes inline content:
 *   `<h2><div>Del</div><div>to</div></h2>` → `<h2>Del to</h2>`
 * - Any other block, such as a list, splits the element in two:
 *   `<h2>Før<ul>…</ul>etter</h2>` → `<h2>Før</h2><ul>…</ul><h2>etter</h2>`
 */
export const PARAGRAPH_LIKE_TAGS = new Set([
	'p',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'dt',
	'figcaption',
	'summary',
	'pre',
]);

/**
 * Tags that can contain either inline content or blocks, like a table cell (`<td>`) with or without paragraphs in it.
 * A list item (`<li>`) works the same way. `keepElement()` makes the content one or the other, never a mix:
 *
 * - `<li><div>Punkt</div></li>` → `<li>Punkt</li>`
 * - `<li>Tekst<ul>…</ul></li>` → `<li><p>Tekst</p><ul>…</ul></li>`
 *
 * A table `<caption>` is in this list because the frontend puts the title of a table in it as a heading:
 * `<caption><h3>Tabell 1</h3></caption>`. If a caption could only contain inline content, the heading would be moved
 * out of it and become a child of the `<table>`, where HTML allows no heading.
 */
export const CELL_LIKE_TAGS = new Set(['li', 'td', 'th', 'dd', 'address', 'caption']);

/** Void elements: they have no content and no closing tag. */
export const VOID_TAGS = new Set(['br', 'hr', 'col', 'wbr']);

/**
 * The attributes that are kept on each tag, in addition to `KEPT_GLOBAL_ATTRIBUTES`. Every other attribute is
 * removed.
 *
 * content.ts has four rules of its own: a link keeps its `href`, an element keeps its `id` if a link on the page
 * points to it, a landmark keeps its `aria-label`, and a `<details>` is always given `open`.
 *
 * @example
 * `<td class="tall" colspan="2" style="width: 50%">` → `<td colspan="2">`
 */
export const KEPT_ATTRIBUTES_BY_TAG = new Map<string, readonly string[]>([
	['td', ['colspan', 'rowspan']],
	['th', ['colspan', 'rowspan', 'scope']],
	['col', ['span']],
	['colgroup', ['span']],
	['ol', ['start', 'reversed', 'type']],
	['li', ['value']],
	['time', ['datetime']],
	['abbr', ['title']],
	['q', ['cite']],
	['blockquote', ['cite']],
]);

/** Attributes that are kept on every tag. */
export const KEPT_GLOBAL_ATTRIBUTES: readonly string[] = ['lang', 'dir'];

/**
 * The ids of the elements that nav-dekoratoren (the shared header and footer of nav.no) adds to a page. An element
 * with one of these ids is skipped.
 *
 * Such an element is outside the content root. It is only read when no content root was found and the whole `<body>`
 * is read.
 */
export const DECORATOR_IDS = new Set(['decorator-header', 'decorator-footer', 'decorator-env']);

/**
 * The level of a heading tag, or undefined for any other tag.
 *
 * @example
 * `headingLevelOf('h3')` → `3`
 * `headingLevelOf('p')` → `undefined`
 */
export const headingLevelOf = (tag: string): number | undefined => {
	const level = /^h([1-6])$/.exec(tag)?.[1];
	return level === undefined ? undefined : Number(level);
};
