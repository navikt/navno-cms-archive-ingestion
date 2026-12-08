# AGENTS.md

This file has the rules for changing navno-cms-archive-ingestion, and the reason for each rule. [README.md](README.md)
shows how the app is run and how its parts are used.

The app captures nav.no pages when they change, and stores them in the CMS archive. It gets the events that XP sends
when content is published, fetches the pages that the events list, parses each page into the form the archive stores,
and stores a snapshot when the content has changed. Every night it checks every page, to find the changes that no event
reported.

The code was moved here from `xp-ingest` in navno-cms-archive on 2026-11-28. The viewer of the archive is `xp-archive`
in that repository. It doesn't read what this app stores yet.

## Commands

| Command           | What it does                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| `pnpm test`       | Runs `node --test` on every `test/**/*.test.ts`. It takes about a second and makes no requests to other machines. |
| `pnpm lint`       | Runs `oxfmt --check`, oxlint and `tsc --noEmit`. Run it before you call a change done.                            |
| `pnpm format`     | Formats the files with oxfmt, including Markdown and CSS.                                                         |
| `pnpm dev`        | Runs the app with `.env.development`. It stores in `./captures`, and restarts when a file changes.                |
| `pnpm start`      | Runs `node src/main.ts`, as the image does. The environment must have the variables in `src/env.ts`.              |
| `pnpm cli`        | Runs `node src/cli.ts`, which runs the parser and the ingester against the public site.                           |
| `pnpm dev:ingest` | Empties `captures/dev` and captures the pages in `dev-pages.txt` into it, for working on `src/archive.css`.       |
| `pnpm replay`     | Runs `node src/replay/run.ts`, which stores the history that XP has in the archive, once. See "The replay".       |

## Requirements

The app has to meet these requirements:

- The full text of a page can be searched.
- Each change is captured when it happens, not only in a nightly run. A change to a fragment changes many pages, and
  those pages get no new version of their own in XP. They are captured too.
- Images and videos are not stored. Each one is replaced by a placeholder that shows where it was.
- The styling that the frontend gives a page is not stored. One stylesheet, `src/archive.css`, styles every archived
  page.
- Every data file that a page links to, such as a PDF or a spreadsheet, is stored.
- Press releases and statistics can be included, excluded, or stored in another archive, without a change to the
  parser or the ingester.

## Structure

The code has three parts. Each part only imports the parts above it in this list:

- The parser (`src/parser.ts` and `src/parser/`) parses a page and does nothing else. It makes no network requests,
  reads nothing from the environment, and stores nothing between calls.
- The ingester (`src/ingest.ts` and `src/ingest/`) fetches pages, compares them with the latest snapshot, and stores
  them. It reads nothing from the environment either: everything it uses is passed in as an option.
- The app (`src/main.ts` and the files next to it) reads the environment, makes the ingester, receives the events over
  HTTP, sends the heartbeat, and starts the nightly full sweep.

`src/parser.ts` and `src/ingest.ts` list what the parser and the ingester offer to other code. The app and the tests
import from those two files, and not from the files in `src/parser/` and `src/ingest/`. `package.json` has the two
files and the stylesheet in `exports`, as `navno-cms-archive-ingestion/parser`, `navno-cms-archive-ingestion/ingest`
and `navno-cms-archive-ingestion/archive.css`.

A fourth part, the replay (`src/replay/`), is not part of the app. It is run once, to store the history that XP has in
an empty archive before the app is started. It imports only `src/parser.ts` and `src/ingest.ts`: nothing of the app, and
nothing from inside `src/parser/` and `src/ingest/`. The section "The replay" has its rules.

The app is in `src/`:

- `main.ts`: what the image runs. Makes the sink and the ingester from the environment, starts the heartbeat, the
  server and the nightly full sweep, and stops them in order when the process gets SIGTERM.
- `app.ts`: `createApp()`. The HTTP routes: the two kinds of event from the revalidator proxy, and `/internal` for
  Nais.
- `env.ts`: `parseEnv()` and `env`. The environment variables, checked with zod when the app starts.
- `heartbeat.ts`: `startHeartbeat()`. Sends a heartbeat to the revalidator proxy every 5 seconds.
- `schedule.ts`: `everyNight()`. Runs a job at 02:00 Norwegian time, with croner.
- `metrics.ts`: the Prometheus metrics, and the functions that count.

The parser is in `src/parser/`:

- `parsePage.ts`: `parsePage()`. Finds the content root, converts it with the files below, and returns the `ParsedPage`
  with its `diagnostics`.
- `content.ts`: `readContent()`. Converts the content of the page to an archive tree, and lists the links, files and
  media in it.
- `rules.ts`: the lists of tag names and attributes that decide what happens to each element, such as `KEPT_TAGS` and
  `DROPPED_TAGS`. The file starts with a table of what happens to each kind of element.
- `elements.ts`: `keepElement()`, `unwrapElement()`, `unwrapInline()`, `unwrapBlock()` and `wrapInlineInParagraphs()`.
  They build the elements of the archive tree, and correct how block and inline content are nested in them: loose text
  next to a block is wrapped in `<p>`, and a paragraph or a heading contains no blocks.
- `whitespace.ts`: `normalizeWhitespace()`. Normalizes the whitespace in the inline content of one block to what a
  browser would show.
- `headingLevels.ts`: `createHeadingLevelTracker()`. Decides the heading level of accordion titles.
- `archiveTree.ts`: the types `ArchiveNode`, `ArchiveElement` and `Attributes`, and `toHtml()`, which writes a tree out
  as HTML with `@itsy/html`.
- `text.ts`: `toText()`, which gives the plain text for full-text search, `toLineOfText()`, which gives the text of a
  link or a title, `headingsOf()` and `normalizeText()`.
- `hash.ts`: `hashOf()` and `HASH_VERSION`. Makes the content hash.
- `pageInfo.ts`: `readPageInfo()`. Reads the title, the language, the meta tags and the metadata in `__NEXT_DATA__`.
- `urls.ts`: functions that tell what a URL points to, such as `linkKindOf()` for the kind of a link and
  `isEditorialImage()` for an image that is content. It also has `stableUrlKey()`, which the content hash uses, and
  `DATA_FILE_EXTENSIONS`.
- `dom.ts`: functions for reading the tree that parse5 makes of a page.
- `document.ts`: `renderDocument()`. Wraps an archived page in a complete HTML document, with its accordions open or
  closed.

The ingester is in `src/ingest/`:

- `ingester.ts`: `createIngester()`. It returns an `Ingester`, with `capture()`, `sweep()`, `requestFullSweep()`,
  `resumeFullSweep()`, `stopSweeps()`, `captureInvalidated()`, `captureAllTargets()` and `capturePublished()`.
- `source.ts`: the types `Source`, `Target` and `Fetched`, and the functions `targetName()` and `isSitePath()`.
- `siteSource.ts`: `createSiteSource()`. Fetches published pages from the site by path.
- `xpSource.ts`: `createXpSource()`. Fetches content from XP by content id, and has the frontend render it.
- `xpTargets.ts`: `fetchXpTargets()`. Lists all published content in XP.
- `xp.ts`: the type `XpOptions` and `callService()`, which `xpSource.ts` and `xpTargets.ts` share.
- `sitemap.ts`: `fetchSitemapTargets()`. Lists the pages in a sitemap.
- `sink.ts`: the type `Sink`, and the types of snapshots and stored files.
- `openSearchSink.ts`: `createOpenSearchSink()`. The sink the app uses on Nais. It stores snapshots, pages and file
  records in OpenSearch, and bytes in a bucket. When it is made, it also stores the stylesheet in OpenSearch.
- `bucket.ts`: `createBucket()`. Uploads to a bucket in Google Cloud Storage, with a description of each object as its
  custom metadata.
- `directorySink.ts`: `createDirectorySink()`. A sink that stores in a directory. The CLI and `pnpm dev` use it.
- `memorySink.ts`: `createMemorySink()`. A sink that stores in memory, for tests.
- `linkedFiles.ts`: `createLinkedFileStorer()`. Stores the files that a page links to, if the archive doesn't have them.
- `fileFetcher.ts`: `createFileFetcher()`. Downloads a file that a page links to.
- `scope.ts`: the type `Scope` and `pathFilter()`. They limit what is captured.
- `logger.ts`: the type `Logger`, and `messageOf()`, which returns the message of an error.

The replay is in `src/replay/`:

- `run.ts`: what `pnpm replay` runs. Reads the settings, makes the sink and the client, runs the replay, and exits with
  code 1 if a page could not be replayed.
- `config.ts`: `parseReplayConfig()`. The environment variables of the replay, checked with zod.
- `replay.ts`: `runReplay()`. Lists the pages that XP has, and replays them.
- `replayPage.ts`: `createPageReplayer()`. Replays one page: renders each of its versions, and stores a snapshot for
  each change.
- `renderTimes.ts`: `createRenderTimeFinder()`, `contentIdsIn()` and `SHARED_TYPES`. Finds the times to render a version
  at.
- `versionedFiles.ts`: `createVersionedFileFetcher()` and `attachmentOf()`. Fetches a file as it was at a time.
- `xpClient.ts`: `createXpClient()`. Calls XP's archive services and the frontend's `/render-from-props`. It gives each
  version of content the time it became the published one, and lists the versions that never were.
- `nodeIndex.ts`: `indexNodes()`. Gives the type of content, and the layer that has its versions.
- `progress.ts`: `openProgress()`. The file that records the pages that were replayed to the end.
- `audit.ts`: `openAudit()`, `openAuditFile()` and `createOpenSearchAudit()`. The audit of a run: a line for each page
  that the run is done with, and a line for everything that it left out. The file starts with a table of the lines.
- `cache.ts`: `cached()`. Keeps what was fetched from XP in memory for the next page.
- `signals.ts`: `stopOnSignals()`. Returns an `AbortSignal` that stops the replay at SIGTERM or SIGINT, and ends the
  process if the replay has not stopped 150 seconds later.

`src/cli.ts` is the command line program. `src/archive.css` is the stylesheet for archived pages.

Other things to know about the structure:

- **Each dependency does one thing that would otherwise be written here.** parse5 reads HTML. It builds the same tree
  as a browser builds from the same HTML, and faster parsers don't. Only the parser uses it. `@itsy/html` writes HTML.
  p-queue runs one capture at a time, and p-retry attempts a failed capture again. zod checks the environment, and the
  answers from OpenSearch and from the metadata server. The app itself is built from the same modules as
  `~/Nav/nav-office-search-api`: hono and `@hono/node-server`, `@navikt/navno-server` (`serve()` with its shutdown, and
  `internal()`), `@navikt/navno-logger`, `@prometheus-io/client` and croner. Everything else uses Node's built-in
  modules. OpenSearch and the bucket are called with `fetch`, without their client libraries.
- **The stylesheet is stored once, next to the snapshots, and not in them.** The `html` of a snapshot is the content
  only: a `<main>` element with no classes and no styles. The look of every archived page, old and new, can then be
  changed in one file. That file is `src/archive.css`. It is in this repository because it is written for the tags and
  attributes that the parser makes: when the parser makes something new, the stylesheet has to change in the same
  deploy. The OpenSearch sink stores its text as the document `stylesheet` in `ingestion-state-v1` each time the app
  starts. The viewer reads that document, and puts the stylesheet in the HTML document that it shows a snapshot in. The
  directory sink has no viewer, so it writes a `.html` file next to each snapshot, with the stylesheet in it. The
  stylesheet loads its font, Source Sans 3, from Nav's CDN (`cdn.nav.no/aksel/fonts`), with the same eight `@font-face`
  rules as Aksel and the decorator have. A page that is opened without a network is shown in Arial.
- **`@itsy/html` writes all the HTML that this code makes.** That is the archived content (`toHtml()`), the document
  around it (`renderDocument()`) and the index page of the directory sink. No code here escapes HTML or joins markup
  from strings. Text and attribute values go in as values, and the library escapes each one for the place it is written
  in. Markup that this code has already made, such as `page.html`, goes in with `raw()`. One function edits markup as
  a string: `setDetails()` in `document.ts`, which adds or removes `open` on each `<details>` tag.
- **The library writes `&`, `<`, `>`, `"` and `'` as entities, and every other character as it is.** A no-break space in
  a page is therefore a no-break space character in `page.html`, not `&nbsp;`.
- **oxfmt leaves the markup in `html` templates alone.** `oxfmt.config.ts` has `embeddedLanguageFormatting: 'off'` for
  that. Without it, oxfmt rewrites the markup, and the library then reports what oxfmt wrote.
- **Everything the ingester uses from outside is passed in as an option.** That is the source, the sink, the logger, the
  clock (`now`), the timer (`sleep`) and `fetch`. One wait is not: p-retry waits between the attempts of a capture with
  the global `setTimeout`. The tests of those waits use the fake timers of `node:test`.
- **The ingester stores no information about pages in memory.** In each capture it reads the latest snapshot of the
  page from the sink, and it reads the time a full sweep was requested from the sink too. In memory it only has its
  queue, the sweeps and events it is handling, and the totals that `report()` returns. A new pod therefore needs nothing
  from the pod before it: it reads the sink.
- **To fetch from a new place, implement `Source`. To store in a new place, implement `Sink`.** `Source` is in
  `source.ts`, and `Sink` is in `sink.ts`. `ingester.ts` fetches pages only through `Source` and stores only through
  `Sink`, so a new implementation needs no change in `ingester.ts`.
