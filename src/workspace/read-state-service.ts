/** Account/source read watermarks. SQLite serializes CAS and idempotent user intents. */
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { recordWideCardinality, recordWideDb, recordWideRpcStart } from '@dsh-remote/native-runtime';
import { readStateInput, readStatesInput, appAccountScopeSchema, appReadStateSchema, appServiceInputs, appSourceKey,
    type HostAppContext, type AppReadPosition, type AppReadState, type AppServiceContext, type AppServiceRequest, type AppServiceResponse,
    type AppSourceRoute } from './app-service-types.ts';

/** Source coordinates are monotone only within the same original event generation. */
export function compareReadPositions(left: AppReadPosition, right: AppReadPosition): number | undefined {
    if (left.kind !== right.kind || left.kind === 'hhpi' && (right.kind !== 'hhpi' || left.epoch !== right.epoch)) return;
    return Math.sign(left.seq - right.seq);
}

function isMissingOrRetiredSourceError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const code = String((error as { code?: unknown }).code ?? '');
    const name = String((error as { name?: unknown }).name ?? '');
    const msg = String((error as { message?: unknown }).message ?? '');
    // Permission denials must never be downgraded to missing/retired source responses
    // (doing so would bypass ACLs and leak persisted read state on write rejections).
    if (code === 'remote-access/denied' || name === 'SourceAccessDenied') return false;
    if (
        code === 'HISTORY_UNAVAILABLE'
        || code === 'hhpi/session-unavailable'
        || code === 'INVALID_REQUEST'
        || code === 'TARGET_UNAVAILABLE'
    ) return true;
    return /removed this thread|conversation is unavailable|session-unavailable|thread not found|cannot resolve this session|no registered source owns/i.test(msg);
}

