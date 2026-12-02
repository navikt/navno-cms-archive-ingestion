// The types for what an ingester captures (a target) and for where it fetches pages from (a source).

/**
 * What to capture. Either a page by its public path, or a piece of content by its id in Enonic XP.
 *
 * @example
 * `{ path: '/aap' }`: how a cache invalidation event names a page. The path can have a query string, as in
 * `/sok?ord=aap`.
 *
 * `{ id: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no' }`: how a publish event and a listing from XP name content
 *
 * `{ id: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no', versionId: '0a1b2c' }`: one specific version of it
 */
export type Target = { path: string } | { id: string; locale: string; versionId?: string };

/** A page that a source fetched. */
export type FetchedPage = {
	status: 'page';
	/** The public URL of the page, also when the page was fetched from somewhere else */
	url: string;
	/** The page as the frontend rendered it */
	html: string;
	/**
	 * The content id, the layer and the version that XP returned for the content. Only a source that fetches from XP
	 * sets them. They are used instead of the content id and the layer in the meta tags of the page.
	 */
	contentInfo?: {
		contentId?: string;
		layer?: string;
		/** The id of the version in XP that was rendered */
		versionId?: string;
		/** When that version was created */
		versionTime?: string;
	};
};

/**
 * The target doesn't exist. Which targets that covers depends on the source:
 *
 * - `createSiteSource()` returns it when the site answers 404 or 410 for the path. The page is unpublished, is
 *   archived in XP, or was never there.
 * - `createXpSource()` returns it when XP answers 404, which XP does when it finds no content for the id, the locale
 *   and the version. Content that is unpublished or archived is not `gone` from this source: XP still returns its last
 *   published version. `url` is missing, because the 404 from XP doesn't have the path of the content.
 */
export type FetchedGone = { status: 'gone'; url?: string };

/** The path redirects to the URL in `location`. */
export type FetchedRedirect = { status: 'redirect'; url: string; location: string };

/** The target exists, but the frontend doesn't render it as a page: a file, or content such as a folder or a fragment. */
export type FetchedNotAPage = { status: 'not-a-page'; url?: string };

/** What a source found when it fetched a target. */
export type Fetched = FetchedPage | FetchedGone | FetchedRedirect | FetchedNotAPage;

/**
 * Where pages are fetched from.
 *
 * `fetch()` returns `gone` only when the site or XP answered that the target doesn't exist. For a timeout, a 500 or
 * any other failure it throws, and the ingester tries again. The example of `createSiteSource()` shows each kind of
 * result.
 *
 * A source also throws when it is given a kind of target it can't fetch. The site source can't fetch by content id,
 * for example. Getting such a target means that the ingester was set up with the wrong source.
 */
export type Source = {
	fetch: (target: Target) => Promise<Fetched>;
};

/**
 * Returns a string that identifies a target, for log lines and progress output. Two targets that are the same get the
 * same string.
 *
 * @example
 * `targetName({ path: '/aap' })` → `'/aap'`
 * `targetName({ id: 'baf59cae', locale: 'no' })` → `'baf59cae:no'`
 * `targetName({ id: 'baf59cae', locale: 'no', versionId: '0a1b2c' })` → `'baf59cae:no:0a1b2c'`
 */
export const targetName = (target: Target): string => {
	if ('path' in target) return target.path;
	const { id, locale, versionId } = target;
	return versionId ? `${id}:${locale}:${versionId}` : `${id}:${locale}`;
};

/**
 * Whether a string is a path on the site.
 *
 * @example
 * `isSitePath('/aap')` → `true`
 * `isSitePath('aap')` → `false`
 * `isSitePath('https://www.nav.no/aap')` → `false`
 * `isSitePath('//example.com/aap')` → `false`. Resolved against an origin, it would replace the origin.
 */
export const isSitePath = (path: string): boolean => path.startsWith('/') && !path.startsWith('//');
