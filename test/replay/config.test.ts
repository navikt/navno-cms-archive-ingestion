// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseReplayConfig } from '../../src/replay/config.ts';

const required = {
	XP_ORIGIN: 'https://www.dev.nav.no',
	RENDER_URL: 'https://www.intern.dev.nav.no/render-from-props',
	SERVICE_SECRET: 'hemmelig',
	PUBLIC_ORIGIN: 'https://www.ekstern.dev.nav.no',
	ARCHIVE_DIR: 'replay-dev',
};

const naisStorage = {
	OPEN_SEARCH_URI: 'https://opensearch.test:26482',
	OPEN_SEARCH_USERNAME: 'navno',
	OPEN_SEARCH_PASSWORD: 'passord',
	BUCKET_NAME: 'arkiv',
};

const messageOfFailure = (source: Record<string, string | undefined>) => {
	try {
		parseReplayConfig(source);
		return '';
	} catch (e) {
		return (e as Error).message;
	}
};

test('gives back the settings with their defaults, and nothing else', () => {
	assert.deepEqual(parseReplayConfig({ ...required, PATH: '/usr/bin', POD_IP: '10.6.1.17' }), {
		xpOrigin: 'https://www.dev.nav.no',
		renderUrl: 'https://www.intern.dev.nav.no/render-from-props',
		secret: 'hemmelig',
		publicOrigin: 'https://www.ekstern.dev.nav.no',
		storage: { directory: 'replay-dev' },
		defaultLocale: 'no',
		followSharedContent: true,
		skipFailedRenders: false,
		concurrency: 1,
	});
});

test('reads the settings that limit and change a run', () => {
	const config = parseReplayConfig({
		...required,
		REPLAY_LOCALES: 'no, en',
		REPLAY_CONTENT_IDS: 'baf59cae-6de9-48fb-b8fb-4d873a275112,0c1d2e3f-0000-4000-8000-000000000001',
		REPLAY_MAX_PAGES: '5',
		REPLAY_SHARED_CONTENT: 'false',
		REPLAY_SKIP_FAILED_RENDERS: 'true',
		REPLAY_CONCURRENCY: '4',
		REPLAY_DEFAULT_LOCALE: 'nb',
		REPLAY_PROGRESS_FILE: '/tmp/progress.jsonl',
	});

	assert.deepEqual(config.locales, ['no', 'en']);
	assert.deepEqual(config.contentIds, ['baf59cae-6de9-48fb-b8fb-4d873a275112', '0c1d2e3f-0000-4000-8000-000000000001']);
	assert.equal(config.maxPages, 5);
	assert.equal(config.followSharedContent, false);
	assert.equal(config.skipFailedRenders, true);
	assert.equal(config.concurrency, 4);
	assert.equal(config.defaultLocale, 'nb');
	assert.equal(config.progressFile, '/tmp/progress.jsonl');
});

test('takes a list that is set to nothing as a list that is not set', () => {
	const config = parseReplayConfig({ ...required, REPLAY_LOCALES: '', REPLAY_CONTENT_IDS: ' , ' });

	assert.equal(config.locales, undefined);
	assert.equal(config.contentIds, undefined);
});

describe('the public origin', () => {
	test('is SITE_ORIGIN when PUBLIC_ORIGIN is not set, as it is for the app', () => {
		const { PUBLIC_ORIGIN: _, ...withoutPublicOrigin } = required;

		assert.equal(
			parseReplayConfig({ ...withoutPublicOrigin, SITE_ORIGIN: 'https://www.nav.no' }).publicOrigin,
			'https://www.nav.no'
		);
		assert.equal(
			parseReplayConfig({ ...required, SITE_ORIGIN: 'http://nav-enonicxp-frontend-dev1' }).publicOrigin,
			'https://www.ekstern.dev.nav.no'
		);
	});

	test('is required: without PUBLIC_ORIGIN and SITE_ORIGIN the error names PUBLIC_ORIGIN', () => {
		const { PUBLIC_ORIGIN: _, ...withoutPublicOrigin } = required;

		assert.match(messageOfFailure(withoutPublicOrigin), /Required when SITE_ORIGIN is not set\n\s+→ at PUBLIC_ORIGIN/);
	});
});

describe('storage', () => {
	test('is OpenSearch and the bucket when ARCHIVE_DIR is not set, with the index prefix when one is given', () => {
		const { ARCHIVE_DIR: _, ...withoutDirectory } = required;
		const openSearch = { url: 'https://opensearch.test:26482', username: 'navno', password: 'passord' };

		assert.deepEqual(parseReplayConfig({ ...withoutDirectory, ...naisStorage }).storage, {
			openSearch,
			bucketName: 'arkiv',
		});
		assert.deepEqual(
			parseReplayConfig({ ...withoutDirectory, ...naisStorage, REPLAY_INDEX_PREFIX: 'replay-test-' }).storage,
			{ openSearch, bucketName: 'arkiv', indexPrefix: 'replay-test-' }
		);
	});

	test('is the directory when ARCHIVE_DIR is set, also when the variables for Nais are set', () => {
		assert.deepEqual(parseReplayConfig({ ...required, ...naisStorage }).storage, { directory: 'replay-dev' });
	});

	test('names each of the four variables for Nais that is missing when ARCHIVE_DIR is not set', () => {
		const { ARCHIVE_DIR: _, ...withoutDirectory } = required;
		const message = messageOfFailure({ ...withoutDirectory, OPEN_SEARCH_URI: 'https://opensearch.test:26482' });

		assert.match(message, /Required when ARCHIVE_DIR is not set/);
		assert.match(message, /at OPEN_SEARCH_USERNAME/);
		assert.match(message, /at OPEN_SEARCH_PASSWORD/);
		assert.match(message, /at BUCKET_NAME/);
		assert.doesNotMatch(message, /at OPEN_SEARCH_URI/);
	});

	test('rejects an index prefix that OpenSearch would not accept in the name of an index', () => {
		for (const prefix of ['Test-', '_test-', 'te st-']) {
			assert.match(messageOfFailure({ ...required, REPLAY_INDEX_PREFIX: prefix }), /at REPLAY_INDEX_PREFIX/);
		}
	});
});

describe('a variable that is missing or invalid', () => {
	test('is named in the error, without its value', () => {
		const message = messageOfFailure({
			...required,
			XP_ORIGIN: undefined,
			SERVICE_SECRET: '',
			RENDER_URL: 'hemmelig-verdi',
		});

		assert.match(message, /^Invalid environment variables:/);
		assert.match(message, /at XP_ORIGIN/);
		assert.match(message, /at SERVICE_SECRET/);
		assert.match(message, /at RENDER_URL/);
		assert.doesNotMatch(message, /hemmelig-verdi/);
	});

	test('has the message that the example in the documentation of parseReplayConfig() gives', () => {
		assert.equal(
			messageOfFailure({ ...required, XP_ORIGIN: undefined }),
			'Invalid environment variables:\n✖ Invalid input: expected string, received undefined\n  → at XP_ORIGIN'
		);
	});

	test('is a setting that is on or off with another value than true or false, and a number that is out of range', () => {
		assert.match(messageOfFailure({ ...required, REPLAY_SHARED_CONTENT: 'ja' }), /at REPLAY_SHARED_CONTENT/);
		assert.match(messageOfFailure({ ...required, REPLAY_MAX_PAGES: '0' }), /at REPLAY_MAX_PAGES/);
		assert.match(messageOfFailure({ ...required, REPLAY_CONCURRENCY: '17' }), /at REPLAY_CONCURRENCY/);
	});
});
