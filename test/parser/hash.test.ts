// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parsePage } from '../../src/parser.ts';
import { document, fixture, optimized, parse, XP_IMAGE } from './page.ts';

const OTHER_IMAGE = 'a3056fa5-e1f8-44a1-ac82-e7e231bb0574:976390f111b42f78fa75cd45d0d3d41f496bb93f';

const before =
	'<section class="Seksjon_seksjon__11111"><h2 class="aksel-heading">Tittel</h2>' +
	'<p class="aksel-body-long">Tekst med <a class="aksel-link" href="/dagpenger">lenke</a>.</p>' +
	`<img alt="Figur" src="${optimized('figur.png')}"></section>`;

const menu = (text: string, href: string) => `${before}<nav><ul><li><a href="${href}">${text}</a></li></ul></nav>`;

// Found by the first run against XP, on 2026-12-01. An image in XP on a page in nynorsk has the layer `nn` in its
// URL, and such an image was not part of the hash.
const imageInLayer = (id: string, width: number) =>
	`<p>Tekst</p><img alt="Figur" src="/_/nn/image/${id}/width-${width}/figur.png">`;

describe('content hash', () => {
	test('keeps the same content hash when only the markup, the whitespace or the image width differs', () => {
		const after =
			'<div><div class="Annet_navn__22222"><h2 data-x="1" class="navds-heading">Tittel</h2>\n\n' +
			'<div><p>Tekst med\n<a target="_blank" href="https://www.nav.no/dagpenger">lenke</a>.</p></div>' +
			`<img src="${optimized('figur.png', { width: 1024, w: 1920, q: 75 })}" alt="Figur"></div></div>`;

		assert.notEqual(parse(after).html, parse(before).html);
		assert.equal(parse(after).hash, parse(before).hash);
	});

	test('keeps the same content hash whether text is in inline <span> elements or in block <div> elements', () => {
		assert.equal(
			parse('<div><span>En</span> <span>To</span></div>').hash,
			parse('<div><div>En</div><div>To</div></div>').hash
		);
	});

	test('keeps the same content hash when the page URL has another host and relative links resolve to it', () => {
		const content = '<p><a href="/dagpenger">Dagpenger</a> og <a href="https://lovdata.no/lov">loven</a></p>';
		const inPublic = parsePage(document(content), { url: 'https://www.nav.no/side' });
		const inCluster = parsePage(document(content), { url: 'http://nav-enonicxp-frontend/side' });

		assert.notEqual(inCluster.links[0]?.href, inPublic.links[0]?.href);
		assert.equal(inCluster.hash, inPublic.hash);
	});

	test('changes the content hash when a word in the text changes', () => {
		assert.notEqual(parse(before.replace('Tekst med', 'Tekst uten')).hash, parse(before).hash);
	});

	test('changes the content hash when the URL of a link changes but its text does not', () => {
		assert.notEqual(parse(before.replace('/dagpenger', '/sykepenger')).hash, parse(before).hash);
	});

	test('changes the content hash when an XP image is replaced or added, even when the text does not change', () => {
		const replaced = before.replace(optimized('figur.png'), optimized('figur.png', { id: OTHER_IMAGE }));
		const added = before.replace(
			'</section>',
			`<img alt="" src="${optimized('ny.png', { id: OTHER_IMAGE })}"></section>`
		);

		assert.notEqual(parse(replaced).hash, parse(before).hash);
		assert.notEqual(parse(added).hash, parse(before).hash);
	});

	test('hashes an XP image with a layer in its URL by its id: the same at another width, another when replaced', () => {
		assert.equal(parse(imageInLayer(XP_IMAGE, 1024)).hash, parse(imageInLayer(XP_IMAGE, 768)).hash);
		assert.notEqual(parse(imageInLayer(OTHER_IMAGE, 768)).hash, parse(imageInLayer(XP_IMAGE, 768)).hash);
	});

	test('changes the content hash when a <nav> link gets another URL, but not when only its text changes', () => {
		assert.equal(parse(menu('Til dagpenger', '/dagpenger')).hash, parse(menu('Dagpenger', '/dagpenger')).hash);
		assert.notEqual(parse(menu('Dagpenger', '/aap')).hash, parse(menu('Dagpenger', '/dagpenger')).hash);
	});

	test('prefixes the content hash with the hash version: "1:" followed by 64 hex digits', () => {
		assert.match(parse(before).hash, /^1:[0-9a-f]{64}$/);
	});
});

// A page with a heading, the date line that is given, and a paragraph
const withDate = (dateLine: string) => `<h1>Nav økonomi stønad</h1>${dateLine}<p>Telefon 55 55 33 33</p>`;
const withoutDate = withDate('');

