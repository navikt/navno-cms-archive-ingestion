// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { page } from './ingest/fakes.ts';

const SECRET = 'hemmelig';

// Tries `read` every 25 ms until it returns something, and fails the test if it hasn't within 10 seconds
const eventually = async <T>(what: string, read: () => Promise<T | undefined>): Promise<T> => {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		// oxlint-disable-next-line no-await-in-loop -- one attempt at a time
		const value = await read().catch(() => undefined);
		if (value !== undefined) return value;
		// oxlint-disable-next-line no-await-in-loop -- the wait between two attempts
		await sleep(25);
	}
	throw new Error(`Timed out waiting for ${what}`);
};

// One server that is both the revalidator proxy and the site, on a free port. It accepts heartbeats, and serves two
// pages and a sitemap that lists them by their public URLs.
const startProxyAndSite = async () => {
	const heartbeats: IncomingMessage[] = [];
	const pages: Record<string, string> = {
		'/aap': page('<h1>AAP</h1>', { id: 'aaaaaaaa-1111-2222-3333-444444444444' }).body as string,
		'/dagpenger': page('<h1>Dagpenger</h1>', { id: 'bbbbbbbb-1111-2222-3333-444444444444' }).body as string,
		'/sitemap.xml':
			'<urlset><url><loc>https://www.nav.no/aap</loc></url><url><loc>https://www.nav.no/dagpenger</loc></url></urlset>',
	};

	const server = createServer((request, response) => {
		const { pathname } = new URL(request.url ?? '/', 'http://localhost');
		if (pathname === '/liveness') {
			heartbeats.push(request);
			response.end('liveness updated');
			return;
		}

		const body = pages[pathname];
		response.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
		response.end(body ?? 'Fant ikke siden');
	});
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', resolve);
	});

	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, heartbeats, server };
};

// A port that nothing listens on: the one the operating system gave a server that has been closed again
const freePort = async () => {
	const server = createServer();
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', resolve);
	});
	const { port } = server.address() as AddressInfo;
	await new Promise((resolve) => {
		server.close(resolve);
	});
	return port;
};

// The snapshots in a directory that the directory sink has stored in, each as `{ url, cause, number }`
const snapshotsIn = async (dir: string) => {
	const pageDirs = await readdir(join(dir, 'pages'));
	const perPage = await Promise.all(
		pageDirs.map(async (pageDir) => {
			const names = (await readdir(join(dir, 'pages', pageDir))).filter((name) => name.endsWith('Z.json'));
			return Promise.all(
				names.map(async (name) => {
					const { url, cause, number } = JSON.parse(await readFile(join(dir, 'pages', pageDir, name), 'utf8'));
					return { url, cause, number };
				})
			);
		})
	);
	return perPage.flat().toSorted((a, b) => String(a.url).localeCompare(String(b.url)));
};

test('the app registers with the proxy, captures the page of a paths event, and sweeps every page after a wipe-all', async (t) => {
	const { origin, heartbeats, server } = await startProxyAndSite();
	const dir = await mkdtemp(join(tmpdir(), 'ingestion-'));
	const port = await freePort();
	const app = `http://127.0.0.1:${port}`;

	const child = spawn(process.execPath, ['src/main.ts'], {
		cwd: new URL('..', import.meta.url),
		env: {
			PATH: process.env.PATH,
			PORT: String(port),
			POD_IP: '127.0.0.1',
			REVALIDATOR_PROXY_ORIGIN: origin,
			SERVICE_SECRET: SECRET,
			SITE_ORIGIN: origin,
			PUBLIC_ORIGIN: 'https://www.nav.no',
			ARCHIVE_DIR: dir,
			INVALIDATION_DELAY_MS: '0',
			SWEEP_DELAY_MS: '0',
			LOG_LEVEL: 'silent',
		},
		stdio: 'ignore',
	});
	t.after(async () => {
		child.kill('SIGKILL');
		server.close();
		server.closeAllConnections();
		await rm(dir, { recursive: true, force: true });
	});

	// Ready means that the proxy has accepted a heartbeat
	await eventually('the app to be ready', async () => ((await fetch(`${app}/internal/ready`)).ok ? true : undefined));
	const [heartbeat] = heartbeats;
	assert.equal(heartbeat?.url, '/liveness?address=127.0.0.1');
	assert.equal(heartbeat?.headers.secret, SECRET);
	// The pod looked for a full sweep to continue when it started. There was none, and that is not a completed one.
	assert.match(
		await (await fetch(`${app}/internal/metrics`)).text(),
		/full_sweep_last_completed_timestamp_seconds 0$/m
	);

	const pathsEvent = await fetch(`${app}/invalidate`, {
		method: 'POST',
		headers: { secret: SECRET, eventid: 'abc-1', 'content-type': 'application/json' },
		body: JSON.stringify({ paths: ['/aap'] }),
	});
	assert.equal(pathsEvent.status, 200);
	const afterPathsEvent = await eventually('the snapshot of /aap', async () => {
		const snapshots = await snapshotsIn(dir);
		return snapshots.length === 1 ? snapshots : undefined;
	});
	assert.deepEqual(afterPathsEvent, [{ url: 'https://www.nav.no/aap', cause: 'invalidation', number: 1 }]);

	const wipeAll = await fetch(`${app}/invalidate/wipe-all`, { headers: { secret: SECRET, eventid: 'wipe-1' } });
	assert.equal(wipeAll.status, 200);
	const afterWipeAll = await eventually('the snapshot of /dagpenger', async () => {
		const snapshots = await snapshotsIn(dir);
		return snapshots.length === 2 ? snapshots : undefined;
	});
	// /aap was checked again by the full sweep, and had not changed
	assert.deepEqual(afterWipeAll, [
		{ url: 'https://www.nav.no/aap', cause: 'invalidation', number: 1 },
		{ url: 'https://www.nav.no/dagpenger', cause: 'sweep', number: 1 },
	]);

	// The full sweep of the wipe-all event sets the gauge when it has captured both pages
	const metrics = await eventually('the metrics of the full sweep', async () => {
		const text = await (await fetch(`${app}/internal/metrics`)).text();
		return /full_sweep_last_completed_timestamp_seconds [1-9]/.test(text) ? text : undefined;
	});
	assert.match(metrics, /captures_total\{cause="invalidation",result="stored"\} 1$/m);
	assert.match(metrics, /captures_total\{cause="sweep",result="stored"\} 1$/m);
	assert.match(metrics, /captures_total\{cause="sweep",result="unchanged"\} 1$/m);
	assert.match(metrics, /events_total\{kind="paths"\} 1$/m);
	assert.match(metrics, /events_total\{kind="wipe_all"\} 1$/m);
	assert.match(metrics, /heartbeat_last_accepted_timestamp_seconds [1-9]/);
});
