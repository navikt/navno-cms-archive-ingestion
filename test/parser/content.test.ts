// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parsePage } from '../../src/parser.ts';
import { html, optimized, parse, XP_IMAGE } from './page.ts';

// A table with the given `<caption>`, a header row and one row of data. Without classes, it is also what the parser
// writes for such a table.
const tableWithCaption = (caption: string) =>
	`<table>${caption}<thead><tr><th>Periode</th></tr></thead><tbody><tr><td>2026</td></tr></tbody></table>`;

describe('kept elements', () => {
	test('writes the attributes of an element in alphabetical order, whatever order the page has them in', () => {
		assert.equal(
			html('<table><tr><th scope="col" rowspan="2" colspan="1">A</th></tr></table>'),
			'<table><tbody><tr><th colspan="1" rowspan="2" scope="col">A</th></tr></tbody></table>'
		);
		assert.equal(html('<ol start="3" reversed><li>A</li></ol>'), '<ol reversed="" start="3"><li>A</li></ol>');
	});

	test('escapes &, <, >, " and \' in text and in attribute values', () => {
		assert.equal(
			html('<p>Fisk &amp; vilt &lt;b&gt; "sitat" \'x\'</p><p><a href="/sok?a=1&amp;b=2">Søk</a></p>'),
			'<p>Fisk &amp; vilt &lt;b&gt; &quot;sitat&quot; &#39;x&#39;</p>' +
				'<p><a href="https://www.nav.no/sok?a=1&amp;b=2">Søk</a></p>'
		);
	});

	test('keeps semantic elements and removes <script> and the class, style and data-* attributes', () => {
		assert.equal(
			html(
				'<section class="Seksjon_seksjon__a1B2c" style="color:red" data-x="1"><h2 class="aksel-heading">Tittel</h2>' +
					'<p class="aksel-body-long">Tekst som er <strong>viktig</strong>.</p><script>alert(1)</script></section>'
			),
			'<section><h2>Tittel</h2><p>Tekst som er <strong>viktig</strong>.</p></section>'
		);
	});

	test('unwraps nested <div>s and keeps each one as its own paragraph', () => {
		assert.equal(html('<div><div>En</div><div>To</div></div>'), '<p>En</p><p>To</p>');
	});

	test('wraps text that is a sibling of a <p> in its own <p>', () => {
		assert.equal(html('<div>Løs tekst<p>Avsnitt</p>og mer</div>'), '<p>Løs tekst</p><p>Avsnitt</p><p>og mer</p>');
	});

	test('adds a space between adjacent <span>s but not inside a word split by <strong>', () => {
		assert.equal(html('<div><span>Tittel</span><span>Beskrivelse</span></div>'), '<p>Tittel Beskrivelse</p>');
		assert.equal(html('<p>for<strong>eldre</strong></p>'), '<p>for<strong>eldre</strong></p>');
	});

	test('collapses and trims whitespace across element boundaries and removes a trailing <br>', () => {
		assert.equal(
			html('<p>  En   <a href="/x"> lenke </a>  </p>'),
			'<p>En <a href="https://www.nav.no/x">lenke</a></p>'
		);
		assert.equal(html('<p>Linje<br>  </p>'), '<p>Linje</p>');
	});

	test('keeps a table with colspan and rowspan in alphabetical order and tab-separates cells in page.text', () => {
		const page = parse(
			'<table class="statTab"><thead><tr><th scope="col" style="width:50%">År</th><th>Antall</th></tr></thead>' +
				'<tbody><tr><td rowspan="2" colspan="1">2024</td><td>1 234</td></tr><tr><td></td><td>5</td></tr></tbody></table>'
		);

		assert.equal(
			page.html,
			'<main><table><thead><tr><th scope="col">År</th><th>Antall</th></tr></thead>' +
				'<tbody><tr><td colspan="1" rowspan="2">2024</td><td>1 234</td></tr><tr><td></td><td>5</td></tr></tbody></table></main>'
		);
		assert.equal(page.text, 'År\tAntall\n2024\t1 234\n\t5');
	});

	test('keeps a heading and a paragraph inside a table <caption>, where the frontend puts the title of a table', () => {
		// The caption of a statistics table as the frontend renders it. When the table has no description, the paragraph
		// has only a no-break space in it.
		const page = parse(
			tableWithCaption(
				'<caption><h3 class="aksel-heading aksel-heading--medium">Tabell 1. Helt ledige</h3>' +
					'<p class="aksel-body-long">&nbsp;</p></caption>'
			)
		);

		assert.equal(
			page.html,
			`<main>${tableWithCaption('<caption><h3>Tabell 1. Helt ledige</h3><p>\u00A0</p></caption>')}</main>`
		);
		assert.equal(page.text, 'Tabell 1. Helt ledige\nPeriode\n2026');
		assert.deepEqual(page.headings, [{ level: 3, text: 'Tabell 1. Helt ledige' }]);

		const withDescription = tableWithCaption('<caption><h3>Tabell 1</h3><p>Sesongjusterte tall.</p></caption>');
		assert.equal(html(withDescription), withDescription);
	});

	test('keeps a table <caption> with only text as one line of text', () => {
		const expected = tableWithCaption('<caption>Tabell 1</caption>');

		assert.equal(html(tableWithCaption('<caption>Tabell 1</caption>')), expected);
		assert.equal(html(tableWithCaption('<caption><div> Tabell 1 </div></caption>')), expected);
		assert.equal(html(tableWithCaption('<caption> </caption>')), tableWithCaption(''));
	});

	test('keeps whitespace and line breaks inside <pre>', () => {
		assert.equal(html('<pre>  linje 1\n  linje 2</pre>'), '<pre>  linje 1\n  linje 2</pre>');
	});

	test('adds the open attribute to <details>', () => {
		assert.equal(
			html('<details><summary>Mer</summary><div>Innhold</div></details>'),
			'<details open=""><summary>Mer</summary><p>Innhold</p></details>'
		);
	});

	test('removes empty elements, including ones that contain only whitespace or other empty elements', () => {
		assert.equal(html('<section><div></div><p> </p><ul><li></li></ul></section><p>Tekst</p>'), '<p>Tekst</p>');
	});

	test('keeps a heading that contains <div>s as one heading and adds a space between them', () => {
		assert.equal(html('<h2><div>Del</div><div>to</div></h2>'), '<h2>Del to</h2>');
	});

	test('keeps aria-label on a landmark element such as <nav>', () => {
		assert.equal(
			html('<nav aria-label="Innhold på siden" class="x"><ul><li><a href="#a">A</a></li></ul></nav><h2 id="a">A</h2>'),
			'<nav aria-label="Innhold på siden"><ul><li><a href="#a">A</a></li></ul></nav><h2 id="a">A</h2>'
		);
	});

	test('excludes the decorator from the archived HTML and page.text', () => {
		const page = parse('<p>Innhold</p>');

		assert.equal(page.text, 'Innhold');
		assert.equal(page.html, '<main><p>Innhold</p></main>');
	});

	test('unwraps an unknown element whose tag is also the name of a property of every object, such as <constructor>', () => {
		assert.equal(html('<constructor>Tekst</constructor><valueof>Mer</valueof>'), '<p>Tekst</p><p>Mer</p>');
	});
});

