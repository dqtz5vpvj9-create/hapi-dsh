/** Real Cordis + Typert Gateway + RemoteAccess + SourceGateway integration; native engines are synthetic SourceAdapter fixtures. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { Context } from '@deepseek-ai/cordis';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access';
import Gateway from '@deepseek-ai/dsh-api-gateway';
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection';
import type { PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol';
import { OperationLedger } from '../src/remote/operation-ledger.ts';
import { SourceGateway } from '../src/remote/gateway.ts';
import { installSources, registerSourceContract } from '../src/remote/service.ts';
import {
    sourceSessionId,
    type SourceAdapter,
    type SourceCreateRequest,
    type SourceEntry,
    type SourceOperation,
    type SourcePage,
    type SourceReadRequest,
    type SourceSession,
} from '../src/remote/protocol.ts';
import type { CodexCall, CodexCallResult, CodexCapabilities } from '../src/remote/codex-access.ts';
import { HAPI_DSH_REMOTE } from '../src/shared/client-remote.ts';
import {
    installNativeContinuity,
    parseNativeQuotaResponse,
} from '../src/workspace/native-continuity-host.ts';
import type { ContinuityOptionsResponse } from '../src/workspace/native-continuity-api.ts';
import type {
    ContinuityArmResponse,
    ContinuityHandoffResponse,
    ContinuityReturnProgressResponse,
    ContinuityStatusResponse,
    NativeSessionRef,
} from '../src/workspace/native-continuity-types.ts';

interface SyntheticThread {
    session: SourceSession;
    epoch: string;
    entries: SourceEntry[];
}

function makeUserEntry(seq: number, text: string, time = 1000 + seq): SourceEntry {
    return {
        type: 'event',
        event: {
            seq,
            type: 'user/message',
            time,
            data: {
                id: `u-${seq}`,
                role: 'user',
                source: { kind: 'user' },
                content: [{ type: 'text', text }],
            },
        } as unknown as SourceEntry['event'],
    };
}

function makeAssistantEntry(seq: number, turn: number, text: string, time = 1000 + seq): SourceEntry {
    return {
        type: 'event',
        event: {
            seq,
            type: 'assistant/message',
            time,
            data: {
                turn,
                step: 1,
                stream: [],
                message: {
                    id: `a-${seq}`,
                    role: 'assistant',
                    source: { kind: 'model', provider: 'synthetic', model: 'gemini-4' },
                    content: [{ type: 'text', text }],
                },
            },
        } as unknown as SourceEntry['event'],
    };
}

function makeSyntheticAdapter(options: {
    id: string;
    machineId: string;
    engine: string;
    capabilities: CodexCapabilities;
    onNativeCall: (call: CodexCall) => CodexCallResult | Promise<CodexCallResult>;
}) {
    const threads = new Map<string, SyntheticThread>();
    const readRequests: SourceReadRequest[] = [];
    const operateRequests: SourceOperation[] = [];
    const createRequests: SourceCreateRequest[] = [];
    const nativeCalls: CodexCall[] = [];
    let nextCreated = 0;

    const addThread = (
        nativeId: string,
        opts: {
            cwd: string;
            epoch?: string;
            entries?: SourceEntry[];
            overrides?: Partial<SourceSession>;
        },
    ): NativeSessionRef => {
        const identity = { machineId: options.machineId, sourceId: options.id, engine: options.engine, nativeId };
        const id = sourceSessionId(identity);
        const session: SourceSession = {
            id,
            ...identity,
            title: `Synthetic ${nativeId}`,
            cwd: opts.cwd,
            updatedAt: 2_000,
            status: 'idle',
            activeTurnId: null,
            connection: { state: 'online', observedAt: 2_000 },
            capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
            pendingRequests: [],
            ...opts.overrides,
        };
        threads.set(id, {
            session,
            epoch: opts.epoch ?? 'ep-1',
            entries: [...(opts.entries ?? [])],
        });
        return { kind: 'hhpi', hostId: 'local', sessionId: id, identity };
    };

    const adapter: SourceAdapter = {
        id: options.id,
        machineId: options.machineId,
        engine: options.engine,
        nativeAccess: {
            async capabilities() {
                return options.capabilities;
            },
            async call(request) {
                nativeCalls.push(request);
                return options.onNativeCall(request);
            },
            async reply() {
                return { status: 'rejected', message: 'unused' };
            },
            readEvents() {
                return { generation: 1, cursor: 0, reset: false, events: [], pending: [] };
            },
        },
        async list() {
            return [...threads.values()].map(t => ({ ...t.session }));
        },
        async resolve(sessionId) {
            const found = threads.get(sessionId);
            if (!found) throw new Error('Session unavailable');
            return { ...found.session };
        },
        async read(request): Promise<SourcePage> {
            readRequests.push(request);
            const found = threads.get(request.sessionId);
            if (!found) throw new Error('Session unavailable');
            if (request.epoch && request.epoch !== found.epoch) {
                const err = Object.assign(new Error('Stale epoch'), { code: 'STALE_VERSION', name: 'SourceError' });
                throw err;
            }
            const limit = request.limit ?? 50;
            const all = found.entries;
            let slice: SourceEntry[];
            if (request.after !== undefined) {
                slice = all.filter(e => Number(e.event.seq) > request.after!).slice(0, limit);
            } else if (request.around !== undefined) {
                const idx = Math.max(0, all.findIndex(e => Number(e.event.seq) >= request.around!));
                slice = all.slice(idx, idx + limit);
            } else {
                slice = all.slice(-limit);
            }
            const firstSeq = slice.length ? Number(slice[0]!.event.seq) : null;
            const lastSeq = slice.length ? Number(slice[slice.length - 1]!.event.seq) : null;
            const firstAllSeq = all.length ? Number(all[0]!.event.seq) : null;
            const lastAllSeq = all.length ? Number(all[all.length - 1]!.event.seq) : null;
            const turns = all
                .filter(e => e.event.type === 'user/message')
                .map((e, idx) => ({ turn: idx + 1, anchorSeq: Number(e.event.seq), title: `Turn ${idx + 1}`, toolCount: 0, time: e.event.time }));
            return {
                session: { ...found.session },
                epoch: found.epoch,
                version: all.length,
                entries: slice,
                before: firstSeq,
                after: lastSeq,
                hasBefore: firstSeq !== null && firstAllSeq !== null && firstSeq > firstAllSeq,
                hasAfter: lastSeq !== null && lastAllSeq !== null && lastSeq < lastAllSeq,
                context: [],
                turns,
            };
        },
        async *changes() {},
        async operate(request) {
            operateRequests.push(request);
            const found = threads.get(request.sessionId);
            if (!found) return { operationId: request.operationId, sessionId: request.sessionId, status: 'rejected', message: 'Missing session' };
            const nextSeq = found.entries.length ? Number(found.entries[found.entries.length - 1]!.event.seq) + 1 : 0;
            found.entries.push(makeUserEntry(nextSeq, request.text ?? ''));
            return {
                operationId: request.operationId,
                sessionId: request.sessionId,
                status: 'accepted',
                message: 'accepted',
                observed: { epoch: found.epoch, seq: nextSeq },
            };
        },
        async create(request) {
            createRequests.push(request);
            nextCreated += 1;
            const ref = addThread(`created-${nextCreated}`, {
                cwd: request.cwd ?? '/mnt/cache/src/hapi-dsh',
                epoch: `ep-created-${nextCreated}`,
                entries: [],
            });
            return {
                sourceId: options.id,
                operationId: request.operationId,
                status: 'accepted',
                message: 'created',
                session: { ...threads.get(ref.sessionId)!.session },
            };
        },
        dispose() {},
    };

    return { adapter, threads, readRequests, operateRequests, createRequests, nativeCalls, addThread };
}

function makePeer(principal: Principal): PeerScope {
    const controller = new AbortController();
    return { principal, signal: controller.signal } as unknown as PeerScope;
}

test('client-remote exposes nativeContinuity descriptors and installSources wires nativeContinuity cleanly', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/hhpi-continuity-install-');
    const ctx = new Context();
    await ctx.plugin(TypertRegistry);
    new RemoteAccess(ctx);
    const gateway = installSources(ctx, [], dir);
    registerSourceContract(ctx);
    t.after(async () => {
        await ctx.fiber.dispose();
        await rm(dir, { recursive: true });
    });

    assert.ok(gateway instanceof SourceGateway);
    assert.ok(ctx.get('nativeContinuity'));
    const methods = HAPI_DSH_REMOTE.descriptors
        .filter(d => d.namespace === 'nativeContinuity')
        .map(d => d.method)
        .sort();
    assert.deepEqual(methods, ['arm', 'cancel', 'handoff', 'options', 'returnProgress', 'status']);
});

test('non-owner principals, cross-host routes, and denied resources are strictly rejected via remoteAccess.decide', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/hhpi-continuity-auth-');
    const ctx = new Context();
    await ctx.plugin(TypertRegistry);
    const remoteAccess = new RemoteAccess(ctx);
    const gateway = new Gateway(ctx, Gateway.Config({}));
    const connection = new HostConnectionService(ctx, [], {} as ConstructorParameters<typeof HostConnectionService>[2]);

    const src = makeSyntheticAdapter({
        id: 'agy-src',
        machineId: 'machine-a',
        engine: 'antigravity',
        capabilities: { protocolVersion: '1', runtime: 'synthetic', methods: { 'account/usage/read': 'read' }, unavailable: {} },
        onNativeCall: () => ({ status: 'accepted', message: 'ok', result: {} }),
    });
    const sessionRef = src.addThread('conv-auth-1', {
        cwd: '/mnt/cache/src/hapi-dsh',
        entries: [makeUserEntry(1, 'Initial task')],
    });
    const sourceGateway = new SourceGateway([src.adapter]);
    installNativeContinuity(ctx, sourceGateway, dir, { tickIntervalMs: 0 });
    registerSourceContract(ctx);

    t.after(async () => {
        await sourceGateway.dispose();
        await ctx.fiber.dispose();
        await rm(dir, { recursive: true });
    });

    const invoke = <T>(peer: PeerScope, method: string, request: unknown): Promise<T> =>
        gateway.invoke({ peer, namespace: 'nativeContinuity', method, args: { request } }) as Promise<T>;

    // Non-owner peer is strictly rejected on every endpoint.
    const guestPeer = makePeer({ kind: 'client', id: 'guest-1' } as unknown as Principal);
    await assert.rejects(invoke(guestPeer, 'status', { session: sessionRef }), /denied|owner/i);
    await assert.rejects(invoke(guestPeer, 'options', { session: sessionRef }), /denied|owner/i);
    await assert.rejects(invoke(guestPeer, 'arm', {
        session: sessionRef,
        operationId: 'arm-guest',
        mode: 'same-session',
        resumeAt: 99_999,
    }), /denied|owner/i);
    assert.equal(src.readRequests.length, 0);
    assert.equal(src.nativeCalls.length, 0);

    // Cross-host route (hostId !== 'local') is rejected even for owner.
    const foreignRef: NativeSessionRef = { ...sessionRef, hostId: 'remote-win-1' };
    await assert.rejects(invoke(connection.browserPeer, 'status', { session: foreignRef }), /local|denied/i);

    // Explicit per-resource remoteAccess.decide denial blocks target source creation.
    const origDecide = remoteAccess.decide.bind(remoteAccess);
    remoteAccess.decide = ((query: Parameters<typeof origDecide>[0]) => {
        if (query.action === 'hhpi/create' && query.resources?.some(r => r.kind === 'hhpiSource' && r.id === 'agy-src')) {
            return { kind: 'deny', reason: 'no-allow' } as ReturnType<typeof origDecide>;
        }
        return origDecide(query);
    }) as typeof remoteAccess.decide;

    await assert.rejects(invoke(connection.browserPeer, 'handoff', {
        source: sessionRef,
        target: { hostId: 'local', sourceId: 'agy-src' },
        operationId: 'ho-denied',
    }), /denied/i);
    assert.equal(src.createRequests.length, 0);
});

// Drop the reply only after the real source ledger has committed the acknowledgement.
function useDurableReceipts(adapter: SourceAdapter, directory: string, loseAck: boolean) {
    const ledger = new OperationLedger(directory);
    const dispatch = adapter.operate.bind(adapter);
    adapter.operate = async request => {
        const result = await ledger.run(request, () => dispatch(request));
        if (loseAck) throw new Error('Dropped reply after source commit');
        return result;
    };
    adapter.receiptById = request => ledger.lookupById(request, async () => undefined);
}

for (const loseAck of [false, true]) test(loseAck ? 'host restarts with an uncertain recovery and settles from the source ledger without a second send' : 'quota options run only on explicit refreshQuota, pick latest exhausted bucket for active model, clear stale AGY inputIssue after recovery across restart, and stop on account/model drift', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/hhpi-continuity-quota-');
    t.after(() => rm(dir, { recursive: true }));

    let quotaMode: 'exhausted' | 'unknown_reset' | 'recovered' | 'account_changed' = 'exhausted';
    const resetWindowA = 1_800_000_060_000;
    const resetWindowB = 1_800_000_120_000;
    const otherModelReset = 1_800_000_999_000;

    const buildEnv = async (clock: () => number) => {
        const ctx = new Context();
        await ctx.plugin(TypertRegistry);
        new RemoteAccess(ctx);
        const gateway = new Gateway(ctx, Gateway.Config({}));
        const connection = new HostConnectionService(ctx, [], {} as ConstructorParameters<typeof HostConnectionService>[2]);

        const agy = makeSyntheticAdapter({
            id: 'agy-main',
            machineId: 'machine-1',
            engine: 'antigravity',
            capabilities: {
                protocolVersion: '1',
                runtime: 'synthetic',
                methods: {
                    'account/usage/read': 'read',
                    'account/list': 'read',
                    'model/list': 'read',
                    'thread/settings/update': 'write',
                },
                unavailable: {},
            },
            onNativeCall(call) {
                if (call.method === 'account/usage/read') {
                    if (quotaMode === 'unknown_reset') {
                        return {
                            status: 'accepted',
                            message: 'ok',
                            result: {
                                account: 'acct-primary',
                                buckets: [{ modelId: 'gemini-4', remainingFraction: 0 }],
                            },
                        };
                    }
                    if (quotaMode === 'exhausted') {
                        return {
                            status: 'accepted',
                            message: 'ok',
                            result: {
                                account: 'acct-primary',
                                buckets: [
                                    { modelId: 'gemini-4', remainingFraction: 0, resetTime: new Date(resetWindowA).toISOString() },
                                    { modelId: 'gemini-4', remainingFraction: 0, resetTime: new Date(resetWindowB).toISOString() },
                                    { modelId: 'gemini-4', remainingFraction: 0.5, resetTime: new Date(otherModelReset).toISOString() },
                                    { modelId: 'claude-4', remainingFraction: 0, resetTime: new Date(otherModelReset).toISOString() },
                                ],
                            },
                        };
                    }
                    if (quotaMode === 'account_changed') {
                        return {
                            status: 'accepted',
                            message: 'ok',
                            result: {
                                account: 'acct-different',
                                buckets: [{ modelId: 'gemini-4', remainingFraction: 1 }],
                            },
                        };
                    }
                    return {
                        status: 'accepted',
                        message: 'ok',
                        result: {
                            account: 'acct-primary',
                            buckets: [{ modelId: 'gemini-4', remainingFraction: 0.9 }],
                        },
                    };
                }
                if (call.method === 'account/list') {
                    return { status: 'accepted', message: 'ok', result: { accounts: [{ id: 'acct-primary', isDefault: true }, { id: 'acct-work-2' }] } };
                }
                if (call.method === 'model/list') {
                    return { status: 'accepted', message: 'ok', result: { models: [{ id: 'gemini-4', label: 'Gemini 4' }] } };
                }
                return { status: 'rejected', message: 'unsupported' };
            },
        });

        // Stale AGY inputIssue stays on session metadata from the prior turn.
        const sessionRef = agy.addThread('conv-agy-1', {
            cwd: '/mnt/cache/src/hapi-dsh',
            entries: [
                makeUserEntry(1, 'Run full verification.'),
                makeAssistantEntry(2, 1, 'Paused due to quota exhaustion.'),
            ],
            overrides: {
                agent: { provider: 'google', model: 'gemini-4', inputIssue: 'quota_exhausted' },
            },
        });

        useDurableReceipts(agy.adapter, dir + '/receipts', loseAck);
        const sourceGateway = new SourceGateway([agy.adapter]);
        const host = installNativeContinuity(ctx, sourceGateway, dir, { tickIntervalMs: 0, now: clock });
        registerSourceContract(ctx);
        const invoke = <T>(method: string, request: unknown): Promise<T> =>
            gateway.invoke({ peer: connection.browserPeer, namespace: 'nativeContinuity', method, args: { request } }) as Promise<T>;

        return {
            ctx, agy, sessionRef, sourceGateway, host, invoke,
            dispose: async () => {
                await sourceGateway.dispose();
                await ctx.fiber.dispose();
            },
        };
    };

    let now = resetWindowA - 30_000;
    const env1 = await buildEnv(() => now);
    t.after(() => env1.dispose());

    // status() and default options() do NOT run usage CLI or read history.
    await env1.invoke<ContinuityStatusResponse>('status', { session: env1.sessionRef });
    const quietOpts = await env1.invoke<ContinuityOptionsResponse>('options', { session: env1.sessionRef, includeTargets: false });
    assert.equal(quietOpts.quota, null);
    assert.equal(quietOpts.capabilities.canResumeSameSession, true);
    const original = env1.agy.threads.get(env1.sessionRef.sessionId)!.session;
    for (const enabled of [false, true]) {
        original.capabilities.send = enabled;
        const next = await env1.invoke<ContinuityOptionsResponse>('options', { session: env1.sessionRef, includeTargets: false });
        assert.equal(next.capabilities.canResumeSameSession, enabled);
    }
    assert.equal(quietOpts.capabilities.canQueryQuota, true);
    assert.equal(env1.agy.nativeCalls.filter(c => c.method === 'account/usage/read').length, 0);
    assert.equal(env1.agy.readRequests.length, 0);

    // Explicit refreshQuota queries account/usage/read with threadId and returns latest exhausted window for gemini-4.
    const liveOpts = await env1.invoke<ContinuityOptionsResponse>('options', { session: env1.sessionRef, refreshQuota: true });
    assert.equal(liveOpts.quota?.exhausted, true);
    assert.equal(liveOpts.quota?.resetAt, resetWindowB);
    assert.equal(liveOpts.quota?.account, 'acct-primary');
    assert.equal(liveOpts.targets[0]?.accounts.length, 2);
    const usageCall = env1.agy.nativeCalls.find(c => c.method === 'account/usage/read');
    assert.equal(usageCall?.params?.threadId, 'conv-agy-1');

    // Unknown reset time on exhausted quota refuses arming.
    quotaMode = 'unknown_reset';
    await assert.rejects(env1.invoke('arm', {
        session: env1.sessionRef,
        operationId: 'arm-unknown',
        mode: 'same-session',
        resumeAt: resetWindowB,
    }), /unknown|refusing/i);

    // Earlier than trusted resetAt refuses arming.
    quotaMode = 'exhausted';
    await assert.rejects(env1.invoke('arm', {
        session: env1.sessionRef,
        operationId: 'arm-too-early',
        mode: 'same-session',
        resumeAt: resetWindowA,
    }), /precedes/i);

    // Arm at trusted resetWindowB, then restart Host without any browser attached.
    const armed = await env1.invoke<ContinuityArmResponse>('arm', {
        session: env1.sessionRef,
        operationId: 'arm-valid',
        mode: 'same-session',
        resumeAt: resetWindowB,
        note: 'Continue verification after reset.',
    });
    assert.equal(armed.plan.status, 'armed');
    await env1.dispose();

    // Restart Host 2 and simulate quota recovered even while stale AGY inputIssue remains 'quota_exhausted'.
    quotaMode = 'recovered';
    now = resetWindowB;
    const env2 = await buildEnv(() => now);
    if (!loseAck) t.after(() => env2.dispose());

    // No browser call needed: background tick fires recovery after forced fresh quota confirms recovery!
    const tickRes = await env2.host.tick({ now });
    assert.equal(tickRes.outcomes[0]?.status, loseAck ? 'indeterminate' : 'completed');
    assert.equal(env2.agy.operateRequests.length, 1);
    assert.equal(env2.agy.operateRequests[0]!.text, 'Continue verification after reset.');

    if (loseAck) {
        await env2.dispose();
        const env3 = await buildEnv(() => now);
        t.after(() => env3.dispose());
        const settled = await env3.host.tick({ now });
        assert.equal(settled.outcomes[0]?.kind, 'reconcile_recovery');
        assert.equal(settled.outcomes[0]?.status, 'completed');
        assert.equal((await env3.host.tick({ now })).outcomes.length, 0);
        assert.equal(env3.agy.operateRequests.length, 0);
        return;
    }

    // Bound account drift stops recovery with zero sends.
    quotaMode = 'exhausted';
    now = resetWindowB + 1_000;
    await env2.invoke<ContinuityArmResponse>('arm', {
        session: env2.sessionRef,
        operationId: 'arm-drift',
        mode: 'same-session',
        resumeAt: resetWindowB + 10_000,
    });
    quotaMode = 'account_changed';
    now = resetWindowB + 10_000;
    const driftTick = await env2.host.tick({ now });
    assert.equal(driftTick.outcomes[0]?.status, 'failed');
    assert.equal(env2.agy.operateRequests.length, 1, 'Account drift must stop before sending');

    // Also verify Codex account/rateLimits/read multi-window parsing (Unix seconds -> ms, latest exhausted window).
    const codexQuota = parseNativeQuotaResponse('account/rateLimits/read', {
        account: 'codex-pro',
        rateLimits: {
            primary: { usedPercent: 100, resetsAt: 1_800_001_000 },
            secondary: { usedPercent: 100, resetsAt: 1_800_005_000 },
        },
    }, 'gpt-6.2-sol', now);
    assert.equal(codexQuota.exhausted, true);
    assert.equal(codexQuota.resetAt, 1_800_005_000_000);
    assert.equal(codexQuota.account, 'codex-pro');
});

for (const loseAck of [false, true]) test(loseAck ? 'host reconciles lost handoff and return replies by ID and advances the return cursor only once' : 'handoff uses bounded head+tail read, passes explicit antigravityAccount and thread/settings/update without changing default login, and returnProgress sends only incremental delta', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/hhpi-continuity-handoff-');
    const ctx = new Context();
    await ctx.plugin(TypertRegistry);
    new RemoteAccess(ctx);
    const gateway = new Gateway(ctx, Gateway.Config({}));
    const connection = new HostConnectionService(ctx, [], {} as ConstructorParameters<typeof HostConnectionService>[2]);

    let defaultAccount = 'acct-default';
    const originAdapter = makeSyntheticAdapter({
        id: 'codex-origin',
        machineId: 'machine-1',
        engine: 'codex',
        capabilities: { protocolVersion: '1', runtime: 'synthetic', methods: {
            'account/usage/read': 'read', 'account/rateLimits/read': 'read',
        }, unavailable: {} },
        onNativeCall: call => ({
            status: 'accepted', message: 'ok',
            result: call.method === 'account/rateLimits/read'
                ? { accountId: 'acct-codex', rateLimits: { primary: { usedPercent: 100, resetsAt: 1800000000 } } }
                : { usage: {} },
        }),
    });
    const targetAdapter = makeSyntheticAdapter({
        id: 'target-src',
        machineId: 'machine-1',
        engine: 'antigravity',
        capabilities: {
            protocolVersion: '1',
            runtime: 'synthetic',
            methods: {
                'account/list': 'read',
                'model/list': 'read',
                'thread/settings/update': 'write',
            },
            unavailable: {},
        },
        onNativeCall(call) {
            if (call.method === 'account/select') {
                defaultAccount = 'MUTATED_FORBIDDEN';
            }
            if (call.method === 'account/list') {
                return { status: 'accepted', message: 'ok', result: { accounts: [{ id: 'acct-default', isDefault: true }, { id: 'acct-work-2' }] } };
            }
            if (call.method === 'model/list') {
                return { status: 'accepted', message: 'ok', result: { models: [{ id: 'gemini-4-pro', label: 'Gemini 4 Pro' }] } };
            }
            if (call.method === 'thread/settings/update') {
                return { status: 'accepted', message: 'updated', result: { ok: true } };
            }
            return { status: 'rejected', message: 'unsupported' };
        },
    });

    // Build an 80-event session so tail limit (48) hasBefore === true and head read preserves the original task.
    const longEntries: SourceEntry[] = [
        makeUserEntry(1, 'ORIGINAL_TASK_FIRST_TURN: Migrate payment service safely. Must preserve audit trail.'),
    ];
    for (let i = 2; i <= 79; i += 1) {
        longEntries.push(i % 2 === 0
            ? makeAssistantEntry(i, Math.floor(i / 2), `Intermediate step ${i}`)
            : makeUserEntry(i, `Follow-up ${i}`));
    }
    longEntries.push(makeAssistantEntry(80, 40, 'RECENT_PROGRESS_TAIL: Ready for final switchover.'));

    const originRef = originAdapter.addThread('origin-long', {
        cwd: '/mnt/cache/src/hapi-dsh',
        entries: longEntries,
    });

    useDurableReceipts(originAdapter.adapter, dir + '/origin', loseAck);
    useDurableReceipts(targetAdapter.adapter, dir + '/target', loseAck);
    const sourceGateway = new SourceGateway([originAdapter.adapter, targetAdapter.adapter]);
    const host = installNativeContinuity(ctx, sourceGateway, dir, { tickIntervalMs: 0 });
    registerSourceContract(ctx);
    t.after(async () => {
        await sourceGateway.dispose();
        await ctx.fiber.dispose();
        await rm(dir, { recursive: true });
    });

    const invoke = <T>(method: string, request: unknown): Promise<T> =>
        gateway.invoke({ peer: connection.browserPeer, namespace: 'nativeContinuity', method, args: { request } }) as Promise<T>;

    const limits = await invoke<ContinuityOptionsResponse>('options', {
        session: originRef, includeTargets: false, refreshQuota: true,
    });
    assert.equal(limits.quota?.source, 'account/rateLimits/read');
    assert.equal(limits.quota?.account, 'acct-codex');
    assert.equal(limits.quota?.resetAt, 1800000000000);

    // Unavailable target account is rejected before creating a session.
    const badAcct = await invoke<ContinuityHandoffResponse>('handoff', {
        source: originRef,
        target: { hostId: 'local', sourceId: 'target-src', account: 'nonexistent-acct' },
        operationId: 'ho-bad-acct',
    });
    assert.equal(badAcct.delivered, false);
    assert.equal(targetAdapter.createRequests.length, 0);

    // Valid handoff passes antigravityAccount on create and applies thread/settings/update for model/effort.
    const sendHandoff = () => invoke<ContinuityHandoffResponse>('handoff', {
        source: originRef,
        target: {
            hostId: 'local',
            sourceId: 'target-src',
            model: 'gemini-4-pro',
            reasoningEffort: 'high',
            account: 'acct-work-2',
        },
        operationId: 'ho-real-1',
        goal: 'Complete switchover verification',
    });
    if (loseAck) {
        const pending = await sendHandoff();
        assert.equal(pending.status, 'indeterminate');
        assert.equal(pending.link?.sourceDeliveredCursor, null);
        originAdapter.threads.get(originRef.sessionId)!.entries.push(makeAssistantEntry(81, 41, 'NOT_IN_HANDOFF'));
        assert.equal((await host.tick()).outcomes.find(o => o.kind === 'reconcile_handoff')?.status, 'active');
    }
    const handoff = await sendHandoff();
    assert.equal(targetAdapter.operateRequests.length, 1);
    assert.equal(handoff.status, 'delivered');
    assert.equal(handoff.delivered, true);
    assert.equal(handoff.link?.sourceDeliveredCursor?.seq, 80);
    assert.equal(defaultAccount, 'acct-default', 'Default login must never be mutated');
    assert.equal(targetAdapter.createRequests.length, 1);
    assert.equal(targetAdapter.createRequests[0]!.antigravityAccount, 'acct-work-2');

    const settingsCall = targetAdapter.nativeCalls.find(c => c.method === 'thread/settings/update');
    assert.ok(settingsCall);
    assert.equal(settingsCall.params?.model, 'gemini-4-pro');
    assert.equal(settingsCall.params?.effort, 'high');

    // Verify bounded reads preserved BOTH the original task (seq 1) and recent tail (seq 80).
    assert.ok(originAdapter.readRequests.every(req => (req.limit ?? 999) <= 48));
    const handoffText = targetAdapter.operateRequests[0]!.text ?? '';
    assert.ok(handoffText.includes('ORIGINAL_TASK_FIRST_TURN'));
    assert.ok(handoffText.includes('RECENT_PROGRESS_TAIL'));

    // Append new progress on target session and returnProgress back to origin.
    const targetThread = targetAdapter.threads.get(handoff.link!.target.sessionId)!;
    targetThread.entries.push(makeAssistantEntry(1, 1, 'SWITCHOVER_VERIFIED_DELTA'));

    const sendReturn = () => invoke<ContinuityReturnProgressResponse>('returnProgress', {
        linkId: handoff.link!.id,
        fromSession: handoff.link!.target,
        operationId: 'ret-real-1',
    });
    if (loseAck) {
        assert.equal((await sendReturn()).status, 'indeterminate');
        await Promise.all([host.tick(), sendReturn()]);
    }
    const ret1 = await sendReturn();
    assert.equal(ret1.status, 'delivered');
    assert.equal(ret1.link.returnCount, 1);
    assert.equal(originAdapter.operateRequests.length, 1);
    assert.ok(originAdapter.operateRequests[0]!.text?.includes('SWITCHOVER_VERIFIED_DELTA'));

    // Immediate second returnProgress has no new delta -> zero extra sends.
    const ret2 = await invoke<ContinuityReturnProgressResponse>('returnProgress', {
        linkId: handoff.link!.id,
        fromSession: handoff.link!.target,
        operationId: 'ret-real-2',
    });
    assert.equal(ret2.status, 'no_new_progress');
    assert.equal(originAdapter.operateRequests.length, 1);
});

test('AGY quota groups scope windows by model family and keep unknown deadlines unknown', () => {
    const weekly = { id: 'gemini-weekly', remainingFraction: 0, resetTime: '2026-12-16T05:16:17Z' };
    const usage = { groups: [
        { name: 'Gemini Models', buckets: [weekly, { id: 'gemini-5h', remainingFraction: 1 }] },
        { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', remainingFraction: .0001, usedPercent: 100 }] },
    ] };
    const read = (model: string) => parseNativeQuotaResponse('account/usage/read', usage, model, 1000);
    assert.equal(read('gemini-4-neon-high').resetAt, Date.parse(weekly.resetTime));
    assert.equal(read('claude-opus').exhausted, false);
    assert.equal(read('unknown').exhausted, null);
    usage.groups[0]!.buckets[1]!.remainingFraction = 0;
    assert.equal(read('Gemini 4 Neon').resetAt, null);
});
