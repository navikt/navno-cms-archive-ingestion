// Helpers for the URLs in a page: what a URL points to, its file name, and a key that identifies its target.
import type { Link } from './content.ts';

// The path of an attachment in Enonic XP: /_/attachment/<inline or download>/<content id>:<fingerprint>/<file name>.
// The fingerprint changes when the file is replaced, so the content id and the fingerprint together identify one
// version of one file.
//
// On a page in another language than Norwegian bokmål, the path has a layer after `/_/`, as in /_/en/attachment/….
// The frontend writes the layer of the page's language into the URL of each image and attachment
// (`transformToXpLayerUrl()` in nav-enonicxp-frontend): `nn` on a page in nynorsk, `en` on a page in English.
// `(?:[^/]+\/)?` matches the layer.
const XP_ATTACHMENT_PATH = /\/_\/(?:[^/]+\/)?attachment\/(?:inline|download)\/([0-9a-f-]{36}:[0-9a-f]+)\/[^/]+$/i;

// The path of an image or an attachment in XP, with or without a layer, at any scale and under any file name
const XP_IMAGE_OR_ATTACHMENT_PATH =
	/\/_\/(?:[^/]+\/)?(?:image|attachment\/(?:inline|download))\/([0-9a-f-]{36}:[0-9a-f]+)\//i;

/**
 * A link whose path ends in one of these extensions is a link to a document or a data file (`kind: 'file'`). A link to
 * an XP attachment is a file link whatever its extension is.
 */
export const DATA_FILE_EXTENSIONS = new Set([
	'pdf',
	'doc',
	'docx',
	'dot',
	'dotx',
	'rtf',
	'odt',
	'txt',
	'xls',
	'xlsx',
	'xlsm',
	'xlsb',
	'xltx',
	'ods',
	'csv',
	'tsv',
	'json',
	'xml',
	'ppt',
	'pptx',
	'pps',
	'ppsx',
	'odp',
	'zip',
	'epub',
]);

/**
 * The id of an XP attachment, as `<content id>:<fingerprint>`. Undefined for a URL that isn't an XP attachment.
 *
 * @example
 * `https://www.nav.no/_/attachment/download/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518/tall.pdf`
 * → `'dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518'`
 *
 * `https://www.nav.no/_/en/attachment/inline/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518/tall.pdf`, which has the
 * layer `en` in its path → `'dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518'`
 *
 * `https://www.nav.no/tall.pdf` → `undefined`
 */
export const attachmentIdOf = (url: URL): string | undefined => XP_ATTACHMENT_PATH.exec(url.pathname)?.[1];

/**
 * Whether a URL points to an image or an attachment that is stored in XP, which means that an editor uploaded it.
 *
 * @example
 * `https://www.nav.no/_/image/596b70e3-7ea0-46d8-985e-bd935a07c501:f0b68a67/width-768/figur.png` → `true`
 * `https://www.nav.no/_/nn/attachment/inline/596b70e3-7ea0-46d8-985e-bd935a07c501:f0b68a67/List.svg` → `true`
 * `https://www.nav.no/gfx/chat.svg` → `false`
 */
export const isStoredInXp = (url: URL): boolean => XP_IMAGE_OR_ATTACHMENT_PATH.test(url.pathname);

/**
 * The file name at the end of a URL, decoded.
 *
 * @example
 * `https://www.nav.no/_/attachment/download/…/201908%20mottakere.pdf` → `'201908 mottakere.pdf'`
 */
export const fileNameOf = (url: URL): string => {
	const lastSegment = url.pathname.split('/').findLast(Boolean) ?? '';
	try {
		return decodeURIComponent(lastSegment);
	} catch {
		// Not valid percent-encoding. The undecoded name is still usable as a name.
		return lastSegment;
	}
};

/**
 * The file extension of a URL in lower case, or `''` when the path doesn't end in one. An extension is 2 to 5 letters
 * or digits after the last dot of the path.
 *
 * @example
 * `https://www.ssb.no/tabell.XLSX?v=2` → `'xlsx'`
 * `https://www.nav.no/aap` → `''`
 */
export const extensionOf = (url: URL): string => /\.([a-z0-9]{2,5})$/i.exec(url.pathname)?.[1]?.toLowerCase() ?? '';