describe('form controls', () => {
	test('drops a <form> with its fields and labels, and counts the form and its text in diagnostics.dropped', () => {
		const page = parse(
			'<p>Før</p><form><label for="q">Søk</label><input id="q"><button type="submit">Finn</button></form><p>Etter</p>'
		);

		assert.equal(page.html, '<main><p>Før</p><p>Etter</p></main>');
		assert.deepEqual(page.diagnostics.dropped, { textLength: 'SøkFinn'.length, elements: { form: 1 } });
	});

	test('drops a <label> that has a for attribute or contains a field, and unwraps any other <label>', () => {
		assert.equal(html('<label for="q">Søk</label><input id="q"><p>Tekst</p>'), '<p>Tekst</p>');
		assert.equal(html('<label>Navn <input></label><p>Tekst</p>'), '<p>Tekst</p>');
		assert.equal(html('<div><label>Ikke et felt</label></div>'), '<p>Ikke et felt</p>');
	});

	test('drops toggle buttons (<button aria-pressed>) and counts them and their text in diagnostics.dropped', () => {
		const page = parse(
			'<ul class="aksel-chips"><li><button type="button" aria-pressed="true"><span>Alle</span></button></li>' +
				'<li><button type="button" aria-pressed="false"><span>Arbeid</span></button></li></ul><p>Liste</p>'
		);

		assert.equal(page.html, '<main><p>Liste</p></main>');
		assert.deepEqual(page.diagnostics.dropped, { textLength: 'AlleArbeid'.length, elements: { button: 2 } });
	});

	test('unwraps a <button> without aria-pressed or aria-expanded and keeps its text as a paragraph', () => {
		assert.equal(html('<button type="button" class="x">Vis hele tabellen</button>'), '<p>Vis hele tabellen</p>');
	});
});

