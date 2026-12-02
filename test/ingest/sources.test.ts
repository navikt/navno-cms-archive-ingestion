// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createSiteSource, createXpSource, fetchXpTargets, fetchSitemapTargets } from '../../src/ingest.ts';
import { fakeFetch, type Call, type Route } from './fakes.ts';

const header = (init: RequestInit | undefined, name: string) => new Headers(init?.headers).get(name);

const json = (body: unknown): Route => ({
	body: JSON.stringify(body),
	headers: { 'content-type': 'application/json' },
});

// Parses the JSON body of a request that the fake fetch recorded
const sent = (call: Call | undefined) => {
	const body = call?.init?.body;
	return JSON.parse(typeof body === 'string' ? body : 'null') as { contentProps: { data: Record<string, unknown> } };
};

const fromSite = (routes: Record<string, Route>, origin = 'https://www.nav.no', publicOrigin?: string) => {
	const web = fakeFetch(routes);
	return {
		...web,
		source: createSiteSource({ origin, fetch: web.fetch, ...(publicOrigin ? { publicOrigin } : {}) }),
	};
};

describe('createSiteSource', () => {
	test('returns status "page" with the URL and HTML, fetched with accept: text/html, a user-agent and redirect: manual', async () => {
		const { source, calls } = fromSite({ 'https://www.nav.no/aap': { body: '<p>Innhold</p>' } });

		assert.deepEqual(await source.fetch({ path: '/aap' }), {
			status: 'page',
			url: 'https://www.nav.no/aap',
			html: '<p>Innhold</p>',
		});
		assert.equal(calls[0]?.init?.redirect, 'manual');
		assert.equal(header(calls[0]?.init, 'accept'), 'text/html');
		assert.equal(header(calls[0]?.init, 'user-agent'), 'navno-cms-archive-ingestion');
	});

	test('returns status "gone" with the URL when the site answers 404 or 410', async () => {
		const { source } = fromSite({ 'https://www.nav.no/fjernet': { status: 410 } });

		assert.deepEqual(await source.fetch({ path: '/finnes-ikke' }), {
			status: 'gone',
			url: 'https://www.nav.no/finnes-ikke',
		});
		assert.deepEqual(await source.fetch({ path: '/fjernet' }), { status: 'gone', url: 'https://www.nav.no/fjernet' });
	});

	test('returns status "redirect" for a 301 or 307, with the location header resolved to an absolute URL', async () => {
		const { source } = fromSite({
			'https://www.nav.no/gammel': { status: 307, headers: { location: '/ny?a=1#del' } },
			'https://www.nav.no/ut': { status: 301, headers: { location: 'https://arbeidsplassen.nav.no/stillinger' } },
		});

		assert.deepEqual(await source.fetch({ path: '/gammel' }), {
			status: 'redirect',
			url: 'https://www.nav.no/gammel',
			location: 'https://www.nav.no/ny?a=1#del',
		});
		assert.equal(
			((await source.fetch({ path: '/ut' })) as { location: string }).location,
			'https://arbeidsplassen.nav.no/stillinger'
		);
	});

	test('fetches from origin and returns the URL and the redirect location with publicOrigin instead', async () => {
		const { source, calls } = fromSite(
			{
				'http://nav-enonicxp-frontend/aap': { body: '<p>Innhold</p>' },
				'http://nav-enonicxp-frontend/gammel': { status: 307, headers: { location: '/ny' } },
			},
			'http://nav-enonicxp-frontend',
			'https://www.nav.no'
		);

		assert.equal(((await source.fetch({ path: '/aap' })) as { url: string }).url, 'https://www.nav.no/aap');
		assert.equal(calls[0]?.url, 'http://nav-enonicxp-frontend/aap');
		assert.equal(((await source.fetch({ path: '/gammel' })) as { location: string }).location, 'https://www.nav.no/ny');
	});

	test('returns status "not-a-page" when the content-type is not HTML, such as application/pdf', async () => {
		const { source } = fromSite({
			'https://www.nav.no/tall.pdf': { body: 'PDF', headers: { 'content-type': 'application/pdf' } },
		});

		assert.deepEqual(await source.fetch({ path: '/tall.pdf' }), {
			status: 'not-a-page',
			url: 'https://www.nav.no/tall.pdf',
		});
	});

	test('rejects with the error "<URL> answered 503" when the site answers 503', async () => {
		const { source } = fromSite({ 'https://www.nav.no/aap': { status: 503 } });

		await assert.rejects(source.fetch({ path: '/aap' }), { message: 'https://www.nav.no/aap answered 503' });
	});

	test('rejects a target with an id, and a path that starts with // or is a full URL, without sending a request', async () => {
		const { source, calls } = fromSite({});

		await assert.rejects(source.fetch({ id: 'abc', locale: 'no' }), /fetches by path/);
		await assert.rejects(source.fetch({ path: '//example.com/aap' }), { message: 'Not a path: //example.com/aap' });
		await assert.rejects(source.fetch({ path: 'https://example.com/aap' }), /Not a path/);
		assert.deepEqual(calls, []);
	});
});

