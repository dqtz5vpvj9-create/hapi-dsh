/**
 * Shared JSON-serializable contracts for native session Recovery and Handoff.
 * Native sessions remain the sole session entity; no logical session or cross-source downgrade is permitted.
 */
import { z } from 'zod';
import {
    appAccountScopeSchema,
    type AppAccountScope,
} from './app-service-types.ts';
import { sourceSessionId } from '../remote/protocol.ts';

const safeId = z.string().min(1).max(2048).refine(value => !value.includes('\0'), 'Identifiers cannot contain NUL bytes');
const safeShortLabel = z.string().min(1).max(256).refine(
    value => !/[\0\r\n]/u.test(value),
    'Labels cannot contain control characters',
);
const nonNegativeInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const cursorSeqSchema = z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER);
const positiveTimestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonNegativeTimestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const CREDENTIAL_LIKE_ACCOUNT_PATTERN = /^(?:bearer\s+|basic\s+|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN\b)/i;

/** Explicit account/profile identifier only — never credentials or tokens. */
export const continuityAccountLabelSchema = z.string().trim().min(1).max(256).refine(
    value => !/[\0\r\n\t]/u.test(value) && !CREDENTIAL_LIKE_ACCOUNT_PATTERN.test(value),
    'Account selector must be a profile identifier, never a credential or token',
);

export const nativeSessionIdentitySchema = z.strictObject({
    machineId: safeId,
    sourceId: safeId,
    engine: safeId,
    nativeId: safeId,
});
export type NativeSessionIdentity = z.infer<typeof nativeSessionIdentitySchema>;

/** Canonical route to a real native HHPI session. Matches Extract<AppSourceRoute, { kind: 'hhpi' }>. */
export const nativeSessionRefSchema = z.strictObject({
    kind: z.literal('hhpi'),
    hostId: safeId,
    sessionId: safeId,
    identity: nativeSessionIdentitySchema,
}).superRefine((route, ctx) => {
    let expected: string;
    try {
        expected = sourceSessionId(route.identity);
    } catch {
        ctx.addIssue({ code: 'custom', path: ['identity'], message: 'Invalid native session identity' });
        return;
    }
    if (route.sessionId !== expected) {
        ctx.addIssue({
            code: 'custom',
            path: ['sessionId'],
            message: 'The native sessionId must exactly match its canonical SourceIdentity',
        });
    }
});
export type NativeSessionRef = z.infer<typeof nativeSessionRefSchema>;

/** Stable native progress coordinate anchored to the source event epoch. */
export const nativeProgressCursorSchema = z.strictObject({
    epoch: safeId,
    executionKey: z.string().length(64).optional(),
    /** Highest observed event seq in this epoch, or -1 before any event exists. */
    seq: cursorSeqSchema,
    turnCount: nonNegativeInt,
    userMessageCount: nonNegativeInt,
    lastUserSeq: nonNegativeInt.nullable(),
    lastMessageId: safeId.optional(),
    updatedAt: nonNegativeTimestamp.optional(),
});
export type NativeProgressCursor = z.infer<typeof nativeProgressCursorSchema>;

/** Explicit same-workspace target selection for Handoff or Relay Recovery. */
export const continuityTargetSpecSchema = z.strictObject({
    hostId: safeId,
    sourceId: safeId,
    engine: safeShortLabel.optional(),
    model: safeShortLabel.optional(),
    reasoningEffort: safeShortLabel.optional(),
    account: continuityAccountLabelSchema.optional(),
});
export type ContinuityTargetSpec = z.infer<typeof continuityTargetSpecSchema>;

export const handoffContextBudgetSchema = z.strictObject({
    maxTotalChars: z.number().int().min(800).max(16_000).optional(),
    maxOriginalTaskChars: z.number().int().min(120).max(4_000).optional(),
    maxConstraintsChars: z.number().int().min(120).max(4_000).optional(),
    maxRecentDialogueChars: z.number().int().min(200).max(8_000).optional(),
    maxExecutionOutcomesChars: z.number().int().min(120).max(4_000).optional(),
    maxRecentTurns: z.number().int().min(1).max(20).optional(),
    maxOutcomeItems: z.number().int().min(1).max(20).optional(),
    maxItemChars: z.number().int().min(80).max(2_000).optional(),
});
export type HandoffContextBudgetInput = z.infer<typeof handoffContextBudgetSchema>;

