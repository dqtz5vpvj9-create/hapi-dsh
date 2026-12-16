import type {} from '@deepseek-ai/dsh-experimental-client-ui-forge/remote'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { isSourceSessionId } from '../remote/protocol.ts'
import { forgeMethods, type ForgeTarget, type SourceWorkspaceApi } from '../workspace/source-api.ts'
import { installNamespace } from './source-terminal-provider.ts'

export const forgePlugin = '@deepseek-ai/dsh-experimental-client-ui-forge'
export const forgeAddress = (id:string) => 'dsh-resource://forge-changes/'+encodeURIComponent(id)+'/local'
type Forge = Context['remote']['forgePanel']
type Selection = Map<string,ForgeTarget>
declare module '@deepseek-ai/cordis' {
    interface Context { hapiForgeSelection: Selection }
}

// Each isolated DSH graph owns its repository selection. No global cwd and no
// inferred repository for a write. Non-source calls keep the original receiver.
export function routeForge(ordinary:Forge, source:SourceWorkspaceApi, selection:Selection):Forge {
    const overrides = new Map<string,Function>()
    for (const method of forgeMethods) {
        overrides.set(method, (id:SessionId,...args:unknown[])=>{
            if (!isSourceSessionId(id)) return Reflect.apply(ordinary[method],ordinary,[id,...args])
            const target = selection.get(id)
            if (target) return Reflect.apply(source[method],source,[target,...args])
            // Conversation decorations can subscribe before opening Changes. Never
            // start an agent, probe subdirectories or fall back to the display Host.
            if (method==='follow') {
                const signal = args[0] as AbortSignal
                const stop = new AbortController()
                const wait = AbortSignal.any([signal,stop.signal])
                return Object.assign((async function* () {
                    if (!wait.aborted) await new Promise<void>(done=>wait.addEventListener('abort',()=>done(),{once:true}))
                })(),{dispose:()=>stop.abort()})
            }
            if (method==='refresh'||method==='revisit') return Promise.resolve({ok:true,value:undefined})
            throw new Error('Choose a source repository in Changes')
        })
    }
    return new Proxy({} as Forge,{get:(_,name)=>typeof name==='string' && overrides.has(name) ? overrides.get(name) : Reflect.get(ordinary,name)})
}

export async function installForge(ctx:Context) {
    const selection:Selection = new Map()
    const release=ctx.reflect.provide('hapiForgeSelection',selection)
    try {
        const stop=await installNamespace(ctx,forgePlugin,'hhpi:source-forge','remote.forgePanel','remote.sourceWorkspace',
            owner=>routeForge(owner.remote.forgePanel,owner.remote.sourceWorkspace,selection))
        return async()=>{await stop(); release()}
    } catch(error) {release();throw error}
}