- **Each object in the bucket has a description of what it is.** The name of an object is the SHA-256 of its bytes,
  which proves the bytes, but doesn't identify the page or the file. OpenSearch identifies it: a file by `sha256` in
  `ingestion-files-v1`, a page by `rawHtmlObject` in `ingestion-snapshots-v1`, and the pages that link to a file by
  `files.id` or `files.url` in `ingestion-snapshots-v1`. The object has a description of its own too, as its custom
  metadata in Cloud Storage: the `key`, the `url` and the `capturedAt` of the snapshot for a page, and the `id` and the
  `url` of the file for a file. `gcloud storage objects describe gs://<bucket>/<name>` shows it. Without it, an object
  could only be identified from OpenSearch, and the time of a replayed snapshot would only be in OpenSearch: Cloud
  Storage gives an object the time it was uploaded. The bucket stores the same bytes once, so an object that two files
  or two snapshots share has the description of the one that was stored first. A description of more than 8 KiB, which
  Cloud Storage rejects, is left out, and the bytes are stored without it. An object that was uploaded before
  2026-12-02 has no description, and gets none, because an object is never uploaded again.
- **The OpenSearch sink makes an index with its fields only when the index doesn't exist.** The fields are the lists
  at the top of `openSearchSink.ts`, such as `SNAPSHOT_PROPERTIES`. A field that is added to a list is therefore not
  indexed in an index that exists. To index it there, add it to the index with `PUT /<index>/_mapping`, and index the
  documents again with `POST /<index>/_update_by_query`. On 2026-12-02, `rawHtmlObject` and `files` were added to
  `SNAPSHOT_PROPERTIES`. On 2026-12-04, `version` and `links` were added to it, and `title` and `text` got the copy
  `norwegian`, in `PAGE_PROPERTIES` too.
- **Three things are indexed for the viewer, which doesn't search in them yet.** They were added on 2026-12-04, before
  the run whose archive is kept, because of the rule above. The definitions follow the documentation of OpenSearch,
  and have not been sent to a real OpenSearch. If OpenSearch rejects one of them, the sink throws when it makes the
  index, and the app or the replay stops as it starts.
  - **`title.norwegian` and `text.norwegian` find a word in its other forms.** `title` and `text` are indexed twice. The
    field itself has OpenSearch's standard analysis, and finds the exact word. The copy has the analyzer `norwegian`,
    which removes the endings of Norwegian words by fixed rules: `dagpenger` and `dagpengene` are both indexed as
    `dagpeng`, so a search for one finds the other. `dagpeng` is not a word. It is what is left of the two words without
    their endings, and it is only in the index: the stored text of a page is not changed. The rules have no list of
    words, so they are wrong for some. `bok` and `bøker` are not indexed as the same, and `lov`, `loven`, `lover` and
    `love` all are. The analyzer is made for bokmål, and OpenSearch has none for nynorsk, so every page is analyzed as
    bokmål, whatever its language. Its rules remove the usual endings of nynorsk too: `dagpengar` and `dagpengane` are
    indexed as `dagpeng`. The analyzer leaves out the most common Norwegian words, such as `er` and `ved`, so an exact
    phrase is searched for in the field itself. On 2026-12-04 the search on nav.no gave 84 hits for each of `dagpenger`,
    `dagpengene`, `dagpengar`, `dagpengane` and `dagpeng`, so it finds a word by its other forms too. How it does that
    was not looked at. The examples were run that day against the rules of the stemmer as its documentation has them
    (snowballstem.org), and not in OpenSearch. `POST /<index>/_analyze` with `{ "field": "text.norwegian", "text":
    "dagpenger dagpengene" }` shows what OpenSearch makes of them.
  - **`version.id` finds the snapshots of a version in XP.** A link to today's viewer has the id of a version,
    `/xp/<content id>/<layer>/<version id>`, and the new viewer can answer such a link with one search. Only a `page`
    snapshot from a source that fetches from XP has a version. Every `page` snapshot from the replay has one. A
    snapshot that the app stores has none, because the app fetches from the site. A version that changed nothing a
    visitor could see has no snapshot, and a version has several snapshots when shared content that it uses changed
    while it was the published one. A search for a version can therefore find no snapshot, or more than one.
  - **`links.href` finds the pages that linked to a page.** It has the URL of each link as the parser resolved it, with
    its query string and its fragment. A link to `/aap#sok` on www.nav.no is `https://www.nav.no/aap#sok`, and a search
    for `https://www.nav.no/aap` doesn't find it. To find every link to a page, search for the URL, and for the URLs
    that start with the URL and `#` or `?`. A page that has moved is linked to by the URL it had then. A URL of more
    than 8191 characters is not indexed (`ignore_above`), and its snapshot is stored: without the limit, OpenSearch
    rejects a whole document that has a keyword of more than 32 766 bytes.
- **The code follows the style of `~/Nav/navno-server` and `~/Nav/nav-client-ip`.** That means arrow functions, factory
  functions, no classes, `type` instead of `interface`, the `.ts` extension in imports, and a comment where the code
  doesn't show the reason for something.
- **Nothing is built.** Node runs the TypeScript files as they are, in the image too: the `Dockerfile` copies `src`
  and runs `node src/main.ts`. Node doesn't strip types from files under `node_modules`. So if another project is ever
  to import the parser as a dependency, it has to be bundled, or built with tsdown, first.
- **Every version in `package.json` is exact.** pnpm only installs releases that are at least three days old
  (`minimumReleaseAge` in `pnpm-workspace.yaml`).

## Names and comments

- A name says what the thing is or does: `inlineNodes`, not `run`; `normalizeWhitespace`, not `tidy`. An option is not a
  single vague word: `invalidationDelay`, not `settle`.
- Every export has a JSDoc comment. Its first sentence says what the export does, in plain words and with the ordinary
  technical term. A function also gets an `@example` with concrete input and output. For a function that changes HTML,
  that is the HTML before and after.
- An internal function that isn't trivial gets the same, as a `//` comment.
- An example has to be true. Run it against the code before writing it down.
- No metaphors: an element doesn't "hold", a link doesn't "land", a page doesn't "say". Write "URL", not "address", and
  "removed", not "gone".
- A comment that explains why sits next to the line it explains.

## Parser rules

Each example shows HTML inside the content root, and what it becomes inside `<main>` in `page.html`. The page in the
examples has the URL `https://www.nav.no/side`. The parser resolves every `href` against the URL of the page, so
`href="/x"` becomes `href="https://www.nav.no/x"`.

- **No rule matches on a class name.** Class names belong to the frontend, and change with every build. The rules match
  on tag names and on ARIA attributes: `aria-expanded` on the button of an accordion, `aria-pressed` on a filter button,
  `aria-hidden` on an illustration. Class names are read for two fields only: `diagnostics.components`, which lists the
  frontend components on the page, and `diagnostics.classPrefix`, which is the class prefix of the design system.
- **When it is unclear whether an element is a control or content, its text is kept.** A control that is kept by mistake
  leaves an extra label in the archived page. Content that is removed by mistake is lost. A `<button>` is therefore
  removed only when it has no text, or when it is a toggle (`aria-pressed` or `aria-checked`). The text of any other
  button is kept: `<button type="button">Vis hele tabellen</button>` becomes `<p>Vis hele tabellen</p>`.
- **Only semantic elements are kept.** A semantic element has a tag that identifies the kind of content in it, such as a
  heading, a list or a table cell. `KEPT_TAGS` in `rules.ts` lists the tags, and the table at the top of that file shows
  what happens to every other element. A wrapper such as `<div>` or `<span>` is unwrapped, which means that it is
  replaced by its children. The content of an unwrapped `<div>` stays a block of its own:
  `<div><div>En</div><div>To</div></div>` becomes `<p>En</p><p>To</p>`. Without this, two paragraphs would run together
  into one sentence.
- **An accordion item becomes a `<details>`.** The frontend renders the content of an accordion on the server whether
  the accordion is open or closed, so the parser doesn't have to run a script or click anything. The title of an
  accordion item or of a "read more" is a `<button aria-expanded>`. It becomes the `<summary>`, as a heading one level
  below the heading it comes under. What comes after the button in the same parent element becomes the content of the
  `<details>`: `<h2>Søknad</h2><div><button aria-expanded="false">Hvem kan få?</button><div><p>Alle.</p></div></div>`
  becomes `<h2>Søknad</h2><details open=""><summary><h3>Hvem kan få?</h3></summary><p>Alle.</p></details>`. An
  accordion inside a panel becomes a `<details>` inside a `<details>`, with its titles one level below the title of
  that panel. For example, this HTML:

  ```html
  <h2>Del</h2>
  <div>
  	<button aria-expanded="false">Ytre</button>
  	<div>
  		<div>
  			<button aria-expanded="false">Indre</button>
  			<div><p>Tekst</p></div>
  		</div>
  	</div>
  </div>
  ```

  becomes
  `<h2>Del</h2><details open=""><summary><h3>Ytre</h3></summary><details open=""><summary><h4>Indre</h4></summary><p>Tekst</p></details></details>`.

  The heading in the `<summary>` has the title as plain text. A title built from several elements gets a space between
  them: `<h2>Del</h2><button aria-expanded="false"><span>Tittel</span><span>Beskrivelse</span></button>` becomes
  `<h2>Del</h2><details open=""><summary><h3>Tittel Beskrivelse</h3></summary></details>`. If the button has a heading
  inside it, the title gets the level of that heading.

- **A `<details>` is stored open, and shown closed.** The stored HTML shows everything wherever it is opened, also
  where `archive.css` is not used. `renderDocument()` closes every `<details>` in the document it makes, as nav.no
  shows an accordion. `renderDocument(page, { css, details: 'open' })` leaves them open.
- **A closed `<details>` is printed with its content.** A rule in `archive.css` does that, and it applies to print
  media. A browser prints with print media. Chromium writes a PDF with print media too, so `page.pdf()` in Puppeteer
  gives a PDF with everything in it. `PdfService` in the viewer calls `page.emulateMediaType('screen')` first. A PDF
  made that way has only what is shown on screen: for the page in `test/fixtures/pages/aap.html`, about a third of the
  words. None of the media queries for print match then (`print`, `(overflow-block: paged)`, `(update: none)`), so a
  stylesheet can't correct it. The code that writes the PDF has to leave out that call, or use a document made with
  `details: 'open'`. The rule needs `::details-content`, which Chrome and Edge have from version 131, Firefox from 143
  and Safari from 18.4.

- **A `<div>` inside a link makes the link its own paragraph.** `<a href="/x"><div>Tittel</div></a>Beskrivelse` becomes
  `<p><a href="https://www.nav.no/x">Tittel</a></p><p>Beskrivelse</p>`. The `<div>` put the link on a line of its own on
  the page, and without the paragraph the link text and the text after it would run together. The same applies to a
  `<div>` inside an inline element such as `<strong>`: `<strong><div>Overskrift</div></strong>Brødtekst` becomes
  `<p><strong>Overskrift</strong></p><p>Brødtekst</p>`. A link around several blocks stays around them:
  `<a href="/aap"><div>AAP</div><div>Pengestøtte ved sykdom.</div></a>` becomes
  `<a href="https://www.nav.no/aap"><p>AAP</p><p>Pengestøtte ved sykdom.</p></a>`.
- **A heading built from several elements stays one heading.** A heading can only contain inline content. When the
  frontend builds a heading from several `<div>`s, the parser joins them into one line, with a space between them:
  `<h2><div>Del</div><div>to</div></h2>` becomes `<h2>Del to</h2>`. If the `<div>`s were kept as blocks, their text
  would be moved out of the heading, and would no longer be in a heading.
- **A table caption keeps the heading and the paragraphs in it.** The frontend puts the title of a statistics table in
  the caption, as a heading:
  `<table><caption><h3 class="aksel-heading">Tabell 1</h3></caption><tbody><tr><td>14</td></tr></tbody></table>` becomes
  `<table><caption><h3>Tabell 1</h3></caption><tbody><tr><td>14</td></tr></tbody></table>`. A caption is therefore in
  `CELL_LIKE_TAGS` in `rules.ts`: it can contain a line of text, or blocks. If it could only contain a line of text, the
  heading would be moved out of the caption and become a child of the `<table>`. HTML allows no heading there, and a
  browser moves it to before the table.
- **The content root is the element with `id="maincontent"`.** The decorator's skip link points to `#maincontent`, so
  every app that uses the decorator has an element with that id. If no element has the id, the parser uses the first of
  these that exists: the element with `role="main"`, the `<main>` element, the `<body>`. The decorator's header and
  footer are removed from the `<body>`. In all three cases `diagnostics.foundBy` shows which element was used, and
  `diagnostics.warnings` has a warning.
- **An `id` is kept only when a link on the same page points to it.** Every other id is there for a script or a
  stylesheet, and React generates many of them anew for each render.
  `<h2 id="a">A</h2><h2 id="_R_1ab_">B</h2><p><a href="#a">Til A</a></p>` becomes
  `<h2 id="a">A</h2><h2>B</h2><p><a href="#a">Til A</a></p>`. When a link points to an id, the archived page always has
  an element with that id. Four cases need special handling:
  - The id is on the `<button>` of an accordion title. The heading in the `<summary>` gets the id:
    `<p><a href="#barn">Til barn</a></p><button id="barn" aria-expanded="false">Barnetillegg</button>` becomes
    `<p><a href="#barn">Til barn</a></p><details open=""><summary><h2 id="barn">Barnetillegg</h2></summary></details>`.
  - The element with the id has only blocks in it, so the element itself is not kept. A `<div>` with the id is put
    around the blocks: `<p><a href="#a">Til a</a></p><h2 id="a"><ul><li>Punkt</li></ul></h2>` becomes
    `<p><a href="#a">Til a</a></p><div id="a"><ul><li>Punkt</li></ul></div>`.
  - The element with the id is an empty block, and an empty block is normally removed. An empty `<div>` with the id
    replaces it: `<p><a href="#x">Gå</a></p><h2 id="x"></h2>` becomes `<p><a href="#x">Gå</a></p><div id="x"></div>`. An
    empty inline element with the id is not removed.
  - The link points to an `<a name="…">` that has no id. A `<span>` with the id replaces it:
    `<p><a href="#gammel">Gå</a></p><a name="gammel"></a><h2>Mål</h2>` becomes
    `<p><a href="#gammel">Gå</a></p><span id="gammel"></span><h2>Mål</h2>`.
