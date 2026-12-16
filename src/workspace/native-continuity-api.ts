/** Independent Typert contract for native session Recovery and Handoff; HHPI v1 is unchanged. */
import { z } from 'zod';
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol';
import {
    continuityArmRequestSchema,
    continuityArmResponseSchema,
    continuityCancelRequestSchema,
    continuityCancelResponseSchema,
    continuityHandoffRequestSchema,
    continuityHandoffResponseSchema,
    continuityReturnProgressRequestSchema,
    continuityReturnProgressResponseSchema,
    continuityStatusRequestSchema,
    continuityStatusResponseSchema,
    nativeSessionRefSchema,
} from './native-continuity-types.ts';

const safeId = z.string().min(1).max(2048).refine(value => !value.includes('\0'));
const nonNegativeTimestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveTimestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/**
 * Explicit on-demand query for capabilities, trusted quota reset time, and same-host target sources.
 * Never enumerates user history; quota CLI runs only when refreshQuota is explicitly true.
 */
export const continuityOptionsRequestSchema = z.strictObject({
    session: nativeSessionRefSchema,
    refreshQuota: z.boolean().optional(),
    includeTargets: z.boolean().optional(),
});
export type ContinuityOptionsRequest = z.infer<typeof continuityOptionsRequestSchema>;

export const continuityQuotaInfoSchema = z.strictObject({
    source: z.enum(['account/usage/read', 'account/rateLimits/read', 'none']),
    checkedAt: nonNegativeTimestamp,
    exhausted: z.boolean().nullable(),
    /** Trusted reset timestamp (Unix ms) derived strictly from exhausted bucket(s); latest across windows; null when unknown. */
    resetAt: positiveTimestamp.nullable(),
    account: z.string().max(256).nullable(),
    model: z.string().max(256).nullable(),
    bucketSummary: z.string().max(256).nullable(),
});
export type ContinuityQuotaInfo = z.infer<typeof continuityQuotaInfoSchema>;

export const continuityTargetModelOptionSchema = z.strictObject({
    id: safeId,
    label: z.string().max(256),
    reasoningEfforts: z.array(z.string().max(64)).optional(),
});
export type ContinuityTargetModelOption = z.infer<typeof continuityTargetModelOptionSchema>;

export const continuityTargetAccountOptionSchema = z.strictObject({
    id: safeId,
    label: z.string().max(256),
    isDefault: z.boolean().optional(),
});
export type ContinuityTargetAccountOption = z.infer<typeof continuityTargetAccountOptionSchema>;

export const continuityTargetOptionSchema = z.strictObject({
    hostId: z.literal('local'),
    sourceId: safeId,
    machineId: safeId,
    engine: safeId,
    online: z.boolean(),
    canCreate: z.boolean(),
    supportsModelSelection: z.boolean(),
    supportsAccountSelection: z.boolean(),
    models: z.array(continuityTargetModelOptionSchema),
    accounts: z.array(continuityTargetAccountOptionSchema),
});
export type ContinuityTargetOption = z.infer<typeof continuityTargetOptionSchema>;

export const continuityOptionsResponseSchema = z.strictObject({
    session: nativeSessionRefSchema,
    capabilities: z.strictObject({
        canResumeSameSession: z.boolean(),
        canRelay: z.boolean(),
        canHandoff: z.boolean(),
        canQueryQuota: z.boolean(),
    }),
    currentModel: z.string().max(256).nullable(),
    currentAccount: z.string().max(256).nullable(),
    quota: continuityQuotaInfoSchema.nullable(),
    targets: z.array(continuityTargetOptionSchema),
});
export type ContinuityOptionsResponse = z.infer<typeof continuityOptionsResponseSchema>;

export const nativeContinuityRpcInputs = {
    status: continuityStatusRequestSchema,
    options: continuityOptionsRequestSchema,
    arm: continuityArmRequestSchema,
    cancel: continuityCancelRequestSchema,
    handoff: continuityHandoffRequestSchema,
    returnProgress: continuityReturnProgressRequestSchema,
} as const;

export const nativeContinuityRpcOutputs = {
    status: continuityStatusResponseSchema,
    options: continuityOptionsResponseSchema,
    arm: continuityArmResponseSchema,
    cancel: continuityCancelResponseSchema,
    handoff: continuityHandoffResponseSchema,
    returnProgress: continuityReturnProgressResponseSchema,
} as const;

export type NativeContinuityRpcMethod = keyof typeof nativeContinuityRpcInputs;
export type NativeContinuityRpcRequest<K extends NativeContinuityRpcMethod> = z.input<(typeof nativeContinuityRpcInputs)[K]>;
export type NativeContinuityRpcResponse<K extends NativeContinuityRpcMethod> = z.output<(typeof nativeContinuityRpcOutputs)[K]>;

export type NativeContinuityApi = {
    [K in NativeContinuityRpcMethod]: (
        request: NativeContinuityRpcRequest<K>,
        signal?: AbortSignal,
    ) => Promise<RemoteResult<NativeContinuityRpcResponse<K>>>;
};

declare module '@deepseek-ai/dsh-typert-protocol' {
    interface RemoteErrorDetailsMap { 'nativeContinuity/error': { code: string; reason?: string } }
    interface TypertRemoteNamespaceMap {
        nativeContinuity: NativeContinuityApi;
    }
    interface TypertRemoteMap {
        'nativeContinuity/status': NativeContinuityApi['status'];
        'nativeContinuity/options': NativeContinuityApi['options'];
        'nativeContinuity/arm': NativeContinuityApi['arm'];
        'nativeContinuity/cancel': NativeContinuityApi['cancel'];
        'nativeContinuity/handoff': NativeContinuityApi['handoff'];
        'nativeContinuity/returnProgress': NativeContinuityApi['returnProgress'];
    }
}

export const NATIVE_CONTINUITY_REMOTE: TypertRemoteContribution = {
    package: 'hapi-dsh',
    descriptors: (Object.keys(nativeContinuityRpcInputs) as NativeContinuityRpcMethod[]).map(method => ({
        id: `hapi-dsh#nativeContinuity/${method}`,
        namespace: 'nativeContinuity',
        service: 'nativeContinuity',
        method,
        invocation: { kind: 'direct' },
        cancellation: { parameter: 'signal' },
        parameters: [{
            name: 'request',
            wire: 'request',
            source: 'json',
            codec: {
                mode: 'strict',
                typeSymbol: `hapi-dsh#nativeContinuity/${method}Input`,
                create: () => nativeContinuityRpcInputs[method],
            },
        }],
        result: {
            mode: 'strict',
            typeSymbol: `hapi-dsh#nativeContinuity/${method}Result`,
            create: () => nativeContinuityRpcOutputs[method],
        },
    })),
};

export const NATIVE_CONTINUITY_HOST_CONTRACT = {
    invocations: NATIVE_CONTINUITY_REMOTE.descriptors,
    services: [{
        key: 'nativeContinuity',
        exportName: 'NativeContinuityHostService',
        tags: [],
        members: [],
        types: [],
        summary: 'Owner-authorized native session Recovery and Handoff on the local source gateway.',
    }],
};
