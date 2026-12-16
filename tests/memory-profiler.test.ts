import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CausalTraceLedger } from '../src/hub/trace-ledger.ts';
import {
  captureInProcessHeapProfile,
  clearTopAllocatorHint,
  createInspectorMutex,
  getTopAllocatorHint,
  installHostMemoryWatchdog,
  recordTopAllocatorHint,
} from '../src/hub/memory-profiler.ts';
import { installHostTraceMiddleware } from '../src/hub/host-trace-middleware.ts';
import { mountHostOpsRoutes } from '../src/hub/host-ops-routes.ts';

function allocateHotspotTestPayload(): Array<{ idx: number; buf: string }> {
  const items: Array<{ idx: number; buf: string }> = [];
  for (let i = 0; i < 40_000; i++) {
    items.push({ idx: i, buf: `payload-${i}-${'X'.repeat(128)}` });
  }
  return items;
}

test('captureInProcessHeapProfile identifies allocating function and memory snapshot', async () => {
  const mutex = createInspectorMutex();
  let retained: Array<{ idx: number; buf: string }> = [];
  const res = await captureInProcessHeapProfile({
    mutex,
    samplingInterval: 16_384,
    async runWorkload() {
      retained = allocateHotspotTestPayload();
    },
  });
  assert.equal(res.ok, true);
  assert.equal(retained.length, 40_000);
  assert.ok(res.totalSampledBytes > 0, 'Must record sampled allocation bytes');
  assert.ok(res.topAllocators.length > 0, 'Must produce topAllocators frames');
  assert.ok(res.memoryAfter.rssMB > 0 && res.memoryAfter.heapUsedMB > 0);
  assert.equal(mutex.currentOwner(), null, 'Inspector mutex must be released after capture');
  const hasTestAllocator = res.topAllocators.some(a => a.frame.includes('allocateHotspotTestPayload'))
    || res.topRetainers.some(a => a.frame.includes('allocateHotspotTestPayload'));
  assert.equal(hasTestAllocator, true, `Expected allocateHotspotTestPayload in profile, got ${JSON.stringify(res.topAllocators.slice(0, 5))}`);
});

