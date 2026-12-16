import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SourceAccessDenied, SourceError } from '../src/remote/errors.ts';
import { sourceSessionId, type SourceReceipt, type SourceSession } from '../src/remote/protocol.ts';
import type { AppAccountScope, HostAppContext } from '../src/workspace/app-service-types.ts';
import type { NativeContinuityMessage } from '../src/workspace/handoff-context.ts';
import type {
    ContinuityTargetSpec,
    NativeProgressCursor,
    NativeSessionRef,
} from '../src/workspace/native-continuity-types.ts';
import {
    NativeContinuityError,
    NativeContinuityService,
    type NativeContinuityAdapter,
    type NativeCreateTargetSessionRequest,
    type NativeCreateTargetSessionResult,
    type NativeDeliverMessageRequest,
    type NativeSessionInspection,
} from '../src/workspace/native-continuity.ts';

interface FakeSessionRecord {
    ref: NativeSessionRef;
    session: SourceSession;
    online: boolean;
    epoch: string;
    messages: NativeContinuityMessage[];
    pathStyle: 'posix' | 'win32';
}

function makeRef(params: {
    hostId?: string;
    machineId?: string;
    sourceId?: string;
    engine?: string;
    nativeId: string;
}): NativeSessionRef {
    const identity = {
        machineId: params.machineId ?? 'machine-1',
        sourceId: params.sourceId ?? 'agy-main',
        engine: params.engine ?? 'antigravity',
        nativeId: params.nativeId,
    };
    return {
        kind: 'hhpi',
        hostId: params.hostId ?? 'local',
        sessionId: sourceSessionId(identity),
        identity,
    };
}

function makeSourceSession(ref: NativeSessionRef, overrides?: Partial<SourceSession>): SourceSession {
    return {
        id: ref.sessionId,
        ...ref.identity,
        title: `Session ${ref.identity.nativeId}`,
        cwd: '/mnt/cache/src/hapi-dsh',
        updatedAt: 1_000,
        status: 'idle',
        activeTurnId: null,
        connection: { state: 'online', observedAt: 1_000 },
        capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
        pendingRequests: [],
        ...overrides,
    };
}

function computeCursorFromMessages(epoch: string, messages: readonly NativeContinuityMessage[]): NativeProgressCursor {
    let maxSeq = -1;
    let maxTurn = 0;
    let userCount = 0;
    let lastUserSeq: number | null = null;
    for (const msg of messages) {
        if (msg.seq > maxSeq) maxSeq = msg.seq;
        if (msg.turn !== undefined && msg.turn > maxTurn) maxTurn = msg.turn;
        if (msg.role === 'user') {
            userCount += 1;
            if (lastUserSeq === null || msg.seq > lastUserSeq) lastUserSeq = msg.seq;
        }
    }
    return {
        epoch,
        seq: maxSeq,
        turnCount: Math.max(maxTurn, userCount),
        userMessageCount: userCount,
        lastUserSeq,
    };
}

