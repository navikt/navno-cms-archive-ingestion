// What `pnpm replay` runs: replays the history in XP into the archive, once, before the live ingester starts.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@navikt/navno-logger';
import { createBucket, createDirectorySink, createOpenSearchSink, type DirectorySink, type Sink } from '../ingest.ts';
import { openAudit } from './audit.ts';
import { parseReplayConfig, type ReplayStorage } from './config.ts';
import { openProgress } from './progress.ts';
import { runReplay } from './replay.ts';
import { stopOnSignals } from './signals.ts';
import { createXpClient } from './xpClient.ts';

const createSink = (storage: ReplayStorage): Promise<Sink | DirectorySink> => {
	if ('directory' in storage) return createDirectorySink({ dir: storage.directory });
	return createOpenSearchSink({
		...storage.openSearch,
		bucket: createBucket({ name: storage.bucketName }),
		...(storage.indexPrefix ? { indexPrefix: storage.indexPrefix } : {}),
	});
};

// Returns the file that the progress is recorded in when REPLAY_PROGRESS_FILE is not set.
//
// A directory                             → `<the directory>/replay-progress.jsonl`. Removing the directory to start
//                                           over removes the progress with it.
// OpenSearch, with the index prefix test- → `<the temporary directory>/replay-progress-test-.jsonl`
// OpenSearch, with no index prefix        → `<the temporary directory>/replay-progress-ingestion.jsonl`
//
// In a pod on Nais the temporary directory is the only one that can be written to, and it is emptied when the pod is
// replaced. A run in a new pod then starts with no record of the pages that are done. It asks XP for the versions
// of each page again, and stores nothing for the ones that were replayed to the end.
const defaultProgressFile = (storage: ReplayStorage): string =>
	'directory' in storage
		? join(storage.directory, 'replay-progress.jsonl')
		: join(tmpdir(), `replay-progress-${storage.indexPrefix ?? 'ingestion'}.jsonl`);

try {
	// Before anything else: a pod can be stopped while it lists the content in XP, which takes minutes
	const signal = stopOnSignals({ logger });
	const {
		xpOrigin,
		renderUrl,
		secret,
		storage,
		progressFile: givenProgressFile,
		...options
	} = parseReplayConfig(process.env);
	const progressFile = givenProgressFile ?? defaultProgressFile(storage);
	const sink = await createSink(storage);
	// The audit is stored next to the snapshots. In a pod on Nais no file is kept when the pod is replaced, so the
	// audit of a run there is in OpenSearch, and not next to the progress file.
	const { audit, storedIn: auditStoredIn } = await openAudit(storage);

	const report = await runReplay({
		...options,
		xp: createXpClient({ origin: xpOrigin, renderUrl, secret, logger }),
		sink,
		progress: await openProgress(progressFile),
		audit,
		logger,
		signal,
	});

	// The directory sink has no viewer. Its index page lists the pages, with a link to the latest snapshot of each.
	const index = 'writeIndex' in sink ? await sink.writeIndex() : undefined;
	logger.info('Replay ended', { ...report, progressFile, audit: auditStoredIn, ...(index ? { index } : {}) });
	if (report.failed > 0 || report.stopped !== undefined) process.exitCode = 1;
} catch (e) {
	logger.error('Replay failed', e);
	process.exitCode = 1;
}
