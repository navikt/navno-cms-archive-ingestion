// The types for what the archive stores (snapshots and files) and for where it stores them (a sink).
import type { ParsedPage } from '../parser.ts';

/**
 * Why a capture was made. It is stored with the snapshot.
 *
 * - `invalidation`: `captureInvalidated()` got a cache invalidation event that had the path of the page
 * - `publish`: `capturePublished()` got a publish event from XP for the content
 * - `sweep`: a full sweep captured the page, or `sweep()` was called with a list that had the target, and with no
 *   other cause. A wipe-all event starts a full sweep.
 * - `manual`: `capture()` was called without a cause. The CLI stores this cause for everything it captures, also for
 *   its `sweep` command.
 * - `replay`: the replay in `src/replay/` made the snapshot from a version in XP's history. Its `capturedAt` is the
 *   time the page started to look like that, and not the time the replay ran.
 */
export type Cause = 'invalidation' | 'publish' | 'sweep' | 'manual' | 'replay';

// The fields that every snapshot has
type SnapshotBase = {
	/**
	 * Identifies the page through all its snapshots: `<content id>:<layer>`, or `path:<path and query>` for a page
	 * that has no content id.
	 */
	key: string;
	/** Which snapshot of the page this is: 1 for the first snapshot of the page, 2 for the second, and so on */
	number: number;
	/** When the page was fetched, as an ISO 8601 timestamp */
	capturedAt: string;
	cause: Cause;
	/** The public URL the page was fetched at */
	url: string;
};

/**
 * The content of a page at one point in time: everything `parsePage()` read from the page, and what the ingester
 * adds.
 *
 * `hash` is the content hash. A new snapshot is only stored when it differs from the hash of the latest snapshot.
 *
 * `files` lists the files the page linked to, whether the archive has them or not. To find out whether it has one,
 * call `getFile(file.id ?? file.url)`. That is not recorded in the snapshot, because a file that couldn't be fetched
 * when the snapshot was made is fetched by a later capture, and the snapshot would then be wrong.
 */
export type PageSnapshot = SnapshotBase &
	ParsedPage & {
		status: 'page';
		/** The version in XP that was rendered. Only a source that fetches from XP sets it. */
		version?: { id: string; time?: string };
	};

/**
 * A record that a page no longer existed.
 *
 * @example
 * `{ key: 'baf59cae-…:no', number: 3, status: 'gone', capturedAt: '2026-11-27T10:00:03.000Z', cause: 'sweep', url: 'https://www.nav.no/aap' }`
 */
export type GoneSnapshot = SnapshotBase & { status: 'gone' };

/**
 * A record that the URL of a page redirected to `location`.
 *
 * @example
 * `{ key: 'baf59cae-…:no', number: 2, status: 'redirect', capturedAt: '2026-11-27T10:00:02.000Z', cause: 'invalidation', url: 'https://www.nav.no/aap', location: 'https://www.nav.no/ny' }`
 */
export type RedirectSnapshot = SnapshotBase & { status: 'redirect'; location: string };

/** What is stored each time a page changes: its content, or a record that it is gone or that its URL redirects. */
export type Snapshot = PageSnapshot | GoneSnapshot | RedirectSnapshot;

/**
 * A summary of the latest snapshot of a page: just enough to tell whether a new capture differs from it.
 *
 * @example
 * `{ number: 1, status: 'page', capturedAt: '2026-11-27T10:00:01.000Z', lastSeenUrl: 'https://www.nav.no/aap', hash: '1:3dfa063c…' }`
 */
export type SnapshotSummary = {
	/** The number of the snapshot. The next snapshot of the page gets this number plus 1. */
	number: number;
	status: Snapshot['status'];
	/** The content hash, for a `page` snapshot */
	hash?: string;
	/** Where the URL redirected to, for a `redirect` snapshot */
	location?: string;
	capturedAt: string;
	/**
	 * The URL the page was last seen at. This is the URL of the snapshot, until `confirmUnchanged()` is called with
	 * another URL. That happens when a page moves without its content changing.
	 */
	lastSeenUrl: string;
};

/**
 * What the archive has stored about one page, apart from its content. A full sweep reads this for every page, to find
 * the pages it has not checked yet.
 *
 * @example
 * `{ key: 'baf59cae-…:no', status: 'page', lastSeenUrl: 'https://www.nav.no/aap', checkedAt: '2026-11-27T02:10:00.000Z' }`
 */
export type PageRecord = {
	key: string;
	/** The status of the latest snapshot of the page */
	status: Snapshot['status'];
	/** The URL the page was last seen at */
	lastSeenUrl: string;
	/**
	 * When the page was last fetched and compared with its latest snapshot, as an ISO 8601 timestamp. That is the
	 * latest of the `capturedAt` of its latest snapshot and the `confirmedAt` that `confirmUnchanged()` was given.
	 */
	checkedAt: string;
};

