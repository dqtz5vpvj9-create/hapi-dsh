#!/usr/bin/env node
/**
 * 1-Command Dedicated Runtime Forensics & Acceptance Gate (arXiv:2611.17304, 2609.30725, 2608.23550, 2610.13361).
 * Surfaces W3C Server-Timing + Simplex Elasticity + Hawkes Self-Excitation + Online Tail Surprisal diagnosis.
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  HawkesSelfExcitationTracker,
  formatTraceparent,
  parseServerTiming,
  simplexAttribution,
} from '@dsh-remote/native-runtime/shared/gradient-telemetry';

const DEFAULT_TRACES_DIR = process.env.HAPI_DSH_TRACES_DIR
  || '/mnt/cache/hapi-dsh-runtime/dsh-home/profiles/hapi/data/hapi-dsh/traces';
const DEFAULT_GATE_DIR = process.env.HAPI_DSH_GATE_DIR || '/mnt/cache/data-cache';
const LAUNCH_URL_PATH = '/home/chris/.config/hapi-dsh/launch-url';
const FORENSICS_LOG_DIR = process.env.HAPI_DSH_FORENSICS_LOG_DIR || '/mnt/cache/data-cache/hapi-logs';
const P0_INTERRUPTIONS_PATH = `${FORENSICS_LOG_DIR}/p0-session-interruptions.jsonl`;

export function sanitizeGateId(rawGateId) {
  if (typeof rawGateId !== 'string') return 'default';
  const cleaned = rawGateId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'default';
}

export function resolveGateStatePath(gateId = 'default', gateDir = DEFAULT_GATE_DIR) {
  return path.join(gateDir, `hapi-dsh-forensics-gate-${sanitizeGateId(gateId)}.json`);
}

function writeForensicsLog(tag, fullPayload) {
  fs.mkdirSync(FORENSICS_LOG_DIR, { recursive: true });
  const file = `${FORENSICS_LOG_DIR}/forensics-${tag}-${Date.now()}.json`;
  fs.writeFileSync(file, JSON.stringify(fullPayload, null, 2));
  return file;
}

function compactAnomaly(a) {
  return {
    at: a.startedAt,
    surface: a.surface,
    outcome: a.outcome,
    effect: a.effectCode,
    ms: a.settledMs,
    target: String(a.target || '').slice(0, 90),
  };
}

function compactHop(h) {
  if (!h) return null;
  return `${h.ok ? 'ok' : 'FAIL'} ${h.ms}ms (${h.dominant}:${h.dominantShare ?? 0}, ${h.detail})`;
}

function parseCommaList(raw, targetSet) {
  if (typeof raw !== 'string') return;
  for (const item of raw.split(',')) {
    const trimmed = item.trim();
    if (trimmed) targetSet.add(trimmed);
  }
}

export function parseForensicsCliArgs(argvList) {
  const args = new Set(argvList);
  let profileTarget = null;
  let heapProfileTarget = null;
  let heapSampleMs = 1500;
  let gateId = 'default';
  let tracesDir = DEFAULT_TRACES_DIR;
  let gateDir = DEFAULT_GATE_DIR;
  const clientInstances = new Set();
  const runIds = new Set();
  const sessionIds = new Set();

  for (let i = 0; i < argvList.length; i++) {
    const cur = argvList[i];
    const next = argvList[i + 1];
    const hasVal = typeof next === 'string' && !next.startsWith('--');
    if (cur === '--profile') {
      profileTarget = hasVal ? argvList[++i] : 'localCatalog';
    } else if (cur === '--heap-profile') {
      heapProfileTarget = hasVal ? argvList[++i] : 'window';
    } else if (cur === '--ms' && hasVal) {
      const n = Number(argvList[++i]);
      if (Number.isFinite(n) && n >= 100) heapSampleMs = Math.min(10_000, Math.round(n));
    } else if (cur === '--gate-id' && hasVal) {
      gateId = sanitizeGateId(argvList[++i]);
    } else if (cur === '--client-instance' && hasVal) {
      parseCommaList(argvList[++i], clientInstances);
    } else if (cur === '--run-id' && hasVal) {
      parseCommaList(argvList[++i], runIds);
    } else if (cur === '--session-id' && hasVal) {
      parseCommaList(argvList[++i], sessionIds);
    } else if (cur === '--traces-dir' && hasVal) {
      tracesDir = argvList[++i];
    } else if (cur === '--gate-dir' && hasVal) {
      gateDir = argvList[++i];
    }
  }
  if (args.size === 0) args.add('--all');
  return {
    args,
    profileTarget,
    heapProfileTarget,
    heapSampleMs,
    gateId,
    tracesDir,
    gateDir,
    filters: { clientInstances, runIds, sessionIds },
  };
}

function scanZeroSleepViolations() {
  const files = [
    '/mnt/cache/src/hapi-dsh/scripts/e2e-must6-web.mjs',
    '/mnt/cache/src/hapi-dsh/scripts/e2e-must6-go.py',
    '/mnt/cache/src/hapi-dsh/src/client/agent-functions.ts',
    '/mnt/cache/src/dsh-Go/app/lib/agent/agent_functions_bridge.dart',
    '/mnt/cache/src/dsh-Go/app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/agent/AgentFunctionsPlugin.kt',
  ];
  const patterns = [
    { name: 'time.sleep', re: /\btime\.sleep\s*\(/ },
    { name: 'Thread.sleep', re: /\bThread\.sleep\s*\(/ },
    { name: 'Future.delayed', re: /\bFuture\.delayed\s*\(/ },
    { name: 'setTimeout', re: /\bsetTimeout\s*\(/ },
    { name: 'delay()', re: /\bdelay\s*\(/ },
    { name: 'shell_sleep', re: /\bsleep\s+\d+/ },
    { name: 'external_poll_until', re: /\b(?:function\s+until|def\s+wait_until)\s*\(/ },
  ];
  const violations = [];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    let inPyDocstring = false;
    for (let idx = 0; idx < lines.length; idx++) {
      const trimmed = lines[idx].trim();
      if (file.endsWith('.py') && (trimmed.startsWith('"""') || trimmed.startsWith("'''"))) {
        const delim = trimmed.slice(0, 3);
        const rest = trimmed.slice(3);
        if (!rest.includes(delim)) inPyDocstring = !inPyDocstring;
        continue;
      }
      if (inPyDocstring) continue;
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#') || trimmed.startsWith('/*')) continue;
      for (const p of patterns) {
        if (p.re.test(trimmed)) {
          violations.push({ file: path.basename(file), line: idx + 1, rule: p.name, text: trimmed.slice(0, 100) });
        }
      }
    }
  }
  return violations;
}

async function profileLinuxViaInspector(origin, cookie, action) {
  const pidRes = spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', 'hapi-dsh-host.service'], { encoding: 'utf8' });
  const mainPid = Number((pidRes.stdout || '').trim());
  if (!mainPid) throw new Error('Could not resolve hapi-dsh-host.service MainPID');
  // Resolve the actual @deepseek-ai/dsh worker child PID under MainPID (MainPID is cli.js wrapper)
  const childRes = spawnSync('ps', ['--ppid', String(mainPid), '-o', 'pid=,cmd='], { encoding: 'utf8' });
  const childLine = (childRes.stdout || '').trim().split('\n').find(l => l.includes('dsh/lib/bin.js') || l.includes('--profile hapi'))
    || (childRes.stdout || '').trim().split('\n')[0] || '';
  const pid = Number(childLine.trim().split(/\s+/)[0]) || mainPid;
  process.kill(pid, 'SIGUSR1');
  let wsUrl = null;
  for (let i = 0; i < 20; i++) {
    try {
      const listRes = await fetch('http://127.0.0.1:9229/json/list', { signal: AbortSignal.timeout(1000) });
      const targets = await listRes.json();
      wsUrl = targets[0]?.webSocketDebuggerUrl;
      if (wsUrl) break;
    } catch {}
  }
  if (!wsUrl) throw new Error(`Inspector endpoint did not open for Linux Host PID ${pid}`);
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const onMsg = ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== id) return;
      ws.removeEventListener('message', onMsg);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const t0 = performance.now();
  try {
    await call('Profiler.enable');
    await call('Profiler.setSamplingInterval', { interval: 200 });
    await call('Profiler.start');
    if (action === 'localCatalog') {
      await fetch(`${origin}/api/hhpi/catalog`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'hhpi/catalog', payload: { args: {} } }),
        signal: AbortSignal.timeout(20_000),
      });
    } else if (action === 'machines') {
      await fetch(`${origin}/hapi-dsh/machines`, { headers: { cookie }, signal: AbortSignal.timeout(10_000) });
    }
    const { profile } = await call('Profiler.stop');
    await call('Profiler.disable').catch(() => {});
    const durationMs = Math.round(performance.now() - t0);
    const nodes = new Map((profile.nodes || []).map(n => [n.id, n]));
    const hits = new Map();
    const samples = profile.samples || [];
    let activeSamples = 0;
    for (const sid of samples) {
      const cf = nodes.get(sid)?.callFrame;
      if (!cf) continue;
      const fn = cf.functionName || '(anonymous)';
      if (fn === '(idle)' || fn === '(program)' || fn === '(garbage collector)') continue;
      activeSamples += 1;
      const url = String(cf.url || '(native)').replace(/^file:\/\//, '');
      const shortUrl = url.length > 68 ? `...${url.slice(-65)}` : url;
      const key = `${fn} @ ${shortUrl}:${(cf.lineNumber ?? 0) + 1}`;
      hits.set(key, (hits.get(key) || 0) + 1);
    }
    const topActiveFrames = [...hits.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([frame, count]) => ({ frame, samples: count, activeShare: activeSamples ? Number((count / activeSamples).toFixed(3)) : 0 }));
    return { ok: true, surface: 'linux-host', via: 'sigusr1-inspector', pid, action, durationMs, totalSamples: samples.length, activeSamples, topActiveFrames };
  } finally {
    ws.close();
  }
}

async function runTriggeredProfile(target) {
  if (!fs.existsSync(LAUNCH_URL_PATH)) return { ok: false, error: 'Missing launch-url' };
  const launchUrl = fs.readFileSync(LAUNCH_URL_PATH, 'utf8').trim();
  const origin = new URL(launchUrl).origin;
  const r0 = await fetch(launchUrl, { redirect: 'manual' });
  const cookie = r0.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

  if (target === 'localCatalog' || target === 'machines' || target === 'window') {
    const res = await fetch(`${origin}/hapi-dsh/debug/cpu-profile`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ action: target }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 200) {
      return await res.json();
    }
    return await profileLinuxViaInspector(origin, cookie, target);
  }
  if (['winCatalog', 'winAgyRead', 'winCodexRead'].includes(target)) {
    const winOps = '/mnt/cache/src/hapi-dsh/scripts/win-ops.mjs';
    const child = spawnSync(process.execPath, [winOps, 'cpu-profile', '--trigger', target], {
      encoding: 'utf8',
      timeout: 45_000,
    });
    const raw = (child.stdout || '').trim();
    try { return JSON.parse(raw); } catch { return { ok: false, error: (child.stderr || raw).slice(0, 240) }; }
  }
  throw new Error(`Unknown --profile target "${target}". Expected: localCatalog | winCatalog | winAgyRead | winCodexRead`);
}

async function runTriggeredHeapProfile(target, ms = 1500) {
  if (!fs.existsSync(LAUNCH_URL_PATH)) return { ok: false, error: 'Missing launch-url' };
  const launchUrl = fs.readFileSync(LAUNCH_URL_PATH, 'utf8').trim();
  const origin = new URL(launchUrl).origin;
  const r0 = await fetch(launchUrl, { redirect: 'manual' });
  const cookie = r0.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

  if (target === 'localCatalog' || target === 'machines' || target === 'window') {
    const res = await fetch(`${origin}/hapi-dsh/debug/heap-profile`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ action: target, ms }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 200) return await res.json();
    return { ok: false, status: res.status, error: (await res.text().catch(() => '')).slice(0, 240) };
  }
  if (['winCatalog', 'winAgyRead', 'winCodexRead', 'winWindow'].includes(target)) {
    const winOps = '/mnt/cache/src/hapi-dsh/scripts/win-ops.mjs';
    const cliArgs = [winOps, 'heap-profile', '--ms', String(ms), ...(target === 'winWindow' ? [] : ['--trigger', target])];
    const child = spawnSync(process.execPath, cliArgs, { encoding: 'utf8', timeout: 45_000 });
    const raw = (child.stdout || '').trim();
    try { return JSON.parse(raw); } catch { return { ok: false, error: (child.stderr || raw).slice(0, 240) }; }
  }
  throw new Error(`Unknown --heap-profile target "${target}". Expected: localCatalog | machines | window | winCatalog | winAgyRead | winCodexRead | winWindow`);
}

function probeLocalBrokerHealth() {
  const sockPath = process.env.HAPI_DSH_ENGINE_BROKER_SOCK || '/mnt/cache/hapi-dsh-runtime/host-engine.sock';
  return new Promise(resolve => {
    let settled = false;
    let buf = '';
    const finish = val => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(val);
    };
    const sock = net.createConnection(sockPath);
    const timer = setTimeout(() => finish({ healthy: false, sockPath, error: 'timeout' }), 400);
    timer.unref?.();
    sock.once('connect', () => sock.write('{"__broker":"status"}\n'));
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      try {
        const parsed = JSON.parse(buf.slice(0, nl));
        finish({
          healthy: parsed?.ok === true,
          sockPath,
          pid: parsed?.pid ?? null,
          engines: Array.isArray(parsed?.engines) ? parsed.engines.map(e => ({
            key: e.key,
            pid: e.pid,
            alive: e.alive,
            attached: e.attached,
            inFlight: e.inFlightCount,
            buffered: e.bufferedCount,
          })) : [],
        });
      } catch {
        finish({ healthy: false, sockPath, error: 'invalid_json' });
      }
    });
    sock.once('error', err => finish({ healthy: false, sockPath, error: err?.code || err?.message || 'error' }));
    sock.once('close', () => finish({ healthy: false, sockPath, error: 'closed' }));
  });
}

function scanLocalProcs() {
  if (process.platform !== 'linux') return { supported: false, topByRss: [] };
  const procs = [];
  let totalRssMB = 0;
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').trim().split(/\s+/);
      const rssMB = Math.round(((Number(statm[1] || 0) * 4096) / (1024 * 1024)) * 10) / 10;
      if (rssMB < 10) continue;
      totalRssMB += rssMB;
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim().slice(0, 120);
      const cgroupRaw = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim();
      const cgroup = cgroupRaw.split('/').slice(-1)[0] || cgroupRaw;
      procs.push({ pid, rssMB, cgroup, cmd: cmdline || '(kernel/unnamed)' });
    } catch { /* process exited or permission denied */ }
  }
  procs.sort((a, b) => b.rssMB - a.rssMB);
  const agyInHostCgroup = procs.filter(p => /\bagy\b/.test(p.cmd) && p.cgroup === 'hapi-dsh-host.service');
  return {
    supported: true,
    totalTrackedRssMB: Math.round(totalRssMB),
    highMemProcsCount: procs.filter(p => p.rssMB >= 1536).length,
    agyInLegacyHostCgroup: agyInHostCgroup.map(p => p.pid),
    topByRss: procs.slice(0, 10),
  };
}