- **An image is content when it is served from XP or from another host.** It is replaced by a placeholder:
  `<img src="https://example.com/bilde.jpg" alt="Eksternt">` becomes
  `<span data-media="image" data-src="https://example.com/bilde.jpg">Eksternt</span>`. The frontend's own image files
  are part of its design, and are removed: nothing is left of `<img src="https://www.nav.no/gfx/chat.svg" alt="">`. The
  frontend's own files are the files on the host of the page that are not in XP, the files under `/_next/` on any host,
  and `data:` URLs. An image inside an element that has `aria-hidden="true"` and no text is an illustration, and is
  removed as well. A closed panel also has `aria-hidden="true"`, but it has text, so an image inside it is content.
- **A URL in XP can have a layer in it.** On a page in another language than Norwegian bokmål, the frontend writes
  the layer of that language after `/_/` in the URL of each image and attachment: `/_/nn/` on a page in nynorsk,
  `/_/en/` on a page in English. Such a URL is in XP like one without a layer:
  `<img src="/_/nn/attachment/inline/37914648-dc74-4d42-b0d2-df214e9d269d:40bcf106/List.svg" alt="Liste">` becomes
  `<span data-media="image" data-src="https://www.nav.no/_/nn/attachment/inline/37914648-dc74-4d42-b0d2-df214e9d269d:40bcf106/List.svg">Liste</span>`.
  The id of the file is the same with and without the layer, `<content id>:<fingerprint>`, both in `page.files` and in
  the content hash. Until 2026-12-01 the parser didn't read the layer. In prod, where XP is on the host of the page, it
  then removed the images from XP on such a page as the frontend's own files, and listed the files of such a page
  without an id. The first run of the replay showed it.
- **A video is found by the attribute `data-qplayer-analytics`.** The frontend never renders a `<video>` element on the
  server. Qbrick's script creates one when a visitor presses play, inside an element that has this attribute. The
  attribute is there for Qbrick's script, so it will be there for as long as Qbrick is the player.
  `<div title="Hva er AAP?" data-qplayer-analytics="off"></div>` becomes `<span data-media="video">Hva er AAP?</span>`.
- **A link that points to the section it is inside is removed.** It is a "copy link" control, and not content:
  `<section id="del"><p>Tekst</p><a href="#del">Kopier lenke</a></section>` becomes
  `<section id="del"><p>Tekst</p></section>`. There is one exception. Inside a heading, such a link is the text of the
  heading made into a permalink, so the link is unwrapped and its text is kept:
  `<h2 id="hva"><a href="#hva">Hva kan du få?</a></h2>` becomes `<h2 id="hva">Hva kan du få?</h2>`.
- **A link is kept for `http:`, `https:`, `mailto:` and `tel:`.** A link with any other protocol is unwrapped, and its
  text stays: `<p><a href="sms:+4755553333">Send SMS</a></p>` becomes `<p>Send SMS</p>`. `LINK_PROTOCOLS` in
  `content.ts` has the list. `@itsy/html` writes an `href` with one of these protocols as it is, and replaces any other
  with `about:blank#blocked`. A protocol that is added to the list therefore also has to be one that the library writes.
- **The content hash is made from the content, and the markup is not part of it.** The hash is made from three things:
  the text, with every run of whitespace counted as one space; the URLs that the links point to, apart from links to
  places on the page itself; and the images, videos and embeds. The URL of an image or a file in XP is reduced to its id
  in XP, so the hash doesn't change when the frontend requests the same image at another width. Two pages with the same
  content and different markup have the same hash. For example, `<div><span>En</span> <span>To</span></div>` and
  `<div><div>En</div><div>To</div></div>` give the same hash. When a change to the code gives an unchanged page another
  hash, raise `HASH_VERSION` in `hash.ts`. That applies to a change in `hashOf()`, and to a change in what the hash is
  built from: `toText()`, `stableUrlKey()`, the `kind` of a link and the `label` of a media item. The version is the
  first part of every hash, as in `1:80b704d8…`, so a hash made the old way never equals a hash made the new way.
  Raising it is needed only once the app is deployed and an archive has snapshots that must be kept. Until then
  the version stays at 1.
- **The date a page was published or updated is not part of the content hash.** A line of the text that is only that
  date is left out of the hash, and stays in the text and in the HTML: `<p>Telefon</p><p>Oppdatert 03.11.2026</p>` and
  `<p>Telefon</p><p>Oppdatert 04.11.2026</p>` give the same hash. The date the page was updated is its `modifiedTime`,
  which XP changes when it saves the page without a change. The archive records changes to the content, the content
  that applies to a reader. The line has one of the forms that the frontend writes: `Publisert <date>`,
  `Publisert <date> | Oppdatert <date>` or `Oppdatert <date>`, with `Published` and `Updated` on a page in English,
  Ukrainian or Russian. A date is `06.08.2026`, `06/08/2026`, `6. august 2026` or `6. august`. It is matched by its
  text, because only ArtikkelDato writes it in a `<time>`: `PageUpdatedInfo` and `ThemedPageHeader` write it in a
  paragraph. A date in a sentence, and a line with more than the date, are kept in the hash:
  `<p>Fristen er 06.08.2026.</p>` changes the hash when the date changes. Until 2026-12-04 the line was part of the
  hash, and an office page that XP rewrote every hour got a snapshot for each day: about 270, where the text changed
  three times. `HASH_VERSION` was not raised, because no archive in prod had snapshots. A page with such a line gets one
  more snapshot at its next capture.
- **`__NEXT_DATA__` is read for metadata only.** It gives the content type, the path and the dates of the page. The
  content is never read from it, and nothing from it is part of the content hash. The reason is that a frontend built on
  the App Router has no such script, and the archive must have the same content with or without it.

## Ingester rules

- **A page is identified by its content id and its layer, not by its URL.** The key of a page is `<content id>:<layer>`,
  such as `baf59cae-6de9-48fb-b8fb-4d873a275112:no`. Every snapshot of the page has that key, so a page keeps its
  history when it moves to another URL. Only a page whose content id is unknown gets a key made from its path and its
  query string, such as `path:/aap` or `path:/sok?ord=aap`.
- **A new snapshot of a page is stored only when its content hash has changed.** A change in the markup alone doesn't
  change the hash, so it gives no snapshot. A page that has the same hash at another URL has moved. For that page, the
  ingester calls `sink.confirmUnchanged()` with the new URL, and stores no snapshot. If every URL gave a snapshot, a
  page that is served at two URLs would get two new snapshots every night.
- **A URL that returns 404 or 410, or that redirects, gives a snapshot only if the page was last fetched at that URL.**
  The ingester looks up which page was last fetched at the URL, with `sink.keyForUrl()`. If that page has since been
  fetched at another URL, the page has moved, and the capture is skipped with the reason `moved`. The OpenSearch sink
  has no page for a URL that a page has moved away from, so there the capture is skipped with the reason `never-seen`.
  If not, the page gets a `gone` or a `redirect` snapshot. Without this check, a moved page got a `gone` snapshot while
  it was published at its new URL, and then a `page` snapshot again, on every run.
- **Captures run one at a time.** The queue in `ingester.ts` is a p-queue with `concurrency: 1`. Two captures therefore
  never compare and store for the same page at the same time, and never download the same file at the same time. The
  first version captured four pages at a time, and needed a lock for each target, a lock for each page, a map of the
  captures that had not started, and a map of the files that were being stored, to keep the captures apart. One at a
  time needs none of them. On 2026-11-28, 60 pages of www.nav.no that had not changed were captured in 4.3 seconds,
  one at a time and with the directory sink: 0.07 seconds a page. At that speed the 15 229 pages in the sitemap take
  18 minutes without `sweepDelay`, and 82 minutes with the 250 ms that the app waits. The speed in the cluster, with
  OpenSearch as the sink, has not been measured.
- **A snapshot has a number, and the sink rejects a number that the page already has.** The first snapshot of a page is
  number 1. The ingester reads the number of the latest snapshot from the sink, and stores the next snapshot with that
  number plus 1. This is the only thing that keeps two processes from storing the same change twice, and in every
  deploy two pods get the same events, from the first heartbeat of the new pod until 10 seconds after the last heartbeat
  of the old pod. Both read that the latest snapshot is number 5, and both try to store number 6. The
  sink stores the first and rejects the second. The second pod then attempts the capture again, reads that the latest
  snapshot is number 6, finds that the page matches it, and returns `unchanged`. There is no lock, and nothing to
  release or to time out. Every sink has to keep this rule: `Sink.putSnapshot` in `sink.ts` states it.
- **A sweep or an event adds one capture to the queue at a time.** It adds the next capture when the one before it has
  finished. So when an event arrives during a full sweep of 15 229 pages, its first capture waits for one capture of the
  sweep, and not for 15 229. Two events that are handled at the same time alternate in the same way: one capture of the
  first event, then one capture of the second.
- **A full sweep is recorded in the sink, and continues where it stopped.** `requestFullSweep()` stores the time of the
  request with `sink.setSweepRequestedAt()`, and then captures every page that was last checked before that time.
  `resumeFullSweep()` does the same without a new request. A pod that starts calls it, and so continues the full sweep
  that the pod before it had not finished. Nothing else is stored about a sweep: the sink already has the time each
  page was last checked.
- **A full sweep that is requested while one runs is ignored.** That is a wipe-all event during the nightly full sweep,
  or the other way around. Nothing is stored, and the running sweep goes on as it was. Example: the nightly full sweep
  starts at 02:00, and a wipe-all event comes at 02:20. The pages that the sweep has not reached yet are captured after
  02:20 anyway. The pages it checked between 02:00 and 02:20 are not checked again until the next full sweep, which is
  the next night at the latest. Paths events are still captured while a full sweep runs. An earlier version checked
  those pages again in a second round of the same sweep. That took a flag, a loop and a rule about the order of two
  writes, and it was removed on 2026-11-29 to keep the full sweep simple.
- **A full sweep also captures the pages that are no longer listed.** `listAllTargets` returns the pages in the
  sitemap, and the sitemap has only published pages. A page that was unpublished while the app got no events would
  never be captured again. A full sweep therefore also captures every page whose latest snapshot is a `page` snapshot
  and whose path is not listed. The site answers 404 for it, and the capture stores a `gone` snapshot.
- **The time of a capture is read before the page is fetched.** A full sweep leaves out the pages that were checked
  after it was requested. A page that was fetched just before the request may be the page as it was before the change
  that caused the request, so it must count as checked before the request.
- **A snapshot lists the files that the page links to. It doesn't record whether the archive has them.**
  `sink.getFile()` returns the record of a file if the archive has the file. A file that could not be fetched is fetched
  by a later capture of the page, and the snapshot doesn't have to be corrected when that happens. The number of files
  that could not be fetched or stored is in the outcome, as `filesMissing`, and each of them is logged as a warning.
- **A failed capture is attempted again, twice by default.** p-retry waits 1 second before the second attempt and 4
  seconds before the third. It makes no new attempt after a `TypeError` that is not a network error: that is a mistake
  in the code, and the next attempt would fail the same way. A network error from `fetch` is a `TypeError` too, and is
  attempted again. When the last attempt has failed, the outcome of the capture is `failed`.
- **An event that arrives twice is handled twice.** XP sends an event again when its request to the proxy fails. The
  second time costs one request to the site for each path, and stores nothing, because no page has changed. The first
  version kept the ids of the last 1000 events to ignore a repeat. That only worked within one process, so it was
  removed.
- **`idle()` waits for events and sweeps, not only for the queue.** An event that is waiting for `invalidationDelay` has
  no captures in the queue yet. `idle()` still waits for it, so code that awaits `idle()` before it exits loses no
  event. After `stopSweeps()` it no longer waits for the sweeps. A stopped sweep starts no new capture, and what is left
  of it can be the listing of its targets, which takes up to a minute when the sitemap is slow. It still waits for the
  pages of every paths event.
- **A capture that started before the latest snapshot was captured is attempted again.** In a deploy two pods capture
  the same page at almost the same time. Example: this pod fetches the page at 10:00:00 and gets it as it was before a
  change. The other pod fetches it at 10:00:01, gets it after the change, and stores snapshot 6. Without the check, this
  pod would find that its page differs from snapshot 6, and store the page from before the change as snapshot 7. With
  it, the capture fails, is attempted again, fetches the page as it is now, and returns `unchanged`.
- **The sink is called with retries in a full sweep.** The time of the request is stored and read, and the pages are
  listed, with the same three attempts as a capture. When they all fail, or the sitemap fails three times, the full
  sweep rejects. `src/main.ts` then starts it again every 10 minutes until it works.

## The replay

The replay stores the past in the archive. For every page that is published in XP now, it goes through the versions
that XP has of the page, oldest first, and stores a snapshot for each time the page changed. `pnpm replay` runs it.

It has been run against XP six times. The first four were on 2026-12-01, each time for three pages in dev, into a
directory. The fifth was a full run on 2026-12-04, and the sixth a full run from 2026-12-07 to 2026-12-08, each of every
page in dev, into the test archive in OpenSearch and a bucket. In the first four runs, a version had the time it was
saved. The rules about the time a version was published are from 2026-12-03, and the fifth and the sixth run had them.
In the sixth run, XP in dev sent the time of the commit for versions of the pages in English and nynorsk, which that run
replayed last: the audit of the run dates some of them with it. Nothing that the run stored shows whether XP sent it for
the pages in bokmål. On the afternoon after the run, XP in dev sent no time of a commit for one of the pages in English,
and nav-enonicxp had not been deployed in between. Since 2026-12-08 the replay checks every answer for the times: see
the rule about an answer without them.

