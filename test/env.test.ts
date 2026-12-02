// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { parseEnv as parseEnvFile } from 'node:util';
import { parseEnv } from '../src/env.ts';

const required = {
	POD_IP: '10.6.1.17',
	REVALIDATOR_PROXY_ORIGIN: 'http://nav-enonicxp-frontend-revalidator-proxy',
	SERVICE_SECRET: 'hemmelig',
	SITE_ORIGIN: 'https://www.nav.no',
};

const naisVariables = {
	...required,
	OPEN_SEARCH_URI: 'https://opensearch.test:26482',
	OPEN_SEARCH_USERNAME: 'navno',
	OPEN_SEARCH_PASSWORD: 'passord',
	BUCKET_NAME: 'arkiv',
};

// Reads an env file in the root of the project: `readEnvFile('.env.test')` → `{ POD_IP: '127.0.0.1', … }`
const readEnvFile = (file: string) => parseEnvFile(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));

const messageOfFailure = (source: Record<string, string | undefined>) => {
	try {
		parseEnv(source);
		return '';
	} catch (e) {
		return (e as Error).message;
	}
};

test('gives back the configuration with its defaults, storage in OpenSearch and the bucket, and nothing else', () => {
	assert.deepEqual(parseEnv({ ...naisVariables, PATH: '/usr/bin', NAIS_CLUSTER_NAME: 'prod-gcp' }), {
		...required,
		PORT: 3000,
		SWEEP_DELAY_MS: 250,
		INVALIDATION_DELAY_MS: 5000,
		storage: {
			openSearch: { url: 'https://opensearch.test:26482', username: 'navno', password: 'passord' },
			bucketName: 'arkiv',
		},
	});
});

describe('storage', () => {
	test('is a directory when ARCHIVE_DIR is set, and then needs none of the variables for OpenSearch and the bucket', () => {
		assert.deepEqual(parseEnv({ ...required, ARCHIVE_DIR: 'captures' }).storage, { directory: 'captures' });
	});

	test('names each of the four variables for Nais that is missing when ARCHIVE_DIR is not set', () => {
		const message = messageOfFailure({ ...required, OPEN_SEARCH_URI: 'https://opensearch.test:26482' });

		assert.match(message, /Required when ARCHIVE_DIR is not set/);
		assert.match(message, /at OPEN_SEARCH_USERNAME/);
		assert.match(message, /at OPEN_SEARCH_PASSWORD/);
		assert.match(message, /at BUCKET_NAME/);
		assert.doesNotMatch(message, /at OPEN_SEARCH_URI/);
	});
});

describe('PORT, SWEEP_DELAY_MS and INVALIDATION_DELAY_MS', () => {
	test('are read as numbers', () => {
		const config = parseEnv({ ...naisVariables, PORT: '3010', SWEEP_DELAY_MS: '0', INVALIDATION_DELAY_MS: '1000' });

		assert.deepEqual([config.PORT, config.SWEEP_DELAY_MS, config.INVALIDATION_DELAY_MS], [3010, 0, 1000]);
	});

	for (const [name, value] of [
		['PORT', '0'],
		['PORT', 'http'],
		['SWEEP_DELAY_MS', '-1'],
		['INVALIDATION_DELAY_MS', '2.5'],
	] as const) {
		test(`rejects ${name}=${value}`, () => {
			assert.match(messageOfFailure({ ...naisVariables, [name]: value }), new RegExp(`at ${name}`));
		});
	}
});

for (const name of Object.keys(required)) {
	test(`requires ${name}`, () => {
		assert.match(messageOfFailure({ ...naisVariables, [name]: undefined }), new RegExp(`at ${name}`));
		assert.match(messageOfFailure({ ...naisVariables, [name]: '' }), new RegExp(`at ${name}`));
	});
}

test('requires the three origins to be URLs', () => {
	for (const name of ['REVALIDATOR_PROXY_ORIGIN', 'SITE_ORIGIN', 'PUBLIC_ORIGIN']) {
		assert.match(messageOfFailure({ ...naisVariables, [name]: 'www.nav.no' }), new RegExp(`at ${name}`));
	}
});

test("doesn't put the values in the message, since it ends up in the logs", () => {
	const message = messageOfFailure({ ...naisVariables, SITE_ORIGIN: 'hemmelig-verdi', OPEN_SEARCH_PASSWORD: '' });

	assert.match(message, /at SITE_ORIGIN/);
	assert.doesNotMatch(message, /hemmelig-verdi/);
});

test('`pnpm dev` and `pnpm test` have every variable the app needs, and `pnpm dev` stores in ./captures', () => {
	assert.deepEqual(parseEnv(readEnvFile('.env.development')).storage, { directory: 'captures' });
	assert.equal(parseEnv(readEnvFile('.env.test')).SITE_ORIGIN, 'http://site.test');
});
