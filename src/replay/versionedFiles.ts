// Fetches the files that a replayed page links to, each as it was at the time the page is rendered as of.
import { createHash } from 'node:crypto';
import type { DownloadedFile } from '../ingest.ts';
import { cached } from './cache.ts';
import type { NodeIndex } from './nodeIndex.ts';
import type { XpClient, XpVersion } from './xpClient.ts';

// The path of an attachment in XP: /_/attachment/<inline or download>/<content id>:<fingerprint>/<file name>. In a
// layer other than the default one, the locale of the layer comes after `/_/`, as in /_/en/attachment/inline/….
const ATTACHMENT_PATH = /\/_\/(?:[^/]+\/)?attachment\/(?:inline|download)\/([0-9a-f-]{36}):([0-9a-f]+)\/[^/]+$/i;

/**
 * Reads the content id and the fingerprint from the URL of an attachment in XP. Returns undefined for a URL that is
 * not an attachment in XP, and for one that has no fingerprint.
 *
 * The fingerprint is the SHA-1 of the bytes of the file. On 2026-12-01 that was true for all 96 attachments that had
 * been captured from www.nav.no into `captures/`.
 *
 * @example
 * `attachmentOf('https://www.nav.no/_/attachment/download/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518/tall.xlsx')`
 * → `{ id: 'dd43500e-b26c-4b88-bdaf-1038b63c7ef4', fingerprint: '17abb518' }`
 *
 * `attachmentOf('https://www.nav.no/_/en/attachment/inline/a0c97ea9-2c95-44c5-bb6c-8628d25207b6:a1bad08d/liste.pdf')`
 * → `{ id: 'a0c97ea9-2c95-44c5-bb6c-8628d25207b6', fingerprint: 'a1bad08d' }`
 *
 * `attachmentOf('https://www.nav.no/tall.xlsx')` → `undefined`
 */
export const attachmentOf = (fileUrl: string): { id: string; fingerprint: string } | undefined => {
	const [, id, fingerprint] = ATTACHMENT_PATH.exec(URL.parse(fileUrl)?.pathname ?? '') ?? [];
	return id && fingerprint ? { id: id.toLowerCase(), fingerprint: fingerprint.toLowerCase() } : undefined;
};

/** The options of `createVersionedFileFetcher()`. */
export type VersionedFileFetcherOptions = {
	xp: XpClient;
	/** The layers of the content in XP, from `indexNodes()` */
	nodes: NodeIndex;
};

/**
 * Makes a function that fetches a file from XP as it was at a time. `createLinkedFileStorer()` takes the result as its
 * `fetchFile`, and stores the files of a replayed page with it.
 *
 * The live ingester fetches a file from the site by its URL. The replay can't: XP ignores the fingerprint in the URL,
 * so the site answers the URL of a replaced file with the file as it is today. The replay asks XP's `attachment`
 * service for the version of the file from the time: the last one that was saved at or before it. Only the versions
 * that have been the published one are fetched, so the archive gets no file that the site has not served.
 *
 * When every version that XP has of the file is from after the time, the oldest one is fetched. XP's history of a
 * file can start after the version of the page that links to it. On 2026-12-01 a page in dev had one version, from
 * 2019-12-01T19:46:03.057Z, and XP had no version from that time or earlier of any of the six files it links to. The
 * page was made in October 2019, so the time of its version is not the time it was made.
 *
 * The bytes are checked against the fingerprint in the URL, which is their SHA-1. If they differ, the function
 * rejects, and nothing is stored: the id of a stored file is made from that fingerprint, so storing other bytes under
 * it would give the file a record that doesn't describe it. They differ when XP has written the link with the
 * fingerprint of another version of the file than the one that was fetched.
 *
 * @example
 * ```ts
 * const fetchFileAsOf = createVersionedFileFetcher({ xp, nodes });
 * const fetchFile = fetchFileAsOf('no', '2026-02-01T00:00:00.000Z');
 *
 * // The file has versions from 1 January and 1 March. This fetches the one from 1 January:
 * // …/externalArchive/attachment?id=dd43500e-…&locale=no&versionId=<the id of that version>
 * await fetchFile('https://www.nav.no/_/attachment/download/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb518…/tall.xlsx');
 * // { bytes: Uint8Array(48213), sha256: '9f2c…', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
 * ```
 *
 * @returns A function that takes the layer of the page and the time, and returns the function that fetches a file by
 *   its URL
 */
export const createVersionedFileFetcher = ({ xp, nodes }: VersionedFileFetcherOptions) => {
	// The versions of each file, by `<content id>:<locale>`. A file that many pages link to is looked up once.
	const versionsByFile = new Map<string, Promise<XpVersion[]>>();

	const versionsOf = (id: string, locale: string): Promise<XpVersion[]> =>
		cached(versionsByFile, `${id}:${locale}`, async () => (await xp.content(id, locale))?.versions ?? []);

	return (locale: string, time: string) =>
		async (fileUrl: string): Promise<DownloadedFile> => {
			const attachment = attachmentOf(fileUrl);
			if (!attachment) throw new Error(`${fileUrl} is not an attachment in XP`);

			const versions = await versionsOf(attachment.id, nodes.layerOf(attachment.id, locale));
			// The version from `time`: the last one that was saved at or before it. XP picks the content that a page
			// uses for a time in the same way, by the time each version was saved. When every version is from after
			// `time`, it is the oldest one. The check of the fingerprint below decides whether that version is the
			// file the link points to.
			const version = versions.findLast((candidate) => candidate.savedAt <= time) ?? versions[0];
			if (!version) throw new Error('XP lists no version of the file');

			const { bytes, mediaType } = await xp.attachment(version.contentId, version.locale, version.id);
			const sha1 = createHash('sha1').update(bytes).digest('hex');
			if (sha1 !== attachment.fingerprint) {
				throw new Error(
					`The link has the fingerprint ${attachment.fingerprint}, and the version of the file from ${version.savedAt} has ${sha1}`
				);
			}

			const sha256 = createHash('sha256').update(bytes).digest('hex');
			return { bytes, sha256, ...(mediaType ? { mediaType } : {}) };
		};
};
