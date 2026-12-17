/**
 * Host & Runner Typert controller wiring NativeContinuityService to the local SourceGateway.
 *
 * Security & operational invariants:
 * - Authenticated owner principal only; unknown principals are never promoted to owner.
 * - Every session/source read, create, operate, and nativeCall is checked via remoteAccess.decide.
 * - Operates strictly on the local machine's SourceGateway (hostId === 'local'); cross-host routes rejected.
 * - Quota queries run only on explicit options(refreshQuota), explicit arm(), or due recovery tick().
 * - Never mutates default login; never persists raw conversation text, tool outputs, or credentials.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access';
import type { SessionId } from '@deepseek-ai/dsh-session';
import {
    Remote,
    RemoteError,
    TypertRemoteService,
    type Principal,
} from '@deepseek-ai/dsh-typert-protocol';
import { sourceStorageScope } from '@dsh-remote/native-runtime/remote/service';
import type { CodexCapabilities } from '../remote/codex-access.ts';
import { SourceAccessDenied, SourceError } from '../remote/errors.ts';
import { NativeSchedule } from './native-schedule.ts';
import type { SourceGateway, SourcePermission } from '../remote/gateway.ts';
import type { SourceEntry, SourcePage, SourceSession } from '../remote/protocol.ts';
import {
    appScopeKey,
    type AppAccountScope,
    type HostAppContext,
} from './app-service-types.ts';
import {
    computeProgressCursor,
    extractContinuityMessages,
    redactSensitiveText,
} from './handoff-context.ts';
import {
    continuityOptionsRequestSchema,
    type ContinuityOptionsRequest,
    type ContinuityOptionsResponse,
    type ContinuityQuotaInfo,
    type ContinuityTargetAccountOption,
    type ContinuityTargetModelOption,
    type ContinuityTargetOption,
} from './native-continuity-api.ts';
import {
    NativeContinuityError,
    NativeContinuityService,
    type NativeContinuityAdapter,
    type NativeCreateTargetSessionRequest,
    type NativeCreateTargetSessionResult,
    type NativeDeliverMessageRequest,
    type NativeSessionInspection,
    type NativeSessionMessagesPage,
} from './native-continuity.ts';
import {
    continuityArmRequestSchema,
    continuityCancelRequestSchema,
    continuityHandoffRequestSchema,
    continuityReturnProgressRequestSchema,
    continuityStatusRequestSchema,
    type ContinuityArmRequest,
    type ContinuityArmResponse,
    type ContinuityCancelRequest,
    type ContinuityCancelResponse,
    type ContinuityHandoffRequest,
    type ContinuityHandoffResponse,
    type ContinuityReturnProgressRequest,
    type ContinuityReturnProgressResponse,
    type ContinuityStatusRequest,
    type ContinuityStatusResponse,
    type ContinuityTargetSpec,
    type ContinuityTickSummary,
    type NativeProgressCursor,
    type NativeSessionRef,
} from './native-continuity-types.ts';

declare module '@deepseek-ai/cordis' {
    interface Context {
        nativeContinuity: NativeContinuityHostService;
    }
}

const OWNER_PRINCIPAL: Principal = Object.freeze({ kind: 'owner' });
const DEFAULT_ORIGIN = 'https://native-continuity.local';
const DEFAULT_TICK_INTERVAL_MS = 15_000;
const INSPECT_TAIL_LIMIT = 24;
const HANDOFF_TAIL_LIMIT = 48;
const HANDOFF_HEAD_LIMIT = 8;
const RETURN_DELTA_LIMIT = 64;

export interface NativeContinuityHostOptions {
    /** Optional override for SQLite database path (defaults to <directory>/continuity/native-continuity.sqlite). */
    dbPath?: string | undefined;
    /** Optional canonical secure origin partition for owner storage scope. */
    origin?: string | undefined;
    /** Periodic background tick interval in ms (<= 0 disables automatic timer). Defaults to 15000ms. */
    tickIntervalMs?: number | undefined;
    /** Injectable clock for deterministic tests. */
    now?: (() => number) | undefined;
}

// Bind the plan and quota identity in one SQLite write. Never persist credentials.
function executionKey(quota: ContinuityQuotaInfo) {
    return createHash('sha256').update(JSON.stringify([quota.source, quota.account, quota.model])).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeLabel(value: unknown, maxLen = 256): string | null {
    if (typeof value !== 'string') return null;
    const cleaned = redactSensitiveText(value).text.replace(/[\r\n\t]+/gu, ' ').trim();
    if (!cleaned) return null;
    return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen);
}

function sessionModelOf(session: SourceSession): string | null {
    return sanitizeLabel(session.codex?.model ?? session.agent?.model ?? null);
}

function parseTimestampMs(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.trunc(value < 1e12 ? value * 1000 : value);
    }
    if (typeof value === 'string' && value.trim()) {
        const trimmed = value.trim();
        if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
            const numeric = Number(trimmed);
            if (Number.isFinite(numeric) && numeric > 0) {
                return Math.trunc(numeric < 1e12 ? numeric * 1000 : numeric);
            }
        }
        const parsed = Date.parse(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) {
            return Math.trunc(parsed);
        }
    }
    return null;
}

function extractBucketResetAt(bucket: Record<string, unknown>): number | null {
    for (const key of ['resetTime', 'resetAt', 'resetsAt', 'resetTimeMs', 'resets_at', 'reset_time', 'nextResetAt']) {
        const ts = parseTimestampMs(bucket[key]);
        if (ts !== null) return ts;
    }
    return null;
}

