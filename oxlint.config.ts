import { defineConfig } from 'oxlint';

export default defineConfig({
	plugins: ['typescript', 'unicorn', 'oxc', 'promise'],
	categories: { correctness: 'error', suspicious: 'error', perf: 'error' },
	options: { reportUnusedDisableDirectives: 'warn', typeAware: true },
	rules: {
		'no-console': 'error',
		'typescript/no-explicit-any': 'error',
		// It would flag every deliberate cast, as in navno-server
		'typescript/no-unsafe-type-assertion': 'off',
		// Enonic XP names the fields it adds to content with a leading underscore. OpenSearch answers with a document
		// in `_source`.
		'no-underscore-dangle': ['error', { allow: ['_id', '_path', '_versionKey', '_ts', '_source'] }],
	},
	ignorePatterns: ['captures', 'test/fixtures'],
});
