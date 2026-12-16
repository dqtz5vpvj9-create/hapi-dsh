/** Resolve the installed official Client factory graph in a Node contract.
 * The loader is the boundary fixture; the package factories are unmodified. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

export function clientDependencies(fallback: (id: string) => unknown): (id: string) => unknown {
  const loaded = new Map<string, unknown>()
  const resolve = (id: string): unknown => {
    if (loaded.has(id)) return loaded.get(id)
    const file = require.resolve(id)
    if (!file.endsWith('.js')) return fallback(id)
    const code = readFileSync(file, 'utf8')
    if (!code.trimStart().startsWith('window.__ModuleLoader__.load(')) return fallback(id)
    type Registration = { chunk?: string; factory(resolve: (id: string) => unknown): unknown }
    let registration: Registration | undefined
    const chunks = new Map<string, Registration>()
    const target = globalThis.window ?? {}
    const previous = Object.getOwnPropertyDescriptor(target, '__ModuleLoader__')
    Object.defineProperty(target, '__ModuleLoader__', { configurable: true, value: { load(value: Registration) { if (value.chunk) chunks.set('./' + value.chunk, value); else registration = value } } })
    try { new Function('window', code)(target) }
    finally {
      if (previous) Object.defineProperty(target, '__ModuleLoader__', previous)
      else Reflect.deleteProperty(target, '__ModuleLoader__')
    }
    if (!registration) throw new Error(`No installed Client registration for ${id}`)
    const modules = new Map<string, unknown>()
    const childResolve = (child: string): unknown => {
      if (modules.has(child)) return modules.get(child)
      const chunk = chunks.get(child)
      if (!chunk) return resolve(child.startsWith('.') ? createRequire(file).resolve(child) : child)
      const value = chunk.factory(childResolve)
      modules.set(child, value)
      return value
    }
    const value = registration.factory(childResolve)
    loaded.set(id, value)
    return value
  }
  return Object.assign(resolve, fallback)
}
