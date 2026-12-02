// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createXpClient } from '../../src/replay/xpClient.ts';
import { fakeFetch, type Answer, type Call, type Route } from '../ingest/fakes.ts';
import { fakeXp, FRAGMENT, PAGE, PAGE_TYPE, RENDER, SECRET, XP } from './fakeXp.ts';

const SERVICES = `${XP}/_/service/no.nav.navno/externalArchive`;

const json = (body: unknown, status = 200): Answer => ({
	status,
	body: JSON.stringify(body),
	headers: { 'content-type': 'application/json' },
});

const header = (call: Call | undefined, name: string) => new Headers(call?.init?.headers).get(name);

// Parses the JSON body of a request that the fake fetch recorded
const sent = (call: Call | undefined) => {
	const body = call?.init?.body;
	return JSON.parse(typeof body === 'string' ? body : 'null') as { contentProps: Record<string, unknown> };
};

// A client for a table of URLs and their answers. A request that fails is sent again at once.
const clientFor = (routes: Record<string, Route>, retries = 0) => {
	const web = fakeFetch(routes);
	return {
		...web,
		client: createXpClient({ origin: XP, renderUrl: RENDER, secret: SECRET, fetch: web.fetch, retries, retryDelay: 0 }),
	};
};

const content = {
	contentRaw: { _id: PAGE, _versionKey: 'v2', data: {} },
	contentRenderProps: { _id: PAGE, type: PAGE_TYPE, data: { text: 'Innhold' } },
	versions: [
		{ versionId: 'v2', nodeId: PAGE, locale: 'no', timestamp: '2026-11-03T15:07:37.045790143Z' },
		{
			versionId: 'v1',
			nodeId: 'gammel-id',
			locale: 'en',
			timestamp: '2024-03-01T12:00:00Z',
			unpublishedTime: '2024-06-01T08:30:00.5Z',
		},
	],
	publicPath: '/aap',
};

describe('listing content', () => {
	test('returns the locales that XP has, and sends the secret', async () => {
		const { client, calls } = clientFor({ [`${SERVICES}/locales`]: json({ locales: ['no', 'nn', 'en', 'se'] }) });

		assert.deepEqual(await client.locales(), ['no', 'nn', 'en', 'se']);
		assert.equal(header(calls[0], 'secret'), SECRET);
	});

	test('rejects when the answer has no list of locales', async () => {
		const { client } = clientFor({ [`${SERVICES}/locales`]: json({ message: 'Hei' }) });

		await assert.rejects(client.locales(), { message: "XP's locales service returned no list of locales" });
	});

	test('reads the list of nodes in batches of 2000, each from the nextAfter of the one before, while hasMore is true', async () => {
		const { client, calls } = clientFor({
			[`${SERVICES}/nodeList?locale=en&after=&count=2000`]: json({
				nodes: [{ id: PAGE, locale: 'en', path: '/aap', type: PAGE_TYPE, publicPath: '/aap/en' }],
				nextAfter: '/content/www.nav.no/aap',
				hasMore: true,
			}),
			[`${SERVICES}/nodeList?locale=en&after=%2Fcontent%2Fwww.nav.no%2Faap&count=2000`]: json({
				nodes: [{ id: FRAGMENT, locale: 'en', path: '/fragmenter/kontakt', type: 'portal:fragment' }],
				nextAfter: '/content/www.nav.no/fragmenter/kontakt',
				hasMore: false,
			}),
		});

		assert.deepEqual(await client.listNodes('en'), [
			{ id: PAGE, locale: 'en', type: PAGE_TYPE, publicPath: '/aap/en' },
			{ id: FRAGMENT, locale: 'en', type: 'portal:fragment' },
		]);
		assert.equal(calls.length, 2);
	});

	test('calls onBatch after each batch, with the number of nodes that are listed so far', async () => {
		const { client } = clientFor({
			[`${SERVICES}/nodeList?locale=en&after=&count=2000`]: json({
				nodes: [
					{ id: PAGE, locale: 'en', path: '/aap', type: PAGE_TYPE, publicPath: '/aap/en' },
					{ id: FRAGMENT, locale: 'en', path: '/fragmenter/kontakt', type: 'portal:fragment' },
				],
				nextAfter: '/content/www.nav.no/fragmenter/kontakt',
				hasMore: true,
			}),
			[`${SERVICES}/nodeList?locale=en&after=%2Fcontent%2Fwww.nav.no%2Ffragmenter%2Fkontakt&count=2000`]: json({
				nodes: [{ id: 'aaaaaaaa-0000-4000-8000-000000000009', locale: 'en', path: '/sok', type: PAGE_TYPE }],
				nextAfter: '/content/www.nav.no/sok',
				hasMore: false,
			}),
		});
		const listed: number[] = [];

		await client.listNodes('en', (count) => listed.push(count));

		assert.deepEqual(listed, [2, 3]);
	});

	test('stops when XP answers that there is more, and returns the same nextAfter again', async () => {
		const { client, calls } = clientFor({
			[`${SERVICES}/nodeList?locale=no&after=&count=2000`]: json({ nodes: [], nextAfter: '', hasMore: true }),
		});

		assert.deepEqual(await client.listNodes('no'), []);
		assert.equal(calls.length, 1);
	});

	test('rejects when the answer has no list of nodes', async () => {
		const { client } = clientFor({ [`${SERVICES}/nodeList?locale=no&after=&count=2000`]: json({ message: 'Hei' }) });

		await assert.rejects(client.listNodes('no'), { message: "XP's nodeList service returned no list of nodes for no" });
	});
});