describe('accordions and expandable cards', () => {
	// The markup the frontend renders on the server for an Aksel accordion, with all items closed
	const accordion =
		'<h2>Opptjening</h2>' +
		'<div class="aksel-accordion Trekkspill_trekkspill__RG9KP aksel-accordion--large">' +
		'<div class="aksel-accordion__item Trekkspill_item____979" data-expanded="false" tabindex="-1">' +
		'<button class="aksel-accordion__header" aria-expanded="false" type="button"><span class="aksel-accordion__icon-wrapper">' +
		'<svg aria-hidden="true"><path d="M1 1"></path></svg></span><span class="aksel-heading aksel-heading--small">Du har hatt inntekt</span></button>' +
		'<div class="aksel-accordion__content aksel-accordion__content--closed"><div class="aksel-accordion__content-inner">' +
		'<div class="parsedHtml"><p class="aksel-body-long">Som inntekt regnes også utbetalinger.</p></div></div></div></div>' +
		'<div class="aksel-accordion__item" data-expanded="false"><button class="aksel-accordion__header" aria-expanded="false" type="button">' +
		'<span class="aksel-heading aksel-heading--small">Du har tjent nok</span></button>' +
		'<div class="aksel-accordion__content aksel-accordion__content--closed"><div><h4>Underoverskrift</h4><p>Mer.</p></div></div></div>' +
		'<div class="aksel-accordion__item"><button aria-expanded="false" type="button"><span>Tredje</span></button><div><p>Siste.</p></div></div>' +
		'</div>';

	test('turns each accordion item into an open <details> with its title as an <h3> in the <summary>, under an <h2>', () => {
		assert.equal(
			html(accordion),
			'<h2>Opptjening</h2>' +
				'<details open=""><summary><h3>Du har hatt inntekt</h3></summary><p>Som inntekt regnes også utbetalinger.</p></details>' +
				'<details open=""><summary><h3>Du har tjent nok</h3></summary><h4>Underoverskrift</h4><p>Mer.</p></details>' +
				'<details open=""><summary><h3>Tredje</h3></summary><p>Siste.</p></details>'
		);
	});

	test('gives an accordion title an <h4> when the nearest heading before it is an <h3>', () => {
		const expected = '<h3>Ny del</h3><details open=""><summary><h4>Under ny del</h4></summary><p>Tekst.</p></details>';

		assert.equal(
			html(
				`${accordion}<h3>Ny del</h3><div><button aria-expanded="false" type="button">Under ny del</button><div><p>Tekst.</p></div></div>`
			).slice(-expected.length),
			expected
		);
	});

	test('turns a read-more into a <details> with its title as an <h2> when no heading comes before it', () => {
		assert.equal(
			html(
				'<div class="aksel-read-more" data-state="closed"><button type="button" class="aksel-read-more__button" aria-expanded="false">' +
					'<svg aria-hidden="true"></svg><span>Er du registrert som forelder?</span></button>' +
					'<div class="aksel-read-more__content"><p>I noen tilfeller blir du registrert automatisk.</p></div></div>'
			),
			'<details open=""><summary><h2>Er du registrert som forelder?</h2></summary>' +
				'<p>I noen tilfeller blir du registrert automatisk.</p></details>'
		);
	});

	test('gives an accordion title the level of a heading inside its button, and does not count that heading for the next title', () => {
		assert.equal(
			html(
				'<h2>Del</h2><div><div><button aria-expanded="false"><h3>Tittel</h3></button><div><p>Tekst</p></div></div>' +
					'<div><button aria-expanded="false">Neste</button><div><p>Mer</p></div></div></div>'
			),
			'<h2>Del</h2><details open=""><summary><h3>Tittel</h3></summary><p>Tekst</p></details>' +
				'<details open=""><summary><h3>Neste</h3></summary><p>Mer</p></details>'
		);
		// The heading inside the button decides the level, also when it is not one below the heading before it
		assert.equal(
			html('<h2>Del</h2><div><button aria-expanded="false"><h4>Dyp</h4></button><div><p>Tekst</p></div></div>'),
			'<h2>Del</h2><details open=""><summary><h4>Dyp</h4></summary><p>Tekst</p></details>'
		);
	});

	test('keeps the text of an accordion title together when part of a word or a sentence is in an inline element', () => {
		assert.equal(
			html('<button aria-expanded="false">Hva er <em>AAP</em>?</button>'),
			'<details open=""><summary><h2>Hva er AAP?</h2></summary></details>'
		);
	});

	test('keeps the content of a closed card, including its image, and drops its expand button and copy link', () => {
		const page = parse(
			'<section data-color="neutral" id="aktivitetspenger" aria-label="Aktivitetspenger" class="aksel-expansioncard">' +
				'<div class="aksel-expansioncard__header" data-open="false"><div>' +
				'<span class="Illustration_image__kwPT7" aria-hidden="true"><span class="IllustrationStatic_icon__TW2cp back" id="_R_5a1t6m_"></span></span>' +
				'<div><h3 class="aksel-expansioncard__title">Aktivitetspenger</h3><p class="aksel-link-panel__description">For deg mellom 18 og 30 år.</p></div></div>' +
				'<button class="aksel-expansioncard__header-button" type="button" aria-expanded="false"><svg aria-hidden="true"></svg></button></div>' +
				'<div aria-hidden="true" data-open="false" class="aksel-expansioncard__content aksel-expansioncard__content--closed">' +
				'<div class="aksel-expansioncard__content-inner"><span class="copyLink_copyLinkContainer__oBwnn">' +
				'<a href="#aktivitetspenger" class="copyLink_copyLink__PgaZp" aria-label="Kopier lenke til: &quot;Aktivitetspenger&quot;">' +
				'<svg aria-hidden="true"></svg>Kopier lenke</a></span><p>Utbetales den 20. hver måned.</p>' +
				`<img src="${optimized('kalender.png')}" alt="Kalender"></div></div></section>`
		);

		assert.equal(
			page.html,
			'<main><section aria-label="Aktivitetspenger" id="aktivitetspenger"><h3>Aktivitetspenger</h3><p>For deg mellom 18 og 30 år.</p>' +
				'<p>Utbetales den 20. hver måned.</p>' +
				`<span data-media="image" data-src="https://www.nav.no/_/image/${XP_IMAGE}/width-768/kalender.png">Kalender</span></section></main>`
		);
		assert.deepEqual(page.diagnostics.dropped, { textLength: 'Kopier lenke'.length, elements: { button: 1, a: 1 } });
	});
});