export const recoveryModeSchema = z.enum(['same-session', 'relay', 'scheduled-message']);
export type RecoveryMode = z.infer<typeof recoveryModeSchema>;

export const recoveryStatusSchema = z.enum([
    'armed',
    'dispatching',
    'completed',
    'cancelled',
    'blocked',
    'superseded',
    'failed',
    'indeterminate',
]);
export type RecoveryStatus = z.infer<typeof recoveryStatusSchema>;

export const handoffLinkStatusSchema = z.enum([
    'pending_delivery',
    'active',
    'indeterminate',
    'failed',
]);
export type HandoffLinkStatus = z.infer<typeof handoffLinkStatusSchema>;

export const returnDeliveryStatusSchema = z.enum([
    'dispatching',
    'delivered',
    'indeterminate',
    'failed',
]);
export type ReturnDeliveryStatus = z.infer<typeof returnDeliveryStatusSchema>;

export const continuityStopReasonSchema = z.enum([
    'cancelled_by_user',
    'permission_denied',
    'source_offline',
    'session_busy',
    'pending_approval',
    'quota_still_exhausted',
    'send_unsupported',
    'user_activity_detected',
    'session_progressed',
    'history_epoch_changed',
    'workspace_mismatch',
    'create_rejected',
    'create_indeterminate',
    'delivery_rejected',
    'delivery_indeterminate',
    'process_interrupted',
    'no_new_progress',
    'link_not_active',
]);
export type ContinuityStopReason = z.infer<typeof continuityStopReasonSchema>;

export const observedPositionSchema = z.strictObject({
    epoch: safeId,
    seq: nonNegativeInt,
});
export type ObservedPosition = z.infer<typeof observedPositionSchema>;

export const recoveryPlanViewSchema = z.strictObject({
    id: safeId,
    scope: appAccountScopeSchema,
    source: nativeSessionRefSchema,
    mode: recoveryModeSchema,
    status: recoveryStatusSchema,
    resumeAt: positiveTimestamp,
    baselineCursor: nativeProgressCursorSchema,
    baselineCwd: z.string().min(1).max(4096),
    target: continuityTargetSpecSchema.nullable(),
    note: z.string().max(32768).nullable(),
    deliverOperationId: safeId,
    createOperationId: safeId.nullable(),
    linkId: safeId.nullable(),
    stopReason: continuityStopReasonSchema.nullable(),
    errorMessage: z.string().max(500).nullable(),
    observed: observedPositionSchema.nullable(),
    createdAt: nonNegativeTimestamp,
    updatedAt: nonNegativeTimestamp,
    executedAt: nonNegativeTimestamp.nullable(),
});
export type RecoveryPlanView = z.infer<typeof recoveryPlanViewSchema>;

export const returnDeliveryViewSchema = z.strictObject({
    id: safeId,
    linkId: safeId,
    operationId: safeId,
    deliverOperationId: safeId,
    status: returnDeliveryStatusSchema,
    fromCursor: nativeProgressCursorSchema.nullable(),
    candidateCursor: nativeProgressCursorSchema,
    includedCount: nonNegativeInt,
    stopReason: continuityStopReasonSchema.nullable(),
    errorMessage: z.string().max(500).nullable(),
    createdAt: nonNegativeTimestamp,
    updatedAt: nonNegativeTimestamp,
    deliveredAt: nonNegativeTimestamp.nullable(),
});
export type ReturnDeliveryView = z.infer<typeof returnDeliveryViewSchema>;

