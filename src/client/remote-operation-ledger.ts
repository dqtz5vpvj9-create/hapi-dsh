/** Canonical operation transitions are serialized across browser contexts. The
 * synchronous admission journal remains available to the official draft API. */
import type { SourceStorage } from './remote-storage.ts'
interface RecordValue { key: string; terminal?: true; value?: string; unmirroredScope?: string; storagePartition?: string }
const fallback = new WeakMap<Storage, Map<string, RecordValue>>()
let database: Promise<IDBDatabase> | undefined
function open(): Promise<IDBDatabase> {
  if (database) return database
  const pending: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false
    const fail = (error: unknown) => { if (!settled) { settled = true; reject(error) } }
    const request = indexedDB.open('hhpi-operations-v1', 2)
    request.onupgradeneeded = () => {
      const store = request.result.objectStoreNames.contains('operations')
        ? request.transaction!.objectStore('operations') : request.result.createObjectStore('operations', { keyPath: 'key' })
      store.createIndex('unmirroredScope', 'unmirroredScope')
      store.createIndex('storagePartition', 'storagePartition')
    }
    request.onsuccess = () => {
      if (settled) { request.result.close(); return }
      settled = true
      const db = request.result
      db.onclose = () => { if (database === pending) database = undefined }
      db.onversionchange = () => { db.close(); if (database === pending) database = undefined }
      resolve(db)
    }
    request.onerror = () => fail(request.error ?? new Error('Operation storage could not be opened.'))
    request.onblocked = () => fail(new Error('Another window is blocking operation storage upgrade.'))
  }).catch(error => {
    if (database === pending) database = undefined
    throw error
  })
  database = pending
  return pending
}
const partition = (storage: Storage): string => typeof storage.hhpiStoragePartition === 'string' ? storage.hhpiStoragePartition : 'origin'
export interface OperationTransactions {
  unmirrored?(): readonly string[] | Promise<readonly string[]>
  read(id: string): Promise<string | null | undefined>
  transition(id: string, update: (value: string | undefined, terminal: boolean) => string | null, mirror: (value: string | null) => void | boolean): Promise<string | null>
}
export class RemoteOperationLedger implements OperationTransactions {
  constructor(private readonly access: SourceStorage) {}
  unmirrored(): readonly string[] | Promise<readonly string[]> {
    const scope = this.access.scope
    if (typeof indexedDB === 'undefined')
      return [...fallback.get(this.access.storage)?.values() ?? []].flatMap(row => row.unmirroredScope === scope && row.value ? [row.value] : [])
    return open().then(db => new Promise<string[]>((resolve, reject) => {
      const tx = db.transaction('operations', 'readonly')
      const request = tx.objectStore('operations').index('unmirroredScope').getAll(scope)
      tx.oncomplete = () => resolve((request.result as RecordValue[]).flatMap(row => row.value ? [row.value] : []))
      tx.onabort = () => reject(tx.error)
    }))
  }
  static async clearUnmirrored(storage: Storage): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      const records = fallback.get(storage)
      for (const [key, record] of records ?? []) if (record.unmirroredScope) records!.set(key, { key, terminal: true })
      return
    }
    const db = await open()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('operations', 'readwrite')
      const cursor = tx.objectStore('operations').index('storagePartition').openCursor(partition(storage))
      cursor.onsuccess = () => {
        const row = cursor.result
        if (row) { row.update({ key: row.primaryKey, terminal: true }); row.continue() }
      }
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
  }
  async read(id: string): Promise<string | null | undefined> {
    const key = JSON.stringify([this.access.scope, id])
    if (typeof indexedDB === 'undefined') {
      if (typeof window !== 'undefined') throw new Error('Transactional operation storage is unavailable in this browser.')
      const record = fallback.get(this.access.storage)?.get(key)
      return record?.terminal ? null : record?.value
    }
    const db = await open()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('operations', 'readonly')
      const request = transaction.objectStore('operations').get(key)
      request.onsuccess = () => {
        const record = request.result as RecordValue | undefined
        resolve(record?.terminal ? null : record?.value)
      }
      request.onerror = () => reject(request.error)
    })
  }
  async transition(id: string, update: (value: string | undefined, terminal: boolean) => string | null,
    mirror: (value: string | null) => void | boolean): Promise<string | null> {
    const key = JSON.stringify([this.access.scope, id])
    const apply = (previous?: RecordValue): RecordValue => {
      const value = update(previous?.value, previous?.terminal === true)
      const mirrored = mirror(value)
      if (value === null) return { key, terminal: true }
      return mirrored === false ? { key, value, unmirroredScope: this.access.scope, storagePartition: partition(this.access.storage) } : { key, value }
    }
    // Non-browser contract tests use an in-process Storage boundary. Browsers
    // require IndexedDB; an IndexedDB error never admits a native dispatch.
    if (typeof indexedDB === 'undefined') {
      if (typeof window !== 'undefined') throw new Error('Transactional operation storage is unavailable in this browser.')
      let records = fallback.get(this.access.storage)
      if (!records) { records = new Map(); fallback.set(this.access.storage, records) }
      const record = apply(records.get(key)); records.set(key, record)
      return record.value ?? null
    }
    const db = await open()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('operations', 'readwrite'), store = transaction.objectStore('operations')
      const request = store.get(key)
      let record: RecordValue
      request.onsuccess = () => {
        try { record = apply(request.result as RecordValue | undefined); store.put(record) }
        catch (error) { transaction.abort(); reject(error) }
      }
      transaction.oncomplete = () => resolve(record!.value ?? null)
      transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error('Operation storage transaction failed.'))
    })
  }
}