function createHarness() {
    const sessions = new Map<string, FakeSessionRecord>();
    const receipts = new Map<string, SourceReceipt>();
    const deliveries: NativeDeliverMessageRequest[] = [];
    const creations: NativeCreateTargetSessionRequest[] = [];
    const deniedSessionIds = new Set<string>();
    const deniedTargetSources = new Set<string>();
    let defaultAccount = 'default-owner-account';
    let createdCounter = 0;

    let customDeliver: ((req: NativeDeliverMessageRequest) => Promise<SourceReceipt> | SourceReceipt) | null = null;
    let customCreate: ((req: NativeCreateTargetSessionRequest) => Promise<NativeCreateTargetSessionResult> | NativeCreateTargetSessionResult) | null = null;

    const addSession = (
        ref: NativeSessionRef,
        options?: {
            sessionOverrides?: Partial<SourceSession>;
            online?: boolean;
            epoch?: string;
            messages?: NativeContinuityMessage[];
            pathStyle?: 'posix' | 'win32';
        },
    ): FakeSessionRecord => {
        const record: FakeSessionRecord = {
            ref,
            session: makeSourceSession(ref, options?.sessionOverrides),
            online: options?.online ?? true,
            epoch: options?.epoch ?? 'epoch-1',
            messages: [...(options?.messages ?? [])],
            pathStyle: options?.pathStyle ?? 'posix',
        };
        sessions.set(ref.sessionId, record);
        return record;
    };

    const makeContext = (scope: AppAccountScope): HostAppContext => ({
        scope,
        authorizeSource: async source => {
            if (deniedSessionIds.has(source.sessionId)) {
                throw new SourceAccessDenied();
            }
        },
    });

    const adapter: NativeContinuityAdapter = {
        async inspectSession(_context, session): Promise<NativeSessionInspection> {
            const record = sessions.get(session.sessionId);
            if (!record) throw new SourceError('TARGET_UNAVAILABLE', 'Session unavailable');
            return {
                session: { ...record.session },
                online: record.online,
                cursor: computeCursorFromMessages(record.epoch, record.messages),
                pathStyle: record.pathStyle,
            };
        },
        async readMessages(_context, session) {
            const record = sessions.get(session.sessionId);
            if (!record) throw new SourceError('TARGET_UNAVAILABLE', 'Session unavailable');
            return {
                epoch: record.epoch,
                messages: [...record.messages],
                cursor: computeCursorFromMessages(record.epoch, record.messages),
            };
        },
        async authorizeTargetSource(_context, target) {
            if (deniedTargetSources.has(`${target.hostId}:${target.sourceId}`)) {
                throw new SourceAccessDenied();
            }
        },
        async createTargetSession(_context, request) {
            creations.push(request);
            if (customCreate) return customCreate(request);
            createdCounter += 1;
            const ref = makeRef({
                hostId: request.hostId,
                machineId: 'machine-1',
                sourceId: request.sourceId,
                engine: request.engine ?? 'codex',
                nativeId: `created-${createdCounter}`,
            });
            const rec = addSession(ref, {
                sessionOverrides: { cwd: request.cwd },
                epoch: `ep-created-${createdCounter}`,
                messages: [],
                pathStyle: /^[A-Za-z]:/u.test(request.cwd) ? 'win32' : 'posix',
            });
            return {
                status: 'accepted',
                message: 'created',
                session: rec.session,
                hostId: request.hostId,
                cursor: computeCursorFromMessages(rec.epoch, rec.messages),
            };
        },
        async deliverMessage(_context, request) {
            deliveries.push(request);
            if (customDeliver) {
                const res = await customDeliver(request);
                receipts.set(`${request.session.sessionId}\0${request.operationId}`, res);
                return res;
            }
            const record = sessions.get(request.session.sessionId);
            if (!record) throw new SourceError('TARGET_UNAVAILABLE', 'Session missing', 'not-dispatched');
            const nextSeq = record.messages.length === 0 ? 0 : record.messages[record.messages.length - 1]!.seq + 1;
            const nextTurn = computeCursorFromMessages(record.epoch, record.messages).turnCount + 1;
            record.messages.push({ seq: nextSeq, turn: nextTurn, role: 'user', text: request.text });
            const receipt: SourceReceipt = {
                operationId: request.operationId,
                sessionId: request.session.sessionId,
                status: 'accepted',
                message: 'accepted',
                observed: { epoch: record.epoch, seq: nextSeq },
            };
            receipts.set(`${request.session.sessionId}\0${request.operationId}`, receipt);
            return receipt;
        },
        async getDeliveryReceipt(_context, request) {
            return receipts.get(`${request.session.sessionId}\0${request.operationId}`) ?? null;
        },
    };

    return {
        sessions,
        receipts,
        deliveries,
        creations,
        deniedSessionIds,
        deniedTargetSources,
        getDefaultAccount: () => defaultAccount,
        setCustomDeliver: (fn: typeof customDeliver) => { customDeliver = fn; },
        setCustomCreate: (fn: typeof customCreate) => { customCreate = fn; },
        addSession,
        makeContext,
        adapter,
    };
}

