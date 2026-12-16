import type { Context } from '@deepseek-ai/cordis'
import type { ClientModuleLoaderTarget } from '@deepseek-ai/dsh-client-modules/client'

type Manifest = Parameters<ClientModuleLoaderTarget['create']>[0]['staticModules'][number]
const sharedReact = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@tanstack/react-virtual']

/** Pane components use the host React dispatcher. The RC2 renderer, slots and
 * stylesheets belong to the pane's own graph, including its plugin metadata. */
export async function graphPlatform(root: Context): Promise<Manifest[]> {
    const registration = async (id: string) => {
        const exports = await root.modules.import(id, '', {})
        if (typeof exports !== 'object' || exports === null) throw new Error(`Invalid shared module ${id}`)
        const value = exports as Record<string, unknown>
        return { id, factory: () => value }
    }
    const shared = await Promise.all(sharedReact.map(registration))
    const react = await registration('@deepseek-ai/dsh-client-ui-react')
    return [
        await registration('@deepseek-ai/cordis'), await registration('zod'),
        { ...react, provides: Object.fromEntries(shared.map(({ id, factory }) => [id, factory])) },
    ]
}
