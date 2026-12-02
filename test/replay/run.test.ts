// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fakeXp, FRAGMENT, PAGE, PAGE_TYPE, SECRET } from './fakeXp.ts';

// Starts a server on a free port that answers as the fake XP and the fake frontend do. It is closed when the test is
// done.
const serve = async (t: TestContext, xp: ReturnType<typeof fakeXp>) => {
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks).toString();

		const answer = await xp.fetch(`http://localhost${request.url ?? '/'}`, {
			method: request.method ?? 'GET',
			headers: { secret: String(request.headers.secret ?? '') },
			...(body === '' ? {} : { body }),
		});
		response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'text/plain' });
		response.end(Buffer.from(await answer.arrayBuffer()));
	});
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', resolve);
	});
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

// Runs `node src/replay/run.ts` with the environment that is given, and resolves with its exit code when it has ended
const run = async (env: Record<string, string>): Promise<number | null> => {
	const child = spawn(process.execPath, ['src/replay/run.ts'], {
		cwd: new URL('../..', import.meta.url),
		env: { PATH: process.env.PATH, LOG_LEVEL: 'silent', ...env },
		stdio: 'ignore',
	});
	const [code] = (await once(child, 'exit')) as [number | null];
	return code;
};

// The snapshots in a directory that the directory sink has stored in, each as `{ url, cause, number, capturedAt }`
const snapshotsIn = async (dir: string) => {
	const pageDirs = await readdir(join(dir, 'pages'));
	const perPage = await Promise.all(
		pageDirs.map(async (pageDir) => {
			const names = (await readdir(join(dir, 'pages', pageDir))).filter((name) => name.endsWith('Z.json'));
			return Promise.all(
				names.map(async (name) => {
					const { url, cause, number, capturedAt } = JSON.parse(
						await readFile(join(dir, 'pages', pageDir, name), 'utf8')
					);
					return { url, cause, number, capturedAt };
				})
			);
		})
	);
	return perPage.flat().toSorted((a, b) => Number(a.number) - Number(b.number));
};

const contents = () => [
	{
		id: PAGE,
		type: PAGE_TYPE,
		publicPath: '/dagpenger',
		versions: [
			{ id: 'v1', time: '2026-01-01T00:00:00Z', html: `<h1>Dagpenger</h1>{${FRAGMENT}}` },
			{ id: 'v2', time: '2026-03-01T00:00:00Z', html: `<h1>Dagpenger i dag</h1>{${FRAGMENT}}` },
		],
	},
	{
		id: FRAGMENT,
		type: 'portal:fragment',
		versions: [
			{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>Ring 55 55 33 33</p>' },
			{ id: 'f2', time: '2026-02-01T00:00:00Z', html: '<p>Ring 55 55 33 34</p>' },
		],
	},
];

test('`node src/replay/run.ts` replays into a directory, records its progress, and stores nothing when it is run again', async (t) => {
	const xp = fakeXp(contents());
	const origin = await serve(t, xp);
	const dir = await mkdtemp(join(tmpdir(), 'replay-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const env = {
		XP_ORIGIN: origin,
		RENDER_URL: `${origin}/render-from-props`,
		SERVICE_SECRET: SECRET,
		PUBLIC_ORIGIN: 'https://www.nav.no',
		ARCHIVE_DIR: dir,
	};

	assert.equal(await run(env), 0);

	const url = 'https://www.nav.no/dagpenger';
	const expected = [
		{ url, cause: 'replay', number: 1, capturedAt: '2026-01-01T00:00:00.000Z' },
		{ url, cause: 'replay', number: 2, capturedAt: '2026-02-01T00:00:00.000Z' },
		{ url, cause: 'replay', number: 3, capturedAt: '2026-03-01T00:00:00.000Z' },
	];
	assert.deepEqual(await snapshotsIn(dir), expected);
	assert.equal(await readFile(join(dir, 'replay-progress.jsonl'), 'utf8'), `{"done":"${PAGE}:no"}\n`);
	assert.match(await readFile(join(dir, 'index.html'), 'utf8'), /<td>https:\/\/www\.nav\.no\/dagpenger<\/td>/);

	const rendersInFirstRun = xp.requestsTo('render').length;
	assert.equal(await run(env), 0);

	assert.deepEqual(await snapshotsIn(dir), expected);
	// The page was recorded as replayed to the end, so it was not rendered again
	assert.equal(xp.requestsTo('render').length, rendersInFirstRun);
});

test('`node src/replay/run.ts` exits with code 1 when a page could not be replayed, and when a variable is missing', async (t) => {
	const xp = fakeXp(contents());
	const origin = await serve(t, xp);
	const dir = await mkdtemp(join(tmpdir(), 'replay-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const env = {
		XP_ORIGIN: origin,
		RENDER_URL: `${origin}/render-from-props`,
		SERVICE_SECRET: SECRET,
		PUBLIC_ORIGIN: 'https://www.nav.no',
		ARCHIVE_DIR: dir,
	};
	// An answer in the 400s is not asked for again, so the run doesn't wait between attempts
	xp.fail('/render-from-props', 400);

	assert.equal(await run(env), 1);
	assert.deepEqual(await snapshotsIn(dir), []);
	assert.equal(await readFile(join(dir, 'replay-progress.jsonl'), 'utf8'), '');

	const { XP_ORIGIN: _, ...withoutXpOrigin } = env;
	assert.equal(await run(withoutXpOrigin), 1);
});
