import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { PassThrough, type Duplex } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { Context } from '@deepseek-ai/cordis';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access';
import Gateway from '@deepseek-ai/dsh-api-gateway';
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection';
import { apply as applyHostPlugin } from '../src/index.ts';
import { DSH_VERSION, writeConfig } from '../src/cli/config.ts';
import { writeLaunchUrl } from '../src/cli/runtime.ts';
import { extractBundleTarball } from '../src/cli/bundle.ts';
import { digest, release, tar } from '../src/cli/release.ts';
import { FederationHub, type FederationMount } from '../src/hub/federation.ts';
import { addPairing } from '../src/hub/federation-credentials.ts';
import { mountHostOpsRoutes } from '../src/hub/host-ops-routes.ts';
import { mountTestTurnGateRoutes } from '../src/hub/test-turn-gate.ts';
import { RunnerClient } from '../src/runner/client.ts';
import { createRunnerConfig } from '../src/runner/config.ts';
import { runtimeIdentity } from '../src/runner/identity.ts';
import { SourceAccessDenied } from '../src/remote/errors.ts';
import { sourceSessionId, type SourceSession } from '../src/remote/protocol.ts';
import { mountCompressedStream, COMPRESSED_STREAM_PATH } from '../src/shared/compressed-stream.ts';
import { SOURCE_ALIAS_HOST_CONTRACT } from '../src/workspace/source-alias-api.ts';
import { SourceAliasService } from '../src/workspace/source-alias-service.ts';
import { mountSourceAttentionRoutes, SOURCE_ATTENTION_PATH, type SourceAttentionRouteServices } from '../src/workspace/source-attention-route.ts';
import { createSourceAttentionClient } from '../src/workspace/source-attention-client.ts';
import { SourceAttentionAggregateJournal } from '../src/workspace/notification-events.ts';
import { NativeDshAttention } from '../src/workspace/native-dsh-attention.ts';
import { ReadStateService } from '../src/workspace/read-state-service.ts';
import { SourceReadSync, type AppReadApi } from '../src/workspace/read-sync.ts';
import { SidebarState } from '../src/workspace/sidebar-state.ts';
import type { WorkspaceController } from '../src/client/controller.ts';
import { BrowserStorage } from './fixtures/browser-storage.ts';
import type { AppSourceRoute } from '../src/workspace/app-service-types.ts';

const runFile = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '..');

async function until(condition: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(message);
        await delay(5);
    }
}

async function createPairedHubFixture(
    t: TestContext,
    options: {
        machineId?: string;
        prewarmRunner?: boolean;
        onUpstreamRequest?: (req: IncomingMessage, res: ServerResponse) => void;
    } = {},
) {
    const dir = await mkdtemp('/mnt/cache/data-cache/utg-audit-fed-');
    const machineId = options.machineId ?? 'audit-runner-1';
    const credentialsFile = join(dir, 'pairings.json');
    const token = await addPairing(credentialsFile, machineId, 'Audit Runner');

    const upstream = createServer((req, res) => {
        if (req.url === '/?token=launch-secret') {
            res.writeHead(303, { 'set-cookie': 'dsh-auth-audit=ok; HttpOnly; Path=/', location: '/' });
            res.end();
            return;
        }
        if (options.onUpstreamRequest) {
            options.onUpstreamRequest(req, res);
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upAddr = upstream.address();
    assert.ok(upAddr && typeof upAddr === 'object');
    const upstreamOrigin = `http://127.0.0.1:${upAddr.port}`;

    const routes: Array<Parameters<FederationMount['webServer']['register']>[0]> = [];
    const upgrades = new Map<string, (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>>();
    const hubServer = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://hub.local').pathname;
        const route = routes.find(r => r.kind === 'exact' ? r.path === pathname : pathname === r.path || pathname.startsWith(`${r.path}/`));
        if (!route) { res.writeHead(404); res.end(); return; }
        void Promise.resolve(route.handler(req, res)).catch(() => { if (!res.writableEnded) res.destroy(); });
    });
    hubServer.on('upgrade', (req, socket, head) => {
        const pathname = new URL(req.url ?? '/', 'http://hub.local').pathname;
        const handler = upgrades.get(pathname);
        if (handler) void Promise.resolve(handler(req, socket, head)).catch(() => socket.destroy());
        else socket.destroy();
    });
    hubServer.listen(0, '127.0.0.1');
    await once(hubServer, 'listening');
    const hubAddr = hubServer.address();
    assert.ok(hubAddr && typeof hubAddr === 'object');
    const hubOrigin = `http://127.0.0.1:${hubAddr.port}`;

    const identity = runtimeIdentity({ dshVersion: DSH_VERSION });
    const hub = new FederationHub({ credentialsFile, identity, ...(options.prewarmRunner ? { prewarmRunner: true } : {}) });
    await hub.mount({
        authorize: () => undefined,
        webServer: {
            register(route) { routes.push(route); return () => { const idx = routes.indexOf(route); if (idx >= 0) routes.splice(idx, 1); }; },
            registerUpgrade(route) { upgrades.set(route.path, route.handler); return () => upgrades.delete(route.path); },
        },
    });

    const config = createRunnerConfig(hubOrigin, { id: machineId, token, dshHome: dir });
    let connected = false;
    const runner = new RunnerClient({
        config,
        origin: upstreamOrigin,
        identity,
        authenticatedUrl: base => new URL('/?token=launch-secret', base).href,
        status: state => { connected = state === 'connected'; },
    });
    runner.start();
    await until(() => connected && hub.listMachines().some(m => m.id === machineId && m.online), 'Runner failed to connect');

    t.after(async () => {
        await runner.stop();
        await hub.close();
        upstream.closeAllConnections();
        hubServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolveClose => upstream.close(() => resolveClose())),
            new Promise<void>(resolveClose => hubServer.close(() => resolveClose())),
        ]);
        await rm(dir, { recursive: true, force: true });
    });

    return { dir, machineId, credentialsFile, hub, runner, hubOrigin, upstreamOrigin, routes, upgrades };
}

