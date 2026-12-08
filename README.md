# navno-cms-archive-ingestion

Captures nav.no pages when they change, and stores them in the CMS archive.

- It gets the events that XP sends when content is published or unpublished, through
  `nav-enonicxp-frontend-revalidator-proxy`, and captures the pages that each event lists.
- Every night at 02:00 it checks every page in the sitemap, and every page it has stored that is no longer in the
  sitemap, to find the changes that no event reported.
- A page is stored again only when its content has changed. What is stored is the content as plain HTML, its text for
  full-text search, the files it links to, and the page as it was served.
- The stored HTML has no styles. The stylesheet for archived pages is `src/archive.css`. On Nais the app stores it in
  the archive each time it starts, and the viewer puts it in the document that it shows a page in.

On Nais it stores in the OpenSearch instance `cms-archive-prototype` and in a bucket. [AGENTS.md](AGENTS.md) explains
how the code is structured and why, and lists what `.nais/config.yml` and `src/main.ts` must have in common.

## Run it locally

`@navikt` packages come from GitHub Packages, so npm has to be logged in to `npm.pkg.github.com`.

```bash
pnpm install
```

```bash
pnpm dev
```

`pnpm dev` runs the app with `.env.development`. It listens on port 3000, and stores what it captures in `./captures`
instead of in OpenSearch and a bucket. Node runs the TypeScript files as they are, so nothing is built.

The app gets events only from a revalidator proxy that has accepted its heartbeat. To try that, start
`nav-enonicxp-frontend-revalidator-proxy` on this machine (it listens on port 3002) with `SERVICE_SECRET=dummyToken` and
`NO_VALKEY=true`, and send it an event the way XP does:

```bash
curl -X POST http://localhost:3002/revalidator-proxy -H 'secret: dummyToken' -H 'eventid: test-1' -H 'content-type: application/json' -d '{"paths":["/aap"]}'
```

Five seconds later, `captures/pages/` has a snapshot of https://www.nav.no/aap. Without a proxy, the app logs a warning
once a minute, and `/internal/ready` answers 503.

| Command           | What it does                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `pnpm test`       | Runs the tests. They take about a second and call no other machine.                           |
| `pnpm lint`       | Runs `oxfmt --check`, oxlint and `tsc --noEmit`.                                              |
| `pnpm format`     | Formats the files with oxfmt.                                                                 |
| `pnpm cli`        | Runs the parser or the ingester from the command line. See the end.                           |
| `pnpm dev:ingest` | Captures the ten pages in `dev-pages.txt` into `captures/dev`, for working on the stylesheet. |
| `pnpm replay`     | Stores the history that XP has in the archive, once. See "Replay the history in XP".          |

lefthook sets up the git hooks when `pnpm install` runs: staged files are linted and formatted before a commit, and the
tests run before a push.

## Work on the stylesheet

```bash
pnpm dev:ingest
```

It captures the ten pages that are listed in `dev-pages.txt` from www.nav.no, which takes about two seconds, and writes
them to `captures/dev`. Open `captures/dev/index.html` in a browser, and follow the links to the pages. Each page is
an HTML file with `src/archive.css` in it.

The stylesheet is written into each file when the page is captured. After a change to `src/archive.css`, run the
command again: it empties `captures/dev` and captures the pages again, with the stylesheet as it is then. It doesn't
download the files that the pages link to.

To try the stylesheet on another page, add its URL to `dev-pages.txt`.

## Deploy

- **Dev:** run the workflow "Deploy to dev".
- **Prod:** run the workflow "Deploy to prod". It also deploys the alerts in `.nais/alerts.yml`.
- **The replay, in dev:** run the workflow "Run a replay in dev". The deploy starts a run of the replay. See
  "Replay the history in XP".

Before the first deploy to an environment:

1. `nav-enonicxp-frontend-revalidator-proxy` has to allow this app in its `accessPolicy`, under both `inbound` and
   `outbound`. Until it does, no heartbeat from this app is accepted, the pod never becomes ready, and the deploy
   doesn't complete.
2. In dev, `nav-enonicxp-frontend` has to allow this app under `accessPolicy.inbound`, because the pages are fetched
   from the frontend inside the cluster there. Before the replay is deployed, it has to allow the replay job,
   `navno-cms-archive-replay`, as well.
