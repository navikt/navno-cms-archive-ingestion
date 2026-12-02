// Lists the pages of a sitemap as targets, for a sweep with createSiteSource().
import type { Target } from './source.ts';

/** The options of `fetchSitemapTargets()`. */
export type SitemapOptions = {
	/** The URL of the sitemap, such as `https://www.nav.no/sitemap.xml` */
	url: string;
	/**
	 * @default the host of `url`
	 * The host that the pages in the sitemap have, such as `www.nav.no`. Set it when the sitemap is fetched from
	 * inside the cluster, where `url` has another host than the pages.
	 */
	host?: string;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default 60_000
	 * How long to wait for the sitemap, in milliseconds. The default is long because the sitemap of nav.no is three
	 * megabytes.
	 */
	timeout?: number;
};

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

// Finds every <loc> element in a sitemap, and returns the content of each with the XML entities decoded:
// `<url><loc>https://www.nav.no/sok?a=1&amp;b=2</loc></url>` → `['https://www.nav.no/sok?a=1&b=2']`
const locationsIn = (xml: string): string[] =>
	[...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map(([, location = '']) =>
		location.replaceAll(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name] ?? '')
	);

/**
 * Fetches a sitemap and returns every page in it as a target, for a sweep with `createSiteSource()`.
 *
 * Only URLs on `host` are returned, and each path once. If the sitemap is an index of other sitemaps, those are
 * fetched too. An index inside an index is not followed: the sitemaps it lists are returned as if they were pages.
 *
 * @example
 * ```ts
 * await fetchSitemapTargets({ url: 'https://www.nav.no/sitemap.xml' });
 * // [{ path: '/' }, { path: '/aap' }, { path: '/dagpenger' }, …]
 * ```
 *
 * @throws If the sitemap, or a sitemap it points to, doesn't answer 2xx in time
 */
export const fetchSitemapTargets = async ({
	url,
	host = new URL(url).host,
	fetch = globalThis.fetch,
	timeout = 60_000,
}: SitemapOptions): Promise<Target[]> => {
	const fetchXml = async (sitemapUrl: string) => {
		const response = await fetch(sitemapUrl, { signal: AbortSignal.timeout(timeout) });
		if (!response.ok) throw new Error(`${sitemapUrl} answered ${response.status}`);
		return response.text();
	};

	const xml = await fetchXml(url);
	const isIndex = xml.includes('<sitemapindex');
	const sitemapXmls = isIndex ? await Promise.all(locationsIn(xml).map(fetchXml)) : [xml];

	const paths = new Set<string>();
	for (const location of sitemapXmls.flatMap(locationsIn)) {
		const pageUrl = URL.parse(location);
		if (pageUrl?.host === host) paths.add(pageUrl.pathname + pageUrl.search);
	}

	return [...paths].map((path) => ({ path }));
};