// ============================================================================
// BUG 1: src/index.ts — foreignAuthCache omits principal -> cross-principal auth bypass
// ============================================================================
test('Bug 1: foreignAuthCache must isolate authorization grants per principal (no cross-principal bypass)', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/utg-audit-index-');
    const dshHome = join(dir, 'dsh-home');
    const configFile = join(dir, 'config.json');
    const credentialsFile = join(dir, 'pairings.json');
    const machineId = 'runner-acl';
    const token = await addPairing(credentialsFile, machineId, 'ACL Runner');
    const identity = { machineId, sourceId: 'src-1', engine: 'codex', nativeId: 'secret-thread' };
    const sessionId = sourceSessionId(identity);
    const foreignSource: AppSourceRoute = { kind: 'hhpi', hostId: machineId, sessionId, identity };

    let authorizeCalls = 0;
    const upstream = createServer((req, res) => {
        if (req.url === '/?token=launch-secret') {
            res.writeHead(303, { 'set-cookie': 'dsh-auth-acl=ok; HttpOnly; Path=/', location: '/' });
            res.end();
            return;
        }
        const pathname = new URL(req.url ?? '/', 'http://runner.local').pathname;
        if (pathname === '/api/hhpi/catalog') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                type: 'server-response',
                rpcId: 'warm',
                result: {
                    ok: true,
                    value: {
                        revision: 1,
                        sources: [{ id: 'src-1', machineId, engine: 'codex' }],
                        sessions: [{ id: sessionId, status: 'idle', updatedAt: 100 }],
                    },
                },
            }));
            return;
        }
        if (pathname === `${SOURCE_ATTENTION_PATH}/authorize`) {
            authorizeCalls++;
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'forbidden' }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upAddr = upstream.address();
    assert.ok(upAddr && typeof upAddr === 'object');

    const routes: Array<{ kind: 'exact' | 'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }> = [];
    const upgrades = new Map<string, (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>>();
    const hubServer = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://hub.local').pathname;
        const route = routes.find(r => r.kind === 'exact' ? r.path === pathname : pathname === r.path || pathname.startsWith(`${r.path}/`));
        if (!route) { res.writeHead(404); res.end(); return; }
        void Promise.resolve(route.handler(req, res)).catch(() => { if (!res.writableEnded) res.destroy(); });
    });
    hubServer.on('upgrade', (req, socket, head) => {
        const pathname = new URL(req.url ?? '/', 'http://hub.local').pathname;
        const handler = upgrades.get(pathname);
        if (handler) void Promise.resolve(handler(req, socket, head)).catch(() => socket.destroy());
        else socket.destroy();
    });
    hubServer.listen(0, '127.0.0.1');
    await once(hubServer, 'listening');
    const hubAddr = hubServer.address();
    assert.ok(hubAddr && typeof hubAddr === 'object');
    const hubOrigin = `http://127.0.0.1:${hubAddr.port}`;

    await writeConfig(configFile, {
        version: 1,
        dsh: { home: dshHome, profile: 'hapi' },
        server: { host: '127.0.0.1', port: hubAddr.port },
        federation: { credentialsFile },
    }, true);

    const ctx = new Context();
    let runner: RunnerClient | undefined;
    t.after(async () => {
        if (runner) await runner.stop();
        await ctx.fiber.dispose();
        upstream.closeAllConnections();
        hubServer.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolveClose => upstream.close(() => resolveClose())),
            new Promise<void>(resolveClose => hubServer.close(() => resolveClose())),
        ]);
        await rm(dir, { recursive: true, force: true });
    });

    await ctx.plugin(TypertRegistry);
    // Provide allow-all local remoteAccess before Gateway/applyHostPlugin so foreign authorization is reached for both owner and guest.
    ctx.reflect.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) } as unknown as Context['remoteAccess']);
    const gateway = new Gateway(ctx, Gateway.Config({}));
    const connection = new HostConnectionService(ctx, [], {} as ConstructorParameters<typeof HostConnectionService>[2]);
    ctx.reflect.provide('sessions', { get: () => undefined } as unknown as Context['sessions']);
    ctx.reflect.provide('sessionPersistence', { stat: async () => null } as unknown as Context['sessionPersistence']);
    ctx.reflect.provide('clientModules', { graph: () => ({ release: { version: DSH_VERSION } }) } as unknown as Context['clientModules']);
    ctx.reflect.provide('appReady', { onReady: () => () => {} } as unknown as Context['appReady']);
    ctx.reflect.provide('webServer', {
        getOrigin: () => hubOrigin,
        register(route: typeof routes[number]) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); }; },
        registerUpgrade(route: { path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void> }) {
            upgrades.set(route.path, route.handler);
            return () => upgrades.delete(route.path);
        },
        tapIndex: () => () => {},
        collectIndexInjections: () => [],
    } as unknown as Context['webServer']);

    await applyHostPlugin(ctx, { configFile });

    const runnerConfig = createRunnerConfig(hubOrigin, { id: machineId, token, dshHome: dir });
    let connected = false;
    runner = new RunnerClient({
        config: runnerConfig,
        origin: `http://127.0.0.1:${upAddr.port}`,
        identity: runtimeIdentity({ dshVersion: DSH_VERSION }),
        authenticatedUrl: base => new URL('/?token=launch-secret', base).href,
        status: state => { connected = state === 'connected'; },
    });
    runner.start();

    await until(() => connected, 'ACL Runner failed to connect');
    // Wait for prewarmRunner catalog fetch to populate advertised session
    await delay(150);

    // 1. Owner authorizes foreignSource (hits advertised session shortcut and caches it)
    const ownerRes = await gateway.invoke({
        peer: connection.browserPeer,
        namespace: 'appServices',
        method: 'appReadState',
        args: { request: { source: foreignSource } },
    });
    assert.equal(ownerRes, null);

    // 2. A distinct non-owner principal requests the exact same foreignSource.
    // It MUST NOT inherit owner's cached authorization grant; it must hit the Runner authorize endpoint and be rejected (403).
    const guestPeer = { ...connection.browserPeer, principal: { kind: 'guest', id: 'other-account' } } as typeof connection.browserPeer;
    await assert.rejects(
        () => gateway.invoke({
            peer: guestPeer,
            namespace: 'appServices',
            method: 'appReadState',
            args: { request: { source: foreignSource } },
        }),
        /403|refused|denied/i,
        'Non-owner principal must not bypass foreign authorization via owner cache entry',
    );
    assert.ok(authorizeCalls >= 1, 'Non-owner principal must trigger remote authorize check instead of using owner cache');
});

