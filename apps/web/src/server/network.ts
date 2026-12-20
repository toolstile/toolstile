import type { Pool } from "@toolstile/database/sql";
import { createDestinationPolicy } from "@toolstile/gateway";

export { permittedAddress } from "@toolstile/gateway";
/** How long a read of the private-network switch is reused. Saving settings on this
 * process applies at once; another process sharing the database sees it within this. */
const settingTtlMs = 5_000;
/**
 * The instance's destination policy. Until an operator saves settings, private networks are
 * allowed only in local mode (an embedded database on one person's computer); a server
 * deployment refuses them.
 */
export function createInstanceDestinationPolicy(
	pool: Pool,
	options: { embedded: boolean },
) {
	let cached: { value: boolean; until: number } | undefined;
	let pending: Promise<boolean> | undefined;
	let generation = 0;
	async function read() {
		const {
			rows: [settings],
		} = await pool.query(
			"select \"allowPrivateNetwork\" from instance_settings where id='instance'",
		);
		return settings ? settings.allowPrivateNetwork === true : options.embedded;
	}
	function allowPrivateNetworks() {
		if (cached && cached.until > Date.now())
			return Promise.resolve(cached.value);
		if (pending) return pending;
		const current = generation;
		const reading = read().then((value) => {
			if (current === generation)
				cached = { value, until: Date.now() + settingTtlMs };
			return value;
		});
		pending = reading;
		void reading
			.finally(() => {
				if (pending === reading) pending = undefined;
			})
			.catch(() => {});
		return reading;
	}
	return {
		...createDestinationPolicy({ allowPrivateNetworks }),
		/** Drops the cached switch after settings change. */
		invalidate() {
			generation++;
			cached = undefined;
			pending = undefined;
		},
	};
}