- The first run stored 12 snapshots, each one a change to the text or the images of its page. It showed two bugs: an
  office page was not rendered when its editorial page changed, and the parser didn't read a layer in the URL of an
  image.
- The second run had the two fixes. It listed 47 865 nodes in the `no` layer in 2 minutes and 40 seconds, and then
  replayed the three pages in 6 seconds: 18 versions, 20 renders, 13 snapshots, and 7 renders that stored nothing
  because the content was the same. The office page got a snapshot for each of the two changes to its editorial page,
  dated with the time of the change.
- The third run was for /aap, a statistics article from 2019 with six files, and a statistics table. /aap got 205
  snapshots, from June 2021 to April 2023, in 8 minutes and 19 seconds: 133 at the time of a version and 72 at a change
  to shared content. It has 287 versions, and the replay of it stopped there, because XP answered 500 three times for
  one version of a form that the page shows. None of the six files was stored: XP had no version of them from the time
  of the page's version or earlier. After that run, the replay fetches the oldest version of such a file, puts what XP
  says about a failure in the log, and goes on without one version of shared content when `REPLAY_SKIP_FAILED_RENDERS`
  is set.
- The fourth run was for the same three pages, with those changes and `REPLAY_SKIP_FAILED_RENDERS=true`. All three
  were replayed to the end. The six files were stored, and the bytes of each match the fingerprint in its link. /aap
  got 465 snapshots, from June 2021 to November 2026, in 23 minutes and 47 seconds: 559 renders, about 2.5 seconds
  each, 259 snapshots at the time of a version and 206 at a change to shared content. No snapshot has a warning from
  the parser. XP answered 500 for five requests: four versions of three forms, and one version of /aap itself, which
  has no snapshot. The log of that run has the wrong time on those five lines, which is fixed since: see the rule about
  the details of a log line.
- The fifth run was the Naisjob, with `REPLAY_SKIP_FAILED_RENDERS=true` and eight pages at a time. It went through all
  15 063 pages that XP in dev lists, in 12 hours and 27 minutes, and ended with `failed: 0` and `notStarted: 0`: 60 994
  versions, 106 213 renders, 71 249 snapshots, and 23 684 files stored and 2 188 missing. Its audit has 628 `left-out`
  lines. 184 are `next-version-saved`, 58 `never-public` and 6 `not-a-page`. XP answered 500 for 20 versions, 1 render
  and 1 piece of shared content, and the frontend answered 500 for 6 renders. 352 are files. Most of them link to a file
  with the fingerprint that the file has now (see "Assumptions about the frontend and XP"), or to a file that is gone
  from XP. For 31 files that the site serves, the run got no version from XP. 6 of them were published again without a
  change, and XP listed versions of the other 25 when it was asked again on 2026-12-07. After that run, the replay asks
  XP once more for a file that it gets no version of, and fetches the version of a file that is published now when XP
  leaves it out of its list.

- **The replay runs once, on an empty archive, before the app is started.** The snapshots of a page are numbered in the
  order they are stored, and the live ingester compares a page with its latest snapshot. The past therefore has to be
  stored first. When the replay is done, the app is started, and its first full sweep checks every page against the
  site.
- **The replay lists all the content of each layer before it replays the first page.** The list has the pages to
  replay, the type of each piece of content, and the layers it is localized in, and `createRenderTimeFinder()` needs the
  types to find shared content. XP's `nodeList` answers with at most 2000 nodes at a time, and looks up the last
  published version of each node, so a layer takes minutes: the 47 865 nodes of the `no` layer in dev took 2 minutes
  and 40 seconds in one run on 2026-12-01, and close to 5 minutes in another.
  The limits `REPLAY_MAX_PAGES` and `REPLAY_CONTENT_IDS` don't shorten it. The replay logs
  `Listing the content of a layer in XP` when it starts on a layer, and again after each answer, with the number of
  nodes so far. The first run logged nothing in that time, and looked as if it had stopped.
- **A replayed snapshot has the time the page started to look like that, and not the time of the run.** Its `capturedAt`
  is the time the version was rendered as of, its `cause` is `replay`, and its `version` has the id of the version in XP
  and the time it was saved, which is the time XP has for it. Its key is `<content id>:<locale>`, the key the live
  ingester gives the same page, so the live ingester continues the history of the page. Its URL is made from the public
  path that XP gives for that version, so a snapshot from before a page moved has the URL the page had then.
- **The time of a version is the time it became the published one, and not the time it was saved.** XP has three times
  for a version: the time it was saved (`timestamp`), the time of the commit that published it (`committedTime`), and
  its `publish.from` (`publishFromTime`). Content that is online gets no new version when an edit of it is published:
  the version that was saved is pushed as it is, and that can be days later. Content that is scheduled is pushed when it
  is scheduled, and the site serves it from its `publish.from`. `createXpClient()` gives each version the later of the
  time of its commit and its `publish.from`, as `publishedAt`. Example: a version that was saved on a Monday at 14:00
  and published on the Tuesday at 09:00 has Tuesday 09:00, and a version that was scheduled on the Monday for Friday at
  08:00 has Friday 08:00. The version before it was the published one until then. A first publish, and a publish after
  an unpublishing, make the version at that moment, so there the two times are the same. XP has to send the time of the
  commit of every version: see the rule about an answer without it. Until 2026-12-03 every version had the time it was
  saved. The viewer has shown a scheduled version with its `publish.from` since
  navikt/navno-cms-archive#393.
- **The time of a commit is used only when it can be the time the version was published.** That is a time after the
  version was saved, before the next version was saved, and before the content was unpublished. A publish pushes the
  version that was saved last, so a version was not published after the next one was saved. XP gives a version the id of
  a later commit when the version is committed again, and the time of that commit is not the time the version was
  published. For such a commit, the version has the time it was saved. A commit that replaced the first one before the
  next version was saved can't be told from the first one, and gives the version a later time than it had.
- **An answer from XP that lists a version without the time of its commit stops the replay of the page.** Every version
  that XP lists has a commit, and XP sends the time of it as `committedTime`. XP leaves the time out when it can't read
  the commit, and logs `Failed to get commit …` (`getCommittedTime()` in nav-enonicxp). Without the time, a version
  that was published later than it was saved would get the time it was saved, and a later run could not correct the
  snapshot: a snapshot is never stored before one that the page already has. The client asks again for such an answer,
  twice, as for an answer of 500. When no attempt gets the times, the replay of the page stops, also with
  `REPLAY_SKIP_FAILED_RENDERS`, and a later run continues the page. That goes for the list of the versions of the page,
  for the page as of a time, and for shared content that it uses. When XP sends no times for shared content that many
  pages use, every one of those pages stops, and the run stops when 10 pages in a row have failed. A file whose versions
  XP lists without the times is not stored for that render, and the replay of the page goes on: the bytes of a file are
  checked against the fingerprint in its link, whatever times XP sent. Example: on 2026-12-08 at about 14:40, XP in dev
  listed the 34 versions of /ikke-penger/en with `committedTime: null`. The run in dev had replayed that page at about
  02:00 the same day, and had got the time of a commit for it then. The cause is not known.
- **What is logged about an answer without the time of a commit is made for finding the cause afterwards.** Whether XP sends the times can change from one hour to the next, as it did on 2026-12-08, so what the replay records when it happens is what there is to go on. Each such answer is
  logged as a warning, `XP listed versions without the time of their commit`, with the content, the number of the
  attempt, how many versions XP listed, how many of them had no time, the first three of those with the id of their
  commit and the time they were saved, and the headers of the answer, without `set-cookie`. An attempt that gets the
  times after that logs `XP sent the time of every commit when it was asked again`. When no attempt gets them, the
  client asks XP once more, for the content of the last answer that had the times. If XP sends no times for that content either, it probably sends none for any content. If it sends them, it sends none for some content only. The error has all of
  it, and is the `detail` of the `page` line in the audit, or of the `file` line: `XP sent no time of the commit for 34
  of the 34 versions in its answer for 7135fcc5-…:en, in 3 answers, from … to …. Versions without it: … (commit …), …,
  and 31 more. XP sent the times for 0c1d…:no at …, and sends them for it now.` The line `Failed to get commit …` in the
  log of XP from the same minutes has the reason that XP had.
- **A version that was never the published one is left out.** Content that is scheduled is in XP's list of versions from
  the time it is scheduled. A version was never public when the content was unpublished, or its next version was
  published, at or before the time the version was scheduled for. A version is not public yet when it is scheduled for a
  time after the run. The replay stores nothing for either and asks XP for neither. It stores a line in the audit for
  each, with the reason `never-public` or `not-public-yet`. Example: a press release is scheduled on a Monday for the
  Friday, and withdrawn on the Wednesday. Until 2026-12-03 the replay stored it as on the site from the Monday. Shared
  content and files are handled in the same way: a version of a fragment that was never public is not a change to the
  pages that use it, and a version of a file that was never public is not stored. XP's main branch leaves such versions
  out of its own list since navikt/nav-enonicxp#2693. The branches that the replay needs don't have that change: see
  "Assumptions about the frontend and XP".
- **A version is not rendered as of a time at or after the time its next version was saved.** XP makes a page for a time
  from the version of the page that was saved last at that time, whatever version it is asked for. Example: a page has a
  version from 1 January. Its next version was saved on 1 March and published on 10 March, and a fragment on the page
  was changed on 5 March. Visitors got the first version with the new fragment from 5 March. For 5 March, XP answers
  with the second version, which was not published. The replay doesn't ask for that render. It stores a line in the
  audit for the render, with the reason `next-version-saved`, and the snapshot from 10 March has both changes. XP reads
  a time in whole seconds, so a time in the second in which the next version was saved is left out as well. A whole
  version is left out in the same way when its next version was saved before it became the published one and published
  after that. As a rule that is a version that was scheduled, and edited before the time it was scheduled for: XP can
  return it as of no time at which it was the published one. It gets a line for the version, with the same reason, and a
  warning in the log.
- **A version is rendered at its own time, and at each time shared content that it uses was changed.** A page gets no
  new version in XP when a fragment or a global value on it changes. Example: a page has versions from 1 January and
  1 March, and a fragment on it was changed on 1 February. The replay renders the page as of 1 January, 1 February and
  1 March. Without the render in February, the archive would show the old fragment until March. Shared content is the
  eight types in `SHARED_TYPES`, which are XP's `contentTypesWithDeepReferences`. `createRenderTimeFinder()` finds what
  a version uses from the content ids in its raw content, and follows chains, such as a global value in a fragment. It
  can return a time at which the page didn't change. That render stores nothing, because the content hash is the same.
  With `REPLAY_SHARED_CONTENT=false`, each version is rendered at its own time only. The time that shared content was
  changed is the time a version of it became the published one, as for a version of a page.
- **An office page is also rendered at each time its editorial page was changed.** An office page (`office-page`)
  shows the content of an editorial page (`office-editorial-page`), and gets no new version in XP when the editorial
  page changes. XP finds the editorial page with a query, so its id is not in the raw content of the office page. It
  is in the render props, as `editorial._id`, and `createRenderTimeFinder()` reads it there. The editorial page is then
  followed like a fragment, with the shared content that it uses. Example from the first run, on 2026-12-01: an
  editorial page was changed on 10 and 16 December 2025, and the office page that shows it had versions from
  9 and 18 December. Without this rule the office page got two snapshots, from 9 and 18 December, and the one from
  18 December had both changes. With it, the office page gets three, from 9, 10 and 16 December. Its version from
  18 December gets none: that version changed only the meta description, which is not part of the content hash.
- **A snapshot is never stored before one that the page already has.** A time that is at or before the `capturedAt` of
  the latest snapshot of the page is left out. This is how a run continues a page that the run before it stopped in the
  middle of: it goes on after the last snapshot. It is also why the replay stores nothing for a page that the live
  ingester has captured, and why a render that was left out can't be added later.
- **Every time has the same form: ISO 8601 in UTC with three decimals.** XP writes a time with no, three, six or nine
  decimals. The archive compares times as strings, and as a string `2026-11-03T15:07:37Z` comes after
  `2026-11-03T15:07:37.045Z`, although it is the earlier time. `createXpClient()` therefore writes every time it returns
  the way `toISOString()` does. It sends a time to XP in whole seconds, because XP reads no more of it: XP cuts a time
  at its first `.`, and a time with decimals loses its `Z` that way.
- **A file is fetched from XP as it was at the time, and is stored only if it matches the fingerprint in its link.**
  The site answers the URL of a file with the file as it is today, whatever fingerprint the URL has. The replay asks
  XP's `attachment` service for the version of the file from the time of the render: the last one that was saved at or
  before it, of the versions that have been the published one. The version is picked by the time it was saved, because
  XP picks the content of a page for a time in that way. When every version that XP has of the file is from after that
  time, it asks for the oldest one: XP's history of a file can start after the version of the page that links to it. The
  fingerprint in the URL is the SHA-1 of the bytes. If the bytes have another SHA-1, the file is not stored, and it is
  counted in `filesMissing`. The id of a stored file is made from the fingerprint, and the live ingester takes a file
  with that id as stored, so other bytes under that id would never be corrected. A file that is not an attachment in XP
  is listed in the snapshot and not stored.
- **The version of a file that is published now is fetched, also when XP doesn't list it.** XP leaves a version out of
  its list when it has the same `modifiedTime` as the version before it, and a file that was unpublished and then
  published again as it was gets such a version. Without `versionId`, XP answers with the version that is published
  now as the raw content, with its id as `_versionKey` and the time it was saved as `_ts`. When the raw content has a
  `publish.from` and XP doesn't list that version, the replay adds it, and picks it by the time it was saved, as any
  other version. Example from the fifth run: a spreadsheet was scheduled on 2026-02-04 at 06:36 for the next morning,
  unpublished at 09:42:46, and published again at 09:42:55. XP listed only the version from 06:36, which was never
  public, and the file was not stored for the pages that link to it.
