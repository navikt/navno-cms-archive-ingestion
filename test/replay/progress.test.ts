// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openProgress } from '../../src/replay/progress.ts';

const KEY = 'baf59cae-6de9-48fb-b8fb-4d873a275112:no';
const OTHER_KEY = 'baf59cae-6de9-48fb-b8fb-4d873a275112:en';

// A directory for the test, which is removed when the test is done
const temporaryDirectory = async (t: TestContext) => {
	const dir = await mkdtemp(join(tmpdir(), 'replay-progress-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
};

test('a page is done from the time it is marked, and the file has one line for each page', async (t) => {
	const file = join(await temporaryDirectory(t), 'progress.jsonl');
	const progress = await openProgress(file);

	assert.equal(progress.isDone(KEY), false);
	await progress.markDone(KEY);
	await progress.markDone(OTHER_KEY);

	assert.equal(progress.isDone(KEY), true);
	assert.equal(await readFile(file, 'utf8'), `{"done":"${KEY}"}\n{"done":"${OTHER_KEY}"}\n`);
});

test('a page that was marked is done when the file is opened again', async (t) => {
	const file = join(await temporaryDirectory(t), 'progress.jsonl');
	await (await openProgress(file)).markDone(KEY);

	const reopened = await openProgress(file);

	assert.equal(reopened.isDone(KEY), true);
	assert.equal(reopened.isDone(OTHER_KEY), false);
});

test('makes the directory of the file when it does not exist', async (t) => {
	const file = join(await temporaryDirectory(t), 'ny', 'mappe', 'progress.jsonl');

	await (await openProgress(file)).markDone(KEY);

	assert.equal(await readFile(file, 'utf8'), `{"done":"${KEY}"}\n`);
});

test('leaves out a last line that a killed run wrote only part of, and writes the next page on a line of its own', async (t) => {
	const file = join(await temporaryDirectory(t), 'progress.jsonl');
	await writeFile(file, `{"done":"${KEY}"}\n{"done":"baf59c`);

	const progress = await openProgress(file);
	await progress.markDone(OTHER_KEY);

	assert.equal(progress.isDone(KEY), true);
	assert.equal(await readFile(file, 'utf8'), `{"done":"${KEY}"}\n{"done":"baf59c\n{"done":"${OTHER_KEY}"}\n`);
	assert.equal((await openProgress(file)).isDone(OTHER_KEY), true);
});

test('rejects when the file cannot be written to', async (t) => {
	// A directory can't be written to as a file
	const dir = await temporaryDirectory(t);

	await assert.rejects(openProgress(dir), { code: 'EISDIR' });
});