function isBucketExhausted(bucket: Record<string, unknown>): boolean {
    if (typeof bucket.remainingFraction === 'number') return bucket.remainingFraction <= 0;
    if (bucket.exhausted === true || bucket.limitReached === true || bucket.isExhausted === true) return true;
    if (typeof bucket.remainingPercent === 'number' && Number.isFinite(bucket.remainingPercent) && bucket.remainingPercent <= 0) return true;
    if (typeof bucket.remaining === 'number' && Number.isFinite(bucket.remaining) && bucket.remaining <= 0) return true;
    if (typeof bucket.usedPercent === 'number' && Number.isFinite(bucket.usedPercent) && bucket.usedPercent >= 100) return true;
    if (typeof bucket.usedFraction === 'number' && Number.isFinite(bucket.usedFraction) && bucket.usedFraction >= 1) return true;
    if (typeof bucket.status === 'string' && ['exhausted', 'rate_limited', 'limit_reached', 'depleted'].includes(bucket.status.toLowerCase())) {
        return true;
    }
    return false;
}

function bucketMatchesModel(bucket: Record<string, unknown>, currentModel: string | null): boolean {
    const rawModels: string[] = [];
    for (const key of ['modelId', 'model', 'id']) {
        if (typeof bucket[key] === 'string' && bucket[key].trim()) rawModels.push(bucket[key].trim());
    }
    for (const key of ['models', 'modelIds']) {
        if (Array.isArray(bucket[key])) {
            for (const entry of bucket[key]) {
                if (typeof entry === 'string' && entry.trim()) rawModels.push(entry.trim());
            }
        }
    }
    // Account-wide / unlabelled buckets apply to all models on this account.
    if (rawModels.length === 0) return true;
    if (!currentModel) return true;
    const target = currentModel.trim().toLowerCase();
    return rawModels.some(candidate => candidate.toLowerCase() === target);
}

function collectQuotaBuckets(raw: Record<string, unknown>): Record<string, unknown>[] {
    const buckets: Record<string, unknown>[] = [];
    for (const key of ['buckets', 'quotas', 'models', 'limits', 'windows']) {
        const list = raw[key];
        if (Array.isArray(list)) {
            for (const item of list) {
                if (isRecord(item)) buckets.push(item);
            }
        }
    }
    const rateLimits = raw.rateLimits;
    if (Array.isArray(rateLimits)) {
        for (const item of rateLimits) {
            if (isRecord(item)) buckets.push(item);
        }
    } else if (isRecord(rateLimits)) {
        for (const key of ['primary', 'secondary', 'additional', 'daily', 'weekly']) {
            const win = rateLimits[key];
            if (isRecord(win)) buckets.push(win);
        }
        if (Array.isArray(rateLimits.windows)) {
            for (const win of rateLimits.windows) {
                if (isRecord(win)) buckets.push(win);
            }
        }
    }
    if (isRecord(raw.rateLimitsByLimitId)) {
        for (const [limitId, entry] of Object.entries(raw.rateLimitsByLimitId)) {
            if (!isRecord(entry)) continue;
            if (isRecord(entry.primary)) buckets.push({ ...entry.primary, limitId });
            if (isRecord(entry.secondary)) buckets.push({ ...entry.secondary, limitId });
            if (!isRecord(entry.primary) && !isRecord(entry.secondary)) buckets.push({ ...entry, limitId });
        }
    }
    for (const key of ['primary', 'secondary']) {
        if (isRecord(raw[key])) buckets.push(raw[key]);
    }
    return buckets;
}

function extractAccountLabel(raw: Record<string, unknown>): string | null {
    for (const key of ['account', 'accountId', 'activeAccount', 'email', 'profile']) {
        const value = raw[key];
        if (typeof value === 'string') {
            const label = sanitizeLabel(value);
            if (label) return label;
        }
        if (isRecord(value)) {
            for (const nested of ['id', 'account', 'email', 'name', 'label']) {
                const label = sanitizeLabel(value[nested]);
                if (label) return label;
            }
        }
    }
    if (isRecord(raw.user)) {
        const label = sanitizeLabel(raw.user.email ?? raw.user.id);
        if (label) return label;
    }
    return null;
}

/**
 * Pure parser for native quota responses (account/usage/read and account/rateLimits/read).
 * Extracts resetAt STRICTLY from exhausted buckets matching the session's model, taking the latest across windows.
 */
export function parseNativeQuotaResponse(
    source: 'account/usage/read' | 'account/rateLimits/read',
    raw: unknown,
    currentModel: string | null,
    checkedAt: number,
): ContinuityQuotaInfo {
    if (!isRecord(raw)) {
        return {
            source,
            checkedAt,
            exhausted: null,
            resetAt: null,
            account: null,
            model: currentModel,
            bucketSummary: null,
        };
    }

    const account = extractAccountLabel(raw);
    const model = currentModel ?? sanitizeLabel(raw.model ?? raw.modelId ?? null);
    const allBuckets = collectQuotaBuckets(raw);
    // AGY reports subscription pools. Bucket IDs identify windows, not models.
    if (Array.isArray(raw.groups) && model) {
        const id = model.toLowerCase();
        const pool = id.includes('gemini') ? 'gemini' : /claude|gpt/.test(id) ? '3p' : null;
        if (pool) for (const group of raw.groups) {
            if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
            for (const bucket of group.buckets) {
                if (!isRecord(bucket) || typeof bucket.id !== 'string' || !bucket.id.startsWith(pool + '-')) continue;
                if (typeof bucket.remainingFraction !== 'number' || !Number.isFinite(bucket.remainingFraction)) continue;
                allBuckets.push({ ...bucket, modelId: model });
            }
        }
    }
    const matchingBuckets = allBuckets.filter(bucket => bucketMatchesModel(bucket, model));

    if (matchingBuckets.length > 0) {
        const exhaustedBuckets = matchingBuckets.filter(isBucketExhausted);
        if (exhaustedBuckets.length === 0) {
            return {
                source,
                checkedAt,
                exhausted: false,
                resetAt: null,
                account,
                model,
                bucketSummary: `${matchingBuckets.length} window(s) available`,
            };
        }
        let latestResetAt: number | null = null;
        for (const bucket of exhaustedBuckets) {
            const ts = extractBucketResetAt(bucket);
            if (ts === null) { latestResetAt = null; break; }
            if (latestResetAt === null || ts > latestResetAt) {
                latestResetAt = ts;
            }
        }
        return {
            source,
            checkedAt,
            exhausted: true,
            resetAt: latestResetAt,
            account,
            model,
            bucketSummary: `${exhaustedBuckets.length}/${matchingBuckets.length} window(s) exhausted`,
        };
    }

    if (raw.exhausted === true || raw.limitReached === true) {
        return {
            source,
            checkedAt,
            exhausted: true,
            resetAt: extractBucketResetAt(raw),
            account,
            model,
            bucketSummary: 'limit reached',
        };
    }
    if (raw.exhausted === false || raw.limitReached === false) {
        return {
            source,
            checkedAt,
            exhausted: false,
            resetAt: null,
            account,
            model,
            bucketSummary: 'available',
        };
    }

    return {
        source,
        checkedAt,
        exhausted: null,
        resetAt: null,
        account,
        model,
        bucketSummary: null,
    };
}

