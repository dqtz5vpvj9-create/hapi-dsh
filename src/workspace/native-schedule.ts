import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SourceReceipt, SourceSession } from '../remote/protocol.ts';

interface ScheduleSource {
    resolve(id: string, signal?: AbortSignal): Promise<SourceSession>;
    send(id: string, op: string, text: string): Promise<SourceReceipt>;
    receipt(id: string, op: string): Promise<SourceReceipt | null | undefined>;
}

// Schedule owns the clock, task content and history. Persist only the admission
// fence between its transaction and the native engine, including across restarts.
export class NativeSchedule {
    private store?: DatabaseSync;
    private closed = false;

    constructor(private readonly path: string, private readonly source: ScheduleSource) {}

    private db() {
        if (this.closed) throw new Error('Native scheduler closed');
        if (!this.store) {
            mkdirSync(dirname(this.path), { recursive: true });
            const db = new DatabaseSync(this.path);
            db.exec('CREATE TABLE IF NOT EXISTS deliveries (op TEXT PRIMARY KEY, delivered TEXT)');
            this.store = db;
        }
        return this.store;
    }

    close() {
        this.closed = true;
        this.store?.close();
    }

    async validate(id: string, signal?: AbortSignal) {
        const s = await this.source.resolve(id, signal);
        if (s.id !== id || s.agent?.parentNativeId || s.codex?.parentThreadId || !s.capabilities.send ||
            s.status === 'offline' || s.connection?.state === 'offline') {
            throw new Error('Schedule needs an online, writable main session');
        }
        return s;
    }

    async deliver(id: string, task: string, slot: string, text: string) {
        const op = 'schedule-' + createHash('sha256').update(JSON.stringify([id, task, slot])).digest('hex');
        const db = this.db();
        const previous = db.prepare('SELECT delivered FROM deliveries WHERE op=?').get(op);
        if (typeof previous?.delivered === 'string') return { messageId: op, deliveredAt: previous.delivered };

        let receipt;
        if (previous) {
            receipt = await this.source.receipt(id, op);
        } else {
            const session = await this.validate(id);
            if (session.status !== 'idle' || session.activeTurnId || session.pendingRequests.length) {
                throw new Error('Native session is busy');
            }
            if (!db.prepare('INSERT OR IGNORE INTO deliveries(op) VALUES(?)').run(op).changes) {
                throw new Error('Schedule delivery is pending');
            }
            receipt = await this.source.send(id, op, text);
        }
        if (!receipt || receipt.operationId !== op || receipt.sessionId !== id || receipt.status !== 'accepted') {
            if (receipt?.sessionId === id && receipt.operationId === op && receipt.status === 'rejected' && receipt.retryable) {
                db.prepare('DELETE FROM deliveries WHERE op=? AND delivered IS NULL').run(op);
            }
            throw new Error('Native delivery not acknowledged');
        }
        const deliveredAt = new Date().toISOString();
        db.prepare('UPDATE deliveries SET delivered=? WHERE op=?').run(deliveredAt, op);
        return { messageId: op, deliveredAt };
    }
}
