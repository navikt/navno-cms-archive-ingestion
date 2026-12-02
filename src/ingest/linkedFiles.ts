// Downloads and stores the files that pages link to.
import type { DataFile, ParsedPage } from '../parser.ts';
import type { DownloadedFile } from './fileFetcher.ts';
import { messageOf, type Logger } from './logger.ts';
import type { Sink } from './sink.ts';

/** The options of `createLinkedFileStorer()`. */
export type LinkedFileStorerOptions = {
	/** Where the files are stored */
	sink: Sink;
	/** Downloads a file */
	fetchFile: (url: string) => Promise<DownloadedFile>;
	/**
	 * @default files in XP, and files on the same host as the page
	 * Decides which of the files a page links to are stored
	 */
	shouldStoreFile?: (file: DataFile, page: ParsedPage) => boolean;
	logger: Logger;
};

const isOnSameHost = (url: string, otherUrl: string) => URL.parse(url)?.host === URL.parse(otherUrl)?.host;

/**
 * Makes a function that downloads and stores the files that a page links to. A file that the archive already has is
 * not downloaded again.
 *
 * A file that can't be fetched or stored is logged and counted as missing. It doesn't stop the page from being
 * archived, and the next capture of the page tries the file again.
 *
 * @example
 * ```ts
 * const storeLinkedFiles = createLinkedFileStorer({ sink, fetchFile: createFileFetcher(), logger });
 *
 * // `page` links to two PDFs. The archive has one of them already.
 * await storeLinkedFiles(page, 'https://www.nav.no/aap', '2026-11-27T10:00:01.000Z');
 * // { filesStored: 1, filesMissing: 0 }
 * ```
 *
 * @returns A function that takes a parsed page, the URL of the page and the time the page was fetched, and resolves
 *   with how many files it stored and how many it could not fetch or store
 */
export const createLinkedFileStorer = ({ sink, fetchFile, shouldStoreFile, logger }: LinkedFileStorerOptions) => {
	// Makes sure the archive has a file. Resolves to true if this call stored the file, and to false if the archive had
	// it already. Rejects if the file can't be fetched or stored.
	//
	// The ingester captures one page at a time, so the same file is never downloaded twice at the same time.
	const storeFileIfMissing = async (file: DataFile, capturedAt: string): Promise<boolean> => {
		const id = file.id ?? file.url;
		if (await sink.getFile(id)) return false;

		const { bytes, sha256, mediaType } = await fetchFile(file.url);
		const record = { id, sha256, name: file.name, size: bytes.byteLength, url: file.url, storedAt: capturedAt };
		await sink.putFile(mediaType ? { ...record, mediaType } : record, bytes);
		return true;
	};

	return async (page: ParsedPage, pageUrl: string, capturedAt: string) => {
		let filesStored = 0;
		let filesMissing = 0;

		for (const file of page.files) {
			const isWanted = shouldStoreFile
				? shouldStoreFile(file, page)
				: file.id !== undefined || isOnSameHost(file.url, pageUrl);
			if (!isWanted) continue;

			try {
				// oxlint-disable-next-line no-await-in-loop -- one file at a time, so a page with many files doesn't cause many requests at once
				if (await storeFileIfMissing(file, capturedAt)) filesStored += 1;
			} catch (error) {
				logger.warn('Could not store a file', { file: file.url, page: pageUrl, reason: messageOf(error) });
				filesMissing += 1;
			}
		}

		return { filesStored, filesMissing };
	};
};
