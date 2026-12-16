/**
 * Server-side native session Recovery and Handoff service backed by Host-owned SQLite.
 *
 * Invariants:
 * - Native session is the sole session entity; no logical session or merged history is created.
 * - All persisted state is strictly partitioned by (principal scope, hostId, native sessionId).
 * - Zero credentials and zero full transcripts/prompt bodies are persisted in SQLite.
 * - Pre-flight checks (auth, online, busy, pending approval, native progress/user activity,
 *   epoch stability, quota, duplicate scheduling) run before every scheduled recovery delivery.
 * - Indeterminate deliveries are never automatically re-dispatched and never marked succeeded.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import {
    appAccountScopeSchema,
    appScopeKey,
    appSourceKey,
    type AppAccountScope,
    type HostAppContext,
} from './app-service-types.ts';
import { SourceAccessDenied, SourceError } from '../remote/errors.ts';
import {
    sourceSessionId,
    type SourceEntry,
    type SourceReceipt,
    type SourceSession,
} from '../remote/protocol.ts';
import {
    buildHandoffContext,
    buildRecoveryContinuePrompt,
    buildReturnProgressContext,
    computeProgressCursor,
    extractContinuityMessages,
    isSameWorkspacePath,
    normalizeWorkspacePath,
    redactSensitiveText,
    type NativeContinuityMessage,
} from './handoff-context.ts';
import {
    continuityArmRequestSchema,
    continuityCancelRequestSchema,
    continuityHandoffRequestSchema,
    continuityReturnProgressRequestSchema,
    continuityStatusRequestSchema,
    continuityTargetSpecSchema,
    nativeProgressCursorSchema,
    nativeSessionRefSchema,
    observedPositionSchema,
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
    type ContinuityStopReason,
    type ContinuityTargetSpec,
    type ContinuityTickOutcome,
    type ContinuityTickSummary,
    type HandoffLinkStatus,
    type HandoffLinkView,
    type NativeProgressCursor,
    type NativeSessionRef,
    type ObservedPosition,
    type RecoveryMode,
    type RecoveryPlanView,
    type RecoveryStatus,
    type ReturnDeliveryStatus,
    type ReturnDeliveryView,
} from './native-continuity-types.ts';

export type NativeContinuityErrorCode =
    | 'INVALID_REQUEST'
    | 'CONFLICT'
    | 'NOT_FOUND'
    | 'PERMISSION_DENIED'
    | 'WORKSPACE_MISMATCH'
    | 'UNAVAILABLE'
    | 'CLOSED';

export class NativeContinuityError extends Error {
    readonly code: NativeContinuityErrorCode;
    readonly reason?: ContinuityStopReason | undefined;

    constructor(
        code: NativeContinuityErrorCode,
        message: string,
        reason?: ContinuityStopReason,
        options?: ErrorOptions,
    ) {
        super(message, options);
        this.name = 'NativeContinuityError';
        this.code = code;
        this.reason = reason;
    }
}

export interface NativeSessionInspection {
    session: SourceSession;
    online: boolean;
    cursor: NativeProgressCursor;
    pathStyle?: 'posix' | 'win32' | undefined;
}

export interface NativeSessionMessagesPage {
    epoch: string;
    entries?: readonly SourceEntry[] | undefined;
    messages?: readonly NativeContinuityMessage[] | undefined;
    cursor?: NativeProgressCursor | undefined;
}

export interface NativeCreateTargetSessionRequest {
    hostId: string;
    sourceId: string;
    engine?: string | undefined;
    cwd: string;
    model?: string | undefined;
    reasoningEffort?: string | undefined;
    /** Explicit target account/profile label; adapter must never mutate default account. */
    account?: string | undefined;
    operationId: string;
}

export interface NativeCreateTargetSessionResult {
    status: 'accepted' | 'rejected' | 'indeterminate';
    message: string;
    session?: SourceSession | undefined;
    hostId?: string | undefined;
    cursor?: NativeProgressCursor | undefined;
    retryable?: true | undefined;
}

export interface NativeDeliverMessageRequest {
    session: NativeSessionRef;
    operationId: string;
    text: string;
    model?: string | undefined;
    reasoningEffort?: string | undefined;
    account?: string | undefined;
}

export interface NativeContinuityAdapter {
    inspectSession(
        context: HostAppContext,
        session: NativeSessionRef,
        signal?: AbortSignal,
        expectedKey?: string,
        refreshRecipientQuota?: boolean,
    ): Promise<NativeSessionInspection>;

    readMessages(
        context: HostAppContext,
        session: NativeSessionRef,
        options?: { afterCursor?: NativeProgressCursor | null | undefined; limit?: number | undefined },
        signal?: AbortSignal,
    ): Promise<NativeSessionMessagesPage>;

    authorizeTargetSource?(
        context: HostAppContext,
        target: ContinuityTargetSpec,
        signal?: AbortSignal,
    ): void | Promise<void>;

    createTargetSession(
        context: HostAppContext,
        request: NativeCreateTargetSessionRequest,
        signal?: AbortSignal,
    ): Promise<NativeCreateTargetSessionResult>;

    deliverMessage(
        context: HostAppContext,
        request: NativeDeliverMessageRequest,
        signal?: AbortSignal,
    ): Promise<SourceReceipt>;

    getDeliveryReceipt(
        context: HostAppContext,
        request: { session: NativeSessionRef; operationId: string },
        signal?: AbortSignal,
    ): Promise<SourceReceipt | null>;
}

export interface NativeContinuityServiceOptions {
    /** Host-owned private SQLite file path (chmod 0600) or ':memory:'. */
    path: string;
    adapter: NativeContinuityAdapter;
    /** Resolves an active authenticated HostAppContext for a persisted principal scope during tick(). */
    resolveContext?: (scope: AppAccountScope) => HostAppContext | null | Promise<HostAppContext | null>;
    now?: () => number;
    generateId?: () => string;
    /** Optional background poll interval in ms; omitted by default for deterministic host/test scheduling. */
    pollIntervalMs?: number;
}

interface RecoveryRow {
    id: string;
    scope_key: string;
    source_key: string;
    host_id: string;
    session_id: string;
    scope_json: string;
    source_json: string;
    mode: string;
    status: string;
    resume_at: number;
    baseline_cursor_json: string;
    baseline_cwd: string;
    target_spec_json: string | null;
    note: string | null;
    arm_operation_id: string;
    arm_intent_json: string;
    create_operation_id: string | null;
    deliver_operation_id: string;
    link_id: string | null;
    stop_reason: string | null;
    error_message: string | null;
    observed_cursor_json: string | null;
    run_instance_id: string | null;
    created_at: number;
    updated_at: number;
    executed_at: number | null;
}

interface HandoffLinkRow {
    id: string;
    scope_key: string;
    source_key: string;
    target_key: string;
    scope_json: string;
    source_json: string;
    target_json: string;
    cwd: string;
    target_spec_json: string;
    status: string;
    create_operation_id: string;
    deliver_operation_id: string;
    handoff_operation_id: string;
    handoff_intent_json: string;
    source_delivered_cursor_json: string | null;
    target_returned_cursor_json: string | null;
    return_count: number;
    last_return_at: number | null;
    recovery_plan_id: string | null;
    stop_reason: string | null;
    error_message: string | null;
    run_instance_id: string | null;
    created_at: number;
    updated_at: number;
}

interface ReturnDeliveryRow {
    id: string;
    scope_key: string;
    link_id: string;
    operation_id: string;
    deliver_operation_id: string;
    intent_json: string;
    status: string;
    from_cursor_json: string | null;
    candidate_cursor_json: string;
    included_count: number;
    stop_reason: string | null;
    error_message: string | null;
    run_instance_id: string | null;
    created_at: number;
    updated_at: number;
    delivered_at: number | null;
}

function getRow<T>(stmt: StatementSync, ...params: SQLInputValue[]): T | undefined {
    return stmt.get(...params) as unknown as T | undefined;
}

function allRows<T>(stmt: StatementSync, ...params: SQLInputValue[]): T[] {
    return stmt.all(...params) as unknown as T[];
}

function derivedOperationId(prefix: string, seed: string): string {
    const candidate = `${prefix}:${seed}`;
    if (candidate.length <= 512) return candidate;
    return `${prefix}:${createHash('sha256').update(seed).digest('hex')}`;
}

function sanitizeShortText(raw: unknown, maxLen = 500): string | null {
    if (typeof raw !== 'string') return null;
    const redacted = redactSensitiveText(raw).text;
    if (!redacted) return null;
    return redacted.length <= maxLen ? redacted : `${redacted.slice(0, maxLen - 1)}…`;
}

function errorMessageOf(error: unknown): string {
    if (error instanceof Error) return sanitizeShortText(error.message) ?? 'Operation failed';
    return sanitizeShortText(String(error)) ?? 'Operation failed';
}

function isAuthDenialError(error: unknown): boolean {
    if (error instanceof SourceAccessDenied) return true;
    if (error instanceof NativeContinuityError && error.code === 'PERMISSION_DENIED') return true;
    if (!error || typeof error !== 'object') return false;
    const code = String((error as { code?: unknown }).code ?? '');
    const name = String((error as { name?: unknown }).name ?? '');
    return code === 'remote-access/denied' || name === 'SourceAccessDenied';
}

function isProvenNotDispatchedError(error: unknown): boolean {
    if (error instanceof SourceError && error.delivery === 'not-dispatched') return true;
    if (error && typeof error === 'object' && (error as { delivery?: unknown }).delivery === 'not-dispatched') {
        return true;
    }
    return false;
}

function isSessionOffline(inspection: NativeSessionInspection): boolean {
    return !inspection.online
        || inspection.session.status === 'offline'
        || inspection.session.connection?.state === 'offline';
}

function isSessionPendingApproval(session: SourceSession): boolean {
    return session.status === 'waiting' || session.pendingRequests.length > 0;
}

function isSessionBusy(session: SourceSession): boolean {
    return session.status === 'running' || session.activeTurnId !== null;
}

function refFromCreatedSession(hostId: string, session: SourceSession): NativeSessionRef {
    const identity = {
        machineId: session.machineId,
        sourceId: session.sourceId,
        engine: session.engine,
        nativeId: session.nativeId,
    };
    const canonicalId = sourceSessionId(identity);
    if (session.id !== canonicalId) {
        throw new NativeContinuityError(
            'INVALID_REQUEST',
            'Created native session id does not match its canonical SourceIdentity',
        );
    }
    return nativeSessionRefSchema.parse({
        kind: 'hhpi',
        hostId,
        sessionId: canonicalId,
        identity,
    });
}

