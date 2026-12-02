// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parsePage } from '../../src/parser.ts';
import { document, parse } from './page.ts';

const script = (json: string) => `<script id="__NEXT_DATA__" type="application/json">${json}</script>`;

describe('plain text and headings', () => {
	test('starts a new line in page.text for each block element and <br>, and excludes text inside <nav>', () => {
		const page = parse(
			'<h1>Dagpenger</h1><p>Første avsnitt.<br>Ny linje</p>' +
				'<nav><ul><li><a href="/x">Meny</a></li></ul></nav><ul><li>En</li><li>To</li></ul><blockquote>Sitat</blockquote>'
		);

		assert.equal(page.text, 'Dagpenger\nFørste avsnitt.\nNy linje\nEn\nTo\nSitat');
	});

	test('removes soft hyphens and zero-width spaces and replaces &nbsp; with a space, in page.text only', () => {
		const page = parse('<h1>Arbeids&shy;avklarings&shy;penger</h1><p>Du kan få 6&nbsp;G​.</p>');

		assert.equal(page.text, 'Arbeidsavklaringspenger\nDu kan få 6 G.');
		// The archived HTML keeps the soft hyphens and the no-break space
		assert.ok(page.html.includes('Arbeids­avklarings­penger'));
		assert.ok(page.html.includes('6\u00A0G'));
	});

	test('includes the alt text of a media placeholder in page.text', () => {
		assert.equal(parse('<p>Se <img src="https://example.com/a.png" alt="figuren"> her</p>').text, 'Se figuren her');
	});

	test('lists each heading with its level and its text without soft hyphens, accordion titles included', () => {
		const page = parse(
			'<h1>Dag&shy;penger</h1><h2>Hvem kan få?</h2><div><button aria-expanded="false" type="button">Unntak</button><div><p>Tekst</p></div></div>'
		);

		assert.deepEqual(page.headings, [
			{ level: 1, text: 'Dagpenger' },
			{ level: 2, text: 'Hvem kan få?' },
			{ level: 3, text: 'Unntak' },
		]);
	});
});

describe('page metadata', () => {
	const data = {
		props: {
			pageProps: {
				content: {
					_id: 'abc-123',
					_path: '/side',
					type: 'no.nav.navno:main-article',
					displayName: 'Side',
					language: 'nn',
					contentLayer: 'nn',
					createdTime: '2020-01-01T00:00:00Z',
					modifiedTime: '2026-11-03T15:07:37.045Z',
					publish: { first: '2020-01-02T00:00:00Z', from: '2026-11-03T15:08:00Z' },
					data: { contentType: 'pressRelease' },
				},
			},
		},
		buildId: 'b2c8f320c3d6',
	};
	const head =
		'<meta name="contentId" content="abc-123"><meta name="contentLayer" content="nn">' +
		'<meta name="description" content="Kort  beskrivelse"><link rel="canonical" href="https://www.nav.no/side">';

	test('reads the content id, type, path and dates from <head> and __NEXT_DATA__, without warnings', () => {
		const page = parse('<p>Tekst</p>', { head, tail: script(JSON.stringify(data)) });

		assert.deepEqual(page.meta, {
			contentId: 'abc-123',
			layer: 'nn',
			type: 'no.nav.navno:main-article',
			articleType: 'pressRelease',
			path: '/side',
			displayName: 'Side',
			language: 'nn',
			createdTime: '2020-01-01T00:00:00Z',
			modifiedTime: '2026-11-03T15:07:37.045Z',
			publishedFirst: '2020-01-02T00:00:00Z',
			publishedFrom: '2026-11-03T15:08:00Z',
			build: 'b2c8f320c3d6',
			canonical: 'https://www.nav.no/side',
			description: 'Kort beskrivelse',
		});
		assert.deepEqual(page.diagnostics.warnings, []);
	});

	test('reads a relative canonical URL as an absolute URL, and leaves it out when the <link> has no href', () => {
		assert.equal(
			parse('<p>Tekst</p>', { head: '<link rel="canonical" href="/side?a=1">' }).meta.canonical,
			'https://www.nav.no/side?a=1'
		);
		assert.equal(parse('<p>Tekst</p>', { head: '<link rel="canonical">' }).meta.canonical, undefined);
	});

	test('reads the content id and layer from the meta tags when __NEXT_DATA__ is missing, and warns', () => {
		const page = parse('<p>Tekst</p>', { head });

		assert.deepEqual(page.meta, {
			contentId: 'abc-123',
			layer: 'nn',
			canonical: 'https://www.nav.no/side',
			description: 'Kort beskrivelse',
		});
		assert.deepEqual(page.diagnostics.warnings, [
			'The page has no readable page data (__NEXT_DATA__), so its type and dates are unknown',
		]);
	});

	test('warns once and leaves type undefined when __NEXT_DATA__ is not valid JSON', () => {
		const page = parse('<p>Tekst</p>', { head, tail: script('{"props":') });

		assert.equal(page.meta.type, undefined);
		assert.equal(page.diagnostics.warnings.length, 1);
	});

	test('ignores __NEXT_DATA__ fields of the wrong type and warns that the content id is missing', () => {
		const page = parse('<p>Tekst</p>', {
			tail: script('{"props":{"pageProps":{"content":{"_id":42,"type":null,"publish":"nei"}}}}'),
		});

		assert.deepEqual(page.meta, {});
		assert.deepEqual(page.diagnostics.warnings, [
			'The page has no content id: neither <meta name="contentId"> nor __NEXT_DATA__ has one',
		]);
	});

	test('reads the content id and layer from __NEXT_DATA__ when the meta tags are missing', () => {
		const page = parse('<p>Tekst</p>', { tail: script(JSON.stringify(data)) });

		assert.equal(page.meta.contentId, 'abc-123');
		assert.equal(page.meta.layer, 'nn');
	});

	test('prefers the meta tags over __NEXT_DATA__ for the content id and layer', () => {
		const page = parse('<p>Tekst</p>', {
			head: '<meta name="contentId" content="fra-meta"><meta name="contentLayer" content="en">',
			tail: script(JSON.stringify(data)),
		});

		assert.equal(page.meta.contentId, 'fra-meta');
		assert.equal(page.meta.layer, 'en');
		assert.equal(page.meta.path, '/side');
	});

	test('removes soft hyphens from <title>, collapses its whitespace and reads lang from <html lang>', () => {
		const page = parsePage(
			document('<p>Tekst</p>')
				.replace('<title>Tittel - nav.no</title>', '<title>Arbeids­avklarings­penger  (AAP) - nav.no</title>')
				.replace('lang="no"', 'lang="en"'),
			{ url: 'https://www.nav.no/en/aap' }
		);

		assert.equal(page.title, 'Arbeidsavklaringspenger (AAP) - nav.no');
		assert.equal(page.lang, 'en');
	});

	test('throws a TypeError when the url option is not an absolute URL', () => {
		assert.throws(() => parsePage('<p>Tekst</p>', { url: '/aap' }), TypeError);
	});
});
