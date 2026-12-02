// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { createFileFetcher, pathFilter } from '../../src/ingest.ts';
import { fakeFetch } from './fakes.ts';

describe('createFileFetcher', () => {
	const URL_OF_FILE = 'https://www.nav.no/_/attachment/download/abc:def/tall.xlsx';

	test('returns the bytes, SHA-256 and media type (without parameters) of a file, and sends the default user-agent', async () => {
		const { fetch, calls } = fakeFetch({
			[URL_OF_FILE]: { body: 'tolv tegn her', headers: { 'content-type': 'application/vnd.ms-excel; charset=binary' } },
		});

		const file = await createFileFetcher({ fetch })(URL_OF_FILE);

		assert.equal(Buffer.from(file.bytes).toString(), 'tolv tegn her');
		assert.equal(file.sha256, createHash('sha256').update('tolv tegn her').digest('hex'));
		assert.equal(file.mediaType, 'application/vnd.ms-excel');
		assert.equal(new Headers(calls[0]?.init?.headers).get('user-agent'), 'navno-cms-archive-ingestion');
	});

	test('rejects a file larger than maxBytes, with or without content-length, and accepts a file of exactly maxBytes', async () => {
		const { fetch } = fakeFetch({
			'https://www.nav.no/sier-fra': { body: 'x', headers: { 'content-length': '2000' } },
			'https://www.nav.no/sier-ikke-fra': { body: 'x'.repeat(2000), headers: { 'content-type': 'application/pdf' } },
			'https://www.nav.no/akkurat': { body: 'x'.repeat(1000), headers: { 'content-type': 'application/pdf' } },
		});
		const fetchFile = createFileFetcher({ fetch, maxBytes: 1000 });

		await assert.rejects(fetchFile('https://www.nav.no/sier-fra'), {
			message: 'https://www.nav.no/sier-fra is larger than 1000 bytes',
		});
		await assert.rejects(fetchFile('https://www.nav.no/sier-ikke-fra'), /is larger than 1000 bytes/);
		assert.equal((await fetchFile('https://www.nav.no/akkurat')).bytes.byteLength, 1000);
	});

	test('rejects with the error "<URL> answered 404" when the server answers 404', async () => {
		const { fetch } = fakeFetch({});

		await assert.rejects(createFileFetcher({ fetch })(URL_OF_FILE), { message: `${URL_OF_FILE} answered 404` });
	});

	test('fetches a file on publicOrigin from origin, and a file on another host from its own URL', async () => {
		const { fetch, calls } = fakeFetch({
			'http://nav-enonicxp-frontend-dev1/_/attachment/download/abc:def/tall.xlsx?a=1': { body: 'fra klyngen' },
			'https://example.com/annet.pdf': { body: 'fra en annen vert' },
		});
		const fetchFile = createFileFetcher({
			fetch,
			origin: 'http://nav-enonicxp-frontend-dev1',
			publicOrigin: 'https://www.ekstern.dev.nav.no',
		});

		const fromSite = await fetchFile('https://www.ekstern.dev.nav.no/_/attachment/download/abc:def/tall.xlsx?a=1');
		const fromOtherHost = await fetchFile('https://example.com/annet.pdf');

		assert.equal(Buffer.from(fromSite.bytes).toString(), 'fra klyngen');
		assert.equal(Buffer.from(fromOtherHost.bytes).toString(), 'fra en annen vert');
		assert.deepEqual(
			calls.map((call) => call.url),
			['http://nav-enonicxp-frontend-dev1/_/attachment/download/abc:def/tall.xlsx?a=1', 'https://example.com/annet.pdf']
		);
	});
});

describe('pathFilter', () => {
	test('excludes a path listed in exclude and every path under it, but not one that only starts with the same text', () => {
		const inScope = pathFilter({ exclude: ['/no/nav-og-samfunn/statistikk', '/presse/'] });

		assert.equal(inScope({ path: '/no/nav-og-samfunn/statistikk' }), false);
		assert.equal(inScope({ path: '/no/nav-og-samfunn/statistikk/pensjon/tabeller/x' }), false);
		assert.equal(inScope({ path: '/no/nav-og-samfunn/statistikker' }), true);
		assert.equal(inScope({ path: '/presse/nyheter' }), false);
		assert.equal(inScope({ path: '/aap' }), true);
	});

	test('includes only paths at or under an include path, except those at or under an exclude path', () => {
		const inScope = pathFilter({ include: ['/no'], exclude: ['/no/lokalt'] });

		assert.equal(inScope({ path: '/no/person' }), true);
		assert.equal(inScope({ path: '/no' }), true);
		assert.equal(inScope({ path: '/no/lokalt/oslo' }), false);
		assert.equal(inScope({ path: '/aap' }), false);
	});

	test('ignores the query string of a path, and always includes a target that has an id instead of a path', () => {
		const inScope = pathFilter({ exclude: ['/sok'] });

		assert.equal(inScope({ path: '/sok?ord=aap' }), false);
		assert.equal(inScope({ path: '/aap?fra=/sok' }), true);
		assert.equal(inScope({ id: 'abc', locale: 'no' }), true);
	});
});