// ============================================================================
// BUG 2: src/hub/federation.ts — disconnect deletes runner before endChannels(),
// leaving remoteCatalogCache stale so hasAdvertisedSession stays true offline
// ============================================================================
test('Bug 2: FederationHub invalidates advertised catalog cache when a Runner disconnects', async t => {
    const machineId = 'runner-cache-disconnect';
    const sessionId = `hhpi:${machineId}:src:codex:thread-stale`;
    const f = await createPairedHubFixture(t, {
        machineId,
        prewarmRunner: true,
        onUpstreamRequest(req, res) {
            if (req.url === '/api/hhpi/catalog') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    type: 'server-response',
                    rpcId: 'warm-1',
                    result: {
                        ok: true,
                        value: {
                            revision: 7,
                            sources: [{ id: 'src', machineId, engine: 'codex' }],
                            sessions: [{ id: sessionId, status: 'idle', updatedAt: 42 }],
                        },
                    },
                }));
                return;
            }
            res.writeHead(404);
            res.end();
        },
    });

    await until(() => f.hub.hasAdvertisedSession(machineId, sessionId), 'Expected prewarm catalog to advertise session');

    await f.runner.stop();
    await until(() => f.hub.listMachines().every(m => !m.online), 'Runner did not disconnect');

    assert.equal(
        f.hub.hasAdvertisedSession(machineId, sessionId),
        false,
        'Disconnected/revoked Runner must no longer report cached advertised sessions as active',
    );
});

// ============================================================================
// BUG 3: src/hub/federation.ts — queued low-priority HTTP requests hang forever on disconnect
// ============================================================================
test('Bug 3: FederationHub ends queued low-priority HTTP responses with 503 when the Runner disconnects', async t => {
    const heldResponses: ServerResponse[] = [];
    const f = await createPairedHubFixture(t, {
        machineId: 'runner-lowpri',
        onUpstreamRequest(req, res) {
            if (req.url === '/api/session/list') {
                heldResponses.push(res);
                res.once('close', () => {});
                return;
            }
            res.writeHead(200);
            res.end('ok');
        },
    });

    // Send 3 concurrent low-priority POST requests (limit is MAX_LOW_PRIORITY_INFLIGHT = 2).
    // Requests 1 & 2 occupy the slots; request 3 waits inside acquireLowPrioritySlot.
    const url = `${f.hubOrigin}/hapi-dsh/machine/${f.machineId}/api/session/list`;
    const p1 = fetch(url, { method: 'POST', body: '{}' });
    const p2 = fetch(url, { method: 'POST', body: '{}' });
    await until(() => heldResponses.length === 2, 'First two low-priority requests did not reach Runner');

    const controller3 = new AbortController();
    const timer3 = setTimeout(() => controller3.abort(new Error('Queued 3rd low-priority request hung after disconnect')), 1_500);
    const p3 = fetch(url, { method: 'POST', body: '{}', signal: controller3.signal });
    // Give request 3 a moment to enter the low-priority queue
    await delay(50);

    // Now disconnect the Runner while all 3 requests are pending
    await f.runner.stop();

    try {
        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
        assert.ok(r1.status === 502 || r1.status === 503);
        assert.ok(r2.status === 502 || r2.status === 503);
        assert.equal(r3.status, 503, 'Queued low-priority request must receive 503 instead of hanging forever');
    } finally {
        clearTimeout(timer3);
        for (const r of heldResponses) { if (!r.writableEnded) r.destroy(); }
    }
});

