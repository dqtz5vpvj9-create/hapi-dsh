import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'

test('Go bridge on RC2 keeps host peer dispatch and checks the owner for plugin inventory', async t => {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    ctx.on('webserver/authorize', req => req.headers.cookie ? { kind: 'allow', peer: req.headers.cookie === 'owner=1' ? peer : {...peer,principal:{kind:'guest'}} } as never : { kind: 'deny', status: 401 })
    ctx.provide('connection', { admit(req: { headers: {cookie?: string}}) {
        return req.headers.cookie === 'owner=1' ? {peer} : {rejection: 403}
    }} as never)
    await ctx.plugin(WebServer, WebServer.Config({ host: '127.0.0.1', port: 0 }))
    const server = ctx.webServer
    server.register({kind:'exact',path:'/check',handler(_req,res,identity){res.end(identity === peer ? 'yes' : 'no')}})
    const bridge = await import(new URL('../../dsh-Go/runtime/bridge/dsh-go-bridge/lib/index.js', import.meta.url).href)
    await ctx.plugin(bridge,{persist:false})
    const get = (path:string,cookie='owner=1') => fetch(server.getOrigin()+path,{headers:cookie?{cookie}:{}})
    assert.equal(await (await get('/check')).text(),'yes')
    const path = '/dsh-go/v1/inventory'
    assert.equal((await get(path,'')).status,401)
    assert.equal((await get(path,'guest=1')).status,403)
    const data = await (await get(path)).json()
    assert.equal(data.routeGuard,true)
    assert.equal(data.routeGuardMode,'host')
    assert.equal((await get('/dsh-go/v1/contributions')).status,200)
})