describe('fetching content', () => {
	test('returns the raw content, the render props, the public path, and the versions oldest first with their times in three decimals', async () => {
		const { client } = clientFor({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: json(content) });

		assert.deepEqual(await client.content(PAGE, 'no'), {
			raw: content.contentRaw,
			renderProps: content.contentRenderProps,
			versions: [
				{
					id: 'v1',
					// The id and the layer that XP gave the version, which are the ones to ask for it with
					contentId: 'gammel-id',
					locale: 'en',
					time: '2024-03-01T12:00:00.000Z',
					unpublishedAt: '2024-06-01T08:30:00.500Z',
				},
				{ id: 'v2', contentId: PAGE, locale: 'no', time: '2026-11-03T15:07:37.045Z' },
			],
			publicPath: '/aap',
		});
	});

	test('asks for a version as of a time with versionId, and with time in whole seconds', async () => {
		const { client, calls } = clientFor({});

		await client.content(PAGE, 'no', { id: 'v1', time: '2026-02-01T09:30:15.999Z' });

		assert.equal(calls[0]?.url, `${SERVICES}/content?id=${PAGE}&locale=no&versionId=v1&time=2026-02-01T09%3A30%3A15Z`);
	});

	test('returns undefined when XP answers 404', async () => {
		const { client } = clientFor({});

		assert.equal(await client.content(PAGE, 'no'), undefined);
	});

	test('returns no render props and no public path for content that is not a page', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${FRAGMENT}&locale=no`]: json({
				contentRaw: { _id: FRAGMENT },
				contentRenderProps: null,
				versions: [],
			}),
		});

		assert.deepEqual(await client.content(FRAGMENT, 'no'), { raw: { _id: FRAGMENT }, versions: [] });
	});

	test('uses the id and the locale that were asked for, for a version that XP gives neither', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=nn`]: json({
				contentRaw: {},
				versions: [{ versionId: 'v1', timestamp: '2026-01-01T00:00:00Z' }],
			}),
		});

		assert.deepEqual((await client.content(PAGE, 'nn'))?.versions, [
			{ id: 'v1', contentId: PAGE, locale: 'nn', time: '2026-01-01T00:00:00.000Z' },
		]);
	});

	test('takes the valueItems of the raw content when the render props have an empty list of them', async () => {
		const valueItems = [{ key: 'grunnbelop', numberValue: 130160 }];
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: json({
				contentRaw: { data: { valueItems } },
				contentRenderProps: { data: { valueItems: [], title: 'Grunnbeløp' } },
				versions: [],
			}),
		});

		assert.deepEqual((await client.content(PAGE, 'no'))?.renderProps, { data: { valueItems, title: 'Grunnbeløp' } });
	});

	test('leaves the render props as they are when their valueItems is not empty, and when they have none', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: json({
				contentRaw: { data: { valueItems: [{ key: 'fra-innholdet' }] } },
				contentRenderProps: { data: { valueItems: [{ key: 'fra-props' }] } },
				versions: [],
			}),
			[`${SERVICES}/content?id=${FRAGMENT}&locale=no`]: json({
				contentRaw: { data: { valueItems: [{ key: 'fra-innholdet' }] } },
				contentRenderProps: { data: { title: 'Uten liste' } },
				versions: [],
			}),
		});

		assert.deepEqual((await client.content(PAGE, 'no'))?.renderProps, { data: { valueItems: [{ key: 'fra-props' }] } });
		assert.deepEqual((await client.content(FRAGMENT, 'no'))?.renderProps, { data: { title: 'Uten liste' } });
	});

	test('rejects when the answer is not content, or has a version with a time that cannot be read', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: json({ versions: 'ingen' }),
			[`${SERVICES}/content?id=${FRAGMENT}&locale=no`]: json({
				contentRaw: {},
				versions: [{ versionId: 'v1', timestamp: 'i går' }],
			}),
		});

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP answered something that isn't content for ${PAGE}:no`,
		});
		await assert.rejects(client.content(FRAGMENT, 'no'), {
			message: `XP sent a time that can't be read for ${FRAGMENT}:no: i går`,
		});
	});
});

