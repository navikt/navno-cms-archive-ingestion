// A source that fetches pages from the site by path, the way a visitor gets them.
import { isSitePath, type Fetched, type Source } from './source.ts';

/** The options of `createSiteSource()`. */
export type SiteSourceOptions = {
	/** The origin to fetch pages from: `https://www.nav.no`, or the frontend's origin inside the cluster, such as `http://nav-enonicxp-frontend` */
	origin: string;
	/**
	 * @default origin
	 * The origin the pages have in public. Set it when `origin` is inside the cluster, so that the URLs in the archive
	 * are the public ones.
	 */
	publicOrigin?: string;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default 20_000
	 * How long to wait for a page, in milliseconds
	 */
	timeout?: number;
	/** @default 'navno-cms-archive-ingestion' */
	userAgent?: string;
};

/**
 * Makes a source that fetches pages from the site by path, the way a visitor gets them. It gives what is published
 * right now.
 *
 * Use it for cache invalidation events and for sweeps of a sitemap: both identify a page by its path, and this source
 * needs nothing else. It needs no secret. It can't fetch an earlier version of a page, or content that isn't
 * published. `createXpSource()` can.
 *
 * @example
 * ```ts
 * const source = createSiteSource({ origin: 'https://www.nav.no' });
 *
 * await source.fetch({ path: '/aap' }); // { status: 'page', url: 'https://www.nav.no/aap', html: '<!DOCTYPE html>…' }
 * await source.fetch({ path: '/finnes-ikke' }); // { status: 'gone', url: 'https://www.nav.no/finnes-ikke' }
 * await source.fetch({ path: '/gammel-side' }); // { status: 'redirect', url: 'https://www.nav.no/gammel-side', location: 'https://www.nav.no/ny-side' }
 * await source.fetch({ path: '/tall.pdf' }); // { status: 'not-a-page', url: 'https://www.nav.no/tall.pdf' }
 * ```
 *
 * `fetch()` throws for a target that isn't a path, when the site answers with an error other than 404 and 410, and
 * when the site doesn't answer within `timeout`.
 */
export const createSiteSource = ({
	origin,
	publicOrigin = origin,
	fetch = globalThis.fetch,
	timeout = 20_000,
	userAgent = 'navno-cms-archive-ingestion',
}: SiteSourceOptions): Source => ({
	fetch: async (target): Promise<Fetched> => {
		if (!('path' in target)) throw new Error('The site source fetches by path, and was given an id');
		if (!isSitePath(target.path)) throw new Error(`Not a path: ${target.path}`);

		const fetchUrl = new URL(target.path, origin);
		const publicUrl = new URL(target.path, publicOrigin).href;
		const response = await fetch(fetchUrl, {
			// A redirect is reported as a redirect, and is not followed
			redirect: 'manual',
			headers: { accept: 'text/html', 'user-agent': userAgent },
			signal: AbortSignal.timeout(timeout),
		});

		if (response.status === 404 || response.status === 410) return { status: 'gone', url: publicUrl };

		if (response.status >= 300 && response.status < 400) {
			// A redirect without a `location` header is stored as a redirect to the page itself
			const redirectUrl = new URL(response.headers.get('location') ?? '', fetchUrl);
			// A redirect within the site is stored with the public origin, like every other URL in the archive
			const location =
				redirectUrl.origin === fetchUrl.origin
					? new URL(redirectUrl.pathname + redirectUrl.search + redirectUrl.hash, publicOrigin)
					: redirectUrl;
			return { status: 'redirect', url: publicUrl, location: location.href };
		}

		if (!response.ok) throw new Error(`${fetchUrl.href} answered ${response.status}`);
		// Not every path is a page. For the path of a file that is stored in XP, such as a PDF, the site answers with
		// the file.
		if (!(response.headers.get('content-type') ?? '').includes('html')) {
			return { status: 'not-a-page', url: publicUrl };
		}

		return { status: 'page', url: publicUrl, html: await response.text() };
	},
});
