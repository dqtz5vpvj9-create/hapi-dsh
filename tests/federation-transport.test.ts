/** Real TCP/HTTP/WebSocket transport tests with a deliberately small fake DSH application. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { WebSourceCarrier } from '@dsh-remote/native-runtime/web/carrier';
import { FederationHub, type FederationMount } from '../src/hub/federation.ts';
import { addPairing, readPairingStore, revokePairing } from '../src/hub/federation-credentials.ts';
import { deliverSocketData } from '../src/runner/tunnel.ts';
import { RunnerClient } from '../src/runner/client.ts';
import { createRunnerConfig } from '../src/runner/config.ts';
import { bootstrapPayload } from '../src/runner/index.ts';
import { parseFrame, validateUpstreamPath } from '../src/runner/protocol.ts';
import { runtimeIdentity } from '../src/runner/identity.ts';
import { DSH_VERSION } from '../src/cli/config.ts';

test('a migrated source cannot start a competing legacy carrier or request its credentials', async () => {
    const config = createRunnerConfig('https://unused.invalid', { id: 'remote-owned' });
    config.carrier = 'remote';
    let statusCalls = 0, authenticationCalls = 0;
    const runner = new RunnerClient({ config, origin: 'http://127.0.0.1:1',
        authenticatedUrl() { authenticationCalls++; throw Error('Legacy authentication must not run'); },
        status() { statusCalls++; },
    });
    assert.throws(() => runner.start(), /Remote owns this source transport/);
    await runner.stop();
    assert.equal(statusCalls, 0);
    assert.equal(authenticationCalls, 0);
});

async function until(condition: () => boolean, message: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!condition()) { if (Date.now() >= deadline) throw new Error(message); await delay(10); }
}

async function transportFixture(t: TestContext, options: { httpIdleTimeoutMs?: number; compressed?: boolean; bootstrap?: (response: ServerResponse) => void } = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'hapi-dsh-federation-'));
    const credentialsFile = join(directory, 'pairings.json');
    const id = 'fixture-machine-a';
    const token = await addPairing(credentialsFile, id, 'Fixture workstation');
    const upstreamHeaders: IncomingMessage['headers'][] = [];
    let mutationCount = 0;
    let compressedChunks = 0, compressedStreamClosed = false;
    const upstreamSockets = new WebSocketServer({ noServer: true,
        handleProtocols: (offered) => offered.has('plugin-v2') ? 'plugin-v2' : offered.values().next().value ?? false });
    const upstream = createServer((request, response) => {
        if (request.url?.startsWith('/?token=fixture-launch')) {
            response.writeHead(303, { 'set-cookie': 'dsh-auth-fixture=private-runner-cookie; HttpOnly; Path=/', location: './' }); response.end(); return;
        }
        upstreamHeaders.push(request.headers);
        if (request.headers.cookie !== 'dsh-auth-fixture=private-runner-cookie') { response.writeHead(401); response.end(); return; }
        if (request.url === '/hapi-dsh/bootstrap' && options.bootstrap) { options.bootstrap(response); return; }
        if (request.url === '/open-in-app/apps') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ apps: [{ id: 'fixture-editor', name: 'Fixture editor' }] })); return;
        }
        if (request.url === '/plugins/large-json') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ value: 'bounded-compressed-response\n'.repeat(100_000) })); return;
        }
        if (request.url === '/plugins/compressed-stream') {
            response.writeHead(200, { 'content-type': 'text/plain' });
            const chunk = randomBytes(64 * 1024).toString('hex');
            const timer = setInterval(() => {
                response.write(chunk); compressedChunks++;
                if (compressedChunks === 64) { clearInterval(timer); response.end(); }
            }, 10);
            response.once('close', () => { compressedStreamClosed = true; clearInterval(timer); });
            return;
        }
        if (request.url === '/open-in-app/icon/unknown') { response.writeHead(404); response.end('missing'); return; }
        if (request.url === '/api/settings/describe') { response.writeHead(502); response.end(); return; }
        if (request.url === '/api/hhpi/catalog' || request.url === '/api/hhpi/read?hang=1' || request.url === '/api/hhpi/nativeCall?hang=1') return; // Half-open transport or slow RPC with no response headers.
        if (request.url === '/api/mutate') {
            void (async () => { for await (const _part of request) { /* consume request before committing */ } mutationCount++; })();
            return;
        }
        if (request.method === 'GET' && request.url?.startsWith('/plugins/??bundle.js&rev=')) {
            response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
            response.end(`export const rev = ${JSON.stringify(request.url)};\n`); return;
        }
        if (request.url === '/api/long-stream') {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            let sequence = 0;
            const timer = setInterval(() => {
                response.write(`data: ${++sequence}\n\n`);
                if (sequence === 8) { clearInterval(timer); response.end(); }
            }, 60);
            response.once('close', () => clearInterval(timer));
            return;
        }
        void (async () => {
            const chunks: Buffer[] = [];
            for await (const part of request) chunks.push(Buffer.from(part));
            response.writeHead(200, { 'content-type': 'application/octet-stream', 'x-fixture-path': request.url ?? '/' });
            response.end(Buffer.concat(chunks));
        })();
    });
    upstream.on('upgrade', (request, socket, head) => {
        if (request.headers.cookie !== 'dsh-auth-fixture=private-runner-cookie') { socket.destroy(); return; }
        upstreamSockets.handleUpgrade(request, socket, head, (peer) => {
            peer.on('error', () => {});
            peer.on('message', (data, binary) => {
                if (!binary && data.toString() === 'fixture-close') peer.close(4004, 'plugin-specific-close');
                else if (!binary && data.toString() === 'fixture-trailing') {
                    peer.send('last-but-one'); peer.send('last'); peer.close(4004, 'finished');
                } else peer.send(data, { binary });
            });
        });
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress && typeof upstreamAddress === 'object');
    const origin = `http://127.0.0.1:${upstreamAddress.port}`;
    const routes: Array<Parameters<FederationMount['webServer']['register']>[0]> = [];
    const upgrades = new Map<string, (request: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>>();
    const serve = (request: IncomingMessage, response: ServerResponse): void => {
        const pathname = new URL(request.url ?? '/', 'http://fixture').pathname;
        const route = routes.find((entry) => entry.kind === 'exact' ? entry.path === pathname : pathname === entry.path || pathname.startsWith(`${entry.path}/`));
        if (!route) { response.writeHead(404); response.end(); return; }
        Promise.resolve(route.handler(request, response)).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
    };
    // This is the actual middleware installed by the pinned official Web server,
    // including its write() wrapper which intentionally ignores callbacks.
    const compression = options.compressed ? (createRequire(import.meta.url)('compression') as () =>
        (request: IncomingMessage, response: ServerResponse, next: () => void) => void)() : undefined;
    const server = createServer((request, response) => compression
        ? compression(request, response, () => serve(request, response)) : serve(request, response));
    server.on('upgrade', (request, socket, head) => {
        const handler = upgrades.get(new URL(request.url ?? '/', 'http://fixture').pathname);
        if (handler) void Promise.resolve(handler(request, socket, head)).catch(() => socket.destroy());
        else socket.destroy();
    });
    const hub = new FederationHub({ credentialsFile, prewarmRunner: Boolean(options.bootstrap), ...(options.httpIdleTimeoutMs === undefined ? {} : { httpIdleTimeoutMs: options.httpIdleTimeoutMs }) });
    await hub.mount({
        authorize: (request) => request.headers.cookie === 'fixture-main-dsh=authorized' ? undefined : 401,
        webServer: {
            register: (route) => { routes.push(route); return () => { routes.splice(routes.indexOf(route), 1); }; },
            registerUpgrade: (route) => { upgrades.set(route.path, route.handler); return () => { upgrades.delete(route.path); }; },
        },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const runnerConfig = createRunnerConfig(base, { id, name: 'Fixture workstation', token });
    const runners: RunnerClient[] = [];
    const connectRunner = async (): Promise<RunnerClient> => {
        const runner = new RunnerClient({ config: runnerConfig, origin, authenticatedUrl: (local) => `${local}/?token=fixture-launch` });
        runners.push(runner);
        runner.start();
        await until(() => hub.listMachines().some((machine) => machine.id === id && machine.online), 'Runner did not become online');
        return runner;
    };
    t.after(async () => {
        await Promise.all(runners.map((runner) => runner.stop()));
        await hub.close();
        for (const peer of upstreamSockets.clients) peer.terminate();
        upstreamSockets.close();
        server.closeAllConnections(); upstream.closeAllConnections();
        await Promise.all([server, upstream].map((instance) => new Promise<void>((resolve) => instance.close(() => resolve()))));
        await rm(directory, { recursive: true, force: true });
    });
    const runner = await connectRunner();
    let carrier: WebSourceCarrier | undefined;
    let closeRemote: (() => void) | undefined;
    let remoteOnline = true;
    const cutoverRemote = () => hub.bindRemote({ serverUrl: 'https://remote.fixture', hosts: [{ hostId: id, deviceId: 'remote-device', identityKey: 'pinned-key' }] }, {
        async authorizeThroughHost() {},
        async webForHost(device, key) {
            assert.equal(device, 'remote-device'); assert.equal(key, 'pinned-key');
            if (!remoteOnline) throw new Error('Remote offline');
            carrier = new WebSourceCarrier({ origin, authenticatedUrl: local => `${local}/?token=fixture-launch` }, runtimeIdentity({ dshVersion: DSH_VERSION }));
            const current = carrier;
            return { call: input => current.call(input), onClose(listener) { closeRemote = listener; return () => { if (closeRemote === listener) closeRemote = undefined; }; } };
        },
    });
    t.after(() => carrier?.close());
    return { cutoverRemote, dropRemote() { remoteOnline = false; carrier?.close(); closeRemote?.(); },
        recoverRemote() { remoteOnline = true; }, base, id, origin, runner, hub, connectRunner, credentialsFile, upstreamHeaders, get mutationCount() { return mutationCount; },
        get compressedChunks() { return compressedChunks; }, get compressedStreamClosed() { return compressedStreamClosed; },
        get upstreamSocketCount() { return upstreamSockets.clients.size; },
        headers: { cookie: 'fixture-main-dsh=authorized' } };
}

test('reverse federation forwards streaming bytes, opaque plugin paths, and isolates transport credentials', async (t) => {
    const fixture = await transportFixture(t);
    const payload = Buffer.alloc(1024 * 1024 + 17, 0xab);
    const response = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/plugins/??example/client.js&rev=fixture`, {
        method: 'POST', headers: { ...fixture.headers, authorization: 'Bearer browser-value-must-not-propagate' }, body: payload,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
    assert.equal(response.headers.get('x-fixture-path'), '/plugins/??example/client.js&rev=fixture');
    assert.ok(fixture.upstreamHeaders.every((headers) => headers.authorization === undefined));
    assert.ok(fixture.upstreamHeaders.every((headers) => headers.cookie === 'dsh-auth-fixture=private-runner-cookie'));
    const denied = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/api/read`);
    assert.equal(denied.status, 401);
    const machines = await fetch(`${fixture.base}/hapi-dsh/machines`, { headers: fixture.headers }).then((reply) => reply.json()) as { machines: Array<{ id: string; online: boolean }> };
    assert.equal(machines.machines[0]?.id, fixture.id);
    assert.equal(machines.machines[0]?.online, true);
    assert.ok(!JSON.stringify(machines).includes('tokenHash'));
});

test('official compression completes small JSON and drains large responses without waiting for dropped write callbacks', async (t) => {
    const fixture = await transportFixture(t, { compressed: true });
    const options = { headers: { ...fixture.headers, 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(5000) };
    const small = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/open-in-app/apps`, options);
    assert.equal(small.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(await small.json(), { apps: [{ id: 'fixture-editor', name: 'Fixture editor' }] });
    const large = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/plugins/large-json`, options);
    assert.equal(large.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(await large.json(), { value: 'bounded-compressed-response\n'.repeat(100_000) });
    assert.equal(fixture.hub.listMachines()[0]?.online, true);
});

test('closing a compressed response releases the pending writer without dropping or replaying other Runner channels', async (t) => {
    const fixture = await transportFixture(t, { compressed: true });
    const abort = new AbortController();
    const response = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/plugins/compressed-stream`, {
        headers: { ...fixture.headers, 'accept-encoding': 'gzip' }, signal: abort.signal,
    });
    const reader = response.body!.getReader();
    await reader.read(); abort.abort();
    await reader.cancel().catch(() => {});
    await until(() => fixture.compressedStreamClosed, 'Aborted compressed stream retained its source request');
    assert.ok(fixture.compressedChunks > 0 && fixture.compressedChunks < 64);
    const recovered = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/open-in-app/apps`, {
        headers: { ...fixture.headers, 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { apps: [{ id: 'fixture-editor', name: 'Fixture editor' }] });
    assert.equal(fixture.hub.listMachines()[0]?.online, true);
    assert.equal(fixture.mutationCount, 0);
});

test('full duplex official-style WebSocket messages survive the reverse transport', async (t) => {
    const fixture = await transportFixture(t);
    const url = new URL(`${fixture.base}/hapi-dsh/socket`);
    url.protocol = 'ws:';
    url.searchParams.set('machine', fixture.id);
    url.searchParams.set('path', '/api/remote.mux');
    const browser = new WebSocket(url, { headers: fixture.headers });
    browser.on('error', () => {});
    t.after(() => browser.terminate());
    await once(browser, 'open');
    const textReply = once(browser, 'message');
    browser.send(JSON.stringify({ type: 'open', endpoint: '$events', interactions: 'answer' }));
    const [text, binary] = await textReply;
    assert.equal(binary, false);
    assert.deepEqual(JSON.parse(String(text)), { type: 'open', endpoint: '$events', interactions: 'answer' });
    const binaryReply = once(browser, 'message');
    browser.send(Buffer.from([0, 255, 128, 10]));
    const [value, isBinary] = await binaryReply;
    assert.equal(isBinary, true);
    assert.deepEqual(Buffer.from(value), Buffer.from([0, 255, 128, 10]));
    const close = once(browser, 'close');
    browser.send('fixture-close');
    const [code, reason] = await close;
    assert.equal(code, 4004);
    assert.equal(reason.toString(), 'plugin-specific-close');
});

test('a failed endpoint write closes only its channel and another socket still receives data', async () => {
    let terminated = false, received = '';
    const bad = { readyState: WebSocket.OPEN, send(_data: Buffer, _options: object, done: (error: Error) => void) { done(new Error('socket closed')) }, terminate() { terminated = true } };
    const good = { readyState: WebSocket.OPEN, send(data: Buffer, _options: object, done: () => void) { received = data.toString(); done() } };
    const frame = { type: 'data' as const, id: 'socket', ticket: 'ticket', lane: 'socket' as const, data: Buffer.from('next') };
    await deliverSocketData(bad as unknown as WebSocket, frame);
    await deliverSocketData(good as unknown as WebSocket, frame);
    assert.ok(terminated); assert.equal(received, 'next');
});

test('a closing upstream delivers all trailing messages before the close frame', async t => {
    const f = await transportFixture(t);
    const url = new URL('/hapi-dsh/socket', f.base); url.protocol = 'ws:';
    url.searchParams.set('machine', f.id); url.searchParams.set('path', '/api/remote.mux');
    const socket = new WebSocket(url, { headers: f.headers }); t.after(() => socket.terminate());
    await once(socket, 'open');
    const seen: string[] = []; socket.on('message', data => seen.push(data.toString()));
    const closed = once(socket, 'close');
    socket.send('fixture-trailing');
    assert.equal((await closed)[0], 4004);
    assert.deepEqual(seen, ['last-but-one', 'last']);
});

test('the browser receives the real upstream plugin WebSocket subprotocol', async (t) => {
    const fixture = await transportFixture(t);
    const url = new URL(`${fixture.base}/hapi-dsh/socket`);
    url.protocol = 'ws:';
    url.searchParams.set('machine', fixture.id);
    url.searchParams.set('path', '/plugin/socket');
    const browser = new WebSocket(url, ['plugin-v1', 'plugin-v2'], { headers: fixture.headers });
    browser.on('error', () => {});
    t.after(() => browser.terminate());
    await once(browser, 'open');
    assert.equal(browser.protocol, 'plugin-v2');
    const reply = once(browser, 'message');
    browser.send('using-the-negotiated-protocol');
    assert.equal(String((await reply)[0]), 'using-the-negotiated-protocol');
});

test('a rejected browser WebSocket handshake releases the already opened upstream channel', async (t) => {
    const fixture = await transportFixture(t);
    const url = new URL(`${fixture.base}/hapi-dsh/socket`);
    url.searchParams.set('machine', fixture.id);
    url.searchParams.set('path', '/plugin/socket');
    const status = await new Promise<number>((resolve, reject) => {
        const request = httpRequest(url, { headers: { ...fixture.headers, connection: 'Upgrade', upgrade: 'websocket',
            'sec-websocket-version': '13', 'sec-websocket-key': 'invalid-browser-key' } }, response => {
            response.resume(); resolve(response.statusCode ?? 0);
        });
        request.on('error', reject);
        request.end();
    });
    assert.equal(status, 400);
    await until(() => fixture.upstreamSocketCount === 0, 'Rejected handshake leaked its upstream socket');
});

test('active HTTP event streams outlive the idle timeout without being truncated', async (t) => {
    const fixture = await transportFixture(t, { httpIdleTimeoutMs: 200 });
    const response = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/api/long-stream`, { headers: fixture.headers });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /data: 8/);
});

test('a committed mutation interrupted by Runner loss is never replayed after reconnect', async (t) => {
    const fixture = await transportFixture(t);
    const response = fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/api/mutate`, { method: 'POST', headers: fixture.headers, body: 'commit-once' });
    await until(() => fixture.mutationCount === 1, 'The upstream did not receive the mutation');
    await fixture.runner.stop();
    assert.equal((await response).status, 502);
    await until(() => !fixture.hub.listMachines()[0]?.online, 'The Hub did not mark its Runner offline');
    assert.equal(fixture.hub.hostsComplete, true, 'a disconnected Runner remains in the complete pairing inventory');
    await fixture.connectRunner();
    await delay(100);
    assert.equal(fixture.mutationCount, 1);
});

test('pairing revocation closes the authenticated Runner and removes its catalog entry', async (t) => {
    const fixture = await transportFixture(t);
    const store = await readPairingStore(fixture.credentialsFile);
    assert.equal(store.machines.length, 1);
    assert.match(store.machines[0]!.tokenHash, /^[0-9a-f]{64}$/);
    await revokePairing(fixture.credentialsFile, fixture.id);
    await fixture.hub.refreshCredentials();
    assert.deepEqual(fixture.hub.listMachines(), []);
    assert.equal(fixture.hub.hostsComplete, true, 'a successfully read revocation is authoritative');
    const response = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/api/read`, { headers: fixture.headers });
    assert.equal(response.status, 404);
});

test('an unreadable pairing policy fails closed for active Runner connections', async (t) => {
    const fixture = await transportFixture(t);
    await writeFile(fixture.credentialsFile, '{invalid-json', { mode: 0o600 });
    await assert.rejects(fixture.hub.refreshCredentials());
    assert.deepEqual(fixture.hub.listMachines(), []);
    assert.equal(fixture.hub.hostsComplete, false, 'a policy read failure cannot masquerade as explicit unpairing');
    const response = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/api/read`, { headers: fixture.headers });
    assert.equal(response.status, 404);
});

test('Runner bootstrap exports only official safe JSON globals and keeps the original module graph', () => {
    const graph = { rev: 'fixture-revision', entries: [], batches: [] };
    const payload = bootstrapPayload({ connection: { browserPeer: { principal: { kind: 'owner' } } as import('@deepseek-ai/dsh-typert-protocol').PeerScope }, clientModules: { graph: () => graph }, webServer: {
        collectIndexInjections: () => [
            { kind: 'global', name: '__DSH_CONNECTION_RECOVERY__', value: { backoffBaseMs: 200 } },
            { kind: 'global', name: '__HHPI_STORAGE_SCOPE__', value: 'synthetic-authenticated-installation-account' },
            { kind: 'global', name: 'private-token', value: 'fixture-private' },
            { kind: 'script', value: 'throw new Error("must not execute")' },
        ],
        getOrigin: () => 'http://127.0.0.1', register: () => () => {},
    } });
    assert.equal(payload.graph, graph);
    assert.deepEqual(payload.globals, { __DSH_CONNECTION_RECOVERY__: { backoffBaseMs: 200 }, __HHPI_STORAGE_SCOPE__: 'synthetic-authenticated-installation-account' });
    assert.ok(!JSON.stringify(payload).includes('fixture-private'));
});

test('wire parser rejects non-local paths, unknown messages, and invalid headers', () => {
    for (const path of ['https://outside.example.test', '//outside.example.test', '/api\\other', '/api\r\nx: y']) assert.throws(() => validateUpstreamPath(path));
    assert.throws(() => parseFrame(JSON.stringify({ type: 'execute-shell', id: 'fixture' })));
    assert.throws(() => parseFrame(JSON.stringify({ type: 'http-open', id: 'fixture', method: 'GET', path: '/api', headers: [['x-value', 'a\r\nb']] })));
});


test('a Runner whose runtime identity differs is rejected before any business frame', async (t) => {
    const fixture = await transportFixture(t);
    const secondId = 'fixture-machine-b';
    const secondToken = await addPairing(fixture.credentialsFile, secondId, 'Second workstation');
    const config = createRunnerConfig(fixture.base, { id: secondId, name: 'Second workstation', token: secondToken });
    const identity = { ...runtimeIdentity({ dshVersion: DSH_VERSION }), upstreamVersion: '0.0.0-incompatible' };
    const runner = new RunnerClient({ config, origin: fixture.origin,
        authenticatedUrl: (local) => `${local}/?token=fixture-launch`, identity });
    const forwardedBefore = fixture.upstreamHeaders.length;
    try {
        runner.start();
        await delay(500);
        // The Hub must not admit a mismatched identity...
        assert.equal(fixture.hub.listMachines().some((machine) => machine.id === secondId && machine.online), false,
            'a mismatched Runner identity must never appear online');
        // ...and no business frame may reach the fake DSH application.
        const denied = await fetch(`${fixture.base}/hapi-dsh/machine/${secondId}/api/read`, { headers: fixture.headers });
        assert.notEqual(denied.status, 200);
        await denied.body?.cancel();
        assert.equal(fixture.upstreamHeaders.length, forwardedBefore, 'mismatched identity must forward zero frames');
    } finally {
        await runner.stop();
    }
});


test('Remote Web cutover retains opaque bytes and rejects legacy fallback after a committed write loses its reply', async t => {
    const fixture = await transportFixture(t);
    const unbind = fixture.cutoverRemote(); t.after(unbind);
    await until(() => fixture.hub.listMachines()[0]?.online === true, 'Remote source did not become online');
    const payload = Buffer.alloc(3 * 1024 * 1024 + 19, 91);
    const reply = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/plugins/client.js?rev=source`, {
        method: 'POST', headers: fixture.headers, body: payload, signal: AbortSignal.timeout(5000),
    });
    assert.equal(reply.status, 200); assert.deepEqual(Buffer.from(await reply.arrayBuffer()), payload);
    const pending = fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/api/mutate`, {
        method: 'POST', headers: fixture.headers, body: 'single-write', signal: AbortSignal.timeout(5000),
    });
    await until(() => fixture.mutationCount === 1, 'Source did not accept mutation');
    fixture.dropRemote();
    assert.equal((await pending).status, 502);
    const offline = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/api/read`, { headers: fixture.headers });
    assert.equal(offline.status, 503);
    fixture.recoverRemote();
    await until(() => fixture.hub.listMachines()[0]?.online === true, 'Remote source did not recover');
    const recovered = await fetch(`${fixture.base}/hapi-dsh/machine/${fixture.id}/api/read`, { headers: fixture.headers });
    assert.equal(recovered.status, 200); await recovered.body?.cancel();
    assert.equal(fixture.mutationCount, 1);
});

test('FederationHub caches immutable rev= GET plugin bundles per machine without forwarding repeat tunnel reads', async t => {
    const fixture = await transportFixture(t);
    const unbind = fixture.cutoverRemote(); t.after(unbind);
    await until(() => fixture.hub.listMachines()[0]?.online === true, 'Remote source did not become online');
    const url = `${fixture.base}/hapi-dsh/machine/${fixture.id}/plugins/??bundle.js&rev=314d049464a4`;
    const before = fixture.upstreamHeaders.length;
    const first = await fetch(url, { headers: fixture.headers });
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    assert.match(firstBody, /rev=314d049464a4/);
    assert.equal(fixture.upstreamHeaders.length, before + 1);
    const second = await fetch(url, { headers: fixture.headers });
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(await second.text(), firstBody);
    assert.equal(fixture.upstreamHeaders.length, before + 1, 'cached immutable plugin bundle must not traverse the Runner tunnel again');
});

test('an offline Remote-only host stays addressable with HTTP 503 until unbound', async t => {
    const f = await transportFixture(t);
    const hostId = 'remote-only';
    const bind = () => f.hub.bindRemote({ serverUrl: 'https://remote.fixture', hosts: [{ hostId, deviceId: 'device', identityKey: 'key' }] }, {
        async authorizeThroughHost() {}, async webForHost() { throw new Error('Remote offline'); },
    });
    const read = async () => {
        const response = await fetch(f.base + '/hapi-dsh/machine/' + hostId + '/api/read', { headers: f.headers });
        await response.body?.cancel(); return response.status;
    };
    const old = bind();
    old();
    const current = bind();
    try {
        old();
        assert.equal(await read(), 503);
        assert.throws(bind, /already bound/);
    } finally { current(); }
    assert.equal(await read(), 404);
});


test('a half-open catalog trips the machine breaker across routes until a fresh Runner connects', async t => {
    const f = await transportFixture(t, { httpIdleTimeoutMs: 100 });
    const call = (path: string) => fetch(`${f.base}/hapi-dsh/machine/${f.id}/api/${path}`, { headers: f.headers });
    assert.equal((await call('hhpi/catalog')).status, 504);
    const before = f.upstreamHeaders.length;
    const refused = await Promise.all(['hhpi/read', 'settings/describe', 'session/list'].map(call));
    assert.deepEqual(refused.map(reply => reply.status), [503, 503, 503]);
    assert.equal(f.upstreamHeaders.length, before, 'blocked requests must not reach the tunnel');
    await f.runner.stop();
    await until(() => !f.hub.listMachines()[0]?.online, 'Runner did not disconnect');
    await f.connectRunner();
    assert.equal((await call('hhpi/read')).status, 200);
});


test('a missing proxied icon has a generic badge and an upstream 502 trips the same circuit as a timeout', async t => {
    const f = await transportFixture(t);
    const call = (path: string) => fetch(`${f.base}/hapi-dsh/machine/${f.id}/${path}`, { headers: f.headers });
    const icon = await call('open-in-app/icon/unknown');
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get('content-type'), 'image/svg+xml');
    assert.match(await icon.text(), /<svg/);
    assert.equal((await call('api/settings/describe')).status, 502);
    const before = f.upstreamHeaders.length;
    assert.equal((await call('api/session/list')).status, 503);
    assert.equal(f.upstreamHeaders.length, before);
});


test('a slow hhpi/read or hhpi/nativeCall 504 does not trip the machine-wide 503 breaker for other routes', async t => {
    const f = await transportFixture(t, { httpIdleTimeoutMs: 100 });
    const call = (path: string) => fetch(`${f.base}/hapi-dsh/machine/${f.id}/api/${path}`, { headers: f.headers });
    assert.equal((await call('hhpi/read?hang=1')).status, 504);
    assert.equal((await call('hhpi/nativeCall?hang=1')).status, 504);
    assert.equal((await call('session/list')).status, 200);
});

test('workspace loads share the online Runner bootstrap without sharing browser authorization', async t => {
    const requests: ServerResponse[] = [];
    const fixture = await transportFixture(t, { bootstrap: response => { requests.push(response); } });
    const url = `${fixture.base}/hapi-dsh/machine/${fixture.id}/hapi-dsh/bootstrap`;
    await until(() => requests.length === 1, 'missing warm bootstrap');
    requests[0]!.writeHead(503); requests[0]!.end();
    await until(() => requests[0]!.writableFinished, 'warm failure not delivered');
    await until(() => { fixture.hub.prepareWorkspace(); return requests.length >= 2; }, 'subsequent opening did not retry');
    fixture.hub.prepareWorkspace();
    assert.equal((await fetch(url)).status, 401);
    const active = fetch(url, { headers: fixture.headers, signal: AbortSignal.timeout(3000) });
    requests[1]!.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    requests[1]!.end('{"graph":{"entries":[]}}');
    assert.deepEqual(await (await active).json(), { graph: { entries: [] } });
    fixture.hub.prepareWorkspace();
    const cached = await fetch(url, { headers: fixture.headers });
    assert.equal(cached.status, 200);
    assert.equal(cached.headers.get('cache-control'), 'no-store');
    assert.equal(requests.length, 2);
});
