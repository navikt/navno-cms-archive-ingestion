// A fake Enonic XP and a fake frontend for the tests of the replay: a `fetch` that answers from content kept in memory.
import { createHash } from 'node:crypto';
import { document } from '../parser/page.ts';

export const XP = 'https://xp.test';
export const RENDER = 'http://frontend.test/render-from-props';
export const SECRET = 'hemmelig';
export const PUBLIC_ORIGIN = 'https://www.nav.no';

const SERVICES_PATH = '/_/service/no.nav.navno/externalArchive/';
const RENDER_PATH = '/render-from-props';

/** One version of content in the fake XP. */
export type FakeVersion = {
	id: string;
	/** When the version was saved */
	time: string;
	/**
	 * The content of the version, as HTML. Two placeholders in it stand for other content:
	 *
	 * - `{<content id>}` is replaced by the HTML of that content as it was at the time the version is rendered as of
	 * - `{file:<content id>}` is replaced by the URL of that file, with its fingerprint
	 */
	html?: string;
	/** For a file: its bytes in this version, as text */
	bytes?: string;
	/** When the content was unpublished after this version */
	unpublishedTime?: string;
	/**
	 * The time of the commit that published the version. XP lists it as `committedTime`. When it is not given, it is the
	 * time the version was saved, as for a version that was published when it was saved. Null for a version that XP
	 * lists without it.
	 */
	committedTime?: string | null;
	/** The `publish.from` of the version, when it was scheduled for a later time. XP lists it as `publishFromTime`. */
	publishFrom?: string;
	/**
	 * Where the site served this version, when that is not the `publicPath` of the content. Null for a version that XP
	 * has render props for and no public path, as when the content had a type that is not a page.
	 */
	publicPath?: string | null;
	/** For a version from before XP got layers: the id and the layer the version has to be asked for with */
	nodeId?: string;
	locale?: string;
	/** True for a version that XP has neither render props nor a public path for, as when the content was not a page then */
	notAPage?: boolean;
	/** True for a version that XP has a public path for and no render props */
	withoutRenderProps?: boolean;
	/**
	 * True for a version that XP leaves out of its list of versions, as it does for a version that has the same
	 * `modifiedTime` as the version before it: a file that was published again as it was, for example
	 */
	unlisted?: boolean;
};

/** A piece of content in the fake XP: a page, shared content such as a fragment, or a file. */
export type FakeContent = {
	id: string;
	type: string;
	/** The layers the content is localized in. `['no']` when not given. */
	locales?: string[];
	/** Where the site serves the content. Only a page has it. */
	publicPath?: string;
	/**
	 * For an office page: the id of the editorial page that XP finds for it with a query. The render props of the
	 * office page have that page as `editorial`, with its content as it was at the time, and the frontend renders it
	 * after the content of the office page. The raw content of the office page doesn't have the id.
	 */
	editorial?: string;
	/** The versions, oldest first */
	versions: FakeVersion[];
	/** False for content that is not published now, so that `nodeList` doesn't list it */
	listed?: boolean;
	/** For a file: its name and its media type */
	fileName?: string;
	mediaType?: string;
};

/** One request that the fake answered. */
export type FakeRequest = {
	/** `locales`, `nodeList`, `content` or `attachment` for a service of XP, and `render` for the frontend */
	to: string;
	/** The query parameters of a request to XP */
	params: Record<string, string>;
	/** The `contentProps` that were posted to the frontend */
	props?: Record<string, unknown>;
};

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// XP compares times in whole seconds
const seconds = (time: string) => Math.floor(Date.parse(time) / 1000);

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');

