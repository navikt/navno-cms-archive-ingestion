// A sink that stores in memory, for tests and for trying things out.
import type { PageRecord, Sink, Snapshot, SnapshotSummary, StoredFile } from './sink.ts';

/** A sink that stores in memory. What it has stored can be read from the four properties. */
export type MemorySink = Sink & {
	/** Every snapshot that was stored, in the order they were stored */
	snapshots: Snapshot[];
	/**
	 * The gzipped HTML that was stored with a snapshot, by the key and the `capturedAt` of the snapshot with a space
	 * between them: `'baf59cae-…:no 2026-11-27T10:00:01.000Z'`
	 */
	gzippedHtml: Map<string, Uint8Array>;
	/** The `confirmedAt` that `confirmUnchanged()` was last given for each page, by key */
	confirmedAt: Map<string, string>;
	/** Every file that was stored, by file id */
	files: Map<string, { file: StoredFile; bytes: Uint8Array }>;
};

/**
 * Makes a sink that keeps everything in memory, for tests and for trying things out. What it has stored can be read
 * straight from its properties.
 *
 * @example
 * ```ts
 * const sink = createMemorySink();
 * await createIngester({ source, sink }).capture({ path: '/aap' });
 *
 * const [snapshot] = sink.snapshots;
 * if (snapshot?.status === 'page') snapshot.text; // 'Pengestøtte\nArbeidsavklaringspenger (AAP)\n…'
 * ```
 */
export const createMemorySink = (): MemorySink => {
	const snapshots: Snapshot[] = [];
	const gzippedHtml = new Map<string, Uint8Array>();
	const confirmedAt = new Map<string, string>();
	const files = new Map<string, { file: StoredFile; bytes: Uint8Array }>();
	let sweepRequestedAt: string | undefined;
	// Where each page was last seen, and which page was last seen at each URL
	const urlsByKey = new Map<string, string>();
	const keysByUrl = new Map<string, string>();

	const setLastSeenUrl = (key: string, url: string) => {
		urlsByKey.set(key, url);
		keysByUrl.set(url, key);
	};

	const latestOf = (key: string) => snapshots.findLast((candidate) => candidate.key === key);

	return {
		snapshots,
		gzippedHtml,
		confirmedAt,
		files,

		latestSnapshot: async (key): Promise<SnapshotSummary | undefined> => {
			const snapshot = latestOf(key);
			if (!snapshot) return undefined;
			return {
				number: snapshot.number,
				status: snapshot.status,
				capturedAt: snapshot.capturedAt,
				lastSeenUrl: urlsByKey.get(key) ?? snapshot.url,
				...(snapshot.status === 'page' ? { hash: snapshot.hash } : {}),
				...(snapshot.status === 'redirect' ? { location: snapshot.location } : {}),
			};
		},

		keyForUrl: async (url) => keysByUrl.get(url),

		putSnapshot: async (snapshot, options) => {
			if (snapshots.some(({ key, number }) => key === snapshot.key && number === snapshot.number)) {
				throw new Error(`${snapshot.key} already has a snapshot with the number ${snapshot.number}`);
			}
			snapshots.push(snapshot);
			setLastSeenUrl(snapshot.key, snapshot.url);
			if (options?.gzippedHtml) gzippedHtml.set(`${snapshot.key} ${snapshot.capturedAt}`, options.gzippedHtml);
		},

		confirmUnchanged: async (key, time, url) => {
			confirmedAt.set(key, time);
			setLastSeenUrl(key, url);
		},

		getFile: async (id) => files.get(id)?.file,

		putFile: async (file, bytes) => {
			files.set(file.id, { file, bytes });
		},

		listPages: async (): Promise<PageRecord[]> =>
			[...urlsByKey].flatMap(([key, lastSeenUrl]) => {
				const latest = latestOf(key);
				if (!latest) return [];
				const confirmed = confirmedAt.get(key) ?? '';
				const checkedAt = confirmed > latest.capturedAt ? confirmed : latest.capturedAt;
				return [{ key, status: latest.status, lastSeenUrl, checkedAt }];
			}),

		getSweepRequestedAt: async () => sweepRequestedAt,

		setSweepRequestedAt: async (requestedAt) => {
			sweepRequestedAt = requestedAt;
		},
	};
};