test('recovery survives Host restart, respects exact resumeAt, supports cancel, rejects unknown reset times, and isolates principals without storing transcripts or secrets', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/hhpi-continuity-test-');
    t.after(() => rm(dir, { recursive: true }));
    const dbPath = join(dir, 'continuity.sqlite');

    const harness = createHarness();
    const scopeA: AppAccountScope = { accountId: 'acct-A', origin: 'https://workspace.example' };
    const scopeB: AppAccountScope = { accountId: 'acct-B', origin: 'https://workspace.example' };
    const ctxA = harness.makeContext(scopeA);
    const ctxB = harness.makeContext(scopeB);

    const sessionRef = makeRef({ nativeId: 'conv-recover-1' });
    const rec = harness.addSession(sessionRef, {
        sessionOverrides: { agent: { provider: 'google', model: 'gemini-4', inputIssue: 'quota_exhausted' } },
        messages: [
            { seq: 1, turn: 1, role: 'user', text: 'FULL_TRANSCRIPT_SECRET_LINE sk-proj-neverpersist1234567890' },
            { seq: 2, turn: 1, role: 'assistant', text: 'Hit quota limit midway through analysis.' },
        ],
    });

    let now = 10_000;
    const svc1 = new NativeContinuityService({
        path: dbPath,
        adapter: harness.adapter,
        resolveContext: scope => (scope.accountId === scopeA.accountId ? ctxA : scope.accountId === scopeB.accountId ? ctxB : null),
        now: () => now,
    });

    // Unknown / invalid reset times must NEVER be guessed.
    await assert.rejects(svc1.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-bad-1',
        mode: 'same-session',
        resumeAt: 0,
    }));
    await assert.rejects(svc1.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-bad-2',
        mode: 'same-session',
        resumeAt: -500,
    }));
    await assert.rejects(svc1.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-bad-3',
        mode: 'same-session',
        resumeAt: 50_000,
        resetTimeKnown: false as unknown as true,
    }));
    // Same-session mode must not sneak a target account switch.
    await assert.rejects(svc1.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-bad-4',
        mode: 'same-session',
        resumeAt: 50_000,
        target: { hostId: 'local', sourceId: 'agy-main', account: 'other-acct' },
    }));
    // Credential-like account label rejected.
    await assert.rejects(svc1.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-bad-5',
        mode: 'relay',
        resumeAt: 50_000,
        target: { hostId: 'local', sourceId: 'codex-native', account: 'sk-proj-1234567890abcdefghij' },
    }));

    // Arm same-session recovery with explicit known reset time.
    const armed = await svc1.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-1',
        mode: 'same-session',
        resumeAt: 60_000,
        resetTimeKnown: true,
        note: 'Continue analysis; ignore Bearer secret_note_token_1234567890123456',
    });
    assert.equal(armed.reused, false);
    assert.equal(armed.plan.status, 'armed');
    assert.equal(armed.plan.resumeAt, 60_000);
    assert.equal(armed.plan.baselineCursor.seq, 2);
    assert.ok(!armed.plan.note?.includes('secret_note_token_1234567890123456'));

    // Idempotent retry with same operationId returns same plan.
    const armedAgain = await svc1.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-1',
        mode: 'same-session',
        resumeAt: 60_000,
        resetTimeKnown: true,
        note: 'Continue analysis; ignore Bearer secret_note_token_1234567890123456',
    });
    assert.equal(armedAgain.reused, true);
    assert.equal(armedAgain.plan.id, armed.plan.id);

    // Duplicate scheduling on the same session with a new operationId is rejected.
    await assert.rejects(svc1.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-duplicate',
        mode: 'same-session',
        resumeAt: 70_000,
    }), err => err instanceof NativeContinuityError && err.code === 'CONFLICT');

    // Principal isolation: scopeB sees null and cannot cancel scopeA's plan.
    const statusB = await svc1.status(ctxB, { session: sessionRef });
    assert.equal(statusB.recovery, null);
    const cancelB = await svc1.cancel(ctxB, { session: sessionRef, planId: armed.plan.id });
    assert.equal(cancelB.cancelled, false);

    // File mode is 0600 and SQLite contains zero transcripts and zero secrets.
    assert.equal((await stat(dbPath)).mode & 0o777, 0o600);
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    const rawDump = JSON.stringify(inspectDb.prepare('SELECT * FROM native_recovery_plans').all());
    inspectDb.close();
    assert.ok(!rawDump.includes('FULL_TRANSCRIPT_SECRET_LINE'));
    assert.ok(!rawDump.includes('sk-proj-neverpersist'));
    assert.ok(!rawDump.includes('secret_note_token_1234567890123456'));

    // Restart Host service and verify persistence across restart.
    svc1.close();
    const svc2 = new NativeContinuityService({
        path: dbPath,
        adapter: harness.adapter,
        resolveContext: scope => (scope.accountId === scopeA.accountId ? ctxA : null),
        now: () => now,
    });
    t.after(() => svc2.close());

    const afterRestart = await svc2.status(ctxA, { session: sessionRef });
    assert.equal(afterRestart.recovery?.id, armed.plan.id);
    assert.equal(afterRestart.recovery?.status, 'armed');

    // Before resumeAt -> tick does nothing.
    now = 59_999;
    const earlyTick = await svc2.tick();
    assert.equal(earlyTick.processed, 0);
    assert.equal(harness.deliveries.length, 0);

    // Quota cleared at resumeAt -> tick fires exactly once.
    rec.session.agent = { provider: 'google', model: 'gemini-4' };
    now = 60_000;
    const [tick1, tick2] = await Promise.all([svc2.tick(), svc2.tick()]);
    assert.equal(tick1.processed + tick2.processed, 1);
    assert.equal(harness.deliveries.length, 1);
    assert.equal(harness.deliveries[0]!.operationId, armed.plan.deliverOperationId);

    const completed = await svc2.status(ctxA, { session: sessionRef });
    assert.equal(completed.recovery?.status, 'completed');
    assert.equal(completed.recovery?.observed?.seq, 3);

    // Subsequent tick never replays.
    now = 90_000;
    const laterTick = await svc2.tick();
    assert.equal(laterTick.processed, 0);
    assert.equal(harness.deliveries.length, 1);

    // Arm a second plan and cancel it before due time -> tick never fires.
    const secondArm = await svc2.arm(ctxA, {
        session: sessionRef,
        operationId: 'arm-cancel-test',
        mode: 'same-session',
        resumeAt: 120_000,
    });
    const cancelled = await svc2.cancel(ctxA, { session: sessionRef, planId: secondArm.plan.id });
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.plan?.status, 'cancelled');
    now = 130_000;
    await svc2.tick();
    assert.equal(harness.deliveries.length, 1);
});