export class ReadStateService {
    private readonly db: DatabaseSync;
    private readonly stateCache = new Map<string, AppReadState | null>();
    private readonly selectStateStmt: StatementSync;
    private readonly selectOpStmt: StatementSync;
    private readonly upsertStateStmt: StatementSync;
    private readonly insertOpStmt: StatementSync;
    constructor(options: { path: string }) {
        if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
        this.db = new DatabaseSync(options.path);
        if (options.path !== ':memory:') chmodSync(options.path, 0o600);
        this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS app_read_states (source_key TEXT PRIMARY KEY, payload TEXT NOT NULL, epoch_revision INTEGER NOT NULL DEFAULT 0, unread_revision INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS app_read_operations (source_key TEXT NOT NULL, operation_id TEXT NOT NULL,
                intent TEXT NOT NULL, PRIMARY KEY(source_key,operation_id));`);
        const cols = new Set((this.db.prepare('PRAGMA table_info(app_read_states)').all() as Array<{ name?: string }>).map(c => c.name));
        if (!cols.has('epoch_revision')) {
            this.db.exec('ALTER TABLE app_read_states ADD COLUMN epoch_revision INTEGER NOT NULL DEFAULT 0');
        }
        if (!cols.has('unread_revision')) {
            this.db.exec('ALTER TABLE app_read_states ADD COLUMN unread_revision INTEGER NOT NULL DEFAULT 0');
        }
        this.selectStateStmt = this.db.prepare('SELECT payload, epoch_revision, unread_revision FROM app_read_states WHERE source_key=?');
        this.selectOpStmt = this.db.prepare('SELECT intent FROM app_read_operations WHERE source_key=? AND operation_id=?');
        this.upsertStateStmt = this.db.prepare('INSERT OR REPLACE INTO app_read_states (source_key, payload, epoch_revision, unread_revision) VALUES (?,?,?,?)');
        this.insertOpStmt = this.db.prepare('INSERT INTO app_read_operations VALUES (?,?,?)');
    }
    private readRowFromDb(key: string): { state: AppReadState | null; epochRevision: number; unreadRevision: number } {
        const t0 = performance.now();
        const row = this.selectStateStmt.get(key) as { payload?: unknown; epoch_revision?: unknown; unread_revision?: unknown } | undefined;
        recordWideDb(performance.now() - t0, false);
        const parsed = row ? appReadStateSchema.parse(JSON.parse(String(row.payload))) : null;
        this.stateCache.set(key, parsed);
        if (this.stateCache.size > 16_384) this.stateCache.delete(this.stateCache.keys().next().value!);
        return {
            state: parsed,
            epochRevision: row ? Number(row.epoch_revision ?? 0) : 0,
            unreadRevision: row ? Number(row.unread_revision ?? 0) : 0,
        };
    }
    private readFromDb(key: string): AppReadState | null {
        return this.readRowFromDb(key).state;
    }
    private read(context: AppServiceContext, source: AppSourceRoute): AppReadState | null {
        const key = appSourceKey(context.scope, source);
        const cached = this.stateCache.get(key);
        if (cached !== undefined) return cached;
        return this.readFromDb(key);
    }
    private empty(context: AppServiceContext, source: AppSourceRoute): AppReadState {
        return { scope: appAccountScopeSchema.parse(context.scope), source, revision: 0, seen: null, manualUnreadAt: null, lastOperationId: null };
    }
    async appReadState(context: AppServiceContext, value: AppServiceRequest<'appReadState'> | { request: AppServiceRequest<'appReadState'> }): Promise<AppServiceResponse<'appReadState'>> {
        const { source } = readStateInput.parse(value);
        appAccountScopeSchema.parse(context.scope);
        const finishAuth = recordWideRpcStart('auth:source');
        try { await context.authorizeSource(source); }
        catch (err) {
            if (isMissingOrRetiredSourceError(err)) return null;
            throw err;
        } finally { finishAuth(); }
        return this.read(context, source);
    }
    async appReadStates(context: HostAppContext, value: AppServiceRequest<'appReadStates'> | { request: AppServiceRequest<'appReadStates'> }): Promise<AppServiceResponse<'appReadStates'>> {
        const { sources } = readStatesInput.parse(value);
        recordWideCardinality(sources.length);
        appAccountScopeSchema.parse(context.scope);
        // Authorize the admitted batch; if a single session in the batch was deleted/retired
        // on its native source, isolate it to null in O(1) without failing the other 199 rows.
        const uniqueEntries = [...new Map(sources.map(source => [appSourceKey(context.scope, source), source])).entries()];
        const unavailableKeys = new Set<string>();
        const authPerItem = async (entries: Array<[string, AppSourceRoute]>) => {
            for (let i = 0; i < entries.length; i += 16) {
                const finishAuth = recordWideRpcStart('auth:sourceBatch');
                try {
                    await Promise.all(entries.slice(i, i + 16).map(async ([k, source]) => {
                        try { await context.authorizeSource(source); }
                        catch (err) {
                            if (isMissingOrRetiredSourceError(err)) unavailableKeys.add(k);
                            else throw err;
                        }
                    }));
                } finally { finishAuth(); }
            }
        };
        if (context.authorizeSources) {
            const finishAuth = recordWideRpcStart('auth:sources');
            let fallbackNeeded = false;
            try { await context.authorizeSources(uniqueEntries.map(([, s]) => s)); }
            catch (err) {
                if (isMissingOrRetiredSourceError(err)) fallbackNeeded = true;
                else throw err;
            } finally { finishAuth(); }
            if (fallbackNeeded) await authPerItem(uniqueEntries);
        } else {
            await authPerItem(uniqueEntries);
        }
        return sources.map(source => unavailableKeys.has(appSourceKey(context.scope, source)) ? null : this.read(context, source));
    }
    async appReadStateWrite(context: AppServiceContext, value: AppServiceRequest<'appReadStateWrite'>): Promise<AppServiceResponse<'appReadStateWrite'>> {
        const request = appServiceInputs.appReadStateWrite.parse(value);
        const scope = appAccountScopeSchema.parse(context.scope);
        const finishAuth = recordWideRpcStart('auth:source');
        try { await context.authorizeSource(request.source); }
        catch (err) {
            if (isMissingOrRetiredSourceError(err)) {
                return { applied: false, state: this.read(context, request.source) ?? this.empty(context, request.source) };
            }
            throw err;
        } finally { finishAuth(); }
        const key = appSourceKey(scope, request.source), intent = JSON.stringify({ deviceId: request.deviceId, intent: request.intent });
        const txStart = performance.now();
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const loaded = this.readRowFromDb(key);
            const state = loaded.state ?? this.empty(context, request.source);
            let epochRevision = loaded.epochRevision;
            let unreadRevision = loaded.unreadRevision;
            const operation = this.selectOpStmt.get(key, request.operationId);
            if (operation) {
                if (operation.intent !== intent) throw new Error('The read operation identity already belongs to another intent');
                this.db.exec('COMMIT');
                recordWideDb(performance.now() - txStart, true);
                return { applied: true, state };
            }
            const update = request.intent
            let seen = state.seen, manualUnreadAt = state.manualUnreadAt
            const cmp = update.kind === 'seen' && seen ? compareReadPositions(update.position, seen.position) : 1
            if (update.kind === 'unread' && state.revision !== request.expectedRevision) {
                this.db.exec('COMMIT')
                recordWideDb(performance.now() - txStart, true)
                return { applied: false, state }
            }
            if (update.kind === 'unread') {
                manualUnreadAt = Math.max(manualUnreadAt ?? 0, update.at)
                unreadRevision = state.revision + 1
            } else {
                if (cmp === undefined && request.expectedRevision < epochRevision) {
                    this.db.exec('COMMIT')
                    recordWideDb(performance.now() - txStart, true)
                    return { applied: false, state }
                }
                const advances = cmp === 1
                    || cmp === undefined && request.expectedRevision >= epochRevision && update.at >= (seen?.at ?? 0) && (manualUnreadAt === null || update.at >= manualUnreadAt)
                const clears = manualUnreadAt !== null && update.at >= manualUnreadAt
                    && (advances || cmp === 0 && (state.revision === request.expectedRevision || update.at > (seen?.at ?? 0)))
                if (!advances && !clears) {
                    if (cmp === undefined && manualUnreadAt !== null && update.at < manualUnreadAt && request.expectedRevision < state.revision) {
                        this.db.exec('COMMIT')
                        recordWideDb(performance.now() - txStart, true)
                        return { applied: false, state }
                    }
                    this.insertOpStmt.run(key, request.operationId, intent)
                    this.db.exec('COMMIT')
                    recordWideDb(performance.now() - txStart, true)
                    return { applied: true, state }
                }
                if (advances) {
                    const epochChanged = !seen || cmp === undefined
                    seen = { position: update.position, at: Math.max(update.at, seen?.at ?? 0) }
                    if (epochChanged) epochRevision = state.revision + 1
                }
                if (clears) manualUnreadAt = null
            }
            const next: AppReadState = { scope, source: request.source, revision: state.revision + 1, seen, manualUnreadAt, lastOperationId: request.operationId };
            this.upsertStateStmt.run(key, JSON.stringify(next), epochRevision, unreadRevision);
            this.insertOpStmt.run(key, request.operationId, intent);
            this.db.exec('COMMIT');
            this.stateCache.set(key, next);
            recordWideDb(performance.now() - txStart, true);
            return { applied: true, state: next };
        } catch (error) { this.stateCache.delete(key); this.db.exec('ROLLBACK'); throw error; }
    }
    close(): void { this.stateCache.clear(); this.db.close(); }
}