describe('fetching a file', () => {
	test('returns the bytes of a version of a file, and its media type without parameters', async () => {
		const { client, calls } = clientFor({
			[`${SERVICES}/attachment?id=${PAGE}&locale=no&versionId=m1`]: {
				body: 'PDF',
				headers: { 'content-type': 'application/pdf; charset=binary' },
			},
		});

		const file = await client.attachment(PAGE, 'no', 'm1');

		assert.deepEqual(file, { bytes: new Uint8Array(Buffer.from('PDF')), mediaType: 'application/pdf' });
		assert.equal(header(calls[0], 'secret'), SECRET);
	});

	test('rejects when XP has no file for the version, and does not ask again', async () => {
		const { client, calls } = clientFor({}, 2);

		await assert.rejects(client.attachment(PAGE, 'no', 'm1'), { message: `XP has no file for ${PAGE}:no:m1` });
		assert.equal(calls.length, 1);
	});
});

describe('rendering', () => {
	test('posts the render props to the frontend with the layer and noRedirect, and returns the HTML', async () => {
		const { client, calls } = clientFor({ [RENDER]: { body: '<html><p>Innhold</p></html>' } });

		const html = await client.render({ _id: PAGE, data: { text: 'Innhold' } }, 'nn');

		assert.equal(html, '<html><p>Innhold</p></html>');
		assert.equal(calls[0]?.init?.method, 'POST');
		assert.equal(header(calls[0], 'secret'), SECRET);
		assert.equal(header(calls[0], 'content-type'), 'application/json');
		assert.deepEqual(sent(calls[0]), {
			contentProps: { contentLayer: 'nn', _id: PAGE, data: { text: 'Innhold' }, noRedirect: true },
		});
	});

	test('keeps the contentLayer that XP has put in the render props', async () => {
		const { client, calls } = clientFor({ [RENDER]: { body: '' } });

		await client.render({ _id: PAGE, contentLayer: 'no' }, 'nn');

		assert.equal(sent(calls[0]).contentProps.contentLayer, 'no');
	});

	test('rejects with the status when the frontend answers with an error', async () => {
		const { client } = clientFor({ [RENDER]: { status: 500 } });

		await assert.rejects(client.render({ _id: PAGE }, 'no'), {
			message: `The frontend answered 500 when rendering ${PAGE}`,
		});
	});

	test('rejects at once when the frontend answers 404, which it does for a wrong secret', async () => {
		const { client, calls } = clientFor({}, 2);

		await assert.rejects(client.render({ _id: PAGE }, 'no'), /answered 404 when rendering .* wrong secret/);
		assert.equal(calls.length, 1);
	});
});