// ============================================================================
// BUG 4: src/hub/federation.ts — corrupt credentials in admitRunner, malformed URLs,
// and mid-body request abort during prewarmRunner pre-read
// ============================================================================
test('Bug 4: FederationHub handles corrupt credentials in admitRunner, malformed URLs, and aborted POST pre-read without unhandled rejections', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/utg-audit-fed-err-');
    const credentialsFile = join(dir, 'pairings.json');
    await writeFile(credentialsFile, '{not-valid-json', { mode: 0o600 });

    const hub = new FederationHub({ credentialsFile, prewarmRunner: true });
    t.after(async () => {
        await hub.close();
        await rm(dir, { recursive: true, force: true });
    });

    // 4a. admitRunner with corrupt credentials file must reject the socket with 503 instead of rejecting unhandled
    const upgradeReq = new IncomingMessage(new Socket());
    upgradeReq.url = '/hapi-dsh/runner?machine=m1';
    const sink = new PassThrough();
    let written = '';
    sink.on('data', chunk => { written += chunk.toString('utf8'); });
    await assert.doesNotReject(
        () => hub['admitRunner'](upgradeReq, sink, Buffer.alloc(0)),
        'admitRunner must not throw unhandled rejection when pairing store is unreadable',
    );
    assert.match(written, /^HTTP\/1\.1 503 /, 'admitRunner must reject socket with 503 on unreadable pairing store');

    // 4b. Malformed URL in proxyHttp and admitBrowserSocket must respond 400 instead of throwing TypeError
    const badHttpReq = new IncomingMessage(new Socket());
    badHttpReq.url = 'http://[::1';
    const badHttpRes = new ServerResponse(badHttpReq);
    await assert.doesNotReject(() => hub['proxyHttp'](badHttpReq, badHttpRes));
    assert.equal(badHttpRes.statusCode, 400);
    assert.equal(badHttpRes.writableEnded, true);

    const badWsReq = new IncomingMessage(new Socket());
    badWsReq.url = 'http://[::1';
    const badWsSink = new PassThrough();
    let wsWritten = '';
    badWsSink.on('data', chunk => { wsWritten += chunk.toString('utf8'); });
    assert.doesNotThrow(() => hub['admitBrowserSocket'](badWsReq, badWsSink, Buffer.alloc(0)));
    assert.match(wsWritten, /^HTTP\/1\.1 400 /);

    // 4c. Client aborting POST body mid-stream during prewarmRunner pre-read must not throw unhandled rejection
    const f = await createPairedHubFixture(t, { machineId: 'runner-abort', prewarmRunner: true });
    const reqStream = new PassThrough() as unknown as IncomingMessage;
    reqStream.url = `/hapi-dsh/machine/${f.machineId}/api/hhpi/read`;
    reqStream.method = 'POST';
    reqStream.rawHeaders = [];
    reqStream.headers = {};
    const abortRes = new ServerResponse(new IncomingMessage(new Socket()));
    const proxyPromise = f.hub['proxyHttp'](reqStream, abortRes);
    // Emit partial chunk then destroy with ECONNRESET
    (reqStream as unknown as PassThrough).write('{"type":"client-request"');
    await delay(10);
    (reqStream as unknown as PassThrough).destroy(new Error('aborted'));
    await assert.doesNotReject(
        () => proxyPromise,
        'proxyHttp must catch mid-body stream errors during prewarmRunner pre-read',
    );
});

