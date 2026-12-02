// Downloads the files that pages link to.
import { createHash } from 'node:crypto';

/** The options of `createFileFetcher()`. */
export type FileFetcherOptions = {
	/**
	 * @default none
	 * The origin to fetch the files of the site from, when that is not the origin they have in public. Set it together
	 * with `publicOrigin`, to the same two values as `createSiteSource()` is given, when the pages are fetched from
	 * inside the cluster.
	 */
	origin?: string;
	/**
	 * @default none
	 * The origin the files of the site have in public. A file on this origin is fetched from `origin`. A file on any
	 * other origin is fetched from its own URL.
	 */
	publicOrigin?: string;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default 50 MB
	 * The largest file to accept, in bytes. A larger file is rejected before it is read if the server sends its size,
	 * and otherwise as soon as more than this has been read.
	 */
	maxBytes?: number;
	/**
	 * @default 60_000
	 * How long a download may take, in milliseconds
	 */
	timeout?: number;
	/** @default 'navno-cms-archive-ingestion' */
	userAgent?: string;
};

/** A downloaded file. The function that `createFileFetcher()` makes returns it. */
export type DownloadedFile = {
	bytes: Uint8Array;
	/** The SHA-256 of `bytes`, as hex */
	sha256: string;
	/** The media type from the `content-type` header, without parameters: `application/pdf` */
	mediaType?: string;
};

/**
 * Makes a function that downloads one file from its URL. The ingester uses it for the files that pages link to, such
 * as a PDF or a spreadsheet. The function returns the bytes of the file, the SHA-256 of the bytes, and the media type
 * that the server sent.
 *
 * @example
 * ```ts
 * const fetchFile = createFileFetcher({ maxBytes: 10 * 1024 * 1024 });
 * await fetchFile('https://www.nav.no/_/attachment/download/dd43500e-…:17abb518/tall.xlsx');
 * // { bytes: Uint8Array(48213), sha256: '9f2c…', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
 * ```
 *
 * With `origin` and `publicOrigin`, a file on the public origin is fetched from `origin`. In dev the pages are fetched
 * from the frontend inside the cluster, because the public URLs of the site ask for a login. The files have to be
 * fetched the same way:
 *
 * ```ts
 * const fetchFile = createFileFetcher({
 * 	origin: 'http://nav-enonicxp-frontend-dev1',
 * 	publicOrigin: 'https://www.ekstern.dev.nav.no',
 * });
 * // Fetches http://nav-enonicxp-frontend-dev1/_/attachment/download/dd43500e-…:17abb518/tall.xlsx
 * await fetchFile('https://www.ekstern.dev.nav.no/_/attachment/download/dd43500e-…:17abb518/tall.xlsx');
 * ```
 *
 * @returns A function that rejects if the server doesn't answer 2xx in time, or if the file is larger than `maxBytes`
 */
export const createFileFetcher = ({
	origin,
	publicOrigin,
	fetch = globalThis.fetch,
	maxBytes = 50 * 1024 * 1024,
	timeout = 60_000,
	userAgent = 'navno-cms-archive-ingestion',
}: FileFetcherOptions = {}) => {
	// Returns the URL to fetch a file from: the same path on `origin` for a file on `publicOrigin`, and the URL of the
	// file itself for any other file.
	const fetchUrlOf = (fileUrl: string): string => {
		const parsed = URL.parse(fileUrl);
		if (!origin || !publicOrigin || parsed?.origin !== new URL(publicOrigin).origin) return fileUrl;
		return new URL(parsed.pathname + parsed.search, origin).href;
	};

	return async (fileUrl: string): Promise<DownloadedFile> => {
		const url = fetchUrlOf(fileUrl);
		const response = await fetch(url, { headers: { 'user-agent': userAgent }, signal: AbortSignal.timeout(timeout) });
		if (!response.ok) throw new Error(`${url} answered ${response.status}`);

		const tooLargeError = () => new Error(`${url} is larger than ${maxBytes} bytes`);
		if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
			await response.body?.cancel();
			throw tooLargeError();
		}

		// Not every server sends `content-length`, so the size is also checked while the file is read
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of response.body ?? []) {
			size += chunk.byteLength;
			if (size > maxBytes) throw tooLargeError();
			chunks.push(chunk);
		}

		const bytes = Buffer.concat(chunks);
		const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim();
		return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), ...(mediaType ? { mediaType } : {}) };
	};
};
