// A sink that stores snapshots and files in a directory, for running the ingester on its own.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { html } from '@itsy/html';
import { renderDocument } from '../parser.ts';
import type { PageRecord, Sink, Snapshot, StoredFile } from './sink.ts';

/** The options of `createDirectorySink()`. */
export type DirectorySinkOptions = {
	/** The directory to store everything in. It is created if it doesn't exist. */
	dir: string;
};

/** A sink that stores in a directory, and can write an index of the pages it has stored. */
export type DirectorySink = Sink & {
	/**
	 * Writes `index.html` to the directory: a table of every page with a link to its latest snapshot, for browsing what
	 * was captured.
	 *
	 * @returns The path of the file
	 */
	writeIndex: () => Promise<string>;
};

// What is in `state.json`: the summary of the latest snapshot of a page, and what the index needs to list the page.
// The field names are the ones in the `state.json` files of existing capture directories.
type PageState = {
	key: string;
	/** The URL the page was last seen at */
	url: string;
	status: Snapshot['status'];
	/** The number of the latest snapshot */
	number: number;
	capturedAt: string;
	/** The name that the files of the latest snapshot share, without an extension: `2026-11-27T10-00-01.000Z` */
	newest: string;
	hash?: string;
	title?: string;
	location?: string;
	/**
	 * When the page was last fetched and found to match its latest snapshot. Missing until that has happened.
	 * `listPages()` returns it as `checkedAt`, which a full sweep uses to leave out the pages it has checked.
	 */
	confirmedAt?: string;
};

const toJson = (value: unknown) => JSON.stringify(value, null, '\t');

/**
 * Turns a page key or a file id into a name that is safe to use for a file or a directory.
 *
 * The name starts with the value itself, URL-encoded and cut to 80 characters, so a person can tell what it is. It
 * ends with a hash of the whole value. The hash keeps `/Aap` and `/aap` apart on a file system that ignores case, and
 * keeps two long values apart when they start with the same 80 characters.
 *
 * @example
 * `safeFileName('00f5bedb-a627-4305-a1c9-f923686a717d:no')`
 * → `'00f5bedb-a627-4305-a1c9-f923686a717d%3Ano-d05097df3de8cf67'`
 */