function isStaticPath(text) {
  return text.includes('/assets/')
    || text.includes('/open-in-app/icon/')
    || (text.includes('/plugins/') && !text.endsWith('/plugins/events'))
    || /\.(?:js|css|woff2|svg|png|ico)(?:$|[?#])/i.test(text);
}

function inspectJsonlHeader(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, size: 0, firstLineByteLen: 0, firstLineHash: null, firstLineText: null };
  }
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    return { exists: true, size: 0, firstLineByteLen: 0, firstLineHash: null, firstLineText: null };
  }
  const probeLen = Math.min(stat.size, 64 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(probeLen);
    const bytesRead = fs.readSync(fd, buf, 0, probeLen, 0);
    const slice = buf.subarray(0, bytesRead);
    const nlIdx = slice.indexOf(0x0a);
    const lineLen = nlIdx >= 0 ? nlIdx + 1 : slice.length;
    const lineBuf = slice.subarray(0, lineLen);
    const firstLineHash = createHash('sha256').update(lineBuf).digest('hex');
    const firstLineText = lineBuf.toString('utf8').replace(/\r?\n$/, '').slice(0, 240);
    return {
      exists: true,
      size: stat.size,
      firstLineByteLen: lineLen,
      firstLineHash,
      firstLineText,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function readRotationGeneration(tracesDir, name) {
  const metaPath = path.join(tracesDir, `${name}.meta.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    return typeof parsed?.generation === 'number' && Number.isSafeInteger(parsed.generation)
      ? parsed.generation
      : null;
  } catch {
    return null;
  }
}

export function snapshotLedgerMarker(tracesDir, name) {
  const current = inspectJsonlHeader(path.join(tracesDir, `${name}.jsonl`));
  const rotated = inspectJsonlHeader(path.join(tracesDir, `${name}.1.jsonl`));
  const generation = readRotationGeneration(tracesDir, name);
  return {
    offset: current.size,
    firstLineByteLen: current.firstLineByteLen,
    firstLineHash: current.firstLineHash,
    firstLineText: current.firstLineText,
    rotatedExists: rotated.exists,
    rotatedSize: rotated.size,
    rotatedFirstLineByteLen: rotated.firstLineByteLen,
    rotatedFirstLineHash: rotated.firstLineHash,
    generation,
  };
}

function readJsonlFromOffset(filePath, byteOffset = 0) {
  if (!fs.existsSync(filePath)) return [];
  const stat = fs.statSync(filePath);
  if (stat.size <= byteOffset) return [];
  const len = stat.size - byteOffset;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, byteOffset);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    return text
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

export function readPostStartLedger(tracesDir, name, markerOrOffset, startedAt = 0) {
  const currentPath = path.join(tracesDir, `${name}.jsonl`);
  const rotatedPath = path.join(tracesDir, `${name}.1.jsonl`);
  const marker = typeof markerOrOffset === 'number'
    ? { offset: markerOrOffset, firstLineByteLen: 0, firstLineHash: null, firstLineText: null }
    : (markerOrOffset || { offset: 0, firstLineByteLen: 0, firstLineHash: null, firstLineText: null });
  const offset = typeof marker.offset === 'number' && marker.offset >= 0 ? marker.offset : 0;
  const filterSince = rows => startedAt > 0
    ? rows.filter(x => x && (x.startedAt || x.receivedAt || 0) >= startedAt - 1000)
    : rows.filter(Boolean);

  const curGen = readRotationGeneration(tracesDir, name);
  if (typeof marker.generation === 'number' && typeof curGen === 'number') {
    if (curGen - marker.generation > 1 || curGen < marker.generation) {
      return { spans: [], rotated: true, truncated: true, reason: `${name}:rotated_more_than_once` };
    }
  }

  const current = inspectJsonlHeader(currentPath);
  const rotated = inspectJsonlHeader(rotatedPath);

  if (offset > 0 && marker.firstLineHash) {
    const currentMatches = current.exists
      && current.size >= offset
      && current.firstLineByteLen === marker.firstLineByteLen
      && current.firstLineHash === marker.firstLineHash;
    const rotatedMatches = rotated.exists
      && rotated.size >= offset
      && rotated.firstLineByteLen === marker.firstLineByteLen
      && rotated.firstLineHash === marker.firstLineHash;
    const rotatedNewlyAcquiredMarker = rotatedMatches
      && (marker.rotatedFirstLineHash !== marker.firstLineHash || (marker.rotatedSize ?? 0) < offset);

    if (currentMatches && !rotatedNewlyAcquiredMarker) {
      return {
        spans: filterSince(readJsonlFromOffset(currentPath, offset)),
        rotated: false,
        truncated: false,
      };
    }
    if (rotatedMatches) {
      const combined = [
        ...readJsonlFromOffset(rotatedPath, offset),
        ...readJsonlFromOffset(currentPath, 0),
      ];
      return {
        spans: filterSince(combined),
        rotated: true,
        truncated: false,
      };
    }
    return {
      spans: [],
      rotated: true,
      truncated: true,
      reason: `${name}:start_marker_overwritten_or_truncated`,
    };
  }

  // offset === 0 (or legacy numeric offset without hash)
  if (offset > 0) {
    if (current.exists && current.size >= offset) {
      return { spans: filterSince(readJsonlFromOffset(currentPath, offset)), rotated: false, truncated: false };
    }
    if (rotated.exists && rotated.size >= offset) {
      const combined = [...readJsonlFromOffset(rotatedPath, offset), ...readJsonlFromOffset(currentPath, 0)];
      return { spans: filterSince(combined), rotated: true, truncated: false };
    }
    return { spans: [], rotated: true, truncated: true, reason: `${name}:legacy_offset_truncated` };
  }

  const hadPrevRotated = Boolean(marker.rotatedExists);
  const rotatedUnchanged = (!hadPrevRotated && !rotated.exists)
    || (hadPrevRotated && rotated.exists
      && rotated.size === (marker.rotatedSize ?? 0)
      && rotated.firstLineHash === (marker.rotatedFirstLineHash ?? null));

  if (rotatedUnchanged) {
    return {
      spans: filterSince(readJsonlFromOffset(currentPath, 0)),
      rotated: false,
      truncated: false,
    };
  }
  if (rotated.exists) {
    // If generation metadata was absent (e.g. manual rename), check if rotated.1.jsonl's first line predates startedAt
    // when hadPrevRotated was false; if rotated.1.jsonl exists with post-start spans, read both rotated + current.
    const combined = [
      ...readJsonlFromOffset(rotatedPath, 0),
      ...readJsonlFromOffset(currentPath, 0),
    ];
    return {
      spans: filterSince(combined),
      rotated: true,
      truncated: false,
    };
  }
  return {
    spans: [],
    rotated: true,
    truncated: true,
    reason: `${name}:rotated_ledger_deleted`,
  };
}

export function computeReactiveStorms(spans, maxSpans = Infinity) {
  const hawkes = new HawkesSelfExcitationTracker();
  const ordered = [...spans].sort((a, b) => ((a.startedAt || a.receivedAt || 0) - (b.startedAt || b.receivedAt || 0)));
  const slice = Number.isFinite(maxSpans) ? ordered.slice(-maxSpans) : ordered;
  const reactiveStorms = [];
  for (const row of slice) {
    const ts = row.startedAt || row.receivedAt || 0;
    if (['click', 'submit', 'keydown', 'tap', 'route'].includes(row.action)) {
      hawkes.noteGesture(ts);
    }
    if (Array.isArray(row.rpcs)) {
      for (const r of row.rpcs) {
        const targetStr = r.target ? String(r.target) : '';
        if (isStaticPath(targetStr) || isStaticPath(String(r.method || ''))) continue;
        const subMethod = targetStr ? (/method=([^\s]+)/.exec(targetStr)?.[1] ?? '') : '';
        const endpoint = `${row.surface}:${r.method}${subMethod ? ':' + subMethod : ''}`;
        const shardSig = targetStr ? targetStr.slice(0, 240) : undefined;
        const start = ts + (r.offsetMs || 0);
        const finish = hawkes.onStart(endpoint, start, shardSig);
        const alert = finish(start + (r.durationMs || 1), r.ok !== false);
        if (alert) {
          reactiveStorms.push({ key: shardSig ? `${endpoint}:${shardSig}` : endpoint, ...alert });
        }
      }
    }
  }
  return reactiveStorms;
}

export function isSoftTailObservation(x) {
  if (!x || typeof x !== 'object') return false;
  if (x.surface === 'host' && x.effectCode === 'DISPOSED' && String(x.target || '').startsWith('changes ')) return true;
  if (x.outcome !== 'stalled_pending') return false;
  if (String(x.effectCode || '').includes('STORM') || String(x.effectCode || '').includes('LOOP')) return false;
  const rpcs = Array.isArray(x.rpcs) ? x.rpcs : [];
  if (rpcs.some(r => r.ok === false || r.semanticStatus === 'rejected' || r.semanticStatus === 'degraded')) return false;
  // Separate off-critical-path background polling/SWR (action === 'rpc' or onCriticalPath === false) from user-blocking critical-path stalls
  if (x.action === 'rpc' || x.diagnosis?.onCriticalPath === false) return (x.settledMs || 0) < 25_000;
  return (x.settledMs || 0) < 15_000;
}

export function matchesGateFilter(span, filters) {
  if (!filters) return true;
  const clientInstances = filters.clientInstances instanceof Set ? filters.clientInstances : new Set(filters.clientInstances || []);
  const runIds = filters.runIds instanceof Set ? filters.runIds : new Set(filters.runIds || []);
  const sessionIds = filters.sessionIds instanceof Set ? filters.sessionIds : new Set(filters.sessionIds || []);
  if (clientInstances.size === 0 && runIds.size === 0 && sessionIds.size === 0) return true;
  if (!span || typeof span !== 'object') return false;

  if (clientInstances.size > 0) {
    const cid = span.identity?.clientInstanceId;
    if (typeof cid !== 'string' || !clientInstances.has(cid)) return false;
  }

  if (runIds.size > 0) {
    const rid = span.identity?.runId;
    if (typeof rid !== 'string' || !runIds.has(rid)) return false;
  }

  if (sessionIds.size > 0) {
    const candidates = [
      span.sessionId,
      span.identity?.sessionId,
      span.identity?.hapiSessionId,
      span.target,
      ...(Array.isArray(span.rpcs) ? span.rpcs.map(r => r?.target) : []),
    ].filter(v => typeof v === 'string' && v.length > 0);
    let matchedSession = false;
    for (const wantSid of sessionIds) {
      if (candidates.some(c => c === wantSid || c.includes(wantSid))) {
        matchedSession = true;
        break;
      }
    }
    if (!matchedSession) return false;
  }
  return true;
}

export function startForensicsGate({
  gateId = 'default',
  tracesDir = DEFAULT_TRACES_DIR,
  gateDir = DEFAULT_GATE_DIR,
  filters = { clientInstances: new Set(), runIds: new Set(), sessionIds: new Set() },
  nowMs = Date.now(),
} = {}) {
  const safeId = sanitizeGateId(gateId);
  const anomaliesMarker = snapshotLedgerMarker(tracesDir, 'anomalies');
  const causalMarker = snapshotLedgerMarker(tracesDir, 'causal-traces');
  const clientInstances = [...(filters?.clientInstances instanceof Set ? filters.clientInstances : (filters?.clientInstances || []))];
  const runIds = [...(filters?.runIds instanceof Set ? filters.runIds : (filters?.runIds || []))];
  const sessionIds = [...(filters?.sessionIds instanceof Set ? filters.sessionIds : (filters?.sessionIds || []))];
  const hasSavedFilters = clientInstances.length > 0 || runIds.length > 0 || sessionIds.length > 0;
  const state = {
    gateId: safeId,
    startedAt: nowMs,
    tracesDir,
    anomaliesOffset: anomaliesMarker.offset,
    causalOffset: causalMarker.offset,
    anomaliesMarker,
    causalMarker,
    ...(hasSavedFilters ? { filters: { clientInstances, runIds, sessionIds } } : {}),
  };
  fs.mkdirSync(gateDir, { recursive: true });
  const statePath = resolveGateStatePath(safeId, gateDir);
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  return { statePath, state };
}

export function evaluateForensicsGate({
  state,
  tracesDir = state?.tracesDir || DEFAULT_TRACES_DIR,
  filters = { clientInstances: new Set(), runIds: new Set(), sessionIds: new Set() },
  allowEmpty = false,
  skipZeroSleepScan = false,
} = {}) {
  const startedAt = Number(state?.startedAt || 0);
  const causalRead = readPostStartLedger(tracesDir, 'causal-traces', state?.causalMarker ?? state?.causalOffset ?? 0, startedAt);
  const anomRead = readPostStartLedger(tracesDir, 'anomalies', state?.anomaliesMarker ?? state?.anomaliesOffset ?? 0, startedAt);
  const evidenceTruncatedFailure = Boolean(causalRead.truncated || anomRead.truncated);
  const truncationReasons = [causalRead.reason, anomRead.reason].filter(Boolean);

  const anomTraceIds = new Set();
  for (const a of anomRead.spans) {
    if (a && typeof a.traceId === 'string') anomTraceIds.add(a.traceId);
  }
  const unifiedPostStartSpans = [];
  const seenIds = new Set();
  for (const s of causalRead.spans) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.traceId === 'string') seenIds.add(s.traceId);
    unifiedPostStartSpans.push(s);
  }
  for (const a of anomRead.spans) {
    if (!a || typeof a !== 'object') continue;
    if (typeof a.traceId === 'string' && seenIds.has(a.traceId)) continue;
    if (typeof a.traceId === 'string') seenIds.add(a.traceId);
    unifiedPostStartSpans.push(a);
  }

  const savedFilters = state?.filters && typeof state.filters === 'object' ? state.filters : null;
  const rawClientInstances = filters?.clientInstances instanceof Set ? filters.clientInstances : new Set(filters?.clientInstances || []);
  const rawRunIds = filters?.runIds instanceof Set ? filters.runIds : new Set(filters?.runIds || []);
  const rawSessionIds = filters?.sessionIds instanceof Set ? filters.sessionIds : new Set(filters?.sessionIds || []);
  const clientInstances = rawClientInstances.size > 0 ? rawClientInstances : new Set(savedFilters?.clientInstances || []);
  const runIds = rawRunIds.size > 0 ? rawRunIds : new Set(savedFilters?.runIds || []);
  const sessionIds = rawSessionIds.size > 0 ? rawSessionIds : new Set(savedFilters?.sessionIds || []);
  const hasFilters = clientInstances.size > 0 || runIds.size > 0 || sessionIds.size > 0;

  const scopedSpans = hasFilters
    ? unifiedPostStartSpans.filter(span => matchesGateFilter(span, { clientInstances, runIds, sessionIds }))
    : unifiedPostStartSpans;

  const isAnomalySpan = span => {
    if (!span || typeof span !== 'object') return false;
    if (typeof span.traceId === 'string' && anomTraceIds.has(span.traceId)) return true;
    if (span.outcome && span.outcome !== 'fulfilled') return true;
    if (span.userFlagged === true) return true;
    if (Array.isArray(span.rpcs)) {
      return span.rpcs.some(r => r && (!r.ok || r.semanticStatus === 'degraded' || r.semanticStatus === 'rejected' || r.semanticStatus === 'indeterminate'));
    }
    return false;
  };

  const anomalySpans = scopedSpans.filter(isAnomalySpan);
  const hardAnomalies = anomalySpans.filter(x => !isSoftTailObservation(x));
  const tailObservations = anomalySpans.filter(isSoftTailObservation);
  const reactiveStorms = computeReactiveStorms(scopedSpans);
  const zeroSleepViolations = skipZeroSleepScan ? [] : scanZeroSleepViolations();
  const emptyEvidenceFailure = !allowEmpty && scopedSpans.length === 0;
  const passed = !evidenceTruncatedFailure
    && !emptyEvidenceFailure
    && hardAnomalies.length === 0
    && reactiveStorms.length === 0
    && zeroSleepViolations.length === 0;

  return {
    passed,
    gateId: state?.gateId || 'default',
    filtered: hasFilters,
    ...(hasFilters ? {
      appliedFilters: {
        clientInstances: [...clientInstances],
        runIds: [...runIds],
        sessionIds: [...sessionIds],
      },
    } : {}),
    ledgerRotated: Boolean(causalRead.rotated || anomRead.rotated),
    evidenceTruncatedFailure,
    ...(truncationReasons.length ? { truncationReasons } : {}),
    totalPostStartSpansCount: unifiedPostStartSpans.length,
    newTracesCount: scopedSpans.length,
    emptyEvidenceFailure,
    newAnomaliesCount: hardAnomalies.length,
    newAnomalies: hardAnomalies,
    tailObservationsCount: tailObservations.length,
    tailObservations,
    reactiveStorms,
    zeroSleepViolations,
  };
}

function readTailLines(filePath, maxBytes = 512 * 1024) {
  if (!fs.existsSync(filePath)) return [];
  const stat = fs.statSync(filePath);
  if (stat.size === 0) return [];
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    const lines = (start > 0 ? text.slice(text.indexOf('\n') + 1) : text).trim().split('\n').filter(Boolean);
    return lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function inspectTraces(sinceMs = 0, tracesDir = DEFAULT_TRACES_DIR) {
  const anomaliesPath = path.join(tracesDir, 'anomalies.jsonl');
  const causalPath = path.join(tracesDir, 'causal-traces.jsonl');
  const anomalies = readTailLines(anomaliesPath, 256 * 1024);
  const causal = readTailLines(causalPath, 512 * 1024);
  const recentAnomalies = anomalies.slice(-20).map(a => ({
    startedAt: a.startedAt,
    surface: a.surface,
    target: a.target,
    outcome: a.outcome,
    effectCode: a.effectCode,
    settledMs: a.settledMs,
    ...(a.diagnosis ? { diagnosis: a.diagnosis } : {}),
  }));

  // Replay causal stream through parameter-free two-level Hawkes Self-Excitation tracker
  const cutoff = sinceMs > 0 ? sinceMs - 1000 : Date.now() - 15 * 60_000;
  const windowSpans = causal.filter(row => (row.startedAt || row.receivedAt || 0) >= cutoff);
  const reactiveStorms = computeReactiveStorms(windowSpans, 400);

  const isMemoryAnomaly = a => String(a.effectCode || '').startsWith('MEMORY_')
    || String(a.diagnosis?.anomalyKind || '').startsWith('MEMORY_');
  const memoryAlerts = anomalies.filter(isMemoryAnomaly).slice(-10).map(a => ({
    at: a.startedAt,
    code: a.effectCode,
    target: a.target,
    rssMB: a.diagnosis?.rssMB ?? null,
    heapDeltaMB: a.diagnosis?.heapDeltaMB ?? null,
    topAllocator: a.diagnosis?.topAllocator ?? null,
    alertText: String(a.alertText || a.rpcs?.[0]?.errorMessage || '').slice(0, 180),
  }));

  const isCpuAnomaly = a => String(a.effectCode || '').startsWith('CPU_')
    || String(a.diagnosis?.anomalyKind || '').startsWith('CPU_');
  const cpuAlertsByKey = new Map();
  for (const a of anomalies.filter(isCpuAnomaly)) {
    if (sinceMs > 0 && (a.startedAt || 0) < sinceMs) continue;
    const key = String(a.startedAt || a.traceId || '');
    cpuAlertsByKey.set(key, {
      at: a.startedAt,
      code: a.effectCode || 'CPU_HOTSPOT',
      loopLagP99Ms: a.diagnosis?.lagMs ?? null,
      topCpuFrame: a.diagnosis?.topCpuFrame ?? null,
      alertText: String(a.alertText || a.rpcs?.[0]?.errorMessage || '').slice(0, 180),
    });
  }
  try {
    if (fs.existsSync(FORENSICS_LOG_DIR)) {
      const cpuFiles = fs.readdirSync(FORENSICS_LOG_DIR)
        .filter(f => f.startsWith('cpu-alert-host-') && f.endsWith('.json'))
        .sort()
        .slice(-20);
      for (const file of cpuFiles) {
        const full = path.join(FORENSICS_LOG_DIR, file);
        try {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
          const at = Number(parsed?.at || 0);
          if (sinceMs > 0 && at < sinceMs) continue;
          const key = String(at || file);
          const topFrames = Array.isArray(parsed?.topActiveFrames) ? parsed.topActiveFrames : [];
          const existing = cpuAlertsByKey.get(key) || {};
          cpuAlertsByKey.set(key, {
            ...existing,
            at,
            code: parsed?.code || existing.code || 'CPU_HOTSPOT',
            loopLagP99Ms: parsed?.loopLagP99Ms ?? existing.loopLagP99Ms ?? null,
            topCpuFrame: topFrames[0]?.frame ?? existing.topCpuFrame ?? null,
            topActiveFrames: topFrames.slice(0, 3),
            logFile: full,
          });
        } catch { /* ignore unreadable/partial file */ }
      }
    }
  } catch { /* best-effort */ }
  const cpuAlerts = [...cpuAlertsByKey.values()]
    .sort((a, b) => (a.at || 0) - (b.at || 0))
    .slice(-10);

  const p0FromDisk = readTailLines(P0_INTERRUPTIONS_PATH, 256 * 1024);
  const p0FromAnomalies = anomalies
    .filter(a => a.effectCode === 'P0_SESSION_INTERRUPTION')
    .map(a => {
      try { return a.sceneSnapshot ? JSON.parse(a.sceneSnapshot) : null; } catch { return null; }
    })
    .filter(Boolean);
  const p0ById = new Map();
  for (const row of [...p0FromAnomalies, ...p0FromDisk]) {
    if (row && typeof row === 'object') {
      const key = row.incidentId || `${row.sessionId}:${row.turn}:${row.site}:${row.at}`;
      p0ById.set(key, row);
    }
  }
  const p0Interruptions = [...p0ById.values()]
    .filter(row => sinceMs <= 0 || (row.at || 0) >= sinceMs)
    .sort((a, b) => (a.at || 0) - (b.at || 0));

  return {
    anomaliesBytes: fs.existsSync(anomaliesPath) ? fs.statSync(anomaliesPath).size : 0,
    recentAnomaliesCount: recentAnomalies.length,
    recentAnomalies: recentAnomalies.slice(-10),
    memoryAlertsCount: memoryAlerts.length,
    memoryAlerts: memoryAlerts.slice(-5),
    cpuAlertsCount: cpuAlerts.length,
    cpuAlerts: cpuAlerts.slice(-5),
    p0InterruptionsCount: p0Interruptions.length,
    p0Interruptions: p0Interruptions.slice(-10),
    reactiveStorms,
  };
}

async function measureHops() {
  if (!fs.existsSync(LAUNCH_URL_PATH)) return { error: 'Missing launch-url' };
  const launchUrl = fs.readFileSync(LAUNCH_URL_PATH, 'utf8').trim();
  const origin = new URL(launchUrl).origin;
  const tAuth = performance.now();
  const r0 = await fetch(launchUrl, { redirect: 'manual' });
  const authMs = Math.round(performance.now() - tAuth);
  const cookie = r0.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

  const tMach = performance.now();
  const machinesRes = await fetch(`${origin}/hapi-dsh/machines`, { headers: { cookie } });
  const machines = (await machinesRes.json()).machines || [];
  const machinesMs = Math.round(performance.now() - tMach);
  const win = machines.find(m => m.id.startsWith('eb3551ef'));

  const rpc = async (basePath, method, payloadArgs) => {
    const t0 = performance.now();
    const tp = formatTraceparent(randomBytes(16).toString('hex'), randomBytes(8).toString('hex'));
    const res = await fetch(`${origin}${basePath}api/${method}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', traceparent: tp },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: payloadArgs } }),
    });
    const ms = Math.round(performance.now() - t0);
    const st = parseServerTiming(res.headers.get('server-timing') ?? undefined);
    const attr = simplexAttribution({
      netProxy: st.proxyMs,
      loopLag: st.lagMs,
      cpuSelf: st.cpuMs,
      dbIo: st.dbMs,
      childRpc: st.rpcMs,
    }, ms);
    let ok = res.status === 200;
    let detail = `HTTP ${res.status}`;
    let sessions = [];
    let revision;
    try {
      const j = await res.json();
      ok = ok && Boolean(j?.result?.ok);
      if (method === 'hhpi/catalog') {
        sessions = j?.result?.value?.sessions ?? [];
        revision = j?.result?.value?.revision;
        detail = `sessions=${sessions.length}${revision !== undefined ? `, rev=${revision}` : ''}`;
      } else if (method === 'hhpi/catalogDelta') {
        const up = j?.result?.value?.upserted?.length ?? 0;
        const rm = j?.result?.value?.removedIds?.length ?? 0;
        detail = `delta=${up}+${rm}, rev=${j?.result?.value?.revision ?? '?'}`;
      } else if (method === 'hhpi/read') {
        detail = `entries=${j?.result?.value?.entries?.length ?? 0}`;
      }
      if (!ok) detail = j?.result?.error?.message || detail;
    } catch {}
    return {
      ms,
      ok,
      detail,
      dominant: attr.dominant,
      dominantShare: attr.dominantShare,
      serverTiming: st,
      _sessions: sessions,
      _revision: revision,
    };
  };

  const strip = r => {
    if (!r) return null;
    const { _sessions, _revision, ...rest } = r;
    return rest;
  };

  const localCatalog = await rpc('/', 'hhpi/catalog', {});
  let localCatalogDelta = null;
  let localReadScaling = null;
  if (localCatalog.ok) {
    const localSessions = localCatalog._sessions || [];
    const idleLocal = localSessions.filter(s => s.status === 'idle');
    // Pick a small session and the most recent large/active-history session to measure O(1) read latency slope d(log T)/d(log N)
    const smallCand = idleLocal.at(-1) || localSessions.at(-1);
    const largeCand = localSessions.find(s => String(s.id).includes('24e03945')) || idleLocal[0] || localSessions[0];
    if (smallCand && largeCand && smallCand.id !== largeCand.id) {
      const rSmall = await rpc('/', 'hhpi/read', { request: { sessionId: smallCand.id, limit: 20 } });
      const rLarge = await rpc('/', 'hhpi/read', { request: { sessionId: largeCand.id, limit: 20 } });
      // Warm second pass measures steady-state O(1) critical-path read scaling independent of one-time cold disk open
      const rSmallWarm = await rpc('/', 'hhpi/read', { request: { sessionId: smallCand.id, limit: 20 } });
      const rLargeWarm = await rpc('/', 'hhpi/read', { request: { sessionId: largeCand.id, limit: 20 } });
      const slopeWarm = Number(((Math.log1p(rLargeWarm.ms) - Math.log1p(rSmallWarm.ms)) / Math.max(1, Math.log1p(40000) - Math.log1p(20))).toFixed(3));
      localReadScaling = {
        smallMs: rSmallWarm.ms,
        largeMs: rLargeWarm.ms,
        coldLargeMs: rLarge.ms,
        empiricalSlope: slopeWarm,
        serverSlope: rLargeWarm.serverTiming?.slope ?? 0,
      };
    }
    const rev = localCatalog._revision;
    if (typeof rev === 'number') {
      localCatalogDelta = strip(await rpc('/', 'hhpi/catalogDelta', { request: { sinceRevision: rev } }));
    }
  }
  let winCatalog = null, winCatalogDelta = null, winAgyRead = null, winCodexRead = null;
  if (win?.online) {
    const cat = await rpc(win.baseUrl, 'hhpi/catalog', {});
    const sessions = cat._sessions || [];
    winCatalog = strip(cat);
    if (typeof cat._revision === 'number') {
      winCatalogDelta = strip(await rpc(win.baseUrl, 'hhpi/catalogDelta', { request: { sinceRevision: cat._revision } }));
    }

    const agySid = sessions.find(s => String(s.id || s.sessionId).includes('422f0f07'))?.id
      || `hhpi:${win.id}:win-antigravity:antigravity:422f0f07-7646-42ff-b50e-272bb08d932a`;
    const codexSid = sessions.find(s => String(s.id || s.sessionId).includes('01a1f1c6'))?.id
      || sessions.find(s => String(s.id || s.sessionId).includes(':codex:'))?.id
      || `hhpi:${win.id}:win-native:codex:01a1f1c6-1e69-77b2-949b-8f461cea9d5e`;

    winAgyRead = strip(await rpc(win.baseUrl, 'hhpi/read', {
      request: { sessionId: agySid, limit: 20 },
    }));
    if (codexSid) {
      winCodexRead = strip(await rpc(win.baseUrl, 'hhpi/read', {
        request: { sessionId: codexSid, limit: 20 },
      }));
    }
  }

  return {
    authMs,
    machinesMs,
    windowsOnline: Boolean(win?.online),
    windowsGeneration: win?.generation ?? null,
    localCatalog: strip(localCatalog),
    ...(localCatalogDelta ? { localCatalogDelta } : {}),
    ...(localReadScaling ? { localReadScaling } : {}),
    winCatalog,
    ...(winCatalogDelta ? { winCatalogDelta } : {}),
    winAgyRead,
    winCodexRead,
  };
}

