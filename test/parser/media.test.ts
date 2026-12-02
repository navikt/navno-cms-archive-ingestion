// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { html, optimized, parse, XP_IMAGE } from './page.ts';

const IMAGE = `https://www.nav.no/_/image/${XP_IMAGE}/width-768`;

describe('images', () => {
	test('replaces an XP <img> with a media placeholder and extracts the XP URL from its /_next/image URL', () => {
		const page = parse(`<p>Se figuren: <img src="${optimized('figur.png')}" alt="Sykefravær etter kjønn"></p>`);

		assert.equal(
			page.html,
			`<main><p>Se figuren: <span data-media="image" data-src="${IMAGE}/figur.png">Sykefravær etter kjønn</span></p></main>`
		);
		assert.deepEqual(page.media, [{ kind: 'image', label: 'Sykefravær etter kjønn', src: `${IMAGE}/figur.png` }]);
	});

	// Found by the first run against XP, on 2026-12-01. The frontend writes the layer of the page's language into the
	// URL of each image: `nn` on a page in nynorsk, as on https://www.nav.no/kontor/nav-karmoy-bokn on 2026-11-27. The
	// images were removed as the frontend's own files, because they are on the host of the page.
	test('replaces an XP <img> whose URL has a layer in it (/_/nn/attachment/, /_/en/image/) with a media placeholder', () => {
		const icon = `https://www.nav.no/_/nn/attachment/inline/${XP_IMAGE}/List.svg`;
		const figure = `https://www.nav.no/_/en/image/${XP_IMAGE}/width-768/figure.png`;
		const page = parse(
			`<p><img src="https://www.nav.no/_next/image?url=${encodeURIComponent(icon)}&amp;w=64&amp;q=90" alt=""> Tekst ` +
				`<img src="${figure}" alt="Figure"></p>`
		);

		assert.equal(
			page.html,
			`<main><p><span data-media="image" data-src="${icon}"></span> Tekst <span data-media="image" data-src="${figure}">Figure</span></p></main>`
		);
		assert.deepEqual(page.media, [
			{ kind: 'image', label: '', src: icon },
			{ kind: 'image', label: 'Figure', src: figure },
		]);
	});

	test('keeps <figure> and <figcaption>, and adds an empty media placeholder for an <img> with alt=""', () => {
		assert.equal(
			html(
				`<figure class="editor-align-justify"><img src="/_/image/${XP_IMAGE}/width-768/a.png" alt=""><figcaption>Figur 1</figcaption></figure>`
			),
			`<figure><span data-media="image" data-src="${IMAGE}/a.png"></span><figcaption>Figur 1</figcaption></figure>`
		);
	});

	test('lists an <img> from another host in page.media with its alt text and URL', () => {
		assert.deepEqual(parse('<img src="https://example.com/bilde.jpg" alt="Eksternt">').media, [
			{ kind: 'image', label: 'Eksternt', src: 'https://example.com/bilde.jpg' },
		]);
	});

	test('drops images served by the frontend itself (/_next/ assets, same-host files, data: URLs)', () => {
		const page = parse(
			'<p>Tekst</p>' +
				'<img src="https://cdn.nav.no/navno/nav-enonicxp-frontend/_next/static/media/press.0a1b2c3d.svg" alt="">' +
				'<img src="https://www.nav.no/gfx/chat.svg" alt="">' +
				'<img src="data:image/png;base64,AAAA" alt="Prikk">'
		);

		assert.equal(page.html, '<main><p>Tekst</p></main>');
		assert.deepEqual(page.media, []);
		assert.equal(page.diagnostics.dropped.elements.img, 3);
	});

	test('removes an XP <img> with role="presentation" or inside an aria-hidden="true" element without text', () => {
		assert.equal(
			html(`<span aria-hidden="true"><img src="/_/attachment/inline/${XP_IMAGE}/ikon.svg" alt=""></span><p>Tekst</p>`),
			'<p>Tekst</p>'
		);
		assert.equal(
			html(`<img role="presentation" src="/_/image/${XP_IMAGE}/full/pynt.png" alt=""><p>Tekst</p>`),
			'<p>Tekst</p>'
		);
	});

	test('removes an XP <img> inside an aria-hidden="true" element whose only other content is a <noscript>', () => {
		assert.equal(
			html(
				`<span aria-hidden="true"><img src="/_/image/${XP_IMAGE}/full/pynt.png" alt="">` +
					'<noscript><img src="/pynt.png" alt=""></noscript></span><p>Tekst</p>'
			),
			'<p>Tekst</p>'
		);
	});

	test('uses the first URL of srcset for an <img> without src, with or without a descriptor after the URL', () => {
		assert.deepEqual(
			parse(
				'<img srcset="https://example.com/a.png, https://example.com/b.png 2x" alt="A">' +
					'<img srcset="https://example.com/c.png 1x, https://example.com/d.png 2x" alt="C">'
			).media,
			[
				{ kind: 'image', label: 'A', src: 'https://example.com/a.png' },
				{ kind: 'image', label: 'C', src: 'https://example.com/c.png' },
			]
		);
	});

	test('lists a <picture> once in page.media, using its <img> and ignoring its <source> elements', () => {
		assert.deepEqual(
			parse(`<picture><source srcset="/x.webp"><img src="/_/image/${XP_IMAGE}/width-768/a.png" alt="Bilde"></picture>`)
				.media,
			[{ kind: 'image', label: 'Bilde', src: `${IMAGE}/a.png` }]
		);
	});

	test('removes an <svg> icon and replaces <svg role="img"> with a media placeholder (aria-label or <title>)', () => {
		assert.equal(
			html('<p>Tekst <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M1 1"></path></svg></p>'),
			'<p>Tekst</p>'
		);
		assert.equal(
			html('<svg role="img" aria-label="Diagram over ledighet"><rect></rect></svg>'),
			'<span data-media="image">Diagram over ledighet</span>'
		);
		assert.equal(
			html('<svg role="img"><title>Koffert med klokke</title><path d="M1 1"></path></svg>'),
			'<span data-media="image">Koffert med klokke</span>'
		);
	});
});