// On 2026-12-04, two office pages in dev had about 270 snapshots each, where the text changed three times. XP rewrote
// them every hour, and the first version of each day showed another date after `Oppdatert`. The archive records changes
// to the content, and the date a page was updated is not content.
describe('the date a page was published or updated', () => {
	test('is left out of the content hash, as the frontend writes it in each of its components', () => {
		for (const dateLine of [
			// ArtikkelDato, on an article and on an office page
			'<time datetime="2020-03-07T03:11:18.657Z">Publisert 07.03.2020 | Oppdatert 06.08.2026</time>',
			'<time datetime="2020-03-07T03:11:18.657Z">Publisert 07.03.2020</time>',
			// ArtikkelDato on a news article: the short form, with the year
			'<time datetime="2026-08-06T10:20:02Z">Publisert 6. august 2026 | Oppdatert 7. august 2026</time>',
			// PageUpdatedInfo, with a no-break space after the label
			'<p class="aksel-body-short">Oppdatert&nbsp;03.11.2026</p>',
			// ThemedPageHeader, next to the tagline
			'<div><p>Oppdatert 3. november 2026</p></div>',
			// The short form without the year
			'<p>Oppdatert 3. november</p>',
			// The English labels, and the date as British English writes it
			'<time datetime="2020-03-07T03:11:18.657Z">Published 07/03/2020 | Updated 06/08/2026</time>',
			'<p>Updated 6. August 2026</p>',
			'<p>Published 6. August 2026</p>',
		]) {
			assert.equal(parse(withDate(dateLine)).hash, parse(withoutDate).hash, dateLine);
		}
	});

	test('is kept in the text and in the archived HTML', () => {
		const page = parse(withDate('<p>Oppdatert&nbsp;03.11.2026</p>'));

		assert.match(page.text, /^Oppdatert 03\.11\.2026$/m);
		assert.match(page.html, /Oppdatert 03\.11\.2026/);
	});

	test('is part of the content hash when it is in a line with other text', () => {
		for (const [first, second] of [
			['<p>Fristen er 06.08.2026.</p>', '<p>Fristen er 07.08.2026.</p>'],
			['<p>Oppdatert 06.08.2026: ny sats</p>', '<p>Oppdatert 07.08.2026: ny sats</p>'],
			['<p>Tabellen: Oppdatert 06.08.2026</p>', '<p>Tabellen: Oppdatert 07.08.2026</p>'],
			['<p>Publisert 06.08.2026 av Nav</p>', '<p>Publisert 07.08.2026 av Nav</p>'],
		]) {
			assert.notEqual(parse(withDate(first)).hash, parse(withDate(second)).hash, first);
		}
	});

	test('is part of the content hash when the label is another word', () => {
		assert.notEqual(parse(withDate('<p>Endret 06.08.2026</p>')).hash, parse(withoutDate).hash);
		assert.notEqual(parse(withDate('<p>Publisert 06.08.2026 | Endret 07.08.2026</p>')).hash, parse(withoutDate).hash);
	});
});

// Changes that a release of the frontend, Aksel or Next.js can make to the HTML of a page whose content is unchanged
describe('content hash across frontend releases', () => {
	for (const name of ['aap', 'statistikk-arkiv', 'statistikk-tabell']) {
		const { source, url } = fixture(name);
		const original = parsePage(source, { url });

		test(`keeps the content hash and archived HTML of ${name} when a build renames classes and assets`, () => {
			const rebuilt = source
				.replaceAll(/(__)[A-Za-z0-9_-]{5}(?=[ "])/g, '$1Zz9zZ')
				.replaceAll(/_next\/static\/(css|media|chunks)\/([^"]*?)[0-9a-f]{8,}/g, '_next/static/$1/$2deadbeefdeadbeef')
				.replace(/"buildId":"[^"]*"/, '"buildId":"000000000000"');

			assert.notEqual(rebuilt, source);
			assert.equal(parsePage(rebuilt, { url }).hash, original.hash);
			assert.equal(parsePage(rebuilt, { url }).html, original.html);
		});

		test(`keeps the content hash of ${name} when every class attribute is removed`, () => {
			assert.equal(parsePage(source.replaceAll(/ class="[^"]*"/g, ''), { url }).hash, original.hash);
		});

		test(`keeps the content hash and content id of ${name} without __NEXT_DATA__, but not the type`, () => {
			const without = parsePage(source.replace(/<script id="__NEXT_DATA__"[\s\S]*?<\/script>/, ''), { url });

			assert.equal(without.hash, original.hash);
			assert.equal(without.meta.contentId, original.meta.contentId);
			assert.equal(without.meta.type, undefined);
		});

		test(`keeps the content hash of ${name} when the content is found by role="main", not by id`, () => {
			const without = parsePage(source.replace(' id="maincontent"', ''), { url });

			assert.equal(without.diagnostics.foundBy, 'role');
			assert.equal(without.hash, original.hash);
		});

		test(`keeps the content hash of ${name} when every aria-expanded attribute is removed`, () => {
			assert.equal(parsePage(source.replaceAll(/ aria-expanded="(true|false)"/g, ''), { url }).hash, original.hash);
		});
	}
});
