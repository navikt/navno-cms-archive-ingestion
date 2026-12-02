import { isMediaPlaceholder, type ArchiveElement, type ArchiveNode } from './archiveTree.ts';
import { VOID_TAGS } from './rules.ts';

// Elements that are kept even with nothing inside them: a void element such as <br>, a media placeholder, and an
// element with an id (it has an id because a link on the page points to it).
const isKeptWhenEmpty = (element: ArchiveElement) =>
	VOID_TAGS.has(element.tag) || isMediaPlaceholder(element) || 'id' in element.attrs;

// Removes what a browser doesn't show at the end of a block: trailing spaces, trailing <br>s, and elements that are
// left empty. Changes `nodes` in place.
//
// `Hei <b>du </b><br> ` → `Hei <b>du</b>`
const trimEnd = (nodes: ArchiveNode[]): void => {
	// Each round looks at the last node, and either removes it or stops
	for (let last = nodes.at(-1); last !== undefined; last = nodes.at(-1)) {
		if (typeof last === 'string') {
			const trimmed = last.replace(/ +$/, '');
			if (trimmed !== '') {
				nodes[nodes.length - 1] = trimmed;
				return;
			}
			nodes.pop();
		} else if (last.tag === 'br') {
			nodes.pop();
		} else {
			// The end of the content may be inside the last element, so that element is trimmed the same way
			trimEnd(last.children);
			if (last.children.length > 0 || isKeptWhenEmpty(last)) return;
			nodes.pop();
		}
	}
};

/**
 * Normalizes the whitespace in the inline content of one block, such as the children of a `<p>`, to what a browser
 * would show:
 *
 * - no whitespace at the start or at the end
 * - never two spaces in a row, also when the two are in different elements
 * - no space right after a `<br>`
 * - no `<br>` at the start or at the end
 * - no elements with nothing in them, except media placeholders and elements with an id
 *
 * Without this, the same sentence would come out differently each time the frontend moves a space from one side of a
 * tag to the other.
 *
 * @example
 * ` En <a href="/x"> lenke </a> ` → `En <a href="/x">lenke</a>`
 * `<b></b>Linje<br> ` → `Linje`
 *
 * @param inlineNodes Inline nodes only. The whitespace inside each text node must already be collapsed to single
 *   spaces, which `readContent()` does.
 * @returns New nodes. `inlineNodes` is not changed.
 */
export const normalizeWhitespace = (inlineNodes: ArchiveNode[]): ArchiveNode[] => {
	// True where a space would not be visible: at the start, right after another space, and right after a <br>
	let spaceIsRedundant = true;
	// False until something visible has come. A <br> before that would only make an empty first line.
	let hasContent = false;

	// Goes through the nodes in document order. Leaves out each space that would not be visible, each <br> before the
	// first content, and each element that ends up empty. Returns new nodes.
	const removeRedundantSpaces = (nodes: ArchiveNode[]): ArchiveNode[] => {
		const result: ArchiveNode[] = [];

		for (const node of nodes) {
			if (typeof node === 'string') {
				const text = spaceIsRedundant ? node.replace(/^ +/, '') : node;
				if (text === '') continue;
				spaceIsRedundant = text.endsWith(' ');
				hasContent = true;
				// Two text nodes end up next to each other when an empty element between them was left out
				const previous = result.at(-1);
				if (typeof previous === 'string') result[result.length - 1] = previous + text;
				else result.push(text);
			} else if (node.tag === 'br') {
				if (!hasContent) continue;
				spaceIsRedundant = true;
				result.push(node);
			} else {
				const children = removeRedundantSpaces(node.children);
				if (children.length === 0 && !isKeptWhenEmpty(node)) continue;
				// An empty element that is kept, such as a placeholder for an image, is visible. A space after it shows.
				if (children.length === 0) spaceIsRedundant = false;
				hasContent = true;
				result.push({ ...node, children });
			}
		}

		return result;
	};

	const result = removeRedundantSpaces(inlineNodes);
	trimEnd(result);
	return result;
};