function canonicalTargetIntent(target: ContinuityTargetSpec | undefined): Record<string, unknown> | null {
    if (!target) return null;
    return {
        hostId: target.hostId,
        sourceId: target.sourceId,
        engine: target.engine ?? null,
        model: target.model ?? null,
        reasoningEffort: target.reasoningEffort ?? null,
        account: target.account ?? null,
    };
}

function detectProgressChange(
    baseline: NativeProgressCursor,
    current: NativeProgressCursor,
): ContinuityStopReason | null {
    if (current.epoch !== baseline.epoch) {
        return 'history_epoch_changed';
    }
    const baseLastUser = baseline.lastUserSeq ?? -1;
    const currLastUser = current.lastUserSeq ?? -1;
    if (current.userMessageCount > baseline.userMessageCount || currLastUser > baseLastUser) {
        return 'user_activity_detected';
    }
    if (current.seq > baseline.seq || current.turnCount > baseline.turnCount) {
        return 'session_progressed';
    }
    return null;
}

export class NativeContinuityService {
    private readonly db: DatabaseSync;
    private readonly adapter: NativeContinuityAdapter;
    private readonly resolveContext: NativeContinuityServiceOptions['resolveContext'];
    private readonly now: () => number;
    private readonly generateId: () => string;
    private readonly instanceId: string;
    private readonly inFlightOps = new Map<string, Promise<unknown>>();
    private readonly pollTimer: ReturnType<typeof setInterval> | undefined;
    private closed = false;

    private readonly stmtSelectLatestRecovery: StatementSync;
    private readonly stmtSelectActiveRecovery: StatementSync;
    private readonly stmtSelectRecoveryById: StatementSync;
    private readonly stmtSelectRecoveryByOp: StatementSync;
    private readonly stmtInsertRecovery: StatementSync;
    private readonly stmtClaimDueRecovery: StatementSync;
    private readonly stmtSelectDueRecoveries: StatementSync;
    private readonly stmtSelectOrphanedRecoveries: StatementSync;
    private readonly stmtSelectIndeterminateRecoveries: StatementSync;
    private readonly stmtUpdateRecoveryState: StatementSync;
    private readonly stmtUpdateRecoveryLink: StatementSync;

    private readonly stmtSelectOutgoingLinks: StatementSync;
    private readonly stmtSelectIncomingLinks: StatementSync;
    private readonly stmtSelectLinkById: StatementSync;
    private readonly stmtSelectLinkByOp: StatementSync;
    private readonly stmtSelectOrphanedLinks: StatementSync;
    private readonly stmtSelectIndeterminateLinks: StatementSync;
    private readonly stmtInsertLink: StatementSync;
    private readonly stmtUpdateLinkState: StatementSync;
    private readonly stmtAdvanceLinkReturnCursor: StatementSync;

    private readonly stmtSelectReturnByOp: StatementSync;
    private readonly stmtSelectActiveReturnForLink: StatementSync;
    private readonly stmtSelectOrphanedReturns: StatementSync;
    private readonly stmtSelectIndeterminateReturns: StatementSync;
    private readonly stmtInsertReturn: StatementSync;
    private readonly stmtUpdateReturnState: StatementSync;

    constructor(options: NativeContinuityServiceOptions) {
        this.adapter = options.adapter;
        this.resolveContext = options.resolveContext;
        this.now = options.now ?? Date.now;
        this.generateId = options.generateId ?? randomUUID;
        this.instanceId = `inst-${this.generateId()}`;

        if (options.path !== ':memory:') {
            mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
        }
        this.db = new DatabaseSync(options.path);
        if (options.path !== ':memory:') {
            chmodSync(options.path, 0o600);
        }

        this.db.exec(`
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;

            CREATE TABLE IF NOT EXISTS native_recovery_plans (
                id TEXT PRIMARY KEY,
                scope_key TEXT NOT NULL,
                source_key TEXT NOT NULL,
                host_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                scope_json TEXT NOT NULL,
                source_json TEXT NOT NULL,
                mode TEXT NOT NULL,
                status TEXT NOT NULL,
                resume_at INTEGER NOT NULL,
                baseline_cursor_json TEXT NOT NULL,
                baseline_cwd TEXT NOT NULL,
                target_spec_json TEXT,
                note TEXT,
                arm_operation_id TEXT NOT NULL,
                arm_intent_json TEXT NOT NULL,
                create_operation_id TEXT,
                deliver_operation_id TEXT NOT NULL,
                link_id TEXT,
                stop_reason TEXT,
                error_message TEXT,
                observed_cursor_json TEXT,
                run_instance_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                executed_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_recovery_source
                ON native_recovery_plans(scope_key, source_key, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_recovery_due
                ON native_recovery_plans(status, resume_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_one_active
                ON native_recovery_plans(source_key)
                WHERE status IN ('armed', 'dispatching', 'indeterminate');
            CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_arm_op
                ON native_recovery_plans(source_key, arm_operation_id);

            CREATE TABLE IF NOT EXISTS native_handoff_links (
                id TEXT PRIMARY KEY,
                scope_key TEXT NOT NULL,
                source_key TEXT NOT NULL,
                target_key TEXT NOT NULL,
                scope_json TEXT NOT NULL,
                source_json TEXT NOT NULL,
                target_json TEXT NOT NULL,
                cwd TEXT NOT NULL,
                target_spec_json TEXT NOT NULL,
                status TEXT NOT NULL,
                create_operation_id TEXT NOT NULL,
                deliver_operation_id TEXT NOT NULL,
                handoff_operation_id TEXT NOT NULL,
                handoff_intent_json TEXT NOT NULL,
                source_delivered_cursor_json TEXT,
                target_returned_cursor_json TEXT,
                return_count INTEGER NOT NULL DEFAULT 0,
                last_return_at INTEGER,
                recovery_plan_id TEXT,
                stop_reason TEXT,
                error_message TEXT,
                run_instance_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_handoff_source
                ON native_handoff_links(scope_key, source_key, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_handoff_target
                ON native_handoff_links(scope_key, target_key, created_at DESC);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_handoff_op
                ON native_handoff_links(source_key, handoff_operation_id);

            -- Manual handoff takes ownership only when its native send succeeds.
            -- Cover normal delivery and later receipt reconciliation atomically.
            CREATE TRIGGER IF NOT EXISTS handoff_replaces_scheduled_resume
            AFTER UPDATE OF status ON native_handoff_links
            WHEN NEW.recovery_plan_id IS NULL AND NEW.status = 'active' AND OLD.status <> 'active'
            BEGIN
                UPDATE native_recovery_plans SET status = 'superseded', updated_at = NEW.updated_at
                WHERE source_key = NEW.source_key AND scope_key = NEW.scope_key
                  AND status = 'armed' AND created_at <= NEW.created_at;
            END;

            CREATE TABLE IF NOT EXISTS native_return_deliveries (
                id TEXT PRIMARY KEY,
                scope_key TEXT NOT NULL,
                link_id TEXT NOT NULL,
                operation_id TEXT NOT NULL,
                deliver_operation_id TEXT NOT NULL,
                intent_json TEXT NOT NULL,
                status TEXT NOT NULL,
                from_cursor_json TEXT,
                candidate_cursor_json TEXT NOT NULL,
                included_count INTEGER NOT NULL,
                stop_reason TEXT,
                error_message TEXT,
                run_instance_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                delivered_at INTEGER
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_return_op
                ON native_return_deliveries(scope_key, link_id, operation_id);
            CREATE INDEX IF NOT EXISTS idx_return_link_status
                ON native_return_deliveries(link_id, status);
        `);

        this.stmtSelectLatestRecovery = this.db.prepare(`
            SELECT * FROM native_recovery_plans
            WHERE scope_key = ? AND source_key = ?
            ORDER BY CASE WHEN status IN ('armed', 'dispatching', 'indeterminate') THEN 0 ELSE 1 END,
                     updated_at DESC, created_at DESC
            LIMIT 1
        `);
        this.stmtSelectActiveRecovery = this.db.prepare(`
            SELECT * FROM native_recovery_plans
            WHERE scope_key = ? AND source_key = ? AND status IN ('armed', 'dispatching', 'indeterminate')
            LIMIT 1
        `);
        this.stmtSelectRecoveryById = this.db.prepare(`
            SELECT * FROM native_recovery_plans WHERE scope_key = ? AND id = ?
        `);
        this.stmtSelectRecoveryByOp = this.db.prepare(`
            SELECT * FROM native_recovery_plans WHERE source_key = ? AND arm_operation_id = ?
        `);
        this.stmtInsertRecovery = this.db.prepare(`
            INSERT INTO native_recovery_plans (
                id, scope_key, source_key, host_id, session_id, scope_json, source_json,
                mode, status, resume_at, baseline_cursor_json, baseline_cwd, target_spec_json,
                note, arm_operation_id, arm_intent_json, create_operation_id, deliver_operation_id,
                link_id, stop_reason, error_message, observed_cursor_json, run_instance_id,
                created_at, updated_at, executed_at
            ) VALUES (
                ?, ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?
            )
        `);
        this.stmtSelectDueRecoveries = this.db.prepare(`
            SELECT id FROM native_recovery_plans
            WHERE status = 'armed' AND resume_at <= ?
            ORDER BY resume_at ASC, created_at ASC
        `);
        this.stmtClaimDueRecovery = this.db.prepare(`
            UPDATE native_recovery_plans
            SET status = 'dispatching', run_instance_id = ?, updated_at = ?
            WHERE id = ? AND status = 'armed' AND resume_at <= ?
              AND NOT EXISTS (
                  SELECT 1 FROM native_handoff_links h
                  WHERE h.source_key = native_recovery_plans.source_key
                    AND h.scope_key = native_recovery_plans.scope_key
                    AND h.created_at >= native_recovery_plans.created_at
                    AND h.status IN ('pending_delivery', 'indeterminate')
              )
        `);
        this.stmtSelectOrphanedRecoveries = this.db.prepare(`
            SELECT * FROM native_recovery_plans
            WHERE status = 'dispatching' AND (run_instance_id IS NULL OR run_instance_id != ?)
        `);
        this.stmtSelectIndeterminateRecoveries = this.db.prepare(`
            SELECT * FROM native_recovery_plans WHERE status = 'indeterminate'
            ORDER BY updated_at ASC
        `);
        this.stmtUpdateRecoveryState = this.db.prepare(`
            UPDATE native_recovery_plans
            SET status = ?, stop_reason = ?, error_message = ?, observed_cursor_json = ?,
                run_instance_id = ?, updated_at = ?, executed_at = COALESCE(?, executed_at)
            WHERE id = ?
        `);
        this.stmtUpdateRecoveryLink = this.db.prepare(`
            UPDATE native_recovery_plans
            SET link_id = ?, updated_at = ?
            WHERE id = ?
        `);

        this.stmtSelectOutgoingLinks = this.db.prepare(`
            SELECT * FROM native_handoff_links
            WHERE scope_key = ? AND source_key = ?
            ORDER BY created_at DESC
        `);
        this.stmtSelectIncomingLinks = this.db.prepare(`
            SELECT * FROM native_handoff_links
            WHERE scope_key = ? AND target_key = ?
            ORDER BY created_at DESC
        `);
        this.stmtSelectLinkById = this.db.prepare(`
            SELECT * FROM native_handoff_links
            WHERE scope_key = ? AND id = ?
        `);
        this.stmtSelectLinkByOp = this.db.prepare(`
            SELECT * FROM native_handoff_links
            WHERE source_key = ? AND handoff_operation_id = ?
        `);
        this.stmtSelectOrphanedLinks = this.db.prepare(`
            SELECT * FROM native_handoff_links
            WHERE status = 'pending_delivery' AND (run_instance_id IS NULL OR run_instance_id != ?)
        `);
        this.stmtSelectIndeterminateLinks = this.db.prepare(`
            SELECT * FROM native_handoff_links WHERE status = 'indeterminate'
            ORDER BY updated_at ASC
        `);
        this.stmtInsertLink = this.db.prepare(`
            INSERT INTO native_handoff_links (
                id, scope_key, source_key, target_key, scope_json, source_json, target_json,
                cwd, target_spec_json, status, create_operation_id, deliver_operation_id,
                handoff_operation_id, handoff_intent_json, source_delivered_cursor_json,
                target_returned_cursor_json, return_count, last_return_at, recovery_plan_id,
                stop_reason, error_message, run_instance_id, created_at, updated_at
            ) VALUES (
                ?, ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?, ?
            )
        `);
        this.stmtUpdateLinkState = this.db.prepare(`
            UPDATE native_handoff_links
            SET status = ?, source_delivered_cursor_json = ?, target_returned_cursor_json = ?,
                stop_reason = ?, error_message = ?, run_instance_id = ?, updated_at = ?
            WHERE id = ?
        `);
        this.stmtAdvanceLinkReturnCursor = this.db.prepare(`
            UPDATE native_handoff_links
            SET target_returned_cursor_json = ?, return_count = return_count + 1,
                last_return_at = ?, updated_at = ?
            WHERE id = ?
        `);

        this.stmtSelectReturnByOp = this.db.prepare(`
            SELECT * FROM native_return_deliveries
            WHERE scope_key = ? AND link_id = ? AND operation_id = ?
        `);
        this.stmtSelectActiveReturnForLink = this.db.prepare(`
            SELECT * FROM native_return_deliveries
            WHERE link_id = ? AND status IN ('dispatching', 'indeterminate')
            ORDER BY created_at DESC
            LIMIT 1
        `);
        this.stmtSelectOrphanedReturns = this.db.prepare(`
            SELECT * FROM native_return_deliveries
            WHERE status = 'dispatching' AND (run_instance_id IS NULL OR run_instance_id != ?)
        `);
        this.stmtSelectIndeterminateReturns = this.db.prepare(`
            SELECT * FROM native_return_deliveries
            WHERE status = 'indeterminate'
            ORDER BY updated_at ASC
        `);
        this.stmtInsertReturn = this.db.prepare(`
            INSERT INTO native_return_deliveries (
                id, scope_key, link_id, operation_id, deliver_operation_id, intent_json,
                status, from_cursor_json, candidate_cursor_json, included_count,
                stop_reason, error_message, run_instance_id, created_at, updated_at, delivered_at
            ) VALUES (
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?
            )
        `);
        this.stmtUpdateReturnState = this.db.prepare(`
            UPDATE native_return_deliveries
            SET status = ?, stop_reason = ?, error_message = ?, run_instance_id = ?,
                updated_at = ?, delivered_at = COALESCE(?, delivered_at)
            WHERE id = ?
        `);

        if (options.pollIntervalMs && options.pollIntervalMs > 0) {
            this.pollTimer = setInterval(() => {
                if (!this.closed) {
                    void this.tick().catch(() => {});
                }
            }, options.pollIntervalMs);
            this.pollTimer.unref();
        }
    }