// ============================================================================
// BUG 5: src/workspace/source-attention-route.ts — SourceAccessDenied mapped to 503
// instead of 403 -> triggers host-wide retryAfter outage backoff
// ============================================================================
test('Bug 5: source-attention-route maps SourceAccessDenied to 403 so denied sessions do not poison host-wide retryAfter backoff', async t => {
    const lifetime = new AbortController();
    const machineId = 'runner-attn-acl';
    const sourceId = 'src-codex';
    const deniedId = sourceSessionId({ machineId, sourceId, engine: 'codex', nativeId: 'denied-thread' });
    const allowedId = sourceSessionId({ machineId, sourceId, engine: 'codex', nativeId: 'allowed-thread' });
    const deniedRoute: AppSourceRoute = { kind: 'hhpi', hostId: machineId, sessionId: deniedId, identity: { machineId, sourceId, engine: 'codex', nativeId: 'denied-thread' } };
    const allowedRoute: AppSourceRoute = { kind: 'hhpi', hostId: machineId, sessionId: allowedId, identity: { machineId, sourceId, engine: 'codex', nativeId: 'allowed-thread' } };

    const journal = new SourceAttentionAggregateJournal(lifetime.signal);
    const native = new NativeDshAttention(lifetime.signal);
    const routes: Array<Parameters<SourceAttentionRouteServices['webServer']['register']>[0]> = [];

    const stop = mountSourceAttentionRoutes({
        connection: { browserPeer: { principal: { kind: 'owner' } } as never, requestRejection: () => undefined },
        remoteAccess: { decide: () => ({ kind: 'allow' }) } as SourceAttentionRouteServices['remoteAccess'],
        webServer: { register(r) { routes.push(r); return () => {}; } },
    }, {
        machineId,
        sources: [{ id: sourceId, machineId, engine: 'codex' }],
        gateway: {
            async *attentionEvents(_s, cursor, _a, sig) { yield* journal.attentionEvents(cursor, sig); },
            async resolve(id) {
                if (id === deniedId) throw new SourceAccessDenied();
                return {
                    id, machineId, sourceId, engine: 'codex', nativeId: 'allowed-thread',
                    title: 'OK', cwd: '/', updatedAt: 1, status: 'idle', activeTurnId: null,
                    capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
                    pendingRequests: [],
                } satisfies SourceSession;
            },
        },
        native,
        signal: lifetime.signal,
    });
    t.after(() => { lifetime.abort(); stop(); });

    const statuses: number[] = [];
    const client = createSourceAttentionClient({
        async readApplication(_host, path) {
            const route = routes.find(r => r.path === new URL(path, 'http://runner.local').pathname);
            assert.ok(route);
            const req = new IncomingMessage(new Socket());
            req.url = path;
            req.method = 'GET';
            const res = new ServerResponse(req);
            let body = new Uint8Array();
            res.end = ((data?: Buffer | string) => {
                if (data !== undefined) body = Buffer.isBuffer(data) ? Uint8Array.from(data) : Uint8Array.from(Buffer.from(data));
                return res;
            }) as typeof res.end;
            await route.handler(req, res);
            statuses.push(res.statusCode);
            return { status: res.statusCode, body };
        },
    });

    await assert.rejects(() => client.authorize(machineId, deniedRoute, lifetime.signal), /\(403\)/, 'SourceAccessDenied must return HTTP 403, not 503');
    assert.equal(statuses[0], 403);
    // An unrelated allowed session on the same host MUST succeed immediately (not blocked by a 503 retryAfter circuit breaker).
    await assert.doesNotReject(() => client.authorize(machineId, allowedRoute, lifetime.signal), '403 denial on one session must not poison host-wide retryAfter backoff');
});

// ============================================================================
// BUG 6: src/workspace/source-alias-service.ts — SourceAccessDenied leaks recovery
// archive references on post-locate revocation instead of returning { status: 'denied' }
// ============================================================================
test('Bug 6: SourceAliasService maps SourceAccessDenied to denied and never leaks recovery references on post-locate revocation', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/utg-audit-alias-');
    const path = join(dir, 'aliases.json');
    const ctx = new Context();
    const scope = { accountId: 'acct-1', origin: 'https://workspace.fixture' };
    const reference = { kind: 'hapi-session' as const, hubId: 'old-hub', sessionId: 'old-sess' };
    const source: AppSourceRoute = { kind: 'local-dsh', hostId: 'local', sessionId: 'new-sess' };
    const secretRecovery = [{ packageId: 'pkg-1', family: 'sessions' as const, objectId: 'private-archive-obj' }];

    await writeFile(path, JSON.stringify({
        version: 1,
        scope,
        entries: [{ legacy: reference, target: source, recovery: secretRecovery }],
    }), { mode: 0o600 });

    await ctx.plugin(TypertRegistry);
    new RemoteAccess(ctx);
    ctx.typert.register({
        package: 'hapi-dsh', face: 'host', schemas: [],
        invocations: SOURCE_ALIAS_HOST_CONTRACT.invocations,
        model: { services: SOURCE_ALIAS_HOST_CONTRACT.services, events: [], objects: [] },
    });
    const gateway = new Gateway(ctx, Gateway.Config({}));
    const connection = new HostConnectionService(ctx, [], {} as ConstructorParameters<typeof HostConnectionService>[2]);

    let authCallCount = 0;
    new SourceAliasService(ctx, {
        path,
        context: () => ({
            scope,
            authorizeSource() {
                authCallCount++;
                // Allow first pre-locate check, revoke access with SourceAccessDenied before post-locate recheck
                if (authCallCount >= 2) throw new SourceAccessDenied();
            },
        }),
        async locate(target) { return target; },
    });

    t.after(async () => {
        await ctx.fiber.dispose();
        await rm(dir, { recursive: true, force: true });
    });

    const result = await gateway.invoke({
        peer: connection.browserPeer,
        namespace: 'sourceAliases',
        method: 'resolve',
        args: { request: { reference } },
    });
    assert.deepEqual(
        result,
        { status: 'denied' },
        'Revocation during alias resolution must return { status: "denied" } without leaking recovery references',
    );
});

