// Fetches the files that a replayed page links to, each as it was at the time the page is rendered as of.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DownloadedFile } from '../ingest.ts';
import { cached } from './cache.ts';
import type { NodeIndex } from './nodeIndex.ts';
import type { XpClient, XpContent, XpVersion } from './xpClient.ts';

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

// One version of a file. A file is picked by the time each version was saved, as XP picks the content that a page
// uses for a time, so the time it was published is not needed.
type FileVersion = Pick<XpVersion, 'id' | 'contentId' | 'locale' | 'savedAt'>;

// What XP answered for a file: 404, or the versions that have been the published one and the number that never were
type FileLookUp = { found: false } | { found: true; versions: FileVersion[]; notPublic: number };

// The fields of the raw content that tell which version is published now. Only content that has been published has a
// `publish.from`.
const publishedNowSchema = z.object({
	_versionKey: z.string(),
	_ts: z.iso.datetime({ offset: true }),
	publish: z.object({ from: z.iso.datetime({ offset: true }) }),
});

// Returns the versions that have been the published one, with the version in the raw content added when XP doesn't
// list it. Without `versionId`, XP answers with the version that is published now as the raw content.
//
// XP leaves a version out of its list when it has the same `modifiedTime` as the version before it. A file that was
// unpublished and then published again as it was gets such a version, and its bytes are the same as before.
//
// Seen in dev: a spreadsheet was saved at 06:36 and scheduled for the next day, unpublished at 09:42:46, and
// published again at 09:42:55. XP lists only the version from 06:36, which was never public. The raw content has
// `{ _versionKey: '22a2…', _ts: '2026-02-04T09:42:55.568Z', publish: { from: '2026-02-04T09:42:55.045Z' } }`, so
// this returns `[{ id: '22a2…', contentId, locale, savedAt: '2026-02-04T09:42:55.568Z' }]`.
const withVersionPublishedNow = (content: XpContent, contentId: string, locale: string): FileVersion[] => {
	const publishedNow = publishedNowSchema.safeParse(content.raw).data;
	if (!publishedNow) return content.versions;

	const id = publishedNow._versionKey;
	const isListed = [...content.versions, ...content.notPublic].some((version) => version.id === id);
	if (isListed) return content.versions;

	const savedAt = new Date(publishedNow._ts).toISOString();
	return [...content.versions, { id, contentId, locale, savedAt }].toSorted((a, b) =>
		a.savedAt.localeCompare(b.savedAt)
	);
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
 * The version of the file that is published now is fetched also when XP leaves it out of its list. XP leaves out a
 * version that has the same `modifiedTime` as the version before it, and a file that was unpublished and then
 * published again as it was gets such a version.
 *
 * XP is asked for the versions of a file once in a run, as long as it lists one that was published. When it answers
 * 404, or lists none, it is asked once more, and asked again for the next page and the next time. In the replay of
 * 2026-12-04, XP in dev answered so for 25 files that it listed versions of when it was asked again on 2026-12-07.
 *
 * The bytes are checked against the fingerprint in the URL, which is their SHA-1. If they differ, the function
 * rejects, and nothing is stored: the id of a stored file is made from that fingerprint, so storing other bytes under
 * it would give the file a record that doesn't describe it. They differ when XP has written the link with the
 * fingerprint of another version of the file than the one that was fetched.
 *
 * When XP lists a version of the file without the time of its commit, the function rejects with the error from
 * `XpClient.content()`, and the file is not stored for that render. The replay of the page goes on, as for a file that
 * XP fails for in another way: the bytes that are stored are checked against the fingerprint, and don't depend on the
 * time of a commit. XP is asked again at the next render that links to the file.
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
	// What XP answered for each file, by `<content id>:<locale>`. A file that many pages link to is looked up once.
	const lookUpsByFile = new Map<string, Promise<FileLookUp>>();

	const lookUp = async (id: string, locale: string): Promise<FileLookUp> => {
		const content = await xp.content(id, locale);
		if (!content) return { found: false };
		return { found: true, versions: withVersionPublishedNow(content, id, locale), notPublic: content.notPublic.length };
	};

	// Looks up the versions of a file, and asks XP once more when it answers 404 or lists no published version. Such
	// an answer is not kept for the next page: XP in dev has answered so for a file that it listed versions of when it
	// was asked again, and a kept answer made the file missing for every page after it in the run. The cause is not
	// known.
	const versionsOf = async (id: string, locale: string): Promise<FileLookUp> => {
		const key = `${id}:${locale}`;
		const first = await cached(lookUpsByFile, key, () => lookUp(id, locale));
		if (first.found && first.versions.length > 0) return first;

		lookUpsByFile.delete(key);
		const second = await lookUp(id, locale);
		if (second.found && second.versions.length > 0) lookUpsByFile.set(key, Promise.resolve(second));
		return second;
	};

	return (locale: string, time: string) =>
		async (fileUrl: string): Promise<DownloadedFile> => {
			const attachment = attachmentOf(fileUrl);
			if (!attachment) throw new Error(`${fileUrl} is not an attachment in XP`);

			const lookedUp = await versionsOf(attachment.id, nodes.layerOf(attachment.id, locale));
			if (!lookedUp.found) {
				throw new Error('XP has no content with the id of the file: it answered 404, also when it was asked again');
			}
			const { versions, notPublic } = lookedUp;
			// The version from `time`: the last one that was saved at or before it. XP picks the content that a page
			// uses for a time in the same way, by the time each version was saved. When every version is from after
			// `time`, it is the oldest one. The check of the fingerprint below decides whether that version is the
			// file the link points to.
			const version = versions.findLast((candidate) => candidate.savedAt <= time) ?? versions[0];
			if (!version) {
				throw new Error(
					notPublic === 0
						? 'XP lists no version of the file, also when it was asked again'
						: `XP lists no version of the file that was published, also when it was asked again. It lists versions that never were: ${notPublic}.`
				);
			}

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
