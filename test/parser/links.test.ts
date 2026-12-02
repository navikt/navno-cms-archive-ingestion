// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { html, parse } from './page.ts';

const FILE = 'dd43500e-b26c-4b88-bdaf-1038b63c7ef4:17abb5180c9ca9ecc0b5b2dbb5908b8ed115ae7d';
const OTHER = '78169e40-362d-4a99-a771-d0ae4831a5e0:5ecf0e0d3662046c7f4a02755a15b1037ff858cb';

describe('links', () => {
	test('classifies each link as page, external, contact, anchor or file and resolves its URL', () => {
		const page = parse(
			'<p><a href="/dagpenger">Side</a> <a href="https://lovdata.no/lov">Lov</a> <a href="mailto:post@example.com">Post</a> ' +
				'<a href="tel:+4755553333">Ring</a> <a href="#del">Del</a> <a href="/rapport.pdf">Rapport</a></p><h2 id="del">Del</h2>'
		);

		assert.deepEqual(page.links, [
			{ href: 'https://www.nav.no/dagpenger', text: 'Side', kind: 'page' },
			{ href: 'https://lovdata.no/lov', text: 'Lov', kind: 'external' },
			{ href: 'mailto:post@example.com', text: 'Post', kind: 'contact' },
			{ href: 'tel:+4755553333', text: 'Ring', kind: 'contact' },
			{ href: '#del', text: 'Del', kind: 'anchor' },
			{ href: 'https://www.nav.no/rapport.pdf', text: 'Rapport', kind: 'file' },
		]);
	});

	test('rewrites an absolute link to the same page as an in-page link (href="#a")', () => {
		assert.equal(
			html('<p><a href="https://www.nav.no/side#a">Til A</a></p><h2 id="a">A</h2>'),
			'<p><a href="#a">Til A</a></p><h2 id="a">A</h2>'
		);
	});

	test('keeps an id only on the target of an in-page link and removes every other id', () => {
		assert.equal(
			html('<h2 id="a">A</h2><h2 id="_R_1ab_">B</h2><p><a href="#a">Til A</a></p>'),
			'<h2 id="a">A</h2><h2>B</h2><p><a href="#a">Til A</a></p>'
		);
	});

	test('keeps a <div id="x"> wrapper that is the target of an in-page link, even when it is empty', () => {
		assert.equal(
			html('<div id="mal"><p>Tekst</p></div><p><a href="#mal">Hopp</a> <a href="#tom">Tom</a></p><div id="tom"></div>'),
			'<div id="mal"><p>Tekst</p></div><p><a href="#mal">Hopp</a> <a href="#tom">Tom</a></p><div id="tom"></div>'
		);
	});

	test('unwraps an in-page link whose target is the heading that contains it, and does not list or drop it', () => {
		const page = parse(
			'<h2 id="hva" class="Header_header__x1y2z"><a href="#hva" class="Header_anchorLink__a1b2c">Hva kan du få?</a></h2>'
		);

		assert.equal(page.html, '<main><h2 id="hva">Hva kan du få?</h2></main>');
		assert.deepEqual(page.links, []);
		assert.equal(page.diagnostics.dropped.textLength, 0);
	});

	test('drops an in-page link whose target is the section that contains it (a "copy link" control)', () => {
		const page = parse('<section id="del"><p>Tekst</p><a href="#del">Kopier lenke</a></section>');

		assert.equal(page.html, '<main><section id="del"><p>Tekst</p></section></main>');
		assert.deepEqual(page.diagnostics.dropped, { textLength: 'Kopier lenke'.length, elements: { a: 1 } });
	});

	test('unwraps a link with a javascript: or sms: URL, or without href, keeping its text', () => {
		assert.equal(html('<p><a href="javascript:void(0)">Åpne chat</a></p>'), '<p>Åpne chat</p>');
		assert.equal(html('<p><a href="sms:+4755553333">Send SMS</a></p>'), '<p>Send SMS</p>');
		assert.equal(html('<p><a>Bare tekst</a></p>'), '<p>Bare tekst</p>');
	});

	test('keeps the text of a link together when part of a word or a sentence is in an inline element', () => {
		const page = parse('<p><a href="/x">Les <b>mer</b>.</a> <a href="/y">Arbeids<em>avklarings</em>penger</a></p>');

		assert.deepEqual(
			page.links.map((link) => link.text),
			['Les mer.', 'Arbeidsavklaringspenger']
		);
	});

	test('uses aria-label as the link text of an icon-only link', () => {
		const page = parse('<a href="/kontakt" aria-label="Kontakt oss"><svg aria-hidden="true"></svg></a>');

		assert.equal(page.html, '<main><p><a href="https://www.nav.no/kontakt">Kontakt oss</a></p></main>');
		assert.deepEqual(page.links, [{ href: 'https://www.nav.no/kontakt', text: 'Kontakt oss', kind: 'page' }]);
	});

	test('keeps a link around a card as a block-level <a> with separate <p> elements for title and description', () => {
		const page = parse(
			'<a href="/aap" class="aksel-link-card"><div><span class="title">AAP</span><p>Pengestøtte ved sykdom.</p></div></a>'
		);

		assert.equal(
			page.html,
			'<main><a href="https://www.nav.no/aap"><p>AAP</p><p>Pengestøtte ved sykdom.</p></a></main>'
		);
		assert.equal(page.links[0]?.text, 'AAP Pengestøtte ved sykdom.');
		assert.equal(page.text, 'AAP\nPengestøtte ved sykdom.');
	});

	test('puts a link that contains a single <div> in a <p> of its own, unless it is alone in an <li>', () => {
		assert.equal(
			html('<div>Les om <a href="/aap"><div><span>AAP</span></div></a></div>'),
			'<p>Les om</p><p><a href="https://www.nav.no/aap">AAP</a></p>'
		);
		assert.equal(
			html('<ul><li><a href="/aap"><div><span>AAP</span></div></a></li></ul>'),
			'<ul><li><a href="https://www.nav.no/aap">AAP</a></li></ul>'
		);
	});
});

