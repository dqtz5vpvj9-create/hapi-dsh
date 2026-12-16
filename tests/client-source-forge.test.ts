import assert from 'node:assert/strict'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { forgePlugin, installForge } from '../src/client/source-forge.ts'
import { SOURCE_WORKSPACE_REMOTE, forgeMethods } from '../src/workspace/source-api.ts'
import { forgeCheckout, repositories } from '@dsh-remote/native-runtime/workspace/forge-checkout'
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import type { WorkspaceBinding } from '../src/workspace/service-types.ts'

test('only official Forge gets the source checkout and the original namespace still serves ordinary sessions',async()=>{
    const ctx=new Context()
    await ctx.plugin(Loader)
    class Remote extends Service { constructor(scope:Context){super(scope,'remote')} }
    await ctx.plugin(Remote)
    const id='hhpi:machine:src:codex:native'
    const target={sessionId:id,path:'thesis',workspaceId:'one'}
    const scope={kind:'unstaged'}
    const calls:unknown[][]=[]
    const api=(origin:string)=>({localDiff:(...args:unknown[])=>calls.push([origin,...args])})
    ctx.reflect.provide('remote.forgePanel',api('ordinary') as never)
    ctx.reflect.provide('remote.sourceWorkspace',api('source') as never)
    ctx.loader.internal={version:'forge-test',paths:()=>['forge'],import:()=>({inject:['remote','remote.forgePanel'],apply(owner:Context){
        const panel=owner.remote.forgePanel
        panel.localDiff(id as never,scope as never)
        panel.localDiff('regular' as never,scope as never)
    }})} as unknown as NonNullable<Loader['internal']>
    const stop=await installForge(ctx)
    try {
        ctx.hapiForgeSelection.set(id,target)
        const entry=ctx.loader.resolve(await ctx.loader.create({name:forgePlugin}))
        await entry.fiber
        assert.deepEqual(calls,[['source',target,scope],['ordinary','regular',scope]])
        for(const method of forgeMethods){
            const d=SOURCE_WORKSPACE_REMOTE.descriptors.find(d=>d.method===method)!
            assert.equal(d.parameters[0]?.wire,'repository')
            assert.equal(d.mode==='stream',method==='follow'||method==='changesLens')
        }
    } finally { await stop();await ctx.fiber.dispose() }
})

test('nested workspaces use actual Git roots, never a symlink escape or stale binding',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'hhpi-forge-'))
    try {
        const root=join(dir,'project')
        for (const sub of ['project/thesis','project/papers/demo','outside']) {
            const folder=join(dir,sub)
            await mkdir(folder,{recursive:true})
            execFileSync('git',['init','-q',folder])
        }
        await symlink(join(dir,'outside'),join(root,'escape'),'dir')
        const binding={root,workspaceId:'one'} as WorkspaceBinding
        const signal=new AbortController().signal
        assert.deepEqual((await repositories(binding,signal)).paths,['thesis','papers/demo'])
        for(const path of ['escape','../outside','papers','/','C:/outside']){
            await assert.rejects(forgeCheckout({} as Context,binding,{workspaceId:'one',path},signal),/Invalid source|repository changed/)
        }
        await assert.rejects(forgeCheckout({} as Context,binding,{workspaceId:'old',path:'thesis'},signal),/Invalid source/)
    } finally { await rm(dir,{recursive:true,force:true}) }
})