    private assertOpen(): void {
        if (this.closed) {
            throw new NativeContinuityError('CLOSED', 'NativeContinuityService has been closed');
        }
    }

    private async withInFlight<T>(key: string, work: () => Promise<T>): Promise<T> {
        const existing = this.inFlightOps.get(key) as Promise<T> | undefined;
        if (existing) return existing;
        const promise = work().finally(() => {
            if (this.inFlightOps.get(key) === promise) {
                this.inFlightOps.delete(key);
            }
        });
        this.inFlightOps.set(key, promise);
        return promise;
    }

    private rowToRecoveryView(row: RecoveryRow): RecoveryPlanView {
        return {
            id: row.id,
            scope: appAccountScopeSchema.parse(JSON.parse(row.scope_json)),
            source: nativeSessionRefSchema.parse(JSON.parse(row.source_json)),
            mode: row.mode as RecoveryMode,
            status: row.status as RecoveryStatus,
            resumeAt: Number(row.resume_at),
            baselineCursor: nativeProgressCursorSchema.parse(JSON.parse(row.baseline_cursor_json)),
            baselineCwd: row.baseline_cwd,
            target: row.target_spec_json ? continuityTargetSpecSchema.parse(JSON.parse(row.target_spec_json)) : null,
            note: row.note,
            deliverOperationId: row.deliver_operation_id,
            createOperationId: row.create_operation_id,
            linkId: row.link_id,
            stopReason: row.stop_reason as ContinuityStopReason | null,
            errorMessage: row.error_message,
            observed: row.observed_cursor_json ? observedPositionSchema.parse(JSON.parse(row.observed_cursor_json)) : null,
            createdAt: Number(row.created_at),
            updatedAt: Number(row.updated_at),
            executedAt: row.executed_at === null ? null : Number(row.executed_at),
        };
    }

