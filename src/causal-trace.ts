import { z } from 'zod';

export const safeTraceToken = z.string().min(1).max(1024);
const nonnegInt = z.number().int().nonnegative().max(86_400_000);
const unitRatio = z.number().min(0).max(1);

export const causalRpcSpanSchema = z.strictObject({
    method: z.string().min(1).max(256),
    target: z.string().max(1024).optional(),
    offsetMs: nonnegInt,
    durationMs: nonnegInt,
    ok: z.boolean(),
    semanticStatus: z.enum(['ok', 'degraded', 'rejected', 'indeterminate']).optional(),
    code: z.string().max(256).optional(),
    errorMessage: z.string().max(2048).optional(),
    onCriticalPath: z.boolean().optional(),
    criticalShare: unitRatio.optional(),
});
export const causalTraceOutcomeSchema = z.enum([
    'fulfilled', 'dead_click', 'degraded_ui', 'rpc_rejected', 'stalled_pending', 'frustration_abort', 'user_flagged',
]);
export const causalIdentitySchema = z.strictObject({
    hubId: z.string().max(512).optional(),
    hostId: z.string().max(512).optional(),
    sessionId: z.string().max(512).optional(),
    hapiSessionId: z.string().max(512).optional(),
    machineId: z.string().max(512).optional(),
    engine: z.string().max(512).optional(),
    clientInstanceId: z.string().min(1).max(128).optional(),
    runId: z.string().min(1).max(128).optional(),
    parentTraceId: z.string().min(1).max(160).optional(),
});
export const causalScreenshotSchema = z.strictObject({
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    dataBase64: z.string().min(1).max(4 * 1024 * 1024),
    name: z.string().max(120).optional(),
});
const finiteNonneg = z.number().min(0).max(86_400_000);
export const causalDiagnosisSchema = z.strictObject({
    anomalyKind: z.string().max(128).optional(),
    dominant: z.enum(['browserQueue', 'netProxy', 'loopLag', 'cpuSelf', 'dbIo', 'childRpc', 'unaccounted']).optional(),
    dominantShare: unitRatio.optional(),
    concentration: unitRatio.optional(),
    shares: z.record(z.string().max(32), unitRatio).optional(),
    surprisal: z.number().min(0).max(1_000_000).optional(),
    complexitySlope: z.number().min(-100).max(100).optional(),
    hawkesBranching: unitRatio.optional(),
    browserQueueMs: finiteNonneg.optional(),
    ttfbMs: finiteNonneg.optional(),
    proxyMs: finiteNonneg.optional(),
    lagMs: finiteNonneg.optional(),
    cpuMs: finiteNonneg.optional(),
    eluRatio: unitRatio.optional(),
    dbMs: finiteNonneg.optional(),
    dbQueries: nonnegInt.optional(),
    dbWriteTx: nonnegInt.optional(),
    rpcMs: finiteNonneg.optional(),
    rpcCount: nonnegInt.optional(),
    maxSerialRpc: nonnegInt.optional(),
    topRpcMethod: z.string().max(160).optional(),
    onCriticalPath: z.boolean().optional(),
    criticalPathMs: finiteNonneg.optional(),
    criticalRpcMethod: z.string().max(160).optional(),
    rssMB: finiteNonneg.optional(),
    heapUsedMB: finiteNonneg.optional(),
    heapDeltaMB: z.number().min(-1_000_000).max(1_000_000).optional(),
    nativeGapMB: finiteNonneg.optional(),
    topAllocator: z.string().max(256).optional(),
    topCpuFrame: z.string().max(256).optional(),
});
export const causalTraceSpanSchema = z.strictObject({
    traceId: z.string().min(1).max(160),
    surface: z.enum(['web', 'go', 'host']),
    action: z.enum(['click', 'submit', 'keydown', 'tap', 'route', 'flag', 'rpc', 'http', 'ws', 'error']),
    target: safeTraceToken,
    selector: z.string().max(1024).optional(),
    sessionId: z.string().max(512).optional(),
    paneId: z.string().max(256).optional(),
    url: z.string().max(1024).optional(),
    startedAt: z.number().int().nonnegative(),
    firstEffectMs: nonnegInt.optional(),
    settledMs: nonnegInt.optional(),
    outcome: causalTraceOutcomeSchema,
    effectCode: z.string().max(256).optional(),
    alertText: z.string().max(2048).optional(),
    userNote: z.string().max(4000).optional(),
    sceneSnapshot: z.string().max(4000).optional(),
    attachments: z.array(z.string().max(512)).max(6).optional(),
    screenshots: z.array(causalScreenshotSchema).max(4).optional(),
    userFlagged: z.boolean().optional(),
    rpcs: z.array(causalRpcSpanSchema).max(32),
    identity: causalIdentitySchema.optional(),
    buildId: z.string().max(256).optional(),
    diagnosis: causalDiagnosisSchema.optional(),
});
export const causalTraceBatchSchema = z.strictObject({ traces: z.array(causalTraceSpanSchema).min(1).max(64) });
export const causalTraceResultSchema = z.strictObject({
    recorded: z.number().int().nonnegative(),
    anomalies: z.number().int().nonnegative(),
});

export type CausalRpcSpan = z.infer<typeof causalRpcSpanSchema>;
export type CausalIdentity = z.infer<typeof causalIdentitySchema>;
export type CausalDiagnosis = z.infer<typeof causalDiagnosisSchema>;
export type CausalTraceSpan = z.infer<typeof causalTraceSpanSchema>;
export type CausalTraceBatch = z.infer<typeof causalTraceBatchSchema>;
export type CausalTraceResult = z.infer<typeof causalTraceResultSchema>;

export function isCausalAnomaly(span: CausalTraceSpan): boolean {
    return span.outcome !== 'fulfilled' || span.userFlagged === true || span.rpcs.some(rpc =>
        !rpc.ok || rpc.semanticStatus === 'degraded' || rpc.semanticStatus === 'rejected' || rpc.semanticStatus === 'indeterminate');
}

export function isStaticTracePath(pathname: string): boolean {
    return pathname.includes('/assets/')
        || pathname.includes('/open-in-app/icon/')
        || (pathname.includes('/plugins/') && !pathname.endsWith('/plugins/events'))
        || /\.(?:js|css|woff2|svg|png|ico)$/i.test(pathname);
}

/** The pinned DSH carrier places the endpoint after /api, including on forwarded routes. */
export function traceApiEndpoint(pathname: string): string | undefined {
    const match = /^(?:\/hapi-dsh(?:\/[^/]+)*?)?\/api(?:\/(.*))?$/.exec(pathname);
    return match ? match[1] ?? '' : undefined;
}

export function isTraceSink(method: string): boolean {
    return /(?:^|\/)(?:recordTraces|uploadFailure)$/.test(method);
}