describe('data files', () => {
	test('lists an XP attachment in page.files with its URL, decoded file name, id and link text', () => {
		const page = parse(
			`<p><a href="/_/attachment/download/${FILE}/201908%20mottakere%20av%20dagpenger.pdf">Mottakere (pdf)</a></p>`
		);

		assert.deepEqual(page.files, [
			{
				url: `https://www.nav.no/_/attachment/download/${FILE}/201908%20mottakere%20av%20dagpenger.pdf`,
				name: '201908 mottakere av dagpenger.pdf',
				id: FILE,
				text: 'Mottakere (pdf)',
			},
		]);
		assert.equal(page.links[0]?.kind, 'file');
	});

	test('lists an XP attachment once in page.files when both its /download/ and /inline/ URLs are linked', () => {
		const page = parse(
			`<p><a href="/_/attachment/download/${FILE}/tall.pdf">Tall (pdf)</a> <a href="/_/attachment/inline/${FILE}/tall.pdf">Vis</a> ` +
				`<a href="https://www.nav.no/_/attachment/download/${OTHER}/tall.xlsx">(xls)</a></p>`
		);

		assert.deepEqual(
			page.files.map((file) => [file.id, file.name, file.text]),
			[
				[FILE, 'tall.pdf', 'Tall (pdf)'],
				[OTHER, 'tall.xlsx', '(xls)'],
			]
		);
		assert.equal(page.links.length, 3);
	});

	// Found by the first run against XP, on 2026-12-01. On a page in English, the link to a file has the layer `en` in
	// its path, as the pages in English on www.nav.no had on 2026-11-27. The file was listed without its id.
	test('reads the id of an XP attachment whose URL has a layer in it (/_/en/attachment/)', () => {
		const page = parse(`<p><a href="/_/en/attachment/inline/${FILE}/Huskeliste.png">Checklist</a></p>`);

		assert.deepEqual(page.files, [
			{
				url: `https://www.nav.no/_/en/attachment/inline/${FILE}/Huskeliste.png`,
				name: 'Huskeliste.png',
				id: FILE,
				text: 'Checklist',
			},
		]);
		assert.equal(page.links[0]?.kind, 'file');
	});

	test('classifies an XP attachment as a file regardless of extension, and any other URL by its extension', () => {
		const page = parse(
			`<p><a href="/_/attachment/inline/${FILE}/infografikk.png">Infografikk</a> <a href="https://www.ssb.no/tabell.xlsx?v=2">SSB</a> ` +
				'<a href="/no/person/arbeid.html">Side</a> <a href="/om-oss.v2">Også en side</a></p>'
		);

		assert.deepEqual(
			page.files.map((file) => [file.name, file.id]),
			[
				['infografikk.png', FILE],
				['tabell.xlsx', undefined],
			]
		);
		assert.deepEqual(
			page.links.map((link) => link.kind),
			['file', 'file', 'page', 'page']
		);
	});
});