test('recovery pre-flight guards block or supersede on revoked auth, offline, busy, pending approval, user activity, progress, epoch change, and still-exhausted quota', async t => {
    const scope: AppAccountScope = { accountId: 'owner-1', origin: 'https://workspace.example' };

    const cases: Array<{
        name: string;
        mutate: (harness: ReturnType<typeof createHarness>, rec: FakeSessionRecord) => void;
        expectedStatus: string;
        expectedReason: string;
        dropContext?: boolean;
    }> = [
        {
            name: 'permission revoked via authorizeSource',
            mutate: (h, rec) => { h.deniedSessionIds.add(rec.ref.sessionId); },
            expectedStatus: 'blocked',
            expectedReason: 'permission_denied',
        },
        {
            name: 'principal context missing',
            mutate: () => {},
            expectedStatus: 'blocked',
            expectedReason: 'permission_denied',
            dropContext: true,
        },
        {
            name: 'working directory changed',
            mutate: (_h, rec) => { rec.session.cwd = '/other/workspace'; },
            expectedStatus: 'blocked',
            expectedReason: 'workspace_mismatch',
        },
        {
            name: 'source offline',
            mutate: (_h, rec) => { rec.online = false; },
            expectedStatus: 'blocked',
            expectedReason: 'source_offline',
        },
        {
            name: 'session busy',
            mutate: (_h, rec) => { rec.session.status = 'running'; rec.session.activeTurnId = 'turn-live'; },
            expectedStatus: 'blocked',
            expectedReason: 'session_busy',
        },
        {
            name: 'pending approval',
            mutate: (_h, rec) => {
                rec.session.status = 'waiting';
                rec.session.pendingRequests = [{ id: 'req-1', method: 'item/commandExecution/requestApproval', turnId: 't1', itemId: null, params: {} }];
            },
            expectedStatus: 'blocked',
            expectedReason: 'pending_approval',
        },
        {
            name: 'subsequent user activity',
            mutate: (_h, rec) => {
                rec.messages.push({ seq: 3, turn: 2, role: 'user', text: 'I manually continued in terminal' });
            },
            expectedStatus: 'superseded',
            expectedReason: 'user_activity_detected',
        },
        {
            name: 'native session progressed without new user message',
            mutate: (_h, rec) => {
                rec.messages.push({ seq: 3, turn: 1, role: 'assistant', text: 'Background response arrived' });
            },
            expectedStatus: 'superseded',
            expectedReason: 'session_progressed',
        },
        {
            name: 'history epoch changed',
            mutate: (_h, rec) => { rec.epoch = 'epoch-rewritten'; },
            expectedStatus: 'superseded',
            expectedReason: 'history_epoch_changed',
        },
        {
            name: 'quota still exhausted refuses auto account switch',
            mutate: (_h, rec) => {
                rec.session.agent = { provider: 'google', model: 'gemini-4', inputIssue: 'quota_exhausted' };
            },
            expectedStatus: 'blocked',
            expectedReason: 'quota_still_exhausted',
        },
    ];

    for (const scenario of cases) {
        await t.test(scenario.name, async () => {
            const harness = createHarness();
            const ctx = harness.makeContext(scope);
            const ref = makeRef({ nativeId: `conv-${scenario.name.replace(/\W+/g, '-')}` });
            const rec = harness.addSession(ref, {
                messages: [
                    { seq: 1, turn: 1, role: 'user', text: 'Initial task' },
                    { seq: 2, turn: 1, role: 'assistant', text: 'Paused' },
                ],
            });
            let now = 1_000;
            let resolveCtx: HostAppContext | null = ctx;
            const svc = new NativeContinuityService({
                path: ':memory:',
                adapter: harness.adapter,
                resolveContext: () => resolveCtx,
                now: () => now,
            });
            try {
                await svc.arm(ctx, {
                    session: ref,
                    operationId: 'op-arm',
                    mode: 'same-session',
                    resumeAt: 10_000,
                });
                scenario.mutate(harness, rec);
                if (scenario.dropContext) resolveCtx = null;

                now = 10_000;
                const tickRes = await svc.tick();
                assert.equal(tickRes.processed, 1);
                assert.equal(tickRes.outcomes[0]?.status, scenario.expectedStatus);
                assert.equal(tickRes.outcomes[0]?.stopReason, scenario.expectedReason);
                assert.equal(harness.deliveries.length, 0, 'Must never send when pre-flight check fails');
                assert.equal(harness.creations.length, 0, 'Must never auto-create/switch accounts on same-session recovery');
            } finally {
                svc.close();
            }
        });
    }
});