3. The names of the buckets in `.nais/vars-dev.yml` and `.nais/vars-prod.yml` have to be free. The name of a bucket is
   unique in all of Google Cloud.

Until the first full sweep, at 02:00, the archive has only the pages that events have listed. To start a full sweep
before that, send the pod a wipe-all event:
`GET /invalidate/wipe-all` on port 3000 with the secret in the `secret` header.

## Parse a page

```ts
import { parsePage } from 'navno-cms-archive-ingestion/parser';

const response = await fetch('https://www.nav.no/aap');
const page = parsePage(await response.text(), { url: 'https://www.nav.no/aap' });

page.html; // '<main><article><header><p>Pengestøtte</p><h1>Arbeidsavklarings­penger (AAP)</h1></header><p>Sikrer deg…'
page.text; // 'Pengestøtte\nArbeidsavklaringspenger (AAP)\nSikrer deg inntekt i perioder du har behov for hjelp…'
page.hash; // '1:…', which stays the same until the content of the page changes
page.meta; // { contentId: 'baf59cae-6de9-48fb-b8fb-4d873a275112', layer: 'no', type: 'no.nav.navno:content-page-with-sidemenus', … }
page.media; // [{ kind: 'video', label: 'Hva er AAP?' }]
page.files; // the PDFs and spreadsheets that the page links to
```

## Render a parsed page as an HTML document

```ts
import { readFile } from 'node:fs/promises';
import { renderDocument } from 'navno-cms-archive-ingestion/parser';

const css = await readFile(new URL(import.meta.resolve('navno-cms-archive-ingestion/archive.css')), 'utf8');

// The accordions of the page are closed in the document. They are still printed with their content.
const document = renderDocument(page, { css });

// The same document with every accordion open
const expanded = renderDocument(page, { css, details: 'open' });
```

## Capture pages

```ts
import { createDirectorySink, createIngester, createSiteSource, fetchSitemapTargets } from 'navno-cms-archive-ingestion/ingest';

const ingester = createIngester({
	source: createSiteSource({ origin: 'https://www.nav.no' }),
	sink: await createDirectorySink({ dir: 'captures' }),
	listAllTargets: () => fetchSitemapTargets({ url: 'https://www.nav.no/sitemap.xml' }),
});

await ingester.capture({ path: '/aap' });
// { result: 'stored', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', status: 'page', filesStored: 0, filesMissing: 0 }

await ingester.capture({ path: '/aap' });
// { result: 'unchanged', key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no', filesStored: 0, filesMissing: 0 }
```

## Handle events, and sweep

`src/main.ts` and `src/app.ts` do this in the app.

```ts
// The revalidator proxy sends this request to every pod that sends it a heartbeat:
// POST /invalidate, with { paths } in the body and an eventid header
await ingester.captureInvalidated({ paths: body.paths, eventId: headers.eventid });

// GET /invalidate/wipe-all: starts a full sweep
await ingester.captureAllTargets({ eventId: headers.eventid });

// Every night: a full sweep of the pages that `listAllTargets` returns, and of the pages that are no longer listed
await ingester.requestFullSweep();

// When the process starts: continues the full sweep that the process before it had not finished
await ingester.resumeFullSweep();
```

## Store in OpenSearch and a bucket

```ts
import { createBucket, createIngester, createOpenSearchSink } from 'navno-cms-archive-ingestion/ingest';

const sink = await createOpenSearchSink({
	url: process.env.OPEN_SEARCH_URI,
	username: process.env.OPEN_SEARCH_USERNAME,
	password: process.env.OPEN_SEARCH_PASSWORD,
	bucket: createBucket({ name: 'navno-cms-archive-ingestion-prod' }),
});

const ingester = createIngester({ source, sink });
```

`createOpenSearchSink()` makes the indices if they don't exist, and stores `src/archive.css` as the document
`stylesheet` in the index `ingestion-state-v1`. The viewer reads the stylesheet from there.

Each object in the bucket is named by the SHA-256 of its bytes. To find what an object is, search OpenSearch: a file
by `sha256` in `ingestion-files-v1`, and a page by `rawHtmlObject` in `ingestion-snapshots-v1`. This lists the
snapshots of the pages that link to a file:

```bash
curl -s -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" "$OPEN_SEARCH_URI/ingestion-snapshots-v1/_search" \
	-H 'content-type: application/json' \
	-d '{"size":1000,"_source":["key","number","url","capturedAt"],"query":{"term":{"files.id":"02d00685-1f90-4623-9b6a-192a4734b633:f6766cb12a3d0552450541229330da64b9b1c67d"}}}'
```

Three fields of `ingestion-snapshots-v1` are indexed for the viewer. Each line here is the `-d` of a search like the
one above:

```json
{"query":{"multi_match":{"query":"dagpenger","fields":["title.norwegian","text.norwegian"]}}}
{"query":{"term":{"version.id":"f1022c4c-f478-4224-a25a-f1030ad7c091"}}}
{"query":{"bool":{"should":[{"term":{"links.href":"https://www.nav.no/aap"}},{"prefix":{"links.href":"https://www.nav.no/aap#"}},{"prefix":{"links.href":"https://www.nav.no/aap?"}}]}}}
```

- `title.norwegian` and `text.norwegian` have the title and the text without the endings of Norwegian words. The first
  search also finds a page that has `dagpengene`. `title` and `text` themselves find the exact word.
- `version.id` is the id of the version in XP that a snapshot was rendered from. Every `page` snapshot from the replay
  has one. A snapshot that the app stores has none, because the app fetches the page from the site.
- `links.href` is the URL of each link in a page, with its query string and its fragment. The third search finds the
  snapshots that link to `https://www.nav.no/aap`, also to a place on that page, such as `https://www.nav.no/aap#sok`.

An index that was made before 2026-12-04 doesn't have the three fields. [AGENTS.md](AGENTS.md) shows how to add a field
to an index that exists.

Without OpenSearch, `gcloud storage objects describe gs://navno-cms-archive-ingestion-prod/<name>` shows the custom
metadata of an object: the key, the URL and the time of the snapshot for a page, and the id and the URL of the file for
a file.

## Exclude part of the site, or store it in another archive

```ts
import { createIngester, pathFilter } from 'navno-cms-archive-ingestion/ingest';

const STATISTICS = ['/no/nav-og-samfunn/statistikk'];

const core = createIngester({ source, sink, scope: { includeTarget: pathFilter({ exclude: STATISTICS }) } });
const statistics = createIngester({
	source,
	sink: statisticsSink,
	scope: { includeTarget: pathFilter({ include: STATISTICS }) },
});

const withoutPressReleases = createIngester({
	source,
	sink,
	scope: { includePage: (page) => page.meta.articleType !== 'pressRelease' },
});
```

## Capture a version from XP

```ts
import { createIngester, createXpSource } from 'navno-cms-archive-ingestion/ingest';

const source = createXpSource({
	origin: 'https://www.nav.no',
	renderUrl: 'http://nav-enonicxp-frontend/render-from-props',
	secret,
});

await createIngester({ source, sink }).capturePublished({ id, locale: 'no', versionId });
```

## Replay the history in XP

`pnpm replay` goes through the versions that XP has of every page, oldest first, and stores a snapshot for each time a
page changed. It is run once, on an empty archive, before the app is started. The snapshots get the time the page
started to look like that, and the cause `replay`. A version that was saved on a Monday and published on the Tuesday
gets the Tuesday, and a version that was scheduled gets the time it was scheduled for. A version that was scheduled and
never published is left out. [AGENTS.md](AGENTS.md) has the rules and every setting, under "The replay".

```bash
SERVICE_SECRET=$(nais secret get nav-enonicxp-dev1 --environment dev-gcp --team navno --with-values --reason "replay test in dev" --output json | jq -r '.data[] | select(.key == "SERVICE_SECRET").value // empty') XP_ORIGIN=https://www.dev.nav.no RENDER_URL=https://www.intern.dev.nav.no/render-from-props PUBLIC_ORIGIN=https://www.ekstern.dev.nav.no ARCHIVE_DIR=captures/replay-dev REPLAY_MAX_PAGES=5 pnpm replay
```