/**
 * Resolves the value of a URL attribute, such as `src` or `href`, against the URL of the page.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * `resolveUrl('/film.mp4', pageUrl)` → the URL `https://www.nav.no/film.mp4`
 * `resolveUrl(undefined, pageUrl)` → `null`
 * `resolveUrl('', pageUrl)` → `null`. `URL.parse('', pageUrl)` would give the URL of the page itself.
 *
 * @returns Null if the attribute is missing or empty, or if its value can't be parsed as a URL
 */
export const resolveUrl = (value: string | undefined, pageUrl: URL): URL | null =>
	value === undefined || value.trim() === '' ? null : URL.parse(value, pageUrl);

/**
 * The first URL in a `srcset` attribute, or undefined if it has none.
 *
 * @example
 * `firstSrcsetUrl('/a.png 1x, /b.png 2x')` → `'/a.png'`
 * `firstSrcsetUrl('/a.png, /b.png 2x')` → `'/a.png'`
 * `firstSrcsetUrl('')` → `undefined`
 */
export const firstSrcsetUrl = (srcset: string): string | undefined => {
	// The candidates of a srcset are separated by commas. A candidate is a URL, and optionally a space and a width or a
	// density, so the first URL ends at the first space, or at the comma before it.
	const firstUrl = srcset
		.replace(/^[\s,]+/, '')
		.split(/\s+/)[0]
		?.replace(/,+$/, '');
	return firstUrl === '' ? undefined : firstUrl;
};

/**
 * Decodes the fragment of a URL. A fragment that isn't valid percent-encoding is returned as it is.
 *
 * @example
 * `decodeFragment('hvem-kan-f%C3%A5')` → `'hvem-kan-få'`
 * `decodeFragment('100%')` → `'100%'`
 */
export const decodeFragment = (fragment: string): string => {
	try {
		return decodeURIComponent(fragment);
	} catch {
		return fragment;
	}
};

// Whether a URL points to the page itself. The fragment is not compared.
const isSamePage = (url: URL, pageUrl: URL) =>
	url.origin === pageUrl.origin && url.pathname === pageUrl.pathname && url.search === pageUrl.search;

/**
 * Whether a URL points to a place on the page itself.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * `https://www.nav.no/aap#hvem` → `true`
 * `https://www.nav.no/aap` → `false`
 * `https://www.nav.no/dagpenger#hvem` → `false`
 */
export const isPlaceOnPage = (url: URL, pageUrl: URL): boolean => isSamePage(url, pageUrl) && url.hash !== '';

/**
 * Whether a URL points to a document or a data file: an XP attachment, or a path that ends in one of
 * `DATA_FILE_EXTENSIONS`.
 *
 * @example
 * `https://www.nav.no/rapport.pdf` → `true`
 * `https://www.nav.no/_/attachment/inline/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518/infografikk.png` → `true`
 * `https://www.nav.no/aap` → `false`
 */
export const isFileUrl = (url: URL): boolean =>
	(url.protocol === 'http:' || url.protocol === 'https:') &&
	(attachmentIdOf(url) !== undefined || DATA_FILE_EXTENSIONS.has(extensionOf(url)));

/**
 * Classifies a link by what it points to.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * | Link target                       | Kind         |
 * | --------------------------------- | ------------ |
 * | `mailto:post@nav.no`              | `'contact'`  |
 * | `https://www.nav.no/aap#hvem`     | `'anchor'`   |
 * | `https://www.nav.no/rapport.pdf`  | `'file'`     |
 * | `https://www.nav.no/dagpenger`    | `'page'`     |
 * | `https://lovdata.no/lov`          | `'external'` |
 */
export const linkKindOf = (target: URL, pageUrl: URL): Link['kind'] => {
	if (target.protocol !== 'http:' && target.protocol !== 'https:') return 'contact';
	if (isPlaceOnPage(target, pageUrl)) return 'anchor';
	if (isFileUrl(target)) return 'file';
	return target.host === pageUrl.host ? 'page' : 'external';
};

