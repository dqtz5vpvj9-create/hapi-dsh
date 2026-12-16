/**
 * Low-overhead V8 Allocation Sampling Profiler & Host Memory Auto-Alert Watchdog.
 *
 * - On-demand `captureInProcessHeapProfile`: uses `node:inspector/promises`
 *   `HeapProfiler.startSampling` / `stopSampling` to report Top JS allocators (`file:line` + bytes)
 *   alongside `rssMB`, `heapUsedMB`, `externalMB`, `arrayBuffersMB`, and `nativeGapMB`.
 * - Always-on `installHostMemoryWatchdog`: monitors RSS/heap growth via `OnlineTailDetector`
 *   + physical thresholds and `monitorEventLoopDelay`, automatically triggers a short allocation
 *   sample on anomalies, writes `/mnt/cache/data-cache/hapi-logs/mem-alert-host-*.json`, and
 *   emits a `CausalTraceSpan` into `CausalTraceLedger` (`traces/anomalies.jsonl`).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { Session as InspectorSession } from 'node:inspector/promises';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { OnlineTailDetector } from '@dsh-remote/native-runtime/shared/gradient-telemetry';
import type { CausalTraceSpan } from '../causal-trace.ts';
import type { CausalTraceLedger } from './trace-ledger.ts';

const MiB = 1024 * 1024;
const DEFAULT_ALERT_LOG_DIR = '/mnt/cache/data-cache/hapi-logs';
const DEFAULT_ALLOCATOR_HINT_MAX_AGE_MS = 15 * 60_000;
const ALLOCATOR_HINT_WARM_COOLDOWN_MS = 60_000;

interface CachedAllocatorHint {
    frame: string;
    selfMB: number;
    at: number;
}

let latestTopAllocatorHint: CachedAllocatorHint | null = null;

export function recordTopAllocatorHint(frame: string, selfMB = 0, at = Date.now()): void {
    const trimmed = frame.trim();
    if (!trimmed) return;
    latestTopAllocatorHint = { frame: trimmed.slice(0, 240), selfMB: round2(selfMB), at };
}

/** Non-blocking O(1) read of the latest cached top allocator frame for per-request spike attribution. */
export function getTopAllocatorHint(maxAgeMs = DEFAULT_ALLOCATOR_HINT_MAX_AGE_MS): string | undefined {
    const hint = latestTopAllocatorHint;
    if (!hint) return undefined;
    if (maxAgeMs > 0 && Date.now() - hint.at > maxAgeMs) return undefined;
    return hint.frame;
}

export function clearTopAllocatorHint(): void {
    latestTopAllocatorHint = null;
}

export interface CpuFrameSummary {
    frame: string;
    samples: number;
    activeShare: number;
}

export interface CpuProfileSummary {
    totalSamples: number;
    activeSamples: number;
    topActiveFrames: CpuFrameSummary[];
}

export interface CpuProfileCaptureResult extends CpuProfileSummary {
    ok: true;
    surface: 'linux-host';
    pid: number;
    durationMs: number;
}

export interface CpuAlertRecord {
    at: number;
    code: 'CPU_HOTSPOT';
    reason: string;
    loopLagP99Ms: number;
    rssMB: number;
    heapUsedMB: number;
    durationMs: number;
    totalSamples: number;
    activeSamples: number;
    topActiveFrames: CpuFrameSummary[];
    logFile?: string;
}

export interface ProcessMemorySnapshot {
    rssMB: number;
    heapUsedMB: number;
    heapTotalMB: number;
    externalMB: number;
    arrayBuffersMB: number;
    nativeGapMB: number;
}

export interface AllocationFrameSummary {
    frame: string;
    selfBytes: number;
    selfMB: number;
    selfShare: number;
    inclusiveBytes: number;
    inclusiveMB: number;
    samples: number;
}

export interface SamplingProfileSummary {
    totalSampledBytes: number;
    totalSampledMB: number;
    totalSamples: number;
    topAllocators: AllocationFrameSummary[];
    topRetainers: AllocationFrameSummary[];
}

export interface SamplingHeapProfileNode {
    id?: number;
    selfSize?: number;
    callFrame?: {
        functionName?: string;
        url?: string;
        lineNumber?: number;
    };
    children?: SamplingHeapProfileNode[];
}

export interface SamplingHeapProfile {
    head?: SamplingHeapProfileNode;
    samples?: Array<{ size?: number; nodeId?: number }>;
}