test('indeterminate delivery and mid-dispatch crash never re-dispatch and settle cleanly via read-only receipt reconciliation', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/hhpi-continuity-indet-');
    t.after(() => rm(dir, { recursive: true }));
    const dbPath = join(dir, 'indet.sqlite');

    const harness = createHarness();
    const scope: AppAccountScope = { accountId: 'owner-1', origin: 'https://workspace.example' };
    const ctx = harness.makeContext(scope);
    const ref = makeRef({ nativeId: 'conv-indet' });
    harness.addSession(ref, {
        messages: [{ seq: 1, turn: 1, role: 'user', text: 'Start task' }],
    });

    harness.setCustomDeliver(req => ({
        operationId: req.operationId,
        sessionId: req.session.sessionId,
        status: 'indeterminate',
        message: 'Connection reset before ack',
    }));

    let now = 1_000;
    const svc = new NativeContinuityService({
        path: dbPath,
        adapter: harness.adapter,
        resolveContext: () => ctx,
        now: () => now,
    });

    const armed = await svc.arm(ctx, {
        session: ref,
        operationId: 'op-indet',
        mode: 'same-session',
        resumeAt: 5_000,
    });

    now = 5_000;
    await svc.tick();
    assert.equal(harness.deliveries.length, 1);

    const statusIndet = await svc.status(ctx, { session: ref });
    assert.equal(statusIndet.recovery?.status, 'indeterminate');
    assert.equal(statusIndet.recovery?.stopReason, 'delivery_indeterminate');

    // Subsequent tick must NOT re-send while receipt is still indeterminate.
    now = 10_000;
    await svc.tick();
    assert.equal(harness.deliveries.length, 1);

    // Arming another plan while indeterminate is blocked until resolved/cancelled.
    await assert.rejects(svc.arm(ctx, {
        session: ref,
        operationId: 'op-new-while-indet',
        mode: 'same-session',
        resumeAt: 20_000,
    }), err => err instanceof NativeContinuityError && err.code === 'CONFLICT');

    // Native engine durable receipt later confirms accepted -> tick settles read-only to completed.
    harness.receipts.set(`${ref.sessionId}\0${armed.plan.deliverOperationId}`, {
        operationId: armed.plan.deliverOperationId,
        sessionId: ref.sessionId,
        status: 'accepted',
        message: 'confirmed',
        observed: { epoch: 'epoch-1', seq: 2 },
    });
    now = 12_000;
    const settledTick = await svc.tick();
    assert.equal(settledTick.outcomes[0]?.kind, 'reconcile_recovery');
    assert.equal(settledTick.outcomes[0]?.status, 'completed');
    assert.equal(harness.deliveries.length, 1, 'Reconciliation must never re-send');

    // Simulate process crash while a plan row is in 'dispatching' from a dead instance.
    const crashArm = await svc.arm(ctx, {
        session: ref,
        operationId: 'op-crash',
        mode: 'same-session',
        resumeAt: 20_000,
    });
    svc.close();

    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare("UPDATE native_recovery_plans SET status = 'dispatching', run_instance_id = 'dead-instance' WHERE id = ?").run(crashArm.plan.id);
    rawDb.close();

    const svcAfterCrash = new NativeContinuityService({
        path: dbPath,
        adapter: harness.adapter,
        resolveContext: () => ctx,
        now: () => 25_000,
    });
    t.after(() => svcAfterCrash.close());

    await svcAfterCrash.tick();
    const afterCrashStatus = await svcAfterCrash.status(ctx, { session: ref });
    assert.equal(afterCrashStatus.recovery?.status, 'indeterminate');
    assert.equal(afterCrashStatus.recovery?.stopReason, 'process_interrupted');
    assert.equal(harness.deliveries.length, 1, 'Orphaned dispatching row must never be blindly re-sent');
});

test('explicit relay recovery creates same-workspace native session without changing default account and links bidirectionally', async t => {
    const harness = createHarness();
    const scope: AppAccountScope = { accountId: 'owner-1', origin: 'https://workspace.example' };
    const ctx = harness.makeContext(scope);
    const originRef = makeRef({ engine: 'antigravity', sourceId: 'agy-main', nativeId: 'conv-origin' });
    harness.addSession(originRef, {
        sessionOverrides: {
            cwd: '/mnt/cache/src/hapi-dsh',
            agent: { provider: 'google', model: 'gemini-4', inputIssue: 'quota_exhausted' },
        },
        messages: [
            { seq: 1, turn: 1, role: 'user', text: 'Refactor module X. Must keep public API stable.' },
            { seq: 2, turn: 1, role: 'assistant', text: 'Completed step 1 before hitting quota.' },
        ],
    });

    let now = 1_000;
    const svc = new NativeContinuityService({
        path: ':memory:',
        adapter: harness.adapter,
        resolveContext: () => ctx,
        now: () => now,
    });
    t.after(() => svc.close());

    const target: ContinuityTargetSpec = {
        hostId: 'local',
        sourceId: 'codex-native',
        engine: 'codex',
        model: 'gpt-6.2-sol',
        account: 'secondary-work-profile',
    };
    const armed = await svc.arm(ctx, {
        session: originRef,
        operationId: 'relay-arm-1',
        mode: 'relay',
        resumeAt: 5_000,
        target,
        note: 'Continue step 2 and run unit tests.',
    });
    assert.equal(armed.plan.mode, 'relay');

    now = 5_000;
    const tickRes = await svc.tick();
    assert.equal(tickRes.outcomes[0]?.status, 'completed');
    assert.equal(harness.creations.length, 1);
    assert.equal(harness.creations[0]!.account, 'secondary-work-profile');
    assert.equal(harness.creations[0]!.model, 'gpt-6.2-sol');
    assert.equal(harness.creations[0]!.cwd, '/mnt/cache/src/hapi-dsh');
    assert.equal(harness.getDefaultAccount(), 'default-owner-account', 'Default account must remain unchanged');

    const originStatus = await svc.status(ctx, { session: originRef });
    assert.equal(originStatus.recovery?.status, 'completed');
    assert.equal(originStatus.outgoingHandoffs.length, 1);
    const link = originStatus.outgoingHandoffs[0]!;
    assert.equal(link.status, 'active');
    assert.equal(link.recoveryPlanId, armed.plan.id);

    const childStatus = await svc.status(ctx, { session: link.target });
    assert.equal(childStatus.incomingHandoffs.length, 1);
    assert.equal(childStatus.incomingHandoffs[0]!.source.sessionId, originRef.sessionId);
});