describe('video and embeds', () => {
	// The markup the frontend renders on the server for a Qbrick video: a button with the poster image, and an empty
	// element that Qbrick's script inserts the player into
	const qbrick =
		'<div class="QbrickVideo_wrapper__7IOMk"><button data-variant="tertiary" class="QbrickVideo_button__uN2Vs aksel-button aksel-button--medium">' +
		'<span class="aksel-button__icon"><div class="QbrickVideo_posterWrapper__CqX11">' +
		`<img class="QbrickVideo_previewImage__D42S0" src="${optimized('poster.jpg')}" alt="">` +
		'<div class="QbrickVideo_playBadge__3ZINS"><svg focusable="false" aria-hidden="true" role="img" viewBox="0 0 22 26"><path fill="#fff" d="M22 13 0 26V0Z"></path></svg></div>' +
		'</div></span><span class="aksel-label"><p class="QbrickVideo_text__4S9zr aksel-label">Se video: Foreldrepenger eller engangsstønad</p>' +
		'<p class="QbrickVideo_text__4S9zr QbrickVideo_videoLength__TQiC4 aksel-detail">Varighet er 2,5 min</p></span></button>' +
		'<div class="QbrickVideo_macroVideo__c1oBl QbrickVideo_hidden__5S48H" id="_R_daoomm_" title="Foreldrepenger eller engangsstønad" data-qplayer-analytics="off"></div></div>';

	test('keeps the button text of a Qbrick video, followed by a media placeholder with the video title', () => {
		const page = parse(qbrick);

		assert.equal(
			page.html,
			'<main><p>Se video: Foreldrepenger eller engangsstønad</p><p>Varighet er 2,5 min</p>' +
				'<span data-media="video">Foreldrepenger eller engangsstønad</span></main>'
		);
		assert.deepEqual(page.media, [{ kind: 'video', label: 'Foreldrepenger eller engangsstønad' }]);
	});

	test('detects a Qbrick video by data-qplayer-analytics, even when class names are renamed or removed', () => {
		const renamed = qbrick.replaceAll('QbrickVideo_', 'VideoPlayer_');

		assert.equal(parse(renamed).html, parse(qbrick).html);
		assert.equal(parse(qbrick.replaceAll(/ class="[^"]*"/g, '')).html, parse(qbrick).html);
	});

	test('replaces an <iframe> with a media placeholder of kind embed that has its title and URL', () => {
		assert.equal(
			html('<iframe src="https://player.vimeo.com/video/1" title="Film om Nav"></iframe>'),
			'<span data-media="embed" data-src="https://player.vimeo.com/video/1">Film om Nav</span>'
		);
	});

	test('lists <video> and <audio> in page.media with their resolved src or <source> URL and aria-label', () => {
		assert.deepEqual(parse('<video controls><source src="/film.mp4" type="video/mp4"></video>').media, [
			{ kind: 'video', label: '', src: 'https://www.nav.no/film.mp4' },
		]);
		assert.deepEqual(parse('<audio src="/lyd.mp3" aria-label="Opptak"></audio>').media, [
			{ kind: 'audio', label: 'Opptak', src: 'https://www.nav.no/lyd.mp3' },
		]);
	});

	test('adds a media placeholder without data-src for a <canvas>, and for a <video> without a URL', () => {
		const page = parse('<canvas></canvas><p>Tekst</p><video title="Film"></video>');

		assert.deepEqual(page.media, [
			{ kind: 'embed', label: '' },
			{ kind: 'video', label: 'Film' },
		]);
		assert.equal(
			page.html,
			'<main><span data-media="embed"></span><p>Tekst</p><span data-media="video">Film</span></main>'
		);
	});
});
