import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import { mountCompatibilityRoutes } from '../src/hub/compatibility-routes.ts';

test('authenticated compatibility probes and editor icons are served by the pinned Host router', async t => {
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    ctx.on('webserver/authorize', (req, policy) => policy === 'anonymous' ? {kind:'allow'} :
        (req.headers instanceof Headers ? req.headers.get('cookie') : req.headers.cookie) === 'session=test' ? {kind:'allow', peer:{signal:new AbortController().signal} as never} : {kind:'deny',status:401});
    await ctx.plugin(WebServer, WebServer.Config({ host: '127.0.0.1', port: 0 }));
    const server = ctx.webServer;
    const remove = mountCompatibilityRoutes(server, req => req.headers.cookie === 'session=test' ? undefined : 401, false);
    t.after(remove);
    const get = (path: string) => fetch(server.getOrigin() + path, { headers: { cookie: 'session=test' } });
    assert.equal((await fetch(server.getOrigin() + '/open-in-app/icon/vscode')).status, 401);
    for (const id of ['vscode', 'unknown-editor']) {
        const reply = await get('/open-in-app/icon/' + id);
        assert.equal(reply.status, 200);
        assert.equal(reply.headers.get('content-type'), 'image/svg+xml');
        assert.equal(reply.headers.get('cache-control'), 'public, max-age=86400');
        assert.match(await reply.text(), /viewBox="0 0 24 24"/);
    }
    const providers = await get('/api/v1/auth/oauth/providers');
    assert.equal(providers.status, 200);
    assert.deepEqual(await providers.json(), { providers: [], items: [], capabilities: { devicePairing: false } });
    const catalog = await fetch(server.getOrigin() + '/api/hapi/catalog', { method: 'POST', headers: { cookie: 'session=test' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'catalog-fixture', method: 'hapi/catalog', payload: { args: {} } }) });
    assert.equal(catalog.status, 200);
    assert.deepEqual(await catalog.json(), { type: 'server-response', rpcId: 'catalog-fixture', result: { ok: true, value: {
        hubId: 'hhpi', connected: true, machines: [], sessions: [], hosts: [], hostsComplete: false,
    } } });
    for (const endpoint of ['companion', 'sessions/deletion', 'inventory', 'contributions', 'capabilities', 'plugin-config']) {
        const path = '/dsh-go/v1/' + endpoint;
        server.register({ kind: 'exact', path, handler(_req, res) { res.end('bridge'); } });
        assert.equal(await (await get(path)).text(), 'bridge');
    }
});