test('installHostMemoryWatchdog emits MEMORY_SPIKE alert into CausalTraceLedger anomalies.jsonl', async () => {
  const tmpDir = fs.mkdtempSync(path.join('/mnt/cache/data-cache', 'hapi-mem-watchdog-'));
  const traceDir = path.join(tmpDir, 'traces');
  const logDir = path.join(tmpDir, 'logs');
  const ledger = new CausalTraceLedger(traceDir);
  const mutex = createInspectorMutex();
  let step = 0;
  const MiB = 1024 * 1024;
  const watchdog = installHostMemoryWatchdog({
    ledger,
    mutex,
    logDir,
    intervalMs: 60_000,
    highWaterRssMB: 2048,
    spikeDeltaMB: 256,
    cooldownMs: 5_000,
    sampleWindowMs: 250,
    readMemory: () => {
      step += 1;
      const rss = (step <= 1 ? 300 : 720) * MiB;
      const heapUsed = (step <= 1 ? 120 : 480) * MiB;
      return {
        rss,
        heapTotal: heapUsed + 32 * MiB,
        heapUsed,
        external: 16 * MiB,
        arrayBuffers: 8 * MiB,
      };
    },
  });
  try {
    const alert = await watchdog.triggerCheckNow();
    assert.ok(alert, 'Expected MEMORY_SPIKE alert on +420 MiB jump');
    assert.equal(alert.code, 'MEMORY_SPIKE');
    assert.ok(alert.logFile && fs.existsSync(alert.logFile), 'Alert must persist JSON report to logDir');
    const anomaliesPath = path.join(traceDir, 'anomalies.jsonl');
    assert.equal(fs.existsSync(anomaliesPath), true, 'Alert must be mirrored into traces/anomalies.jsonl');
    const rows = fs.readFileSync(anomaliesPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].effectCode, 'MEMORY_SPIKE');
    assert.equal(rows[0].diagnosis?.anomalyKind, 'MEMORY_HOTSPOT:MEMORY_SPIKE');
    assert.equal(rows[0].diagnosis?.rssMB, 720);
    assert.equal(watchdog.getStatus().recentAlerts.length, 1);
  } finally {
    watchdog.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mountHostOpsRoutes exposes /hapi-dsh/debug/heap-profile and /hapi-dsh/debug/memory', async () => {
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void> | void>();
  const mutex = createInspectorMutex();
  const unmount = mountHostOpsRoutes({
    webServer: {
      register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    } as never,
    reject: () => undefined,
    dataDirectory: '/mnt/cache/data-cache',
    gateway: { catalog: async () => ({ sessions: [], sources: [] }), read: async () => ({ entries: [], hasOlder: false }) } as never,
    federation: { listMachines: () => [] } as never,
    inspectorMutex: mutex,
  });

  const invoke = async (routePath: string, method: string, bodyObj?: unknown) => {
    const handler = routes.get(routePath);
    assert.ok(handler, `Missing route ${routePath}`);
    const req = Object.assign(new EventEmitter(), {
      method,
      url: routePath,
      async *[Symbol.asyncIterator]() {
        if (bodyObj !== undefined) yield Buffer.from(JSON.stringify(bodyObj));
      },
    }) as unknown as IncomingMessage;
    let statusCode = 200;
    let responseBody = '';
    const res = {
      writableEnded: false,
      writeHead(code: number) { statusCode = code; },
      end(chunk?: string) {
        if (chunk) responseBody += chunk;
        this.writableEnded = true;
      },
    } as unknown as ServerResponse;
    await handler(req, res);
    return { statusCode, json: JSON.parse(responseBody) };
  };

  try {
    const memRes = await invoke('/hapi-dsh/debug/memory', 'GET');
    assert.equal(memRes.statusCode, 200);
    assert.equal(memRes.json.ok, true);
    assert.ok(memRes.json.memory.rssMB > 0);

    const heapRes = await invoke('/hapi-dsh/debug/heap-profile', 'POST', { action: 'window', ms: 150 });
    assert.equal(heapRes.statusCode, 200);
    assert.equal(heapRes.json.ok, true);
    assert.equal(heapRes.json.action, 'window');
    assert.ok(Array.isArray(heapRes.json.topAllocators));

    // Shared mutex conflict returns 409
    assert.equal(mutex.acquire('other-profiler'), true);
    const busyRes = await invoke('/hapi-dsh/debug/heap-profile', 'POST', { action: 'window', ms: 150 });
    assert.equal(busyRes.statusCode, 409);
    mutex.release('other-profiler');
  } finally {
    unmount();
  }
});