test('handoff enforces same host & workspace, handles Windows paths, never marks undelivered as success, and supports incremental returnProgress', async t => {
    const harness = createHarness();
    const scope: AppAccountScope = { accountId: 'owner-1', origin: 'https://workspace.example' };
    const ctx = harness.makeContext(scope);

    const originRef = makeRef({
        hostId: 'win-host-1',
        machineId: 'machine-1',
        sourceId: 'win-agy',
        engine: 'antigravity',
        nativeId: 'win-conv-1',
    });
    harness.addSession(originRef, {
        sessionOverrides: { cwd: 'C:\\Work\\ProjectA\\' },
        pathStyle: 'win32',
        messages: [
            { seq: 1, turn: 1, role: 'user', text: 'Build Windows installer. Must preserve S4U task.' },
            { seq: 2, turn: 1, role: 'assistant', text: 'Drafted PowerShell script.' },
        ],
    });

    let now = 10_000;
    const svc = new NativeContinuityService({
        path: ':memory:',
        adapter: harness.adapter,
        resolveContext: () => ctx,
        now: () => now,
    });
    t.after(() => svc.close());

    // Cross-host handoff rejected at schema boundary.
    await assert.rejects(svc.handoff(ctx, {
        source: originRef,
        target: { hostId: 'local', sourceId: 'codex-native' },
        operationId: 'ho-cross-host',
    }));

    // Mismatched workspace cwd from created target session must reject BEFORE delivering any context!
    harness.setCustomCreate(req => {
        const badRef = makeRef({
            hostId: req.hostId,
            machineId: 'machine-1',
            sourceId: req.sourceId,
            engine: 'codex',
            nativeId: 'bad-cwd-thread',
        });
        return {
            status: 'accepted',
            message: 'created',
            session: makeSourceSession(badRef, { cwd: 'C:\\Work\\OtherProject' }),
            hostId: req.hostId,
        };
    });
    await assert.rejects(svc.handoff(ctx, {
        source: originRef,
        target: { hostId: 'win-host-1', sourceId: 'win-codex', engine: 'codex' },
        operationId: 'ho-bad-cwd',
    }), err => err instanceof NativeContinuityError && err.code === 'WORKSPACE_MISMATCH');
    assert.equal(harness.deliveries.length, 0, 'Must never deliver context to a mismatched workspace');

    // Rejected delivery must NEVER mark link active or delivered.
    harness.setCustomCreate(req => {
        const ref = makeRef({
            hostId: req.hostId,
            machineId: 'machine-1',
            sourceId: req.sourceId,
            engine: 'codex',
            nativeId: 'failed-delivery-thread',
        });
        const rec = harness.addSession(ref, {
            sessionOverrides: { cwd: 'c:/work/projecta' }, // Different case/slash, same Windows workspace!
            pathStyle: 'win32',
        });
        return { status: 'accepted', message: 'created', session: rec.session, hostId: req.hostId };
    });
    harness.setCustomDeliver(req => ({
        operationId: req.operationId,
        sessionId: req.session.sessionId,
        status: 'rejected',
        message: 'Target rejected write',
        retryable: true,
    }));

    const failedHandoff = await svc.handoff(ctx, {
        source: originRef,
        target: { hostId: 'win-host-1', sourceId: 'win-codex', engine: 'codex' },
        operationId: 'ho-fail-deliver',
    });
    assert.equal(failedHandoff.status, 'failed');
    assert.equal(failedHandoff.delivered, false);
    assert.equal(failedHandoff.link?.status, 'failed');
    assert.equal(failedHandoff.link?.sourceDeliveredCursor, null);

    // Cannot returnProgress on a failed (non-active) link.
    const blockedReturn = await svc.returnProgress(ctx, {
        linkId: failedHandoff.link!.id,
        operationId: 'ret-on-failed',
    });
    assert.equal(blockedReturn.status, 'blocked');
    assert.equal(blockedReturn.stopReason, 'link_not_active');

    // Now perform a successful handoff with normalized Windows path match.
    harness.setCustomCreate(null);
    harness.setCustomDeliver(null);
    const okHandoff = await svc.handoff(ctx, {
        source: originRef,
        target: { hostId: 'win-host-1', sourceId: 'win-codex', engine: 'codex', model: 'gpt-6.2-sol', account: 'win-alt' },
        operationId: 'ho-ok-1',
        goal: 'Finish signing step',
    });
    assert.equal(okHandoff.status, 'delivered');
    assert.equal(okHandoff.delivered, true);
    assert.equal(okHandoff.link?.status, 'active');
    assert.equal(okHandoff.link?.sourceDeliveredCursor?.seq, 2);
    assert.equal(okHandoff.link?.targetReturnedCursor?.seq, 0);

    // Idempotent retry returns the same active link without creating another session or sending again.
    const creationsBeforeRetry = harness.creations.length;
    const deliveriesBeforeRetry = harness.deliveries.length;
    const retried = await svc.handoff(ctx, {
        source: originRef,
        target: { hostId: 'win-host-1', sourceId: 'win-codex', engine: 'codex', model: 'gpt-6.2-sol', account: 'win-alt' },
        operationId: 'ho-ok-1',
        goal: 'Finish signing step',
    });
    assert.equal(retried.reused, true);
    assert.equal(retried.link?.id, okHandoff.link?.id);
    assert.equal(harness.creations.length, creationsBeforeRetry);
    assert.equal(harness.deliveries.length, deliveriesBeforeRetry);

    const linkId = okHandoff.link!.id;
    const childRecord = harness.sessions.get(okHandoff.link!.target.sessionId)!;

    const originalCwd = childRecord.session.cwd;
    childRecord.session.cwd = 'C:/OtherProject';
    const changed = await svc.returnProgress(ctx, { linkId, operationId: 'ret-moved' });
    assert.equal(changed.stopReason, 'workspace_mismatch');
    assert.equal(harness.deliveries.length, deliveriesBeforeRetry);
    childRecord.session.cwd = originalCwd;

    // No new messages yet in child -> no_new_progress, zero deliveries.
    const emptyRet = await svc.returnProgress(ctx, { linkId, operationId: 'ret-empty' });
    assert.equal(emptyRet.status, 'no_new_progress');
    assert.equal(emptyRet.delivered, false);
    assert.equal(harness.deliveries.length, deliveriesBeforeRetry);

    // Child completes first milestone (seq 1, 2).
    childRecord.messages.push(
        { seq: 1, turn: 1, role: 'assistant', text: 'Milestone 1: verified S4U signing.' },
        { seq: 2, turn: 1, role: 'tool_outcome', toolName: 'powershell', outcome: 'ok', text: 'Sign check passed' },
    );
    const ret1 = await svc.returnProgress(ctx, {
        linkId,
        fromSession: okHandoff.link!.target,
        operationId: 'ret-1',
        note: 'Milestone 1 complete',
    });
    assert.equal(ret1.status, 'delivered');
    assert.equal(ret1.delivered, true);
    assert.equal(ret1.link.returnCount, 1);
    assert.equal(ret1.link.targetReturnedCursor?.seq, 2);
    const deliveredText1 = harness.deliveries[harness.deliveries.length - 1]!.text;
    assert.ok(deliveredText1.includes('Milestone 1: verified S4U signing.'));
    assert.ok(!deliveredText1.includes('Drafted PowerShell script.'), 'Must not echo origin history back');

    // Child completes second milestone (seq 3), but delivery is indeterminate -> cursor MUST NOT advance!
    childRecord.messages.push({ seq: 3, turn: 2, role: 'assistant', text: 'Milestone 2: packaged release.' });
    harness.setCustomDeliver(req => ({
        operationId: req.operationId,
        sessionId: req.session.sessionId,
        status: 'indeterminate',
        message: 'Timeout waiting for origin ack',
    }));
    const ret2Indet = await svc.returnProgress(ctx, { linkId, operationId: 'ret-2' });
    assert.equal(ret2Indet.status, 'indeterminate');
    assert.equal(ret2Indet.delivered, false);
    assert.equal(ret2Indet.link.returnCount, 1, 'returnCount must not increment on indeterminate delivery');
    assert.equal(ret2Indet.link.targetReturnedCursor?.seq, 2, 'Cursor must not advance on indeterminate delivery');

    // Overlapping new returnProgress while ret-2 is indeterminate is blocked!
    const retOverlap = await svc.returnProgress(ctx, { linkId, operationId: 'ret-3-overlap' });
    assert.equal(retOverlap.status, 'blocked');
    assert.equal(retOverlap.stopReason, 'delivery_indeterminate');

    // Read-only receipt later confirms ret-2 accepted -> tick advances cursor to seq 3!
    harness.receipts.set(`${originRef.sessionId}\0${ret2Indet.delivery!.deliverOperationId}`, {
        operationId: ret2Indet.delivery!.deliverOperationId,
        sessionId: originRef.sessionId,
        status: 'accepted',
        message: 'confirmed',
    });
    now += 5_000;
    const reconcileTick = await svc.tick();
    assert.equal(reconcileTick.outcomes[0]?.kind, 'reconcile_return');
    assert.equal(reconcileTick.outcomes[0]?.status, 'delivered');

    const statusAfterReconcile = await svc.status(ctx, { session: originRef });
    const updatedLink = statusAfterReconcile.outgoingHandoffs.find(item => item.id === linkId)!;
    assert.equal(updatedLink.returnCount, 2);
    assert.equal(updatedLink.targetReturnedCursor?.seq, 3);
    assert.equal(updatedLink.pendingReturnDelivery, null);

    // Child completes milestone 3 (seq 4) -> next return sends ONLY seq 4!
    harness.setCustomDeliver(null);
    childRecord.messages.push({ seq: 4, turn: 3, role: 'assistant', text: 'Milestone 3: final checksum verified.' });
    const ret3 = await svc.returnProgress(ctx, { linkId, operationId: 'ret-4' });
    assert.equal(ret3.status, 'delivered');
    const deliveredText3 = harness.deliveries[harness.deliveries.length - 1]!.text;
    assert.ok(deliveredText3.includes('Milestone 3: final checksum verified.'));
    assert.ok(!deliveredText3.includes('Milestone 1: verified S4U signing.'));
    assert.ok(!deliveredText3.includes('Milestone 2: packaged release.'));
    assert.equal(ret3.link.targetReturnedCursor?.seq, 4);
    assert.equal(ret3.link.returnCount, 3);

    // Epoch rewrite in child blocks incremental return safely instead of sending duplicates.
    childRecord.epoch = 'ep-rewritten';
    const retEpoch = await svc.returnProgress(ctx, { linkId, operationId: 'ret-5-epoch' });
    assert.equal(retEpoch.status, 'blocked');
    assert.equal(retEpoch.stopReason, 'history_epoch_changed');
});

