// The content hash, which tells whether a page has changed since it was last archived.
import { createHash } from 'node:crypto';
import type { Link, Media } from './content.ts';
import { stableUrlKey } from './urls.ts';

// The version of the way the hash is computed. Every hash starts with it, as in `1:6d8b37d8…`.
//
// Raise it when a change to the code gives an unchanged page a different hash: a change to `hashInput` below, or to
// what it is built from (`toText()` in text.ts, `stableUrlKey()` in urls.ts, and the `kind` of a link and the `label`
// of a media item in content.ts). A hash computed the old way then never equals one computed the new way, so no page
// is taken to be unchanged by mistake. Every page gets one new snapshot at its next capture.
//
// Raising it is needed only once the package is deployed and an archive has snapshots that must be kept. Until then
// the version stays at 1.
const HASH_VERSION = 1;

// A date as the frontend writes it next to a label: `06.08.2026` (`L` in Norwegian), `06/08/2026` (`L` in British
// English), `6. august 2026` and `6. august` (`formatDate()` in nav-enonicxp-frontend).
const DATE = String.raw`(?:\d{1,2}[./]\d{1,2}[./]\d{4}|\d{1,2}\. \p{L}+(?: \d{4})?)`;

// A line of text that is only the date a page was published, the date it was updated, or both, as the frontend writes
// it: `Publisert 07.03.2020 | Oppdatert 06.08.2026`, `Oppdatert 03.11.2026`, `Updated 6. August 2026`. The labels are
// the `dates` of the frontend's translations. Polish and Sami pages get the Norwegian ones, and Ukrainian and Russian
// pages the English ones.
const DATE_LINE = new RegExp(
	String.raw`^(?:(?:Publisert|Published) ${DATE}(?: \| (?:Oppdatert|Updated) ${DATE})?|(?:Oppdatert|Updated) ${DATE})$`,
	'u'
);

// Removes the lines of `toText()` that are only the date a page was published or updated. The date it was updated is
// the time XP last saved the page, which changes when nothing on the page has, and the archive records changes to the
// content. A date in a sentence is kept: only a line that is nothing but the date is removed.
//
// `'Publisert 07.03.2020 | Oppdatert 06.08.2026\nTelefon'` → `'Telefon'`
// `'Fristen er 06.08.2026'` → `'Fristen er 06.08.2026'`
const withoutDateLines = (text: string): string =>
	text
		.split('\n')
		.filter((line) => !DATE_LINE.test(line))
		.join('\n');

/**
 * Hashes the content of a page. Two renderings of a page get the same hash if they have the same content, so a new
 * snapshot is only needed when the hash changes.
 *
 * The hash is made from:
 *
 * - the text that `toText()` returns, with every run of whitespace counted as one space. Text inside `<nav>` is not
 *   in it, and nor is a line that is only the date the page was published or updated, such as
 *   `Publisert 07.03.2020 | Oppdatert 06.08.2026`.
 * - the targets of the links, apart from links to places on the page itself
 * - the images, videos and embeds, each by its URL, or by its label if it has no URL
 *
 * The markup is not part of it. A frontend release that renames every class, changes the wrappers or asks for images
 * at another width leaves the hash as it was. An editor changing one word gives a new hash, unless the word is inside
 * a `<nav>`: a change inside a `<nav>` only gives a new hash when it changes a link or a media item. XP updating the
 * page without changing it, which changes only the date the page shows as updated, leaves the hash as it was.
 *
 * @example
 * `hashOf({ text: 'Hei', links: [], media: [] }, new URL('https://www.nav.no/aap'))`
 * → `'1:6d8b37d8…'`: the hash version, a colon, and 64 hex digits of SHA-256
 *
 * @param pageUrl The URL of the page, as given to `parsePage()`. A link to the host of this URL is hashed as its
 *   path and query, without the host. The same page then gets the same hash at `https://www.nav.no/aap` and at
 *   `http://nav-enonicxp-frontend/aap`.
 */
export const hashOf = (content: { text: string; links: Link[]; media: Media[] }, pageUrl: URL): string => {
	// Each link target once, in sorted order. The hash then stays the same when a link is repeated, and when the same
	// links come in another order. (When links in the text change places, `text` changes, and the hash with it.)
	const linkTargets = content.links
		.filter((link) => link.kind !== 'anchor')
		.map((link) => `${link.kind} ${stableUrlKey(link.href, pageUrl)}`);

	// Every media item, in document order. Adding, removing, replacing or moving an image changes the hash.
	const mediaItems = content.media.map(
		(item) => `${item.kind} ${item.src ? stableUrlKey(item.src, pageUrl) : item.label}`
	);

	const hashInput = {
		text: withoutDateLines(content.text).replace(/\s+/g, ' '),
		links: [...new Set(linkTargets)].toSorted(),
		media: mediaItems,
	};

	return `${HASH_VERSION}:${createHash('sha256').update(JSON.stringify(hashInput)).digest('hex')}`;
};
