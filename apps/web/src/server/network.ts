import type { Pool } from "@toolstile/database/sql";
import { createDestinationPolicy } from "@toolstile/gateway";

export { permittedAddress } from "@toolstile/gateway";
/** How long a read of the private-network switch is reused. Saving settings on this
 * process applies at once; another process sharing the database sees it within this. */
const settingTtlMs = 5_000;
/**
 * Whether the instance allows private networks: the operator's saved setting, otherwise the
 * default an instance kept when it was upgraded (instanceDefaults), otherwise only local
 * mode (an embedded database on one person's computer); a new server deployment refuses them.
 */
export async function privateNetworksAllowed(
	executor: Pick<Pool, "query">,
	embedded: boolean,
) {
	const {
		rows: [row],
	} = await executor.query<{ allowed: boolean | null }>(
		`select coalesce(
			(select "allowPrivateNetwork" from instance_settings where id='instance'),
			(select "allowPrivateNetwork" from instance_defaults where id='instance')
		) as allowed`,
	);
	return row?.allowed ?? embedded;
}
/** The instance's destination policy, following the live private-network switch. */
export function createInstanceDestinationPolicy(
	pool: Pool,
	options: { embedded: boolean },
) {
	let cached: { value: boolean; until: number } | undefined;
	let pending: Promise<boolean> | undefined;
	let generation = 0;
	function allowPrivateNetworks() {
		if (cached && cached.until > Date.now())
			return Promise.resolve(cached.value);
		if (pending) return pending;
		const current = generation;
		const reading = privateNetworksAllowed(pool, options.embedded).then(
			(value) => {
				if (current === generation)
					cached = { value, until: Date.now() + settingTtlMs };
				return value;
			},
		);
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
