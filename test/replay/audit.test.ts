// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { AUDIT_INDEX, createOpenSearchAudit, openAudit, openAuditFile } from '../../src/replay/audit.ts';
import { fakeOpenSearch } from '../ingest/fakeOpenSearch.ts';

const KEY = 'baf59cae-6de9-48fb-b8fb-4d873a275112:no';
const INDEX = `replay-test-${AUDIT_INDEX}`;

// A directory for the test, which is removed when the test is done
const temporaryDirectory = async (t: TestContext) => {
	const dir = await mkdtemp(join(tmpdir(), 'replay-audit-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
};

// A clock that shows 14:00:00 on 3 December 2026 the first time it is read, and one second more each time after that.
// `hour` gives another hour than 14.
const clock = (hour = 14) => {
	let seconds = 0;
	return () => {
		const time = new Date(Date.UTC(2026, 11, 3, hour, 0, seconds));
		seconds += 1;
		return time;
	};
};

// The lines of an audit file, each parsed
const linesIn = async (file: string): Promise<unknown[]> =>
	(await readFile(file, 'utf8'))
		.split('\n')
		.filter((line) => line !== '')
		.map((line) => JSON.parse(line) as unknown);

describe('an audit in a file', () => {
	test('adds each line to the file as one line of JSON, with the time the run started and the time of the line', async (t) => {
		const file = join(await temporaryDirectory(t), 'replay-audit.jsonl');
		const audit = await openAuditFile(file, { now: clock() });

		await audit.record({ kind: 'page', key: KEY, outcome: 'replayed' });
		await audit.record({ kind: 'run-ended', pages: 1 });

		assert.equal(
			await readFile(file, 'utf8'),
			`{"kind":"page","key":"${KEY}","outcome":"replayed","run":"2026-12-03T14:00:00.000Z","at":"2026-12-03T14:00:01.000Z"}\n` +
				'{"kind":"run-ended","pages":1,"run":"2026-12-03T14:00:00.000Z","at":"2026-12-03T14:00:02.000Z"}\n'
		);
	});

	test('makes the file when it is opened, and the directory of the file when it does not exist', async (t) => {
		const file = join(await temporaryDirectory(t), 'ny', 'mappe', 'replay-audit.jsonl');

		await openAuditFile(file);

		assert.equal(await readFile(file, 'utf8'), '');
	});

	test('has the time of the clock of the computer in a line when no clock is given', async (t) => {
		const file = join(await temporaryDirectory(t), 'replay-audit.jsonl');
		const before = new Date().toISOString();

		const audit = await openAuditFile(file);
		await audit.record({ kind: 'run-started' });

		const [line] = (await linesIn(file)) as [{ run: string; at: string }];
		const after = new Date().toISOString();
		assert.ok(before <= line.run && line.run <= line.at && line.at <= after, JSON.stringify(line));
	});

	test('adds the lines of a run after the lines of the run before it, and changes none of them', async (t) => {
		const file = join(await temporaryDirectory(t), 'replay-audit.jsonl');
		const first = await openAuditFile(file, { now: clock(14) });
		await first.record({ kind: 'run-started' });
		await first.record({ kind: 'run-ended' });

		const second = await openAuditFile(file, { now: clock(15) });
		await second.record({ kind: 'run-started' });

		assert.deepEqual(await linesIn(file), [
			{ kind: 'run-started', run: '2026-12-03T14:00:00.000Z', at: '2026-12-03T14:00:01.000Z' },
			{ kind: 'run-ended', run: '2026-12-03T14:00:00.000Z', at: '2026-12-03T14:00:02.000Z' },
			{ kind: 'run-started', run: '2026-12-03T15:00:00.000Z', at: '2026-12-03T15:00:01.000Z' },
		]);
		// No empty line between the runs
		assert.equal((await readFile(file, 'utf8')).split('\n').length, 4);
	});

	test('ends a last line that a killed run wrote only part of, so that the next line is a line of its own', async (t) => {
		const file = join(await temporaryDirectory(t), 'replay-audit.jsonl');
		await writeFile(file, '{"kind":"run-started"}\n{"kind":"left-o');

		const audit = await openAuditFile(file, { now: clock() });
		await audit.record({ kind: 'run-started' });

		assert.equal(
			await readFile(file, 'utf8'),
			'{"kind":"run-started"}\n{"kind":"left-o\n' +
				'{"kind":"run-started","run":"2026-12-03T14:00:00.000Z","at":"2026-12-03T14:00:01.000Z"}\n'
		);
	});

	test('rejects when the file can not be opened', async (t) => {
		// A directory can't be written to as a file
		const dir = await temporaryDirectory(t);

		await assert.rejects(openAuditFile(dir), { code: 'EISDIR' });
	});

	test('rejects when a line can not be written', async (t) => {
		const dir = join(await temporaryDirectory(t), 'mappe');
		const audit = await openAuditFile(join(dir, 'replay-audit.jsonl'));
		await rm(dir, { recursive: true });

		await assert.rejects(audit.record({ kind: 'run-started' }), { code: 'ENOENT' });
	});
});

// An audit in a fake OpenSearch, with a clock that shows `hour` o'clock when the audit is made
const setUp = async (openSearch = fakeOpenSearch(), hour = 14) => ({
	openSearch,
	audit: await createOpenSearchAudit({
		url: 'https://opensearch.test',
		username: 'navno',
		password: 'hemmelig',
		index: INDEX,
		fetch: openSearch.fetch,
		now: clock(hour),
	}),
});

// A `fetch` that answers 400 with a body that has no type of error
const answerWithoutAnErrorType: typeof globalThis.fetch = async () => new Response('{}', { status: 400 });

// A `fetch` that never answers. It rejects when the request is cancelled, with the reason it was cancelled for.
const neverAnswer: typeof globalThis.fetch = (_input, init) =>
	new Promise((_resolve, reject) => {
		init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
	});

describe('an audit in OpenSearch', () => {
	test('makes the index, with the fields that can be searched on and no other field indexed', async () => {
		const { openSearch } = await setUp();

		assert.deepEqual(openSearch.requests, [
			{
				method: 'PUT',
				path: `/${INDEX}`,
				body: {
					mappings: {
						dynamic: false,
						properties: {
							kind: { type: 'keyword' },
							run: { type: 'date' },
							at: { type: 'date' },
							key: { type: 'keyword' },
							path: { type: 'keyword' },
							outcome: { type: 'keyword' },
							what: { type: 'keyword' },
							reason: { type: 'keyword' },
							version: { type: 'keyword' },
							asOf: { type: 'date' },
							url: { type: 'keyword' },
							content: { type: 'keyword' },
							leftOut: { type: 'integer' },
						},
					},
				},
				authorization: `Basic ${Buffer.from('navno:hemmelig').toString('base64')}`,
			},
		]);
	});

	test('stores each line as a document, with the time the run started and the time of the line', async () => {
		const { audit, openSearch } = await setUp();

		await audit.record({ kind: 'page', key: KEY, outcome: 'replayed' });
		await audit.record({ kind: 'run-ended', pages: 1 });

		assert.deepEqual(
			[...openSearch.documents(INDEX)],
			[
				[
					'2026-12-03T14:00:00.000Z:1',
					{
						kind: 'page',
						key: KEY,
						outcome: 'replayed',
						run: '2026-12-03T14:00:00.000Z',
						at: '2026-12-03T14:00:01.000Z',
					},
				],
				[
					'2026-12-03T14:00:00.000Z:2',
					{ kind: 'run-ended', pages: 1, run: '2026-12-03T14:00:00.000Z', at: '2026-12-03T14:00:02.000Z' },
				],
			]
		);
	});

	test('stores a line with a request that only stores it if no document has its id, with the id encoded in the path', async () => {
		const { audit, openSearch } = await setUp();

		await audit.record({ kind: 'run-started' });

		assert.deepEqual(
			openSearch.requests.slice(1).map(({ method, path }) => `${method} ${path}`),
			[`PUT /${INDEX}/_create/2026-12-03T14%3A00%3A00.000Z%3A1`]
		);
	});

	test('sends the username and the password with every request, as basic authentication', async () => {
		const { audit, openSearch } = await setUp();
		await audit.record({ kind: 'run-started' });

		const expected = `Basic ${Buffer.from('navno:hemmelig').toString('base64')}`;
		assert.equal(openSearch.requests.length, 2);
		assert.ok(openSearch.requests.every((request) => request.authorization === expected));
	});

	test('sends each request as JSON', async () => {
		const openSearch = fakeOpenSearch();
		const contentTypes: (string | null)[] = [];
		const audit = await createOpenSearchAudit({
			url: 'https://opensearch.test',
			username: 'navno',
			password: 'hemmelig',
			index: INDEX,
			fetch: (input, init) => {
				contentTypes.push(new Headers(init?.headers).get('content-type'));
				return openSearch.fetch(input, init);
			},
		});

		await audit.record({ kind: 'run-started' });

		assert.deepEqual(contentTypes, ['application/json', 'application/json']);
	});

	test('gives two lines that are stored at the same time a number each', async () => {
		const { audit, openSearch } = await setUp();

		// Two pages that are replayed at the same time
		await Promise.all([
			audit.record({ kind: 'page', key: KEY, outcome: 'replayed' }),
			audit.record({ kind: 'page', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:en', outcome: 'replayed' }),
		]);

		assert.deepEqual(
			[...openSearch.documents(INDEX)].map(([id, line]) => `${id} ${String(line.key)}`),
			[`2026-12-03T14:00:00.000Z:1 ${KEY}`, '2026-12-03T14:00:00.000Z:2 baf59cae-6de9-48fb-b8fb-4d873a275112:en']
		);
	});

	test('has the lines of one kind in the order they were stored, for a search on `kind` that is sorted by `at`', async () => {
		const { audit, openSearch } = await setUp();
		await audit.record({ kind: 'left-out', key: KEY, what: 'version', reason: 'not-a-page', version: 'v1' });
		await audit.record({ kind: 'page', key: KEY, outcome: 'replayed' });
		await audit.record({ kind: 'left-out', key: KEY, what: 'page', reason: 'no-content' });

		const response = await openSearch.fetch(`https://opensearch.test/${INDEX}/_search`, {
			method: 'POST',
			body: JSON.stringify({ query: { term: { kind: 'left-out' } }, sort: [{ at: 'asc' }], size: 1000 }),
		});

		const { hits } = (await response.json()) as { hits: { hits: { _source: { reason: string; at: string } }[] } };
		assert.deepEqual(
			hits.hits.map(({ _source }) => `${_source.at} ${_source.reason}`),
			['2026-12-03T14:00:01.000Z not-a-page', '2026-12-03T14:00:03.000Z no-content']
		);
	});

	test('accepts that the index exists, and adds the lines of a run to the lines of the run before it', async () => {
		const first = await setUp();
		await first.audit.record({ kind: 'run-started' });

		const second = await setUp(first.openSearch, 15);
		await second.audit.record({ kind: 'run-started' });

		assert.deepEqual(
			[...first.openSearch.documents(INDEX).keys()],
			['2026-12-03T14:00:00.000Z:1', '2026-12-03T15:00:00.000Z:1']
		);
	});

	test('never replaces a line: it rejects for a line whose id a document already has', async () => {
		const first = await setUp();
		await first.audit.record({ kind: 'run-started', settings: { concurrency: 1 } });
		// A second run that started in the same millisecond
		const second = await setUp(first.openSearch);

		await assert.rejects(second.audit.record({ kind: 'run-started', settings: { concurrency: 2 } }), {
			message: `OpenSearch answered 409 for PUT /${INDEX}/_create/2026-12-03T14%3A00%3A00.000Z%3A1`,
		});

		assert.deepEqual(first.openSearch.documents(INDEX).get('2026-12-03T14:00:00.000Z:1')?.settings, { concurrency: 1 });
	});

	test('gives the next line the next number when a line could not be stored', async () => {
		const { audit, openSearch } = await setUp();
		openSearch.failWith(503);
		await assert.rejects(audit.record({ kind: 'run-started' }), {
			message: `OpenSearch answered 503 for PUT /${INDEX}/_create/2026-12-03T14%3A00%3A00.000Z%3A1`,
		});
		openSearch.failWith(undefined);

		await audit.record({ kind: 'run-ended' });

		assert.deepEqual([...openSearch.documents(INDEX).keys()], ['2026-12-03T14:00:00.000Z:2']);
	});

	test('throws when OpenSearch answers 403 to the request that makes the index', async () => {
		const openSearch = fakeOpenSearch();
		openSearch.failWith(403);

		await assert.rejects(setUp(openSearch), { message: `OpenSearch answered 403 for PUT /${INDEX}` });
	});

	test('throws with the type of the error when OpenSearch answers 400 for another reason than that the index exists', async () => {
		const openSearch = fakeOpenSearch();
		openSearch.failWith(400);

		await assert.rejects(setUp(openSearch), { message: `OpenSearch could not make the index ${INDEX}: fake_failure` });
	});

	test('throws when OpenSearch answers 400 with a body that has no type of error', async () => {
		await assert.rejects(
			createOpenSearchAudit({
				url: 'https://opensearch.test',
				username: 'navno',
				password: 'x',
				index: INDEX,
				fetch: answerWithoutAnErrorType,
			}),
			{ message: `OpenSearch could not make the index ${INDEX}: unknown error` }
		);
	});

	test('gives up on a request when OpenSearch has not answered within `timeout`', async () => {
		await assert.rejects(
			createOpenSearchAudit({
				url: 'https://opensearch.test',
				username: 'navno',
				password: 'x',
				index: INDEX,
				fetch: neverAnswer,
				timeout: 10,
			}),
			{ name: 'TimeoutError' }
		);
	});
});

describe('the audit of a run is opened next to what the run stores', () => {
	const openSearch = { url: 'https://opensearch.test', username: 'navno', password: 'hemmelig' };

	test('in the file replay-audit.jsonl in the directory, for a run into a directory', async (t) => {
		const directory = await temporaryDirectory(t);

		const { audit, storedIn } = await openAudit({ directory }, { now: clock() });
		await audit.record({ kind: 'run-started' });

		assert.equal(storedIn, join(directory, 'replay-audit.jsonl'));
		assert.deepEqual(await linesIn(storedIn), [
			{ kind: 'run-started', run: '2026-12-03T14:00:00.000Z', at: '2026-12-03T14:00:01.000Z' },
		]);
	});

	test('in the index ingestion-replay-audit-v1, for a run into OpenSearch with no index prefix', async () => {
		const fake = fakeOpenSearch();

		const { audit, storedIn } = await openAudit(
			{ openSearch, bucketName: 'navno-cms-archive-ingestion-dev' },
			{ fetch: fake.fetch, now: clock() }
		);
		await audit.record({ kind: 'run-started' });

		assert.equal(storedIn, 'ingestion-replay-audit-v1');
		assert.deepEqual(
			[...fake.documents('ingestion-replay-audit-v1')],
			[
				[
					'2026-12-03T14:00:00.000Z:1',
					{ kind: 'run-started', run: '2026-12-03T14:00:00.000Z', at: '2026-12-03T14:00:01.000Z' },
				],
			]
		);
		assert.ok(fake.requests.every(({ authorization }) => authorization === `Basic ${btoa('navno:hemmelig')}`));
	});

	test('in an index with the prefix of the other indices of the run, and with no request to another index', async () => {
		const fake = fakeOpenSearch();
		const before = new Date().toISOString();

		const { audit, storedIn } = await openAudit(
			{ openSearch, bucketName: 'navno-cms-archive-replay-test-dev', indexPrefix: 'replay-test-' },
			{ fetch: fake.fetch }
		);
		await audit.record({ kind: 'run-started' });

		assert.equal(storedIn, 'replay-test-ingestion-replay-audit-v1');
		assert.equal(fake.documents('replay-test-ingestion-replay-audit-v1').size, 1);
		// No clock was given, so the line has the time of the clock of the computer
		const [line] = [...fake.documents('replay-test-ingestion-replay-audit-v1').values()] as [
			{ run: string; at: string },
		];
		const after = new Date().toISOString();
		assert.ok(before <= line.run && line.run <= line.at && line.at <= after, JSON.stringify(line));
		assert.deepEqual(
			fake.requests.filter(({ path }) => !path.startsWith('/replay-test-ingestion-replay-audit-v1')),
			[]
		);
	});
});
