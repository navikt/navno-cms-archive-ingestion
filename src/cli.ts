// Runs the parser and the ingester from the command line. USAGE below says how.
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
	createDirectorySink,
	createIngester,
	createSiteSource,
	fetchSitemapTargets,
	pathFilter,
	targetName,
	type Logger,
	type Outcome,
	type Target,
} from './ingest.ts';
import { parsePage, renderDocument } from './parser.ts';

const USAGE = `Usage:
  node src/cli.ts parse <file or URL> [--url <URL>] [--document]
      Parses one page and prints what the archive would store of it, as JSON.
      --url <URL>     The public URL of the page, for a page that is read from a file. Without it, the URL in the
                      page's og:url meta tag is used.
      --document      Print the archived page as an HTML document, to open in a browser, instead of the JSON.

  node src/cli.ts capture <URL>... [capture options]
      Captures the pages at the URLs. A page that hasn't changed since the last run is not stored again.

  node src/cli.ts sweep <sitemap URL> [--limit <n>] [--include <path>]... [--exclude <path>]... [capture options]
      Captures the pages that a sitemap lists.
      --limit <n>         Capture only n pages, picked evenly from the whole list.
      --include <path>    Only pages at or under this path. Can be given more than once.
      --exclude <path>    No pages at or under this path. Can be given more than once.

  Capture options, for both capture and sweep:
      --out <dir>             The directory to store captures in. Default: captures.
      --no-files              Don't download the files that pages link to.
      --capture-delay <ms>    How long to wait before each capture, in milliseconds. Default: 250.`;

// The options that both `capture` and `sweep` take
type CaptureOptions = { out: string; storeFiles: boolean; captureDelay: number };

// Results go to stdout, and everything else to stderr, so that the results can be piped to a file
const printToStdout = (text: string) => process.stdout.write(`${text}\n`);
const printToStderr = (text: string) => process.stderr.write(`${text}\n`);

const toJson = (value: unknown) => JSON.stringify(value, null, '\t');

// Makes one of the three functions of the ingester's logger. The function prints the message and its details as one
// indented line on stderr.
//
// `logWithPrefix('warning: ')('Could not store a file', { file: 'https://www.nav.no/tall.pdf' })` prints
// `  warning: Could not store a file {"file":"https://www.nav.no/tall.pdf"}`
const logWithPrefix =
	(prefix: string) =>
	(message: string, ...details: unknown[]) =>
		printToStderr(`  ${prefix}${message} ${details.map((detail) => JSON.stringify(detail)).join(' ')}`);

const logger: Logger = { info: logWithPrefix(''), warn: logWithPrefix('warning: '), error: logWithPrefix('error: ') };

// Describes an outcome in a few words, for the progress output. The words are printed after the name of the target,
// as in `/aap: stored (page, 6 files)`.
//
// `{ result: 'stored', status: 'page', filesStored: 6, filesMissing: 0, … }` → `'stored (page, 6 files)'`
// `{ result: 'unchanged', filesStored: 0, filesMissing: 0, … }` → `'unchanged'`
// `{ result: 'skipped', reason: 'moved' }` → `'skipped (moved)'`
const describeOutcome = (outcome: Outcome) => {
	if (outcome.result === 'skipped') return `skipped (${outcome.reason})`;
	if (outcome.result === 'failed') return `failed (${outcome.error})`;

	const details = [
		...(outcome.result === 'stored' ? [outcome.status] : []),
		...(outcome.filesStored > 0 ? [`${outcome.filesStored} file${outcome.filesStored === 1 ? '' : 's'}`] : []),
		...(outcome.filesMissing > 0 ? [`${outcome.filesMissing} missing`] : []),
	];
	return details.length > 0 ? `${outcome.result} (${details.join(', ')})` : outcome.result;
};

// Picks `count` items spread evenly over a list, so that a small sample of a sitemap isn't just the pages it happens
// to list first.
//
// `pickEvenly(['a', 'b', 'c', 'd', 'e', 'f'], 3)` → `['a', 'c', 'e']`
const pickEvenly = <T>(items: T[], count: number): T[] =>
	count >= items.length
		? items
		: Array.from({ length: count }, (_, index) => items[Math.floor((index * items.length) / count)]);

// Reads the value of an option that must be a whole number, such as `--limit 3`.
//
// `wholeNumber('limit', '3', 0)` → `3`
// `wholeNumber('limit', '-1', 0)` throws: `--limit takes a whole number of at least 0, and was given "-1"`
const wholeNumber = (name: string, value: string, min: number): number => {
	const number = Number(value);
	if (!Number.isInteger(number) || number < min) {
		throw new Error(`--${name} takes a whole number of at least ${min}, and was given "${value}"`);
	}
	return number;
};