// A document with the decorator around the given markup. It has no #maincontent unless the markup adds one.
const around = (content: string) =>
	'<html lang="no"><head><title>T</title></head><body><header id="decorator-header"><decorator-header><a href="/">Hopp</a></decorator-header></header>' +
	`<div id="__next">${content}</div><div id="decorator-footer"><decorator-footer><footer>Bunn</footer></decorator-footer></div></body></html>`;
const read = (content: string) => parsePage(around(content), { url: 'https://www.nav.no/side' });

describe('finding the content root', () => {
	test('uses #maincontent as the content root and does not warn', () => {
		const page = read('<div id="maincontent"><p>Innhold</p></div><p>Utenfor</p>');

		assert.equal(page.diagnostics.foundBy, 'id');
		assert.equal(page.text, 'Innhold');
		assert.deepEqual(
			page.diagnostics.warnings.filter((warning) => warning.includes('id="maincontent"')),
			[]
		);
	});

	test('uses the element with role="main" as the content root when #maincontent is missing, and warns', () => {
		const page = read('<div role="main"><p>Innhold</p></div><p>Utenfor</p>');

		assert.equal(page.diagnostics.foundBy, 'role');
		assert.equal(page.text, 'Innhold');
		assert.ok(
			page.diagnostics.warnings.includes(
				'No element has id="maincontent". The content was read from the element with role="main".'
			)
		);
	});

	test('uses <main> as the content root when there is no #maincontent and no role="main"', () => {
		const page = read('<main><p>Innhold</p></main><p>Utenfor</p>');

		assert.equal(page.diagnostics.foundBy, 'main');
		assert.equal(page.html, '<main><p>Innhold</p></main>');
	});

	test('uses <body> as the content root when nothing else matches, and removes the decorator from it', () => {
		const page = read('<div><p>Innhold</p></div>');

		assert.equal(page.diagnostics.foundBy, 'body');
		assert.equal(page.text, 'Innhold');
	});
});

