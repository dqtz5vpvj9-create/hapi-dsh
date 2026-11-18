/**
 * Minimal protocol compatibility identity exchanged by the Hub and paired Runners.
 * Removed Russian-doll patchSetSha256 / packageSetSha256 / bundle seal lockouts.
 */
export const RUNTIME_PROTOCOL = 2 as const;

export interface RuntimeIdentityV1 {
    readonly upstreamVersion: string;
    readonly capabilities: Readonly<Record<string, number>>;
    readonly protocol: typeof RUNTIME_PROTOCOL;
}

/** Identity of this process; checks protocol version and DSH version compatibility only. */
export function runtimeIdentity(input: { dshVersion: string; dshHome?: string; profile?: string; capabilities?: Readonly<Record<string, number>> }): RuntimeIdentityV1 {
    return {
        upstreamVersion: input.dshVersion,
        capabilities: input.capabilities ?? {},
        protocol: RUNTIME_PROTOCOL,
    };
}

/** Protocol and DSH version compatibility check; bundle hashes never lock out a Runner. */
export function identityMatches(left: RuntimeIdentityV1 | undefined, right: RuntimeIdentityV1 | undefined): boolean {
    if (!left || !right) return false;
    if (left.protocol !== right.protocol || left.upstreamVersion !== right.upstreamVersion) return false;
    const leftKeys = Object.keys(left.capabilities).sort();
    const rightKeys = Object.keys(right.capabilities).sort();
    return leftKeys.length === rightKeys.length
        && leftKeys.every((key, index) => key === rightKeys[index] && left.capabilities[key] === right.capabilities[key]);
}

/** Parser-side shape check for a received identity (ignores legacy extra bundle fields during rolling upgrades). */
export function validRuntimeIdentity(value: unknown): value is RuntimeIdentityV1 {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const identity = value as Record<string, unknown>;
    if (identity.protocol !== RUNTIME_PROTOCOL) return false;
    if (typeof identity.upstreamVersion !== 'string' || identity.upstreamVersion.length === 0 || identity.upstreamVersion.length > 200) return false;
    const capabilities = identity.capabilities;
    if (typeof capabilities !== 'object' || capabilities === null || Array.isArray(capabilities)) return false;
    for (const [key, cap] of Object.entries(capabilities)) {
        if (!/^[a-z][A-Za-z0-9-]{0,63}$/.test(key) || typeof cap !== 'number' || !Number.isInteger(cap) || cap < 0 || cap > 1_000) return false;
    }
    return true;
}
