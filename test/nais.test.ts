// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { parseEnv } from '../src/env.ts';

const read = (file: string) => readFileSync(new URL(`../.nais/${file}`, import.meta.url), 'utf8');

const config = read('config.yml');

// Reads a vars file. It has two kinds of entries: `name: value`, and `name:` followed by lines of `  - value`.
//
// 'secret: nav-enonicxp\nexternalHosts:\n  - www.nav.no\n' → { secret: 'nav-enonicxp', externalHosts: ['www.nav.no'] }
const readVars = (file: string): Record<string, string | string[]> => {
	const vars: Record<string, string | string[]> = {};
	let list: string[] | undefined;
	for (const line of read(file).split('\n')) {
		const [, name, value] = /^(\w+):\s*(.*)$/.exec(line) ?? [];
		const [, item] = /^\s+- (.+)$/.exec(line) ?? [];
		if (name && value) vars[name] = value;
		if (name && !value) {
			list = [];
			vars[name] = list;
		}
		if (item) list?.push(item);
	}
	return vars;
};

// Fills in .nais/config.yml the way `nais deploy` does with Handlebars, for the three forms the file uses:
// `{{#if name}}…{{/if}}` and `{{#each name as |item|}}…{{/each}}` on lines of their own, and `{{name}}`.
const render = (vars: Record<string, string | string[]>): string =>
	config
		.replaceAll(/^[ \t]*\{\{#if (\w+)\}\}\n([\s\S]*?)^[ \t]*\{\{\/if\}\}\n/gm, (_, name: string, body: string) =>
			vars[name] ? body : ''
		)
		.replaceAll(
			/^[ \t]*\{\{#each (\w+) as \|(\w+)\|\}\}\n([\s\S]*?)^[ \t]*\{\{\/each\}\}\n/gm,
			(_, name: string, itemName: string, body: string) =>
				[vars[name] ?? []]
					.flat()
					.map((item) => body.replaceAll(`{{${itemName}}}`, item))
					.join('')
		)
		.replaceAll(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? `{{${name}}}`));

// The lines of one list in the rendered manifest, without the dashes.
//
// `listUnder(manifest, 'external:')` → `['host: storage.googleapis.com', 'host: www.nav.no']`
const listUnder = (manifest: string, heading: string): string[] => {
	const lines = manifest.split('\n');
	const start = lines.findIndex((line) => line.trim() === heading);
	const items: string[] = [];
	for (const line of lines.slice(start + 1)) {
		const [, item] = /^\s+- (.+)$/.exec(line) ?? [];
		if (!item) break;
		items.push(item);
	}
	return items;
};

// The part of the rendered manifest from one line to the next line that is indented as little
const section = (manifest: string, heading: string): string => {
	const lines = manifest.split('\n');
	const start = lines.findIndex((line) => line.trim() === heading);
	const indent = lines[start]?.search(/\S/) ?? 0;
	const end = lines.findIndex((line, index) => index > start && line.trim() !== '' && line.search(/\S/) <= indent);
	return lines.slice(start, end === -1 ? undefined : end).join('\n');
};

// What a pod gets besides the variables with a `value` in .nais/config.yml: Nais sets the three for OpenSearch and
// the IP address of the pod, and the secret has SERVICE_SECRET
const fromPlatform = {
	POD_IP: '10.6.1.17',
	SERVICE_SECRET: 'hemmelig',
	OPEN_SEARCH_URI: 'https://opensearch.test:26482',
	OPEN_SEARCH_USERNAME: 'navno',
	OPEN_SEARCH_PASSWORD: 'passord',
};

for (const file of ['vars-dev.yml', 'vars-prod.yml']) {
	describe(file, () => {
		const vars = readVars(file);
		const manifest = render({ ...vars, image: 'image:tag' });
		// The variables that the rendered manifest gives a value: `- name: SITE_ORIGIN` and `value: https://www.nav.no`
		const fromConfig = Object.fromEntries(
			[...manifest.matchAll(/- name: (\w+)\n\s+value: (.+)/g)].map(([, name, value]) => [name, value])
		);

		test('leaves no Handlebars in the manifest when the variables of the file are filled in', () => {
			assert.doesNotMatch(manifest, /\{\{|\}\}/);
		});

		test('gives the app every variable it needs, with storage in OpenSearch and the bucket that Nais makes', () => {
			const env = parseEnv({ ...fromConfig, ...fromPlatform });

			assert.deepEqual(env.storage, {
				openSearch: { url: 'https://opensearch.test:26482', username: 'navno', password: 'passord' },
				bucketName: vars.bucketName,
			});
			assert.deepEqual(listUnder(manifest, 'buckets:'), [`name: ${String(vars.bucketName)}`]);
		});

		test('sends the heartbeat to the proxy that is allowed to call the pod, and that the pod is allowed to call', () => {
			const proxy = `application: ${String(vars.revalidatorProxyApp)}`;

			assert.equal(fromConfig.REVALIDATOR_PROXY_ORIGIN, `http://${String(vars.revalidatorProxyApp)}`);
			assert.deepEqual(listUnder(section(manifest, 'inbound:'), 'rules:'), [proxy]);
			assert.ok(listUnder(section(manifest, 'outbound:'), 'rules:').includes(proxy));
		});

		test('is allowed to call the site it fetches the pages from', () => {
			const site = new URL(fromConfig.SITE_ORIGIN ?? '');
			const outbound = section(manifest, 'outbound:');

			// The site is either a host outside the cluster, or an app inside it
			const allowed = [
				...listUnder(outbound, 'external:').map((item) => item.replace('host: ', '')),
				...listUnder(outbound, 'rules:').map((item) => item.replace('application: ', '')),
			];
			assert.ok(allowed.includes(site.host), `${site.host} is not in ${allowed.join(', ')}`);
		});
	});
}

test('in dev, the pod is allowed to call XP, which the frontend redirects the URL of a file to', () => {
	const manifest = render({ ...readVars('vars-dev.yml'), image: 'image:tag' });

	assert.ok(listUnder(section(manifest, 'outbound:'), 'external:').includes('host: www.dev.nav.no'));
});

test('the pod listens on port 3000, where the proxy sends the events, and has 180 seconds to stop', () => {
	assert.match(config, /^ {2}port: 3000$/m);
	assert.match(config, /^ {2}terminationGracePeriodSeconds: 180$/m);
});

test('there is one pod, and no strategy other than the default rolling update', () => {
	assert.match(config, /replicas:\n\s+min: 1\n\s+max: 1/);
	assert.doesNotMatch(config, /^\s+strategy:/m);
});