/**
 * Makes a fake XP and a fake frontend. `fetch` answers the four archive services of XP and the frontend's
 * `/render-from-props`, on any origin, and records every request.
 *
 * It follows the real ones in what the replay depends on:
 *
 * - Every request needs the secret. XP answers 401 without it, and the frontend 404.
 * - `content` lists the versions newest first, and returns a version with what it uses as it was at `time`. It reads
 *   times in whole seconds.
 * - `content` lists every version that it is given, also one that was never public: the fake leaves no version out
 *   for its times. A version has a `commitId`, and the `committedTime` that the test gave it, or the time it was saved
 *   when the test gave none. It has the `publishFromTime` that the test gave it. A version that the test marks
 *   `unlisted` is left out of the list, and is still the raw content when it is the latest.
 * - Without `versionId`, `content` answers with the latest version as the raw content, with the time it was saved as
 *   `_ts` and its `publish.from`.
 * - `content` picks content for a time by the time each version was saved, and not by the time it was published. That
 *   goes for what a version uses, and for the page itself: the render props for a time are made from the version of
 *   the page that was saved last at that time, whatever version was asked for. The raw content and the public path are
 *   those of the version that was asked for.
 * - In a layer where content is not localized, `content` lists only the latest version.
 * - The render props of an office page have its editorial page as `editorial`. XP finds that page with a query, so
 *   the fields of `editorial` itself are as they are now, and its content is as it was at `time`.
 * - The frontend renders a page with the HTML of the props in its content root, with the `contentId` and
 *   `contentLayer` meta tags, and with the props in `__NEXT_DATA__`.
 *
 * @example
 * ```ts
 * const xp = fakeXp([
 * 	{
 * 		id: PAGE,
 * 		type: 'no.nav.navno:content-page-with-sidemenus',
 * 		publicPath: '/dagpenger',
 * 		versions: [{ id: 'v1', time: '2026-01-01T00:00:00Z', html: `<h1>Dagpenger</h1>{${FRAGMENT}}` }],
 * 	},
 * 	{
 * 		id: FRAGMENT,
 * 		type: 'portal:fragment',
 * 		versions: [
 * 			{ id: 'f1', time: '2025-12-01T00:00:00Z', html: '<p>Ring 55 55 33 33</p>' },
 * 			{ id: 'f2', time: '2026-02-01T00:00:00Z', html: '<p>Ring 55 55 33 34</p>' },
 * 		],
 * 	},
 * ]);
 *
 * // The page as it was on 15 February has the fragment from 1 February
 * await xp.fetch(`${XP}/_/service/no.nav.navno/externalArchive/content?id=${PAGE}&locale=no&versionId=v1&time=2026-02-15T00:00:00Z`, { headers: { secret: SECRET } });
 * // { contentRaw: { … }, contentRenderProps: { _id: PAGE, data: { html: '<h1>Dagpenger</h1><p>Ring 55 55 33 34</p>' } }, versions: [ … ], publicPath: '/dagpenger' }
 * ```
 *
 * @param options.locales The locales that the `locales` service returns. When not given, every locale that content
 *   is localized in, with `no` first.
 * @param options.nodesPerAnswer The most nodes `nodeList` returns in one answer, to test that the list is read in
 *   batches
 * @param options.linkFingerprints `'as-of-time'` writes a link to a file with the fingerprint of the version of the
 *   file from the time of the render. `'latest'` writes it with the fingerprint of the latest version.
 */
