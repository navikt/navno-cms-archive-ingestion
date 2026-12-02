// Keeps what was fetched from XP in memory, for the next page that needs the same thing.

/**
 * Returns the promise that a cache has for a key. If it has none, it calls `fetchValue`, keeps the promise that it
 * returns, and returns that. Two callers that ask for the same key at the same time get the same promise, so the value
 * is fetched once.
 *
 * A promise that rejects is removed from the cache. The next caller then fetches the value again, and a request that
 * failed once doesn't fail every page that comes after it.
 *
 * @example
 * ```ts
 * const versionsByContent = new Map<string, Promise<XpVersion[]>>();
 * const fetchVersions = async () => (await xp.content(id, 'no'))?.versions ?? [];
 *
 * await cached(versionsByContent, `${id}:no`, fetchVersions); // asks XP
 * await cached(versionsByContent, `${id}:no`, fetchVersions); // the same list, and XP is not asked
 * ```
 */
export const cached = <Value>(
	cache: Map<string, Promise<Value>>,
	key: string,
	fetchValue: () => Promise<Value>
): Promise<Value> => {
	const existing = cache.get(key);
	if (existing) return existing;

	const fetching = fetchValue();
	cache.set(key, fetching);
	fetching.catch(() => cache.delete(key));
	return fetching;
};