describe('createXpSource', () => {
	const CONTENT = 'https://xp.test/_/service/no.nav.navno/externalArchive/content';
	const RENDER = 'http://frontend.test/render-from-props';
	const content = {
		contentRaw: { _id: 'abc-123', _path: '/content/www.nav.no/no/person/aap', _versionKey: 'v-2', data: {} },
		contentRenderProps: { _id: 'abc-123', type: 'no.nav.navno:main-article', data: { text: 'Innhold' } },
		versions: [
			{ versionId: 'v-2', timestamp: '2026-11-03T15:07:37Z' },
			{ versionId: 'v-1', timestamp: '2024-03-01T12:00:00Z' },
		],
	};
	const from = (routes: Record<string, Route>) => {
		const web = fakeFetch(routes);
		return {
			...web,
			source: createXpSource({ origin: 'https://xp.test', renderUrl: RENDER, secret: 'hemmelig', fetch: web.fetch }),
		};
	};

	test('fetches content from XP, posts its render props with noRedirect to the frontend, and sends the secret to both', async () => {
		const { source, calls } = from({
			[`${CONTENT}?id=abc-123&locale=nn&versionId=v-2`]: json(content),
			[RENDER]: { body: '<html><p>Innhold</p></html>' },
		});

		assert.deepEqual(await source.fetch({ id: 'abc-123', locale: 'nn', versionId: 'v-2' }), {
			status: 'page',
			url: 'https://www.nav.no/no/person/aap',
			html: '<html><p>Innhold</p></html>',
			contentInfo: { contentId: 'abc-123', layer: 'nn', versionId: 'v-2', versionTime: '2026-11-03T15:07:37Z' },
		});

		const [asked, rendered] = calls;
		assert.equal(header(asked?.init, 'secret'), 'hemmelig');
		assert.equal(rendered?.init?.method, 'POST');
		assert.equal(header(rendered?.init, 'secret'), 'hemmelig');
		assert.equal(header(rendered?.init, 'accept'), 'text/html');
		assert.deepEqual(sent(rendered), {
			contentProps: { ...content.contentRenderProps, noRedirect: true },
		});
	});

	test('requests the published version when the target has no versionId, and returns its id and time in contentInfo', async () => {
		const { source } = from({ [`${CONTENT}?id=abc-123&locale=no`]: json(content), [RENDER]: { body: '<p>x</p>' } });

		const fetched = await source.fetch({ id: 'abc-123', locale: 'no' });

		assert.deepEqual(fetched.status === 'page' && fetched.contentInfo, {
			contentId: 'abc-123',
			layer: 'no',
			versionId: 'v-2',
			versionTime: '2026-11-03T15:07:37Z',
		});
	});

	test('returns status "gone" when XP answers 404, and "not-a-page" without rendering when XP returns no render props', async () => {
		const { source, requestsTo } = from({
			[`${CONTENT}?id=mappe&locale=no`]: json({
				contentRaw: { _id: 'mappe', _path: '/www.nav.no/no/mappe' },
				versions: [],
			}),
		});

		assert.deepEqual(await source.fetch({ id: 'finnes-ikke', locale: 'no' }), { status: 'gone' });
		assert.deepEqual(await source.fetch({ id: 'mappe', locale: 'no' }), {
			status: 'not-a-page',
			url: 'https://www.nav.no/no/mappe',
		});
		assert.equal(requestsTo(RENDER), 0);
	});

	test('posts the valueItems from contentRaw to the frontend when valueItems in contentRenderProps is empty', async () => {
		const { source, calls } = from({
			[`${CONTENT}?id=abc-123&locale=no`]: json({
				...content,
				contentRaw: { ...content.contentRaw, data: { valueItems: [{ key: 'grunnbelop', numberValue: 130160 }] } },
				contentRenderProps: { _id: 'abc-123', data: { valueItems: [] } },
			}),
			[RENDER]: { body: '<p>x</p>' },
		});

		await source.fetch({ id: 'abc-123', locale: 'no' });

		assert.deepEqual(sent(calls[1]).contentProps.data.valueItems, [{ key: 'grunnbelop', numberValue: 130160 }]);
	});

	test('rejects for a 500 or JSON without contentRaw from XP, a 502 from the frontend, and a target with a path', async () => {
		const down = from({ [`${CONTENT}?id=abc-123&locale=no`]: { status: 500 } });
		const odd = from({ [`${CONTENT}?id=abc-123&locale=no`]: json({ message: 'hei' }) });
		const unrendered = from({ [`${CONTENT}?id=abc-123&locale=no`]: json(content), [RENDER]: { status: 502 } });

		await assert.rejects(down.source.fetch({ id: 'abc-123', locale: 'no' }), {
			message: 'XP answered 500 for abc-123',
		});
		await assert.rejects(odd.source.fetch({ id: 'abc-123', locale: 'no' }), /isn't content/);
		await assert.rejects(unrendered.source.fetch({ id: 'abc-123', locale: 'no' }), {
			message: 'The frontend answered 502 when rendering abc-123',
		});
		await assert.rejects(down.source.fetch({ path: '/aap' }), /fetches by content id/);
	});
});

describe('fetchXpTargets and fetchSitemapTargets', () => {
	const SERVICES = 'https://xp.test/_/service/no.nav.navno/externalArchive';

	test('returns a target for every node of every locale in XP, fetching nodeList batch by batch with the secret header', async () => {
		const { fetch, calls } = fakeFetch({
			[`${SERVICES}/locales`]: json({ locales: ['no', 'en'] }),
			[`${SERVICES}/nodeList?locale=no&after=&count=1000`]: json({
				nodes: [{ id: 'a', locale: 'no', path: '/a' }],
				nextAfter: '/a',
				hasMore: true,
			}),
			[`${SERVICES}/nodeList?locale=no&after=%2Fa&count=1000`]: json({
				nodes: [{ id: 'b' }, { path: 'uten id' }],
				nextAfter: '/b',
				hasMore: false,
			}),
			[`${SERVICES}/nodeList?locale=en&after=&count=1000`]: json({
				nodes: [{ id: 'a' }],
				nextAfter: '/a',
				hasMore: false,
			}),
		});

		assert.deepEqual(await fetchXpTargets({ origin: 'https://xp.test', secret: 'hemmelig', fetch }), [
			{ id: 'a', locale: 'no' },
			{ id: 'b', locale: 'no' },
			{ id: 'a', locale: 'en' },
		]);
		assert.ok(calls.every((call) => header(call.init, 'secret') === 'hemmelig'));
	});

	test('uses the locales option without requesting the locales from XP, and rejects when XP answers 404 for nodeList', async () => {
		const { fetch, requestsTo } = fakeFetch({
			[`${SERVICES}/nodeList?locale=nn&after=&count=1000`]: json({ nodes: [{ id: 'c' }], hasMore: false }),
		});

		assert.deepEqual(await fetchXpTargets({ origin: 'https://xp.test', secret: 's', fetch, locales: ['nn'] }), [
			{ id: 'c', locale: 'nn' },
		]);
		assert.equal(requestsTo(`${SERVICES}/locales`), 0);
		await assert.rejects(fetchXpTargets({ origin: 'https://xp.test', secret: 's', fetch, locales: ['se'] }), {
			message: 'XP answered 404 for nodeList',
		});
	});

	test('returns each path in the sitemap once, skips URLs on other hosts and decodes XML entities such as &amp;', async () => {
		const { fetch } = fakeFetch({
			'https://www.nav.no/sitemap.xml': {
				body:
					'<?xml version="1.0"?><urlset><url><loc>https://www.nav.no/aap</loc><lastmod>2026-11-03</lastmod></url>' +
					'<url><loc> https://www.nav.no/sok?a=1&amp;b=2 </loc></url><url><loc>https://www.nav.no/aap</loc></url>' +
					'<url><loc>https://arbeidsplassen.nav.no/stillinger</loc></url></urlset>',
			},
		});

		assert.deepEqual(await fetchSitemapTargets({ url: 'https://www.nav.no/sitemap.xml', fetch }), [
			{ path: '/aap' },
			{ path: '/sok?a=1&b=2' },
		]);
	});

	test('returns the pages on `host` when the sitemap is fetched from another host than the one its pages have', async () => {
		const { fetch } = fakeFetch({
			'http://nav-enonicxp-frontend/sitemap.xml': {
				body: '<urlset><url><loc>https://www.nav.no/aap</loc></url><url><loc>https://example.com/annet</loc></url></urlset>',
			},
		});

		assert.deepEqual(await fetchSitemapTargets({ url: 'http://nav-enonicxp-frontend/sitemap.xml', fetch }), []);
		assert.deepEqual(
			await fetchSitemapTargets({ url: 'http://nav-enonicxp-frontend/sitemap.xml', host: 'www.nav.no', fetch }),
			[{ path: '/aap' }]
		);
	});

	test('fetches every sitemap that a sitemap index lists, and rejects when a sitemap URL answers 404', async () => {
		const { fetch } = fakeFetch({
			'https://www.nav.no/sitemap.xml': {
				body: '<sitemapindex><sitemap><loc>https://www.nav.no/sitemap-1.xml</loc></sitemap><sitemap><loc>https://www.nav.no/sitemap-2.xml</loc></sitemap></sitemapindex>',
			},
			'https://www.nav.no/sitemap-1.xml': { body: '<urlset><url><loc>https://www.nav.no/a</loc></url></urlset>' },
			'https://www.nav.no/sitemap-2.xml': { body: '<urlset><url><loc>https://www.nav.no/b</loc></url></urlset>' },
		});

		assert.deepEqual(await fetchSitemapTargets({ url: 'https://www.nav.no/sitemap.xml', fetch }), [
			{ path: '/a' },
			{ path: '/b' },
		]);
		await assert.rejects(fetchSitemapTargets({ url: 'https://www.nav.no/mangler.xml', fetch }), {
			message: 'https://www.nav.no/mangler.xml answered 404',
		});
	});
});