export interface InspectorMutex {
    acquire(owner: string): boolean;
    release(owner: string): void;
    currentOwner(): string | null;
}

export function createInspectorMutex(): InspectorMutex {
    let owner: string | null = null;
    return {
        acquire(next: string): boolean {
            if (owner !== null) return false;
            owner = next;
            return true;
        },
        release(expected: string): void {
            if (owner === expected) owner = null;
        },
        currentOwner(): string | null {
            return owner;
        },
    };
}

function round2(value: number): number {
    return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function round3(value: number): number {
    return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : 0;
}

export function captureProcessMemorySnapshot(mem: NodeJS.MemoryUsage = process.memoryUsage()): ProcessMemorySnapshot {
    const rssMB = round2(mem.rss / MiB);
    const heapUsedMB = round2(mem.heapUsed / MiB);
    const heapTotalMB = round2(mem.heapTotal / MiB);
    const externalMB = round2(mem.external / MiB);
    const arrayBuffersMB = round2((mem.arrayBuffers ?? 0) / MiB);
    const nativeGapMB = round2(Math.max(0, (mem.rss - mem.heapTotal - mem.external) / MiB));
    return { rssMB, heapUsedMB, heapTotalMB, externalMB, arrayBuffersMB, nativeGapMB };
}

function formatCallFrame(cf?: { functionName?: string; url?: string; lineNumber?: number }): string {
    const fn = cf?.functionName || '(anonymous)';
    const rawUrl = (cf?.url || '(native)').replace(/^file:\/\//, '');
    const shortUrl = rawUrl.length > 72 ? `...${rawUrl.slice(-69)}` : rawUrl;
    return `${fn} @ ${shortUrl}:${(cf?.lineNumber ?? 0) + 1}`;
}

export function summarizeAllocationProfile(profile: SamplingHeapProfile | undefined): SamplingProfileSummary {
    const selfByFrame = new Map<string, { selfBytes: number; inclusiveBytes: number; samples: number }>();
    const sampleCountByNode = new Map<number, number>();
    let totalSamples = 0;
    for (const s of profile?.samples ?? []) {
        totalSamples += 1;
        if (typeof s.nodeId === 'number') {
            sampleCountByNode.set(s.nodeId, (sampleCountByNode.get(s.nodeId) ?? 0) + 1);
        }
    }

    const walk = (node: SamplingHeapProfileNode | undefined, ancestorFrames: Set<string>): number => {
        if (!node) return 0;
        const cf = node.callFrame;
        const fn = cf?.functionName || '(anonymous)';
        const isRoot = fn === '(root)' && (!cf?.url || cf.url === '');
        const key = isRoot ? '' : formatCallFrame(cf);
        const selfBytes = typeof node.selfSize === 'number' && Number.isFinite(node.selfSize) ? Math.max(0, node.selfSize) : 0;
        const nodeSamples = typeof node.id === 'number' ? (sampleCountByNode.get(node.id) ?? 0) : 0;
        const nextAncestors = key ? new Set(ancestorFrames).add(key) : ancestorFrames;
        let subtreeBytes = selfBytes;
        for (const child of node.children ?? []) {
            subtreeBytes += walk(child, nextAncestors);
        }
        if (key && subtreeBytes > 0) {
            const entry = selfByFrame.get(key) ?? { selfBytes: 0, inclusiveBytes: 0, samples: 0 };
            entry.selfBytes += selfBytes;
            entry.samples += nodeSamples;
            // Avoid double-counting inclusive bytes across direct recursion on the same frame
            if (!ancestorFrames.has(key)) entry.inclusiveBytes += subtreeBytes;
            selfByFrame.set(key, entry);
        }
        return subtreeBytes;
    };

    const totalSampledBytes = walk(profile?.head, new Set());
    const toRow = ([frame, stats]: [string, { selfBytes: number; inclusiveBytes: number; samples: number }]): AllocationFrameSummary => ({
        frame,
        selfBytes: Math.round(stats.selfBytes),
        selfMB: round2(stats.selfBytes / MiB),
        selfShare: totalSampledBytes > 0 ? round3(stats.selfBytes / totalSampledBytes) : 0,
        inclusiveBytes: Math.round(stats.inclusiveBytes),
        inclusiveMB: round2(stats.inclusiveBytes / MiB),
        samples: stats.samples,
    });

    const entries = [...selfByFrame.entries()];
    const topAllocators = entries
        .filter(([, s]) => s.selfBytes > 0)
        .sort((a, b) => b[1].selfBytes - a[1].selfBytes)
        .slice(0, 12)
        .map(toRow);
    const topRetainers = entries
        .filter(([, s]) => s.inclusiveBytes > 0)
        .sort((a, b) => b[1].inclusiveBytes - a[1].inclusiveBytes)
        .slice(0, 8)
        .map(toRow);

    return {
        totalSampledBytes: Math.round(totalSampledBytes),
        totalSampledMB: round2(totalSampledBytes / MiB),
        totalSamples,
        topAllocators,
        topRetainers,
    };
}

export interface HeapProfileCaptureResult extends SamplingProfileSummary {
    ok: true;
    surface: 'linux-host';
    pid: number;
    durationMs: number;
    samplingInterval: number;
    memoryBefore: ProcessMemorySnapshot;
    memoryAfter: ProcessMemorySnapshot;
    heapDeltaMB: number;
    rssDeltaMB: number;
}

export async function captureInProcessHeapProfile(options: {
    mutex: InspectorMutex;
    owner?: string;
    samplingInterval?: number;
    runWorkload: () => Promise<void>;
}): Promise<HeapProfileCaptureResult> {
    const owner = options.owner ?? 'heap-profile';
    if (!options.mutex.acquire(owner)) {
        throw new Error(`Inspector session already in use by ${options.mutex.currentOwner()}`);
    }
    const samplingInterval = Math.max(16_384, Math.min(4 * MiB, Math.round(options.samplingInterval ?? 131_072)));
    const session = new InspectorSession();
    let connected = false;
    const memoryBefore = captureProcessMemorySnapshot();
    const t0 = performance.now();
    try {
        session.connect();
        connected = true;
        await session.post('HeapProfiler.enable');
        await session.post('HeapProfiler.startSampling', { samplingInterval });
        await options.runWorkload();
        const stopped = await session.post('HeapProfiler.stopSampling') as { profile?: SamplingHeapProfile };
        const durationMs = Math.round(performance.now() - t0);
        const memoryAfter = captureProcessMemorySnapshot();
        const summary = summarizeAllocationProfile(stopped.profile);
        if (summary.topAllocators[0]) {
            recordTopAllocatorHint(summary.topAllocators[0].frame, summary.topAllocators[0].selfMB);
        }
        return {
            ok: true,
            surface: 'linux-host',
            pid: process.pid,
            durationMs,
            samplingInterval,
            memoryBefore,
            memoryAfter,
            heapDeltaMB: round2(memoryAfter.heapUsedMB - memoryBefore.heapUsedMB),
            rssDeltaMB: round2(memoryAfter.rssMB - memoryBefore.rssMB),
            ...summary,
        };
    } finally {
        if (connected) {
            await session.post('HeapProfiler.disable').catch(() => undefined);
            try { session.disconnect(); } catch { /* ignore */ }
        }
        options.mutex.release(owner);
    }
}

export function summarizeCpuProfile(profile: {
    nodes?: Array<{ id: number; callFrame?: { functionName?: string; url?: string; lineNumber?: number } }>;
    samples?: number[];
} | undefined): CpuProfileSummary {
    const nodes = new Map((profile?.nodes ?? []).map(n => [n.id, n]));
    const hits = new Map<string, number>();
    const samples = profile?.samples ?? [];
    let activeSamples = 0;
    for (const sid of samples) {
        const cf = nodes.get(sid)?.callFrame;
        if (!cf) continue;
        const fn = cf.functionName || '(anonymous)';
        if (fn === '(idle)' || fn === '(program)' || fn === '(garbage collector)') continue;
        activeSamples += 1;
        const key = formatCallFrame(cf);
        hits.set(key, (hits.get(key) ?? 0) + 1);
    }
    const topActiveFrames = [...hits.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([frame, count]) => ({
            frame,
            samples: count,
            activeShare: activeSamples > 0 ? round3(count / activeSamples) : 0,
        }));
    return { totalSamples: samples.length, activeSamples, topActiveFrames };
}

export async function captureInProcessCpuProfile(options: {
    mutex: InspectorMutex;
    owner?: string;
    samplingIntervalUs?: number;
    runWorkload: () => Promise<void>;
}): Promise<CpuProfileCaptureResult> {
    const owner = options.owner ?? 'cpu-profile';
    if (!options.mutex.acquire(owner)) {
        throw new Error(`Inspector session already in use by ${options.mutex.currentOwner()}`);
    }
    const samplingIntervalUs = Math.max(100, Math.min(10_000, Math.round(options.samplingIntervalUs ?? 200)));
    const session = new InspectorSession();
    let connected = false;
    const t0 = performance.now();
    try {
        session.connect();
        connected = true;
        await session.post('Profiler.enable');
        await session.post('Profiler.setSamplingInterval', { interval: samplingIntervalUs });
        await session.post('Profiler.start');
        await options.runWorkload();
        const stopped = await session.post('Profiler.stop') as {
            profile?: {
                nodes?: Array<{ id: number; callFrame?: { functionName?: string; url?: string; lineNumber?: number } }>;
                samples?: number[];
            };
        };
        const durationMs = Math.round(performance.now() - t0);
        const summary = summarizeCpuProfile(stopped.profile);
        return {
            ok: true,
            surface: 'linux-host',
            pid: process.pid,
            durationMs,
            ...summary,
        };
    } finally {
        if (connected) {
            await session.post('Profiler.disable').catch(() => undefined);
            try { session.disconnect(); } catch { /* ignore */ }
        }
        options.mutex.release(owner);
    }
}

export interface MemoryAlertRecord {
    at: number;
    code: 'MEMORY_SPIKE' | 'MEMORY_HIGH_WATERMARK' | 'MEMORY_LEAK_SLOPE';
    reason: string;
    rssMB: number;
    heapUsedMB: number;
    heapDeltaMB: number;
    rssDeltaMB: number;
    nativeGapMB: number;
    loopLagP99Ms: number;
    topAllocators: AllocationFrameSummary[];
    logFile?: string;
}

export interface HostMemoryWatchdogHandle {
    getStatus(): {
        pid: number;
        uptimeSec: number;
        memory: ProcessMemorySnapshot;
        loopLagP99Ms: number;
        config: {
            intervalMs: number;
            highWaterRssMB: number;
            spikeDeltaMB: number;
            cooldownMs: number;
            cpuLagThresholdMs: number;
            cpuCooldownMs: number;
            cpuSampleWindowMs: number;
        };
        recentAlerts: MemoryAlertRecord[];
        recentCpuAlerts: CpuAlertRecord[];
    };
    getTopAllocatorHint(maxAgeMs?: number): string | undefined;
    warmAllocatorHint(): void;
    triggerCheckNow(): Promise<MemoryAlertRecord | null>;
    stop(): void;
}

export interface HostMemoryWatchdogOptions {
    ledger: CausalTraceLedger;
    mutex: InspectorMutex;
    logDir?: string;
    intervalMs?: number;
    highWaterRssMB?: number;
    spikeDeltaMB?: number;
    cooldownMs?: number;
    sampleWindowMs?: number;
    cpuLagThresholdMs?: number;
    cpuCooldownMs?: number;
    cpuSampleWindowMs?: number;
    readMemory?: () => NodeJS.MemoryUsage;
    readLoopLagP99Ms?: () => number;
}

export function installHostMemoryWatchdog(options: HostMemoryWatchdogOptions): HostMemoryWatchdogHandle {
    const intervalMs = Math.max(1_000, options.intervalMs ?? 10_000);
    const highWaterRssMB = Math.max(256, options.highWaterRssMB ?? Number(process.env.HAPI_MEM_HIGH_WATER_MB || 1536));
    const spikeDeltaMB = Math.max(64, options.spikeDeltaMB ?? Number(process.env.HAPI_MEM_SPIKE_DELTA_MB || 256));
    const cooldownMs = Math.max(5_000, options.cooldownMs ?? 120_000);
    const sampleWindowMs = Math.max(200, options.sampleWindowMs ?? 1_500);
    const cpuLagThresholdMs = Math.max(50, options.cpuLagThresholdMs ?? Number(process.env.HAPI_CPU_LAG_ALERT_MS || 250));
    const cpuCooldownMs = Math.max(1_000, options.cpuCooldownMs ?? Number(process.env.HAPI_CPU_ALERT_COOLDOWN_MS || 300_000));
    const cpuSampleWindowMs = Math.max(50, Math.min(2_000, options.cpuSampleWindowMs ?? 300));
    const logDir = options.logDir ?? DEFAULT_ALERT_LOG_DIR;
    const readMemory = options.readMemory ?? (() => process.memoryUsage());

    const rssGrowthTail = new OnlineTailDetector();
    const elDelay = monitorEventLoopDelay({ resolution: 20 });
    elDelay.enable();

    let prev = captureProcessMemorySnapshot(readMemory());
    let consecutiveGrowth = 0;
    let lastAlertAt = 0;
    let lastCpuAlertAt = 0;
    let lastHintWarmAt = 0;
    let checking = false;
    let stopped = false;
    const recentAlerts: MemoryAlertRecord[] = [];
    const recentCpuAlerts: CpuAlertRecord[] = [];

    const runCpuHotspotCheck = async (now: number, cur: ProcessMemorySnapshot, loopLagP99Ms: number): Promise<CpuAlertRecord | null> => {
        if (stopped || loopLagP99Ms < cpuLagThresholdMs) return null;
        if (lastCpuAlertAt > 0 && now - lastCpuAlertAt < cpuCooldownMs) return null;
        lastCpuAlertAt = now;

        let cpuDetail: CpuProfileCaptureResult | null = null;
        try {
            cpuDetail = await captureInProcessCpuProfile({
                mutex: options.mutex,
                owner: 'host-cpu-watchdog',
                samplingIntervalUs: 200,
                runWorkload: () => new Promise<void>(resolve => {
                    const t = setTimeout(resolve, cpuSampleWindowMs);
                    t.unref();
                }),
            });
        } catch {
            // Inspector busy or unavailable; still emit the loop-lag alert.
        }

        const topActiveFrames = (cpuDetail?.topActiveFrames ?? []).slice(0, 8);
        const reason = `Event loop lag p99=${loopLagP99Ms}ms exceeded threshold ${cpuLagThresholdMs}ms (RSS=${cur.rssMB} MiB, Heap=${cur.heapUsedMB} MiB)`;
        const cpuAlert: CpuAlertRecord = {
            at: now,
            code: 'CPU_HOTSPOT',
            reason,
            loopLagP99Ms,
            rssMB: cur.rssMB,
            heapUsedMB: cur.heapUsedMB,
            durationMs: cpuDetail?.durationMs ?? 0,
            totalSamples: cpuDetail?.totalSamples ?? 0,
            activeSamples: cpuDetail?.activeSamples ?? 0,
            topActiveFrames,
        };

        try {
            await mkdir(logDir, { recursive: true });
            const logFile = join(logDir, `cpu-alert-host-${now}.json`);
            const tmpFile = `${logFile}.${process.pid}.tmp`;
            try {
                await writeFile(tmpFile, JSON.stringify({
                    ...cpuAlert,
                    pid: process.pid,
                    cpuDetail,
                }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
                await rename(tmpFile, logFile);
                cpuAlert.logFile = logFile;
            } finally {
                await rm(tmpFile, { force: true }).catch(() => undefined);
            }
        } catch { /* best-effort */ }

        recentCpuAlerts.push(cpuAlert);
        if (recentCpuAlerts.length > 20) recentCpuAlerts.shift();

        const topCpuFrame = topActiveFrames[0]?.frame;
        const top3Text = topActiveFrames.slice(0, 3)
            .map(f => `${f.frame} (${Math.round(f.activeShare * 100)}%)`)
            .join(' | ');
        const alertText = [
            reason,
            top3Text ? `topCpu=[${top3Text}]` : 'topCpu=[none captured]',
            cpuAlert.logFile ? `log=${cpuAlert.logFile}` : '',
        ].filter(Boolean).join(' ; ').slice(0, 2000);

        const span: CausalTraceSpan = {
            traceId: `cpu-${randomUUID()}`,
            surface: 'host',
            action: 'error',
            target: 'cpu:CPU_HOTSPOT',
            startedAt: now,
            settledMs: cpuDetail?.durationMs ?? 0,
            outcome: 'degraded_ui',
            effectCode: 'CPU_HOTSPOT',
            alertText,
            rpcs: [{
                method: 'host:cpu-watchdog',
                target: `pid:${process.pid}`,
                offsetMs: 0,
                durationMs: cpuDetail?.durationMs ?? 0,
                ok: false,
                semanticStatus: 'degraded',
                code: 'CPU_HOTSPOT',
                errorMessage: alertText.slice(0, 2000),
            }],
            diagnosis: {
                anomalyKind: 'CPU_HOTSPOT',
                dominant: 'loopLag',
                lagMs: loopLagP99Ms,
                rssMB: cur.rssMB,
                heapUsedMB: cur.heapUsedMB,
                ...(topCpuFrame ? { topCpuFrame: topCpuFrame.slice(0, 240) } : {}),
            },
        };
        await options.ledger.record({ traces: [span] }).catch(() => undefined);
        return cpuAlert;
    };

    const runCheck = async (): Promise<MemoryAlertRecord | null> => {
        if (stopped || checking) return null;
        checking = true;
        try {
            const now = Date.now();
            const cur = captureProcessMemorySnapshot(readMemory());
            const rssDeltaMB = round2(cur.rssMB - prev.rssMB);
            const heapDeltaMB = round2(cur.heapUsedMB - prev.heapUsedMB);
            const loopLagP99Ms = options.readLoopLagP99Ms
                ? round2(options.readLoopLagP99Ms())
                : round2(elDelay.percentile(99) / 1e6);
            elDelay.reset();
            prev = cur;

            // Feed positive growth bursts (in KiB scaled as ms proxy for log1p tail detector)
            const growthObs = rssGrowthTail.observe('host:rss-growth', Math.max(0, rssDeltaMB * 100));
            if (rssDeltaMB >= 32 || heapDeltaMB >= 32) consecutiveGrowth += 1;
            else consecutiveGrowth = 0;

            let code: MemoryAlertRecord['code'] | null = null;
            let reason = '';
            if (rssDeltaMB >= spikeDeltaMB || heapDeltaMB >= spikeDeltaMB) {
                code = 'MEMORY_SPIKE';
                reason = `RSS +${rssDeltaMB} MiB / Heap +${heapDeltaMB} MiB in ${Math.round(intervalMs / 1000)}s (now RSS=${cur.rssMB} MiB, Heap=${cur.heapUsedMB} MiB)`;
            } else if (cur.rssMB >= highWaterRssMB) {
                code = 'MEMORY_HIGH_WATERMARK';
                reason = `RSS ${cur.rssMB} MiB exceeded high-water ${highWaterRssMB} MiB (Heap=${cur.heapUsedMB} MiB, NativeGap=${cur.nativeGapMB} MiB)`;
            } else if (consecutiveGrowth >= 6) {
                code = 'MEMORY_LEAK_SLOPE';
                reason = `Sustained monotonic memory growth across ${consecutiveGrowth} consecutive windows (now RSS=${cur.rssMB} MiB, Heap=${cur.heapUsedMB} MiB)`;
            } else if (growthObs.outlier && rssDeltaMB >= 96 && loopLagP99Ms >= 250) {
                code = 'MEMORY_SPIKE';
                reason = `Statistical RSS jump +${rssDeltaMB} MiB (surprisal=${growthObs.surprisal}) coupled with loopLag p99=${loopLagP99Ms}ms`;
            }

            let alertRecord: MemoryAlertRecord | null = null;
            if (code && (lastAlertAt === 0 || now - lastAlertAt >= cooldownMs)) {
                lastAlertAt = now;

                let topAllocators: AllocationFrameSummary[] = [];
                let sampleDetail: HeapProfileCaptureResult | null = null;
                try {
                    sampleDetail = await captureInProcessHeapProfile({
                        mutex: options.mutex,
                        owner: 'host-memory-watchdog',
                        samplingInterval: 131_072,
                        runWorkload: () => new Promise<void>(resolve => {
                            const t = setTimeout(resolve, sampleWindowMs);
                            t.unref();
                        }),
                    });
                    topAllocators = sampleDetail.topAllocators;
                } catch {
                    // Inspector busy or unavailable; still emit the RSS/Heap alert.
                }

                alertRecord = {
                    at: now,
                    code,
                    reason,
                    rssMB: cur.rssMB,
                    heapUsedMB: cur.heapUsedMB,
                    heapDeltaMB,
                    rssDeltaMB,
                    nativeGapMB: cur.nativeGapMB,
                    loopLagP99Ms,
                    topAllocators: topAllocators.slice(0, 6),
                };

                try {
                    await mkdir(logDir, { recursive: true });
                    const logFile = join(logDir, `mem-alert-host-${now}.json`);
                    const tmpFile = `${logFile}.${process.pid}.tmp`;
                    try {
                        await writeFile(tmpFile, JSON.stringify({
                            ...alertRecord,
                            pid: process.pid,
                            sampleDetail,
                        }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
                        await rename(tmpFile, logFile);
                        alertRecord.logFile = logFile;
                    } finally {
                        await rm(tmpFile, { force: true }).catch(() => undefined);
                    }
                } catch { /* best-effort */ }

                recentAlerts.push(alertRecord);
                if (recentAlerts.length > 20) recentAlerts.shift();

                const topFrame = topAllocators[0]?.frame;
                const top3Text = topAllocators.slice(0, 3)
                    .map(a => `${a.frame} (${a.selfMB} MiB)`)
                    .join(' | ');
                const alertText = [
                    reason,
                    top3Text ? `topAlloc=[${top3Text}]` : 'topAlloc=[none captured]',
                    alertRecord.logFile ? `log=${alertRecord.logFile}` : '',
                ].filter(Boolean).join(' ; ').slice(0, 2000);

                const span: CausalTraceSpan = {
                    traceId: `mem-${randomUUID()}`,
                    surface: 'host',
                    action: 'error',
                    target: `memory:${code}`,
                    startedAt: now,
                    settledMs: sampleDetail?.durationMs ?? 0,
                    outcome: 'degraded_ui',
                    effectCode: code,
                    alertText,
                    rpcs: [{
                        method: `host:memory-watchdog`,
                        target: `pid:${process.pid}`,
                        offsetMs: 0,
                        durationMs: sampleDetail?.durationMs ?? 0,
                        ok: false,
                        semanticStatus: 'degraded',
                        code,
                        errorMessage: alertText.slice(0, 2000),
                    }],
                    diagnosis: {
                        anomalyKind: `MEMORY_HOTSPOT:${code}`,
                        dominant: 'cpuSelf',
                        lagMs: loopLagP99Ms,
                        rssMB: cur.rssMB,
                        heapUsedMB: cur.heapUsedMB,
                        heapDeltaMB,
                        nativeGapMB: cur.nativeGapMB,
                        ...(topFrame ? { topAllocator: topFrame.slice(0, 240) } : {}),
                    },
                };
                await options.ledger.record({ traces: [span] }).catch(() => undefined);
            }

            await runCpuHotspotCheck(now, cur, loopLagP99Ms);
            return alertRecord;
        } finally {
            checking = false;
        }
    };

    const timer = setInterval(() => { void runCheck(); }, intervalMs);
    timer.unref();

    return {
        getStatus() {
            return {
                pid: process.pid,
                uptimeSec: Math.round(process.uptime()),
                memory: captureProcessMemorySnapshot(readMemory()),
                loopLagP99Ms: options.readLoopLagP99Ms ? round2(options.readLoopLagP99Ms()) : round2(elDelay.percentile(99) / 1e6),
                config: { intervalMs, highWaterRssMB, spikeDeltaMB, cooldownMs, cpuLagThresholdMs, cpuCooldownMs, cpuSampleWindowMs },
                recentAlerts: [...recentAlerts],
                recentCpuAlerts: [...recentCpuAlerts],
            };
        },
        getTopAllocatorHint(maxAgeMs = DEFAULT_ALLOCATOR_HINT_MAX_AGE_MS): string | undefined {
            const cached = getTopAllocatorHint(maxAgeMs);
            if (cached) return cached;
            for (let i = recentAlerts.length - 1; i >= 0; i--) {
                const alert = recentAlerts[i]!;
                if (maxAgeMs > 0 && Date.now() - alert.at > maxAgeMs) break;
                const frame = alert.topAllocators[0]?.frame;
                if (frame) return frame.slice(0, 240);
            }
            return undefined;
        },
        warmAllocatorHint(): void {
            if (stopped) return;
            const now = Date.now();
            if (lastHintWarmAt > 0 && now - lastHintWarmAt < ALLOCATOR_HINT_WARM_COOLDOWN_MS) return;
            if (options.mutex.currentOwner() !== null) return;
            lastHintWarmAt = now;
            void captureInProcessHeapProfile({
                mutex: options.mutex,
                owner: 'host-alloc-hint',
                samplingInterval: 131_072,
                runWorkload: () => new Promise<void>(resolve => {
                    const t = setTimeout(resolve, Math.min(300, sampleWindowMs));
                    t.unref();
                }),
            }).catch(() => undefined);
        },
        triggerCheckNow: runCheck,
        stop() {
            stopped = true;
            clearInterval(timer);
            elDelay.disable();
        },
    };
}
