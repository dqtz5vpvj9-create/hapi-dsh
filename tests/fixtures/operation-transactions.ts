/** Storage boundary for jsdom, which has no IndexedDB. Browser transactions are
 * exercised separately with the native IndexedDB implementation. */
import type { OperationTransactions } from '../../src/client/remote-operation-ledger.ts'
export function memoryOperations(): OperationTransactions {
  const records = new Map<string, string | null>()
  const missing = new Set<string>()
  return { unmirrored: () => [...missing].map(id => records.get(id)!), async read(id) { return records.get(id) }, async transition(id, update, mirror) {
    const prior = records.get(id)
    const next = update(prior ?? undefined, prior === null)
    if (mirror(next) === false && next !== null) missing.add(id); else missing.delete(id)
    records.set(id, next); return next
  } }
}
