// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { check } from '@itsy/html/check';
import { createDirectorySink, createIngester, createSiteSource, type PageSnapshot } from '../../src/ingest.ts';
import { parsePage } from '../../src/parser.ts';
import { CONTENT, fakeFetch, page, SITE } from './fakes.ts';

const KEY = `${CONTENT}:no`;
// The name of the directory where the directory sink stores the page with this key: the URL-encoded key, a hyphen and the
// first 16 hex digits of the SHA-256 of the key
const FOLDER = `${encodeURIComponent(KEY)}-${createHash('sha256').update(KEY).digest('hex').slice(0, 16)}`;

const dirs: string[] = [];
const temporary = async () => {
	const dir = await mkdtemp(join(tmpdir(), 'ingestion-'));
	dirs.push(dir);
	return dir;
};
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const snapshot = (at: string, text = 'Innhold', number = 1): PageSnapshot => {
	const { files: _, ...said } = parsePage(
		`<html lang="no"><head><title>AAP - nav.no</title></head><body><main><p>${text}</p></main></body></html>`,
		{
			url: `${SITE}/aap`,
		}
	);
	return { key: KEY, number, status: 'page', capturedAt: at, cause: 'manual', url: `${SITE}/aap`, ...said, files: [] };
};

const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);

describe('createDirectorySink', () => {
	test('writes a .json, an .html and a .raw.html.gz file for a page snapshot', async () => {
		const dir = await temporary();
		const sink = await createDirectorySink({ dir });
		const stored = snapshot('2026-11-27T10:00:01.000Z');

		await sink.putSnapshot(stored, { gzippedHtml: gzipSync('<html>som servert</html>') });

		const folder = join(dir, 'pages', FOLDER);
		assert.deepEqual((await readdir(folder)).toSorted(), [
			'2026-11-27T10-00-01.000Z.html',
			'2026-11-27T10-00-01.000Z.json',
			'2026-11-27T10-00-01.000Z.raw.html.gz',
			'state.json',
		]);
		assert.deepEqual(JSON.parse(await readFile(join(folder, '2026-11-27T10-00-01.000Z.json'), 'utf8')), stored);
		assert.equal(
			gunzipSync(await readFile(join(folder, '2026-11-27T10-00-01.000Z.raw.html.gz'))).toString(),
			'<html>som servert</html>'
		);

		const shown = await readFile(join(folder, '2026-11-27T10-00-01.000Z.html'), 'utf8');
		assert.ok(shown.startsWith('<!doctype html><html lang="no">'));
		assert.ok(shown.includes('<main><p>Innhold</p></main>'));
		// The .html file includes the stylesheet of the package, archive.css, which has a rule for [data-media]
		assert.ok(shown.includes('[data-media]'));
	});

	test('returns the latest snapshot for a page key and the page key for a URL, or undefined if none is stored', async () => {
		const sink = await createDirectorySink({ dir: await temporary() });

		assert.equal(await sink.latestSnapshot(KEY), undefined);
		assert.equal(await sink.keyForUrl(`${SITE}/aap`), undefined);

		await sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		await sink.putSnapshot(snapshot('2026-11-27T11:00:00.000Z', 'Nytt innhold', 2));
		await sink.confirmUnchanged(KEY, '2026-11-27T12:00:00.000Z', `${SITE}/aap`);

		const latest = await sink.latestSnapshot(KEY);
		assert.equal(latest?.number, 2);
		assert.equal(latest?.status, 'page');
		assert.equal(latest?.capturedAt, '2026-11-27T11:00:00.000Z');
		assert.equal(latest?.hash, snapshot('', 'Nytt innhold').hash);
		assert.equal(await sink.keyForUrl(`${SITE}/aap`), KEY);
	});

	test('returns the snapshots an earlier sink stored in the same directory, and writes confirmedAt to state.json', async () => {
		const dir = await temporary();
		const first = await createDirectorySink({ dir });
		await first.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		await first.putSnapshot({
			key: 'path:/gammel',
			number: 1,
			status: 'redirect',
			capturedAt: '2026-11-27T10:00:02.000Z',
			cause: 'sweep',
			url: `${SITE}/gammel`,
			location: `${SITE}/ny`,
		});
		await first.confirmUnchanged(KEY, '2026-11-27T12:00:00.000Z', `${SITE}/aap`);

		const second = await createDirectorySink({ dir });

		assert.equal((await second.latestSnapshot(KEY))?.hash, snapshot('').hash);
		assert.equal(await second.keyForUrl(`${SITE}/aap`), KEY);
		assert.deepEqual(await second.latestSnapshot('path:/gammel'), {
			number: 1,
			status: 'redirect',
			capturedAt: '2026-11-27T10:00:02.000Z',
			lastSeenUrl: `${SITE}/gammel`,
			location: `${SITE}/ny`,
		});
		assert.equal(
			JSON.parse(await readFile(join(dir, 'pages', FOLDER, 'state.json'), 'utf8')).confirmedAt,
			'2026-11-27T12:00:00.000Z'
		);
	});

	test('writes a file to files/<sha256>.<ext> with a lower-case extension, and returns its record from getFile()', async () => {
		const dir = await temporary();
		const sink = await createDirectorySink({ dir });
		const file = {
			id: 'dd43500e:17abb518',
			sha256: 'a'.repeat(64),
			name: 'Tall 2019.XLSX',
			size: 4,
			url: `${SITE}/x`,
			storedAt: '2026-11-27T10:00:01.000Z',
		};

		assert.equal(await sink.getFile(file.id), undefined);
		await sink.putFile(file, Buffer.from('XLSX'));

		assert.deepEqual(await sink.getFile(file.id), file);
		assert.equal(await readFile(join(dir, 'files', `${'a'.repeat(64)}.xlsx`), 'utf8'), 'XLSX');
	});

	test('shortens a very long page key to a directory name of at most 150 characters, and still returns its snapshot', async () => {
		const dir = await temporary();
		const sink = await createDirectorySink({ dir });
		const key = `path:/no/nav-og-samfunn/statistikk/${'tabell-med-et-veldig-langt-navn.'.repeat(12)}antall`;

		await sink.putSnapshot({
			key,
			number: 1,
			status: 'gone',
			capturedAt: '2026-11-27T10:00:01.000Z',
			cause: 'sweep',
			url: `${SITE}/lang`,
		});

		const [folder] = await readdir(join(dir, 'pages'));
		assert.ok((folder?.length ?? 999) <= 150, `${folder?.length} characters`);
		assert.equal((await (await createDirectorySink({ dir })).latestSnapshot(key))?.status, 'gone');
	});

	test('writes index.html with each page title linked to its .html snapshot, and a gone page listed by its path', async () => {
		const dir = await temporary();
		const sink = await createDirectorySink({ dir });
		await sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		await sink.putSnapshot({
			key: 'path:/borte',
			number: 1,
			status: 'gone',
			capturedAt: '2026-11-27T10:00:02.000Z',
			cause: 'sweep',
			url: `${SITE}/borte`,
		});

		const path = await sink.writeIndex();
		const index = await readFile(path, 'utf8');

		assert.equal(path, join(dir, 'index.html'));
		assert.ok(
			index.includes(`<a href="pages/${encodeURIComponent(FOLDER)}/2026-11-27T10-00-01.000Z.html">AAP - nav.no</a>`)
		);
		assert.ok(index.includes('<td>/borte</td><td>https://www.nav.no/borte</td><td>gone</td>'));
		// check() from @itsy/html finds nothing wrong with the page. It only finds anything in the development build of
		// the library, so the first line makes sure that build is the one in use.
		assert.notDeepEqual(check('<div>'), []);
		assert.deepEqual(check(index), []);
	});

	test('writes the title and the URL of a page as text in index.html, whatever characters they have', async () => {
		const dir = await temporary();
		const sink = await createDirectorySink({ dir });
		await sink.putSnapshot({
			...snapshot('2026-11-27T10:00:01.000Z'),
			title: 'Fisk & "vilt" <b>',
			url: `${SITE}/sok?a=1&b=2`,
		});

		const index = await readFile(await sink.writeIndex(), 'utf8');

		assert.ok(
			index.includes('>Fisk &amp; &quot;vilt&quot; &lt;b&gt;</a></td><td>https://www.nav.no/sok?a=1&amp;b=2</td>')
		);
	});

	test('rejects a snapshot with a number that the page already has, and stores nothing of it', async () => {
		const dir = await temporary();
		const sink = await createDirectorySink({ dir });
		await sink.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));

		await assert.rejects(sink.putSnapshot(snapshot('2026-11-27T10:00:02.000Z', 'Annet innhold')), {
			message: `${KEY} already has a snapshot with the number 1`,
		});

		assert.equal((await sink.latestSnapshot(KEY))?.capturedAt, '2026-11-27T10:00:01.000Z');
		assert.deepEqual((await readdir(join(dir, 'pages', FOLDER))).toSorted(), [
			'2026-11-27T10-00-01.000Z.html',
			'2026-11-27T10-00-01.000Z.json',
			'state.json',
		]);
	});

	test('gives the latest snapshot the number of snapshots in its directory when state.json has no number', async () => {
		const dir = await temporary();
		const first = await createDirectorySink({ dir });
		await first.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		await first.putSnapshot(snapshot('2026-11-27T11:00:00.000Z', 'Nytt innhold', 2));
		// A state.json as it was written before snapshots were numbered
		const statePath = join(dir, 'pages', FOLDER, 'state.json');
		const { number: _, ...stateWithoutNumber } = JSON.parse(await readFile(statePath, 'utf8'));
		await writeFile(statePath, JSON.stringify(stateWithoutNumber));

		const second = await createDirectorySink({ dir });

		assert.equal((await second.latestSnapshot(KEY))?.number, 2);
	});

	test('lists each page with its status, its last URL and the time it was last checked, also in a new sink', async () => {
		const dir = await temporary();
		const first = await createDirectorySink({ dir });
		await first.putSnapshot(snapshot('2026-11-27T10:00:01.000Z'));
		await first.putSnapshot({
			key: 'path:/borte',
			number: 1,
			status: 'gone',
			capturedAt: '2026-11-27T10:00:02.000Z',
			cause: 'sweep',
			url: `${SITE}/borte`,
		});
		await first.confirmUnchanged(KEY, '2026-11-27T12:00:00.000Z', `${SITE}/aap-ny`);

		const expected = [
			{ key: KEY, status: 'page', lastSeenUrl: `${SITE}/aap-ny`, checkedAt: '2026-11-27T12:00:00.000Z' },
			{ key: 'path:/borte', status: 'gone', lastSeenUrl: `${SITE}/borte`, checkedAt: '2026-11-27T10:00:02.000Z' },
		];
		assert.deepEqual((await first.listPages()).toSorted(byKey), expected);
		assert.deepEqual((await (await createDirectorySink({ dir })).listPages()).toSorted(byKey), expected);
	});

	test('returns when a full sweep was last requested, also from a new sink, and undefined before the first request', async () => {
		const dir = await temporary();
		const first = await createDirectorySink({ dir });

		assert.equal(await first.getSweepRequestedAt(), undefined);
		await first.setSweepRequestedAt('2026-11-27T02:00:00.000Z');

		assert.equal(await first.getSweepRequestedAt(), '2026-11-27T02:00:00.000Z');
		assert.equal(await (await createDirectorySink({ dir })).getSweepRequestedAt(), '2026-11-27T02:00:00.000Z');
	});

	test('stores a page and its linked PDF once when two runs of an ingester capture it into the same directory', async () => {
		const dir = await temporary();
		const pdf = `${SITE}/_/attachment/download/dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb5180c9ca9ecc0b5b2dbb5908b8ed115ae7d/tall.pdf`;
		const { fetch } = fakeFetch({
			[`${SITE}/statistikk`]: page(`<h1>Tall</h1><p><a href="${pdf}">Tall (pdf)</a></p>`),
			[pdf]: { body: 'PDF', headers: { 'content-type': 'application/pdf' } },
		});
		const capture = async () =>
			createIngester({
				source: createSiteSource({ origin: SITE, fetch }),
				sink: await createDirectorySink({ dir }),
				fetch,
			}).capture({ path: '/statistikk' });

		assert.deepEqual(await capture(), { result: 'stored', key: KEY, status: 'page', filesStored: 1, filesMissing: 0 });
		// The second capture uses a new ingester and a new sink on the same directory, as a later run of the program would
		assert.deepEqual(await capture(), { result: 'unchanged', key: KEY, filesStored: 0, filesMissing: 0 });

		assert.equal((await readdir(join(dir, 'pages', FOLDER))).filter((name) => name.endsWith('.json')).length, 2);
		assert.equal((await readdir(join(dir, 'files'))).length, 2);
	});
});