export const handoffLinkViewSchema = z.strictObject({
    id: safeId,
    scope: appAccountScopeSchema,
    source: nativeSessionRefSchema,
    target: nativeSessionRefSchema,
    cwd: z.string().min(1).max(4096),
    targetSpec: continuityTargetSpecSchema,
    status: handoffLinkStatusSchema,
    createOperationId: safeId,
    deliverOperationId: safeId,
    sourceDeliveredCursor: nativeProgressCursorSchema.nullable(),
    targetReturnedCursor: nativeProgressCursorSchema.nullable(),
    returnCount: nonNegativeInt,
    lastReturnAt: nonNegativeTimestamp.nullable(),
    pendingReturnDelivery: returnDeliveryViewSchema.nullable(),
    recoveryPlanId: safeId.nullable(),
    stopReason: continuityStopReasonSchema.nullable(),
    errorMessage: z.string().max(500).nullable(),
    createdAt: nonNegativeTimestamp,
    updatedAt: nonNegativeTimestamp,
});
export type HandoffLinkView = z.infer<typeof handoffLinkViewSchema>;

/** Short bounded user hint (never full transcript or credentials). */
const boundedNoteSchema = z.string().trim().min(1).max(500).refine(
    value => !value.includes('\0'),
    'Notes cannot contain NUL bytes',
);

const boundedGoalSchema = z.string().trim().min(1).max(2000).refine(
    value => !value.includes('\0'),
    'Goals cannot contain NUL bytes',
);

export const continuityStatusRequestSchema = z.strictObject({
    session: nativeSessionRefSchema,
});
export type ContinuityStatusRequest = z.infer<typeof continuityStatusRequestSchema>;

export const continuityStatusResponseSchema = z.strictObject({
    scope: appAccountScopeSchema,
    session: nativeSessionRefSchema,
    recovery: recoveryPlanViewSchema.nullable(),
    outgoingHandoffs: z.array(handoffLinkViewSchema),
    incomingHandoffs: z.array(handoffLinkViewSchema),
});
export type ContinuityStatusResponse = z.infer<typeof continuityStatusResponseSchema>;

export const continuityArmRequestSchema = z.strictObject({
    session: nativeSessionRefSchema,
    operationId: safeId,
    mode: recoveryModeSchema,
    /** Explicit known reset/resume timestamp (Unix ms). Unknown reset times must never be guessed. */
    resumeAt: positiveTimestamp,
    /** Explicit confirmation when reset time is known; false is strictly rejected. */
    resetTimeKnown: z.literal(true).optional(),
    target: continuityTargetSpecSchema.optional(),
    note: boundedNoteSchema.optional(),
    message: z.string().min(1).max(32768).refine(value => !!value.trim() && !value.includes('\0')).optional(),
}).superRefine((request, ctx) => {
    if (request.mode === 'scheduled-message' ? !request.message || request.note !== undefined || request.resetTimeKnown !== undefined : request.message !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['message'], message: 'An explicit message is only valid for a scheduled send.' });
    }
    if (request.mode !== 'relay' && request.target !== undefined) {
        ctx.addIssue({
            code: 'custom',
            path: ['target'],
            message: 'Same-session recovery must not specify an automatic target account or source switch',
        });
    }
    if (request.mode === 'relay') {
        if (!request.target) {
            ctx.addIssue({
                code: 'custom',
                path: ['target'],
                message: 'Relay recovery requires an explicit same-workspace target source/model/account',
            });
        } else if (request.target.hostId !== request.session.hostId) {
            ctx.addIssue({
                code: 'custom',
                path: ['target', 'hostId'],
                message: 'Relay recovery target must stay on the same Host as the native source session',
            });
        }
    }
});
export type ContinuityArmRequest = z.infer<typeof continuityArmRequestSchema>;

export const continuityArmResponseSchema = z.strictObject({
    plan: recoveryPlanViewSchema,
    reused: z.boolean(),
});
export type ContinuityArmResponse = z.infer<typeof continuityArmResponseSchema>;

export const continuityCancelRequestSchema = z.strictObject({
    session: nativeSessionRefSchema,
    planId: safeId.optional(),
});
export type ContinuityCancelRequest = z.infer<typeof continuityCancelRequestSchema>;

