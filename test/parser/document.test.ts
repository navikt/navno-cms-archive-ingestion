// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { check } from '@itsy/html/check';
import { renderDocument } from '../../src/parser.ts';

describe('renderDocument', () => {
	test('wraps the archived HTML in a standalone HTML document with the given lang, title and CSS', () => {
		assert.equal(
			renderDocument({ html: '<main><p>Tekst</p></main>', title: 'Tittel', lang: 'nn' }, { css: 'p { margin: 0; }\n' }),
			'<!doctype html><html lang="nn"><head><meta charset="utf-8">' +
				'<meta name="viewport" content="width=device-width, initial-scale=1"><title>Tittel</title>' +
				'<style>p { margin: 0; }\n</style></head><body><main><p>Tekst</p></main></body></html>'
		);
	});

	test('is valid HTML: check() from @itsy/html finds nothing in it', () => {
		// check() only finds anything in the development build of the library, which `pnpm test` selects with
		// --conditions=development. This makes sure that build is the one in use.
		assert.notDeepEqual(check('<div>'), []);

		const html =
			'<main><h1>Tittel</h1><p><a href="#a">Til a</a></p>' +
			'<details open=""><summary><h2 id="a">A</h2></summary><p>a</p></details></main>';
		assert.deepEqual(check(renderDocument({ html, title: 'Tittel' }, { css: 'p { margin: 0; }' })), []);
	});

	test('closes every <details> by default, and opens every one with details: "open"', () => {
		const html =
			'<main><details open=""><summary><h2>A</h2></summary><p>a</p></details>' +
			'<details id="b"><summary>B</summary><details lang="en" open=""><summary>C</summary></details></details></main>';
		const closed = renderDocument({ html, title: 'T' }, { css: '' });

		assert.ok(
			closed.includes(
				'<main><details><summary><h2>A</h2></summary><p>a</p></details>' +
					'<details id="b"><summary>B</summary><details lang="en"><summary>C</summary></details></details></main>'
			)
		);
		assert.equal(renderDocument({ html, title: 'T' }, { css: '', details: 'closed' }), closed);
		assert.ok(
			renderDocument({ html, title: 'T' }, { css: '', details: 'open' }).includes(
				'<main><details open=""><summary><h2>A</h2></summary><p>a</p></details>' +
					'<details id="b" open=""><summary>B</summary><details lang="en" open=""><summary>C</summary></details></details></main>'
			)
		);
	});

	test('escapes HTML in the title and uses lang="no" when the page has no language', () => {
		const shown = renderDocument({ html: '', title: '</title><script>x</script> & "y"' }, { css: '' });

		assert.ok(shown.includes('<title>&lt;/title&gt;&lt;script&gt;x&lt;/script&gt; &amp; &quot;y&quot;</title>'));
		assert.ok(shown.includes('<html lang="no">'));
	});
});