This replays the first five pages that XP in dev lists into the directory `captures/replay-dev`, and writes
`captures/replay-dev/index.html`: a table of the pages, with a link to the latest snapshot of each. To start over,
remove the directory. It runs on a machine on naisdevice: XP's services and the frontend's `/render-from-props` both
answer there, and both check only the secret. XP has to run the branch `fix-attachment-replay` of nav-enonicxp, which
has `archive-replay-support` in it and sends the time of the commit of each version (`committedTime`). The replay
stops a page when XP lists a version without that time, so against an XP without the change it stops after the first
10 pages. Each answer without the times is logged as a warning, `XP listed versions without the time of their commit`.

Before the first page, the replay lists all the content of the layer in XP. That took 3 to 5 minutes for the `no` layer
in dev, with or without `REPLAY_MAX_PAGES`. It logs `Listing the content of a layer in XP` after each answer from XP in
that time.

A page that takes longer than a minute logs `Replaying a page` once a minute, with the version it is on and how many
versions it has. An office page with 3000 versions took six hours in dev.

The replay stops at SIGTERM or Ctrl-C. It starts no new page, and each page that is being replayed stops after the
render it is on. The run then ends as a run that stopped does: it logs `Replay ended` with the reason as `stopped`,
stores the last line of its audit, and exits with code 1. A later run continues each page after its latest snapshot.
While the run lists the content in XP, it stops after the answer it waits for, and logs `Replay failed` with the
reason. If the replay has not stopped 150 seconds after the signal, it logs that and exits. A second Ctrl-C ends it at
once.

A run also stores an audit: a line for each page that it is done with, and a line for everything that it left out, with
the reason. "Read the audit of a replay" below shows where the audit is, and how to read it.

