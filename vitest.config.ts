import { defineConfig } from 'vitest/config'
import { faults } from './tests/experience/faults.ts'
import { build } from 'esbuild'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { relative, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const utgTraceDir = process.env.HAPI_DSH_UTG_TRACE_DIR
let utgActionsByFile: Map<string, Array<{ actionId: string; line: number; event: string }>> | undefined
let utgTsMorph: { Project: new (opts: Record<string, unknown>) => unknown; SyntaxKind: Record<string, number> } | undefined

function getUtgCatalogByFile() {
  if (utgActionsByFile) return utgActionsByFile
  utgActionsByFile = new Map()
  const catalogPath = resolve(__dirname, 'specs/system-action-catalog.json')
  if (!existsSync(catalogPath)) return utgActionsByFile
  const doc = JSON.parse(readFileSync(catalogPath, 'utf8')) as { domains: { web: Array<{ actionId: string; file: string; line: number; event: string }> } }
  for (const a of doc.domains.web) {
    const list = utgActionsByFile.get(a.file) ?? []
    list.push({ actionId: a.actionId, line: a.line, event: a.event })
    utgActionsByFile.set(a.file, list)
  }
  return utgActionsByFile
}

const utgTracePlugin = utgTraceDir ? [{
  name: 'utg-runtime-handler-tracer',
  enforce: 'pre' as const,
  transform(code: string, id: string) {
    const cleanId = id.replaceAll('\\', '/').split('?', 1)[0]!
    if (!cleanId.endsWith('.tsx')) return
    const rel = relative(__dirname, cleanId).replaceAll('\\', '/')
    const targets = getUtgCatalogByFile().get(rel)
    if (!targets || targets.length === 0) return
    if (!utgTsMorph) {
      const utgReq = createRequire(resolve(__dirname, 'tooling/utg-kit/package.json'))
      utgTsMorph = utgReq('ts-morph')
    }
    const { Project, SyntaxKind } = utgTsMorph!
    const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { jsx: 4 } }) as {
      createSourceFile: (p: string, t: string) => {
        getDescendantsOfKind: (k: number) => Array<{
          getNameNode: () => { getText: () => string }
          getStartLineNumber: () => number
          getInitializer: () => { isKind: (k: number) => boolean; getExpression: () => { getStart: () => number; getEnd: () => number; getText: () => string } | undefined } | undefined
        }>
      }
    }
    const sf = project.createSourceFile(rel, code)
    const byLineEvent = new Map<string, string[]>()
    for (const t of targets) {
      const key = `${t.line}:${t.event}`
      const arr = byLineEvent.get(key) ?? []
      arr.push(t.actionId)
      byLineEvent.set(key, arr)
    }
    const edits: Array<{ start: number; end: number; replacement: string }> = []
    for (const attr of sf.getDescendantsOfKind(SyntaxKind.JsxAttribute!)) {
      const event = attr.getNameNode().getText()
      const key = `${attr.getStartLineNumber()}:${event}`
      const queue = byLineEvent.get(key)
      if (!queue || queue.length === 0) continue
      const actionId = queue.shift()!
      const init = attr.getInitializer()
      if (!init || !init.isKind(SyntaxKind.JsxExpression!)) continue
      const expr = init.getExpression()
      if (!expr) continue
      const exprText = expr.getText()
      const wrapped = `((__utgH) => typeof __utgH === 'function' ? ((...__utgA: unknown[]) => { (globalThis as any).__UTG_RECORD_HIT__?.(${JSON.stringify(actionId)}); return (__utgH as (...a: unknown[]) => unknown)(...__utgA) }) : __utgH)(${exprText})`
      edits.push({ start: expr.getStart(), end: expr.getEnd(), replacement: wrapped })
    }
    if (edits.length === 0) return
    edits.sort((a, b) => b.start - a.start)
    let out = code
    for (const e of edits) out = out.slice(0, e.start) + e.replacement + out.slice(e.end)
    return { code: out, map: null }
  },
}] : []
const officialUiId = '\0hhpi-test:official-ui'
let officialUi: Promise<string> | undefined
const officialUiPlugin = {
  name: 'official-ui-contract',
  resolveId(id: string) { if (id === officialUiId || id === '@deepseek-ai/dsh-client-ui-primitives') return officialUiId },
  load(id: string) {
    if (id !== officialUiId) return
    return officialUi ??= (async () => {
      const source = process.env.HHPI_DSH_SOURCE || ['/mnt/cache/build-cache/hhpi-dsh-0.3.0-rc.2/rc2']
        .find(candidate => existsSync(resolve(candidate, 'node_modules/micromark-util-decode-string')) || existsSync(resolve(candidate, 'node_modules/.pnpm/node_modules/micromark-util-decode-string')))
      if (!source) throw new Error('Official UI contracts need HHPI_DSH_SOURCE with the pinned dependency graph.')
      const result = await build({
        entryPoints: [resolve(source, 'packages/client/ui-primitives/src/client/index.ts')],
        nodePaths: [resolve(source, 'packages/client/ui-primitives/node_modules'), resolve(source, 'node_modules'), resolve(source, 'node_modules/.pnpm/node_modules')],
        external: ['react', 'react-dom', '@deepseek-ai/cordis'],
        bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false,
        outfile: 'official-ui-contract.js',
        loader: { '.css': 'css', '.module.css': 'local-css', '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
        logLevel: 'silent',
      })
      const output = result.outputFiles.find(file => file.path.endsWith('.js'))
      if (!output) throw new Error('Official UI contract produced no JavaScript.')
      return output.text
    })()
  },
}

const faultName = process.env.HAPI_DSH_TEST_FAULT
if (faultName && !(faultName in faults)) throw new Error(`Unknown experience fault: ${faultName}`)
const fault = faultName ? faults[faultName as keyof typeof faults] : undefined

export default defineConfig({
  resolve: { alias: { '@deepseek-ai/dsh-client-ui-slots/client': require.resolve('@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'), '@deepseek-ai/dsh-client-ui-primitives/client': officialUiId, '@deepseek-ai/dsh-client-ui-primitives': officialUiId } },
  plugins: [...utgTracePlugin, officialUiPlugin, ...(fault ? [{
    name: 'experience-fault', enforce: 'pre' as const,
    transform(code: string, id: string) {
      const modulePath = id.replaceAll('\\', '/').split('?', 1)[0]!
      if (!modulePath.endsWith(`/${fault.file}`)) return
      if (code.split(fault.before).length !== 2) throw new Error(`Fault target changed: ${faultName}`)
      return { code: code.replace(fault.before, fault.after), map: null }
    },
  }] : [])],
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['tests/experience/**/*.test.tsx', 'tests/source-voice*.test.tsx'],
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'https://experience.invalid/' } },
    setupFiles: ['tests/experience/setup.ts'],
    // Deterministic interaction tests with parallel workers.
    maxWorkers: 6,
    testTimeout: 5_000,
    hookTimeout: 10_000,
    retry: 0,
    clearMocks: true,
  },
})
