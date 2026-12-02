// Builds the elements of the archive tree, and corrects how blocks and inline content are nested in them. The
// frontend's HTML often nests them in ways HTML doesn't allow: it puts a <div> inside a link, or builds a heading out
// of several <div>s.
//
// content.ts calls the five exports of this file: keepElement() for an element that is kept, unwrapElement() for a
// wrapper, unwrapBlock() and unwrapInline() for a button or a link that is unwrapped, and wrapInlineInParagraphs() for
// the children of the content root. The functions without `export` are their helpers.
import {
	createElement,
	isBlank,
	isBlock,
	isMediaPlaceholder,
	type ArchiveElement,
	type ArchiveNode,
	type Attributes,
} from './archiveTree.ts';
import { CELL_LIKE_TAGS, INLINE_TAGS, INLINE_WRAPPER_TAGS, PARAGRAPH_LIKE_TAGS, VOID_TAGS } from './rules.ts';
import { normalizeWhitespace } from './whitespace.ts';

// An empty element with an id. It is only there so that a link on the page has an element to point to.
const isEmptyLinkedElement = (node: ArchiveNode) =>
	typeof node !== 'string' && node.children.length === 0 && 'id' in node.attrs;

// A <p> without attributes. Replacing it by its children loses no attribute.
const isBareParagraph = (element: ArchiveElement) => element.tag === 'p' && Object.keys(element.attrs).length === 0;

// Returns the element in a list, or an empty list if the element has no children: `<ul></ul>` → `[]`
const unlessEmpty = (element: ArchiveElement): ArchiveNode[] => (element.children.length > 0 ? [element] : []);

// Goes through `nodes` and collects the inline nodes up to the next block, or up to the end. Each such group is
// whitespace-normalized and replaced by what `wrap` returns for it. A group with nothing visible left in it is
// removed, and `wrap` is not called for it. The blocks are left as they are.
//
// With a `wrap` that puts its inline nodes in a <p>:  `Hei <b>du</b><ul>…</ul> <i> </i>`  →  `<p>Hei <b>du</b></p><ul>…</ul>`
const wrapInlineNodes = (nodes: ArchiveNode[], wrap: (inlineNodes: ArchiveNode[]) => ArchiveNode[]): ArchiveNode[] => {
	const result: ArchiveNode[] = [];
	// The inline nodes since the last block
	let pendingInlineNodes: ArchiveNode[] = [];

	const wrapPendingInlineNodes = () => {
		const inlineNodes = normalizeWhitespace(pendingInlineNodes);
		pendingInlineNodes = [];
		if (inlineNodes.length > 0) result.push(...wrap(inlineNodes));
	};

	for (const node of nodes) {
		if (isBlock(node)) {
			wrapPendingInlineNodes();
			result.push(node);
		} else {
			pendingInlineNodes.push(node);
		}
	}
	wrapPendingInlineNodes();

	return result;
};

/**
 * Wraps loose inline content in `<p>` elements, and leaves blocks as they are. On the page, text next to a block was
 * shown as a block of its own. The `<p>` keeps it a block in the archive.
 *
 * The inline content is whitespace-normalized, and inline content with nothing visible in it is removed.
 *
 * @example
 * `Løs tekst<ul>…</ul>og <b>mer</b>` → `<p>Løs tekst</p><ul>…</ul><p>og <b>mer</b></p>`
 *
 * ` Løs tekst <ul>…</ul> ` → `<p>Løs tekst</p><ul>…</ul>`
 *
 * A media placeholder, or an empty element that a link points to, is not text. Alone, it is not wrapped:
 *
 * `<span data-media="image">Figur 1</span><ul>…</ul>` → unchanged
 */
export const wrapInlineInParagraphs = (nodes: ArchiveNode[]): ArchiveNode[] =>
	wrapInlineNodes(nodes, (inlineNodes) =>
		inlineNodes.every((node) => isMediaPlaceholder(node) || isEmptyLinkedElement(node))
			? inlineNodes
			: [createElement('p', {}, inlineNodes)]
	);

// If `nodes` is a single bare <p> and nothing else (whitespace around it doesn't count), returns the children of
// that <p>. Otherwise returns undefined.
//
// `<p>Tekst</p>` → `Tekst`
// `<p>En</p><p>To</p>` → undefined
const childrenOfOnlyParagraph = (nodes: ArchiveNode[]): ArchiveNode[] | undefined => {
	const [first, ...rest] = nodes.filter((node) => !isBlank(node));
	if (first === undefined || typeof first === 'string' || rest.length > 0) return undefined;
	return isBareParagraph(first) ? first.children : undefined;
};

