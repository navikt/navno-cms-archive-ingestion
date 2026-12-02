// The public API of /ingest
export { createBucket, type Bucket, type BucketOptions } from './ingest/bucket.ts';
export { createDirectorySink, type DirectorySink, type DirectorySinkOptions } from './ingest/directorySink.ts';
export { createFileFetcher, type DownloadedFile, type FileFetcherOptions } from './ingest/fileFetcher.ts';
export {
	createIngester,
	type Ingester,
	type IngesterOptions,
	type InvalidationEvent,
	type Outcome,
	type PublishEvent,
	type Report,
} from './ingest/ingester.ts';
export { createLinkedFileStorer, type LinkedFileStorerOptions } from './ingest/linkedFiles.ts';
export { messageOf, type Logger } from './ingest/logger.ts';
export { createMemorySink, type MemorySink } from './ingest/memorySink.ts';
export { createOpenSearchSink, type OpenSearchSinkOptions } from './ingest/openSearchSink.ts';
export { pathFilter, type PathFilterOptions, type Scope } from './ingest/scope.ts';
export type {
	Cause,
	GoneSnapshot,
	PageRecord,
	PageSnapshot,
	RedirectSnapshot,
	Sink,
	Snapshot,
	SnapshotSummary,
	StoredFile,
} from './ingest/sink.ts';
export { createSiteSource, type SiteSourceOptions } from './ingest/siteSource.ts';
export { fetchSitemapTargets, type SitemapOptions } from './ingest/sitemap.ts';
export {
	targetName,
	type Fetched,
	type FetchedGone,
	type FetchedNotAPage,
	type FetchedPage,
	type FetchedRedirect,
	type Source,
	type Target,
} from './ingest/source.ts';
export type { XpOptions } from './ingest/xp.ts';
export { createXpSource, type XpSourceOptions } from './ingest/xpSource.ts';
export { fetchXpTargets, type XpTargetsOptions } from './ingest/xpTargets.ts';