- **XP is asked for the versions of a file twice before the file counts as missing.** When XP answers 404, or lists no
  version that was published, the replay asks once more. That answer is not kept for the next page or the next render,
  which ask again. A list with a published version is kept for the rest of the run. In the fifth run, XP answered so for
  25 files that it listed versions of when it was asked again three days later, and the answer was kept: each of those
  files was missing for every page after it in the run. The cause in XP is not known. The `detail` in the audit tells
  the cases apart: `XP has no content with the id of the file`, `XP lists no version of the file`, or `XP lists no
  version of the file that was published`, with the number of versions that never were.
- **A page that was unpublished gets a `gone` snapshot at that time.** XP gives the time with the version that was the
  published one until then, as `unpublishedTime`.
- **Content that is not localized in the layer of a page is read from the default layer.** XP lists content only in the
  layers it is localized in. In any other layer, the layer shows the content of the default layer, and has no complete
  list of its versions. `indexNodes()` gives the layer to ask for the versions of a fragment or a file.
- **A page that can't be replayed is stopped, and the run goes on with the next page.** A request to XP or to the
  frontend that fails is sent again, twice. When a version still can't be fetched or rendered, the replay of that page
  stops. The snapshots it has are kept, and the next run continues after them. If the replay went on with the next
  version, the version that failed could never be added. `REPLAY_SKIP_FAILED_RENDERS=true` leaves such a version out
  and goes on. It is for a later run, when the pages that are left have versions that XP or the frontend can't render.
  The run itself stops when 10 pages in a row have failed: XP, the frontend or the archive is then not answering.
- **With `REPLAY_SKIP_FAILED_RENDERS`, shared content that XP can't return is not followed, and the rest is.** To find
  the times to render a version at, the replay asks XP for each version of the shared content that the version uses.
  XP can answer 500 for one of them every time. Without the setting, the replay of every page that used that content
  in that time stops there. With it, the replay logs a warning once and goes on: the time of that version of the
  shared content is still a time to render the page at, and only the changes to what that version uses are left out.
  An answer that lists a version without the time of its commit is not left out in this way: it stops the page.
  Shared content whose versions XP can't list is not followed at all. Example from 2026-12-01: XP in dev answered 500
  for one version of the form "Søknad om reisestønad (AAP)", which /aap shows.
- **The log has what XP or the frontend says about a failed request.** The message of the error ends with the reason
  from the body of the answer: the `msg` or `message` of JSON, the title of an HTML page, or the text of a page without
  a title, cut at 300 characters. `XP's content service answered 400 for <id>:<locale>: Invalid locale specified: xx`.
  XP in dev answers a 500 from a service with the error page of the site, so there the reason is only
  `Feilside - www.nav.no`, and the cause is in the log of XP.
- **A detail of a log line is not named `time`, `level`, `message`, `pid` or `hostname`.** The logger of the app
  writes the details into the log line itself, where those are fields of the line. A warning with the detail
  `time: version.time` was logged with the time of the version as the time of the line, and without the detail. The
  replay logs a time as `asOf` or `versionTime`. `replayLogger()` in `test/replay/setUp.ts` throws for such a name, and
  the tests of the replay log through it.
- **The pages that are done are recorded in a file, and the archive is asked as well.** The file has one line for each
  page that was replayed to the end. A run that is started again leaves out a page that is in the file, if the archive
  has a snapshot of it. In a directory, the file is `replay-progress.jsonl` in that directory. With OpenSearch it is in
  the temporary directory, which is emptied when the pod is replaced. A run without the file stores nothing twice. It
  asks XP for the versions of each page again, and leaves out every time that the archive already has.
- **Everything the replay uses from outside is passed in as an option**, as in the ingester. Only `run.ts` reads the
  environment, with `parseReplayConfig()`. `src/env.ts` is not used, because it needs the variables of the app.
- **A run stops at SIGTERM, after the render that each page is on.** `run.ts` gets an `AbortSignal` from
  `stopOnSignals()`, and passes it to `runReplay()`. When it is aborted, no page is started, and each page that is
  being replayed stops before its next version or its next render, with the outcome `stopped`. The run then ends as a
  run that stopped for another reason does: `Replay ended` in the log with the reason as `stopped`, the last line of
  the audit, and exit code 1. A later run continues each page after its latest snapshot. The replay has to handle the
  signal itself. In the image it is process 1, and Linux ignores a signal that process 1 has no handler for. Until
  2026-12-04 it had no handler. A run whose node was drained then went on replaying until it was killed, and its log
  ended in the middle of the run. While the run lists the content in XP, it stops after the answer it waits for, and
  rejects with the reason. A render can take minutes when XP doesn't answer, so `stopOnSignals()` ends the process
  150 seconds after the signal, with a line in the log, if the replay has not stopped by then.
- **A page that takes longer than a minute logs where it is, once a minute.** The line is `Replaying a page`, with
  `atVersion`, `ofVersions` and the counts so far. It is checked after each render and after each version, with the
  clock that `now` gives. Until 2026-12-04 a page logged nothing until it was done. Two office pages with 3000 versions
  each took six hours on 2026-12-02, and on 2026-12-04 a run with only those two pages left looked as if it had hung.

The settings are environment variables:

| Variable                     | What it is                                                                                                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `XP_ORIGIN`                  | Enonic XP: `https://www.nav.no`, or `https://www.dev.nav.no` in dev.                                                                                        |
| `RENDER_URL`                 | The frontend's `/render-from-props`: `https://www.intern.dev.nav.no/render-from-props` in dev.                                                              |
| `SERVICE_SECRET`             | The secret that XP and the frontend expect.                                                                                                                 |
| `PUBLIC_ORIGIN`              | The origin the pages have in public. `SITE_ORIGIN` is used when it is not set, as in the app.                                                               |
| `ARCHIVE_DIR`                | A directory to store in. Without it: OpenSearch and the bucket, with the four variables of the app.                                                         |
| `REPLAY_INDEX_PREFIX`        | Written before the name of each index, so that a test run stores in indices of its own.                                                                     |
| `REPLAY_LOCALES`             | The layers to replay, such as `no,en`. Every layer when it is not set.                                                                                      |
| `REPLAY_CONTENT_IDS`         | Replays only the pages with these content ids, with commas between them.                                                                                    |
| `REPLAY_MAX_PAGES`           | Replays only this many pages.                                                                                                                               |
| `REPLAY_SHARED_CONTENT`      | `false` renders each version at its own time only. `true` when it is not set.                                                                               |
| `REPLAY_SKIP_FAILED_RENDERS` | `true` leaves out what XP or the frontend fails for, and goes on. `false` when it is not set. An answer without the time of a commit stops the page anyway. |
| `REPLAY_CONCURRENCY`         | How many pages are replayed at the same time: 1 to 16. 1 when it is not set.                                                                                |
| `REPLAY_PROGRESS_FILE`       | The file that the pages that are done are recorded in.                                                                                                      |
| `REPLAY_DEFAULT_LOCALE`      | The locale of XP's default layer. `no` when it is not set.                                                                                                  |

With `REPLAY_INDEX_PREFIX=replay-test-`, the pages are stored in `replay-test-ingestion-pages-v1`. The prefix doesn't
change the bucket: a test run stores in the bucket that `BUCKET_NAME` names, each object named by the SHA-256 of its
bytes. The job on Nais is given a bucket of its own.

What the replay doesn't do:

- **Pages that are not published now.** `nodeList` lists only what is published now. A page that has been unpublished,
  and news that XP has moved out of the published content, are not replayed. Shared content that is not published now
  is not followed either, because the replay reads the type of content from `nodeList`.
- **A page that was published again without a change.** XP leaves a version out of its list when it has the same
  `modifiedTime` as the version before it. A page that was unpublished, and then published again as it was, gets a
  `gone` snapshot, and nothing for the time it was published again. The live ingester stores a snapshot when it
  captures the page. XP's main branch lists such a version since navikt/nav-enonicxp#2693, when the page was unpublished
  before it. The branches that the replay needs don't have that change. A file that was published again without a
  change is fetched: see the rule about the version of a file that is published now.
- **A replay against an XP that doesn't send the time of each commit.** The time is the `committedTime` of a version,
  which XP sends from the change of 2026-12-03 in nav-enonicxp (`withCommittedTime()`). An XP without that change lists
  every version without it, so every page stops, and the run stops after the first 10 pages. Until 2026-12-08, the
  replay gave such a version the time it was saved: a version that was saved on a Monday and published on the Tuesday
  got the Monday.
- **Shared content as it was public at a time.** XP picks the shared content of a page for a time by the time each
  version was saved. Example: a fragment was saved on a Monday and published on the Tuesday, and a page that uses it got
  a new version on the Monday evening. The snapshot of the page from the Monday evening has the new fragment, a day
  before visitors got it. The render for the Tuesday then stores nothing, because the content is the same. When the page
  is not rendered as of a time between the two, the change is stored with the right time.
- **A version that is not a page.** Content that was a link or a redirect in an earlier version has no render props or
  no public path for that version. Nothing is stored for it, so the archive has the version before it for that time.
- **The versions of a page after the 3000 newest.** XP lists at most 3000 versions of content: see "Assumptions about
  the frontend and XP". The history of a page with more versions starts at the oldest of the 3000. The audit has no line
  for that, because XP doesn't say that it left versions out.
- **Content that a page finds with a query, and content that refers to the page.** XP returns what a query finds as it
  is now: the products on an overview page, for example. An alert that is shown on a page refers to the page. The page
  doesn't refer to the alert, so the replay doesn't find a change to it.

## The audit of the replay

A run of the replay stores an audit: a line for each page that it is done with, and a line for everything that it left
out, with the reason. The audit is the record of what was not stored in the archive. Until 2026-12-03, a version that
was left out was a warning in the log and a number in a total. The log is not stored with the archive, and Nais's
documentation gives no period that it is kept for.

The audit was written on 2026-12-03. The fifth run of the replay, on 2026-12-04, stored the first audit against XP, in
the index `replay-test-ingestion-replay-audit-v1`: 15 693 lines.

- **Everything that a run leaves out gets a line, and so does every page that the run is done with.** A `left-out`
  line has what was left out (`what`), why (`reason`) and the page. When it is about one version of the page, it also
  has the version and the time. A `page` line has what the run did with the page (`outcome`), and the counts of the
  page. A run also stores a line when it starts, with its settings, and a line when it ends, with its totals. The
  comment at the top of `src/replay/audit.ts` has a table of the four kinds of lines, and a table of what each `what`
  and `reason` means. This is the line for a version that was not a page, from a run against the fake XP of the tests:

  ```json
  {"kind":"left-out","key":"aaaaaaaa-0000-4000-8000-000000000001:no","path":"/dagpenger","what":"version","reason":"not-a-page","version":"v1","asOf":"2026-01-01T00:00:00.000Z","run":"2026-12-03T14:22:00.405Z","at":"2026-12-03T14:22:00.420Z"}
  ```

- **The outcome `replayed` means that the run went through every version of the page. It doesn't mean that everything
  was stored.** The `leftOut` of the line is the number of `left-out` lines that the run stored for the page. A page
  that XP lists and returns no content for has the outcome `replayed`, with `versions: 0` and `leftOut: 1`. The pages
  that the archive can lack something of are the pages with a `left-out` line, and the pages whose last `page` line has
  the outcome `stopped`.
- **A line is stored before the replay goes on, and the replay of the page stops if the line can't be stored.** When the
  page has a later snapshot, what was left out can't be added, because a snapshot is never stored before one that the
  page already has. A later run doesn't find it again either: it asks XP for nothing about a version that was replaced
  at or before the time of the latest snapshot of the page. The line is then the only record of what was left out, so
  nothing is left out without one. A page whose `page` line can't be stored is counted as `failed`, and is not recorded
  as done.
- **What the archive lacks is in the `left-out` lines of every run, and not only of the last one.** Example: with
  `REPLAY_SKIP_FAILED_RENDERS`, a run leaves out a version of /aap that XP answers 500 for, and stores the versions
  after it. The next run asks XP for nothing about that version, and its `page` line for /aap has `leftOut: 0`. The same
  thing can also have a line in more than one run: a run that goes through a page asks XP for the version that is
  published now, whatever the archive has.
- **A line is never changed, and never replaces another line.** In a file, the lines of a run are added after the
  lines of the runs before it. In OpenSearch, a line is a document with the id `<run>:<number>`, and it is stored with
  `_create`, which stores a document only if no document has the id. Each line has the time its run started, as `run`,
  and the time it was stored, as `at`.
- **A `reason` is one of a fixed list, and what XP or the frontend answered is in `detail`.** The lines can then be
  counted by `what` and `reason`. `LeftOut` in `audit.ts` is the list. A new way of leaving something out gets a new
  `reason` there and in the table at the top of the file, and a test of its line.
- **A version that was never the published one gets a line, and the archive lacks nothing for it.** The line has the
  reason `never-public` or `not-public-yet`, and the time the version was scheduled for as `asOf`. XP lists the version
  and the replay stores nothing for it, so it gets a line, as a version that is not a page does. A later run stores the
  line again, unless the archive has the page from that time or later. A version that is not public yet therefore gets a
  line in each run until it is published.
- **A line with the reason `next-version-saved` is for something that XP can't return.** A line for a render has the
  version that was the published one, and the time that shared content changed as `asOf`. The archive has that change
  from the time the next version was published, and not the page as it was between the two times. A line for a version
  has the time the version became the published one as `asOf`, which as a rule is the time it was scheduled for. The
  archive lacks the page as it was from then until the next version was published.
- **A file, and shared content that XP can't return, get one line for each page in a run.** The replay finds them again
  at each render of the page. The line is from the first time, and has the version of the page that was replayed then.
  `filesMissing` counts a file each time.