describe('diagnostics', () => {
	test('lists component names from CSS-module classes, sorted and unique, and sets classPrefix to aksel', () => {
		const page = parse(
			'<section class="NewsPressHeader_newsPressHeader___0z_H"><div class="NewsPressHeader_tagWrapper__i3__W region__main part__main-article">' +
				'<p class="NewsPressHeader_tagLabel__BQITE aksel-detail">Pressemelding</p></div>' +
				'<time class="ArtikkelDato_artikkelDato__zoE3K aksel-detail" datetime="2025-11-27T07:00:00Z">Publisert 27. november 2025</time></section>'
		);

		assert.deepEqual(page.diagnostics.components, ['ArtikkelDato', 'NewsPressHeader']);
		assert.equal(page.diagnostics.classPrefix, 'aksel');
		assert.equal(
			page.html,
			'<main><section><p>Pressemelding</p><p><time datetime="2025-11-27T07:00:00Z">Publisert 27. november 2025</time></p></section></main>'
		);
	});

	test('sets classPrefix to navds for navds- classes and omits it when no class has a known prefix', () => {
		assert.equal(parse('<p class="navds-body-long">Tekst</p>').diagnostics.classPrefix, 'navds');
		assert.equal(parse('<p>Tekst</p>').diagnostics.classPrefix, undefined);
	});

	test('warns when the page has no text', () => {
		assert.ok(parse('<div></div>').diagnostics.warnings.includes('The page has no text'));
	});
});

// The minimal markup of one accordion item: an accordion title followed by its panel
const item = (title: string, panel: string) =>
	`<div><button aria-expanded="false" type="button">${title}</button><div>${panel}</div></div>`;

// Found by a review of the first version: the parser handled each of these cases incorrectly
describe('accordion titles and headings built from several elements', () => {
	test('adds a space between <span>s in an accordion title and replaces <br> in it with a space', () => {
		assert.equal(
			html(
				'<h2>Del</h2><div><button aria-expanded="false"><span>Tittel</span><span>Beskrivelse her</span></button><div><p>Tekst</p></div></div>'
			),
			'<h2>Del</h2><details open=""><summary><h3>Tittel Beskrivelse her</h3></summary><p>Tekst</p></details>'
		);
		assert.equal(
			html('<button aria-expanded="false">Linje en<br>linje to</button>'),
			'<details open=""><summary><h2>Linje en linje to</h2></summary></details>'
		);
	});

	test('keeps a heading and its link when the link contains <div>s, and joins their text with a space', () => {
		const page = parse('<h2><a href="/x"><div>Tittel</div><div>Beskrivelse</div></a></h2>');

		assert.equal(page.html, '<main><h2><a href="https://www.nav.no/x">Tittel Beskrivelse</a></h2></main>');
		assert.deepEqual(page.headings, [{ level: 2, text: 'Tittel Beskrivelse' }]);
	});

	test('replaces a <div id> inside a heading with a <span id> when an in-page link targets it', () => {
		assert.equal(
			html('<h2><div id="mal">Tittel</div></h2><p><a href="#mal">Hopp</a></p>'),
			'<h2><span id="mal">Tittel</span></h2><p><a href="#mal">Hopp</a></p>'
		);
	});

	test('unwraps an accordion title that is already inside a heading and keeps that heading', () => {
		assert.equal(
			html('<h3><button aria-expanded="false" type="button">Tittel</button></h3><div><p>Tekst</p></div>'),
			'<h3>Tittel</h3><p>Tekst</p>'
		);
	});

	test('nests the <details> of an accordion inside an accordion, with its titles one level below the outer titles', () => {
		assert.equal(
			html(
				`<h2>Del</h2><div>${item('Ytre 1', `<div>${item('Indre a', '<p>a</p>')}${item('Indre b', '<p>b</p>')}</div>`)}${item('Ytre 2', '<p>2</p>')}</div>`
			),
			'<h2>Del</h2><details open=""><summary><h3>Ytre 1</h3></summary>' +
				'<details open=""><summary><h4>Indre a</h4></summary><p>a</p></details>' +
				'<details open=""><summary><h4>Indre b</h4></summary><p>b</p></details></details>' +
				'<details open=""><summary><h3>Ytre 2</h3></summary><p>2</p></details>'
		);
	});

	test('ends an accordion item at the next title with the same parent, and gives both titles the same level', () => {
		assert.equal(
			html(
				'<div><button aria-expanded="false">A</button><div><p>a</p></div><button aria-expanded="false">B</button><div><p>b</p></div></div>'
			),
			'<details open=""><summary><h2>A</h2></summary><p>a</p></details>' +
				'<details open=""><summary><h2>B</h2></summary><p>b</p></details>'
		);
	});
});