The first part of the command reads the secret with the [`nais` CLI](https://doc.nais.io/services/secrets/how-to/get-platform-secret/),
into a variable that only this command gets, so the secret is not shown. `nav-enonicxp-dev1` is the Nais secret that XP
and the frontend in dev share. Nais records that its values were read, with the reason. If the secret can't be read,
the replay stops before it sends a request, with `Invalid environment variables`.

Without `ARCHIVE_DIR`, the replay stores in OpenSearch and the bucket, with the same variables as the app. That has to
run in a pod on Nais, because the bucket is written to as the service account of the pod. On Nais, the replay is the
Naisjob in `.nais/replay.yml`:

1. Run the workflow "Run a replay in dev". The deploy starts a full run: every page of every layer, eight pages at a
   time. It stores in a test archive of its own: the indices whose names start with `replay-test-`, and the bucket
   `navno-cms-archive-replay-test-dev`. The audit of the run is in the index `replay-test-ingestion-replay-audit-v1`:
   see "Read the audit of a replay".
   For a short run, set `REPLAY_MAX_PAGES` in `.nais/replay.yml` first.
2. For the next run, open the job `navno-cms-archive-replay` in Nais Console. Change the settings with "Set environment
   variables", such as `REPLAY_MAX_PAGES` or `REPLAY_CONCURRENCY`, and start the run with "Trigger run". The settings
   are kept until the next deploy. Leave `REPLAY_INDEX_PREFIX` as it is, so that the run stays in the test archive.

Start one run at a time: neither a deploy nor "Trigger run" waits for a run that is going. The job can't store in the
app's archive. [AGENTS.md](AGENTS.md) explains both, under "The replay on Nais".

## Read the audit of a replay

A run of the replay stores an audit: a line for each page that it is done with, and a line for everything that it left
out, with the reason. It is the record of what the archive lacks. The log of a run is something else. It has a
`Page replayed` line for each page, with the number of the page and the number of pages, so it shows how far a run has
come, and it is not stored with the archive. [AGENTS.md](AGENTS.md) has what the lines of the audit mean, under "The
audit of the replay", and the comment at the top of `src/replay/audit.ts` has a table of every `what` and `reason`.

For a run into a directory, the audit is the file `replay-audit.jsonl` in that directory, with one JSON object on each
line. The lines of a run come after the lines of the runs before it. These are the lines of a run of two pages against
the fake XP that the tests use. One version of `/dagpenger` was not a page, a file that the page links to could not be
stored, and XP failed for `/aap`:

```json
{"kind":"run-started","settings":{"publicOrigin":"https://www.nav.no","defaultLocale":"no","followSharedContent":true,"skipFailedRenders":false,"concurrency":1,"maxFailuresInARow":10},"run":"2026-12-03T14:22:00.405Z","at":"2026-12-03T14:22:00.406Z"}
{"kind":"left-out","key":"aaaaaaaa-0000-4000-8000-000000000001:no","path":"/dagpenger","what":"version","reason":"not-a-page","version":"v1","asOf":"2026-01-01T00:00:00.000Z","run":"2026-12-03T14:22:00.405Z","at":"2026-12-03T14:22:00.420Z"}
{"kind":"left-out","key":"aaaaaaaa-0000-4000-8000-000000000001:no","path":"/dagpenger","what":"file","reason":"not-stored","version":"v2","asOf":"2026-02-01T00:00:00.000Z","url":"https://www.nav.no/_/attachment/download/dddddddd-0000-4000-8000-000000000001:2c4c1cec3e0101874ad39b249d24399f2df128d3/tall.pdf","detail":"The link has the fingerprint 2c4c1cec3e0101874ad39b249d24399f2df128d3, and the version of the file from 2025-12-01T00:00:00.000Z has 96de49fcfed93816c4d4f19cd8c2c56c099b1abf","run":"2026-12-03T14:22:00.405Z","at":"2026-12-03T14:22:00.425Z"}
{"kind":"page","key":"aaaaaaaa-0000-4000-8000-000000000001:no","path":"/dagpenger","outcome":"replayed","versions":2,"renders":1,"stored":1,"unchanged":0,"skipped":1,"leftOut":2,"filesStored":0,"filesMissing":1,"run":"2026-12-03T14:22:00.405Z","at":"2026-12-03T14:22:00.426Z"}
{"kind":"page","key":"aaaaaaaa-0000-4000-8000-000000000002:no","path":"/aap","outcome":"stopped","versions":0,"renders":0,"stored":0,"unchanged":0,"skipped":0,"leftOut":0,"filesStored":0,"filesMissing":0,"detail":"XP's content service answered 500 for aaaaaaaa-0000-4000-8000-000000000002:no: Fake failure","run":"2026-12-03T14:22:00.405Z","at":"2026-12-03T14:22:00.426Z"}
{"kind":"run-ended","pages":2,"replayed":1,"alreadyReplayed":0,"failed":1,"versions":2,"renders":1,"stored":1,"unchanged":0,"skipped":1,"leftOut":2,"filesStored":0,"filesMissing":1,"notStarted":0,"run":"2026-12-03T14:22:00.405Z","at":"2026-12-03T14:22:00.426Z"}
```

`jq` reads the file. The first command prints everything that was left out, and the second prints the pages whose
replay stopped:

```bash
jq -c 'select(.kind == "left-out")' captures/replay-dev/replay-audit.jsonl
```

```bash
jq -c 'select(.kind == "page" and .outcome == "stopped")' captures/replay-dev/replay-audit.jsonl
```

For a run on Nais, the audit is in OpenSearch. Each line is a document in the index
`replay-test-ingestion-replay-audit-v1`, in the instance `cms-archive-prototype`, and has the same fields as a line in
the file. The index has the lines of every run that has stored in it. These fields can be searched on: `kind`, `run`,
`at`, `key`, `path`, `outcome`, `what`, `reason`, `version`, `asOf`, `url`, `content` and `leftOut`.

The commands below run on a machine on naisdevice that has the `nais` CLI and `jq`. The first one makes a user in
OpenSearch that can read for a day, and sets its host, its port, its username and its password as variables in the
shell. The other commands use those variables, so they have to run in the same shell. The Nais documentation describes
the command under
[temporary credentials](https://doc.nav.cloud.nais.io/persistence/opensearch/how-to/temporary-credentials/):

```bash
eval "$(nais opensearch credentials cms-archive-prototype --team navno --environment dev-gcp --permission READ --ttl 1d)"
```

This counts the lines: the pages with each outcome, and the lines for each thing that was left out and each reason. It
counts every line in the index, however many there are:

```bash
curl -s -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" -H 'content-type: application/json' "https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT/replay-test-ingestion-replay-audit-v1/_search?size=0" -d '{"aggs":{"pages":{"terms":{"field":"outcome"}},"leftOut":{"terms":{"field":"what"},"aggs":{"reason":{"terms":{"field":"reason"}}}}}}' | jq -c '{pages: ([.aggregations.pages.buckets[] | {(.key): .doc_count}] | add), leftOut: ([.aggregations.leftOut.buckets[] | {(.key): ([.reason.buckets[] | {(.key): .doc_count}] | add)}] | add)}'
```

It prints one object. `pages` has the number of pages for each `outcome`. `leftOut` has the number of lines for each
`what`, and under it for each `reason`. Every line has the time its run started, as `run`. To count the lines of one
run only, add a query with that time before `"aggs"`, such as
`"query":{"term":{"run":"2026-12-03T14:22:00.405Z"}},`.

This prints the 20 lines that were stored last, newest first. While a run is going, it shows what the run left out a
moment ago, and the pages it has just finished:

```bash
curl -s -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" -H 'content-type: application/json' "https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT/replay-test-ingestion-replay-audit-v1/_search" -d '{"size":20,"sort":[{"at":"desc"}]}' | jq -c '.hits.hits[]._source'
```

This prints the lines with one reason: here what XP could not return, because the next version of the page was saved
by then. Write another reason to read the lines for it, or `what`, `outcome`, `key` or `path` instead of `reason` to
search on another field:

```bash
curl -s -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" -H 'content-type: application/json' "https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT/replay-test-ingestion-replay-audit-v1/_search" -d '{"size":100,"sort":[{"at":"desc"}],"query":{"term":{"reason":"next-version-saved"}}}' | jq -c '.hits.hits[]._source'
```

This prints the pages whose replay stopped, each with the reason as `detail`. A later run goes through those pages
again:

```bash
curl -s -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" -H 'content-type: application/json' "https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT/replay-test-ingestion-replay-audit-v1/_search" -d '{"size":100,"sort":[{"at":"desc"}],"query":{"term":{"outcome":"stopped"}}}' | jq -c '.hits.hits[]._source'
```

This prints the first and the last line of each run, newest first. The first line of a run has its settings, and the
last has its totals. A run with a first line and no last line is still going, or was killed:

```bash
curl -s -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" -H 'content-type: application/json' "https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT/replay-test-ingestion-replay-audit-v1/_search" -d '{"size":20,"sort":[{"at":"desc"}],"query":{"terms":{"kind":["run-started","run-ended"]}}}' | jq -c '.hits.hits[]._source'
```

A search returns as many lines as its `size`, and OpenSearch allows at most 10 000 in one search. A run with another
`REPLAY_INDEX_PREFIX` has its audit in the index with that prefix, and a run without one in `ingestion-replay-audit-v1`.

## Download the logs for a run

1. `nais login`
2. kubectx (set `dev-gcp`)
3. kubens (set `navno`)
4. `kubectl get jobs`
5. `kubectl logs job/navno-cms-archive-replay-<RUN_NUMBER> --timestamps > my-replay.log`

## Download the audit log for a run

1. Get credentials

```bash
   eval "$(nais opensearch credentials cms-archive-prototype --team navno --environment dev-gcp --permission READ --ttl 1d)"
   OS="https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT"
   AUTH="$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD"
   INDEX=replay-test-ingestion-replay-audit-v1
```

2. (Optional) Find the run you want if there have been multiple

```bash
   curl -s -u "$AUTH" -H 'content-type: application/json' "$OS/$INDEX/_search" \
     -d '{"size":50,"sort":[{"run":"desc"}],"query":{"term":{"kind":"run-started"}}}' \
     | jq -c '.hits.hits[]._source | {run, settings}'
```

3. Export:

```bash
   # or one run only:
   # QUERY='{"term":{"run":"2026-12-04T06:00:00.000Z"}}'
   QUERY='{"match_all":{}}'

   page=$(curl -sS -u "$AUTH" -H 'content-type: application/json' "$OS/$INDEX/_search?scroll=2m" \
     -d "{\"size\":5000,\"sort\":[\"_doc\"],\"query\":$QUERY}")
   : > replay-audit.jsonl
   while true; do
     jq -e '.hits' >/dev/null <<<"$page" || { echo "OpenSearch: $page" >&2; break; }
     [ "$(jq '.hits.hits | length' <<<"$page")" -gt 0 ] || break
     jq -c '.hits.hits[]._source' <<<"$page" >> replay-audit.jsonl
     page=$(curl -sS -u "$AUTH" -H 'content-type: application/json' "$OS/_search/scroll" \
       -d "{\"scroll\":\"2m\",\"scroll_id\":$(jq '._scroll_id' <<<"$page")}")
   done
   curl -s -u "$AUTH" -X DELETE "$OS/_search/scroll/_all" >/dev/null

   jq -s -c 'sort_by(.at)[]' replay-audit.jsonl > replay-audit.sorted.jsonl
```

4. (Optional) Check that every line is there:

```bash
   wc -l < replay-audit.jsonl
   curl -s -u "$AUTH" -H 'content-type: application/json' "$OS/$INDEX/_count" -d "{\"query\":$QUERY}" | jq .count
```

5. Look at logs

```bash
   jq -c 'select(.kind == "left-out")' replay-audit.sorted.jsonl
```

## Delete the archive in dev

This deletes every index of an archive in dev, so that the next run starts on an empty archive. Every snapshot, page,
file record and line of the audit in those indices is deleted, and can't be restored. There is no such command for prod
here.

Dev has two archives, both in the OpenSearch instance `cms-archive-prototype`:

| Archive                   | Indices                                                                                                                                                                             | Bucket                              |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| The app's                 | `ingestion-pages-v1`, `ingestion-snapshots-v1`, `ingestion-files-v1`, `ingestion-state-v1`                                                                                          | `navno-cms-archive-ingestion-dev`   |
| The replay's test archive | `replay-test-ingestion-pages-v1`, `replay-test-ingestion-snapshots-v1`, `replay-test-ingestion-files-v1`, `replay-test-ingestion-state-v1`, `replay-test-ingestion-replay-audit-v1` | `navno-cms-archive-replay-test-dev` |

The commands run on a machine on naisdevice that has the `nais` CLI, `kubectl` with the context `dev-gcp`, and `jq`.

1. Stop everything that writes to the indices. The app and the replay make their indices, with their fields, only when
   they start. OpenSearch makes an index when a document is written to an index that doesn't exist, with fields that it
   guesses from the document. A pod that writes after the indices are deleted therefore leaves an index without fields
   such as `text.norwegian` and `version.id`, and the app doesn't correct it when it starts, because the index exists.
   This stops the app, and the run of the replay if one is going:

   ```bash
   kubectl scale deployment navno-cms-archive-ingestion --namespace navno --context dev-gcp --replicas 0
   kubectl delete pods --namespace navno --context dev-gcp --selector app=navno-cms-archive-replay
   ```

   A pod of the app that is stopped goes on capturing for up to 180 seconds, and a run of the replay for up to 150
   seconds. Wait until this lists no pods:

   ```bash
   kubectl get pods --namespace navno --context dev-gcp --selector 'app in (navno-cms-archive-ingestion, navno-cms-archive-replay)'
   ```

2. Get a user in OpenSearch that can delete indices. That takes the access level `ADMIN`. The app and the job have
   `readwrite`. The command sets the host, the port, the username and the password as variables in the shell, and the
   commands after it have to run in the same shell:

   ```bash
   eval "$(nais opensearch credentials cms-archive-prototype --team navno --environment dev-gcp --permission ADMIN --ttl 1d)"
   ```

3. List the indices, to see what is there before anything is deleted:

   ```bash
   curl -s -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" "https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT/_cat/indices/*ingestion-*?v&s=index"
   ```

4. Delete the indices of one archive. The names are written out, and not matched with `*`, so that no other index is
   deleted. `ignore_unavailable=true` deletes the others when one of them doesn't exist. This deletes the replay's test
   archive:

   ```bash
   curl -sS -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" -X DELETE -w '\nHTTP %{http_code}\n' "https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT/replay-test-ingestion-pages-v1,replay-test-ingestion-snapshots-v1,replay-test-ingestion-files-v1,replay-test-ingestion-state-v1,replay-test-ingestion-replay-audit-v1?ignore_unavailable=true"
   ```

   This deletes the app's archive, and the audit of a run of the replay that had no `REPLAY_INDEX_PREFIX`:

   ```bash
   curl -sS -u "$OPEN_SEARCH_USERNAME:$OPEN_SEARCH_PASSWORD" -X DELETE -w '\nHTTP %{http_code}\n' "https://$OPEN_SEARCH_HOST:$OPEN_SEARCH_PORT/ingestion-pages-v1,ingestion-snapshots-v1,ingestion-files-v1,ingestion-state-v1,ingestion-replay-audit-v1?ignore_unavailable=true"
   ```

   OpenSearch answers `{"acknowledged":true}` and `HTTP 200`. `-sS` prints an error from curl itself, and the last line
   has the status of the answer: `HTTP 403` when the user is not `ADMIN`, and `HTTP 401` when the user is not in
   OpenSearch yet, which can take a minute after step 2. Run the command in step 3 again: the indices that were deleted
   are not in the list.

5. Start the app again. When it starts, it makes its four indices and stores the stylesheet in `ingestion-state-v1`.
   The archive has no pages until a paths event arrives, or until the nightly full sweep at 02:00 stores the first
   snapshot of every page:

   ```bash
   kubectl scale deployment navno-cms-archive-ingestion --namespace navno --context dev-gcp --replicas 1
   ```

   The next deploy starts it as well. The replay makes the indices of its test archive when its next run starts: see
   "Replay the history in XP".

The bucket can stay as it is. Each object is named by the SHA-256 of its bytes, and a run that stores the same bytes
again finds the object there. An object that is kept has the description from the archive that was deleted, because an
object is never uploaded again. To empty the bucket as well, while the app and the job are stopped:

```bash
gcloud storage rm "gs://navno-cms-archive-replay-test-dev/**"
```

The app's bucket is `navno-cms-archive-ingestion-dev`.

## Run it from the command line

```console
$ node src/cli.ts capture https://www.nav.no/aap https://www.nav.no/no/nav-og-samfunn/statistikk/arbeidssokere-og-stillinger-statistikk/relatert-informasjon/stonader-til-arbeidssokere45
/aap: stored (page)
/no/nav-og-samfunn/statistikk/arbeidssokere-og-stillinger-statistikk/relatert-informasjon/stonader-til-arbeidssokere45: stored (page, 6 files)
{
	"stored": 2,
	"unchanged": 0,
	"skipped": 0,
	"failed": 0,
	"filesStored": 6,
	"filesMissing": 0,
	"index": "captures/index.html"
}

$ node src/cli.ts capture https://www.nav.no/aap https://www.nav.no/no/nav-og-samfunn/statistikk/arbeidssokere-og-stillinger-statistikk/relatert-informasjon/stonader-til-arbeidssokere45
/aap: unchanged
/no/nav-og-samfunn/statistikk/arbeidssokere-og-stillinger-statistikk/relatert-informasjon/stonader-til-arbeidssokere45: unchanged
{
	"stored": 0,
	"unchanged": 2,
	"skipped": 0,
	"failed": 0,
	"filesStored": 0,
	"filesMissing": 0,
	"index": "captures/index.html"
}

$ node src/cli.ts sweep https://www.nav.no/sitemap.xml --limit 3 --exclude /no/nav-og-samfunn/statistikk
3097 pages listed and in scope, capturing 3
/start/soknad-aap: stored (page)
/nav.no-ressurser/filer/statistikk-og-analyse/pensjon/2020-1kv-antall-mottakere-av-supplerende-stonad.alder-og-kjonn.mars-2010-2020: stored (page)
/arbeidsgiver/psykiske-helseproblemer: stored (page)
{
	"stored": 3,
	"unchanged": 0,
	"skipped": 0,
	"failed": 0,
	"filesStored": 0,
	"filesMissing": 0,
	"index": "captures/index.html"
}

$ ls captures
files/
index.html
pages/

$ node src/cli.ts parse test/fixtures/pages/statistikk-arkiv.html --document > arkiv.html
```