async function runCli() {
  const {
    args,
    profileTarget,
    heapProfileTarget,
    heapSampleMs,
    gateId,
    tracesDir,
    gateDir,
    filters,
  } = parseForensicsCliArgs(process.argv.slice(2));

  if (args.has('--gate-start')) {
    const { statePath, state } = startForensicsGate({ gateId, tracesDir, gateDir, filters });
    console.log(JSON.stringify({
      gateStarted: {
        gateId: state.gateId,
        startedAt: state.startedAt,
        anomaliesOffset: state.anomaliesOffset,
        causalOffset: state.causalOffset,
        ...(state.filters ? { filters: state.filters } : {}),
        statePath,
      },
    }, null, 2));
    process.exit(0);
  }

  if (args.has('--gate-verify')) {
    let gateStatePath = resolveGateStatePath(gateId, gateDir);
    if (!fs.existsSync(gateStatePath) && gateId === 'default') {
      const legacyPath = path.join(gateDir, 'hapi-dsh-forensics-gate.json');
      if (fs.existsSync(legacyPath)) gateStatePath = legacyPath;
    }
    if (!fs.existsSync(gateStatePath)) {
      console.error(`Missing gate start file (${gateStatePath}). Run --gate-start${gateId !== 'default' ? ` --gate-id ${gateId}` : ''} before E2E verification.`);
      process.exit(2);
    }
    const state = JSON.parse(fs.readFileSync(gateStatePath, 'utf8'));
    const fullGate = evaluateForensicsGate({
      state,
      tracesDir: process.argv.includes('--traces-dir') ? tracesDir : (state.tracesDir || tracesDir),
      filters,
      allowEmpty: args.has('--allow-empty'),
    });
    const logFile = writeForensicsLog(`gate-${sanitizeGateId(gateId)}`, fullGate);
    console.log(JSON.stringify({
      passed: fullGate.passed,
      gateId: fullGate.gateId,
      ...(fullGate.filtered ? { filtered: true, appliedFilters: fullGate.appliedFilters } : {}),
      ...(fullGate.ledgerRotated ? { ledgerRotated: true } : {}),
      ...(fullGate.evidenceTruncatedFailure ? { evidenceTruncatedFailure: true, truncationReasons: fullGate.truncationReasons } : {}),
      newTracesCount: fullGate.newTracesCount,
      ...(fullGate.emptyEvidenceFailure ? { emptyEvidenceFailure: true } : {}),
      newAnomaliesCount: fullGate.newAnomaliesCount,
      tailObservationsCount: fullGate.tailObservationsCount,
      reactiveStormsCount: fullGate.reactiveStorms.length,
      zeroSleepViolationsCount: fullGate.zeroSleepViolations.length,
      ...(fullGate.zeroSleepViolations.length ? { zeroSleepViolations: fullGate.zeroSleepViolations.slice(0, 5) } : {}),
      topAnomalies: fullGate.newAnomalies.slice(0, 3).map(compactAnomaly),
      topStorms: fullGate.reactiveStorms.slice(0, 3),
      logFile,
    }, null, 2));
    process.exit(fullGate.passed ? 0 : 1);
  }

  if (profileTarget) {
    const prof = await runTriggeredProfile(profileTarget);
    const logFile = writeForensicsLog(`profile-${profileTarget}`, prof);
    console.log(JSON.stringify({
      ok: Boolean(prof.ok),
      target: profileTarget,
      surface: prof.surface ?? 'windows-runner',
      durationMs: prof.durationMs ?? prof.triggerMs ?? null,
      totalSamples: prof.totalSamples ?? 0,
      activeSamples: prof.activeSamples ?? 0,
      topActiveFrames: (prof.topActiveFrames ?? prof.topFrames ?? []).slice(0, 8),
      ...(prof.error ? { error: prof.error } : {}),
      logFile,
    }, null, 2));
    process.exit(prof.ok ? 0 : 1);
  }

  if (heapProfileTarget) {
    const prof = await runTriggeredHeapProfile(heapProfileTarget, heapSampleMs);
    const logFile = writeForensicsLog(`heap-profile-${heapProfileTarget}`, prof);
    console.log(JSON.stringify({
      ok: Boolean(prof.ok),
      target: heapProfileTarget,
      surface: prof.surface ?? 'linux-host',
      ...(prof.verifiedPid !== undefined ? { verifiedPid: prof.verifiedPid } : {}),
      ...(prof.inspectorClosed !== undefined ? { inspectorClosed: prof.inspectorClosed } : {}),
      durationMs: prof.durationMs ?? prof.triggerMs ?? null,
      totalSampledMB: prof.totalSampledMB ?? 0,
      ...(prof.memoryAfter ? { rssMB: prof.memoryAfter.rssMB, heapUsedMB: prof.memoryAfter.heapUsedMB, nativeGapMB: prof.memoryAfter.nativeGapMB } : {}),
      ...(prof.heapDeltaMB !== undefined ? { heapDeltaMB: prof.heapDeltaMB } : {}),
      topAllocators: (prof.topAllocators ?? []).slice(0, 8),
      ...(prof.error ? { error: prof.error } : {}),
      logFile,
    }, null, 2));
    process.exit(prof.ok ? 0 : 1);
  }

  if (args.has('--queue-audit')) {
    const passArgs = process.argv.slice(2).filter(a => a !== '--queue-audit');
    const child = spawnSync(
      process.execPath,
      ['/mnt/cache/src/hapi-dsh/scripts/queue-self-perception.mjs', ...passArgs],
      { stdio: 'inherit', env: { ...process.env, TMPDIR: '/mnt/cache/data-cache' } },
    );
    process.exit(child.status ?? 1);
  }

  if (args.has('--p0')) {
    const traceCheck = inspectTraces(0, tracesDir);
    const logFile = writeForensicsLog('p0', { p0LogPath: P0_INTERRUPTIONS_PATH, p0Interruptions: traceCheck.p0Interruptions });
    console.log(JSON.stringify({
      p0LogPath: P0_INTERRUPTIONS_PATH,
      p0InterruptionsCount: traceCheck.p0InterruptionsCount,
      latestP0Interruptions: traceCheck.p0Interruptions.slice(-10).map(p => ({
        incidentId: p.incidentId,
        iso: p.iso,
        sessionId: p.nativeId || p.sessionId,
        turn: p.turn,
        site: p.site,
        reasonKind: p.reasonKind,
        cause: p.cause,
        detail: String(p.detail || '').slice(0, 180),
      })),
      logFile,
    }, null, 2));
    process.exit(0);
  }

  const report = {};
  if (args.has('--traces') || args.has('--all')) {
    report.traces = inspectTraces(0, tracesDir);
  }
  if (args.has('--hops') || args.has('--all')) {
    report.hops = await measureHops();
  }
  if (args.has('--procs') || args.has('--all')) {
    report.procs = scanLocalProcs();
    report.broker = await probeLocalBrokerHealth();
  }

  const logFile = writeForensicsLog('inspect', report);
  const summary = {
    ...(report.hops ? {
      hops: report.hops.error ? { error: report.hops.error } : {
        authMs: report.hops.authMs,
        machinesMs: report.hops.machinesMs,
        windowsOnline: report.hops.windowsOnline,
        windowsGeneration: report.hops.windowsGeneration,
        localCatalog: compactHop(report.hops.localCatalog),
        ...(report.hops.localCatalogDelta ? { localCatalogDelta: compactHop(report.hops.localCatalogDelta) } : {}),
        ...(report.hops.localReadScaling ? { localReadScaling: report.hops.localReadScaling } : {}),
        winCatalog: compactHop(report.hops.winCatalog),
        ...(report.hops.winCatalogDelta ? { winCatalogDelta: compactHop(report.hops.winCatalogDelta) } : {}),
        winAgyRead: compactHop(report.hops.winAgyRead),
        winCodexRead: compactHop(report.hops.winCodexRead),
      },
    } : {}),
    ...(report.traces ? {
      traces: {
        anomaliesBytes: report.traces.anomaliesBytes,
        recentAnomaliesCount: report.traces.recentAnomaliesCount,
        memoryAlertsCount: report.traces.memoryAlertsCount ?? 0,
        ...(report.traces.memoryAlerts?.length ? { latestMemoryAlerts: report.traces.memoryAlerts.slice(-2) } : {}),
        cpuAlertsCount: report.traces.cpuAlertsCount ?? 0,
        ...(report.traces.cpuAlerts?.length ? { latestCpuAlerts: report.traces.cpuAlerts.slice(-2) } : {}),
        p0InterruptionsCount: report.traces.p0InterruptionsCount ?? 0,
        ...(report.traces.p0Interruptions?.length ? {
          latestP0Interruptions: report.traces.p0Interruptions.slice(-3).map(p => ({
            iso: p.iso,
            sessionId: p.nativeId || p.sessionId,
            turn: p.turn,
            site: p.site,
            reasonKind: p.reasonKind,
            cause: p.cause,
            detail: String(p.detail || '').slice(0, 140),
          })),
        } : {}),
        reactiveStormsCount: report.traces.reactiveStorms.length,
        reactiveStorms: report.traces.reactiveStorms.slice(0, 3),
        latestAnomalies: report.traces.recentAnomalies.slice(-2).map(compactAnomaly),
      },
    } : {}),
    ...(report.broker ? { broker: report.broker } : {}),
    ...(report.procs ? {
      procs: {
        totalTrackedRssMB: report.procs.totalTrackedRssMB,
        highMemProcsCount: report.procs.highMemProcsCount,
        agyInLegacyHostCgroup: report.procs.agyInLegacyHostCgroup,
        topByRss: report.procs.topByRss.slice(0, 5),
      },
    } : {}),
    logFile,
  };
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runCli();
}