// ============================================================================
// BUG 7: src/shared/compressed-stream.ts — malformed Sec-WebSocket-Protocol or missing Host
// synchronously throws uncaught exception in upgrade handler
// ============================================================================
test('Bug 7: mountCompressedStream rejects malformed Sec-WebSocket-Protocol or missing Host with 400 instead of throwing', async t => {
    let upgradeHandler: ((req: IncomingMessage, socket: Duplex, head: Buffer) => void) | undefined;
    const dispose = mountCompressedStream({
        webServer: {
            getOrigin: () => 'http://127.0.0.1:9999',
            registerUpgrade(route) { upgradeHandler = route.handler; return () => { upgradeHandler = undefined; }; },
        },
        connection: { requestRejection: () => undefined },
    });
    t.after(dispose);
    assert.ok(upgradeHandler);

    for (const headers of [
        { host: '127.0.0.1:9999', 'sec-websocket-protocol': 'dup, dup' },
        { host: '127.0.0.1:9999', 'sec-websocket-protocol': 'bad protocol' },
        {}, // missing host header
    ]) {
        const req = new IncomingMessage(new Socket());
        req.url = COMPRESSED_STREAM_PATH;
        req.headers = headers;
        const sink = new PassThrough();
        let output = '';
        sink.on('data', chunk => { output += chunk.toString('utf8'); });
        assert.doesNotThrow(
            () => upgradeHandler!(req, sink, Buffer.alloc(0)),
            `Upgrade handler must not throw synchronously for headers ${JSON.stringify(headers)}`,
        );
        assert.match(output, /^HTTP\/1\.1 400 /, `Expected 400 rejection for headers ${JSON.stringify(headers)}`);
    }
});