export const fakeXp = (
	contents: FakeContent[],
	{
		locales,
		nodesPerAnswer = Infinity,
		linkFingerprints = 'as-of-time',
	}: { locales?: string[]; nodesPerAnswer?: number; linkFingerprints?: 'as-of-time' | 'latest' } = {}
) => {
	const requests: FakeRequest[] = [];
	const rendered: string[] = [];
	// How many requests are being answered now, and the most there have been at the same time
	let inFlight = 0;
	let mostInFlight = 0;
	// The answers to give instead of the usual ones: for the next `times` requests whose URL has `urlPart` in it
	const failures: { urlPart: string; status: number; times: number }[] = [];
	// The answers from `content` that list their versions without `committedTime`: the next `times` answers for a URL
	// that has `urlPart` in it
	const omissions: { urlPart: string; times: number }[] = [];

	const localesOf = (content: FakeContent) => content.locales ?? ['no'];
	const allLocales = () => locales ?? [...new Set(['no', ...contents.flatMap(localesOf)])];

	// Finds content by its id, or by the id that one of its versions has to be asked for with
	const contentOf = (id: string) =>
		contents.find((content) => content.id === id || content.versions.some((version) => version.nodeId === id));

	// The version that XP picks for a time: the last one that was saved at or before it, also when that version was
	// published later
	const versionAt = (content: FakeContent, time: string) =>
		content.versions.findLast((version) => seconds(version.time) <= seconds(time));

	const fileUrl = (file: FakeContent, time: string): string => {
		const version = linkFingerprints === 'latest' ? file.versions.at(-1) : versionAt(file, time);
		return `/_/attachment/download/${file.id}:${sha1(version?.bytes ?? '')}/${file.fileName ?? 'fil.pdf'}`;
	};

	// Replaces the placeholders in the HTML of a version with the content they stand for, as it was at `time`
	const withContentAt = (html: string, time: string): string =>
		html
			.replace(/\{file:([0-9a-f-]{36})\}/g, (_, id: string) => {
				const file = contentOf(id);
				return file ? fileUrl(file, time) : '/_/error/404';
			})
			.replace(/\{([0-9a-f-]{36})\}/g, (_, id: string) => {
				const used = contentOf(id);
				const version = used && versionAt(used, time);
				return version ? withContentAt(version.html ?? '', time) : '';
			});

	const answerContent = (params: URLSearchParams, withoutCommitTimes: boolean): Response => {
		const id = params.get('id') ?? '';
		const locale = params.get('locale') ?? '';
		const versionId = params.get('versionId');
		const content = contentOf(id);
		const version = versionId
			? content?.versions.find((candidate) => candidate.id === versionId)
			: content?.versions.at(-1);
		if (!content || !version) return json({ msg: `Content not found for ${id}/${locale}/${versionId}` }, 404);
		if (params.has('time') && !versionId)
			return json({ msg: 'Parameter time can only be used together with versionId' }, 400);

		const time = params.get('time') ?? version.time;
		// The version that the render props are made from. With `time`, XP looks the page up by its id as of that
		// time, and finds the oldest version for a time before the first one.
		const renderedVersion = params.has('time') ? (versionAt(content, time) ?? content.versions[0] ?? version) : version;
		const publicPath = version.publicPath === null ? undefined : (version.publicPath ?? content.publicPath);
		const editorial = content.editorial === undefined ? undefined : contentOf(content.editorial);
		const isLocalized = localesOf(content).includes(locale) || version.locale === locale;
		// In a layer where the content is not localized, XP has no complete list of its versions
		const listed = (isLocalized ? content.versions : content.versions.slice(-1)).filter(
			(candidate) => !candidate.unlisted
		);

		return json({
			contentRaw: {
				_id: version.nodeId ?? content.id,
				_path: `/content/www.nav.no${content.publicPath ?? `/${content.id}`}`,
				_versionKey: version.id,
				_ts: version.time,
				publish: { from: version.publishFrom ?? version.time },
				type: content.type,
				data: { html: version.html ?? '' },
			},
			contentRenderProps:
				content.publicPath && !version.notAPage && !version.withoutRenderProps
					? {
							_id: version.nodeId ?? content.id,
							type: content.type,
							data: { html: withContentAt(renderedVersion.html ?? '', time) },
							...(editorial && {
								editorial: {
									_id: editorial.id,
									type: editorial.type,
									modifiedTime: editorial.versions.at(-1)?.time,
									data: { html: withContentAt(versionAt(editorial, time)?.html ?? '', time) },
								},
							}),
						}
					: null,
			versions: listed
				.map((candidate) => {
					const listedVersion: Record<string, string> = {
						versionId: candidate.id,
						nodeId: candidate.nodeId ?? content.id,
						locale: candidate.locale ?? locale,
						timestamp: candidate.time,
						commitId: `commit-${candidate.id}`,
					};
					const committedTime = candidate.committedTime === undefined ? candidate.time : candidate.committedTime;
					if (candidate.unpublishedTime) listedVersion.unpublishedTime = candidate.unpublishedTime;
					if (committedTime !== null && !withoutCommitTimes) listedVersion.committedTime = committedTime;
					if (candidate.publishFrom) listedVersion.publishFromTime = candidate.publishFrom;
					return listedVersion;
				})
				.toReversed(),
			...(publicPath && !version.notAPage ? { publicPath } : {}),
		});
	};

	const answerNodeList = (params: URLSearchParams): Response => {
		const locale = params.get('locale') ?? '';
		const after = Number(params.get('after') || 0);
		const count = Math.min(Number(params.get('count') ?? 1000), nodesPerAnswer);
		const listed = contents.filter((content) => content.listed !== false && localesOf(content).includes(locale));
		const batch = listed.slice(after, after + count);

		return json({
			nodes: batch.map((content) => ({
				id: content.id,
				locale,
				path: content.publicPath ?? `/${content.id}`,
				type: content.type,
				...(content.publicPath ? { publicPath: content.publicPath } : {}),
			})),
			count,
			nextAfter: String(after + batch.length),
			hasMore: batch.length === count,
		});
	};

	const answerAttachment = (params: URLSearchParams): Response => {
		const file = contentOf(params.get('id') ?? '');
		const version = file?.versions.find((candidate) => candidate.id === params.get('versionId'));
		if (!file || version?.bytes === undefined) return json({ msg: 'Content not found' }, 404);
		return new Response(version.bytes, { headers: { 'content-type': file.mediaType ?? 'application/pdf' } });
	};

	const answerRender = (body: unknown): Response => {
		const props = (body as { contentProps?: Record<string, unknown> } | null)?.contentProps;
		if (!props) return new Response('Missing contentProps in request body', { status: 400 });

		const { html: ownHtml } = props.data as { html: string };
		const editorial = props.editorial as { data: { html: string } } | undefined;
		const html = ownHtml + (editorial?.data.html ?? '');
		const layer =
			typeof props.contentLayer === 'string' ? `<meta name="contentLayer" content="${props.contentLayer}">` : '';
		const head = `<meta name="contentId" content="${String(props._id)}">${layer}`;
		// Next.js writes the props of the page in the page, for the browser. `<` is written as \u003c in it.
		const pageData = JSON.stringify({ buildId: 'fake-build', props: { pageProps: { content: props } } });
		const tail = `<script id="__NEXT_DATA__" type="application/json">${pageData.replaceAll('<', '\\u003c')}</script>`;
		const page = document(html, { head, tail });
		rendered.push(page);
		return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } });
	};

	const answer = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
		const isFrontend = url.pathname === RENDER_PATH;
		const to = isFrontend ? 'render' : url.pathname.replace(SERVICES_PATH, '');
		const props = (body as { contentProps?: Record<string, unknown> } | undefined)?.contentProps;
		requests.push({ to, params: Object.fromEntries(url.searchParams), ...(props ? { props } : {}) });

		if (new Headers(init?.headers).get('secret') !== SECRET) {
			return isFrontend ? new Response('Not found', { status: 404 }) : json({ message: 'Not authorized' }, 401);
		}

		const failure = failures.find((candidate) => candidate.times > 0 && url.href.includes(candidate.urlPart));
		if (failure) {
			failure.times -= 1;
			return json({ message: 'Fake failure' }, failure.status);
		}

		if (isFrontend) return answerRender(body);
		if (to === 'locales') return json({ locales: allLocales() });
		if (to === 'nodeList') return answerNodeList(url.searchParams);
		if (to === 'content') {
			const omission = omissions.find((candidate) => candidate.times > 0 && url.href.includes(candidate.urlPart));
			if (omission) omission.times -= 1;
			return answerContent(url.searchParams, omission !== undefined);
		}
		if (to === 'attachment') return answerAttachment(url.searchParams);
		return json({}, 404);
	};

	const fetch: typeof globalThis.fetch = async (input, init) => {
		inFlight += 1;
		mostInFlight = Math.max(mostInFlight, inFlight);
		try {
			// An answer takes a moment, as it does from a server. A request that is sent in that time is in flight at
			// the same time as this one.
			await new Promise((resolve) => {
				setImmediate(resolve);
			});
			return await answer(input, init);
		} finally {
			inFlight -= 1;
		}
	};

	return {
		fetch,
		/** The content of the fake. A test can change it between two runs, as editors change XP. */
		contents,
		requests,
		/** Every page that the frontend rendered, as the HTML it answered with, in order */
		rendered,
		/** The most requests that were being answered at the same time */
		mostInFlight: () => mostInFlight,
		/** The requests that were made to one service of XP, or to the frontend with `'render'` */
		requestsTo: (to: string) => requests.filter((request) => request.to === to),
		/**
		 * Makes the next requests whose URL has `urlPart` in it answer with `status`: all of them, or the next `times`.
		 *
		 * `xp.fail('versionId=v2', 500)` makes XP answer 500 for the version `v2`. `xp.fail('/render-from-props', 500, 1)`
		 * makes the frontend answer 500 once.
		 */
		fail: (urlPart: string, status: number, times = Infinity) => {
			failures.push({ urlPart, status, times });
		},
		/**
		 * Makes the next answers from `content` whose URL has `urlPart` in it list their versions without
		 * `committedTime`: all of them, or the next `times`. The versions keep their `commitId`.
		 *
		 * `xp.omitCommitTimes(`id=${FRAGMENT}`)` makes XP send no time of a commit for the fragment.
		 * `xp.omitCommitTimes('/content?', 1)` makes the next answer from `content` have none.
		 */
		omitCommitTimes: (urlPart: string, times = Infinity) => {
			omissions.push({ urlPart, times });
		},
		/** Makes every request answer as usual again. */
		recover: () => {
			failures.length = 0;
			omissions.length = 0;
		},
	};
};

/** The URL of a file in the fake XP, as a page links to it: with the SHA-1 of `bytes` as its fingerprint. */
export const linkTo = (fileId: string, bytes: string, fileName = 'fil.pdf') =>
	`${PUBLIC_ORIGIN}/_/attachment/download/${fileId}:${sha1(bytes)}/${fileName}`;

/** Content ids for the tests. An id in XP is a UUID, and the replay finds the ids in raw content by that form. */
export const PAGE = 'aaaaaaaa-0000-4000-8000-000000000001';
export const OTHER_PAGE = 'aaaaaaaa-0000-4000-8000-000000000002';
export const FRAGMENT = 'bbbbbbbb-0000-4000-8000-000000000001';
export const GLOBAL_VALUE = 'cccccccc-0000-4000-8000-000000000001';
export const FILE = 'dddddddd-0000-4000-8000-000000000001';

export const PAGE_TYPE = 'no.nav.navno:content-page-with-sidemenus';