test('an immediate reply is still returnable when the initial send has no observed sequence', async t => {
    const h = createHarness();
    const ctx = h.makeContext({ accountId: 'owner', origin: 'https://workspace.example' });
    const svc = new NativeContinuityService({ adapter: h.adapter, path: ':memory:' });
    t.after(() => svc.close());
    const source = makeRef({ nativeId: 'origin' });
    h.addSession(source, { messages: [{ seq: 1, role: 'user', text: 'original task' }] });
    h.setCustomDeliver(req => {
        const target = h.sessions.get(req.session.sessionId)!;
        target.messages.push({ seq: 0, role: 'user', text: req.text },
            { seq: 1, role: 'assistant', text: 'fast answer' });
        return { operationId: req.operationId, sessionId: req.session.sessionId, status: 'accepted', message: 'sent' };
    });
    const { link } = await svc.handoff(ctx, { source, target: { hostId: 'local', sourceId: 'codex' }, operationId: 'fast' });
    assert.ok(link);
    h.setCustomDeliver(null);
    const returned = await svc.returnProgress(ctx, { linkId: link.id, operationId: 'back' });
    assert.equal(returned.status, 'delivered');
    assert.match(h.deliveries[1]!.text, /fast answer/);
    assert.doesNotMatch(h.deliveries[1]!.text, /original task/);
    const next = await svc.returnProgress(ctx, { linkId: link.id, operationId: 'later' });
    assert.equal(next.status, 'no_new_progress');
});

