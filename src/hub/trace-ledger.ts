import { mkdir, open, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { causalTraceBatchSchema, isCausalAnomaly, type CausalTraceResult } from '../causal-trace.ts';

const MiB = 1024 * 1024;
const MIME_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

async function append(directory: string, name: string, limit: number, lines: string): Promise<() => Promise<void>> {
    const path = join(directory, `${name}.jsonl`);
    const size = await stat(path).then(info => info.size, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return 0;
    });
    const rotate = size > limit;
    if (rotate) {
        await rename(path, join(directory, `${name}.1.jsonl`));
        const metaPath = join(directory, `${name}.meta.json`);
        try {
            const prev = JSON.parse(await readFile(metaPath, 'utf8').catch(() => '{}')) as { generation?: unknown };
            const generation = (typeof prev.generation === 'number' && Number.isSafeInteger(prev.generation) ? prev.generation : 0) + 1;
            const tmpMeta = `${metaPath}.${process.pid}.tmp`;
            await writeFile(tmpMeta, JSON.stringify({ generation, rotatedAt: Date.now() }), { mode: 0o600 });
            await rename(tmpMeta, metaPath);
        } catch { /* Non-fatal rotation generation hint for forensics gate. */ }
    }
    const startSize = rotate ? 0 : size;
    const file = await open(path, 'a', 0o600);
    try {
        await file.writeFile(lines, 'utf8');
    } catch (error) {
        await file.truncate(startSize).catch(() => {});
        throw error;
    } finally {
        await file.close();
    }
    return () => truncate(path, startSize);
}

export class CausalTraceLedger {
    private queue: Promise<unknown> = Promise.resolve();
    private readonly directory: string;

    constructor(directory: string) { this.directory = directory; }

    async record(request: unknown): Promise<CausalTraceResult> {
        const { traces } = causalTraceBatchSchema.parse(request);
        const receivedAt = Date.now();
        const write = this.queue.then(async () => {
            await mkdir(this.directory, { recursive: true, mode: 0o700 });
            const all: string[] = [], anomalies: string[] = [];
            for (const rawSpan of traces) {
                const { screenshots, ...rest } = rawSpan;
                let attachments = rest.attachments ? [...rest.attachments] : [];
                if (screenshots?.length) {
                    const attachDir = join(this.directory, 'attachments');
                    await mkdir(attachDir, { recursive: true, mode: 0o700 });
                    const safeId = rawSpan.traceId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
                    for (let i = 0; i < screenshots.length; i++) {
                        const shot = screenshots[i]!;
                        const ext = MIME_EXT[shot.mimeType] ?? 'png';
                        const filePath = join(attachDir, `${safeId}-${receivedAt}-${i + 1}.${ext}`);
                        const tmpPath = `${filePath}.${process.pid}.tmp`;
                        try {
                            await writeFile(tmpPath, Buffer.from(shot.dataBase64, 'base64'), { mode: 0o600 });
                            await rename(tmpPath, filePath);
                        } finally {
                            await rm(tmpPath, { force: true }).catch(() => {});
                        }
                        attachments.push(filePath);
                    }
                }
                const persisted = { ...rest, ...(attachments.length ? { attachments } : {}), receivedAt };
                const line = JSON.stringify(persisted) + '\n';
                all.push(line);
                if (isCausalAnomaly(rawSpan)) anomalies.push(line);
            }
            const rollback = await append(this.directory, 'causal-traces', 10 * MiB, all.join(''));
            try {
                if (anomalies.length) await append(this.directory, 'anomalies', 5 * MiB, anomalies.join(''));
            } catch (error) {
                // Keep a failed mirror write from duplicating the main ledger on retry.
                await rollback().catch(() => {});
                throw error;
            }
            return { recorded: all.length, anomalies: anomalies.length };
        });
        this.queue = write.catch(() => {});
        return write;
    }
}