export const continuityCancelResponseSchema = z.strictObject({
    cancelled: z.boolean(),
    plan: recoveryPlanViewSchema.nullable(),
});
export type ContinuityCancelResponse = z.infer<typeof continuityCancelResponseSchema>;

export const continuityHandoffRequestSchema = z.strictObject({
    source: nativeSessionRefSchema,
    target: continuityTargetSpecSchema,
    operationId: safeId,
    goal: boundedGoalSchema.optional(),
    contextBudget: handoffContextBudgetSchema.optional(),
}).superRefine((request, ctx) => {
    if (request.target.hostId !== request.source.hostId) {
        ctx.addIssue({
            code: 'custom',
            path: ['target', 'hostId'],
            message: 'Handoff target must stay on the same Host and workspace as the source native session',
        });
    }
});
export type ContinuityHandoffRequest = z.infer<typeof continuityHandoffRequestSchema>;

export const continuityHandoffResponseSchema = z.strictObject({
    status: z.enum(['delivered', 'indeterminate', 'failed']),
    delivered: z.boolean(),
    reused: z.boolean(),
    link: handoffLinkViewSchema.nullable(),
    stopReason: continuityStopReasonSchema.nullable(),
    errorMessage: z.string().max(500).nullable(),
});
export type ContinuityHandoffResponse = z.infer<typeof continuityHandoffResponseSchema>;

export const continuityReturnProgressRequestSchema = z.strictObject({
    linkId: safeId,
    operationId: safeId,
    /** Optional assertion identifying the target session returning progress back to its origin. */
    fromSession: nativeSessionRefSchema.optional(),
    note: boundedNoteSchema.optional(),
    contextBudget: handoffContextBudgetSchema.optional(),
});
export type ContinuityReturnProgressRequest = z.infer<typeof continuityReturnProgressRequestSchema>;

export const continuityReturnProgressResponseSchema = z.strictObject({
    status: z.enum(['delivered', 'indeterminate', 'failed', 'no_new_progress', 'blocked']),
    delivered: z.boolean(),
    reused: z.boolean(),
    link: handoffLinkViewSchema,
    delivery: returnDeliveryViewSchema.nullable(),
    stopReason: continuityStopReasonSchema.nullable(),
    errorMessage: z.string().max(500).nullable(),
});
export type ContinuityReturnProgressResponse = z.infer<typeof continuityReturnProgressResponseSchema>;

export const continuityTickOutcomeSchema = z.strictObject({
    kind: z.enum(['recovery', 'reconcile_recovery', 'reconcile_handoff', 'reconcile_return']),
    id: safeId,
    status: z.string().min(1),
    stopReason: continuityStopReasonSchema.nullable(),
});
export type ContinuityTickOutcome = z.infer<typeof continuityTickOutcomeSchema>;

export const continuityTickSummarySchema = z.strictObject({
    now: nonNegativeTimestamp,
    processed: nonNegativeInt,
    outcomes: z.array(continuityTickOutcomeSchema),
});
export type ContinuityTickSummary = z.infer<typeof continuityTickSummarySchema>;

export const nativeContinuityInputs = {
    status: continuityStatusRequestSchema,
    arm: continuityArmRequestSchema,
    cancel: continuityCancelRequestSchema,
    handoff: continuityHandoffRequestSchema,
    returnProgress: continuityReturnProgressRequestSchema,
} as const;

export const nativeContinuityOutputs = {
    status: continuityStatusResponseSchema,
    arm: continuityArmResponseSchema,
    cancel: continuityCancelResponseSchema,
    handoff: continuityHandoffResponseSchema,
    returnProgress: continuityReturnProgressResponseSchema,
} as const;

export type NativeContinuityMethod = keyof typeof nativeContinuityInputs;
export type NativeContinuityRequest<K extends NativeContinuityMethod> = z.input<(typeof nativeContinuityInputs)[K]>;
export type NativeContinuityResponse<K extends NativeContinuityMethod> = z.output<(typeof nativeContinuityOutputs)[K]>;

export type { AppAccountScope };