    private rowToReturnView(row: ReturnDeliveryRow): ReturnDeliveryView {
        return {
            id: row.id,
            linkId: row.link_id,
            operationId: row.operation_id,
            deliverOperationId: row.deliver_operation_id,
            status: row.status as ReturnDeliveryStatus,
            fromCursor: row.from_cursor_json ? nativeProgressCursorSchema.parse(JSON.parse(row.from_cursor_json)) : null,
            candidateCursor: nativeProgressCursorSchema.parse(JSON.parse(row.candidate_cursor_json)),
            includedCount: Number(row.included_count),
            stopReason: row.stop_reason as ContinuityStopReason | null,
            errorMessage: row.error_message,
            createdAt: Number(row.created_at),
            updatedAt: Number(row.updated_at),
            deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at),
        };
    }

    private rowToLinkView(row: HandoffLinkRow): HandoffLinkView {
        const pendingRow = getRow<ReturnDeliveryRow>(this.stmtSelectActiveReturnForLink, row.id);
        return {
            id: row.id,
            scope: appAccountScopeSchema.parse(JSON.parse(row.scope_json)),
            source: nativeSessionRefSchema.parse(JSON.parse(row.source_json)),
            target: nativeSessionRefSchema.parse(JSON.parse(row.target_json)),
            cwd: row.cwd,
            targetSpec: continuityTargetSpecSchema.parse(JSON.parse(row.target_spec_json)),
            status: row.status as HandoffLinkStatus,
            createOperationId: row.create_operation_id,
            deliverOperationId: row.deliver_operation_id,
            sourceDeliveredCursor: row.status === 'active' && row.source_delivered_cursor_json
                ? nativeProgressCursorSchema.parse(JSON.parse(row.source_delivered_cursor_json))
                : null,
            targetReturnedCursor: row.status === 'active' && row.target_returned_cursor_json
                ? nativeProgressCursorSchema.parse(JSON.parse(row.target_returned_cursor_json))
                : null,
            returnCount: Number(row.return_count),
            lastReturnAt: row.last_return_at === null ? null : Number(row.last_return_at),
            pendingReturnDelivery: pendingRow ? this.rowToReturnView(pendingRow) : null,
            recoveryPlanId: row.recovery_plan_id,
            stopReason: row.stop_reason as ContinuityStopReason | null,
            errorMessage: row.error_message,
            createdAt: Number(row.created_at),
            updatedAt: Number(row.updated_at),
        };
    }

    private async authorizeSourceOrThrow(
        context: HostAppContext,
        session: NativeSessionRef,
        signal?: AbortSignal,
    ): Promise<void> {
        signal?.throwIfAborted();
        try {
            await context.authorizeSource(session, signal);
        } catch (error) {
            if (isAuthDenialError(error)) {
                throw new NativeContinuityError(
                    'PERMISSION_DENIED',
                    'Access to the requested native session was denied',
                    'permission_denied',
                    { cause: error },
                );
            }
            throw error;
        }
        signal?.throwIfAborted();
    }

    private async authorizeTargetSourceOrThrow(
        context: HostAppContext,
        target: ContinuityTargetSpec,
        signal?: AbortSignal,
    ): Promise<void> {
        if (!this.adapter.authorizeTargetSource) return;
        signal?.throwIfAborted();
        try {
            await this.adapter.authorizeTargetSource(context, target, signal);
        } catch (error) {
            if (isAuthDenialError(error)) {
                throw new NativeContinuityError(
                    'PERMISSION_DENIED',
                    'Access to the requested target source was denied',
                    'permission_denied',
                    { cause: error },
                );
            }
            throw error;
        }
        signal?.throwIfAborted();
    }

    /** Query current Recovery plan and bidirectional Handoff links for one authorized native session. */
    async status(
        context: HostAppContext,
        rawRequest: ContinuityStatusRequest,
        signal?: AbortSignal,
    ): Promise<ContinuityStatusResponse> {
        this.assertOpen();
        const scope = appAccountScopeSchema.parse(context.scope);
        const request = continuityStatusRequestSchema.parse(rawRequest);
        await this.authorizeSourceOrThrow(context, request.session, signal);

        const scopeKey = appScopeKey(scope);
        const sourceKey = appSourceKey(scope, request.session);

        const recoveryRow = getRow<RecoveryRow>(this.stmtSelectLatestRecovery, scopeKey, sourceKey);
        const outgoingRows = allRows<HandoffLinkRow>(this.stmtSelectOutgoingLinks, scopeKey, sourceKey);
        const incomingRows = allRows<HandoffLinkRow>(this.stmtSelectIncomingLinks, scopeKey, sourceKey);

        return {
            scope,
            session: request.session,
            recovery: recoveryRow ? this.rowToRecoveryView(recoveryRow) : null,
            outgoingHandoffs: outgoingRows.map(row => this.rowToLinkView(row)),
            incomingHandoffs: incomingRows.map(row => this.rowToLinkView(row)),
        };
    }

    /**
     * Explicitly schedule a Recovery continuation (same-session after known quota reset, or explicit same-workspace relay).
     * Never guesses unknown reset times and never switches accounts unless mode === 'relay' with explicit target.
     */
    async arm(
        context: HostAppContext,
        rawRequest: ContinuityArmRequest,
        signal?: AbortSignal,
        executionKey?: string,
    ): Promise<ContinuityArmResponse> {
        this.assertOpen();
        const scope = appAccountScopeSchema.parse(context.scope);
        const request = continuityArmRequestSchema.parse(rawRequest);
        await this.authorizeSourceOrThrow(context, request.session, signal);
        if (request.mode === 'relay' && request.target) {
            await this.authorizeTargetSourceOrThrow(context, request.target, signal);
        }

        const scopeKey = appScopeKey(scope);
        const sourceKey = appSourceKey(scope, request.session);
        // Explicit scheduled input is not a recovery summary. Preserve line breaks and whitespace.
        const sanitizedNote = request.mode === 'scheduled-message' ? request.message! : request.note ? sanitizeShortText(request.note, 500) : null;
        const intentJson = JSON.stringify({
            mode: request.mode,
            resumeAt: request.resumeAt,
            target: canonicalTargetIntent(request.target),
            note: sanitizedNote,
        });

        return this.withInFlight(`${scopeKey}\0arm\0${sourceKey}\0${request.operationId}`, async () => {
            const existingByOp = getRow<RecoveryRow>(this.stmtSelectRecoveryByOp, sourceKey, request.operationId);
            if (existingByOp) {
                if (existingByOp.arm_intent_json !== intentJson) {
                    throw new NativeContinuityError(
                        'CONFLICT',
                        'The recovery operationId already belongs to a different scheduling intent',
                    );
                }
                return { plan: this.rowToRecoveryView(existingByOp), reused: true };
            }

            const existingActive = getRow<RecoveryRow>(this.stmtSelectActiveRecovery, scopeKey, sourceKey);
            if (existingActive) {
                const detail = existingActive.status === 'indeterminate'
                    ? 'A previous recovery delivery for this session has an indeterminate outcome; resolve or cancel it first'
                    : 'A recovery plan is already armed or dispatching for this native session';
                throw new NativeContinuityError(
                    'CONFLICT',
                    detail,
                    existingActive.status === 'indeterminate' ? 'delivery_indeterminate' : undefined,
                );
            }

            const inspection = await this.adapter.inspectSession(context, request.session, signal);
            signal?.throwIfAborted();
            if (inspection.session.id !== request.session.sessionId) {
                throw new NativeContinuityError(
                    'INVALID_REQUEST',
                    'Inspected native session identity does not match the requested session',
                );
            }
            if (isSessionOffline(inspection)) {
                throw new NativeContinuityError(
                    'UNAVAILABLE',
                    'Cannot arm recovery while the native session source is offline',
                    'source_offline',
                );
            }
            if (request.mode !== 'relay' && !inspection.session.capabilities.send) {
                throw new NativeContinuityError(
                    'UNAVAILABLE',
                    'The native session does not support sending continuation messages',
                    'send_unsupported',
                );
            }
            const normalizedCwd = normalizeWorkspacePath(inspection.session.cwd, inspection.pathStyle);
            const baselineCursor = nativeProgressCursorSchema.parse({ ...inspection.cursor, executionKey });

            const now = this.now();
            const planId = `rec-${this.generateId()}`;
            const deliverOperationId = `rec-send-${this.generateId()}`;
            if (request.mode === 'scheduled-message' && (request.resumeAt <= now || !Number.isFinite(new Date(request.resumeAt).getTime()))) {
                throw new NativeContinuityError('INVALID_REQUEST', 'Choose a future time to send this message.');
            }
            const createOperationId = request.mode === 'relay' ? `rec-create-${this.generateId()}` : null;

            this.db.exec('BEGIN IMMEDIATE');
            try {
                const racedByOp = getRow<RecoveryRow>(this.stmtSelectRecoveryByOp, sourceKey, request.operationId);
                if (racedByOp) {
                    this.db.exec('COMMIT');
                    if (racedByOp.arm_intent_json !== intentJson) {
                        throw new NativeContinuityError(
                            'CONFLICT',
                            'The recovery operationId already belongs to a different scheduling intent',
                        );
                    }
                    return { plan: this.rowToRecoveryView(racedByOp), reused: true };
                }
                const racedActive = getRow<RecoveryRow>(this.stmtSelectActiveRecovery, scopeKey, sourceKey);
                if (racedActive) {
                    this.db.exec('COMMIT');
                    throw new NativeContinuityError(
                        'CONFLICT',
                        'A recovery plan is already armed or pending for this native session',
                    );
                }
                this.stmtInsertRecovery.run(
                    planId,
                    scopeKey,
                    sourceKey,
                    request.session.hostId,
                    request.session.sessionId,
                    JSON.stringify(scope),
                    JSON.stringify(request.session),
                    request.mode,
                    'armed',
                    request.resumeAt,
                    JSON.stringify(baselineCursor),
                    normalizedCwd.display,
                    request.target ? JSON.stringify(request.target) : null,
                    sanitizedNote,
                    request.operationId,
                    intentJson,
                    createOperationId,
                    deliverOperationId,
                    null,
                    null,
                    null,
                    null,
                    null,
                    now,
                    now,
                    null,
                );
                this.db.exec('COMMIT');
            } catch (error) {
                try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
                throw error;
            }

            const inserted = getRow<RecoveryRow>(this.stmtSelectRecoveryById, scopeKey, planId)!;
            return { plan: this.rowToRecoveryView(inserted), reused: false };
        });
    }

    /** Cancel an armed (or explicitly dismiss an indeterminate) recovery plan for an authorized native session. */
    async cancel(
        context: HostAppContext,
        rawRequest: ContinuityCancelRequest,
        signal?: AbortSignal,
    ): Promise<ContinuityCancelResponse> {
        this.assertOpen();
        const scope = appAccountScopeSchema.parse(context.scope);
        const request = continuityCancelRequestSchema.parse(rawRequest);
        await this.authorizeSourceOrThrow(context, request.session, signal);

        const scopeKey = appScopeKey(scope);
        const sourceKey = appSourceKey(scope, request.session);

        this.db.exec('BEGIN IMMEDIATE');
        try {
            const row = request.planId
                ? getRow<RecoveryRow>(this.stmtSelectRecoveryById, scopeKey, request.planId)
                : getRow<RecoveryRow>(this.stmtSelectActiveRecovery, scopeKey, sourceKey);

            if (!row || row.source_key !== sourceKey) {
                this.db.exec('COMMIT');
                return { cancelled: false, plan: null };
            }

            if (row.status !== 'armed' && row.status !== 'indeterminate') {
                this.db.exec('COMMIT');
                return { cancelled: false, plan: this.rowToRecoveryView(row) };
            }

            const now = this.now();
            this.stmtUpdateRecoveryState.run(
                'cancelled',
                'cancelled_by_user',
                row.error_message,
                row.observed_cursor_json,
                null,
                now,
                null,
                row.id,
            );
            this.db.exec('COMMIT');

            const updated = getRow<RecoveryRow>(this.stmtSelectRecoveryById, scopeKey, row.id)!;
            return { cancelled: true, plan: this.rowToRecoveryView(updated) };
        } catch (error) {
            try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw error;
        }
    }

    /**
     * Explicitly hand off a task to a newly created real native session on the same Host & workspace.
     * Creates bidirectional link metadata and delivers bounded, redacted, reference-framed context.
     * Never marks an undelivered or indeterminate handoff as active/succeeded.
     */
    async handoff(
        context: HostAppContext,
        rawRequest: ContinuityHandoffRequest,
        signal?: AbortSignal,
    ): Promise<ContinuityHandoffResponse> {
        this.assertOpen();
        const scope = appAccountScopeSchema.parse(context.scope);
        const request = continuityHandoffRequestSchema.parse(rawRequest);
        await this.authorizeSourceOrThrow(context, request.source, signal);
        await this.authorizeTargetSourceOrThrow(context, request.target, signal);

        const scopeKey = appScopeKey(scope);
        const sourceKey = appSourceKey(scope, request.source);
        const sanitizedGoal = request.goal ? sanitizeShortText(request.goal, 2000) : null;
        const intentJson = JSON.stringify({
            target: canonicalTargetIntent(request.target),
            goal: sanitizedGoal,
        });

        return this.withInFlight(`${scopeKey}\0handoff\0${sourceKey}\0${request.operationId}`, async () => {
            const existing = getRow<HandoffLinkRow>(this.stmtSelectLinkByOp, sourceKey, request.operationId);
            if (existing) {
                if (existing.handoff_intent_json !== intentJson) {
                    throw new NativeContinuityError(
                        'CONFLICT',
                        'The handoff operationId already belongs to a different handoff intent',
                    );
                }
                const reconciled = existing.status === 'indeterminate'
                    ? await this.reconcileSingleLink(context, existing, signal)
                    : existing;
                const view = this.rowToLinkView(reconciled);
                return {
                    status: view.status === 'active' ? 'delivered' : view.status === 'indeterminate' ? 'indeterminate' : 'failed',
                    delivered: view.status === 'active',
                    reused: true,
                    link: view,
                    stopReason: view.stopReason,
                    errorMessage: view.errorMessage,
                };
            }

            const inspection = await this.adapter.inspectSession(context, request.source, signal);
            signal?.throwIfAborted();
            if (inspection.session.id !== request.source.sessionId) {
                throw new NativeContinuityError(
                    'INVALID_REQUEST',
                    'Inspected native session identity does not match the handoff source',
                );
            }
            if (isSessionOffline(inspection)) {
                throw new NativeContinuityError(
                    'UNAVAILABLE',
                    'Cannot hand off while the source native session is offline',
                    'source_offline',
                );
            }
            if (isSessionBusy(inspection.session) || isSessionPendingApproval(inspection.session)) {
                throw new NativeContinuityError('CONFLICT', 'Finish or stop the current turn before handing off.');
            }
            const sourceCwd = normalizeWorkspacePath(inspection.session.cwd, inspection.pathStyle);

            const messagesPage = await this.adapter.readMessages(context, request.source, undefined, signal);
            signal?.throwIfAborted();

            const built = buildHandoffContext({
                source: request.source,
                targetSpec: request.target,
                cwd: sourceCwd.display,
                pathStyle: sourceCwd.pathStyle,
                epoch: messagesPage.epoch,
                messages: messagesPage.messages,
                entries: messagesPage.entries,
                goal: request.goal,
                budget: request.contextBudget,
            });

            const createOperationId = derivedOperationId('ho-create', request.operationId);
            const deliverOperationId = derivedOperationId('ho-send', request.operationId);

            return this.executeTargetCreateAndDeliver({
                context,
                scope,
                source: request.source,
                sourceCwd: sourceCwd.display,
                pathStyle: sourceCwd.pathStyle,
                targetSpec: request.target,
                handoffOperationId: request.operationId,
                handoffIntentJson: intentJson,
                createOperationId,
                deliverOperationId,
                handoffText: built.text,
                sourceDeliveredCursor: built.cursor,
                recoveryPlanId: null,
                signal,
            });
        });
    }

    private async executeTargetCreateAndDeliver(params: {
        context: HostAppContext;
        scope: AppAccountScope;
        source: NativeSessionRef;
        sourceCwd: string;
        pathStyle: 'posix' | 'win32';
        targetSpec: ContinuityTargetSpec;
        handoffOperationId: string;
        handoffIntentJson: string;
        createOperationId: string;
        deliverOperationId: string;
        handoffText: string;
        sourceDeliveredCursor: NativeProgressCursor;
        recoveryPlanId: string | null;
        signal?: AbortSignal | undefined;
    }): Promise<ContinuityHandoffResponse> {
        let createResult: NativeCreateTargetSessionResult;
        try {
            createResult = await this.adapter.createTargetSession(params.context, {
                hostId: params.targetSpec.hostId,
                sourceId: params.targetSpec.sourceId,
                engine: params.targetSpec.engine,
                cwd: params.sourceCwd,
                model: params.targetSpec.model,
                reasoningEffort: params.targetSpec.reasoningEffort,
                account: params.targetSpec.account,
                operationId: params.createOperationId,
            }, params.signal);
        } catch (error) {
            if (isAuthDenialError(error)) {
                throw new NativeContinuityError(
                    'PERMISSION_DENIED',
                    'Permission denied while creating target native session',
                    'permission_denied',
                    { cause: error },
                );
            }
            const indeterminate = !isProvenNotDispatchedError(error);
            return {
                status: indeterminate ? 'indeterminate' : 'failed',
                delivered: false,
                reused: false,
                link: null,
                stopReason: indeterminate ? 'create_indeterminate' : 'create_rejected',
                errorMessage: errorMessageOf(error),
            };
        }

        if (createResult.status === 'indeterminate') {
            return {
                status: 'indeterminate',
                delivered: false,
                reused: false,
                link: null,
                stopReason: 'create_indeterminate',
                errorMessage: sanitizeShortText(createResult.message),
            };
        }
        if (createResult.status !== 'accepted' || !createResult.session) {
            return {
                status: 'failed',
                delivered: false,
                reused: false,
                link: null,
                stopReason: 'create_rejected',
                errorMessage: sanitizeShortText(createResult.message) ?? 'Target session creation was rejected',
            };
        }

        const targetHostId = createResult.hostId ?? params.targetSpec.hostId;
        if (targetHostId !== params.source.hostId) {
            throw new NativeContinuityError(
                'WORKSPACE_MISMATCH',
                'Created target session does not belong to the same Host as the source session',
                'workspace_mismatch',
            );
        }
        const targetRef = refFromCreatedSession(targetHostId, createResult.session);
        if (targetRef.identity.machineId !== params.source.identity.machineId) {
            throw new NativeContinuityError(
                'WORKSPACE_MISMATCH',
                'Created target session does not belong to the same machine as the source session',
                'workspace_mismatch',
            );
        }
        if (targetRef.identity.sourceId !== params.targetSpec.sourceId) {
            throw new NativeContinuityError(
                'WORKSPACE_MISMATCH',
                'Created target session does not match the requested target sourceId',
                'workspace_mismatch',
            );
        }
        if (params.targetSpec.engine && targetRef.identity.engine !== params.targetSpec.engine) {
            throw new NativeContinuityError(
                'WORKSPACE_MISMATCH',
                'Created target session engine does not match the explicitly requested engine',
                'workspace_mismatch',
            );
        }
        if (!isSameWorkspacePath(createResult.session.cwd, params.sourceCwd, params.pathStyle)) {
            throw new NativeContinuityError(
                'WORKSPACE_MISMATCH',
                'Created target session cwd does not match the source workspace directory',
                'workspace_mismatch',
            );
        }
        if (targetRef.sessionId === params.source.sessionId) {
            throw new NativeContinuityError(
                'INVALID_REQUEST',
                'Handoff target must be a newly created distinct native session',
            );
        }

        // Verify caller is authorized for the newly created target native session before delivering context.
        await this.authorizeSourceOrThrow(params.context, targetRef, params.signal);

        const scopeKey = appScopeKey(params.scope);
        const sourceKey = appSourceKey(params.scope, params.source);
        const targetKey = appSourceKey(params.scope, targetRef);
        const linkId = `link-${this.generateId()}`;
        const now = this.now();

        if (!params.recoveryPlanId) {
            const recovery = getRow<RecoveryRow>(this.stmtSelectActiveRecovery, scopeKey, sourceKey);
            if (recovery && recovery.status !== 'armed') {
                throw new NativeContinuityError('CONFLICT', 'The scheduled resume may already have been sent.');
            }
        }
        // Freeze the actual input range before dispatch. These cursors remain private
        // until acknowledgement, even if more messages arrive during recovery.
        const sourceCursor = JSON.stringify(params.sourceDeliveredCursor);
        const targetCursor = createResult.cursor ? JSON.stringify(createResult.cursor) : null;
        this.stmtInsertLink.run(
            linkId,
            scopeKey,
            sourceKey,
            targetKey,
            JSON.stringify(params.scope),
            JSON.stringify(params.source),
            JSON.stringify(targetRef),
            params.sourceCwd,
            JSON.stringify(params.targetSpec),
            'pending_delivery',
            params.createOperationId,
            params.deliverOperationId,
            params.handoffOperationId,
            params.handoffIntentJson,
            sourceCursor,
            targetCursor,
            0,
            null,
            params.recoveryPlanId,
            null,
            null,
            this.instanceId,
            now,
            now,
        );

        let receipt: SourceReceipt;
        try {
            receipt = await this.adapter.deliverMessage(params.context, {
                session: targetRef,
                operationId: params.deliverOperationId,
                text: params.handoffText,
                model: params.targetSpec.model,
                reasoningEffort: params.targetSpec.reasoningEffort,
                account: params.targetSpec.account,
            }, params.signal);
        } catch (error) {
            const indeterminate = !isProvenNotDispatchedError(error);
            const finalStatus: HandoffLinkStatus = indeterminate ? 'indeterminate' : 'failed';
            const stopReason: ContinuityStopReason = indeterminate ? 'delivery_indeterminate' : 'delivery_rejected';
            const errMsg = errorMessageOf(error);
            this.stmtUpdateLinkState.run(
                finalStatus,
                indeterminate ? sourceCursor : null,
                indeterminate ? targetCursor : null,
                stopReason,
                errMsg,
                null,
                this.now(),
                linkId,
            );
            const row = getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, linkId)!;
            return {
                status: indeterminate ? 'indeterminate' : 'failed',
                delivered: false,
                reused: false,
                link: this.rowToLinkView(row),
                stopReason,
                errorMessage: errMsg,
            };
        }

        if (receipt.status === 'accepted') {
            const targetBaselineCursor = this.deliveryCursor(receipt, createResult.cursor);
            this.stmtUpdateLinkState.run(
                'active',
                JSON.stringify(params.sourceDeliveredCursor),
                targetBaselineCursor ? JSON.stringify(targetBaselineCursor) : null,
                null,
                null,
                null,
                this.now(),
                linkId,
            );
            const row = getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, linkId)!;
            return {
                status: 'delivered',
                delivered: true,
                reused: false,
                link: this.rowToLinkView(row),
                stopReason: null,
                errorMessage: null,
            };
        }

        const isIndeterminate = receipt.status === 'indeterminate';
        const finalStatus: HandoffLinkStatus = isIndeterminate ? 'indeterminate' : 'failed';
        const stopReason: ContinuityStopReason = isIndeterminate ? 'delivery_indeterminate' : 'delivery_rejected';
        const errMsg = sanitizeShortText(receipt.message);
        this.stmtUpdateLinkState.run(
            finalStatus,
            isIndeterminate ? sourceCursor : null,
            isIndeterminate ? targetCursor : null,
            stopReason,
            errMsg,
            null,
            this.now(),
            linkId,
        );
        const row = getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, linkId)!;
        return {
            status: isIndeterminate ? 'indeterminate' : 'failed',
            delivered: false,
            reused: false,
            link: this.rowToLinkView(row),
            stopReason,
            errorMessage: errMsg,
        };
    }

    // A post-send read may already include the new assistant reply. Only the
    // observed input or the pre-send cursor can be an acknowledged boundary.
    private deliveryCursor(receipt: SourceReceipt, createdCursor?: NativeProgressCursor): NativeProgressCursor | null {
        if (receipt.observed) {
            return {
                epoch: receipt.observed.epoch,
                seq: receipt.observed.seq,
                turnCount: 0,
                userMessageCount: 1,
                lastUserSeq: receipt.observed.seq,
            };
        }
        return createdCursor ? nativeProgressCursorSchema.parse(createdCursor) : null;
    }

    /**
     * Incrementally return only new progress from a linked target native session back to its original native session.
     * Advances the durable delivered cursor ONLY when delivery is confirmed accepted.
     */
    async returnProgress(
        context: HostAppContext,
        rawRequest: ContinuityReturnProgressRequest,
        signal?: AbortSignal,
    ): Promise<ContinuityReturnProgressResponse> {
        this.assertOpen();
        const scope = appAccountScopeSchema.parse(context.scope);
        const request = continuityReturnProgressRequestSchema.parse(rawRequest);
        const scopeKey = appScopeKey(scope);

        const initialLinkRow = getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, request.linkId);
        if (!initialLinkRow) {
            throw new NativeContinuityError(
                'NOT_FOUND',
                'Handoff link not found for the authenticated principal scope',
            );
        }

        const initialLink = this.rowToLinkView(initialLinkRow);
        if (request.fromSession && request.fromSession.sessionId !== initialLink.target.sessionId) {
            throw new NativeContinuityError(
                'INVALID_REQUEST',
                'fromSession does not match the linked target session of this handoff',
            );
        }

        // Authorize BOTH the linked source of progress (target) and the original recipient (source).
        await this.authorizeSourceOrThrow(context, initialLink.target, signal);
        await this.authorizeSourceOrThrow(context, initialLink.source, signal);

        const sanitizedNote = request.note ? sanitizeShortText(request.note, 500) : null;
        const intentJson = JSON.stringify({
            linkId: request.linkId,
            note: sanitizedNote,
        });

        return this.withInFlight(`${scopeKey}\0return\0${request.linkId}\0${request.operationId}`, async () => {
            const existingOp = getRow<ReturnDeliveryRow>(this.stmtSelectReturnByOp, scopeKey, request.linkId, request.operationId);
            if (existingOp) {
                if (existingOp.intent_json !== intentJson) {
                    throw new NativeContinuityError(
                        'CONFLICT',
                        'The returnProgress operationId already belongs to a different intent',
                    );
                }
                const settled = existingOp.status === 'indeterminate'
                    ? await this.reconcileSingleReturn(context, existingOp, signal)
                    : existingOp;
                const latestLinkRow = getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, request.linkId)!;
                const deliveryView = this.rowToReturnView(settled);
                return {
                    status: deliveryView.status === 'delivered'
                        ? 'delivered'
                        : deliveryView.status === 'indeterminate'
                            ? 'indeterminate'
                            : 'failed',
                    delivered: deliveryView.status === 'delivered',
                    reused: true,
                    link: this.rowToLinkView(latestLinkRow),
                    delivery: deliveryView,
                    stopReason: deliveryView.stopReason,
                    errorMessage: deliveryView.errorMessage,
                };
            }

            const linkRow = getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, request.linkId)!;
            const link = this.rowToLinkView(linkRow);
            if (link.status !== 'active') {
                return {
                    status: 'blocked',
                    delivered: false,
                    reused: false,
                    link,
                    delivery: null,
                    stopReason: 'link_not_active',
                    errorMessage: 'Cannot return progress before the initial handoff delivery is confirmed',
                };
            }

            if (link.pendingReturnDelivery) {
                return {
                    status: 'blocked',
                    delivered: false,
                    reused: false,
                    link,
                    delivery: link.pendingReturnDelivery,
                    stopReason: 'delivery_indeterminate',
                    errorMessage: 'A previous return-progress delivery is still pending or indeterminate',
                };
            }

            // Check recipient (original session) readiness before building & delivering.
            const recipientInspection = await this.adapter.inspectSession(context, link.source, signal, undefined, true);
            signal?.throwIfAborted();
            const recipientBlock = this.checkRecipientReadyForSend(recipientInspection);
            if (recipientBlock) {
                return {
                    status: 'blocked',
                    delivered: false,
                    reused: false,
                    link,
                    delivery: null,
                    stopReason: recipientBlock.reason,
                    errorMessage: recipientBlock.message,
                };
            }

            // Inspect linked session (progress producer) and read incremental messages.
            const producerInspection = await this.adapter.inspectSession(context, link.target, signal);
            signal?.throwIfAborted();
            if (![recipientInspection, producerInspection].every(view =>
                isSameWorkspacePath(view.session.cwd, link.cwd, view.pathStyle))) {
                return {
                    status: 'blocked', delivered: false, reused: false, link, delivery: null,
                    stopReason: 'workspace_mismatch', errorMessage: 'The original or linked workspace has changed.',
                };
            }
            if (isSessionOffline(producerInspection)) {
                return {
                    status: 'blocked',
                    delivered: false,
                    reused: false,
                    link,
                    delivery: null,
                    stopReason: 'source_offline',
                    errorMessage: 'Linked native session is currently offline',
                };
            }

            const messagesPage = await this.adapter.readMessages(
                context,
                link.target,
                { afterCursor: link.targetReturnedCursor },
                signal,
            );
            signal?.throwIfAborted();

            const built = buildReturnProgressContext({
                source: link.target,
                recipient: link.source,
                cwd: link.cwd,
                pathStyle: producerInspection.pathStyle,
                epoch: messagesPage.epoch,
                afterCursor: link.targetReturnedCursor,
                messages: messagesPage.messages,
                entries: messagesPage.entries,
                note: request.note,
                budget: request.contextBudget,
            });

            if (built.kind === 'epoch_changed') {
                return {
                    status: 'blocked',
                    delivered: false,
                    reused: false,
                    link,
                    delivery: null,
                    stopReason: 'history_epoch_changed',
                    errorMessage: 'Linked native session history epoch changed; incremental cursor is no longer comparable',
                };
            }

            if (built.kind === 'empty') {
                return {
                    status: 'no_new_progress',
                    delivered: false,
                    reused: false,
                    link,
                    delivery: null,
                    stopReason: 'no_new_progress',
                    errorMessage: null,
                };
            }

            const deliveryId = `ret-${this.generateId()}`;
            const deliverOperationId = derivedOperationId('ret-send', `${link.id}:${request.operationId}`);
            const now = this.now();

            this.db.exec('BEGIN IMMEDIATE');
            try {
                const activePending = getRow<ReturnDeliveryRow>(this.stmtSelectActiveReturnForLink, link.id);
                if (activePending) {
                    this.db.exec('COMMIT');
                    const latestLink = this.rowToLinkView(getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, link.id)!);
                    return {
                        status: 'blocked',
                        delivered: false,
                        reused: false,
                        link: latestLink,
                        delivery: this.rowToReturnView(activePending),
                        stopReason: 'delivery_indeterminate',
                        errorMessage: 'Another return-progress delivery is already in progress or indeterminate',
                    };
                }
                this.stmtInsertReturn.run(
                    deliveryId,
                    scopeKey,
                    link.id,
                    request.operationId,
                    deliverOperationId,
                    intentJson,
                    'dispatching',
                    link.targetReturnedCursor ? JSON.stringify(link.targetReturnedCursor) : null,
                    JSON.stringify(built.nextCursor),
                    built.includedCount,
                    null,
                    null,
                    this.instanceId,
                    now,
                    now,
                    null,
                );
                this.db.exec('COMMIT');
            } catch (error) {
                try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
                throw error;
            }

            let receipt: SourceReceipt;
            try {
                receipt = await this.adapter.deliverMessage(context, {
                    session: link.source,
                    operationId: deliverOperationId,
                    text: built.text,
                }, signal);
            } catch (error) {
                const indeterminate = !isProvenNotDispatchedError(error);
                const status: ReturnDeliveryStatus = indeterminate ? 'indeterminate' : 'failed';
                const stopReason: ContinuityStopReason = indeterminate ? 'delivery_indeterminate' : 'delivery_rejected';
                const errMsg = errorMessageOf(error);
                this.stmtUpdateReturnState.run(status, stopReason, errMsg, null, this.now(), null, deliveryId);
                const updatedLink = this.rowToLinkView(getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, link.id)!);
                const updatedDelivery = this.rowToReturnView(getRow<ReturnDeliveryRow>(this.stmtSelectReturnByOp, scopeKey, link.id, request.operationId)!);
                return {
                    status: indeterminate ? 'indeterminate' : 'failed',
                    delivered: false,
                    reused: false,
                    link: updatedLink,
                    delivery: updatedDelivery,
                    stopReason,
                    errorMessage: errMsg,
                };
            }

            if (receipt.status === 'accepted') {
                const deliveredAt = this.now();
                this.db.exec('BEGIN IMMEDIATE');
                try {
                    this.stmtUpdateReturnState.run('delivered', null, null, null, deliveredAt, deliveredAt, deliveryId);
                    this.stmtAdvanceLinkReturnCursor.run(
                        JSON.stringify(built.nextCursor),
                        deliveredAt,
                        deliveredAt,
                        link.id,
                    );
                    this.db.exec('COMMIT');
                } catch (error) {
                    try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
                    throw error;
                }
                const updatedLink = this.rowToLinkView(getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, link.id)!);
                const updatedDelivery = this.rowToReturnView(getRow<ReturnDeliveryRow>(this.stmtSelectReturnByOp, scopeKey, link.id, request.operationId)!);
                return {
                    status: 'delivered',
                    delivered: true,
                    reused: false,
                    link: updatedLink,
                    delivery: updatedDelivery,
                    stopReason: null,
                    errorMessage: null,
                };
            }

            const isIndeterminate = receipt.status === 'indeterminate';
            const status: ReturnDeliveryStatus = isIndeterminate ? 'indeterminate' : 'failed';
            const stopReason: ContinuityStopReason = isIndeterminate ? 'delivery_indeterminate' : 'delivery_rejected';
            const errMsg = sanitizeShortText(receipt.message);
            this.stmtUpdateReturnState.run(status, stopReason, errMsg, null, this.now(), null, deliveryId);
            const updatedLink = this.rowToLinkView(getRow<HandoffLinkRow>(this.stmtSelectLinkById, scopeKey, link.id)!);
            const updatedDelivery = this.rowToReturnView(getRow<ReturnDeliveryRow>(this.stmtSelectReturnByOp, scopeKey, link.id, request.operationId)!);
            return {
                status: isIndeterminate ? 'indeterminate' : 'failed',
                delivered: false,
                reused: false,
                link: updatedLink,
                delivery: updatedDelivery,
                stopReason,
                errorMessage: errMsg,
            };
        });
    }

    private checkRecipientReadyForSend(
        inspection: NativeSessionInspection,
    ): { reason: ContinuityStopReason; message: string } | null {
        if (isSessionOffline(inspection)) {
            return { reason: 'source_offline', message: 'Original native session is offline' };
        }
        if (isSessionPendingApproval(inspection.session)) {
            return { reason: 'pending_approval', message: 'Original native session has pending approvals or input requests' };
        }
        if (isSessionBusy(inspection.session)) {
            return { reason: 'session_busy', message: 'Original native session is currently running a turn' };
        }
        if (!inspection.session.capabilities.send) {
            return { reason: 'send_unsupported', message: 'Original native session does not accept new messages' };
        }
        if (inspection.session.agent?.inputIssue === 'quota_exhausted') {
            return { reason: 'quota_still_exhausted', message: 'Original native session quota is still exhausted' };
        }
        return null;
    }

    /**
     * Advance due scheduled recovery plans and safely reconcile orphaned/indeterminate records.
     * Uses atomic SQLite row claims so concurrent ticks or restarts never double-dispatch.
     */
    async tick(options?: { now?: number; signal?: AbortSignal }): Promise<ContinuityTickSummary> {
        this.assertOpen();
        const currentNow = options?.now ?? this.now();
        const signal = options?.signal;
        const outcomes: ContinuityTickOutcome[] = [];

        // 1. Convert any orphaned in-flight rows from crashed previous process instances into 'indeterminate' (never re-send!).
        this.markOrphanedOperationsIndeterminate(currentNow);

        // 2. Read-only receipt reconciliation for indeterminate plans/links/returns.
        if (this.resolveContext) {
            const indeterminatePlans = allRows<RecoveryRow>(this.stmtSelectIndeterminateRecoveries);
            for (const row of indeterminatePlans) {
                signal?.throwIfAborted();
                const settled = await this.reconcileRecoveryRow(row, signal);
                if (settled && settled.status !== 'indeterminate') {
                    outcomes.push({
                        kind: 'reconcile_recovery',
                        id: settled.id,
                        status: settled.status,
                        stopReason: settled.stop_reason as ContinuityStopReason | null,
                    });
                }
            }

            const indeterminateLinks = allRows<HandoffLinkRow>(this.stmtSelectIndeterminateLinks);
            for (const row of indeterminateLinks) {
                signal?.throwIfAborted();
                const scope = appAccountScopeSchema.parse(JSON.parse(row.scope_json));
                const ctx = await this.resolveContext(scope);
                if (!ctx) continue;
                const settled = await this.reconcileSingleLink(ctx, row, signal);
                if (settled.status !== 'indeterminate') {
                    outcomes.push({
                        kind: 'reconcile_handoff',
                        id: settled.id,
                        status: settled.status,
                        stopReason: settled.stop_reason as ContinuityStopReason | null,
                    });
                }
            }

            const indeterminateReturns = allRows<ReturnDeliveryRow>(this.stmtSelectIndeterminateReturns);
            for (const row of indeterminateReturns) {
                signal?.throwIfAborted();
                const linkRow = getRow<HandoffLinkRow>(this.stmtSelectLinkById, row.scope_key, row.link_id);
                if (!linkRow) continue;
                const scope = appAccountScopeSchema.parse(JSON.parse(linkRow.scope_json));
                const ctx = await this.resolveContext(scope);
                if (!ctx) continue;
                const settled = await this.reconcileSingleReturn(ctx, row, signal);
                if (settled.status !== 'indeterminate') {
                    outcomes.push({
                        kind: 'reconcile_return',
                        id: settled.id,
                        status: settled.status,
                        stopReason: settled.stop_reason as ContinuityStopReason | null,
                    });
                }
            }
        }

        // 3. Process due armed recovery plans via atomic SQLite claim.
        const dueRows = allRows<{ id: string }>(this.stmtSelectDueRecoveries, currentNow);
        for (const candidate of dueRows) {
            signal?.throwIfAborted();
            if (this.closed) break;

            let claimed: RecoveryRow | undefined;
            this.db.exec('BEGIN IMMEDIATE');
            try {
                const res = this.stmtClaimDueRecovery.run(this.instanceId, currentNow, candidate.id, currentNow);
                if (Number(res.changes) === 1) {
                    claimed = getRow<RecoveryRow>(this.db.prepare('SELECT * FROM native_recovery_plans WHERE id = ?'), candidate.id);
                }
                this.db.exec('COMMIT');
            } catch (error) {
                try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
                throw error;
            }
            if (!claimed) continue;

            const outcome = await this.executeClaimedRecovery(claimed, currentNow, signal);
            outcomes.push(outcome);
        }

        return {
            now: currentNow,
            processed: outcomes.length,
            outcomes,
        };
    }

    private markOrphanedOperationsIndeterminate(now: number): void {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const orphanPlans = allRows<RecoveryRow>(this.stmtSelectOrphanedRecoveries, this.instanceId);
            for (const row of orphanPlans) {
                this.stmtUpdateRecoveryState.run(
                    'indeterminate',
                    'process_interrupted',
                    'Previous Host process stopped while recovery delivery was in flight',
                    row.observed_cursor_json,
                    null,
                    now,
                    null,
                    row.id,
                );
            }
            const orphanLinks = allRows<HandoffLinkRow>(this.stmtSelectOrphanedLinks, this.instanceId);
            for (const row of orphanLinks) {
                this.stmtUpdateLinkState.run(
                    'indeterminate',
                    row.source_delivered_cursor_json,
                    row.target_returned_cursor_json,
                    'process_interrupted',
                    'Previous Host process stopped while handoff delivery was in flight',
                    null,
                    now,
                    row.id,
                );
            }
            const orphanReturns = allRows<ReturnDeliveryRow>(this.stmtSelectOrphanedReturns, this.instanceId);
            for (const row of orphanReturns) {
                this.stmtUpdateReturnState.run(
                    'indeterminate',
                    'process_interrupted',
                    'Previous Host process stopped while return-progress delivery was in flight',
                    null,
                    now,
                    null,
                    row.id,
                );
            }
            this.db.exec('COMMIT');
        } catch (error) {
            try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw error;
        }
    }

    private async reconcileRecoveryRow(row: RecoveryRow, signal?: AbortSignal): Promise<RecoveryRow | null> {
        if (!this.resolveContext) return null;
        const plan = this.rowToRecoveryView(row);
        const context = await this.resolveContext(plan.scope);
        if (!context) return null;

        let targetSession: NativeSessionRef = plan.source;
        if (plan.mode === 'relay') {
            if (!plan.linkId) return null;
            const linkRow = getRow<HandoffLinkRow>(this.stmtSelectLinkById, row.scope_key, plan.linkId);
            if (!linkRow) return null;
            targetSession = this.rowToLinkView(linkRow).target;
        }

        try {
            await this.authorizeSourceOrThrow(context, targetSession, signal);
            const receipt = await this.adapter.getDeliveryReceipt(context, {
                session: targetSession,
                operationId: plan.deliverOperationId,
            }, signal);
            if (!receipt || receipt.status === 'indeterminate') return row;
            // A cancellation can finish while the native receipt is being read.
            const current = getRow<RecoveryRow>(this.stmtSelectRecoveryById, row.scope_key, row.id);
            if (current?.status !== 'indeterminate') return current ?? null;
            const now = this.now();
            if (receipt.status === 'accepted') {
                const observed = receipt.observed ? JSON.stringify(receipt.observed) : row.observed_cursor_json;
                this.stmtUpdateRecoveryState.run('completed', null, null, observed, null, now, now, row.id);
                if (plan.mode === 'relay' && plan.linkId) {
                    const linkRow = getRow<HandoffLinkRow>(this.stmtSelectLinkById, row.scope_key, plan.linkId);
                    if (linkRow && linkRow.status === 'indeterminate') {
                        const targetCursor = this.deliveryCursor(receipt);
                        this.stmtUpdateLinkState.run(
                            'active',
                            linkRow.source_delivered_cursor_json ?? JSON.stringify(plan.baselineCursor),
                            targetCursor ? JSON.stringify(targetCursor) : linkRow.target_returned_cursor_json,
                            null,
                            null,
                            null,
                            now,
                            linkRow.id,
                        );
                    }
                }
            } else {
                const errMsg = sanitizeShortText(receipt.message);
                this.stmtUpdateRecoveryState.run('failed', 'delivery_rejected', errMsg, row.observed_cursor_json, null, now, null, row.id);
                if (plan.mode === 'relay' && plan.linkId) {
                    const linkRow = getRow<HandoffLinkRow>(this.stmtSelectLinkById, row.scope_key, plan.linkId);
                    if (linkRow && linkRow.status === 'indeterminate') {
                        this.stmtUpdateLinkState.run('failed', null, null, 'delivery_rejected', errMsg, null, now, linkRow.id);
                    }
                }
            }
            return getRow<RecoveryRow>(this.stmtSelectRecoveryById, row.scope_key, row.id) ?? row;
        } catch {
            return row;
        }
    }

    private async reconcileSingleLink(
        context: HostAppContext,
        row: HandoffLinkRow,
        signal?: AbortSignal,
    ): Promise<HandoffLinkRow> {
        const link = this.rowToLinkView(row);
        try {
            await this.authorizeSourceOrThrow(context, link.target, signal);
            const receipt = await this.adapter.getDeliveryReceipt(context, {
                session: link.target,
                operationId: link.deliverOperationId,
            }, signal);
            if (!receipt || receipt.status === 'indeterminate') return row;
            const now = this.now();
            if (receipt.status === 'accepted') {
                const targetCursor = this.deliveryCursor(receipt);
                const current = getRow<HandoffLinkRow>(this.stmtSelectLinkById, row.scope_key, row.id);
                if (current?.status !== 'indeterminate') return current ?? row;
                this.stmtUpdateLinkState.run(
                    'active',
                    row.source_delivered_cursor_json,
                    targetCursor ? JSON.stringify(targetCursor) : row.target_returned_cursor_json,
                    null,
                    null,
                    null,
                    now,
                    row.id,
                );
            } else {
                this.stmtUpdateLinkState.run(
                    'failed',
                    null,
                    null,
                    'delivery_rejected',
                    sanitizeShortText(receipt.message),
                    null,
                    now,
                    row.id,
                );
            }
            return getRow<HandoffLinkRow>(this.stmtSelectLinkById, row.scope_key, row.id) ?? row;
        } catch {
            return row;
        }
    }

    private async reconcileSingleReturn(
        context: HostAppContext,
        row: ReturnDeliveryRow,
        signal?: AbortSignal,
    ): Promise<ReturnDeliveryRow> {
        const linkRow = getRow<HandoffLinkRow>(this.stmtSelectLinkById, row.scope_key, row.link_id);
        if (!linkRow) return row;
        const link = this.rowToLinkView(linkRow);
        try {
            await this.authorizeSourceOrThrow(context, link.source, signal);
            const receipt = await this.adapter.getDeliveryReceipt(context, {
                session: link.source,
                operationId: row.deliver_operation_id,
            }, signal);
            if (!receipt || receipt.status === 'indeterminate') return row;
            const now = this.now();
            if (receipt.status === 'accepted') {
                this.db.exec('BEGIN IMMEDIATE');
                try {
                    // A foreground retry and the timer can observe the same receipt.
                    const current = getRow<ReturnDeliveryRow>(this.stmtSelectReturnByOp, row.scope_key, row.link_id, row.operation_id);
                    if (current?.status === 'indeterminate') {
                        this.stmtUpdateReturnState.run('delivered', null, null, null, now, now, row.id);
                        this.stmtAdvanceLinkReturnCursor.run(row.candidate_cursor_json, now, now, link.id);
                    }
                    this.db.exec('COMMIT');
                } catch (error) {
                    try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
                    throw error;
                }
            } else {
                this.stmtUpdateReturnState.run(
                    'failed',
                    'delivery_rejected',
                    sanitizeShortText(receipt.message),
                    null,
                    now,
                    null,
                    row.id,
                );
            }
            return getRow<ReturnDeliveryRow>(this.stmtSelectReturnByOp, row.scope_key, row.link_id, row.operation_id) ?? row;
        } catch {
            return row;
        }
    }

    private async executeClaimedRecovery(
        row: RecoveryRow,
        now: number,
        signal?: AbortSignal,
    ): Promise<ContinuityTickOutcome> {
        const plan = this.rowToRecoveryView(row);
        const finalize = (
            status: RecoveryStatus,
            stopReason: ContinuityStopReason | null,
            errorMessage: string | null,
            observed?: ObservedPosition | null,
            executedAt?: number | null,
        ): ContinuityTickOutcome => {
            this.stmtUpdateRecoveryState.run(
                status,
                stopReason,
                errorMessage,
                observed ? JSON.stringify(observed) : row.observed_cursor_json,
                null,
                this.now(),
                executedAt ?? null,
                plan.id,
            );
            return { kind: 'recovery', id: plan.id, status, stopReason };
        };

        // 1. Re-verify principal scope & source permissions on the authenticated Host.
        if (!this.resolveContext) {
            return finalize('blocked', 'permission_denied', 'No authenticated Host context resolver is configured');
        }
        const context = await this.resolveContext(plan.scope);
        if (!context) {
            return finalize('blocked', 'permission_denied', 'Principal scope is no longer authorized on this Host');
        }
        if (context.scope.accountId !== plan.scope.accountId || context.scope.origin !== plan.scope.origin) {
            return finalize('blocked', 'permission_denied', 'Resolved Host context does not match the persisted principal scope');
        }
        try {
            await this.authorizeSourceOrThrow(context, plan.source, signal);
            if (plan.mode === 'relay' && plan.target) {
                await this.authorizeTargetSourceOrThrow(context, plan.target, signal);
            }
        } catch (error) {
            return finalize('blocked', 'permission_denied', errorMessageOf(error));
        }

        // 2. Live inspection: offline, pending approval, busy, native progress / subsequent user activity, quota.
        let inspection: NativeSessionInspection;
        try {
            inspection = await this.adapter.inspectSession(context, plan.source, signal, plan.baselineCursor.executionKey);
        } catch (error) {
            if (error instanceof NativeContinuityError && error.code === 'CONFLICT') {
                return finalize('failed', 'session_progressed', errorMessageOf(error));
            }
            if (isAuthDenialError(error)) {
                return finalize('blocked', 'permission_denied', errorMessageOf(error));
            }
            return finalize('blocked', 'source_offline', errorMessageOf(error));
        }

        if (isSessionOffline(inspection)) {
            return finalize('blocked', 'source_offline', 'Native source session is offline');
        }
        if (isSessionPendingApproval(inspection.session)) {
            return finalize('blocked', 'pending_approval', 'Native session has pending approvals or input requests');
        }
        if (isSessionBusy(inspection.session)) {
            return finalize('blocked', 'session_busy', 'Native session is already busy running a turn');
        }

        const progressChange = detectProgressChange(plan.baselineCursor, inspection.cursor);
        // A one-shot message is explicitly addressed to this conversation, even after intervening turns.
        if (progressChange && (plan.mode !== 'scheduled-message' || progressChange === 'history_epoch_changed')) {
            const msg = progressChange === 'history_epoch_changed'
                ? 'Native session history epoch changed after recovery was armed'
                : progressChange === 'user_activity_detected'
                    ? 'Subsequent user activity was detected on the native session'
                    : 'Native session progressed past the armed recovery baseline';
            return finalize('superseded', progressChange, msg);
        }

        if (!isSameWorkspacePath(inspection.session.cwd, plan.baselineCwd, inspection.pathStyle)) {
            return finalize('blocked', 'workspace_mismatch', 'Source native session working directory changed since recovery was armed');
        }

        // 3. Same-session continuation vs explicit same-workspace relay.
        if (plan.mode !== 'relay') {
            if (!inspection.session.capabilities.send) {
                return finalize('blocked', 'send_unsupported', 'Native session no longer supports sending messages');
            }
            if (inspection.session.agent?.inputIssue === 'quota_exhausted') {
                return finalize('blocked', 'quota_still_exhausted', 'Native session quota is still exhausted; refusing automatic account switch');
            }

            // Read-only receipt check before dispatching to prevent replay after partial failures.
            try {
                const prior = await this.adapter.getDeliveryReceipt(context, {
                    session: plan.source,
                    operationId: plan.deliverOperationId,
                }, signal);
                if (prior?.status === 'accepted') {
                    return finalize('completed', null, null, prior.observed ?? null, now);
                }
                if (prior?.status === 'indeterminate') {
                    return finalize('indeterminate', 'delivery_indeterminate', sanitizeShortText(prior.message));
                }
                if (prior?.status === 'rejected') {
                    return finalize('failed', 'delivery_rejected', sanitizeShortText(prior.message));
                }
            } catch (error) {
                return finalize('blocked', 'source_offline', errorMessageOf(error));
            }

            const promptText = plan.mode === 'scheduled-message' ? plan.note : buildRecoveryContinuePrompt(plan.note);
            if (!promptText?.trim()) return finalize('failed', 'delivery_rejected', 'Missing scheduled message.');
            let receipt: SourceReceipt;
            try {
                receipt = await this.adapter.deliverMessage(context, {
                    session: plan.source,
                    operationId: plan.deliverOperationId,
                    text: promptText,
                }, signal);
            } catch (error) {
                if (isProvenNotDispatchedError(error)) {
                    return finalize('failed', 'delivery_rejected', errorMessageOf(error));
                }
                return finalize('indeterminate', 'delivery_indeterminate', errorMessageOf(error));
            }

            if (receipt.status === 'accepted') {
                return finalize('completed', null, null, receipt.observed ?? null, this.now());
            }
            if (receipt.status === 'indeterminate') {
                return finalize('indeterminate', 'delivery_indeterminate', sanitizeShortText(receipt.message));
            }
            return finalize('failed', 'delivery_rejected', sanitizeShortText(receipt.message));
        }

        // Relay mode: explicit same-workspace target creation + bounded handoff delivery.
        if (!plan.target || !plan.createOperationId) {
            return finalize('failed', 'workspace_mismatch', 'Relay recovery plan is missing its explicit target specification');
        }
        if (plan.target.hostId !== plan.source.hostId) {
            return finalize('blocked', 'workspace_mismatch', 'Relay recovery target host does not match source host');
        }

        let messagesPage: NativeSessionMessagesPage;
        try {
            messagesPage = await this.adapter.readMessages(context, plan.source, undefined, signal);
        } catch (error) {
            if (isAuthDenialError(error)) {
                return finalize('blocked', 'permission_denied', errorMessageOf(error));
            }
            return finalize('blocked', 'source_offline', errorMessageOf(error));
        }

        // Re-check progress from the read messages epoch/cursor as well.
        const pageMessages = messagesPage.messages ?? (messagesPage.entries ? extractContinuityMessages(messagesPage.entries) : []);
        const pageCursor = messagesPage.cursor ?? computeProgressCursor(messagesPage.epoch, pageMessages);
        const pageProgressChange = detectProgressChange(plan.baselineCursor, pageCursor);
        if (pageProgressChange) {
            return finalize('superseded', pageProgressChange, 'Native session changed before relay dispatch');
        }

        const normalizedCwd = normalizeWorkspacePath(inspection.session.cwd, inspection.pathStyle);
        const built = buildHandoffContext({
            source: plan.source,
            targetSpec: plan.target,
            cwd: normalizedCwd.display,
            pathStyle: normalizedCwd.pathStyle,
            epoch: messagesPage.epoch,
            messages: pageMessages,
            goal: plan.note ?? undefined,
        });

        try {
            const relayResult = await this.executeTargetCreateAndDeliver({
                context,
                scope: plan.scope,
                source: plan.source,
                sourceCwd: normalizedCwd.display,
                pathStyle: normalizedCwd.pathStyle,
                targetSpec: plan.target,
                handoffOperationId: `rec-handoff-${plan.id}`,
                handoffIntentJson: JSON.stringify({
                    recoveryPlanId: plan.id,
                    target: canonicalTargetIntent(plan.target),
                }),
                createOperationId: plan.createOperationId,
                deliverOperationId: plan.deliverOperationId,
                handoffText: built.text,
                sourceDeliveredCursor: built.cursor,
                recoveryPlanId: plan.id,
                signal,
            });

            if (relayResult.link) {
                this.stmtUpdateRecoveryLink.run(relayResult.link.id, this.now(), plan.id);
            }

            if (relayResult.delivered) {
                return finalize('completed', null, null, null, this.now());
            }
            if (relayResult.status === 'indeterminate') {
                return finalize('indeterminate', relayResult.stopReason ?? 'delivery_indeterminate', relayResult.errorMessage);
            }
            return finalize('failed', relayResult.stopReason ?? 'delivery_rejected', relayResult.errorMessage);
        } catch (error) {
            if (error instanceof NativeContinuityError && error.reason) {
                return finalize('blocked', error.reason, errorMessageOf(error));
            }
            return finalize('failed', 'delivery_rejected', errorMessageOf(error));
        }
    }

    /** Release timers and close the Host-owned SQLite database cleanly. */
    close(): void {
        if (this.closed) return;
        this.closed = true;
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
        }
        this.db.close();
    }
}