// Two pages are stored at the same URL, `earlier` first. Then a new sink is made on the same directory.
const keyAfterRestart = async (earlier: string, later: string, confirmEarlier = false) => {
	const dir = await temporary();
	const sink = await createDirectorySink({ dir });
	await sink.putSnapshot({ ...snapshot('2026-11-27T10:00:00.000Z'), key: earlier, url: `${SITE}/x` });
	await sink.putSnapshot({ ...snapshot('2026-11-27T11:00:00.000Z', 'Annet'), key: later, url: `${SITE}/x` });
	if (confirmEarlier) await sink.confirmUnchanged(earlier, '2026-11-27T12:00:00.000Z', `${SITE}/x`);

	return (await createDirectorySink({ dir })).keyForUrl(`${SITE}/x`);
};

// Found by a review of the first version
describe('createDirectorySink: cases the first version handled incorrectly', () => {
	test('returns the page that was seen last at a URL from keyForUrl() in a new sink, when two pages have had the URL', async () => {
		// Both orders of the keys are tried, because the order in which a directory is read differs between file systems
		assert.equal(await keyAfterRestart('path:/a', 'path:/b'), 'path:/b');
		assert.equal(await keyAfterRestart('path:/b', 'path:/a'), 'path:/a');
		assert.equal(await keyAfterRestart('path:/a', 'path:/b', true), 'path:/a');
		assert.equal(await keyAfterRestart('path:/b', 'path:/a', true), 'path:/b');
	});

	test('distinguishes page keys and file ids that differ only in case, also on a case-insensitive file system', async () => {
		const dir = await temporary();
		const sink = await createDirectorySink({ dir });
		const stored = {
			sha256: 'a'.repeat(64),
			name: 'Rapport.pdf',
			size: 3,
			url: 'https://x.no/Rapport.pdf',
			storedAt: '2026-11-27T10:00:01.000Z',
		};

		await sink.putFile({ ...stored, id: 'https://x.no/Rapport.pdf' }, Buffer.from('PDF'));
		await sink.putSnapshot({
			key: 'path:/Aap',
			number: 1,
			status: 'gone',
			capturedAt: '2026-11-27T10:00:01.000Z',
			cause: 'sweep',
			url: `${SITE}/Aap`,
		});
		await sink.putSnapshot({
			key: 'path:/aap',
			number: 1,
			status: 'redirect',
			capturedAt: '2026-11-27T10:00:02.000Z',
			cause: 'sweep',
			url: `${SITE}/aap`,
			location: `${SITE}/x`,
		});

		assert.equal(await sink.getFile('https://x.no/rapport.pdf'), undefined);
		const again = await createDirectorySink({ dir });
		assert.equal((await again.latestSnapshot('path:/Aap'))?.status, 'gone');
		assert.equal((await again.latestSnapshot('path:/aap'))?.status, 'redirect');
	});

	test('lists a page as gone at its last known URL in index.html when the source returned status "gone" without a URL', async () => {
		const dir = await temporary();
		const sink = await createDirectorySink({ dir });
		let there = true;
		const ingester = createIngester({
			sink,
			source: {
				fetch: async () =>
					there
						? {
								status: 'page',
								url: `${SITE}/aap`,
								html: page('<p>Innhold</p>').body as string,
								contentInfo: { contentId: CONTENT, layer: 'no' },
							}
						: { status: 'gone' },
			},
			fetch: fakeFetch({}).fetch,
		});

		await ingester.capturePublished({ id: CONTENT, locale: 'no' });
		there = false;
		assert.equal((await ingester.capturePublished({ id: CONTENT, locale: 'no' })).result, 'stored');

		const index = await readFile(await sink.writeIndex(), 'utf8');
		assert.ok(index.includes('<td>/aap</td><td>https://www.nav.no/aap</td><td>gone</td>'));
	});

	test('stores no new snapshot when each of three runs captures a moved page (unchanged) and its old URL (skipped)', async () => {
		const dir = await temporary();
		const { fetch } = fakeFetch({
			[`${SITE}/aap`]: { status: 301, headers: { location: '/b' } },
			[`${SITE}/b`]: page('<p>Innhold</p>'),
		});
		// The archive as it was before the page moved: it has one snapshot of the page, captured at /aap
		await (await createDirectorySink({ dir })).putSnapshot(snapshot('2026-11-26T10:00:00.000Z'));

		// Each run uses a new ingester and a new sink on the same directory, as a separate run of the program would
		const run = async () => {
			const ingester = createIngester({
				source: createSiteSource({ origin: SITE, fetch }),
				sink: await createDirectorySink({ dir }),
				fetch,
			});
			const there = await ingester.capture({ path: '/b' });
			const before = await ingester.capture({ path: '/aap' });
			return [there.result, before.result];
		};
		const rounds = [await run(), await run(), await run()];

		assert.deepEqual(rounds, [
			['unchanged', 'skipped'],
			['unchanged', 'skipped'],
			['unchanged', 'skipped'],
		]);
	});
});