- **A `file` line means that the file was not stored for that render. The archive can still have the file.** A later
  render, a later run or the live ingester can have stored it: a file is stored by the id in its link.
  `sink.getFile()` returns the record of a file if the archive has it.
- **A page that a run didn't start has no line.** A run stops when 10 pages in a row have failed. The last line of the
  run then has the reason, as `stopped`, and the number of pages that were not started, as `notStarted`. A run has gone
  through every page that XP lists when it ends with `failed: 0` and `notStarted: 0`, and the settings in its first line
  have no `maxPages`, no `contentIds` and no `locales`. Every one of those pages then has a `page` line in that run.
- **The audit is stored next to the snapshots.** `openAudit()` chooses the place. A run into a directory stores the
  audit in the file `replay-audit.jsonl` in that directory, with one line of JSON for each line of the audit. A run into
  OpenSearch stores it in the index `ingestion-replay-audit-v1`, with the prefix that the other indices of the run have.
  A pod on Nais has no directory that is kept when the pod is replaced, so the audit of a run there can't be a file. In
  the index, these fields can be searched on: `kind`, `run`, `at`, `key`, `path`, `outcome`, `what`, `reason`,
  `version`, `asOf`, `url`, `content` and `leftOut`. The other fields of a line, such as `detail` and the counts of a
  page, are stored with the line. The index is made with its fields only when it doesn't exist, as the indices of the
  sink are. A search with `{ "query": { "term": { "kind": "left-out" } }, "sort": [{ "at": "asc" }], "size": 1000 }`
  returns the first 1000 lines for what was left out, sorted by the time they were stored.
- **The audit has what the replay tried to store, and didn't. It has nothing about what the replay never tries.** That
  is the list under "What the replay doesn't do", such as a page that is not published now. A file that is not an
  attachment in XP has no line either: the replay never stores such a file, and the snapshot lists it.

## The replay on Nais

A run into OpenSearch and the bucket has to be in a pod, because `createBucket()` gets its token from the metadata
server of the pod. On Nais the replay is the Naisjob `navno-cms-archive-replay`, in `.nais/replay.yml`, and the workflow
"Run a replay in dev" deploys it. The job is for test runs: it stores in a test archive of its own, in dev. It was
written on 2026-12-02, and has not been deployed. With `.nais/vars-dev.yml`, the manifest was checked against the schema
of a Naisjob in nais/liberator, and its variables against `parseReplayConfig()`.

- **Each deploy of the job starts a run.** A Naisjob without `schedule` is a CronJob that is suspended. naiserator
  creates a run of it each time the job is created or changed (`monitorNaisjob()` in naiserator), and a new image is a
  change. That run is named `navno-cms-archive-replay-<the generation of the CronJob>`. "Trigger run" on the job's page
  in Nais Console starts another run. "Set environment variables" on that page changes the variables of the runs that
  are started there, until the next deploy. The Nais documentation says only that a job without a schedule runs once.
- **A run stores in a test archive of its own.** That is the indices with the prefix `replay-test-`, and the bucket that
  `replayBucketName` names in `.nais/vars-dev.yml`. The two go together, so the prefix is set in `.nais/replay.yml` and
  not in the variables. Without the prefix, a run stores in the app's indices, and they would then list pages and files
  whose bytes are only in the test bucket. The live ingester takes a file that the archive lists as stored, so it would
  never store such a file in the app's bucket. To start a test over, delete the five `replay-test-` indices: the four
  that the sink stores in, and `replay-test-ingestion-replay-audit-v1`, which has the audit. If that one is kept, it
  still has the lines of the runs into the archive that was deleted. Deleting an index takes the access level `admin` in
  OpenSearch, and the job has `readwrite`. "Delete the archive in dev" in the README has the commands. The objects in the bucket can stay: each one is named by the SHA-256 of its
  bytes, so a run that stores the same bytes again finds the object there. Deleting the job leaves the bucket and its
  objects, because naiserator keeps a bucket unless `cascadingDelete` is set.
- **A run replays every page of every layer.** Since 2026-12-04, `.nais/replay.yml` sets no `REPLAY_MAX_PAGES` and no
  `REPLAY_LOCALES`. It sets `REPLAY_SKIP_FAILED_RENDERS=true`, because XP answers 500 for some versions every time, and
  `REPLAY_CONCURRENCY=8`, which is not measured. Until then a run replayed 20 pages, because every deploy starts a run.
  Every deploy now starts a full run. A run goes on after the snapshots that the archive has, so a second run stores
  nothing twice. It asks XP for every page again. For a short run, set `REPLAY_MAX_PAGES` in `.nais/replay.yml`. The
  first full run, on 2026-12-04, took 12 hours and 27 minutes for 15 063 pages. The disk it took in OpenSearch, and
  what it did to XP in dev, were not measured. The log has a `Page replayed` line for each page, with the number of the
  page and the number of pages, and `GET /_cat/allocation?v` shows the disk that OpenSearch has left.
- **One run at a time.** Neither a deploy nor "Trigger run" waits for a run that is going. Two runs at the same time
  replay the same pages, and a page stops in one of them when the other has stored a snapshot of it first. The numbered
  snapshots keep a change from being stored twice.
- **A run that fails is not started again.** `backoffLimit` is 0. `run.ts` exits with code 1 when a single page could
  not be replayed, and with the default of 6, Kubernetes would start the whole run again, from the listing of the
  content in XP. A pod that is evicted ends its run as well. `failedJobsHistoryLimit` is 3, because most runs count as
  failed, and the default keeps the pod and the log of the last one only.
- **A pod that is stopped ends its run with a last line.** `terminationGracePeriodSeconds` is 180, the most Nais
  allows, and the replay ends the process itself 150 seconds after SIGTERM. Kubernetes sends SIGTERM when the pod is
  deleted, and when its node is drained, as two nodes were on 2026-12-04 during a run. Deleting the Job doesn't always
  do that: on 2026-12-04 the Job of a run was deleted at about 06:30, and its pod went on replaying, with no signal,
  until its node was removed at 10:05. To stop a run, delete its pod.
- **Each run starts without the file of the pages that are done.** Each run is a pod of its own, and the file is in the
  temporary directory of the pod. A run asks XP for the versions of every page again, and stores nothing twice. The
  audit is not in the pod: it is in the index `replay-test-ingestion-replay-audit-v1`, and has the lines of every run.
  No page has the outcome `already-replayed` there, because no run has the file.
- **The job renders with the frontend inside the cluster.** `RENDER_URL` is `http://<frontendApp>/render-from-props`.
  The frontend must have the job under `accessPolicy.inbound`. Without it, every render fails, and the run stops when
  10 pages in a row have failed. XP is called at `https://<xpHost>`, as an external host, the way the frontend in dev
  calls it.
- **The memory of the job has not been measured.** It has 1 GiB, twice what the app has, because a run can replay up
  to 16 pages at a time.
- **A run into the app's archive is not set up.** That run has to store in the app's bucket, and the job has no access
  to it. The job has a Google service account of its own, and listing the app's bucket under its `gcp.buckets` would
  not give that account access: naiserator names the grants of a bucket after the bucket, such as
  `navno-cms-archive-ingestion-dev-object-user`, and makes them only if they don't exist, so only the first workload
  that lists a bucket gets them. A grant on the one bucket under `gcp.permissions` gets the reference
  `projects/<team project>/<bucket>` (`formatExternalName()` in naiserator), and Config Connector reads the reference
  to a bucket as the name of the bucket. A grant on the team project gets the reference `projects/<team project>`,
  which Config Connector reads, and would give the job every bucket in that project. On 2026-12-02 the job got a test
  bucket instead. The run into the app's archive also needs XP in prod to run the branch `archive-replay-support`, and
  `.nais/vars-prod.yml` has no `xpHost` and no `frontendApp`.

## The app on Nais

What is described here is set in both `.nais/config.yml` and `src/main.ts`, and has to be the same in both.

- **There is one pod, and a deploy is a rolling update.** The revalidator proxy sends an event once to each pod that has
  sent it a heartbeat in the last 10 seconds, and never again. With one replica, a rolling update starts the new pod
  first and stops the old pod when the new one is ready, so there is always a pod that gets the events. In that time
  both pods get them, and the numbered snapshots keep the change from being stored twice. `strategy: Recreate` stops the
  old pod first. In a simulation with the proxy's own code, 15 seconds without a pod lost 32 of 89 events.
- **A pod is ready when the proxy has accepted a heartbeat from it.** `/internal/ready` answers 200 only when the last
  accepted heartbeat is less than 10 seconds old, which is as long as the proxy sends events to a pod after a heartbeat.
  Kubernetes stops the old pod when the new pod is ready. If readiness meant anything else, the old pod could be stopped
  before the proxy had accepted a heartbeat from the new one.
- **A pod that gets SIGTERM does these things in this order.** It stops its heartbeat, its nightly schedule and its
  sweeps. It goes on answering for 10 seconds, because the proxy sends it events for that long (`closeDelay`). Then it
  stops listening, captures the pages of the events it has received, and exits. Nais gives the pod 180 seconds
  (`terminationGracePeriodSeconds`, the highest value Nais allows) and uses 5 of them before it sends the signal. The
  largest paths event has 300 paths. A page that is stored was measured at 0.12 seconds, so 300 pages take about 36
  seconds.
- **A pod that is ended before the pages of its events are captured drops the rest.** `serve()` from
  `@navikt/navno-server` ends the process 170 seconds after the signal (`drainTimeout`), with exit code 1. That happens
  when the site answers slowly, or when several large events have arrived. The next full sweep captures those changes,
  which is the next night at the latest.
- **A pod looks for a full sweep to continue once, when it starts, and a stopping pod leaves nothing for the next one.**
  A stopping pod ignores a request for a full sweep, and it doesn't request one for the events it could not capture. An
  earlier version did both, and a new pod looked a second time 5 minutes after its start, to find such a request. All
  three were removed on 2026-11-29. Each covered a window of a few seconds in a deploy, and the nightly full sweep
  covers the same cases a day later at the most.
- **A full sweep is logged and counted as completed only when it had pages to capture.** A pod looks for a full sweep to
  continue each time it starts, and usually finds that every page has been checked. That is not a completed full sweep:
  nothing is logged, `onFullSweepCompleted` is not called, and the gauge of the last completed full sweep stays at 0 in
  that pod. The alert therefore reads the highest value that any pod has had in the last 3 days. The first version
  logged "Full sweep completed" and set the gauge each time a pod started. A restart then started the two days of the
  alert again, so the alert could not fire if the pod restarted at least every two days.
- **An event is answered before its pages are captured.** The proxy uses the answer only to log an error when it is
  not 2xx. The pages are captured
  after `invalidationDelay`, in the background. If the pod crashes in that time, those captures are lost, and the next
  full sweep stores the changes.
- **The full sweep runs every night at 02:00 Norwegian time, in the app.** It is not a Naisjob. A wipe-all event starts
  a full sweep too, so the app has to be able to run one anyway, and a job would be a second process that writes to
  the archive every night.
- **The pod sends its own IP address in the heartbeat.** `POD_IP` is `status.podIP`. The proxy sends the events to port
  3000 of that address, so the app has to listen on port 3000.
- **`envFrom` gives the pod every variable in the secret, and the app reads only `SERVICE_SECRET`.** A variable with a
  `value` in `.nais/config.yml` is used instead of a variable with the same name in the secret.
- **In dev, the pages and the files are fetched from the frontend inside the cluster.** No public URL of the site in dev
  answers without a login. `SITE_ORIGIN` is then `http://nav-enonicxp-frontend-dev1`, and `PUBLIC_ORIGIN` is the origin
  that XP gives the pages in the sitemap. The URL of a file in a page has the public origin, so `createFileFetcher()` is
  given the two origins and fetches the file from the frontend as well. Outside prod, the frontend answers the URL of a
  file with a redirect to XP, which is why `www.dev.nav.no` is in `externalHosts` in `.nais/vars-dev.yml`. In prod the
  pages and the files are fetched from `https://www.nav.no`, the way a visitor gets them.
- **The alerts are in `.nais/alerts.yml`, and are deployed to prod only.** They cover four failures that nobody is
  otherwise notified of: the proxy has accepted no heartbeat from the pod, no event arrives for 4 hours of a working
  day, no full sweep completes, and captures fail.

Two other apps have to allow this one, in their own repositories:

- **nav-enonicxp-frontend-revalidator-proxy** must have this app in `accessPolicy`, both under `inbound` (for the
  heartbeat) and under `outbound` (for the events). It has only the frontend there now. Without it, no heartbeat is
  accepted, the pod never becomes ready, and a deploy never completes.
- **nav-enonicxp-frontend** must have this app under `accessPolicy.inbound`, in dev, where the pages are fetched from
  inside the cluster. It must have the replay job, `navno-cms-archive-replay`, there as well, in each environment the
  job is deployed to.

## Assumptions about the frontend and XP

The code in this repository depends on the behaviour described below. The behaviour was found by reading the source code
of `nav-enonicxp-frontend`, `nav-enonicxp` and `nav-enonicxp-frontend-revalidator-proxy`. A change in one of those
repositories can change the behaviour, and break this app.

- **The frontend ignores `noDecorator`.** The viewer sends this prop to `/render-from-props`, but the frontend never
  reads it. Every page that the frontend renders has the decorator, also a page rendered through `/render-from-props`.
- **The URL of an attachment is `/_/attachment/<inline|download>/<content id>:<fingerprint>/<name>`.** An attachment is
  public, and is served with an `immutable` cache header. XP doesn't check the fingerprint in the URL. So
  `<content id>:<fingerprint>` identifies a file, but doesn't prove what the file contains. The SHA-256 of the file's
  bytes does, and the ingester stores it with every file.
