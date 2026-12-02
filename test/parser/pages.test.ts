// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { check } from '@itsy/html/check';
import { parsePage, renderDocument } from '../../src/parser.ts';
import { fixture } from './page.ts';

const read = (name: string) => {
	const { source, url } = fixture(name);
	return { source, page: parsePage(source, { url }) };
};

// Matches presentational and interactive markup that must not be in the archived HTML. A <div> is allowed only with
// an id, as the target of an in-page link.
const leftovers = (html: string) =>
	html.match(
		/<(script|style|svg|img|button|form|input|iframe|div(?! id="))\b| (class|style|tabindex|data-(?!media|src))[a-z-]*=/g
	) ?? [];

describe('product page (aap fixture)', () => {
	const { source, page } = read('aap');

	test('parses the page without warnings, finds the content by id and detects the aksel class prefix', () => {
		assert.deepEqual(page.diagnostics.warnings, []);
		assert.equal(page.diagnostics.foundBy, 'id');
		assert.equal(page.diagnostics.classPrefix, 'aksel');
	});

	test('reads the title, language, content id, layer, type, path and build id', () => {
		assert.equal(page.title, 'Arbeidsavklaringspenger (AAP) - nav.no');
		assert.equal(page.lang, 'no');
		assert.equal(page.meta.contentId, 'baf59cae-6de9-48fb-b8fb-4d873a275112');
		assert.equal(page.meta.layer, 'no');
		assert.equal(page.meta.type, 'no.nav.navno:content-page-with-sidemenus');
		assert.equal(page.meta.path, '/aap');
		assert.equal(page.meta.build, 'b2c8f320c3d6');
	});

	test('removes all presentational and interactive markup and produces HTML under a fifth of the source size', () => {
		assert.deepEqual(leftovers(page.html), []);
		assert.ok(page.html.length < source.length / 5, `${page.html.length} of ${source.length} characters`);
	});

	test('lists the headings, including an <h2> that contains a link to itself, and keeps in-page links to it', () => {
		assert.deepEqual(page.headings[0], { level: 1, text: 'Arbeidsavklaringspenger (AAP)' });
		assert.ok(page.headings.some((heading) => heading.level === 2 && heading.text === 'Hva kan du få?'));
		assert.ok(page.html.includes('<h2 id="hva">Hva kan du få?</h2>'));
		assert.ok(page.html.includes('<a href="#hva">Hva kan du få?</a>'));
	});

	test('keeps the content of closed accordion panels and turns their titles into headings', () => {
		assert.ok(page.headings.some((heading) => heading.text === 'Beregning med utgangspunkt i inntekten din'));
		assert.ok(page.text.includes('Vi tar utgangspunkt i 66 prosent av inntekten din før arbeidsevnen ble nedsatt.'));
	});

	test('adds a media placeholder for the video and none for the contact option icons', () => {
		assert.deepEqual(page.media, [{ kind: 'video', label: 'Hva er AAP?' }]);
		assert.ok(
			page.html.includes(
				'<p>Se video: Hva er AAP?</p><p>Varighet er 2,5 min</p><span data-media="video">Hva er AAP?</span>'
			)
		);
	});

	test('excludes decorator text and control labels from page.text and reports no dropped text', () => {
		for (const chrome of ['Hopp til hovedinnhold', 'Søk på nav.no', 'Kopier lenke', 'Til toppen']) {
			assert.ok(!page.text.includes(chrome), chrome);
		}
		assert.equal(page.diagnostics.dropped.textLength, 0);
	});

	test('extracts the text with one line per block and removes soft hyphens', () => {
		assert.ok(page.text.startsWith('Pengestøtte\nArbeidsavklaringspenger (AAP)\nSikrer deg inntekt'));
		assert.ok(!page.text.includes('­'));
	});

	test('renders a standalone HTML document with the lang, the title, the given CSS and the archived HTML', () => {
		const shown = renderDocument(page, { css: 'main { max-width: 40rem; }', details: 'open' });

		assert.ok(shown.startsWith('<!doctype html><html lang="no">'));
		assert.ok(shown.includes('<title>Arbeidsavklaringspenger (AAP) - nav.no</title>'));
		assert.ok(shown.includes('<style>main { max-width: 40rem; }</style>'));
		assert.ok(shown.includes(page.html));
	});

	test('closes the 48 accordion items of the page in the document it renders by default', () => {
		const shown = renderDocument(page, { css: '' });

		assert.equal(page.html.split('<details open="">').length - 1, 48);
		assert.equal(shown.split('<details>').length - 1, 48);
		assert.ok(!shown.includes('<details open'));
	});
});

describe('statistics page with files (statistikk-arkiv fixture)', () => {
	const { page } = read('statistikk-arkiv');

	test('parses the main-article without warnings and removes all presentational and interactive markup', () => {
		assert.equal(page.meta.type, 'no.nav.navno:main-article');
		assert.deepEqual(page.diagnostics.warnings, []);
		assert.deepEqual(leftovers(page.html), []);
	});

	test('lists the six XP attachments once each, with their ids, file names and download URLs', () => {
		assert.deepEqual(
			page.files.map((file) => [file.id, file.name]),
			[
				[
					'dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb5180c9ca9ecc0b5b2dbb5908b8ed115ae7d',
					'201908-arbs050-mottakere-av-dagpenger-tiltakspenger-ventelonn.en-maaned.pdf',
				],
				[
					'78169e40-362d-4a99-a771-d0ae4831a5e0:5ecf0e0d3662046c7f4a02755a15b1037ff858cb',
					'201908-arbs050-mottakere-av-dagpenger-tiltakspenger-ventelonn.en-maaned.xlsx',
				],
				[
					'f022785c-1045-4e50-9f42-65caf83d45b9:5ce00ee0f07475d6ef9705498e10a1d4c1a688ac',
					'201908-arbs056-mottakere-av-dagpenger.tidsserie-maaned.pdf',
				],
				[
					'4179cf0b-64d1-4001-bdf2-ee511aa4f3f0:73a2578d214f86da3ec054a03428b8626e56e366',
					'201908-arbs056-mottakere-av-dagpenger.tidsserie-maaned.xlsx',
				],
				[
					'0bdaafd6-0c53-4892-a2d9-dfd5ee86e78f:36c050d1a6837fac5fad87cafe316cf2c28a4181',
					'tabell-13-helt-ledige-med-og-uten-dagpenger.antall-og-prosent.aarsgjennomsnitt.1965-2018.xls',
				],
				[
					'a3b33611-b0c4-4ec0-b311-4c3f896f5d0b:323e7b144bcac39e71f00c1127c6b4ccca0bbe1e',
					'tabell-14-dagpengemottakere-totalt.antall-og-prosent.aarsgjennomsnitt.1971-2018.xls',
				],
			]
		);
		assert.ok(page.files.every((file) => file.url.startsWith('https://www.nav.no/_/attachment/download/')));
		assert.equal(page.links.filter((link) => link.kind === 'file').length, 6);
	});
});

describe('statistics table (statistikk-tabell fixture)', () => {
	const { page } = read('statistikk-tabell');

	test('keeps the <table> with its 16 rows and writes each row as a tab-separated line in page.text', () => {
		assert.equal(page.meta.type, 'no.nav.navno:large-table');
		assert.equal(page.html.match(/<table>/g)?.length, 1);
		assert.equal(page.html.match(/<tr>/g)?.length, 16);
		assert.equal(page.text.split('\n').filter((line) => line.includes('\t')).length, 16);
		assert.deepEqual(leftovers(page.html), []);
	});
});

describe('the document of each fixture page', () => {
	test('is valid HTML: check() from @itsy/html finds nothing in it', () => {
		// check() only finds anything in the development build of the library, which `pnpm test` selects with
		// --conditions=development. This makes sure that build is the one in use.
		assert.notDeepEqual(check('<div>'), []);

		for (const name of ['aap', 'statistikk-arkiv', 'statistikk-tabell']) {
			assert.deepEqual(check(renderDocument(read(name).page, { css: '' })), [], name);
		}
	});
});
