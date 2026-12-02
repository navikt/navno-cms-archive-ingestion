// Helpers for reading the tree that parse5 makes of a page.
import type { DefaultTreeAdapterTypes } from 'parse5';

/** A node of the page as parse5 parsed it: the document, an element, text or a comment. */
export type DomNode = DefaultTreeAdapterTypes.Node;

/** An element of the page as parse5 parsed it. */
export type DomElement = DefaultTreeAdapterTypes.Element;

/** Whether a node is an element, and not text, a comment or the document. */
export const isElement = (node: DomNode): node is DomElement => 'tagName' in node;

/** Whether a node is a text node. */
export const isText = (node: DomNode): node is DefaultTreeAdapterTypes.TextNode => node.nodeName === '#text';

/** The child nodes of a node. Empty for a node that can't have children, such as text. */
export const childrenOf = (node: DomNode): DomNode[] => ('childNodes' in node ? node.childNodes : []);

/**
 * The value of an attribute, or undefined if the element doesn't have the attribute.
 *
 * @example
 * `getAttribute(<a href="/aap">, 'href')` → `'/aap'`
 * `getAttribute(<a href="/aap">, 'id')` → `undefined`
 */
export const getAttribute = (element: DomElement, name: string): string | undefined =>
	element.attrs.find((attribute) => attribute.name === name)?.value;

/**
 * Whether an element has an attribute, with or without a value.
 *
 * @example
 * `hasAttribute(<button aria-expanded="false">, 'aria-expanded')` → `true`
 * `hasAttribute(<details open>, 'open')` → `true`
 */
export const hasAttribute = (element: DomElement, name: string): boolean =>
	element.attrs.some((attribute) => attribute.name === name);

/**
 * Finds the first element that passes `test`. It tries `node` itself first, and then everything inside it in document
 * order.
 *
 * @example
 * `findElement(document, (element) => getAttribute(element, 'id') === 'maincontent')`
 * → the element with that id, or `undefined`
 */
export const findElement = (node: DomNode, test: (element: DomElement) => boolean): DomElement | undefined => {
	if (isElement(node) && test(node)) return node;
	for (const child of childrenOf(node)) {
		const found = findElement(child, test);
		if (found) return found;
	}
	return undefined;
};

/**
 * Finds the first element with the given tag name: `node` itself, or else the first one inside it.
 *
 * @example
 * `findByTag(document, 'title')` → the `<title>` element, or `undefined`
 */
export const findByTag = (node: DomNode, tag: string): DomElement | undefined =>
	findElement(node, (element) => element.tagName === tag);

/**
 * Finds every element with the given tag name inside `node`, in document order.
 *
 * @example
 * `findAllByTag(head, 'meta')` → every `<meta>` element in the head
 */
export const findAllByTag = (node: DomNode, tag: string): DomElement[] => {
	const found: DomElement[] = [];

	const visit = (parent: DomNode): void => {
		for (const child of childrenOf(parent)) {
			if (isElement(child) && child.tagName === tag) found.push(child);
			visit(child);
		}
	};
	visit(node);

	return found;
};

// Elements whose text is not text of the page: code, the drawing instructions and labels inside an <svg>, and the
// markup inside a <noscript>, which parse5 gives as text.
//
// `IGNORED_TAGS` in rules.ts can't be used here:
// - It has `title`, and pageInfo.ts reads the <title> of the page with textContentOf().
// - It doesn't have `svg`, because an <svg> is not ignored: convertSvg() in content.ts drops it or replaces it.
const TAGS_WHOSE_TEXT_IS_CODE = new Set(['script', 'style', 'svg', 'template', 'noscript']);

/**
 * All the text inside a node, exactly as it is written in the HTML, whitespace included. Text inside `<script>`,
 * `<style>`, `<svg>`, `<template>` and `<noscript>` is left out.
 *
 * @example
 * `textContentOf(<p>Hei <b>du</b><script>track()</script></p>)` → `'Hei du'`
 */
export const textContentOf = (node: DomNode): string => {
	if (isText(node)) return node.value;
	if (isElement(node) && TAGS_WHOSE_TEXT_IS_CODE.has(node.tagName)) return '';
	return childrenOf(node).map(textContentOf).join('');
};

/**
 * The source code inside a `<script>` element. `textContentOf()` can't be used for this, because it skips scripts.
 *
 * @example
 * `scriptTextOf(<script id="__NEXT_DATA__">{"buildId":"abc"}</script>)` → `'{"buildId":"abc"}'`
 */
export const scriptTextOf = (script: DomElement): string =>
	script.childNodes.map((child) => (isText(child) ? child.value : '')).join('');