// Turns blocks that only group content back into inline content, with a space where each block began and ended.
// Blocks with a meaning of their own, such as a list or a table, are left as they are.
//
// `<p>Del</p><p>to</p>` → ` Del  to `
// `<div id="mal"><p>Tittel</p></div>` → ` <span id="mal"> Tittel </span> `
// `<a href="/x"><p>Tittel</p><p>Ingress</p></a>` → `<a href="/x"> Tittel  Ingress </a>`
const flattenToInline = (nodes: ArchiveNode[]): ArchiveNode[] =>
	nodes.flatMap((node): ArchiveNode[] => {
		if (typeof node === 'string') return [node];
		if (isBareParagraph(node)) return [' ', ...flattenToInline(node.children), ' '];
		// The only <div> in the archive tree is one made to keep an id (see unwrapBlock, and the end of convert() in
		// content.ts). In inline content, a <span> keeps the id instead.
		if (node.tag === 'div') return [' ', createElement('span', node.attrs, flattenToInline(node.children)), ' '];
		if (INLINE_TAGS.has(node.tag) && node.children.some(isBlock)) {
			return [{ ...node, children: flattenToInline(node.children) }];
		}
		return [node];
	});

// Splits an element at the blocks inside it: the inline content before, between and after the blocks each gets its
// own copy of the element, and the blocks come between the copies. Only the first copy gets the id, because an id
// must be unique.
//
// `<h2 id="a">Før<ul>…</ul>etter</h2>` → `<h2 id="a">Før</h2><ul>…</ul><h2>etter</h2>`
//
// When the children are all blocks, no copy is made, so the id is put on a <div> around the blocks instead:
// `<h2 id="a"><ul>…</ul></h2>` → `<div id="a"><ul>…</ul></div>`
const splitAtBlocks = (tag: string, attrs: Attributes, children: ArchiveNode[]): ArchiveNode[] => {
	const { id: _, ...attrsWithoutId } = attrs;
	let isFirst = true;

	const result = wrapInlineNodes(children, (inlineNodes) => {
		const copy = createElement(tag, isFirst ? attrs : attrsWithoutId, inlineNodes);
		isFirst = false;
		return [copy];
	});

	const noCopyWasMade = isFirst;
	return noCopyWasMade && attrs.id !== undefined ? [createElement('div', { id: attrs.id }, result)] : result;
};

// Builds an inline element such as <a> or <strong>. What it returns depends on the children:
//
// - No blocks: the element as it is. Its whitespace is normalized later, together with the text around it.
//   `<a href="/x">tekst</a>` → unchanged
//
// - One paragraph and nothing else: the paragraph and the element swap places. The frontend had a <div> inside the
//   link, so the link was shown on a line of its own. As a paragraph it still is, and the text after it is not joined
//   to it.
//   `<a href="/x"><p>Tittel</p></a>` → `<p><a href="/x">Tittel</a></p>`
//
// - Any other blocks, as in a link around a whole card: the element stays around them, and loose text between the
//   blocks is wrapped in <p>.
//   `<a href="/x"><p>Tittel</p>Ingress</a>` → `<a href="/x"><p>Tittel</p><p>Ingress</p></a>`
const keepInline = (tag: string, attrs: Attributes, children: ArchiveNode[]): ArchiveNode[] => {
	if (!children.some(isBlock)) return [createElement(tag, attrs, children)];

	const paragraphChildren = childrenOfOnlyParagraph(children);
	if (paragraphChildren) {
		const inlineNodes = normalizeWhitespace([createElement(tag, attrs, paragraphChildren)]);
		return inlineNodes.length > 0 ? [createElement('p', {}, inlineNodes)] : [];
	}

	return [createElement(tag, attrs, wrapInlineInParagraphs(children))];
};

// Builds an element that can only contain inline content, such as <p> or <h2>.
//
// A heading built from several <div>s becomes one line:
// `<h2><p>Del</p><p>to</p></h2>` → `<h2>Del to</h2>`
//
// A block that can't be flattened, such as a list, splits the element:
// `<h2>Før<ul>…</ul>etter</h2>` → `<h2>Før</h2><ul>…</ul><h2>etter</h2>`
//
// Whitespace in <pre> is content and is kept:
// `<pre>  linje 1\n  linje 2</pre>` → unchanged
const keepParagraphLike = (tag: string, attrs: Attributes, children: ArchiveNode[]): ArchiveNode[] => {
	const flattened = flattenToInline(children);
	if (flattened.some(isBlock)) return splitAtBlocks(tag, attrs, flattened);
	return unlessEmpty(createElement(tag, attrs, tag === 'pre' ? flattened : normalizeWhitespace(flattened)));
};

// Builds an element that can contain either inline content (text, links, emphasis) or blocks, such as <li> or <td>.
//
// A cell with one paragraph and nothing else gets the content of the paragraph directly. The paragraph was only a
// wrapper <div> on the page:
// `<li><p>Punkt</p></li>` → `<li>Punkt</li>`
//
// In a cell with blocks, loose text is wrapped in <p>:
// `<li>Tekst<ul>…</ul></li>` → `<li><p>Tekst</p><ul>…</ul></li>`
//
// An empty <td> or <th> is kept, because removing it would move the cells after it one column to the left. Any other
// empty element is removed.
const keepCellLike = (tag: string, attrs: Attributes, children: ArchiveNode[]): ArchiveNode[] => {
	const unwrapped = childrenOfOnlyParagraph(children) ?? children;
	const content = unwrapped.some(isBlock) ? wrapInlineInParagraphs(unwrapped) : normalizeWhitespace(unwrapped);
	const isTableCell = tag === 'td' || tag === 'th';
	return content.length > 0 || isTableCell ? [createElement(tag, attrs, content)] : [];
};