- **The frontend writes a layer into the URL of an image or an attachment, from the language of the page.**
  `getMediaUrl()` in nav-enonicxp-frontend replaces `/_/` with `/_/nn/` for a page in nynorsk, `/_/se/` for Sami, and
  `/_/en/` for English, Russian, Ukrainian and Polish. A page in bokmål gets no layer. The layer in the URL is not
  always the layer of the page: `https://www.nav.no/kontor/nav-karmoy-bokn` is in the layer `no`, has the language
  `nn`, and had `/_/nn/attachment/inline/…` in the URL of its four images on 2026-11-27.
- **XP finds the editorial page of an office page with a query, and then resolves its components by id.**
  `office-callback.ts` in nav-enonicxp finds the editorial page by its language and its kind of office, and
  `buildOfficeBranchPageWithEditorialContent()` resolves its components with its id. For an earlier time, the fields
  of `editorial` in the render props are therefore as they are now, such as its `modifiedTime`, and its components are
  as they were at that time. Seen in the first run of the replay: the office page as of 9 December 2025 had
  `editorial.modifiedTime` from 16 December, and the text from before that change. XP's `ReferencesFinder` treats a
  change to an editorial page as a change to every office page in the same language (`findOfficeRefs`).
- **Aksel hides the content of a closed accordion with its stylesheet.** That is the reason why the archived HTML has
  neither Aksel's classes nor Aksel's stylesheet: with them, that content would be hidden in the archive too. The class
  prefix of Aksel is `aksel-` from Aksel 8, and `navds-` before that. `diagnostics.classPrefix` has the prefix that a
  page uses.
- **XP sends a cache invalidation event on every publish and unpublish, and when a scheduled publish takes effect.** The
  event is a `POST /revalidator-proxy` request to the revalidator proxy, with `{ paths }` in the body and an `eventid`
  header. The paths are all the pages that the change affects. XP finds them with its `ReferencesFinder`. If there are
  more than 300 paths, or if that search fails, XP sends `wipe-all` instead. The proxy forwards both kinds of event to
  every pod that sends it a heartbeat. It sends them to port 3000 of the pod, as `POST /invalidate` and
  `GET /invalidate/wipe-all`. The proxy forwards an event to each pod once, and doesn't try again if that fails. XP
  sends an event to the proxy again, up to three times, when its request fails. The proxy drops a repeat of a paths
  event that arrives within 10 seconds of the first, and forwards every repeat of a `wipe-all`. An event can therefore
  arrive twice. For an event without an id, the proxy sends an empty `eventid` header.
- **The proxy sends events only to the pods that send it heartbeats.** A heartbeat is
  `GET /liveness?address=<pod IP>` with the secret in the `secret` header. The proxy keeps its list of pods in memory,
  and sends events to a pod for 10 seconds after its last heartbeat. A frontend pod sends one every 5 seconds, and so
  does this app. When the proxy is restarted, its list is empty until each pod has sent its next heartbeat.
- **XP can't return a page exactly as it was at an earlier time.** When XP returns an earlier version of a page, it
  resolves the fragments and values that the version refers to as they were at one time. Without the `time` parameter,
  that is the time the version was last modified. With it, it is the time that is given. Only the branch
  `archive-replay-support` has the parameter. XP does this only for content that it gets by id or by path. Content that
  it finds with a query is returned as it is now. A page as it was at an earlier time can therefore not always be
  recreated afterwards.
- **XP lists the versions of content newest first, and only the versions that were published.** A version is in the
  `versions` of the `content` service when it was committed and has a `publish.from`. For most content types it also
  has to have another `modifiedTime` than the version before it. Its `timestamp` is the time it was saved. Its
  `unpublishedTime` is the time of the next committed version, when that one has no `publish.from`. A version from
  before XP got layers has the id and the layer that the content had then, as `nodeId` and `locale`, and XP has to be
  asked for it with those. Its `publishFromTime` is its `publish.from`. Its `committedTime` is the time of its commit,
  which XP sends from the change of 2026-12-03 in nav-enonicxp (`withCommittedTime()`), and its `commitId` is the id of
  the commit: XP lists only the versions that have a commit. The change is on the branch `fix-attachment-replay`, which
  has `archive-replay-support` in it, and which was deployed to XP in dev on 2026-12-04. XP in dev sent `committedTime`
  on 2026-12-04, and in the run from 2026-12-07 to 2026-12-08, and sent null for every version of /ikke-penger/en on the afternoon after
  it.
- **XP lists at most 3000 versions of content, the newest ones.** `getNodeVersions()` in nav-enonicxp asks for at most
  `MAX_VERSIONS_COUNT_TO_RETRIEVE`, which is 3000, and logs a warning in XP when the content has more. In dev, two
  pages had 3000 versions in the replay on 2026-12-02, and every other page had fewer than 1000:
  `/no/nav-og-samfunn/kontakt-nav/kontorer/nav-okonomi-stonad` and
  `/no/nav-og-samfunn/kontakt-nav/kontorer/nav-utland-og-fellestjenester-oslo`. Both are of the type
  `office-information`, and were rewritten by the import from NORG every hour, at ten past, from at least 2020-04-23
  until August 2020, and then every day until January 2021. Since then they have had about one version a year. Read on
  2026-12-04: the six versions from 14:10 to 19:10 on 2020-07-15 differ only in `_ts` and `modifiedTime`.
  The oldest of the 3000 versions is from 2020-04-23, so the archive lacks the pages from 2020-03-07 to 2020-04-23.
  The replay rendered all 3000 versions of each in six hours, and stored about 270 snapshots of each: about one for each
  day of versions. The page shows `Publisert 07.03.2020 | Oppdatert <the date of modifiedTime>`, which was part of the
  content hash until 2026-12-04, so the first version of each day had another hash. Apart from the date, the text
  changed three times in the versions that were compared: `NAV` became `Nav`, the name lost its capitals, and a fax
  number was removed. The replay still renders every version, because it can't tell from XP's list which versions
  differ.
- **A publish in XP makes a commit, and gives content that is online no new version.** This was read on 2026-12-03 in
  the source of XP 7.16.8, the version that nav-enonicxp builds with. It has not been seen in XP's data. A publish sets
  `publish.from` only on content that has none: content that is published for the first time, or again after an
  unpublishing. That makes a new version at the moment of the publish. For content that is online, the version that was
  saved last is pushed to master as it is (`setPublishInfo()` in `PublishContentCommand`). The publish then makes a
  commit for the versions that it pushed, with the time of the commit and a message that starts with
  `COM_ENONIC_XP_CONTENT_PUBLISH`, and each of those versions gets the id of the commit. An unpublishing makes a new
  version without `publish.from`, and commits it. Content that is unchanged since it was published is not pushed again,
  so its commit is the one from its publish. One case was not settled: a publish of a parent that was moved pushes every
  child under it, and XP stores the id of a new commit on a version that already has one.
- **XP makes a page for a time from the versions that were saved last at that time.** In the `content` service,
  `versionId` selects the raw content and the public path. The render props are made by a query that looks the page up
  by its id as of the time (`get(key: $ref)` in the content queries, and `getContentVersionFromTime()` in nav-enonicxp).
  It finds the newest committed version whose `timestamp` is at or before the time, in whole seconds. XP finds every
  fragment and value that the page uses in the same way. It doesn't look at the time a version was published, or at its
  `publish.from`. XP can therefore not return a version of a page as of a time after its next version was saved. It
  returns shared content from the time it was saved, and not from the time it was published, and it returns a version
  that was scheduled and never published.
- **The site serves nothing for content that is scheduled, until its `publish.from`.** XP has the scheduled version in
  master from the time it is scheduled. The lookup that the site gets its content from returns nothing for it until then
  (`handleExactHit()` in `find-target-content-and-locale.ts`), and XP sends a cache invalidation event at that time.
- **XP's main branch leaves versions that were never public out of its list, and the branches that the replay needs
  don't.** navikt/nav-enonicxp#2693, from 2026-11-06, removes a version that is scheduled for a later time, and a
  version whose next version was saved before the time it was scheduled for (`wasVersionPublic()`). It also lists a
  version that was published again without a change, after an unpublishing. The branches `archive-replay-support` and
  `fix-attachment-replay` have main as it was on 2026-10-27, without that change. On those branches, `nodeList` also
  lists a page whose only version is scheduled for a later time. The replay leaves such versions out itself, from
  `publishFromTime`. It can't add the version that was published again without a change, because that version is not in
  the list.
- **The fingerprint in the URL of an attachment is the SHA-1 of the bytes of the file.** On 2026-12-01, the 96
  attachments that had been fetched from www.nav.no into `captures/` all had the SHA-1 of their bytes as their
  fingerprint. The replay checks each file it fetches against the fingerprint in its link.
- **XP writes the link to a file with the fingerprint that the file has now, also in an earlier version of a page.**
  Seen in the full run of 2026-12-04. Its audit has 254 lines for a file whose bytes from the time had another
  fingerprint than the link. On 2026-12-07 www.dev.nav.no still served 214 of those files, and 213 of them had the
  fingerprint in the link. For each, the version of the file from the time was older than the one that has those bytes.
  XP returned the same bytes for each URL with a made-up fingerprint. It follows from how nav-enonicxp resolves content
  as of a time: it replaces `contentLib.get` and `repo.get` in its own JavaScript, and the URL of an attachment is made
  by XP itself, which reads the file as it is now. So an earlier version of a page links to a replaced file with the id
  of the file as it is today, and the replay doesn't store the file for that version: the bytes from that time don't
  match the fingerprint. Many of those files are statistics that are replaced every month under the same content id.
  Such a file is counted in `filesMissing`, and logged with the reason
  `The link has the fingerprint …, and the version of the file from … has …`.
- **XP has content from before December 2019 with versions from the evening of 2019-12-01, and a file can have its
  version from after the page that links to it.** Seen for one page on 2026-12-01: an article that was made on
  2019-10-02 and last changed on 2019-10-17 has a single version, with the time 2019-12-01T19:46:03.057Z. XP had no
  version from that time or earlier of any of the six files it links to. The oldest version that XP has of each file
  has the bytes that the fingerprint in the link is made from, and the same fingerprints are in the links on
  www.nav.no today. The times of those versions of the files are not known.
- **XP's `content` service answers 500 for some versions of content, every time.** In the fourth run on 2026-12-01,
  XP in dev answered 500 for five requests, each sent three times. Four were for a version of a form
  (`no.nav.navno:form-details`) that /aap shows: versions `e82e52b6-7e13-4506-aa6e-e812b03e929b` and
  `e54cbb9e-1712-407c-9464-9db761785a43` of `05097be7-158c-405c-94e5-b08c2be1f0c6`, version
  `a83f09e0-337e-48c7-bbb2-e4476c73969e` of `c35a5e15-79d7-4d4f-8249-f8167465b4b6`, and version
  `f5441750-413a-4628-bf56-e01cc3c426be` of `578316a3-583f-4f04-b92a-41914bd33120`. The fifth was for version
  `c74d032e-9935-4d4e-aea8-a53b3f7f372a` of /aap itself. The first form was made on 2023-04-18, and one of its two
  versions is from 2023-04-26. The cause is not known: XP answered with the error page of the site. The service makes
  the render props of the version it is asked for, also when the replay only reads the raw content.
- **XP's `content` service in dev can answer 404, or list no version, for a file that it has versions of.** In the full
  run of 2026-12-04 it did so for 25 files that it listed versions of on 2026-12-07, and in a run of one page on
  2026-12-07 for another file. Asked 20 times in a row for that file,
  it listed its versions each time. The cause is not known. The service finds the content with `repo.get()` and its
  versions with `repo.findVersions()` (`getContentForExternalArchive()` and `getNodeVersions()` in nav-enonicxp), and
  keeps nothing between requests.
- **The frontend's `/render-from-props` answers 500 for the render props of some old versions.** In the full run of
  2026-12-04 it did so for 6 renders of 5 pages, three times each. Its log has a `TypeError` for each, from a field that
  the props of that version lack: `Cannot destructure property 'illustration' of 'b.data'` for /kontaktoss as of
  2022-06-17, `reading 'provider_audience'` for a page in nynorsk as of 2023-09-16, and `reading '_path'` for the
  others.
- **The site gets the props of a page from XP's `sitecontent` service, and the replay gets them from `content`.**
  `sitecontent` changes the props in four ways that `content` doesn't (`sitecontentContentResponse()` in nav-enonicxp).
  It writes `Nav` for `NAV` in every text. It sets `modifiedTime` to the latest of the page and the fragments on it. It
  adds `contentLayer`, which the frontend writes in the meta tag that the parser reads the layer from. It adds
  `languages`, which is shown only in the decorator. The replay adds `contentLayer` itself. For the two first, a page
  that the replay has rendered can have another text, and another content hash, than the same page as the site serves
  it: where the text in XP has `NAV`, and where the page shows the date it was modified and a fragment on it was
  modified later. The live ingester then stores one more snapshot of that page the first time it captures it. Seen on
  2026-12-01: all 465 snapshots that the replay stored of /aap in dev have `NAV` in their text, and the last one has it
  six times. The page that www.nav.no served on 2026-11-27 has `Nav` in the same places and no `NAV`.
- **The frontend's `/render-from-props` checks only the `secret` header, and in dev it answers a machine on
  naisdevice.** `nav-enonicxp-frontend-dev1` has the ingress `https://www.intern.dev.nav.no`. Its Nais config has no
  login for it, and the frontend doesn't redirect `/render-from-props` to another host. XP's services in dev are at
  `https://www.dev.nav.no`, and check the same secret. A replay into a directory can therefore run on a laptop. Inside
  the cluster it is different: on 2026-12-01 the frontend's `accessPolicy.inbound` listed the revalidator proxy and the
  viewer, and not this app. A request from a pod of this app to `http://nav-enonicxp-frontend-dev1` is refused until
  the frontend lists this app, in its own repository.
