// Records which pages a run has replayed to the end, so that a later run can leave them out.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** What `openProgress()` returns. */
export type Progress = {
	/** Whether a run has recorded that it replayed the page to the end. */
	isDone: (key: string) => boolean;
	/** Records that the page was replayed to the end. */
	markDone: (key: string) => Promise<void>;
};

// Reads the key from one line of the file. Returns undefined for a line that is empty, or that a run that was
// killed had written only part of.
//
// `keyIn('{"done":"baf59cae-…:no"}')` → `'baf59cae-…:no'`
// `keyIn('{"done":"baf59c')` → `undefined`
const keyIn = (line: string): string | undefined => {
	try {
		const { done } = JSON.parse(line) as { done?: unknown };
		return typeof done === 'string' ? done : undefined;
	} catch {
		return undefined;
	}
};

/**
 * Opens the file that a replay records its progress in, and makes it if it doesn't exist. The file has one line for
 * each page that was replayed to the end: `{"done":"<content id>:<locale>"}`.
 *
 * A run that is started again reads the file, and leaves out the pages in it. A page that the run before had only
 * started is not in the file. It is replayed again, and `createPageReplayer()` continues it after its latest
 * snapshot.
 *
 * The file describes one archive, so a run into another archive needs another file. `runReplay()` also asks the
 * archive for a snapshot of a page before it leaves the page out. A file from before the archive was emptied therefore
 * leaves no page out.
 *
 * @example
 * ```ts
 * const progress = await openProgress('captures/replay-progress.jsonl');
 *
 * progress.isDone('baf59cae-6de9-48fb-b8fb-4d873a275112:no'); // false
 * await progress.markDone('baf59cae-6de9-48fb-b8fb-4d873a275112:no');
 * progress.isDone('baf59cae-6de9-48fb-b8fb-4d873a275112:no'); // true, also after the file is opened again
 * ```
 */
export const openProgress = async (file: string): Promise<Progress> => {
	await mkdir(dirname(file), { recursive: true });
	// Appending nothing makes the file, if there is none
	await appendFile(file, '');

	const recorded = await readFile(file, 'utf8');
	const done = new Set(recorded.split('\n').flatMap((line) => keyIn(line) ?? []));
	// A run that was killed can have written only part of its last line. The next line must not be joined to it.
	if (recorded !== '' && !recorded.endsWith('\n')) await appendFile(file, '\n');

	return {
		isDone: (key) => done.has(key),
		markDone: async (key) => {
			await appendFile(file, `${JSON.stringify({ done: key })}\n`);
			done.add(key);
		},
	};
};
