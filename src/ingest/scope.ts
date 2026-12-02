// Limits what an ingester captures.
import type { ParsedPage } from '../parser.ts';
import type { Target } from './source.ts';

/**
 * Limits what an ingester captures. An ingester without a scope captures everything it is given.
 *
 * Two ingesters with opposite scopes, each with its own sink, send one part of the site to one archive and the rest
 * to another.
 *
 * @example
 * ```ts
 * {
 * 	includeTarget: pathFilter({ exclude: ['/no/nav-og-samfunn/statistikk'] }),
 * 	includePage: (page) => page.meta.articleType !== 'pressRelease',
 * }
 * ```
 */
export type Scope = {
	/**
	 * Whether to capture a target. It is called before the target is fetched, so a target that is excluded here costs
	 * no request.
	 */
	includeTarget?: (target: Target) => boolean;
	/**
	 * Whether to store a page, called with the parsed page after it has been fetched. Use it for what can't be decided
	 * from the path, such as the content type, or whether an article is a press release.
	 */
	includePage?: (page: ParsedPage) => boolean;
};

/** The options of `pathFilter()`. */
export type PathFilterOptions = {
	/**
	 * @default every path
	 * The paths to include. Each one includes everything under it too.
	 */
	include?: string[];
	/**
	 * @default no paths
	 * The paths to exclude. Each one excludes everything under it too. A path that both `include` and `exclude` match
	 * is excluded.
	 *
	 * Write the paths without a slash at the end: `/presse/` excludes what is under `/presse`, but not `/presse`
	 * itself.
	 */
	exclude?: string[];
};

// Whether `path` is `base` itself or somewhere under it.
//
// `isAtOrUnder('/no/person/aap', '/no/person')` → true
// `isAtOrUnder('/no/person', '/no/person')` → true
// `isAtOrUnder('/no/personvern', '/no/person')` → false
const isAtOrUnder = (path: string, base: string) => {
	const prefix = base.endsWith('/') ? base : `${base}/`;
	return path === base || path.startsWith(prefix);
};

/**
 * Makes an `includeTarget` function for a scope, which includes and excludes targets by their path.
 *
 * A target that is content in XP has no path until it has been fetched, so it is always included, also when `include`
 * is set.
 *
 * @example
 * ```ts
 * const includeTarget = pathFilter({ exclude: ['/no/nav-og-samfunn/statistikk'] });
 *
 * includeTarget({ path: '/aap' }); // true
 * includeTarget({ path: '/no/nav-og-samfunn/statistikk/sykefravar?side=2' }); // false
 * includeTarget({ id: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no' }); // true
 * ```
 */
export const pathFilter =
	({ include, exclude = [] }: PathFilterOptions) =>
	(target: Target): boolean => {
		if (!('path' in target)) return true;
		// The query string and the fragment are not part of where the page is on the site
		const path = target.path.split(/[?#]/)[0] ?? '';
		if (exclude.some((base) => isAtOrUnder(path, base))) return false;
		return include === undefined || include.some((base) => isAtOrUnder(path, base));
	};
