// node:test's test() returns a promise the runner tracks itself
/* oxlint-disable typescript/no-floating-promises */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createBucket } from '../../src/ingest.ts';
import { fakeFetch, type Route } from './fakes.ts';

const TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const token: Route = {
	body: JSON.stringify({ access_token: 'ya29.token', expires_in: 3599, token_type: 'Bearer' }),
	headers: { 'content-type': 'application/json' },
};

// The URL that an object with `name` is uploaded to in the bucket `arkiv`
const uploadUrl = (name: string) =>
	`https://storage.googleapis.com/upload/storage/v1/b/arkiv/o?uploadType=multipart&name=${encodeURIComponent(name)}&ifGenerationMatch=0`;

const PDF = new TextEncoder().encode('PDF');

// Reads the body of a multipart upload the way https://cloud.google.com/storage/docs/uploading-objects describes it:
// a part with the object resource as JSON, then a part with the bytes, each after the boundary in the content type.
const readMultipartUpload = (init: RequestInit | undefined) => {
	const contentType = new Headers(init?.headers).get('content-type') ?? '';
	const boundary = /^multipart\/related; boundary=(\S+)$/.exec(contentType)?.[1];
	assert.ok(boundary, `The content type is ${contentType}`);

	// latin1 reads each byte as one character, so the bytes of a part can be made again from its text
	const body = Buffer.from(init?.body as Uint8Array).toString('latin1');
	const opening = `--${boundary}\r\n`;
	const closing = `\r\n--${boundary}--\r\n`;
	assert.ok(body.startsWith(opening), 'The body starts with the boundary');
	assert.ok(body.endsWith(closing), 'The body ends with the boundary and two dashes');
	const parts = body.slice(opening.length, -closing.length).split(`\r\n--${boundary}\r\n`);
	assert.equal(parts.length, 2);

	// A part is its headers, an empty line, and its content
	const [resource, media] = parts.map((part) => {
		const end = part.indexOf('\r\n\r\n');
		return { headers: part.slice(0, end), content: Buffer.from(part.slice(end + '\r\n\r\n'.length), 'latin1') };
	});
	return {
		resourceHeaders: resource?.headers,
		resource: JSON.parse(resource?.content.toString('utf8') ?? '') as unknown,
		mediaHeaders: media?.headers,
		bytes: new Uint8Array(media?.content ?? []),
	};
};

