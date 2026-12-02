// Lists all published content in Enonic XP as targets, for a sweep with createXpSource().
import type { Target } from './source.ts';
import { asObject, callService, type XpOptions } from './xp.ts';

/** The options of `fetchXpTargets()`. */
export type XpTargetsOptions = XpOptions & {
	/**
	 * @default every locale XP has
	 * The locales to list content in
	 */
	locales?: string[];
};

/**
 * Fetches a list of all published content in XP and returns it as targets, for a sweep with `createXpSource()`.
 *
 * The list only has what is published right now. XP moves news and press releases out of the published content a year
 * after they were published, so those are not in the list after that.
 *
 * @example
 * ```ts
 * await fetchXpTargets({ origin: 'https://www.nav.no', secret: env.SERVICE_SECRET, locales: ['no', 'en'] });
 * // [{ id: 'baf59cae-6de9-48fb-b8fb-4d873a275112', locale: 'no' }, …, { id: '0c1d2e3f-…', locale: 'en' }, …]
 * ```
 *
 * @throws If XP answers with an error
 */
export const fetchXpTargets = async ({ locales, ...xp }: XpTargetsOptions): Promise<Target[]> => {
	const fetchJson = async (service: string, params: Record<string, string>) => {
		const response = await callService(xp, service, params);
		if (!response.ok) throw new Error(`XP answered ${response.status} for ${service}`);
		return asObject(await response.json()) ?? {};
	};

	const localesToList = locales ?? (await fetchJson('locales', {})).locales;
	if (!Array.isArray(localesToList)) throw new Error('The `locales` service of XP returned no list of locales');

	const targets: Target[] = [];
	for (const locale of localesToList.filter((candidate) => typeof candidate === 'string')) {
		// The list comes in batches of 1000. The `nextAfter` of a batch is where the next batch starts.
		let after: string | undefined = '';
		while (after !== undefined) {
			// oxlint-disable-next-line no-await-in-loop -- the next batch can't be requested before this one has arrived
			const batch = await fetchJson('nodeList', { locale, after, count: '1000' });
			const nodes = Array.isArray(batch.nodes) ? batch.nodes.map(asObject) : [];
			for (const node of nodes) {
				if (typeof node?.id === 'string') targets.push({ id: node.id, locale });
			}
			// A `nextAfter` that is the same as the last one would return the same batch again, without end
			const { hasMore, nextAfter } = batch;
			after = hasMore === true && typeof nextAfter === 'string' && nextAfter !== after ? nextAfter : undefined;
		}
	}

	return targets;
};
