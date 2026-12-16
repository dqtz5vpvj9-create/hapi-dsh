import { useEffect, useState, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SourceRepositories } from '../workspace/source-api.ts'
import { forgePlugin } from './source-forge.ts'
import { followTerminalStyles } from './source-terminal/module-styles.ts'
import { userErrorText } from './error-policy.ts'

// Only the repository choice belongs to the source. DSH mounts the complete
// Changes tab with its own stores, menus, diff, permissions and subscriptions.
export function SourceRepository({ctx,id,children}:{ctx:Context;id:string;children:ReactNode}) {
    const zh=ctx.locale.getSnapshot().active.startsWith('zh')
    const [list,setList]=useState<SourceRepositories>()
    const [chosen,setChosen]=useState('')
    const [error,setError]=useState('')
    const [revision,reload]=useState(0)
    const styles=useRef<HTMLStyleElement>(null)
    useLayoutEffect(()=>{
        if (chosen && styles.current) return followTerminalStyles(ctx.modules,styles.current,forgePlugin)
    },[chosen])
    function select(data:SourceRepositories,path:string) {
        ctx.get('hapiForgeSelection')!.set(id,{sessionId:id,workspaceId:data.workspaceId,path})
        setChosen(path)
    }
    useEffect(()=>{
        const abort=new AbortController()
        setError(''); setList(undefined)
        void (async()=>{
            const result=await ctx.get('remote.sourceWorkspace')!.repositories({sessionId:id},abort.signal)
            if(abort.signal.aborted)return
            if(!result.ok)throw result.error
            const data=result.value
            setList(data)
            if (data.paths.length===1) select(data,data.paths[0]!)
        })().catch(e=>{if(!abort.signal.aborted)setError(userErrorText(e instanceof Error?e.message:String(e),ctx.locale.getSnapshot().active))})
        return ()=>{abort.abort();ctx.get('hapiForgeSelection')?.delete(id)}
    },[id,revision])
    if(chosen) return <><style ref={styles}/>{chosen!=='.' && <small style={{padding:'6px 12px',overflowWrap:'anywhere'}}>{chosen}</small>}{children}</>
    return <div style={{padding:16,overflow:'auto',display:'grid',gap:10,justifyItems:'start'}}>
        {list && <small style={{overflowWrap:'anywhere'}}>{list.root}</small>}
        {error ? <span role="alert">{error}</span> : !list ? <span role="status">{zh?'正在查找仓库…':'Finding repositories…'}</span> :
            list.paths.length ? <><strong>{zh?'选择仓库':'Choose a repository'}</strong>
                {list.paths.map(path=><Button key={path} data-agent-id="dsh.web.git.repository" variant="outline" onClick={()=>select(list,path)}>{path}</Button>)}</>
                : <span>{zh?'当前目录和下两级目录中没有找到 Git 仓库。':'No Git repository found here or within two levels.'}</span>}
        {(error||list?.paths.length===0)&&<Button variant="outline" onClick={()=>reload(x=>x+1)}>{zh?'重新查找':'Try again'}</Button>}
    </div>
}