describe('createBucket', () => {
	test('asks the metadata server for a token, and uploads the object with the token and with ifGenerationMatch=0', async () => {
		const { fetch, calls } = fakeFetch({ [TOKEN_URL]: token, [uploadUrl('files/abc.pdf')]: { body: '{}' } });
		const bucket = createBucket({ name: 'arkiv', fetch });

		await bucket.put('files/abc.pdf', PDF, 'application/pdf');

		const [tokenRequest, upload] = calls;
		assert.equal(tokenRequest?.url, TOKEN_URL);
		assert.equal(new Headers(tokenRequest?.init?.headers).get('metadata-flavor'), 'Google');
		assert.equal(upload?.url, uploadUrl('files/abc.pdf'));
		assert.equal(upload?.init?.method, 'POST');
		assert.equal(new Headers(upload?.init?.headers).get('authorization'), 'Bearer ya29.token');
	});

	test('sends the name and the media type of the object as JSON, and then its bytes, in one multipart upload', async () => {
		const { fetch, calls } = fakeFetch({ [TOKEN_URL]: token, [uploadUrl('files/abc.pdf')]: { body: '{}' } });
		const bucket = createBucket({ name: 'arkiv', fetch });
		// Bytes that are not text, with a line break and two dashes in them, as the bytes of a PDF can have
		const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x0d, 0x0a, 0x2d, 0x2d, 0xff, 0x00]);

		await bucket.put('files/abc.pdf', bytes, 'application/pdf');

		assert.deepEqual(readMultipartUpload(calls[1]?.init), {
			resourceHeaders: 'Content-Type: application/json; charset=UTF-8',
			resource: { name: 'files/abc.pdf', contentType: 'application/pdf' },
			mediaHeaders: 'Content-Type: application/pdf',
			bytes,
		});
	});

	test('stores the custom metadata with the object, in the same request', async () => {
		const { fetch, calls } = fakeFetch({ [TOKEN_URL]: token, [uploadUrl('files/abc.pdf')]: { body: '{}' } });
		const bucket = createBucket({ name: 'arkiv', fetch });
		const customMetadata = {
			id: 'dd43500e:17abb518',
			url: 'https://www.nav.no/_/attachment/download/dd43500e:17abb518/a.pdf',
		};

		await bucket.put('files/abc.pdf', PDF, 'application/pdf', customMetadata);

		assert.deepEqual(readMultipartUpload(calls[1]?.init).resource, {
			name: 'files/abc.pdf',
			contentType: 'application/pdf',
			metadata: customMetadata,
		});
	});

	test('leaves out custom metadata of more than 8 KiB in UTF-8, which Cloud Storage rejects, and stores the bytes without it', async () => {
		const { fetch, calls } = fakeFetch({
			[TOKEN_URL]: token,
			[uploadUrl('files/abc.pdf')]: { body: '{}' },
			[uploadUrl('files/def.pdf')]: { body: '{}' },
		});
		const bucket = createBucket({ name: 'arkiv', fetch });

		// 3 bytes in the key and 8 189 in the value: 8 KiB
		await bucket.put('files/abc.pdf', PDF, 'application/pdf', { url: 'x'.repeat(8189) });
		// 3 bytes in the key and 8 190 in the value, which is one byte more than 8 KiB. The value is 4 095 characters, and
		// each of them is two bytes in UTF-8.
		await bucket.put('files/def.pdf', PDF, 'application/pdf', { url: 'ø'.repeat(4095) });

		const [atTheLimit, overTheLimit] = calls.slice(1).map(({ init }) => readMultipartUpload(init));
		assert.deepEqual(atTheLimit?.resource, {
			name: 'files/abc.pdf',
			contentType: 'application/pdf',
			metadata: { url: 'x'.repeat(8189) },
		});
		assert.deepEqual(overTheLimit?.resource, { name: 'files/def.pdf', contentType: 'application/pdf' });
		assert.deepEqual(overTheLimit?.bytes, PDF);
	});

	test('asks for a token once when it uploads two objects', async () => {
		const { fetch, requestsTo } = fakeFetch({
			[TOKEN_URL]: token,
			[uploadUrl('files/abc.pdf')]: { body: '{}' },
			[uploadUrl('pages/def.html.gz')]: { body: '{}' },
		});
		const bucket = createBucket({ name: 'arkiv', fetch });

		await bucket.put('files/abc.pdf', PDF, 'application/pdf');
		await bucket.put('pages/def.html.gz', PDF, 'application/gzip');

		assert.equal(requestsTo(TOKEN_URL), 1);
	});

	test('asks for a new token when the one it has expires in less than a minute', async () => {
		const expiresSoon: Route = {
			body: JSON.stringify({ access_token: 'ya29.token', expires_in: 59 }),
			headers: { 'content-type': 'application/json' },
		};
		const { fetch, requestsTo } = fakeFetch({ [TOKEN_URL]: expiresSoon, [uploadUrl('files/abc.pdf')]: { body: '{}' } });
		const bucket = createBucket({ name: 'arkiv', fetch });

		await bucket.put('files/abc.pdf', PDF, 'application/pdf');
		await bucket.put('files/abc.pdf', PDF, 'application/pdf');

		assert.equal(requestsTo(TOKEN_URL), 2);
	});

	test('does not fail when the bucket answers 412, which means that it already has an object with the name', async () => {
		const { fetch } = fakeFetch({ [TOKEN_URL]: token, [uploadUrl('files/abc.pdf')]: { status: 412, body: '{}' } });
		const bucket = createBucket({ name: 'arkiv', fetch });

		await bucket.put('files/abc.pdf', PDF, 'application/pdf');
	});

	test('throws with the status and the name of the object when the bucket answers with another error', async () => {
		const { fetch } = fakeFetch({ [TOKEN_URL]: token, [uploadUrl('files/abc.pdf')]: { status: 403, body: '{}' } });
		const bucket = createBucket({ name: 'arkiv', fetch });

		await assert.rejects(bucket.put('files/abc.pdf', PDF, 'application/pdf'), {
			message: 'The bucket arkiv answered 403 for files/abc.pdf',
		});
	});

	test('throws when the metadata server gives no token, and uploads nothing', async () => {
		const { fetch, calls } = fakeFetch({ [TOKEN_URL]: { status: 404 } });
		const bucket = createBucket({ name: 'arkiv', fetch });

		await assert.rejects(bucket.put('files/abc.pdf', PDF, 'application/pdf'), {
			message: 'The metadata server answered 404 for an access token',
		});
		assert.equal(calls.length, 1);
	});
});