// Runs `parse <file or URL>`. Reads one page from a file, or fetches it from a URL, and parses it. Prints the parsed
// page as JSON, or with --document as an HTML document.
//
// `node src/cli.ts parse test/fixtures/pages/aap.html` prints `{ "html": "<main><article>…", … }`
const parseCommand = async (fileOrUrl: string, options: { url: string | undefined; document: boolean }) => {
	const isUrl = /^https?:\/\//.test(fileOrUrl);
	const html = isUrl ? await (await fetch(fileOrUrl)).text() : await readFile(fileOrUrl, 'utf8');

	// The public URL of the page is --url when that is given, or else the URL the page was fetched from. A page that
	// was read from a file has its public URL in its `og:url` meta tag.
	const ogUrl = /<meta property="og:url" content="([^"]+)"/.exec(html)?.[1];
	const pageUrl = options.url ?? (isUrl ? fileOrUrl : ogUrl);
	if (!pageUrl) throw new Error('The page has no og:url meta tag. Pass its URL with --url.');

	const page = parsePage(html, { url: pageUrl });
	if (options.document) {
		const css = await readFile(new URL('./archive.css', import.meta.url), 'utf8');
		printToStdout(renderDocument(page, { css }));
	} else {
		printToStdout(toJson(page));
	}
};

// Captures targets from one site into the output directory. Prints one line of progress for each target, and then the
// totals and the path of the index, as JSON. Sets the exit code to 1 if a capture failed. Both `capture` and `sweep`
// call it.
const captureTargets = async (origin: string, targets: Target[], options: CaptureOptions) => {
	const sink = await createDirectorySink({ dir: options.out });
	const ingester = createIngester({
		source: createSiteSource({ origin }),
		sink,
		logger,
		sweepDelay: options.captureDelay,
		...(options.storeFiles ? {} : { shouldStoreFile: () => false }),
		onOutcome: (outcome, target) => printToStderr(`${targetName(target)}: ${describeOutcome(outcome)}`),
	});

	const report = await ingester.sweep(targets, 'manual');
	printToStdout(toJson({ ...report, index: await sink.writeIndex() }));
	if (report.failed > 0) process.exitCode = 1;
};

// Runs `capture <URL>...`. Captures the page at each URL into the output directory.
//
// `node src/cli.ts capture https://www.nav.no/aap https://www.nav.no/dagpenger` captures `/aap` and `/dagpenger`
// from `https://www.nav.no`. All the URLs must have the same origin, because a site source fetches from one origin.
const captureCommand = async (urls: URL[], options: CaptureOptions) => {
	const [first] = urls;
	if (!first) return;
	if (urls.some((url) => url.origin !== first.origin)) throw new Error('All the URLs must be on the same site');

	const targets = urls.map((url) => ({ path: url.pathname + url.search }));
	await captureTargets(first.origin, targets, options);
};

// Runs `sweep <sitemap URL>`. Fetches the sitemap, leaves out the pages that --include and --exclude rule out, picks
// --limit of the rest when a limit is given, and captures those into the output directory.
//
// `node src/cli.ts sweep https://www.nav.no/sitemap.xml --limit 3 --exclude /no/nav-og-samfunn/statistikk` captures
// 3 of the pages in the sitemap that are not under `/no/nav-og-samfunn/statistikk`.
const sweepCommand = async (
	sitemapUrl: string,
	filter: { include: string[] | undefined; exclude: string[] | undefined; limit: number | undefined },
	options: CaptureOptions
) => {
	const isInScope = pathFilter({ include: filter.include, exclude: filter.exclude });
	const targetsInScope = (await fetchSitemapTargets({ url: sitemapUrl })).filter(isInScope);
	const targets = filter.limit === undefined ? targetsInScope : pickEvenly(targetsInScope, filter.limit);

	printToStderr(`${targetsInScope.length} pages listed and in scope, capturing ${targets.length}`);
	await captureTargets(new URL(sitemapUrl).origin, targets, options);
};

try {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		// Gives every boolean option a --no- form. `--no-files` sets `files` to false.
		allowNegative: true,
		options: {
			out: { type: 'string', default: 'captures' },
			url: { type: 'string' },
			document: { type: 'boolean', default: false },
			files: { type: 'boolean', default: true },
			limit: { type: 'string' },
			include: { type: 'string', multiple: true },
			exclude: { type: 'string', multiple: true },
			'capture-delay': { type: 'string', default: '250' },
			help: { type: 'boolean', short: 'h', default: false },
		},
	});
	const [command, ...args] = positionals;

	const captureOptions = (): CaptureOptions => ({
		out: values.out,
		storeFiles: values.files,
		captureDelay: wholeNumber('capture-delay', values['capture-delay'], 0),
	});

	if (values.help || !command) {
		printToStdout(USAGE);
	} else if (command === 'parse' && args[0]) {
		await parseCommand(args[0], { url: values.url, document: values.document });
	} else if (command === 'capture' && args[0]) {
		await captureCommand(
			args.map((arg) => new URL(arg)),
			captureOptions()
		);
	} else if (command === 'sweep' && args[0]) {
		const limit = values.limit === undefined ? undefined : wholeNumber('limit', values.limit, 0);
		await sweepCommand(args[0], { include: values.include, exclude: values.exclude, limit }, captureOptions());
	} else {
		printToStderr(USAGE);
		process.exitCode = 2;
	}
} catch (error) {
	printToStderr(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
