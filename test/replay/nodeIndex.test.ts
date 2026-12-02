// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indexNodes } from '../../src/replay/nodeIndex.ts';

const nodes = indexNodes(
	[
		{ id: 'f1', locale: 'no', type: 'portal:fragment' },
		{ id: 'f2', locale: 'no', type: 'portal:fragment' },
		{ id: 'f2', locale: 'en', type: 'portal:fragment' },
		{ id: 'p1', locale: 'nn', type: 'no.nav.navno:main-article', publicPath: '/nn/side' },
	],
	'no'
);

test('gives the type of content that a layer lists, and undefined for content that no layer lists', () => {
	assert.equal(nodes.typeOf('f1'), 'portal:fragment');
	assert.equal(nodes.typeOf('p1'), 'no.nav.navno:main-article');
	assert.equal(nodes.typeOf('x9'), undefined);
});

test('gives the layer of the page for content that is localized there, and the default layer for content that is not', () => {
	assert.equal(nodes.layerOf('f2', 'en'), 'en');
	assert.equal(nodes.layerOf('f1', 'en'), 'no');
	assert.equal(nodes.layerOf('p1', 'nn'), 'nn');
	// Content that no layer lists, and a layer that lists nothing
	assert.equal(nodes.layerOf('x9', 'en'), 'no');
	assert.equal(nodes.layerOf('f1', 'se'), 'no');
});
