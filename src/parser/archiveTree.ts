import type { Html } from '@itsy/html';
import { element } from '@itsy/html/frame';
import { INLINE_TAGS, VOID_TAGS } from './rules.ts';

/** The attributes of an archive element, by name: `{ href: '/aap' }` */
export type Attributes = Record<string, string>;

/**
 * An element of the archived page. `readContent()` builds a tree of these from the HTML of the page, and `toHtml()`
 * writes the tree out as HTML again.
 *
 * @example
 * `{ tag: 'a', attrs: { href: '/aap' }, children: ['Les om AAP'] }` is `<a href="/aap">Les om AAP</a>`
 */
export type ArchiveElement = { tag: string; attrs: Attributes; children: ArchiveNode[] };

/** A node of the archived page: an element, or a string of text. */
export type ArchiveNode = ArchiveElement | string;

/**
 * Creates an element.
 *
 * @example
 * `createElement('p', {}, ['Hei'])` → `{ tag: 'p', attrs: {}, children: ['Hei'] }`
 */
export const createElement = (tag: string, attrs: Attributes = {}, children: ArchiveNode[] = []): ArchiveElement => ({
	tag,
	attrs,
	children,
});

/**
 * Whether a node is text made of nothing but whitespace. A no-break space counts as whitespace here.
 *
 * @example
 * `' '` → `true`
 * `'tekst'` → `false`
 * `<br>` → `false`
 */
export const isBlank = (node: ArchiveNode): boolean => typeof node === 'string' && node.trim() === '';

/**
 * Whether a node is a media placeholder: the `<span data-media="image">` that replaces an image, a video or an embed.
 */
export const isMediaPlaceholder = (node: ArchiveNode): boolean =>
	typeof node !== 'string' && 'data-media' in node.attrs;

/**
 * Whether a node is a block: an element that starts on a new line, such as `<p>` or `<ul>`.
 *
 * An inline element with a block inside it counts as a block too, because a paragraph can't contain it.
 *
 * @example
 * `<ul>…</ul>` → `true`
 * `<a href="/aap">AAP</a>` → `false`
 * `<a href="/aap"><p>AAP</p><p>Pengestøtte ved sykdom.</p></a>` → `true`
 * `'tekst'` → `false`
 */
export const isBlock = (node: ArchiveNode): node is ArchiveElement =>
	typeof node !== 'string' && (!INLINE_TAGS.has(node.tag) || node.children.some(isBlock));

// Renders an element and everything in it with `@itsy/html`. The library writes the tags, and escapes the text and
// the attribute values.
const renderElement = ({ tag, attrs, children }: ArchiveElement): Html => {
	const sortedAttrs = Object.fromEntries(
		Object.keys(attrs)
			.toSorted()
			.map((name) => [name, attrs[name]])
	);

	// A void element such as <br> has no end tag, and the library accepts no body for it
	if (VOID_TAGS.has(tag)) return element({ tag, attrs: sortedAttrs });

	return element({
		tag,
		attrs: sortedAttrs,
		body: children.map((child) => (typeof child === 'string' ? child : renderElement(child))),
	});
};

/**
 * Writes an element and everything in it out as HTML.
 *
 * `@itsy/html` does the writing. It escapes `&`, `<`, `>`, `"` and `'`, in text and in attribute values.
 *
 * Attributes are written in alphabetical order. The HTML of an element then doesn't depend on the order in which its
 * attributes were added to it.
 *
 * @example
 * `toHtml({ tag: 'td', attrs: { rowspan: '2', colspan: '1' }, children: ['Fisk & "vilt"'] })`
 * → `'<td colspan="1" rowspan="2">Fisk &amp; &quot;vilt&quot;</td>'`
 */
export const toHtml = (root: ArchiveElement): string => renderElement(root).markup;