describe('<div>s inside <a> and <strong>', () => {
	test('wraps an <a> or <strong> that contains a <div> in its own <p>, separate from the text after it', () => {
		const page = parse('<ul><li><a href="/x"><div>Tittel</div></a>Beskrivelse</li></ul>');

		assert.equal(
			page.html,
			'<main><ul><li><p><a href="https://www.nav.no/x">Tittel</a></p><p>Beskrivelse</p></li></ul></main>'
		);
		assert.equal(page.text, 'Tittel\nBeskrivelse');
		assert.equal(
			html('<div><strong><div>Overskrift</div></strong>Brødtekst</div>'),
			'<p><strong>Overskrift</strong></p><p>Brødtekst</p>'
		);
	});
});

describe('targets of in-page links', () => {
	test('keeps the id of an accordion title on the heading in its <summary> when an in-page link targets it', () => {
		assert.equal(
			html(
				'<p><a href="#barn">Til barn</a></p><div><button id="barn" aria-expanded="false">Barnetillegg</button><div><p>Tekst</p></div></div>'
			),
			'<p><a href="#barn">Til barn</a></p>' +
				'<details open=""><summary><h2 id="barn">Barnetillegg</h2></summary><p>Tekst</p></details>'
		);
	});

	test('wraps the blocks of a heading without text in a <div id> when an in-page link targets the heading', () => {
		assert.equal(
			html('<p><a href="#a">Til a</a></p><h2 id="a"><ul><li>Punkt</li></ul></h2>'),
			'<p><a href="#a">Til a</a></p><div id="a"><ul><li>Punkt</li></ul></div>'
		);
	});

	test('leaves an empty <div id> for an accordion title whose text was all dropped, when an in-page link targets it', () => {
		assert.equal(
			html('<p><a href="#b">Til b</a></p><button id="b" aria-expanded="false"><label for="q">Søk</label></button>'),
			'<p><a href="#b">Til b</a></p><div id="b"></div>'
		);
	});

	test('replaces an empty <h2> or <p> with an empty <div id> when an in-page link targets it', () => {
		assert.equal(
			html('<p><a href="#x">Gå</a> <a href="#y">Og</a></p><h2 id="x"></h2><p id="y"> </p>'),
			'<p><a href="#x">Gå</a> <a href="#y">Og</a></p><div id="x"></div><div id="y"></div>'
		);
	});

	test('replaces <a name="x"> with <span id="x"> when an in-page link targets it', () => {
		assert.equal(
			html('<p><a href="#gammel">Gå</a></p><a name="gammel"></a><h2>Mål</h2>'),
			'<p><a href="#gammel">Gå</a></p><span id="gammel"></span><h2>Mål</h2>'
		);
	});
});