const safeFileName = (value: string) =>
	`${encodeURIComponent(value).slice(0, 80)}-${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;

// Counts the snapshots in the directory of a page: the files named `<time>.json`, such as
// `2026-11-27T10-00-01.000Z.json`. `state.json` is not one of them.
const countSnapshots = async (pageDir: string): Promise<number> =>
	(await readdir(pageDir)).filter((name) => name.endsWith('Z.json')).length;

// Reads and parses a JSON file. Returns undefined if the file can't be read or isn't valid JSON.
const readJson = async <T>(path: string): Promise<T | undefined> => {
	try {
		return JSON.parse(await readFile(path, 'utf8')) as T;
	} catch {
		return undefined;
	}
};

// Renders the index page: a table with one row for each page, sorted by URL. The name of a page links to its latest
// snapshot as HTML, and the time links to the same snapshot as JSON.
const renderIndex = (states: PageState[], css: string): string => {
	const rows = states
		.toSorted((a, b) => a.url.localeCompare(b.url))
		.map((state) => {
			// The name of the directory has a `%` in it: `baf59cae-…%3Ano-<hash>`. A browser reads `%3A` in a link as `:`,
			// so the name is encoded once more for the link, to `baf59cae-…%253Ano-<hash>`.
			const snapshotLink = `pages/${encodeURIComponent(safeFileName(state.key))}/${state.newest}`;
			const pageName = state.title ?? URL.parse(state.url)?.pathname ?? state.key;
			const pageCell = state.status === 'page' ? html`<a href="${snapshotLink}.html">${pageName}</a>` : pageName;
			const capturedCell = html`<a href="${snapshotLink}.json">${state.capturedAt}</a>`;
			return html`<tr><td>${pageCell}</td><td>${state.url}</td><td>${state.status}</td><td>${capturedCell}</td></tr>`;
		});

	const content = html`
		<main>
			<h1>Captured pages</h1>
			<table>
				<thead><tr><th>Page</th><th>URL</th><th>Status</th><th>Captured</th></tr></thead>
				<tbody>${rows}</tbody>
			</table>
		</main>
	`;

	return renderDocument(
		{ title: 'Captured pages', lang: 'en', html: content.markup },
		// archive.css limits <main> to 46rem, which is too narrow for the table
		{ css: `${css}\nmain { max-width: 70rem; }\n` }
	);
};

/**
 * Makes a sink that stores everything in a directory. It is meant for running the ingester on its own and looking at
 * what it produced.
 *
 * ```
 * index.html                            a table of every page, written by `writeIndex()`
 * pages/<key>/state.json                the summary of the latest snapshot of the page
 * pages/<key>/<time>.json               a snapshot
 * pages/<key>/<time>.html               a `page` snapshot as a page to open in a browser, styled with archive.css
 * pages/<key>/<time>.raw.html.gz        the page as it was served, when the snapshot was stored with it
 * files/<sha256>.<ext>                  the bytes of a file, named by their SHA-256, so the same bytes are stored once
 * files/<id>.json                       the record of a file
 * sweep.json                            when a full sweep was last requested
 * ```
 *
 * `<time>` is when the snapshot was captured, with `-` instead of `:`, such as `2026-11-27T10-00-01.000Z`. `<key>` and
 * `<id>` are made safe for the file system first, so `baf59cae-…:no` is the directory `baf59cae-…%3Ano-<hash>`.
 *
 * It reads the `state.json` files in the directory when it is made. A new sink therefore has the latest snapshot of
 * every page, and the URL each page was last seen at. If two pages were last seen at the same URL, `keyForUrl()`
 * returns the one that was seen there last. A new sink doesn't have the URLs that a page had before it moved.
 *
 * @example
 * ```ts
 * const sink = await createDirectorySink({ dir: 'captures' });
 * await createIngester({ source, sink }).capture({ path: '/aap' });
 * await sink.writeIndex(); // 'captures/index.html'
 * ```
 */
export const createDirectorySink = async ({ dir }: DirectorySinkOptions): Promise<DirectorySink> => {
	const pagesDir = join(dir, 'pages');
	const filesDir = join(dir, 'files');
	await mkdir(pagesDir, { recursive: true });
	await mkdir(filesDir, { recursive: true });

	const css = await readFile(new URL('../archive.css', import.meta.url), 'utf8');

	const statesByKey = new Map<string, PageState>();
	const keysByUrl = new Map<string, string>();

	const keepStateInMemory = (state: PageState) => {
		statesByKey.set(state.key, state);
		keysByUrl.set(state.url, state.key);
	};

	// Returns when a page was last checked: when it was last confirmed unchanged, or when its latest snapshot was
	// captured if it has not been confirmed since.
	const checkedAtOf = (state: PageState) => state.confirmedAt ?? state.capturedAt;

	// The states are put in the maps in the order the pages were last checked, oldest first. When two pages have had
	// the same URL, `keysByUrl` ends up with the one that was checked there last, and that is the page `keyForUrl()`
	// returns for the URL.
	const pageDirNames = await readdir(pagesDir);
	const storedStates = await Promise.all(
		pageDirNames.map(async (name): Promise<PageState | undefined> => {
			const pageDir = join(pagesDir, name);
			const state = await readJson<Omit<PageState, 'number'> & { number?: number }>(join(pageDir, 'state.json'));
			if (!state) return undefined;
			// A `state.json` that was written before snapshots were numbered has no number. The latest snapshot then
			// gets the number of snapshots in the directory.
			return Object.assign(state, { number: state.number ?? (await countSnapshots(pageDir)) });
		})
	);
	const statesByLastChecked = storedStates
		.filter((state) => state !== undefined)
		.toSorted((a, b) => checkedAtOf(a).localeCompare(checkedAtOf(b)));
	for (const state of statesByLastChecked) keepStateInMemory(state);

	const saveState = async (state: PageState) => {
		keepStateInMemory(state);
		await writeFile(join(pagesDir, safeFileName(state.key), 'state.json'), toJson(state));
	};

	const sweepPath = join(dir, 'sweep.json');

	return {
		latestSnapshot: async (key) => {
			const state = statesByKey.get(key);
			if (!state) return undefined;
			return {
				number: state.number,
				status: state.status,
				capturedAt: state.capturedAt,
				lastSeenUrl: state.url,
				...(state.hash === undefined ? {} : { hash: state.hash }),
				...(state.location === undefined ? {} : { location: state.location }),
			};
		},

		keyForUrl: async (url) => keysByUrl.get(url),

		putSnapshot: async (snapshot: Snapshot, options) => {
			// Only this process writes to the directory, so the number it has in memory for the page is the number of
			// the latest snapshot in the directory
			if ((statesByKey.get(snapshot.key)?.number ?? 0) >= snapshot.number) {
				throw new Error(`${snapshot.key} already has a snapshot with the number ${snapshot.number}`);
			}

			const pageDir = join(pagesDir, safeFileName(snapshot.key));
			// Not every file system allows a colon in a file name
			const snapshotName = snapshot.capturedAt.replaceAll(':', '-');

			await mkdir(pageDir, { recursive: true });
			await writeFile(join(pageDir, `${snapshotName}.json`), toJson(snapshot));
			if (snapshot.status === 'page') {
				await writeFile(join(pageDir, `${snapshotName}.html`), renderDocument(snapshot, { css }));
			}
			if (options?.gzippedHtml) {
				await writeFile(join(pageDir, `${snapshotName}.raw.html.gz`), options.gzippedHtml);
			}

			await saveState({
				key: snapshot.key,
				url: snapshot.url,
				status: snapshot.status,
				number: snapshot.number,
				capturedAt: snapshot.capturedAt,
				newest: snapshotName,
				...(snapshot.status === 'page' ? { hash: snapshot.hash, title: snapshot.title } : {}),
				...(snapshot.status === 'redirect' ? { location: snapshot.location } : {}),
			});
		},

		confirmUnchanged: async (key, confirmedAt, url) => {
			const state = statesByKey.get(key);
			if (state) await saveState({ ...state, confirmedAt, url });
		},

		getFile: async (id) => readJson<StoredFile>(join(filesDir, `${safeFileName(id)}.json`)),

		putFile: async (file, bytes) => {
			// The bytes are named by their own hash, so a file that has two ids is still stored once
			await writeFile(join(filesDir, file.sha256 + extname(file.name).toLowerCase()), bytes);
			await writeFile(join(filesDir, `${safeFileName(file.id)}.json`), toJson(file));
		},

		listPages: async (): Promise<PageRecord[]> =>
			[...statesByKey.values()].map((state) => ({
				key: state.key,
				status: state.status,
				lastSeenUrl: state.url,
				checkedAt: checkedAtOf(state),
			})),

		getSweepRequestedAt: async () => (await readJson<{ requestedAt: string }>(sweepPath))?.requestedAt,

		setSweepRequestedAt: async (requestedAt) => {
			await writeFile(sweepPath, toJson({ requestedAt }));
		},

		writeIndex: async () => {
			const indexPath = join(dir, 'index.html');
			await writeFile(indexPath, renderIndex([...statesByKey.values()], css));
			return indexPath;
		},
	};
};