/**
 * Builds the archive element for a tag in `KEPT_TAGS`, from children that are already converted.
 *
 * The children are rearranged where needed: loose text next to blocks is wrapped in `<p>`, a paragraph or a heading
 * contains no blocks, and an inline element doesn't end up around a single paragraph. The whitespace of the inline
 * content of a block is normalized.
 *
 * A block that ends up empty is removed, except a `<td>` or a `<th>`. An inline element is returned as it is, also
 * when it is empty or has a space at its edge: `normalizeWhitespace()` handles it together with the text around it,
 * when the block that it is in is built.
 *
 * The result is not always valid HTML. An inline element around several blocks is kept around them.
 *
 * @example
 * `keepElement('section', {}, [text, list])`, where the children are `Løs tekst<ul>…</ul>`
 * → `<section><p>Løs tekst</p><ul>…</ul></section>`
 *
 * `keepElement('h2', {}, [paragraph, paragraph])`, where the children are `<p>Del</p><p>to</p>`
 * → `<h2>Del to</h2>`
 *
 * `keepElement('ul', {}, [])` → `[]`
 *
 * @returns The element in a list. The list is empty if the element was removed, and has several nodes if the
 *   element had to be split.
 */
export const keepElement = (tag: string, attrs: Attributes, children: ArchiveNode[]): ArchiveNode[] => {
	if (VOID_TAGS.has(tag)) return [createElement(tag, attrs)];
	if (INLINE_TAGS.has(tag)) return keepInline(tag, attrs, children);
	if (PARAGRAPH_LIKE_TAGS.has(tag)) return keepParagraphLike(tag, attrs, children);
	if (CELL_LIKE_TAGS.has(tag)) return keepCellLike(tag, attrs, children);
	// Any other element is a container of blocks, such as <section>, <ul> or <blockquote>
	return unlessEmpty(createElement(tag, attrs, wrapInlineInParagraphs(children)));
};

/**
 * Replaces an inline wrapper, such as a `<span>`, with its children. The children stay in the line of text that the
 * wrapper was in.
 *
 * @example
 * `unwrapInline(undefined, [text])`, where the wrapper was `<span>ord</span>` → `ord`
 *
 * `unwrapInline('hvem', [text])`, where the wrapper was `<span id="hvem">ord</span>` → `<span id="hvem">ord</span>`
 *
 * @param linkedId The id of the wrapper, if a link on the page points to it. A `<span>` with only that id is then
 *   kept around the children, so that the link still has an element to point to.
 */
export const unwrapInline = (linkedId: string | undefined, children: ArchiveNode[]): ArchiveNode[] =>
	linkedId === undefined ? children : [createElement('span', { id: linkedId }, children)];

/**
 * Replaces a block wrapper, such as a `<div>`, with its children. The wrapper was a block on the page, and its content
 * stays one: loose text in it is wrapped in `<p>`.
 *
 * @example
 * `unwrapBlock(undefined, [text, paragraph])`, where the wrapper was `<div>Tekst<p>Avsnitt</p></div>`
 * → `<p>Tekst</p><p>Avsnitt</p>`
 *
 * `unwrapBlock('hvem', [text])`, where the wrapper was `<div id="hvem">Tekst</div>`
 * → `<div id="hvem"><p>Tekst</p></div>`
 *
 * @param linkedId The id of the wrapper, if a link on the page points to it. A `<div>` with only that id is then kept
 *   around the children, so that the link still has an element to point to.
 */
export const unwrapBlock = (linkedId: string | undefined, children: ArchiveNode[]): ArchiveNode[] => {
	const blocks = wrapInlineInParagraphs(children);
	return linkedId === undefined ? blocks : [createElement('div', { id: linkedId }, blocks)];
};

/**
 * Replaces an element that has no meaning of its own with its children: with `unwrapInline()` for a tag in
 * `INLINE_WRAPPER_TAGS`, and with `unwrapBlock()` for any other tag.
 *
 * @example
 * `unwrapElement('span', undefined, [text])`, where the element was `<span>ord</span>` → `ord`
 *
 * `unwrapElement('div', undefined, [text])`, where the element was `<div>Tekst</div>` → `<p>Tekst</p>`
 */
export const unwrapElement = (tag: string, linkedId: string | undefined, children: ArchiveNode[]): ArchiveNode[] =>
	INLINE_WRAPPER_TAGS.has(tag) ? unwrapInline(linkedId, children) : unwrapBlock(linkedId, children);
