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
// done. `beforeAnswer` is awaited before each answer, with the path of the request.
const serve = async (
	t: TestContext,
	xp: ReturnType<typeof fakeXp>,
	beforeAnswer: (path: string) => Promise<void> = async () => {}
) => {
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks).toString();
		await beforeAnswer(request.url ?? '/');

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

// Starts `node src/replay/run.ts` with the environment that is given. `exited` resolves with its exit code when it has
// ended.
const start = (env: Record<string, string>) => {
	const child = spawn(process.execPath, ['src/replay/run.ts'], {
		cwd: new URL('../..', import.meta.url),
		env: { PATH: process.env.PATH, LOG_LEVEL: 'silent', ...env },
		stdio: 'ignore',
	});
	const exited = once(child, 'exit').then(([code]) => code as number | null);
	return { child, exited };
};

// Runs `node src/replay/run.ts` with the environment that is given, and resolves with its exit code when it has ended
const run = (env: Record<string, string>): Promise<number | null> => start(env).exited;

// Runs `node src/replay/run.ts` as `run()` does, with the warnings and the errors written as JSON, one line each, as on
// Nais. Resolves with its exit code and the lines it wrote, each parsed.
const runAndReadLog = async (env: Record<string, string>) => {
	const child = spawn(process.execPath, ['src/replay/run.ts'], {
		cwd: new URL('../..', import.meta.url),
		env: { PATH: process.env.PATH, LOG_LEVEL: 'warn', NODE_ENV: 'production', ...env },
		stdio: ['ignore', 'pipe', 'ignore'],
	});
	const chunks: Buffer[] = [];
	child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
	// 'close' comes after the output has been read to the end, and 'exit' can come before
	const [code] = (await once(child, 'close')) as [number | null];
	const log = Buffer.concat(chunks)
		.toString()
		.split('\n')
		.filter((line) => line !== '')
		.map((line) => JSON.parse(line) as Record<string, unknown>);
	return { code, log };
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

// The lines of the audit that a run into a directory stored in that directory. Each line is parsed, and is given
// without the two times that the audit adds to a line, which are in `times`.
const auditIn = async (dir: string) => {
	const parsed = (await readFile(join(dir, 'replay-audit.jsonl'), 'utf8'))
		.split('\n')
		.filter((line) => line !== '')
		.map((line) => JSON.parse(line) as { run: string; at: string; [field: string]: unknown });
	return {
		lines: parsed.map((line) => {
			const { run: _, at: __, ...fields } = line;
			return fields;
		}),
		times: parsed.map(({ run: startOfRun, at }) => ({ run: startOfRun, at })),
	};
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

test('`node src/replay/run.ts` replays into a directory, records its progress and its audit, and stores nothing when it is run again', async (t) => {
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
	// The audit is a file next to the snapshots: the run started, was done with its one page, and ended
	const counts = {
		versions: 2,
		renders: 3,
		stored: 3,
		unchanged: 0,
		skipped: 0,
		leftOut: 0,
		filesStored: 0,
		filesMissing: 0,
	};
	const firstRun = await auditIn(dir);
	assert.deepEqual(firstRun.lines, [
		{
			kind: 'run-started',
			settings: {
				publicOrigin: 'https://www.nav.no',
				defaultLocale: 'no',
				followSharedContent: true,
				skipFailedRenders: false,
				concurrency: 1,
				maxFailuresInARow: 10,
			},
		},
		{ kind: 'page', key: `${PAGE}:no`, path: '/dagpenger', outcome: 'replayed', ...counts },
		{ kind: 'run-ended', pages: 1, replayed: 1, alreadyReplayed: 0, failed: 0, ...counts, notStarted: 0 },
	]);
	// Every line has the time the run started, and the time the line was stored
	const [{ run: startOfFirstRun } = { run: '' }] = firstRun.times;
	assert.match(startOfFirstRun, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
	assert.ok(firstRun.times.every(({ run: startOfRun, at }) => startOfRun === startOfFirstRun && startOfRun <= at));

	const rendersInFirstRun = xp.requestsTo('render').length;
	assert.equal(await run(env), 0);

	assert.deepEqual(await snapshotsIn(dir), expected);
	// The page was recorded as replayed to the end, so it was not rendered again
	assert.equal(xp.requestsTo('render').length, rendersInFirstRun);
	// The lines of the second run come after the lines of the first, which are as they were
	const bothRuns = await auditIn(dir);
	assert.deepEqual(bothRuns.lines.slice(0, 3), firstRun.lines);
	assert.deepEqual(bothRuns.times.slice(0, 3), firstRun.times);
	assert.deepEqual(bothRuns.lines.slice(4), [
		{ kind: 'page', key: `${PAGE}:no`, path: '/dagpenger', outcome: 'already-replayed' },
		{
			kind: 'run-ended',
			pages: 1,
			replayed: 0,
			alreadyReplayed: 1,
			failed: 0,
			...counts,
			versions: 0,
			renders: 0,
			stored: 0,
			notStarted: 0,
		},
	]);
	assert.ok((bothRuns.times[3]?.run ?? '') > startOfFirstRun);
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
	// The audit has the page that stopped, with the reason
	const { lines } = await auditIn(dir);
	assert.deepEqual(
		lines.map(({ kind, outcome, detail, failed }) => ({ kind, outcome, detail, failed })),
		[
			{ kind: 'run-started', outcome: undefined, detail: undefined, failed: undefined },
			{
				kind: 'page',
				outcome: 'stopped',
				detail: `The frontend answered 400 when rendering ${PAGE}: Fake failure`,
				failed: undefined,
			},
			{ kind: 'run-ended', outcome: undefined, detail: undefined, failed: 1 },
		]
	);

	const { XP_ORIGIN: _, ...withoutXpOrigin } = env;
	assert.equal(await run(withoutXpOrigin), 1);
});

// The pod was drained on 2026-12-04. The replay was process 1 in it, and Linux ignores a signal that process 1 has no
// handler for, so it went on until it was killed, and its log ended without a word about why.
test('`node src/replay/run.ts` stops at SIGTERM after the render it is on, stores the last line of the audit, and exits with code 1', async (t) => {
	const xp = fakeXp(contents());
	let replay: ReturnType<typeof start> | undefined;
	const origin = await serve(t, xp, async (path) => {
		// SIGTERM comes while the first version is being rendered, and the render is answered after it
		if (path === '/render-from-props' && xp.requestsTo('render').length === 0) {
			replay?.child.kill('SIGTERM');
			await new Promise((resolve) => {
				setTimeout(resolve, 200);
			});
		}
	});
	const dir = await mkdtemp(join(tmpdir(), 'replay-'));
	t.after(() => rm(dir, { recursive: true, force: true }));

	const startedAt = Date.now();
	replay = start({
		XP_ORIGIN: origin,
		RENDER_URL: `${origin}/render-from-props`,
		SERVICE_SECRET: SECRET,
		PUBLIC_ORIGIN: 'https://www.nav.no',
		ARCHIVE_DIR: dir,
	});

	assert.equal(await replay.exited, 1);
	// The process ended when the replay had stopped, and did not wait for the 150 seconds it is given
	assert.ok(Date.now() - startedAt < 10_000);
	// The render that was going on was stored, and the versions after it were not rendered
	assert.equal(xp.requestsTo('render').length, 1);
	assert.deepEqual(await snapshotsIn(dir), [
		{ url: 'https://www.nav.no/dagpenger', cause: 'replay', number: 1, capturedAt: '2026-01-01T00:00:00.000Z' },
	]);
	assert.equal(await readFile(join(dir, 'replay-progress.jsonl'), 'utf8'), '');
	const { lines } = await auditIn(dir);
	const [first, pageLine, last] = lines;
	assert.equal(lines.length, 3);
	assert.equal(first?.kind, 'run-started');
	assert.deepEqual(
		{ kind: pageLine?.kind, outcome: pageLine?.outcome, detail: pageLine?.detail },
		{
			kind: 'page',
			outcome: 'stopped',
			detail: 'The run was stopped before the page was done: The process got SIGTERM',
		}
	);
	assert.deepEqual(
		{ kind: last?.kind, stopped: last?.stopped, failed: last?.failed, notStarted: last?.notStarted },
		{ kind: 'run-ended', stopped: 'The process got SIGTERM', failed: 1, notStarted: 0 }
	);
});

// The warnings are what there is to go on when XP sends no time of a commit, so the client of a run has to have the
// logger of the run
test('`node src/replay/run.ts` logs each answer from XP that lists versions without the time of their commit', async (t) => {
	const xp = fakeXp(contents());
	const origin = await serve(t, xp);
	const dir = await mkdtemp(join(tmpdir(), 'replay-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	// The first answer for the page has no times. The second, a second later, has them.
	xp.omitCommitTimes(`content?id=${PAGE}&locale=no`, 1);

	const { code, log } = await runAndReadLog({
		XP_ORIGIN: origin,
		RENDER_URL: `${origin}/render-from-props`,
		SERVICE_SECRET: SECRET,
		PUBLIC_ORIGIN: 'https://www.nav.no',
		ARCHIVE_DIR: dir,
	});

	assert.equal(code, 0);
	assert.deepEqual(
		log
			.filter(({ content }) => content === `${PAGE}:no`)
			.map(({ level, message, attempt, withoutCommitTime, versions }) => ({
				level,
				message,
				attempt,
				withoutCommitTime,
				versions,
			})),
		[
			{
				level: 'warn',
				message: 'XP listed versions without the time of their commit',
				attempt: 1,
				withoutCommitTime: 2,
				versions: [
					{ version: 'v2', commit: 'commit-v2', savedAt: '2026-03-01T00:00:00Z' },
					{ version: 'v1', commit: 'commit-v1', savedAt: '2026-01-01T00:00:00Z' },
				],
			},
			{
				level: 'warn',
				message: 'XP sent the time of every commit when it was asked again',
				attempt: 2,
				withoutCommitTime: undefined,
				versions: undefined,
			},
		]
	);
	assert.equal((await snapshotsIn(dir)).length, 3);
});
