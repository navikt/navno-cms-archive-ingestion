// Stores objects in a bucket in Google Cloud Storage, as the service account of the pod.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/** Where a sink stores bytes: the files that pages link to, and the pages as they were served. */
export type Bucket = {
	/**
	 * Stores an object under a name, with a description of what the bytes are. If the bucket already has an object with
	 * that name, nothing is stored and nothing fails, and the object keeps the description it was stored with. The sink
	 * names every object by the SHA-256 of its bytes, so an object that has the name also has the bytes.
	 *
	 * @param contentType The media type of the bytes, such as `application/pdf`
	 * @param customMetadata What the bytes are, such as `{ id: 'dd43500e-…:17abb518…', url: 'https://www.nav.no/_/…' }`.
	 *   It is stored with the object, so that the object can be identified from the bucket alone. Cloud Storage calls it
	 *   the custom metadata of the object.
	 */
	put: (name: string, bytes: Uint8Array, contentType: string, customMetadata?: Record<string, string>) => Promise<void>;
};

/** The options of `createBucket()`. */
export type BucketOptions = {
	/** The name of the bucket, as it is in `gcp.buckets` in `.nais/config.yml` */
	name: string;
	/** @default globalThis.fetch */
	fetch?: typeof globalThis.fetch;
	/**
	 * @default 60_000
	 * How long to wait for the bucket to answer, in milliseconds
	 */
	timeout?: number;
	/**
	 * @default the metadata server of Google Kubernetes Engine
	 * The URL that answers with an access token for the service account of the pod
	 */
	tokenUrl?: string;
	/** @default 'https://storage.googleapis.com' */
	storageOrigin?: string;
};

// On Nais, a pod gets the access token of the app's own Google service account from this URL. Nais gives that service
// account access to the buckets in `gcp.buckets`.
const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number() });

// Cloud Storage rejects an object whose custom metadata is larger than 8 KiB, counted as the keys and the values
// together (https://cloud.google.com/storage/quotas)
const MAX_CUSTOM_METADATA_BYTES = 8 * 1024;

// The size of custom metadata as Cloud Storage counts it: the bytes of every key and every value, in UTF-8.
//
// `customMetadataSize({ key: 'baf59cae-6de9-48fb-b8fb-4d873a275112:no' })` → 42
const customMetadataSize = (customMetadata: Record<string, string>) =>
	Object.entries(customMetadata).reduce((size, [key, value]) => size + Buffer.byteLength(key + value), 0);

// The object resource of the JSON API: what an object is stored with besides its bytes
type ObjectResource = { name: string; contentType: string; metadata?: Record<string, string> };

// Makes the body of a multipart upload: the object resource as JSON, then the bytes, as
// https://cloud.google.com/storage/docs/uploading-objects shows. A random UUID as the boundary is, in practice, never
// in the bytes. Every line ends with CRLF, as RFC 2046 requires of a multipart body.
//
// `multipartBody('b1', { name: 'files/abc.pdf', contentType: 'application/pdf' }, <the bytes of PDF>)` → the bytes of
// `--b1\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"name":"files/abc.pdf","contentType":"application/pdf"}\r\n--b1\r\nContent-Type: application/pdf\r\n\r\nPDF\r\n--b1--\r\n`
const multipartBody = (boundary: string, resource: ObjectResource, bytes: Uint8Array): Uint8Array =>
	Buffer.concat([
		Buffer.from(
			`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(resource)}\r\n` +
				`--${boundary}\r\nContent-Type: ${resource.contentType}\r\n\r\n`
		),
		bytes,
		Buffer.from(`\r\n--${boundary}--\r\n`),
	]);

/**
 * Makes a `Bucket` that stores in a bucket in Google Cloud Storage. It uploads with the JSON API of Cloud Storage, and
 * signs in with the access token that the metadata server gives the pod.
 *
 * Each object is uploaded with its custom metadata in the same request, as a multipart upload. Custom metadata that is
 * larger than Cloud Storage allows, 8 KiB, is left out, and the object is stored without it: the bytes are what the
 * archive needs, and the description only helps to identify them.
 *
 * @example
 * ```ts
 * const bucket = createBucket({ name: 'navno-cms-archive-ingestion-prod' });
 *
 * // Stores the object `files/1d393b00….pdf`, with the id and the URL of the file as its custom metadata
 * await bucket.put('files/1d393b00….pdf', bytes, 'application/pdf', { id: 'dd43500e-…:17abb518…', url: 'https://www.nav.no/_/…' });
 * // The bucket has the object now, so this stores nothing, and the object keeps the custom metadata it has
 * await bucket.put('files/1d393b00….pdf', bytes, 'application/pdf', { id: 'a0c97ea9-…:17abb518…', url: 'https://www.nav.no/_/…' });
 * ```
 *
 * `put()` throws when the metadata server gives no token, and when the bucket answers with an error.
 */
export const createBucket = ({
	name,
	fetch = globalThis.fetch,
	timeout = 60_000,
	tokenUrl = METADATA_TOKEN_URL,
	storageOrigin = 'https://storage.googleapis.com',
}: BucketOptions): Bucket => {
	let cachedToken: { token: string; expiresAt: number } | undefined;

	// Returns an access token for the service account of the pod. A token is valid for about an hour. It is asked for
	// again when the one from last time has less than a minute left.
	const accessToken = async (): Promise<string> => {
		if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;

		const response = await fetch(tokenUrl, {
			headers: { 'metadata-flavor': 'Google' },
			signal: AbortSignal.timeout(timeout),
		});
		if (!response.ok) throw new Error(`The metadata server answered ${response.status} for an access token`);

		const { access_token: token, expires_in: secondsLeft } = tokenSchema.parse(await response.json());
		cachedToken = { token, expiresAt: Date.now() + (secondsLeft - 60) * 1000 };
		return token;
	};

	return {
		put: async (objectName, bytes, contentType, customMetadata) => {
			const uploadUrl = new URL(`/upload/storage/v1/b/${encodeURIComponent(name)}/o`, storageOrigin);
			uploadUrl.searchParams.set('uploadType', 'multipart');
			uploadUrl.searchParams.set('name', objectName);
			// `ifGenerationMatch=0` makes Cloud Storage store the object only if the bucket has no object with this name.
			// Without the parameter, the upload would replace the object, and a bucket with a retention period doesn't
			// allow that.
			uploadUrl.searchParams.set('ifGenerationMatch', '0');

			// Custom metadata over the limit is left out, so that Cloud Storage still stores the bytes
			const metadataToStore =
				customMetadata && customMetadataSize(customMetadata) <= MAX_CUSTOM_METADATA_BYTES ? customMetadata : undefined;
			const resource: ObjectResource = {
				name: objectName,
				contentType,
				...(metadataToStore ? { metadata: metadataToStore } : {}),
			};
			const boundary = randomUUID();

			const response = await fetch(uploadUrl, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${await accessToken()}`,
					'content-type': `multipart/related; boundary=${boundary}`,
				},
				body: multipartBody(boundary, resource, bytes),
				signal: AbortSignal.timeout(timeout),
			});
			// 412 is the answer when the bucket already has an object with the name
			if (!response.ok && response.status !== 412) {
				throw new Error(`The bucket ${name} answered ${response.status} for ${objectName}`);
			}
		},
	};
};