- **XP moves news and press releases out of the published content a year after they were published.** After that, they
  are in neither `nodeList` nor the sitemap, and the site returns 404 for them.
- **The XP services `nodeList` and `locales` exist only on the branch `index-opensearch-archive` of nav-enonicxp.** The
  request that XP sends to the archive when content is published also exists only on that branch. None of them is on the
  main branch. XP sends that request only for the event `node.pushed`, and sends it once. No URL is configured for the
  request in production.
- **The replay needs the branch `archive-replay-support` of nav-enonicxp.** Its pull request is stacked on
  navikt/nav-enonicxp#2636. The branch gives each entry of `nodeList` its `type`, and its `publicPath` when the content
  is a page. It gives the `content` service the `time` parameter, and the `publicPath` of the version in its answer. XP
  in dev answered with them on 2026-12-01, in the first run of the replay. The time of each commit is only on the
  branch `fix-attachment-replay`, which has `archive-replay-support` in it. Against an XP without it, the replay stops
  every page.

## Not implemented

- **Reading the archive.** The viewer (`xp-archive` in navno-cms-archive) doesn't read the indices and the bucket that
  this app writes to. To show a snapshot, it has to make an HTML document from the `html`, the `title` and the `lang` of
  the snapshot, and the stylesheet in `ingestion-state-v1/stylesheet`. `renderDocument()` in `src/parser/document.ts`
  makes that document for the directory sink, and shows what it takes: the stylesheet goes in a `<style>` element, and `
  open=""` is removed from each `<details>` tag, because a `<details>` is stored open and shown closed. The viewer can't
  import the function, because nothing in this repository is published as a package.
- **A run against a real OpenSearch and a real bucket.** The tests of `openSearchSink.ts` and `bucket.ts` run against
  fakes that answer as the documentation of OpenSearch and Cloud Storage says. The requests have not been sent to the
  real services.
- **Handling an event that was received by a pod that then crashed.** The events that a pod has received and not yet
  captured are in its memory. The next full sweep stores those changes.
- **Marking a page as gone when another page takes over its URL.** Example: content A is at `/x`. A is unpublished, and
  content B is published at `/x` before the next capture. The capture stores B, and A keeps `page` as its latest
  snapshot although it is no longer published. The capture only looks at the page with the content id it fetched. A full
  sweep doesn't correct it either, because `/x` is listed and counts as checked.
- **Leaving out the duplicates when the hash version is raised.** A deploy that raises `HASH_VERSION` has two pods with
  different versions for some seconds. A page that both capture in that time gets three new snapshots where one was
  expected.
- **Correcting the document of a page after a pod was killed between two writes, when the page has changed back.** The
  OpenSearch sink writes a snapshot first and the document of the page second. If a pod is killed between the two, the
  next capture of the page corrects the document (`bringPageUpToDate()`). It doesn't if the page has gone back to what
  the snapshot before had: the capture then finds no change, and the document of the page stays one snapshot behind
  until the page changes again.
- **Getting a sitemap that is newer than the frontend's cached copy.** The frontend answers `/sitemap.xml` from a copy
  it keeps for 10 minutes, and gives the old copy while it fetches a new one. The list of a full sweep can therefore be
  as old as the last time someone asked that frontend pod for the sitemap. A new page that no event listed can then be
  found one night late.
- **Content that a script creates in the browser.** On an overview page, the details in a panel are fetched when the
  panel is opened, so the panels are empty in the archive. The result of a calculator, and content that only a logged-in
  user gets, are missing for the same reason. The details of an overview page are separate content in XP, and are
  archived as separate content.
- **A snapshot when a page only moves.** The sink has the URL where the page is now, as `lastSeenUrl` in
  `sink.latestSnapshot()`. The snapshots of the page don't show when it moved.
- **Finding the press releases that XP has already moved out of the published content.** They are not in `nodeList`,
  so neither a sweep with `createXpSource()` nor the replay finds them. XP's `contentTree` service lists them when it is
  called with `fromArchive`. The section "The replay" lists what else the replay doesn't do.
- **Reading the text of files.** The files are stored, but their text is not extracted, so it can't be searched.
- **Showing only one of the two menus of a page.** The frontend renders one menu for wide screens and one for narrow
  screens, and hides one of them with its stylesheet. The archived page has both.
- **Collapsing an expansion card.** An expansion card is built differently from an accordion: its button has only an
  icon, its title is a real heading in the card, and its content is not next to the button. It stays a `<section>`
  that always shows its content. The same goes for a heading with the button inside it, `<h3><button aria-expanded>`:
  the heading is kept, and the content after it is not put in a `<details>`.
- **Recording the version of Aksel.** Nothing used the version. The archived HTML has no classes, so the styles of
  Aksel's components don't apply to it. `archive.css` uses Aksel's tokens when Aksel's stylesheet is loaded next to it,
  and needs no version for that: it uses the token names of Aksel 8, whatever version a page was rendered with.
  `diagnostics.classPrefix` tells Aksel 8 and later from the versions before it. The exact version is not in the HTML
  of a page. It is in the frontend's stylesheets, as the custom property `--ax-version`.
- **Exporting a PDF.** `PdfService` in the viewer still needs Chromium for that.

## When the frontend changes

A change in the frontend shows in the `diagnostics` of the parsed pages, in one of these ways:

- **`dropped.textLength` rises suddenly on pages that nobody edited.** A rule now removes something that it didn't
  remove before.
- **`components` has a name that it didn't have before.** The frontend has a new kind of content. It may need a rule, or
  it may need none.
- **`foundBy` is not `id`.** The frontend has changed the element that contains the content.
- **Many pages get a new snapshot at the same time, and `meta.build` changed at that time.** Either the frontend changed
  the content of the pages, or a rule no longer matches the HTML that the frontend renders.

When that happens, save a page that shows the problem in `test/fixtures/pages/`, write a test that fails, and then
change the rule. The ingester passes every page to the sink exactly as it was served, gzipped (`gzippedHtml`). The
snapshots that were made with the old rule can therefore be made again with the new rule.

## Tests

- The tests are in `test/`, not next to the source files. They make no requests to other machines.
  `test/ingest/fakes.ts` has a `fetch` that responds from a table of URLs. `test/ingest/fakeOpenSearch.ts` has a
  `fetch` that answers like the parts of OpenSearch that the sink uses, and a bucket that stores in memory.
- `test/main.test.ts` starts the app as it is started in the image, as a process of its own, with a server in the test
  as both the revalidator proxy and the site. It checks that the parts are connected: the heartbeat, a paths event, a
  wipe-all event and the metrics.
- `pnpm test` runs with the variables in `.env.test`, because `src/env.ts` reads the environment when a test loads it.
- What a pod does when it gets SIGTERM has no test, because it takes 10 seconds, or 170 seconds when it has more left to
  capture than it has time for. Both were run by hand on 2026-11-29. Against the proxy's own code, an event that was
  sent 3 seconds after SIGTERM was captured, and the process exited with code 0 after 10 seconds. With an event of 100
  pages that took 3 seconds each, 56 pages were captured, `serve()` logged "Shutdown timed out, exiting anyway", and the
  process exited with code 1 170 seconds after SIGTERM.
- The tests of the replay are in `test/replay/`. `test/replay/fakeXp.ts` has a `fetch` that answers as XP's four archive
  services and the frontend's `/render-from-props` do, from content with versions that it keeps in memory. A test gives
  it pages, fragments and files, each with the versions it had and when. A version that was published later than it was
  saved also has the time of its commit, or its `publish.from`. The fake picks content for a time by the time each
  version was saved, the page itself too, as XP does. `test/replay/run.test.ts` runs
  `node src/replay/run.ts` as a process of its own, against that fake on a local port, into a directory. No test runs
  against XP itself. `setUp()` in `test/replay/setUp.ts` gives every replay in the tests an audit that keeps its lines
  in memory. The tests of the audit in OpenSearch run against `fakeOpenSearch()`.
- A test title states the behaviour in plain words, such as `test('removes empty elements', …)`.
- `pnpm test` runs Node with `--conditions=development`, which selects the development build of `@itsy/html`. That
  build checks the markup of each `html` template the first time it is rendered. It is also the only build in which
  `check()` from `@itsy/html/check` finds anything. The tests run `check()` on the document of each fixture page and on
  the index page of the directory sink. It reports markup that a browser would repair, an id that is used twice, a link
  to an id that is missing, and accessibility problems.
- `test/fixtures/pages/` has pages exactly as nav.no served them. Don't put anything there that this code produced.
  `test/fixtures/README.md` lists where each page is from, and shows how to record a new one.
- On 2026-11-27, 81 behaviours were removed from the source code, one at a time, and a test failed for each of them. Do
  the same for a new rule: remove the rule, and check that its test fails.
- On 2026-12-01, the same was done for the replay: 192 behaviours were removed from the code in `src/replay/`, one at a
  time. In the first round, no test failed for 21 of them. Most of the 21 were about where the time of a version ends.
  The first tests had no change to shared content from after the next version of the page, from after the page was
  unpublished, or from before the version. Each of the 21 has a test now, and a test fails for each of the 192.
- On 2026-12-03, the same was done for the audit of the replay: 133 behaviours were removed, one at a time, from
  `audit.ts` and from what the audit changed in `replay.ts`, `replayPage.ts`, `renderTimes.ts` and `run.ts`. Writing
  the list found seven behaviours that no test would have failed for, and the first round found one more: the clock
  that `createOpenSearchAudit()` uses when none is given. Each of the eight has a test now, and a test fails for each
  of the 133. A test of whether the replay waits for a line makes the audit slow, with `slowAudit()` from
  `test/replay/setUp.ts`. An audit in memory stores a line at once, so a replay that doesn't wait for the line stores
  the same lines, and no test fails.
- On 2026-12-03, the same was done for the time a version was published: 75 behaviours were removed, one at a time, from
  `xpClient.ts`, `replayPage.ts`, `renderTimes.ts` and `versionedFiles.ts`. The first round had 65 of them. Writing the
  list found seven behaviours that no test would have failed for, and the first round found one more: a version of
  shared content that was saved before a version of the page, and published while that version was the published one.
  Each of the eight has a test now. Nine more are for a version that XP can't return as of any time at which it was the
  published one, which got a line of its own in the audit after the first round. The last one is for the comparison in
  whole seconds. Reading the change again found that the replay compared in milliseconds what XP compares in whole
  seconds, and the test of it failed before that was corrected. A test fails for each of the 75. The fake XP makes a
  page for a time from the version that was saved last, as XP does. A replay that asks for a version as of a time after
  its next version was saved then stores the next version with a time before it was published, and a test fails.
- On 2026-12-04, the same was done for stopping a run and for the line `Replaying a page`: 34 behaviours were removed,
  one at a time, from `signals.ts`, `replay.ts` and `replayPage.ts`. One had no test that failed: the check before a
  version. Without it, the check before a render stopped the page, but only after XP had been asked for the next
  version and for what it uses. The test of it now checks that XP is not asked for that version. The handler in
  `run.ts`, and the timer that doesn't keep the process going, are tested by `test/replay/run.test.ts`, which sends
  SIGTERM to the process while it waits for a render.
- On 2026-12-08, the same was done for the check of the time of a commit: 44 behaviours were removed, one at a time,
  from `xpClient.ts`, `renderTimes.ts`, `replayPage.ts` and `run.ts`. In the first round, no test failed for one of
  them: the error described the first answer without the times, where it describes the last, and no test had two
  answers that differed. It has a test now, and a test fails for each of the 44. `fakeXp()` gives every version the id
  of a commit, and the time it was saved as the time of its commit when a test gives no other. `xp.omitCommitTimes()`
  makes it leave the times out. The test in `test/replay/run.test.ts` that reads the warnings waits one second, for the
  second attempt.
- A review of the first version found twelve bugs that its tests had missed. The bugs were in the handling of pages that
  move, of captures that run at the same time, and of titles built from several elements. Each bug now has a test that
  failed before the bug was fixed. Those tests follow the comment `Found by a review of the first version` in the test
  files. What the bugs have in common is more useful than the tests: the first tests only tried one page at a time, at
  one URL, with one element in each title.
- The full run against XP, on 2026-12-04, was the first over every page. It found that a file was missing for every
  page after the one that XP answered 404 or no version for, and that a file that was published again without a change
  was never stored. The tests for what was changed follow the comment `Found by the replay of 2026-12-04 in dev`. On
  2026-12-07, 13 behaviours were removed from what was changed in `versionedFiles.ts`, one at a time, and a test failed
  for each. The fake XP lists every version, and answers every request for a file, until a test tells it otherwise.
- The fourth run against XP, on 2026-12-01, showed a bug in what the replay logs, and none in what it stores: a
  detail named `time` replaced the time of the log line. No test read a log line the way the logger of the app writes
  it. The tests of the replay now log through `replayLogger()`, which throws for such a name.
- The third run against XP, on 2026-12-01, was the first with a page that links to files and a page with a long
  history. It found that no file of a page from 2019 was stored, and that one answer of 500 from XP stopped a page with
  287 versions. The tests for what was changed follow the comment `Found by the third run against XP`. The fake XP gave
  every file a version from before the page that links to it, and failed only when a test told it to.
- The first run against XP, on 2026-12-01, found two bugs that the tests had missed, with three pages. An office page
  was not rendered when its editorial page changed, and the parser removed the images of a page in nynorsk. Each has
  tests that failed before it was fixed, after the comment `Found by the first run against XP` in the test files. What
  the two have in common: every page in the tests was in bokmål, and all the content that a page showed was content
  that its raw content refers to by id. `test/fixtures/pages/` still has no page in another language than bokmål.
- The `console` blocks in the README are the recorded output of the commands. Run the commands again, and update the
  blocks, when a change affects what they print.