test('mem-hotspot-recorder.mjs captures allocation hotspot in child process and writes anomaly', async () => {
  const tmpDir = fs.mkdtempSync(path.join('/mnt/cache/data-cache', 'hapi-mem-child-'));
  const anomaliesPath = path.join(tmpDir, 'anomalies.jsonl');
  const preloadPath = path.resolve('scripts/mem-hotspot-recorder.mjs');
  const script = `
    if (process.report && (process.report.excludeEnv !== true || process.report.reportOnFatalError !== false)) {
      process.stderr.write('REPORT_PRIVACY_GUARD_FAILED\\n');
      process.exit(3);
    }
    function childLeakBurst() {
      const arr = [];
      for (let i = 0; i < 320; i++) arr.push(Buffer.alloc(256 * 1024, 1).toString('latin1'));
      return arr;
    }
    const hold = childLeakBurst();
    setTimeout(() => { if (hold.length === 0) process.exit(2); }, 900);
  `;
  try {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['--import', preloadPath, '-e', script, '--', '--secret-sentinel=DO_NOT_LOG'], {
        env: {
          ...process.env,
          HAPI_SECRET_SENTINEL: 'ENV_DO_NOT_LOG',
          HAPI_MEM_RECORDER: '1',
          HAPI_MEM_WATCH_MB: '90',
          HAPI_MEM_SPIKE_MB: '40',
          HAPI_MEM_HARD_ABORT_MB: '0',
          HAPI_MEM_POLL_MS: '120',
          HAPI_MEM_SAMPLE_INTERVAL: '16384',
          HAPI_MEM_LOG_DIR: tmpDir,
          HAPI_MEM_ANOMALIES_PATH: anomaliesPath,
          HAPI_MEM_LABEL: 'test-child-burst',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', d => { stderr += d.toString(); });
      child.on('close', code => resolve({ code, stderr }));
    });
    assert.equal(result.code, 0, `Child exited ${result.code}: ${result.stderr}`);
    assert.ok(result.stderr.includes('[mem-hotspot]'), `Expected [mem-hotspot] alert on stderr, got: ${result.stderr}`);
    assert.equal(fs.existsSync(anomaliesPath), true, 'Expected child recorder to append anomaly to anomalies.jsonl');
    const rows = fs.readFileSync(anomaliesPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(rows.length >= 1);
    assert.match(String(rows[0].effectCode), /^MEMORY_/);
    assert.ok(rows[0].diagnosis?.rssMB >= 80);
    const jsonFiles = fs.readdirSync(tmpDir).filter(f => f.startsWith('mem-hotspot-') && f.endsWith('.json'));
    assert.ok(jsonFiles.length >= 1);
    const reportPath = path.join(tmpDir, jsonFiles[0]!);
    const mode = fs.statSync(reportPath).mode & 0o777;
    assert.equal(mode, 0o600, `Expected 0600 permissions on hotspot report, got ${mode.toString(8)}`);
    const reportRaw = fs.readFileSync(reportPath, 'utf8');
    assert.equal(reportRaw.includes('DO_NOT_LOG'), false, 'Hotspot report must not persist raw argv or env secrets');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('host-trace-middleware populates topAllocator on MEMORY_ALLOC_SPIKE from cached profiler hint and warms on cold cache', async () => {
  const tmpDir = fs.mkdtempSync(path.join('/mnt/cache/data-cache', 'hapi-mem-spike-attr-'));
  const traceDir = path.join(tmpDir, 'traces');
  const ledger = new CausalTraceLedger(traceDir);
  clearTopAllocatorHint();
  let warmCalled = 0;
  let registeredHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void> | void) | undefined;
  const webServer = {
    register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) {
      registeredHandler = route.handler;
      return () => { registeredHandler = undefined; };
    },
    registerUpgrade() { return () => {}; },
  };
  const restore = installHostTraceMiddleware(
    { webServer: webServer as never },
    ledger,
    { onMemoryAllocSpike: () => { warmCalled++; } },
  );
  const origMem = process.memoryUsage;
  const MiB = 1024 * 1024;
  let memStep = 0;
  process.memoryUsage = (() => {
    memStep++;
    // Odd = before request (200 MiB), Even = after request (290 MiB -> +90 MiB spike)
    const heapUsed = (memStep % 2 === 1 ? 200 : 290) * MiB;
    return { rss: 450 * MiB, heapTotal: 320 * MiB, heapUsed, external: 10 * MiB, arrayBuffers: 4 * MiB };
  }) as typeof process.memoryUsage;

  const invokeReq = async () => {
    const req = { method: 'POST', url: '/api/hhpi/read' } as IncomingMessage;
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      statusMessage: 'OK',
      writableFinished: false,
      getHeader: () => undefined,
    }) as unknown as ServerResponse;
    await registeredHandler!(req, res);
    (res as unknown as { writableFinished: boolean }).writableFinished = true;
    res.emit('finish');
    await new Promise(r => setTimeout(r, 30));
  };

  try {
    webServer.register({ path: '/api/hhpi/read', handler: async () => {} });
    // 1. Cold cache: triggers onMemoryAllocSpike warmup callback
    await invokeReq();
    assert.equal(warmCalled, 1, 'Expected cold-cache spike to trigger non-blocking allocator hint warmup');

    // 2. Populated hint: attaches diagnosis.topAllocator and includes it in alertText
    recordTopAllocatorHint('parseLargeTranscript @ src/remote/history.ts:142', 42.5);
    assert.equal(getTopAllocatorHint(), 'parseLargeTranscript @ src/remote/history.ts:142');
    await invokeReq();
    assert.equal(warmCalled, 1, 'Warm hint must not re-trigger background sample');

    const anomaliesPath = path.join(traceDir, 'anomalies.jsonl');
    const rows = fs.readFileSync(anomaliesPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].effectCode, 'MEMORY_ALLOC_SPIKE');
    assert.equal(rows[0].diagnosis?.topAllocator, undefined);
    assert.equal(rows[1].effectCode, 'MEMORY_ALLOC_SPIKE');
    assert.equal(rows[1].diagnosis?.topAllocator, 'parseLargeTranscript @ src/remote/history.ts:142');
    assert.ok(String(rows[1].alertText).includes('parseLargeTranscript @ src/remote/history.ts:142'));
  } finally {
    process.memoryUsage = origMem;
    clearTopAllocatorHint();
    restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('installHostMemoryWatchdog captures cooldown-throttled CPU_HOTSPOT alert on severe loopLagP99Ms', async () => {
  const tmpDir = fs.mkdtempSync(path.join('/mnt/cache/data-cache', 'hapi-cpu-watchdog-'));
  const traceDir = path.join(tmpDir, 'traces');
  const logDir = path.join(tmpDir, 'logs');
  const ledger = new CausalTraceLedger(traceDir);
  const mutex = createInspectorMutex();
  const MiB = 1024 * 1024;
  const watchdog = installHostMemoryWatchdog({
    ledger,
    mutex,
    logDir,
    intervalMs: 60_000,
    highWaterRssMB: 4096,
    spikeDeltaMB: 1024,
    cpuLagThresholdMs: 250,
    cpuCooldownMs: 300_000,
    cpuSampleWindowMs: 120,
    readMemory: () => ({
      rss: 256 * MiB,
      heapTotal: 128 * MiB,
      heapUsed: 96 * MiB,
      external: 8 * MiB,
      arrayBuffers: 4 * MiB,
    }),
    readLoopLagP99Ms: () => 312.5,
  });

  try {
    const memAlert = await watchdog.triggerCheckNow();
    assert.equal(memAlert, null, 'No memory alert expected under memory thresholds');
    const status1 = watchdog.getStatus();
    assert.equal(status1.recentCpuAlerts.length, 1, 'Expected one CPU_HOTSPOT alert');
    const cpuAlert = status1.recentCpuAlerts[0]!;
    assert.equal(cpuAlert.code, 'CPU_HOTSPOT');
    assert.equal(cpuAlert.loopLagP99Ms, 312.5);
    assert.ok(cpuAlert.logFile && fs.existsSync(cpuAlert.logFile), 'CPU alert must persist cpu-alert-host-*.json');
    assert.ok(path.basename(cpuAlert.logFile).startsWith('cpu-alert-host-'));
    const mode = fs.statSync(cpuAlert.logFile).mode & 0o777;
    assert.equal(mode, 0o600);

    const anomaliesPath = path.join(traceDir, 'anomalies.jsonl');
    const rows = fs.readFileSync(anomaliesPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].effectCode, 'CPU_HOTSPOT');
    assert.equal(rows[0].diagnosis?.anomalyKind, 'CPU_HOTSPOT');
    assert.equal(rows[0].diagnosis?.lagMs, 312.5);

    // Second check within cooldown MUST NOT emit a duplicate CPU alert
    await watchdog.triggerCheckNow();
    assert.equal(watchdog.getStatus().recentCpuAlerts.length, 1, 'CPU hotspot capture must respect cooldownMs');
    const rowsAfter = fs.readFileSync(anomaliesPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(rowsAfter.length, 1);
  } finally {
    watchdog.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
