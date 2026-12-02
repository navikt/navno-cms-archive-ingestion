// What XP's list of published content tells about each piece of content: its type, and the layers it is localized in.
import type { XpNode } from './xpClient.ts';

/** What `indexNodes()` returns. */
export type NodeIndex = {
	/** Returns the content type of content, or undefined for content that no layer lists. */
	typeOf: (id: string) => string | undefined;
	/**
	 * Returns the layer to read the versions of content from, for a page in the layer `pageLocale`. That is the layer
	 * of the page if the content is localized there, and the default layer if not.
	 */
	layerOf: (id: string, pageLocale: string) => string;
};

/**
 * Makes an index of the content that XP's `nodeList` lists, to look up the type of content by its id, and the layer
 * that has the history of content.
 *
 * XP lists content only in the layers it is localized in. In a layer where content is not localized, the layer shows
 * the content of the default layer, and has no complete list of its versions: XP reads the versions from the default
 * layer when it renders such content as it was at an earlier time (getRepoIdForLocalizedContent in nav-enonicxp). The
 * replay reads them from the same layer.
 *
 * @example
 * ```ts
 * const nodes = indexNodes(
 * 	[
 * 		{ id: 'f1', locale: 'no', type: 'portal:fragment' },
 * 		{ id: 'f2', locale: 'no', type: 'portal:fragment' },
 * 		{ id: 'f2', locale: 'en', type: 'portal:fragment' },
 * 	],
 * 	'no'
 * );
 *
 * nodes.typeOf('f1'); // 'portal:fragment'
 * nodes.typeOf('x9'); // undefined
 * nodes.layerOf('f1', 'en'); // 'no': f1 is not localized in English, so an English page shows the Norwegian one
 * nodes.layerOf('f2', 'en'); // 'en'
 * ```
 *
 * @param defaultLocale The locale of XP's default layer, which the other layers get their content from
 */
export const indexNodes = (nodes: Iterable<XpNode>, defaultLocale: string): NodeIndex => {
	const typeById = new Map<string, string>();
	// The ids of the content that is localized in each layer, by locale
	const idsByLocale = new Map<string, Set<string>>();

	for (const { id, locale, type } of nodes) {
		typeById.set(id, type);
		const ids = idsByLocale.get(locale) ?? new Set<string>();
		ids.add(id);
		idsByLocale.set(locale, ids);
	}

	return {
		typeOf: (id) => typeById.get(id),
		layerOf: (id, pageLocale) => (idsByLocale.get(pageLocale)?.has(id) ? pageLocale : defaultLocale),
	};
};
