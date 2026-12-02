// The plain text and the headings of an archive tree.
import { isBlock, type ArchiveNode } from './archiveTree.ts';
import { headingLevelOf } from './rules.ts';

// Characters that are never visible: the soft hyphen, the zero-width space, the zero-width non-joiner and joiner, the
// word joiner and the byte order mark. They only tell a browser where a line may break and how letters join.
const INVISIBLE_CHARACTERS = /[\u00AD\u200B-\u200D\u2060\uFEFF]/g;

// No-break space, figure space and narrow no-break space. They become normal spaces, so that a search for "6 G" finds
// a page that has "6&nbsp;G".
const NO_BREAK_SPACES = /[\u00A0\u2007\u202F]/g;

// Puts text in the form that is searched and compared: each letter as one character (an `a` followed by a combining
// ring becomes `å`), no invisible characters, and normal spaces in place of no-break spaces.
const normalizeCharacters = (text: string): string =>
	text.normalize('NFC').replace(INVISIBLE_CHARACTERS, '').replace(NO_BREAK_SPACES, ' ');

/**
 * Normalizes a piece of text for search and comparison: removes invisible characters, turns every run of whitespace into
 * one normal space, and trims both ends.
 *
 * @example
 * `normalizeText('  Arbeidsavklarings\u00ADpenger \n (AAP)\u00A0')` → `'Arbeidsavklaringspenger (AAP)'`
 */
export const normalizeText = (text: string): string => normalizeCharacters(text).replace(/\s+/g, ' ').trim();

// Returns the text of a node, with a line break before and after every block, a line break for a <br>, and a tab
// after every table cell. Text inside <nav> is left out. The whitespace is not normalized: `toText()` does that.
//
// `<p>Hei <b>du</b><br>der</p>` → `'\nHei du\nder\n'`
// `<tr><td>2024</td><td>1 234</td></tr>` → `'\n2024\t1 234\t\n'`
const textWithLineBreaksOf = (node: ArchiveNode): string => {
	if (typeof node === 'string') return node;
	// Menus and breadcrumbs are made of the titles of other pages. A search for this page shouldn't match them.
	if (node.tag === 'nav') return '';
	if (node.tag === 'br') return '\n';

	const inner = node.children.map(textWithLineBreaksOf).join('');
	if (node.tag === 'td' || node.tag === 'th') return `${inner}\t`;
	return isBlock(node) ? `\n${inner}\n` : inner;
};

// Normalizes one line of `toText()`: single spaces, no space next to a tab or at either end, and no tab after the last
// cell of a table row.
//
// `' År \t Antall \t'` → `'År\tAntall'`
const normalizeLine = (line: string): string =>
	line
		.replace(/ +/g, ' ')
		.replace(/ ?\t ?/g, '\t')
		// `textWithLineBreaksOf()` puts a tab after every cell. This removes the one after the last cell.
		.replace(/\t$/, '')
		.replace(/^ | $/g, '');

/**
 * Converts the top-level nodes of an archived page to plain text, for full-text search.
 *
 * Every block becomes a line of its own, and a `<br>` starts a new line. A table row becomes one line with a tab
 * between its cells (several lines if a cell has several paragraphs). Text inside `<nav>` is left out.
 *
 * Every node in `nodes` gets a line of its own, so `nodes` should be blocks. Given the inline nodes of one paragraph,
 * it puts a line break between them: `toText(['Arbeids', <b>avklaring</b>])` → `'Arbeids\navklaring'`. Use
 * `toLineOfText()` for inline nodes.
 *
 * The content hash is built from this text. A change to what this function returns needs a higher `HASH_VERSION` in
 * hash.ts.
 *
 * @example
 * `<h1>AAP</h1><p>Sikrer deg <b>inntekt</b>.<br>Les mer.</p>` → `'AAP\nSikrer deg inntekt.\nLes mer.'`
 * `<table><tr><th>År</th><th>Antall</th></tr><tr><td>2024</td><td>1 234</td></tr></table>` → `'År\tAntall\n2024\t1 234'`
 */
export const toText = (nodes: ArchiveNode[]): string =>
	// Every top-level node gets a line of its own
	normalizeCharacters(nodes.map(textWithLineBreaksOf).join('\n'))
		.split('\n')
		.map(normalizeLine)
		.filter((line) => line.trim() !== '')
		.join('\n');

/**
 * Converts nodes to one line of text: the text of the nodes one after the other, normalized. Use it for the text of
 * inline content, such as the text of a link or the title of an accordion.
 *
 * The nodes are not put on lines of their own, as `toText()` does. A block or a `<br>` inside the nodes gives a space.
 *
 * @example
 * `Les <b>mer</b>.` → `'Les mer.'`
 * `Linje en<br>linje to` → `'Linje en linje to'`
 * `<p>AAP</p><p>Pengestøtte ved sykdom.</p>` → `'AAP Pengestøtte ved sykdom.'`
 */
export const toLineOfText = (nodes: ArchiveNode[]): string => normalizeText(nodes.map(textWithLineBreaksOf).join(''));

/** A heading in an archived page. */
export type Heading = {
	/** 1 for `<h1>` to 6 for `<h6>` */
	level: number;
	text: string;
};

/**
 * Lists the headings of an archived page in document order.
 *
 * A heading inside `<nav>` is listed too. `headings` lists the headings of the archived HTML, and `toText()` only
 * leaves `<nav>` out to keep menus out of the search text.
 *
 * @example
 * `<h1>AAP</h1><section><h2>Hvem kan få?</h2><p>…</p></section>`
 * → `[{ level: 1, text: 'AAP' }, { level: 2, text: 'Hvem kan få?' }]`
 */
export const headingsOf = (nodes: ArchiveNode[]): Heading[] =>
	nodes.flatMap((node): Heading[] => {
		if (typeof node === 'string') return [];
		const level = headingLevelOf(node.tag);
		return level === undefined ? headingsOf(node.children) : [{ level, text: toLineOfText([node]) }];
	});
