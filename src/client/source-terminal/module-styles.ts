import type { ClientModuleLoader, ClientModuleRecord } from '@deepseek-ai/dsh-client-modules/client'

export const terminalPackage = '@deepseek-ai/dsh-client-ui-sidebar-terminal'

/**
 * The isolated pane renders the DSH slot tree without mounting a second app.
 * The TerminalBody chunk arrives after that tree has mounted. Keep its own
 * stylesheet descriptors (including xterm.css) alive for this occurrence.
 */
export function followTerminalStyles(
  modules: Pick<ClientModuleLoader, 'activeRecords' | 'subscribeModules' | 'resolveAsset'>,
  target: HTMLStyleElement,
  packageName = terminalPackage,
): () => void {
  let previous: ClientModuleRecord[] = []
  const refresh = () => {
    const active = Array.from(modules.activeRecords()).filter(record => record.ownerId === packageName)
    if (active.length === previous.length && active.every((record, i) => record === previous[i])) return
    const sheets = new Map<string, string>()
    for (const record of active) {
      for (const [path, sheet] of Object.entries(record.meta?.().stylesheets ?? {})) {
        if (sheets.has(path)) continue
        const css = sheet.text({ asset: reference => modules.resolveAsset(reference) })
        // An inline @scope starts at the style element's parent, the official
        // terminal wrapper. Keep the package boundary for nested contributors.
        sheets.set(path, record.isolation.style
          ? `@scope to ([data-plugin]:not([data-plugin="${packageName}"])) {\n${css}\n}`
          : css)
      }
    }
    target.textContent = [...sheets.values()].join('\n')
    previous = active
  }
  const unsubscribe = modules.subscribeModules(refresh)
  try { refresh() } catch (error) { unsubscribe(); throw error }
  return () => { unsubscribe(); target.textContent = '' }
}