describe('a request that fails', () => {
	test('is sent again, and the answer of the attempt that works is returned', async () => {
		let attempts = 0;
		const { client } = clientFor(
			{
				[`${SERVICES}/locales`]: () => {
					attempts += 1;
					return attempts < 3 ? { status: 503 } : json({ locales: ['no'] });
				},
			},
			2
		);

		assert.deepEqual(await client.locales(), ['no']);
		assert.equal(attempts, 3);
	});

	// Found by the third run against XP, on 2026-12-01: XP answered 500 for one version of a form, and the log had the
	// status and nothing about why
	test('adds what a failed answer says about why: the msg or the message of its JSON', async () => {
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=xx`]: json({ msg: 'Invalid locale specified: xx' }, 400),
			[`${SERVICES}/locales`]: json({ message: 'Not authorized' }, 401),
			[`${SERVICES}/nodeList?locale=no&after=&count=2000`]: json({ error: 'Annet' }, 500),
		});

		await assert.rejects(client.content(PAGE, 'xx'), {
			message: `XP's content service answered 400 for ${PAGE}:xx: Invalid locale specified: xx`,
		});
		await assert.rejects(client.locales(), {
			message: "XP's locales service answered 401 for the list of locales: Not authorized",
		});
		// JSON with neither of the two is added as it is
		await assert.rejects(client.listNodes('no'), {
			message: 'XP\'s nodeList service answered 500 for no: {"error":"Annet"}',
		});
	});

	// As XP in dev answered each 500 in the fourth run, on 2026-12-01: with the error page of the site. The first 300
	// characters of its text were its menu.
	test('adds only the title of an HTML error page that has one', async () => {
		const errorPage =
			'<!DOCTYPE html><html lang="no"><head><meta charset="utf-8"><title>\n  Feilside - www.nav.no </title></head><body>' +
			'<ul><li>Høykontrast</li><li>Skriftstørrelse</li></ul><h1>Oops, noe gikk galt</h1></body></html>';
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: {
				status: 500,
				body: errorPage,
				headers: { 'content-type': 'text/html' },
			},
		});

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP's content service answered 500 for ${PAGE}:no: Feilside - www.nav.no`,
		});
	});

	test('adds the text of an HTML error page without a title as one line, without its markup, comments, script and styles', async () => {
		const errorPage =
			'<html><head><style>h1 { color: red }</style><script>if (1 < 2) report("<p>")</script></head>\n<body>' +
			'<!--[if lt IE 9]> <p>Gammel nettleser</p> <![endif]-->' +
			'<h1>500 - Internal Server Error</h1>\n\t<p>TypeError: Cannot read property "data" from undefined</p></body></html>';
		const { client } = clientFor({
			[`${SERVICES}/content?id=${PAGE}&locale=no`]: {
				status: 500,
				body: errorPage,
				headers: { 'content-type': 'text/html' },
			},
		});

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP's content service answered 500 for ${PAGE}:no: 500 - Internal Server Error TypeError: Cannot read property "data" from undefined`,
		});
	});

	test('adds at most the first 300 characters of what a failed answer says', async () => {
		const { client } = clientFor({ [RENDER]: { status: 500, body: 'x'.repeat(301) } });

		await assert.rejects(client.render({ _id: PAGE }, 'no'), {
			message: `The frontend answered 500 when rendering ${PAGE}: ${'x'.repeat(300)}…`,
		});
	});

	test('rejects with the service, the status and what was asked for when every attempt has failed', async () => {
		const { client, calls } = clientFor({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: { status: 502 } }, 2);

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP's content service answered 502 for ${PAGE}:no`,
		});
		assert.equal(calls.length, 3);
	});

	test('is sent again when the answer is cut short, so that its JSON cannot be read', async () => {
		let attempts = 0;
		const { client } = clientFor(
			{
				[`${SERVICES}/locales`]: () => {
					attempts += 1;
					return attempts === 1
						? { body: '{"locales":["no"', headers: { 'content-type': 'application/json' } }
						: json({ locales: ['no'] });
				},
			},
			1
		);

		assert.deepEqual(await client.locales(), ['no']);
	});

	test('is sent again when no answer comes, and rejects with what was asked for and the reason', async () => {
		let attempts = 0;
		const client = createXpClient({
			origin: XP,
			renderUrl: RENDER,
			secret: SECRET,
			fetch: async () => {
				attempts += 1;
				throw new TypeError('fetch failed');
			},
			retries: 2,
			retryDelay: 0,
		});

		await assert.rejects(client.content(PAGE, 'no'), {
			message: `XP's content service did not answer (fetch failed) for ${PAGE}:no`,
		});
		assert.equal(attempts, 3);
		await assert.rejects(client.render({ _id: PAGE }, 'no'), {
			message: `The frontend did not answer (fetch failed) when rendering ${PAGE}`,
		});
	});

	test('gives up on an answer that has not come after `timeout` milliseconds', async () => {
		const client = createXpClient({
			origin: XP,
			renderUrl: RENDER,
			secret: SECRET,
			// Answers only when the request is given up
			fetch: (_, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
				}),
			timeout: 5,
			retries: 0,
		});

		await assert.rejects(
			client.locales(),
			/^Error: XP's locales service did not answer \(.*timeout.*\) for the list of locales$/
		);
	});

	test('is not sent again for an answer in the 400s, which would be the same the next time', async () => {
		const { client, calls } = clientFor({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: { status: 400 } }, 2);

		await assert.rejects(client.content(PAGE, 'no'), /answered 400/);
		assert.equal(calls.length, 1);
	});

	test('is sent again for 429', async () => {
		const { client, calls } = clientFor({ [`${SERVICES}/content?id=${PAGE}&locale=no`]: { status: 429 } }, 1);

		await assert.rejects(client.content(PAGE, 'no'), /answered 429/);
		assert.equal(calls.length, 2);
	});
});

test('the fake XP answers 401 without the secret, as XP does', async () => {
	const xp = fakeXp([]);
	const client = createXpClient({ origin: XP, renderUrl: RENDER, secret: 'feil', fetch: xp.fetch, retries: 0 });

	await assert.rejects(client.locales(), {
		message: "XP's locales service answered 401 for the list of locales: Not authorized",
	});
});