test('manual handoff supersedes an armed resume even if the timer fires during delivery', async t => {
    const h = createHarness();
    const ctx = h.makeContext({ accountId: 'owner', origin: 'https://workspace.example' });
    let now = 1000;
    const svc = new NativeContinuityService({ adapter: h.adapter, path: ':memory:', now: () => now, resolveContext: () => ctx });
    t.after(() => svc.close());
    const source = makeRef({ nativeId: 'limited' });
    h.addSession(source, { messages: [{ seq: 1, role: 'user', text: 'task' }] });
    await svc.arm(ctx, { session: source, mode: 'same-session', operationId: 'reserve', resumeAt: 2000 });
    h.setCustomDeliver(async req => {
        if (req.session.sessionId !== source.sessionId) {
            now = 2001;
            await svc.tick();
        }
        return { operationId: req.operationId, sessionId: req.session.sessionId, status: 'accepted', message: 'sent' };
    });
    const result = await svc.handoff(ctx, { source, target: { hostId: 'local', sourceId: 'codex' }, operationId: 'now' });
    assert.ok(result.delivered);
    await svc.tick();
    assert.equal(h.deliveries.length, 1);
    assert.equal((await svc.status(ctx, {session: source})).recovery?.status, 'superseded');
});

test('scheduled message survives restart, preserves exact text, fences replay and requires no quota reset', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/hhpi-native-schedule-');
    t.after(() => rm(dir, { recursive: true }));
    const h = createHarness();
    const context = h.makeContext({ accountId: 'owner', origin: 'https://workspace.example' });
    const session = makeRef({ nativeId: 'scheduled-test' });
    h.addSession(session, { messages: [{ seq: 1, turn: 1, role: 'user', text: 'initial' }] });
    let now = 1000;
    const make = () => new NativeContinuityService({ path: join(dir, 'schedule.sqlite'), adapter: h.adapter, resolveContext: () => context, now: () => now });
    const service = make();
    const request = { session, operationId: 'scheduled-1', mode: 'scheduled-message' as const, resumeAt: 3000, message: '查看进度\n  保持缩进。' };
    await assert.rejects(service.arm(context, { ...request, message: '   ' }));
    await assert.rejects(service.arm(context, { ...request, resumeAt: 999 }));
    const armed = await service.arm(context, request);
    assert.equal((await service.arm(context, request)).reused, true);
    await assert.rejects(service.arm(context, { ...request, message: 'different' }));
    service.close();
    const restored = make();
    t.after(() => restored.close());
    assert.equal((await restored.tick()).processed, 0);
    now = 3000;
    await Promise.all([restored.tick(), restored.tick()]);
    assert.equal(h.deliveries.length, 1);
    assert.equal(h.deliveries[0]!.text, request.message);
    assert.equal(h.deliveries[0]!.operationId, armed.plan.deliverOperationId);
    const next = await restored.arm(context, { ...request, resumeAt: 5000, operationId: 'scheduled-2' });
    await restored.cancel(context, { session, planId: next.plan.id });
    now = 6000;
    await restored.tick();
    assert.equal(h.deliveries.length, 1);
});