/**
 * The record of a file that the archive has stored.
 *
 * @example
 * ```ts
 * {
 * 	id: 'dd43500e-…:17abb518…',
 * 	sha256: '1d393b00…',
 * 	name: 'tall.pdf',
 * 	mediaType: 'application/pdf',
 * 	size: 48213,
 * 	url: 'https://www.nav.no/_/attachment/download/dd43500e-…:17abb518…/tall.pdf',
 * 	storedAt: '2026-11-27T10:00:01.000Z',
 * }
 * ```
 */
export type StoredFile = {
	/** The id of the file in XP, as `<content id>:<fingerprint>`. For a file that isn't in XP, its URL. */
	id: string;
	sha256: string;
	name: string;
	/** The media type the server sent, such as `application/pdf` */
	mediaType?: string;
	/** The size in bytes */
	size: number;
	/** The URL the file was fetched from */
	url: string;
	/** When the page that linked to the file was fetched, as an ISO 8601 timestamp. The file is stored right after. */
	storedAt: string;
};

/**
 * Where snapshots and files are stored.
 *
 * The ingester stores and reads only through this type. A new kind of storage is a new implementation of it: a
 * directory, a search index with a bucket next to it, or a sink that passes each snapshot on to one of two other
 * sinks. `createMemorySink()` is the smallest implementation.
 */
export type Sink = {
	/** Returns the summary of the latest snapshot of a page, or undefined if the archive has no snapshot of the page. */
	latestSnapshot: (key: string) => Promise<SnapshotSummary | undefined>;
	/**
	 * Returns the key of the page that was last seen at a URL, or undefined if the sink has no page for the URL.
	 *
	 * The ingester calls it when a URL answers 404 or 410, or redirects, to find the page that was at the URL. For a URL
	 * that a page has moved away from, a sink may return the page or undefined. The memory sink returns the page, and
	 * the ingester skips the capture as `moved`. The OpenSearch sink returns undefined, because it searches for the URL
	 * that each page was last seen at, and the ingester skips the capture as `never-seen`.
	 */
	keyForUrl: (url: string) => Promise<string | undefined>;
	/**
	 * Stores a snapshot. From now on, `latestSnapshot(snapshot.key)` describes this snapshot, and
	 * `keyForUrl(snapshot.url)` returns `snapshot.key`. The OpenSearch sink finds the page with `keyForUrl()` up to a
	 * second later.
	 *
	 * Rejects if the page already has a snapshot with the number `snapshot.number`. That happens when two processes
	 * capture the same page at the same time. It can happen in every deploy: both pods get every event from the first
	 * heartbeat of the new pod until 10 seconds after the last heartbeat of the old pod. Both read that the latest
	 * snapshot is number 5, and both try to store number 6. The first one stores it. The second one is rejected, and
	 * when the ingester then attempts the capture again, it finds that the page matches snapshot 6. This is the only
	 * thing that keeps two processes from storing the same change twice.
	 *
	 * @param options.gzippedHtml The page exactly as it was served, gzipped. With it, the page can be parsed again
	 *   when the parser has improved.
	 */
	putSnapshot: (snapshot: Snapshot, options?: { gzippedHtml?: Uint8Array }) => Promise<void>;
	/**
	 * Records that a page was fetched again and still matches its latest snapshot. From now on, `latestSnapshot(key)`
	 * has `url` as its `lastSeenUrl`, and `keyForUrl(url)` returns `key`. The OpenSearch sink finds the page with
	 * `keyForUrl()` up to a second later.
	 *
	 * @param confirmedAt When the page was fetched, as an ISO 8601 timestamp
	 * @param url The URL the page was fetched at
	 */
	confirmUnchanged: (key: string, confirmedAt: string, url: string) => Promise<void>;
	/** Returns the record of a stored file, or undefined if the archive doesn't have the file. */
	getFile: (id: string) => Promise<StoredFile | undefined>;
	/** Stores a file together with its record. */
	putFile: (file: StoredFile, bytes: Uint8Array) => Promise<void>;
	/**
	 * Lists every page the archive has a snapshot of. A page that was stored or confirmed a moment ago may be missing
	 * from the list, or have its previous `checkedAt`. A full sweep then captures that page once more, which stores
	 * nothing.
	 */
	listPages: () => Promise<PageRecord[]>;
	/** Returns when a full sweep was last requested, as an ISO 8601 timestamp, or undefined if none was ever requested. */
	getSweepRequestedAt: () => Promise<string | undefined>;
	/**
	 * Records that a full sweep was requested at `requestedAt`. It is stored in the sink, and not in the memory of the
	 * process, so that a new process can continue a full sweep that the process before it had started.
	 */
	setSweepRequestedAt: (requestedAt: string) => Promise<void>;
};