/**
 * The URL of the image itself, for the `src` of an `<img>`.
 *
 * The frontend serves images through the Next.js image optimizer, whose URL has the URL of the original image in its
 * `url` parameter. For such a `src`, this returns the URL of the original image. For any other `src`, it returns the
 * `src` as an absolute URL.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * `/_next/image?url=https%3A%2F%2Fwww.nav.no%2F_%2Fimage%2F…%2Ffigur.png&w=1440&q=90`
 * → `https://www.nav.no/_/image/…/figur.png`
 *
 * `/gfx/chat.svg` → `https://www.nav.no/gfx/chat.svg`
 *
 * @returns Null if `src` is missing or empty, or if it can't be parsed as a URL
 */
export const originalImageUrl = (src: string | undefined, pageUrl: URL): URL | null => {
	const url = resolveUrl(src, pageUrl);
	const originalUrl = url?.pathname.endsWith('/_next/image') ? url.searchParams.get('url') : null;
	return originalUrl ? URL.parse(originalUrl, pageUrl) : url;
};

/**
 * Whether an image is content that an editor added, and not part of the frontend's design. An editor's image comes
 * from XP or from another site. Icons and illustrations are the frontend's own files, wherever they are served from.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * | Image URL                                                                               | Editorial |
 * | --------------------------------------------------------------------------------------- | --------- |
 * | `https://www.nav.no/_/image/<id>:<fingerprint>/width-768/figur.png` (in XP)             | `true`    |
 * | `https://example.com/bilde.jpg` (another site)                                          | `true`    |
 * | `https://www.nav.no/gfx/chat.svg` (the frontend's own file)                             | `false`   |
 * | `https://cdn.nav.no/…/_next/static/media/press.svg` (the frontend's build, on its CDN)  | `false`   |
 * | `data:image/png;base64,…` (inlined by the frontend)                                     | `false`   |
 */
export const isEditorialImage = (url: URL, pageUrl: URL): boolean =>
	isStoredInXp(url) || (url.host !== pageUrl.host && url.protocol !== 'data:' && !url.pathname.includes('/_next/'));

/**
 * Reduces a URL to the part that identifies what it points to, so that two URLs for the same thing give the same key.
 *
 * The content hash is built from these keys. It then stays the same when the frontend asks for an image at another
 * width, or when the same page is fetched from another host. A change to what this function returns needs a higher
 * `HASH_VERSION` in hash.ts.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * | URL                                             | Key                        | Why                                                                |
 * | ----------------------------------------------- | -------------------------- | ------------------------------------------------------------------ |
 * | `https://www.nav.no/_/image/<id>/width-768/a.png` | `'xp:<id>'`              | An image or attachment in XP: its id, at any width and file name   |
 * | `https://www.nav.no/_/en/image/<id>/width-768/a.png` | `'xp:<id>'`           | The same, requested through the layer `en`                         |
 * | `https://www.nav.no/dagpenger?a=1#del`          | `'/dagpenger?a=1'`         | The same host as the page: path and query, no fragment             |
 * | `/dagpenger`                                    | `'/dagpenger'`             | A relative URL is resolved against the page first                  |
 * | `https://lovdata.no/lov`                        | `'https://lovdata.no/lov'` | Another host: origin, path and query                               |
 * | `mailto:post@nav.no`                            | `'mailto:post@nav.no'`     | Not http or https: unchanged                                       |
 * | `http://[`                                      | `'http://['`               | Can't be parsed: unchanged                                         |
 *
 * `<id>` stands for `<content id>:<fingerprint>`.
 *
 * @param href An absolute or a relative URL
 * @param pageUrl The URL of the page that `href` is on
 */
export const stableUrlKey = (href: string, pageUrl: URL): string => {
	// Matched against `href` before it is parsed, unlike isStoredInXp(). So an XP path in a query string matches too:
	// `https://example.com/proxy?u=https://www.nav.no/_/image/<id>/width-768/a.png` → `xp:<id>`. It has been this way
	// since the first version, and changing it changes hashes.
	const xpId = XP_IMAGE_OR_ATTACHMENT_PATH.exec(href)?.[1];
	if (xpId) return `xp:${xpId}`;

	const url = URL.parse(href, pageUrl);
	if (!url) return href;
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.href;

	const pathAndQuery = url.pathname + url.search;
	return url.host === pageUrl.host ? pathAndQuery : url.origin + pathAndQuery;
};