function parseModelsList(raw: unknown): ContinuityTargetModelOption[] {
    const list = Array.isArray(raw)
        ? raw
        : isRecord(raw) && Array.isArray(raw.data)
            ? raw.data
            : isRecord(raw) && Array.isArray(raw.models)
                ? raw.models
                : [];
    const out: ContinuityTargetModelOption[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        if (typeof item === 'string') {
            const id = sanitizeLabel(item);
            if (id && !seen.has(id)) {
                seen.add(id);
                out.push({ id, label: id });
            }
            continue;
        }
        if (!isRecord(item)) continue;
        const id = sanitizeLabel(item.id ?? item.model ?? item.name);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const label = sanitizeLabel(item.displayName ?? item.label ?? item.name) ?? id;
        const rawEfforts = Array.isArray(item.supportedReasoningEfforts)
            ? item.supportedReasoningEfforts
            : Array.isArray(item.reasoningEfforts)
                ? item.reasoningEfforts
                : undefined;
        const efforts = rawEfforts
            ?.map(entry => typeof entry === 'string' ? entry : isRecord(entry) && typeof entry.reasoningEffort === 'string' ? entry.reasoningEffort : null)
            .filter((entry): entry is string => Boolean(entry && entry.length <= 64));
        out.push({
            id,
            label,
            ...(efforts && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
        });
    }
    return out;
}

function parseAccountsList(raw: unknown): ContinuityTargetAccountOption[] {
    const list = Array.isArray(raw)
        ? raw
        : isRecord(raw) && Array.isArray(raw.accounts)
            ? raw.accounts
            : isRecord(raw) && Array.isArray(raw.data)
                ? raw.data
                : [];
    const activeId = isRecord(raw) ? sanitizeLabel(raw.defaultEmail ?? raw.activeAccount ?? raw.defaultAccount ?? raw.current ?? null) : null;
    const out: ContinuityTargetAccountOption[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        if (typeof item === 'string') {
            const id = sanitizeLabel(item);
            if (id && !seen.has(id)) {
                seen.add(id);
                out.push({ id, label: id, ...(activeId === id ? { isDefault: true } : {}) });
            }
            continue;
        }
        if (!isRecord(item)) continue;
        const id = sanitizeLabel(item.id ?? item.account ?? item.email ?? item.name);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const label = sanitizeLabel(item.label ?? item.displayName ?? item.email ?? item.name) ?? id;
        const isDefault = item.isDefault === true || item.active === true || item.current === true || (activeId !== null && activeId === id);
        out.push({ id, label, ...(isDefault ? { isDefault: true } : {}) });
    }
    return out;
}

function cursorFromSourcePage(page: SourcePage): NativeProgressCursor {
    const messages = extractContinuityMessages(page.entries);
    const computed = computeProgressCursor(page.epoch, messages, page.session.updatedAt);
    const maxEntrySeq = page.entries.reduce((max, entry) => Math.max(max, Number(entry.event.seq)), -1);
    const seq = Math.max(computed.seq, maxEntrySeq, page.after ?? -1);
    const turns = page.turns ?? [];
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
    const turnCount = Math.max(computed.turnCount, lastTurn ? lastTurn.turn : 0, turns.length);
    const userMessageCount = Math.max(computed.userMessageCount, turns.length);
    const lastUserSeq = lastTurn
        ? Math.max(computed.lastUserSeq ?? -1, lastTurn.anchorSeq)
        : computed.lastUserSeq;
    return {
        epoch: page.epoch,
        seq,
        turnCount,
        userMessageCount,
        lastUserSeq: lastUserSeq !== null && lastUserSeq >= 0 ? lastUserSeq : null,
        ...(computed.lastMessageId ? { lastMessageId: computed.lastMessageId } : {}),
        updatedAt: page.session.updatedAt,
    };
}

function mapHostError(error: unknown): never {
    if (error instanceof RemoteError || (error instanceof DOMException && error.name === 'AbortError')) {
        throw error;
    }
    if (error instanceof SourceAccessDenied || (error instanceof NativeContinuityError && error.code === 'PERMISSION_DENIED')) {
        throw new RemoteError('remote-access/denied', 'Access to native continuity was denied.', {
            action: 'nativeContinuity',
            reason: 'no-allow',
        });
    }
    if (error instanceof NativeContinuityError) {
        const message = sanitizeLabel(error.message, 500) ?? 'Native continuity request failed.';
        throw new RemoteError('nativeContinuity/error', message, {
            code: error.code,
            ...(error.reason ? { reason: error.reason } : {}),
        }, { cause: error });
    }
    if (error instanceof SourceError) {
        const message = sanitizeLabel(error.message, 500) ?? 'Native source operation failed.';
        throw new RemoteError('nativeContinuity/error', message, { code: error.code }, { cause: error });
    }
    const message = error instanceof Error
        ? sanitizeLabel(error.message, 500) ?? 'Native continuity request failed.'
        : 'Native continuity request failed.';
    throw new RemoteError('nativeContinuity/error', message, { code: 'INVALID_REQUEST' }, { cause: error });
}

export class NativeContinuityHostService extends TypertRemoteService {
    private readonly lifetime = new AbortController();
    private readonly origin: string;
    private readonly now: () => number;
    private readonly service: NativeContinuityService;
    private readonly tickTimer: ReturnType<typeof setInterval> | undefined;
    private readonly principalByScopeKey = new Map<string, Principal>();
    private tickPromise: Promise<ContinuityTickSummary> | null = null;
    private disposed = false;

    readonly schedule: NativeSchedule;

    constructor(
        ctx: Context,
        private readonly gateway: SourceGateway,
        private readonly directory: string,
        options: NativeContinuityHostOptions = {},
    ) {
        super(ctx, 'nativeContinuity');
        const access = (id: string, action: 'hhpi/resolve' | 'hhpi/operate' | 'hhpi/receipt') => {
            this.assertAllowed(OWNER_PRINCIPAL, action, { kind: 'session', id: id as SessionId });
            return this.sourceAccess(OWNER_PRINCIPAL, action);
        };
        this.schedule = new NativeSchedule(join(directory, 'continuity', 'schedule.sqlite'), {
            resolve: (id, signal) => this.gateway.resolve(id, access(id, 'hhpi/resolve'), signal ?? this.lifetime.signal),
            send: (sessionId, operationId, text) => this.gateway.operate(
                { sessionId, operationId, kind: 'send', text }, access(sessionId, 'hhpi/operate')),
            receipt: (sessionId, operationId) => this.gateway.receiptById(
                { sessionId, operationId }, access(sessionId, 'hhpi/receipt'), this.lifetime.signal),
        });
        this.origin = options.origin ?? DEFAULT_ORIGIN;
        this.now = options.now ?? Date.now;

        const dbPath = options.dbPath ?? join(directory, 'continuity', 'native-continuity.sqlite');
        const ownerScope = this.scopeFor(OWNER_PRINCIPAL);
        this.principalByScopeKey.set(appScopeKey(ownerScope), OWNER_PRINCIPAL);

        const adapter = this.buildGatewayAdapter();
        this.service = new NativeContinuityService({
            path: dbPath,
            adapter,
            now: this.now,
            resolveContext: persistedScope => {
                // Only the exact authenticated owner scope of this Host/Runner may execute background recovery.
                if (
                    persistedScope.accountId !== ownerScope.accountId
                    || persistedScope.origin !== ownerScope.origin
                ) {
                    return null;
                }
                return this.hostContextFor(OWNER_PRINCIPAL);
            },
        });

        const intervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
        if (intervalMs > 0) {
            this.tickTimer = setInterval(() => {
                if (!this.disposed) {
                    void this.tick().catch(() => {});
                }
            }, intervalMs);
            this.tickTimer.unref();
        }
    }

    private get remoteAccess(): RemoteAccessService {
        return this.ctx.remoteAccess as unknown as RemoteAccessService;
    }

    private scopeFor(principal: Principal): AppAccountScope {
        return {
            accountId: sourceStorageScope(this.directory, principal),
            origin: this.origin,
        };
    }

    private decide(
        principal: Principal,
        action: `${string}/${string}`,
        resource: { kind: 'session'; id: SessionId } | { kind: 'hhpiSource'; id: string },
    ): boolean {
        if (this.lifetime.signal.aborted || this.disposed) return false;
        return this.remoteAccess.decide({
            principal,
            action,
            resources: [resource],
        }).kind === 'allow';
    }

    private assertAllowed(
        principal: Principal,
        action: `${string}/${string}`,
        resource: { kind: 'session'; id: SessionId } | { kind: 'hhpiSource'; id: string },
    ): void {
        if (!this.decide(principal, action, resource)) {
            throw new SourceAccessDenied();
        }
    }

    private sourceAccess(principal: Principal, action: `${string}/${string}`): (resource: SourcePermission) => boolean {
        return resource => this.decide(
            principal,
            action,
            resource.kind === 'source'
                ? { kind: 'hhpiSource', id: resource.id }
                : { kind: 'session', id: resource.id as SessionId },
        );
    }

    private assertLocalHost(hostId: string): void {
        if (hostId !== 'local') {
            throw new RemoteError(
                'remote-access/denied',
                'Native continuity operates strictly on the local source gateway (hostId must be "local").',
                { action: 'nativeContinuity', reason: 'cross-host' },
            );
        }
    }

    private principalForContext(context: HostAppContext): Principal {
        const principal = this.principalByScopeKey.get(appScopeKey(context.scope));
        if (!principal || principal.kind !== 'owner') {
            throw new SourceAccessDenied();
        }
        return principal;
    }

    private hostContextFor(principal: Principal): HostAppContext {
        if (principal.kind !== 'owner') {
            throw new SourceAccessDenied();
        }
        const scope = this.scopeFor(principal);
        this.principalByScopeKey.set(appScopeKey(scope), principal);
        return {
            scope,
            authorizeSource: async (source, signal) => {
                signal?.throwIfAborted();
                if (source.kind !== 'hhpi' || source.hostId !== 'local') {
                    throw new SourceAccessDenied();
                }
                this.assertAllowed(principal, 'hhpi/resolve', { kind: 'session', id: source.sessionId as SessionId });
                this.assertAllowed(principal, 'hhpi/read', { kind: 'session', id: source.sessionId as SessionId });
            },
        };
    }

    private requireOwnerCall(
        method: string,
        signal?: AbortSignal,
    ): { principal: Principal; context: HostAppContext; signal: AbortSignal } {
        const invocation = this.ctx.invocation;
        if (!invocation) {
            throw new RemoteError('remote-access/denied', 'An authenticated owner connection is required.', {
                action: `nativeContinuity/${method}`,
                reason: 'no-allow',
            });
        }
        const principal = invocation.peer?.principal;
        if (!principal || principal.kind !== 'owner') {
            throw new RemoteError('remote-access/denied', 'Only an authenticated owner may invoke native continuity.', {
                action: `nativeContinuity/${method}`,
                reason: 'owner-only',
            });
        }
        const combinedSignal = AbortSignal.any([
            this.lifetime.signal,
            invocation.signal,
            invocation.peer.signal,
            ...(signal ? [signal] : []),
        ]);
        combinedSignal.throwIfAborted();
        return {
            principal,
            context: this.hostContextFor(principal),
            signal: combinedSignal,
        };
    }

    private async readCapabilities(
        principal: Principal,
        sourceId: string,
        signal?: AbortSignal,
    ): Promise<CodexCapabilities | null> {
        if (!this.decide(principal, 'hhpi/nativeCapabilities', { kind: 'hhpiSource', id: sourceId })) {
            return null;
        }
        try {
            return await this.gateway.nativeCapabilities(
                sourceId,
                this.sourceAccess(principal, 'hhpi/nativeCapabilities'),
                signal,
            );
        } catch {
            return null;
        }
    }

    private async queryLiveQuota(
        principal: Principal,
        session: SourceSession,
        caps: CodexCapabilities | null,
        force: boolean,
        signal?: AbortSignal,
    ): Promise<ContinuityQuotaInfo | null> {
        const method: 'account/usage/read' | 'account/rateLimits/read' | null =
            // Codex exposes both calls, but only rateLimits carries resetsAt.
            caps?.methods['account/rateLimits/read'] === 'read'
                ? 'account/rateLimits/read'
                : caps?.methods['account/usage/read'] === 'read'
                    ? 'account/usage/read'
                    : null;
        if (!method) return null;
        this.assertAllowed(principal, 'hhpi/nativeCall', { kind: 'hhpiSource', id: session.sourceId });
        const params: Record<string, unknown> = method === 'account/usage/read'
            ? { threadId: session.nativeId, ...(force ? { force: true } : {}) }
            : {};
        const result = await this.gateway.nativeCall(
            { sourceId: session.sourceId, method, params },
            this.sourceAccess(principal, 'hhpi/nativeCall'),
            signal,
        );
        if (result.status !== 'accepted') return null;
        return parseNativeQuotaResponse(method, result.result, sessionModelOf(session), this.now());
    }

    private buildGatewayAdapter(): NativeContinuityAdapter {
        return {
            inspectSession: async (context, sessionRef, signal, expectedKey, refreshRecipientQuota): Promise<NativeSessionInspection> => {
                const principal = this.principalForContext(context);
                this.assertLocalHost(sessionRef.hostId);
                this.assertAllowed(principal, 'hhpi/resolve', { kind: 'session', id: sessionRef.sessionId as SessionId });
                this.assertAllowed(principal, 'hhpi/read', { kind: 'session', id: sessionRef.sessionId as SessionId });

                const resolved = await this.gateway.resolve(
                    sessionRef.sessionId,
                    this.sourceAccess(principal, 'hhpi/resolve'),
                    signal,
                );
                const page = await this.gateway.read(
                    { sessionId: sessionRef.sessionId, limit: INSPECT_TAIL_LIMIT },
                    this.sourceAccess(principal, 'hhpi/read'),
                    signal,
                );
                const cursor = cursorFromSourcePage(page);
                let sessionView: SourceSession = resolved;
                const online = resolved.status !== 'offline' && resolved.connection?.state !== 'offline';

                if (online && (expectedKey || (refreshRecipientQuota && resolved.agent?.inputIssue === 'quota_exhausted'))) {
                    const caps = await this.readCapabilities(principal, resolved.sourceId, signal);
                    const quota = await this.queryLiveQuota(principal, resolved, caps, true, signal);
                    if (expectedKey && (!quota || quota.exhausted === null || executionKey(quota) !== expectedKey)) {
                        throw new NativeContinuityError('CONFLICT', 'Cannot confirm the original account, model and quota.');
                    }
                    if (quota?.exhausted === false && resolved.agent?.inputIssue === 'quota_exhausted') {
                        // AGY inputIssue is a stale previous-turn hint; confirmed recovered quota must not be blocked by it.
                        const { inputIssue: _stale, ...restAgent } = resolved.agent;
                        sessionView = { ...resolved, agent: restAgent };
                    } else if (quota?.exhausted === true) {
                        sessionView = {
                            ...resolved,
                            agent: {
                                provider: resolved.agent?.provider ?? resolved.engine,
                                model: resolved.agent?.model ?? quota.model ?? '',
                                ...resolved.agent,
                                inputIssue: 'quota_exhausted',
                            },
                        };
                    }
                }

                return {
                    session: sessionView,
                    online,
                    cursor,
                    pathStyle: /^[A-Za-z]:[\\/]|^\\\\/u.test(sessionView.cwd) ? 'win32' : 'posix',
                };
            },

            readMessages: async (context, sessionRef, options, signal): Promise<NativeSessionMessagesPage> => {
                const principal = this.principalForContext(context);
                this.assertLocalHost(sessionRef.hostId);
                this.assertAllowed(principal, 'hhpi/read', { kind: 'session', id: sessionRef.sessionId as SessionId });
                const readAccess = this.sourceAccess(principal, 'hhpi/read');

                if (options?.afterCursor) {
                    const after = options.afterCursor;
                    try {
                        const page = after.seq >= 0
                            ? await this.gateway.read(
                                { sessionId: sessionRef.sessionId, epoch: after.epoch, after: after.seq, limit: options.limit ?? RETURN_DELTA_LIMIT },
                                readAccess,
                                signal,
                            )
                            : await this.gateway.read(
                                { sessionId: sessionRef.sessionId, epoch: after.epoch, limit: options.limit ?? RETURN_DELTA_LIMIT },
                                readAccess,
                                signal,
                            );
                        return {
                            epoch: page.epoch,
                            entries: page.entries,
                            cursor: cursorFromSourcePage(page),
                        };
                    } catch (error) {
                        if (error instanceof SourceError && error.code === 'STALE_VERSION') {
                            const latest = await this.gateway.read(
                                { sessionId: sessionRef.sessionId, limit: INSPECT_TAIL_LIMIT },
                                readAccess,
                                signal,
                            );
                            return {
                                epoch: latest.epoch,
                                entries: latest.entries,
                                cursor: cursorFromSourcePage(latest),
                            };
                        }
                        throw error;
                    }
                }

                // Bounded handoff read: recent tail + tiny head window to preserve the original task without scanning full history.
                const tailPage = await this.gateway.read(
                    { sessionId: sessionRef.sessionId, limit: options?.limit ?? HANDOFF_TAIL_LIMIT },
                    readAccess,
                    signal,
                );
                let combinedEntries: readonly SourceEntry[] = tailPage.entries;
                if (tailPage.hasBefore) {
                    const firstTurnAnchor = tailPage.turns?.[0]?.anchorSeq;
                    const headReq = firstTurnAnchor !== undefined
                        ? { sessionId: sessionRef.sessionId, epoch: tailPage.epoch, around: firstTurnAnchor, limit: HANDOFF_HEAD_LIMIT }
                        : { sessionId: sessionRef.sessionId, epoch: tailPage.epoch, after: 0, limit: HANDOFF_HEAD_LIMIT };
                    const headPage = await this.gateway.read(headReq, readAccess, signal).catch(() => null);
                    if (headPage && headPage.epoch === tailPage.epoch && headPage.entries.length > 0) {
                        const bySeq = new Map<number, SourceEntry>();
                        for (const entry of headPage.entries) bySeq.set(Number(entry.event.seq), entry);
                        for (const entry of tailPage.entries) bySeq.set(Number(entry.event.seq), entry);
                        combinedEntries = [...bySeq.values()].sort((a, b) => Number(a.event.seq) - Number(b.event.seq));
                    }
                }

                return {
                    epoch: tailPage.epoch,
                    entries: combinedEntries,
                    cursor: cursorFromSourcePage(tailPage),
                };
            },

            authorizeTargetSource: async (context, target, signal): Promise<void> => {
                signal?.throwIfAborted();
                const principal = this.principalForContext(context);
                this.assertLocalHost(target.hostId);
                this.assertAllowed(principal, 'hhpi/create', { kind: 'hhpiSource', id: target.sourceId });
                if (target.model || target.reasoningEffort || target.account) {
                    this.assertAllowed(principal, 'hhpi/nativeCapabilities', { kind: 'hhpiSource', id: target.sourceId });
                    this.assertAllowed(principal, 'hhpi/nativeCall', { kind: 'hhpiSource', id: target.sourceId });
                }
            },

            createTargetSession: async (context, request: NativeCreateTargetSessionRequest, signal): Promise<NativeCreateTargetSessionResult> => {
                const principal = this.principalForContext(context);
                this.assertLocalHost(request.hostId);
                this.assertAllowed(principal, 'hhpi/create', { kind: 'hhpiSource', id: request.sourceId });

                const catalog = await this.gateway.catalog(this.sourceAccess(principal, 'hhpi/catalog'), signal);
                const sourceMeta = catalog.sources.find(entry => entry.id === request.sourceId);
                if (!sourceMeta || !sourceMeta.online || !sourceMeta.create) {
                    return {
                        status: 'rejected',
                        message: 'Target source is unavailable or does not support creating sessions.',
                        retryable: true,
                    };
                }
                if (request.engine && sourceMeta.engine !== request.engine) {
                    return {
                        status: 'rejected',
                        message: 'Target source engine does not match the explicit request.',
                        retryable: true,
                    };
                }

                const needsCaps = Boolean(request.account || request.model || request.reasoningEffort);
                const caps = needsCaps ? await this.readCapabilities(principal, request.sourceId, signal) : null;

                if (request.account) {
                    if (caps?.methods['account/list'] !== 'read' || sourceMeta.engine !== 'antigravity') {
                        return {
                            status: 'rejected',
                            message: 'Target source does not support explicit per-session account selection.',
                            retryable: true,
                        };
                    }
                    const acctCall = await this.gateway.nativeCall(
                        { sourceId: request.sourceId, method: 'account/list', params: {} },
                        this.sourceAccess(principal, 'hhpi/nativeCall'),
                        signal,
                    );
                    if (acctCall.status !== 'accepted') {
                        return { status: 'rejected', message: 'Failed to verify target account availability.', retryable: true };
                    }
                    const availableAccounts = parseAccountsList(acctCall.result);
                    if (!availableAccounts.some(entry => entry.id === request.account || entry.label === request.account)) {
                        return { status: 'rejected', message: 'Requested target account is unavailable on this source.', retryable: true };
                    }
                }

                if (request.model || request.reasoningEffort) {
                    if (caps?.methods['thread/settings/update'] !== 'write') {
                        return {
                            status: 'rejected',
                            message: 'Target source does not support explicit model or reasoning effort selection.',
                            retryable: true,
                        };
                    }
                    if (request.model && caps.methods['model/list'] === 'read') {
                        const modelCall = await this.gateway.nativeCall(
                            { sourceId: request.sourceId, method: 'model/list', params: {} },
                            this.sourceAccess(principal, 'hhpi/nativeCall'),
                            signal,
                        );
                        if (modelCall.status === 'accepted') {
                            const availableModels = parseModelsList(modelCall.result);
                            if (availableModels.length > 0 && !availableModels.some(entry => entry.id === request.model)) {
                                return { status: 'rejected', message: 'Requested model is unavailable on the target source.', retryable: true };
                            }
                        }
                    }
                }

                // Never mutate default login; pass explicit antigravityAccount only to this creation request.
                const created = await this.gateway.create(
                    {
                        sourceId: request.sourceId,
                        operationId: request.operationId,
                        cwd: request.cwd,
                        ...(request.account ? { antigravityAccount: request.account } : {}),
                    },
                    this.sourceAccess(principal, 'hhpi/create'),
                );

                if (created.status !== 'accepted' || !created.session) {
                    return {
                        status: created.status,
                        message: created.message,
                        ...(created.status === 'rejected' ? { retryable: true } : {}),
                    };
                }

                if (request.model || request.reasoningEffort) {
                    const settingsResult = await this.gateway.nativeCall(
                        {
                            sourceId: request.sourceId,
                            method: 'thread/settings/update',
                            params: {
                                threadId: created.session.nativeId,
                                ...(request.model ? { model: request.model } : {}),
                                ...(request.reasoningEffort ? { effort: request.reasoningEffort, reasoningEffort: request.reasoningEffort } : {}),
                            },
                            operationId: `nc-cfg:${request.operationId}`,
                        },
                        this.sourceAccess(principal, 'hhpi/nativeCall'),
                        signal,
                    );
                    if (settingsResult.status !== 'accepted') {
                        return {
                            status: settingsResult.status,
                            message: settingsResult.message || 'Target session model configuration was not accepted.',
                        };
                    }
                }

                return {
                    status: 'accepted',
                    message: created.message,
                    session: created.session,
                    hostId: 'local',
                };
            },

            deliverMessage: async (context, request: NativeDeliverMessageRequest, signal) => {
                signal?.throwIfAborted();
                const principal = this.principalForContext(context);
                this.assertLocalHost(request.session.hostId);
                this.assertAllowed(principal, 'hhpi/operate', { kind: 'session', id: request.session.sessionId as SessionId });

                return this.gateway.operate(
                    {
                        sessionId: request.session.sessionId,
                        operationId: request.operationId,
                        kind: 'send',
                        text: request.text,
                    },
                    this.sourceAccess(principal, 'hhpi/operate'),
                );
            },
            getDeliveryReceipt: async (context, { session, operationId }, signal) => {
                signal?.throwIfAborted();
                const principal = this.principalForContext(context);
                this.assertLocalHost(session.hostId);
                this.assertAllowed(principal, 'hhpi/receipt', { kind: 'session', id: session.sessionId as SessionId });
                return this.gateway.receiptById(
                    { sessionId: session.sessionId, operationId },
                    this.sourceAccess(principal, 'hhpi/receipt'),
                    signal,
                );
            },
        };
    }

    @Remote('status')
    async status(raw: ContinuityStatusRequest, signal?: AbortSignal): Promise<ContinuityStatusResponse> {
        try {
            const { principal, context, signal: callSignal } = this.requireOwnerCall('status', signal);
            const request = continuityStatusRequestSchema.parse(raw);
            this.assertLocalHost(request.session.hostId);
            this.assertAllowed(principal, 'nativeContinuity/status', { kind: 'session', id: request.session.sessionId as SessionId });
            return await this.service.status(context, request, callSignal);
        } catch (error) {
            mapHostError(error);
        }
    }

    @Remote('options')
    async options(raw: ContinuityOptionsRequest, signal?: AbortSignal): Promise<ContinuityOptionsResponse> {
        try {
            const { principal, signal: callSignal } = this.requireOwnerCall('options', signal);
            const request = continuityOptionsRequestSchema.parse(raw);
            this.assertLocalHost(request.session.hostId);
            this.assertAllowed(principal, 'nativeContinuity/options', { kind: 'session', id: request.session.sessionId as SessionId });
            this.assertAllowed(principal, 'hhpi/resolve', { kind: 'session', id: request.session.sessionId as SessionId });

            const resolved = await this.gateway.resolve(
                request.session.sessionId,
                this.sourceAccess(principal, 'hhpi/resolve'),
                callSignal,
            );
            const sourceCaps = await this.readCapabilities(principal, resolved.sourceId, callSignal);
            const canQueryQuota = Boolean(
                sourceCaps?.methods['account/usage/read'] === 'read'
                || sourceCaps?.methods['account/rateLimits/read'] === 'read',
            );

            // Quota CLI runs ONLY when explicitly requested by user click (refreshQuota: true).
            const quota = request.refreshQuota === true && canQueryQuota
                ? await this.queryLiveQuota(principal, resolved, sourceCaps, true, callSignal).catch(() => null)
                : null;

            const targets: ContinuityTargetOption[] = [];
            if (request.includeTargets !== false) {
                const catalog = await this.gateway.catalog(this.sourceAccess(principal, 'hhpi/catalog'), callSignal);
                for (const src of catalog.sources) {
                    callSignal.throwIfAborted();
                    if (src.machineId !== resolved.machineId) continue;
                    if (!this.decide(principal, 'hhpi/create', { kind: 'hhpiSource', id: src.id })) continue;

                    const caps = src.id === resolved.sourceId
                        ? sourceCaps
                        : await this.readCapabilities(principal, src.id, callSignal);
                    const supportsModelSelection = caps?.methods['thread/settings/update'] === 'write';
                    const supportsAccountSelection = caps?.methods['account/list'] === 'read' && src.engine === 'antigravity';

                    let models: ContinuityTargetModelOption[] = [];
                    if (src.online && caps?.methods['model/list'] === 'read' && this.decide(principal, 'hhpi/nativeCall', { kind: 'hhpiSource', id: src.id })) {
                        const res = await this.gateway.nativeCall(
                            { sourceId: src.id, method: 'model/list', params: {} },
                            this.sourceAccess(principal, 'hhpi/nativeCall'),
                            callSignal,
                        ).catch(() => null);
                        if (res?.status === 'accepted') models = parseModelsList(res.result);
                    }

                    let accounts: ContinuityTargetAccountOption[] = [];
                    if (src.online && supportsAccountSelection && this.decide(principal, 'hhpi/nativeCall', { kind: 'hhpiSource', id: src.id })) {
                        const res = await this.gateway.nativeCall(
                            { sourceId: src.id, method: 'account/list', params: {} },
                            this.sourceAccess(principal, 'hhpi/nativeCall'),
                            callSignal,
                        ).catch(() => null);
                        if (res?.status === 'accepted') accounts = parseAccountsList(res.result);
                    }

                    targets.push({
                        hostId: 'local',
                        sourceId: src.id,
                        machineId: src.machineId,
                        engine: src.engine,
                        online: src.online,
                        canCreate: src.online && src.create,
                        supportsModelSelection,
                        supportsAccountSelection,
                        models,
                        accounts,
                    });
                }
            }

            const hasCreatableTarget = targets.some(target => target.canCreate);
            return {
                session: request.session,
                capabilities: {
                    canResumeSameSession: Boolean(resolved.capabilities.send),
                    canRelay: hasCreatableTarget,
                    canHandoff: hasCreatableTarget,
                    canQueryQuota,
                },
                currentModel: sessionModelOf(resolved) ?? quota?.model ?? null,
                currentAccount: quota?.account ?? null,
                quota,
                targets,
            };
        } catch (error) {
            mapHostError(error);
        }
    }

    @Remote('arm')
    async arm(raw: ContinuityArmRequest, signal?: AbortSignal): Promise<ContinuityArmResponse> {
        try {
            const { principal, context, signal: callSignal } = this.requireOwnerCall('arm', signal);
            const request = continuityArmRequestSchema.parse(raw);
            this.assertLocalHost(request.session.hostId);
            this.assertAllowed(principal, 'nativeContinuity/arm', { kind: 'session', id: request.session.sessionId as SessionId });
            if (request.target) {
                this.assertLocalHost(request.target.hostId);
                this.assertAllowed(principal, 'hhpi/create', { kind: 'hhpiSource', id: request.target.sourceId });
            }

            if (request.mode === 'scheduled-message') {
                this.assertAllowed(principal, 'hhpi/operate', { kind: 'session', id: request.session.sessionId as SessionId });
                return await this.service.arm(context, request, callSignal);
            }
            const resolved = await this.gateway.resolve(
                request.session.sessionId,
                this.sourceAccess(principal, 'hhpi/resolve'),
                callSignal,
            );
            const caps = await this.readCapabilities(principal, resolved.sourceId, callSignal);
            const quota = await this.queryLiveQuota(principal, resolved, caps, true, callSignal).catch(() => null);

            if (!quota?.exhausted || quota.resetAt === null) {
                throw new NativeContinuityError('INVALID_REQUEST', 'Quota reset time unknown. Cannot schedule recovery.');
            }
            if (request.resumeAt < quota.resetAt) {
                throw new NativeContinuityError('INVALID_REQUEST', 'Scheduled time precedes the source-reported reset.');
            }
            return await this.service.arm(context, request, callSignal, executionKey(quota));
        } catch (error) {
            mapHostError(error);
        }
    }

    @Remote('cancel')
    async cancel(raw: ContinuityCancelRequest, signal?: AbortSignal): Promise<ContinuityCancelResponse> {
        try {
            const { principal, context, signal: callSignal } = this.requireOwnerCall('cancel', signal);
            const request = continuityCancelRequestSchema.parse(raw);
            this.assertLocalHost(request.session.hostId);
            this.assertAllowed(principal, 'nativeContinuity/cancel', { kind: 'session', id: request.session.sessionId as SessionId });
            return await this.service.cancel(context, request, callSignal);
        } catch (error) {
            mapHostError(error);
        }
    }

    @Remote('handoff')
    async handoff(raw: ContinuityHandoffRequest, signal?: AbortSignal): Promise<ContinuityHandoffResponse> {
        try {
            const { principal, context, signal: callSignal } = this.requireOwnerCall('handoff', signal);
            const request = continuityHandoffRequestSchema.parse(raw);
            this.assertLocalHost(request.source.hostId);
            this.assertLocalHost(request.target.hostId);
            this.assertAllowed(principal, 'nativeContinuity/handoff', { kind: 'session', id: request.source.sessionId as SessionId });
            this.assertAllowed(principal, 'hhpi/create', { kind: 'hhpiSource', id: request.target.sourceId });
            return await this.service.handoff(context, request, callSignal);
        } catch (error) {
            mapHostError(error);
        }
    }

    @Remote('returnProgress')
    async returnProgress(raw: ContinuityReturnProgressRequest, signal?: AbortSignal): Promise<ContinuityReturnProgressResponse> {
        try {
            const { principal, context, signal: callSignal } = this.requireOwnerCall('returnProgress', signal);
            const request = continuityReturnProgressRequestSchema.parse(raw);
            if (request.fromSession) {
                this.assertLocalHost(request.fromSession.hostId);
                this.assertAllowed(principal, 'nativeContinuity/returnProgress', {
                    kind: 'session',
                    id: request.fromSession.sessionId as SessionId,
                });
            }
            return await this.service.returnProgress(context, request, callSignal);
        } catch (error) {
            mapHostError(error);
        }
    }

    /** Singleton non-overlapping tick runner for due scheduled recoveries (works with no browser attached). */
    async tick(options?: { now?: number; signal?: AbortSignal }): Promise<ContinuityTickSummary> {
        if (this.disposed) {
            return { now: options?.now ?? this.now(), processed: 0, outcomes: [] };
        }
        if (this.tickPromise) return this.tickPromise;
        const signal = options?.signal
            ? AbortSignal.any([this.lifetime.signal, options.signal])
            : this.lifetime.signal;
        const run = this.service.tick({ ...(options?.now !== undefined ? { now: options.now } : {}), signal })
            .finally(() => {
                if (this.tickPromise === run) this.tickPromise = null;
            });
        this.tickPromise = run;
        return run;
    }

    close(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.lifetime.abort();
        if (this.tickTimer) clearInterval(this.tickTimer);
        this.schedule.close();
        this.service.close();
    }
}

/**
 * Install the nativeContinuity Typert host contract and local SourceGateway service.
 * Used identically on Display Host and Source Runner via installSources().
 */
export function installNativeContinuity(
    ctx: Context,
    gateway: SourceGateway,
    directory: string,
    options?: NativeContinuityHostOptions,
): NativeContinuityHostService {
    const host = new NativeContinuityHostService(ctx, gateway, directory, options);
    ctx.effect(() => () => { host.close(); }, 'hhpi: native continuity lifecycle');
    return host;
}