// ============================================================================
// BUG 8: src/hub/host-ops-routes.ts — /hapi-dsh/export premature 200 & unhandled error;
// /hapi-dsh/debug/cpu-profile TOCTOU race, NaN timeout crash, swallowed 413
// ============================================================================
test('Bug 8: host-ops-routes handles export read errors before sending 200 and validates/serializes cpu-profile requests', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/utg-audit-host-ops-');
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>();
    let readError: Error | null = new Error('Session not found');
    const dispose = mountHostOpsRoutes({
        webServer: {
            register(route) {
                assert.ok('handler' in route);
                routes.set(route.path, route.handler);
                return () => { routes.delete(route.path); };
            },
        },
        reject: () => undefined,
        dataDirectory: dir,
        gateway: {
            async read() { if (readError) throw readError; return { session: { title: 't' }, entries: [], hasOlder: false } as never; },
            async catalog() { await delay(60); return { sessions: [], sources: [] } as never; },
        } as never,
        federation: { listMachines: () => [] } as never,
    });

    const server = createServer((req, res) => {
        const handler = routes.get(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
        if (!handler) { res.writeHead(404); res.end(); return; }
        Promise.resolve(handler(req, res)).catch(() => {
            if (!res.headersSent) { res.writeHead(500); res.end('unhandled'); }
            else res.destroy();
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    t.after(async () => {
        dispose();
        server.closeAllConnections();
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
        await rm(dir, { recursive: true, force: true });
    });

    // 8a. /hapi-dsh/export must NOT send 200 before fetching session data; failure must return non-200 JSON error cleanly
    const expHttpRes = await fetch(`${base}/hapi-dsh/export?sessionId=missing-session`);
    assert.equal(expHttpRes.status, 404, '/hapi-dsh/export must not send HTTP 200 when session read fails');
    const expPayload = await expHttpRes.json() as { ok: boolean };
    assert.equal(expPayload.ok, false);

    // 8b. /hapi-dsh/debug/cpu-profile must reject non-numeric ms with 400 (not 500 RangeError from AbortSignal.timeout(NaN))
    const badMsRes = await fetch(`${base}/hapi-dsh/debug/cpu-profile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'window', ms: 'not-a-number' }),
    });
    assert.equal(badMsRes.status, 400, 'Non-numeric window ms must return 400, not start profiler and crash with 500');

    // 8c. /hapi-dsh/debug/cpu-profile must reject oversized body (>16 KiB) with 413 instead of swallowing and profiling
    const hugeRes = await fetch(`${base}/hapi-dsh/debug/cpu-profile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(20_000) }),
    });
    assert.equal(hugeRes.status, 413, 'Oversized cpu-profile body must return 413 instead of being swallowed');

    // 8d. Concurrent cpu-profile requests must serialize via lock before awaiting body read (no TOCTOU race)
    const profileHandler = routes.get('/hapi-dsh/debug/cpu-profile')!;
    const makeSlowPost = () => {
        const stream = new PassThrough() as unknown as IncomingMessage;
        stream.url = '/hapi-dsh/debug/cpu-profile';
        stream.method = 'POST';
        stream.headers = { 'content-type': 'application/json' };
        const res = new ServerResponse(new IncomingMessage(new Socket()));
        let status = 0;
        let ended = false;
        const done = Promise.withResolvers<number>();
        res.writeHead = ((code: number) => { status = code; return res; }) as typeof res.writeHead;
        res.end = (() => { ended = true; done.resolve(status || res.statusCode); return res; }) as typeof res.end;
        Object.defineProperty(res, 'writableEnded', { get: () => ended });
        return { stream, res, done: done.promise };
    };
    const rA = makeSlowPost();
    const rB = makeSlowPost();
    const hA = Promise.resolve(profileHandler(rA.stream, rA.res));
    const hB = Promise.resolve(profileHandler(rB.stream, rB.res));
    await delay(10);
    (rA.stream as unknown as PassThrough).end(JSON.stringify({ action: 'localCatalog' }));
    (rB.stream as unknown as PassThrough).end(JSON.stringify({ action: 'localCatalog' }));
    const [statusA, statusB] = await Promise.all([rA.done, rB.done]);
    await Promise.all([hA, hB]);
    assert.deepEqual([statusA, statusB].sort((a, b) => a - b), [200, 409], 'Concurrent cpu-profile requests must not race past activeProfiler guard');
});

// ============================================================================
// BUG 9: src/hub/test-turn-gate.ts — wait-entered crashes with RangeError on NaN timeoutMs
// ============================================================================
test('Bug 9: test-turn-gate rejects or normalizes non-numeric timeoutMs instead of crashing AbortSignal.timeout(NaN)', async t => {
    let gateHandler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined;
    const dispose = mountTestTurnGateRoutes({
        register(route) {
            assert.ok('handler' in route);
            gateHandler = route.handler;
            return () => { gateHandler = undefined; };
        },
    }, () => undefined, 0);
    const server = createServer((req, res) => {
        assert.ok(gateHandler);
        Promise.resolve(gateHandler(req, res)).catch(err => {
            if (!res.headersSent) { res.writeHead(500); res.end(String(err)); }
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    t.after(async () => {
        dispose();
        server.closeAllConnections();
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    });

    const created = await (await fetch(`${base}/hapi-dsh/test-gate/create`, { method: 'POST', body: '{}' })).json() as { gateId: string };
    assert.ok(created.gateId);

    const badWait = await fetch(`${base}/hapi-dsh/test-gate/${created.gateId}/wait-entered`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timeoutMs: 'not-a-number' }),
    });
    assert.equal(badWait.status, 400, 'Non-numeric timeoutMs must return 400 instead of throwing RangeError inside AbortSignal.timeout(NaN)');
});

// ============================================================================
// BUG 10: src/cli/runtime.ts — writeLaunchUrl predictable PID temp file causes
// symlink-follow token leak and concurrent write ENOENT race
// ============================================================================
test('Bug 10: writeLaunchUrl refuses symlink hijack on temp/target path and handles concurrent writes atomically', async t => {
    const dir = await mkdtemp('/mnt/cache/data-cache/utg-audit-launch-url-');
    const configFile = join(dir, 'config.json');
    const decoy = join(dir, 'decoy.txt');
    const target = join(dir, 'launch-url');
    await writeFile(configFile, '{}', { mode: 0o600 });
    await writeFile(decoy, 'ORIGINAL-DECOY', { mode: 0o644 });
    t.after(() => rm(dir, { recursive: true, force: true }));

    // 10a. Pre-existing symlink at predictable `${target}.${process.pid}.tmp` must NOT be followed
    const predictableTmp = `${target}.${process.pid}.tmp`;
    await symlink(decoy, predictableTmp);
    const secretUrl = 'https://hub.example/?token=super-secret-launch-token';
    await writeLaunchUrl(configFile, secretUrl);
    assert.equal(await readFile(decoy, 'utf8'), 'ORIGINAL-DECOY', 'writeLaunchUrl must never follow a symlink at a predictable temp filename');
    assert.equal((await readFile(target, 'utf8')).trim(), secretUrl);

    // 10b. Concurrent writeLaunchUrl calls in the same process must never collide on temp filename
    const urls = Array.from({ length: 8 }, (_, i) => `https://hub.example/?token=concurrent-${i}`);
    await assert.doesNotReject(
        () => Promise.all(urls.map(u => writeLaunchUrl(configFile, u))),
        'Concurrent writeLaunchUrl calls must not race on a shared PID temp file',
    );
    const finalContent = (await readFile(target, 'utf8')).trim();
    assert.ok(urls.includes(finalContent), 'Final launch-url must be one of the complete written URLs');
});

// ============================================================================
// BUG 11: src/cli/bundle.ts — extractBundleTarball fails permanently when cache dir
// exists in a partial/corrupt state (missing package/manifest.json)
// ============================================================================
test('Bug 11: extractBundleTarball self-heals a partial/corrupt target cache directory missing manifest.json', async t => {
    const root = await mkdtemp('/mnt/cache/data-cache/utg-audit-bundle-');
    t.after(() => rm(root, { recursive: true, force: true }));

    // Build a minimal valid fixture bundle tarball using the repo's pack script (same as host-bundle-layout.test.ts)
    const pkgRoot = join(root, 'hapi-pkg');
    await mkdir(join(pkgRoot, 'dist', 'runner'), { recursive: true });
    const version = (JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
    await writeFile(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'hapi-dsh', version, type: 'module', main: './dist/cli.js' }));
    await writeFile(join(pkgRoot, 'dist', 'cli.js'), '#!/usr/bin/env node\n');
    await writeFile(join(pkgRoot, 'dist', 'runner', 'package.json'), JSON.stringify({ name: 'hapi-dsh-runner', version, type: 'module', main: './index.js' }));
    const hapiTgz = join(root, 'hapi.tgz');
    await writeFile(hapiTgz, await tar.createTgzFromDirectory(pkgRoot, { prefix: 'package' }));

    const out = join(root, 'out');
    const { stdout } = await runFile(process.execPath, [
        join(REPO_ROOT, 'scripts', 'bundle', 'pack.mjs'),
        '--fixture',
        '--hapi-dsh-tgz', hapiTgz,
        '--out', out,
        '--tmp', join(root, 'scratch'),
        '--json',
    ], { cwd: REPO_ROOT, maxBuffer: 32 * 1024 * 1024 });
    const summary = JSON.parse(stdout) as { bundle: string };

    const dshHome = join(root, 'dsh-home');
    const archiveBytes = await readFile(summary.bundle);
    const sha256 = digest.sha256Bytes(archiveBytes);
    const corruptTarget = join(release.stateRoot(dshHome), 'bundles', sha256.slice(0, 16));
    // Simulate a partial/corrupt target directory left behind without package/manifest.json
    await mkdir(join(corruptTarget, 'package'), { recursive: true });
    await writeFile(join(corruptTarget, 'package', 'stale.tmp'), 'partial');

    const bundleRoot = await extractBundleTarball({ file: summary.bundle, dshHome });
    assert.ok((await readFile(join(bundleRoot, 'manifest.json'), 'utf8')).includes('hapi-dsh-bundle'));
});

// ============================================================================
// BUG 12: src/workspace/read-sync.ts — SourceReadSync.heads permanently caches
// transient null head across reconnect() without self-healing
// ============================================================================
test('Bug 12: SourceReadSync.reconnect evicts transiently poisoned null heads so unread state and markSeen self-heal', async t => {
    const scope = { accountId: 'acct-sync', origin: 'https://workspace.fixture' };
    const route: AppSourceRoute = { kind: 'local-dsh', hostId: 'local', sessionId: 'sess-restart' };
    const storage = new BrowserStorage();
    const sidebar = new SidebarState(storage, 'audit-sidebar');
    const row = { id: 'sess-restart', hostId: 'local', updatedAt: 100 };
    const snapshot = { catalog: { byId: { 'sess-restart': row } } };
    const controller = {
        sidebar,
        options: { storageKey: 'audit-read-sync', storage },
        getSnapshot: () => snapshot,
        store: { focusedPane: () => ({ resource: { kind: 'chat', sessionId: 'sess-restart' } }) },
        subscribe: () => () => {},
        report: () => {},
    } as unknown as WorkspaceController;

    const readService = new ReadStateService({ path: ':memory:' });
    const ctx = { scope, authorizeSource() {} };
    // Pre-seed seen watermark at seq=10, at=50 (older than catalog updatedAt=100 so resolveHeads queries headForRow)
    await readService.appReadStateWrite(ctx, {
        source: route,
        deviceId: 'dev-1',
        operationId: 'seed-1',
        expectedRevision: 0,
        intent: { kind: 'seen', position: { kind: 'dsh', seq: 10 }, at: 50 },
    });

    const api: AppReadApi = {
        appReadState: async req => ({ ok: true, value: await readService.appReadState(ctx, req) }),
        appReadStates: async req => ({ ok: true, value: await readService.appReadStates(ctx, req) }),
        appReadStateWrite: async req => ({ ok: true, value: await readService.appReadStateWrite(ctx, req) }),
    };

    let headAvailable = false;
    let headQueries = 0;
    const sync = new SourceReadSync(controller, api, {
        scope,
        deviceId: 'dev-1',
        routeForRow: row => row.id === 'sess-restart' ? route : null,
        headForRow: async () => {
            headQueries++;
            // Simulate transient restart returning null head first, then real head seq=15 after recovery
            return headAvailable ? { position: { kind: 'dsh', seq: 15 }, at: 100 } : null;
        },
    });
    t.after(() => { sync.dispose(); readService.close(); });

    // 1. During transient restart, headForRow returns null -> poisons heads cache with { updatedAt: 100, value: null }
    await sync.refresh();
    await delay(20);
    assert.equal(headQueries, 1);

    // 2. Host recovers and client triggers reconnect(); updatedAt is STILL 100 (idle session)
    headAvailable = true;
    sync.reconnect();
    await delay(40);

    assert.ok(headQueries >= 2, 'reconnect() must evict poisoned null heads so headForRow is re-queried after recovery');
    // Unread state should now reflect seq 10 < seq 15
    controller.sidebar.requestMarkSeen('sess-restart');
    await delay(40);
    const updated = await readService.appReadState(ctx, { source: route });
    assert.equal(updated?.seen?.position.seq, 15, 'markSeen must self-heal after reconnect() instead of staying permanently unavailable');
});
