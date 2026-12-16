#!/usr/bin/env node
/**
 * Deterministic Test/Gate/Smoke Session Governance for HAPI-DSH (Linux + Remote Windows).
 *
 * Usage:
 *   node scripts/session-hygiene.mjs --check                   # Audit stale test sessions (exit 1 if found)
 *   node scripts/session-hygiene.mjs --dry-run                 # List candidates without deleting
 *   node scripts/session-hygiene.mjs --prune                   # Delete confirmed stale test sessions via HHPI thread/delete
 *   node scripts/session-hygiene.mjs --prune --quiet           # Silent when 0 deleted & 0 errors (used by fast-sync & timer)
 *   node scripts/session-hygiene.mjs --delete-id <sessionId>   # Direct HHPI thread/delete fallback for E2E cleanup
 *   Options:
 *     --min-age-minutes <N>   Minimum idle age for pattern matches (default: 30; dead E2E leases reap immediately)
 *     --all-ages              Set min-age-minutes=0 (only for manual immediate sweep)
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const LAUNCH_URL_PATH = '/home/chris/.config/hapi-dsh/launch-url';
export const LEASE_LEDGER_PATH = '/mnt/cache/data-cache/hapi-e2e-leases.json';
export const LOG_DIR = '/mnt/cache/data-cache/hapi-logs';
const AGY_BRAIN_ROOT = '/home/chris/.gemini/antigravity-cli/brain';

const EPHEMERAL_TEST_CWD_RE = /(?:^|[/\\])(?:data-cache[/\\]codex-plugin-test-[A-Za-z0-9_-]+|ci-[a-f0-9]+[/\\]Project space 雪|data-cache[/\\]hapi-ui-trials[/\\][^/\\]+)(?:$|[/\\])/i;

const MACHINE_TEST_MARKER_RE = new RegExp([
  'test-gate-client\\.mjs',
  '\\[(?:GO_)?STEP[0-9]+_(?:ANTIGRAVITY|CODEX|CLAUDE|DSH)_[A-Za-z0-9_-]+\\]',
  '\\[MUST6_[A-Za-z0-9_-]+\\]',
  '\\[E2E_AUTO_[A-Za-z0-9_-]+\\]',
  '\\bDSH_E2E_ci-[a-f0-9]+',
  '^Run (?:Bash )?(?:Command )?(?:Test |Hapi )?Gate Client',
  '^Run (?:Gate Client|Test Gate|Bash Test Gate|Bash Command Test Gate)\\b',
  '^Deployment smoke check\\. Do not use tools',
  '^HAPI Codex [0-9.]+ compatibility check\\.',
  'Reply (?:with )?(?:the )?exact(?:ly)?(?: token)?[:\\s]+(?:HAPI_NATIVE_SERVICE_OK|CLOUDCLI_DEDICATED_READY|T3_OWN_TEST_READY|R2_WEB_SEND_OK|HAPI_CODEX_[A-Z0-9_]+)\\b',
].join('|'), 'i');

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readLeaseLedger(ledgerPath = LEASE_LEDGER_PATH) {
  try {
    if (!fs.existsSync(ledgerPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    return Array.isArray(parsed?.leases) ? parsed.leases : [];
  } catch {
    return [];
  }
}

export function writeLeaseLedger(leases, ledgerPath = LEASE_LEDGER_PATH) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const tmpPath = `${ledgerPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify({ updatedAt: Date.now(), leases }, null, 2)}\n`);
  fs.renameSync(tmpPath, ledgerPath);
}

export function parseHhpiSessionId(sessionId) {
  const raw = String(sessionId || '');
  // Format: hhpi:<machineId>:<sourceId>:<engine>:<nativeId> (or prefixed with hostId::)
  const stripped = raw.includes('::') ? raw.slice(raw.indexOf('::') + 2) : raw;
  const m = /^hhpi:([^:]+):([^:]+):([^:]+):(.+)$/.exec(stripped);
  if (!m) return null;
  return { machineId: m[1], sourceId: m[2], engine: m[3], nativeId: m[4] };
}

export function registerE2eSessionLease(entry, ledgerPath = LEASE_LEDGER_PATH) {
  if (!entry?.sessionId && !entry?.nativeId) return;
  const parsed = parseHhpiSessionId(entry.sessionId);
  const nativeId = entry.nativeId || parsed?.nativeId || '';
  const sourceId = entry.sourceId || parsed?.sourceId || '';
  const sessionId = entry.sessionId || '';
  const leases = readLeaseLedger(ledgerPath).filter(
    l => !(sessionId && l.sessionId === sessionId) && !(nativeId && l.nativeId === nativeId),
  );
  leases.push({
    sessionId,
    nativeId,
    sourceId,
    basePath: entry.basePath || '/',
    owner: entry.owner || 'e2e',
    pid: Number.isInteger(entry.pid) ? entry.pid : process.pid,
    createdAt: entry.createdAt || Date.now(),
    ...(Number.isFinite(entry.deferredUntilMs) ? { deferredUntilMs: entry.deferredUntilMs } : {}),
  });
  writeLeaseLedger(leases, ledgerPath);
}

export function releaseE2eSessionLease(sessionIdOrNativeId, ledgerPath = LEASE_LEDGER_PATH) {
  if (!sessionIdOrNativeId) return;
  const parsed = parseHhpiSessionId(sessionIdOrNativeId);
  const targetNative = parsed?.nativeId || sessionIdOrNativeId;
  const before = readLeaseLedger(ledgerPath);
  const after = before.filter(
    l => l.sessionId !== sessionIdOrNativeId && l.nativeId !== targetNative,
  );
  if (after.length !== before.length) {
    writeLeaseLedger(after, ledgerPath);
  }
}

function readLocalAgyFirstPrompt(nativeId) {
  if (!nativeId) return '';
  const p = path.join(AGY_BRAIN_ROOT, nativeId, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    const fd = fs.openSync(p, 'r');
    try {
      const buf = Buffer.allocUnsafe(16 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.toString('utf8', 0, n).split('\n').filter(Boolean);
      for (const line of lines.slice(0, 6)) {
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
            return obj.content.replace(/\s+/g, ' ').slice(0, 320);
          }
        } catch {
          // ignore partial trailing line in 16 KiB head slice
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // ignore missing/unreadable transcript
  }
  return '';
}

/**
 * Classify whether a catalog session is an unmistakable stale test/gate/CI session.
 * Pure & deterministic (all external checks injected via options for unit tests).
 */
export function classifyTestSession(session, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const minAgeMs = (opts.minAgeMinutes ?? 30) * 60_000;
  const currentConversationId = opts.currentConversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? '';
  const leases = opts.leases ?? [];
  const checkPidAlive = opts.isPidAlive ?? isPidAlive;
  const firstPrompt = opts.firstPrompt ?? '';

  if (!session?.nativeId || !session?.sourceId) return { match: false, reason: 'missing_identity' };
  if (currentConversationId && session.nativeId === currentConversationId) {
    return { match: false, reason: 'active_self_conversation' };
  }
  const status = String(session.status || '').toLowerCase();
  if (status === 'running' || status === 'waiting' || status === 'busy') {
    return { match: false, reason: 'session_active' };
  }

  // Rule 1: Registered E2E lease whose owner process is dead (and past any handoff grace window)
  const lease = leases.find(
    l => (l.sessionId && l.sessionId === session.id) || (l.nativeId && l.nativeId === session.nativeId),
  );
  if (lease) {
    if (checkPidAlive(lease.pid)) {
      return { match: false, reason: 'live_e2e_lease' };
    }
    if (Number.isFinite(lease.deferredUntilMs) && nowMs < lease.deferredUntilMs) {
      return { match: false, reason: 'deferred_handoff_grace' };
    }
    return { match: true, reason: 'dead_e2e_lease' };
  }

  const updatedAt = Number(session.updatedAt || session.createdAt || 0);
  const ageMs = updatedAt > 0 ? Math.max(0, nowMs - updatedAt) : Number.POSITIVE_INFINITY;
  if (ageMs < minAgeMs) {
    return { match: false, reason: 'below_min_age' };
  }

  const cwd = String(session.cwd || '');
  if (EPHEMERAL_TEST_CWD_RE.test(cwd)) {
    return { match: true, reason: 'ephemeral_test_cwd' };
  }

  const title = String(session.title || '').trim();
  const promptClean = String(firstPrompt || '').replace(/^<USER_REQUEST>\s*/i, '').trim();
  if (MACHINE_TEST_MARKER_RE.test(title) || (promptClean && MACHINE_TEST_MARKER_RE.test(promptClean))) {
    return { match: true, reason: 'machine_test_marker' };
  }

  return { match: false, reason: 'none' };
}

async function createHhpiClient() {
  if (!fs.existsSync(LAUNCH_URL_PATH)) {
    throw new Error(`Missing launch-url at ${LAUNCH_URL_PATH}`);
  }
  const launchUrl = fs.readFileSync(LAUNCH_URL_PATH, 'utf8').trim();
  const origin = new URL(launchUrl).origin;
  const r0 = await fetch(launchUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  const cookie = r0.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error('Failed to obtain hapi-dsh session cookie from launch-url');

  const rpc = async (basePath, method, payloadArgs) => {
    const res = await fetch(`${origin}${basePath}api/${method}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method,
        payload: { args: payloadArgs },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    return await res.json();
  };

  const listHosts = async () => {
    const hosts = [{ name: 'local', machineId: 'local', basePath: '/' }];
    try {
      const mRes = await fetch(`${origin}/hapi-dsh/machines`, {
        headers: { cookie },
        signal: AbortSignal.timeout(10_000),
      });
      if (mRes.ok) {
        const body = await mRes.json();
        for (const m of body?.machines || []) {
          if (m?.online && typeof m.baseUrl === 'string' && m.baseUrl) {
            hosts.push({
              name: m.name || m.id.slice(0, 8),
              machineId: m.id,
              basePath: m.baseUrl,
            });
          }
        }
      }
    } catch {
      // Remote machines list unavailable; continue with local host
    }
    return hosts;
  };

  return { rpc, listHosts };
}

export async function deleteSessionViaHhpi(sessionId, opts = {}) {
  const parsed = parseHhpiSessionId(sessionId);
  if (!parsed) return { ok: false, error: `Unrecognized HHPI sessionId: ${sessionId}` };
  const client = opts.client ?? await createHhpiClient();
  let basePath = opts.basePath || '/';
  if (!opts.basePath) {
    const hosts = await client.listHosts();
    const matched = hosts.find(h => h.machineId === parsed.machineId);
    if (matched) basePath = matched.basePath;
  }
  const resp = await client.rpc(basePath, 'hhpi/nativeCall', {
    request: {
      sourceId: parsed.sourceId,
      method: 'thread/delete',
      params: { threadId: parsed.nativeId },
      operationId: randomUUID(),
    },
  });
  const ok = Boolean(resp?.result?.ok && resp?.result?.value?.status === 'accepted');
  if (ok) releaseE2eSessionLease(sessionId);
  return {
    ok,
    sessionId,
    basePath,
    status: resp?.result?.value?.status ?? null,
    error: ok ? undefined : (resp?.result?.error?.message || resp?.result?.value?.message || 'delete_failed'),
  };
}

async function runCli() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv);
  const mode = flags.has('--prune') ? 'prune' : flags.has('--dry-run') ? 'dry-run' : 'check';
  const quiet = flags.has('--quiet');

  const deleteIdx = argv.indexOf('--delete-id');
  if (deleteIdx !== -1 && argv[deleteIdx + 1]) {
    const res = await deleteSessionViaHhpi(argv[deleteIdx + 1]);
    if (!quiet) process.stdout.write(`${JSON.stringify(res)}\n`);
    if (!res.ok) process.exit(1);
    return;
  }

  let minAgeMinutes = flags.has('--all-ages') ? 0 : 30;
  const ageIdx = argv.indexOf('--min-age-minutes');
  if (ageIdx !== -1 && argv[ageIdx + 1]) {
    const n = Number(argv[ageIdx + 1]);
    if (Number.isFinite(n) && n >= 0) minAgeMinutes = n;
  }

  const client = await createHhpiClient();
  const hosts = await client.listHosts();
  const leases = readLeaseLedger();
  const nowMs = Date.now();

  const candidates = [];
  const liveSessionIds = new Set();
  const liveNativeIds = new Set();
  const hostStats = [];

  for (const host of hosts) {
    let sessions = [];
    try {
      const cat = await client.rpc(host.basePath, 'hhpi/catalog', {});
      sessions = cat?.result?.value?.sessions || [];
    } catch (err) {
      hostStats.push({ host: host.name, ok: false, error: String(err?.message || err).slice(0, 120) });
      continue;
    }
    let hostMatches = 0;
    for (const s of sessions) {
      if (s?.id) liveSessionIds.add(s.id);
      if (s?.nativeId) liveNativeIds.add(s.nativeId);
      const firstPrompt = host.basePath === '/' && s.engine === 'antigravity'
        ? readLocalAgyFirstPrompt(s.nativeId)
        : '';
      const verdict = classifyTestSession(s, {
        nowMs,
        minAgeMinutes,
        leases,
        firstPrompt,
      });
      if (verdict.match) {
        hostMatches += 1;
        candidates.push({
          host: host.name,
          basePath: host.basePath,
          id: s.id,
          sourceId: s.sourceId,
          nativeId: s.nativeId,
          engine: s.engine,
          reason: verdict.reason,
          title: String(s.title || '').slice(0, 70),
          cwd: String(s.cwd || '').slice(-60),
        });
      }
    }
    hostStats.push({ host: host.name, ok: true, scanned: sessions.length, matched: hostMatches });
  }

  let deletedCount = 0;
  const errors = [];
  const deleted = [];
  if (mode === 'prune') {
    for (const c of candidates) {
      try {
        const resp = await client.rpc(c.basePath, 'hhpi/nativeCall', {
          request: {
            sourceId: c.sourceId,
            method: 'thread/delete',
            params: { threadId: c.nativeId },
            operationId: randomUUID(),
          },
        });
        if (resp?.result?.ok && resp?.result?.value?.status === 'accepted') {
          deletedCount += 1;
          deleted.push(c);
          liveSessionIds.delete(c.id);
          liveNativeIds.delete(c.nativeId);
        } else {
          errors.push({ id: c.id, error: resp?.result?.error?.message || resp?.result?.value?.message || 'rejected' });
        }
      } catch (err) {
        errors.push({ id: c.id, error: String(err?.message || err).slice(0, 140) });
      }
    }
    // Prune dead leases that no longer appear in any live catalog
    if (leases.length > 0) {
      const survivingLeases = leases.filter(l => {
        if (isPidAlive(l.pid)) return true;
        if (Number.isFinite(l.deferredUntilMs) && nowMs < l.deferredUntilMs) return true;
        return (l.sessionId && liveSessionIds.has(l.sessionId)) || (l.nativeId && liveNativeIds.has(l.nativeId));
      });
      if (survivingLeases.length !== leases.length) {
        writeLeaseLedger(survivingLeases);
      }
    }
  }

  const ok = mode === 'check' ? candidates.length === 0 && errors.length === 0 : errors.length === 0;
  let logFile = null;
  if (!quiet || candidates.length > 0 || errors.length > 0) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    logFile = path.join(LOG_DIR, `session-hygiene-${nowMs}.json`);
    fs.writeFileSync(logFile, JSON.stringify({
      ok,
      mode,
      minAgeMinutes,
      hostStats,
      candidatesCount: candidates.length,
      deletedCount,
      errorsCount: errors.length,
      candidates,
      deleted,
      errors,
    }, null, 2));
  }

  const summary = {
    ok,
    mode,
    minAgeMinutes,
    hostStats,
    candidatesCount: candidates.length,
    deletedCount,
    errorsCount: errors.length,
    ...(logFile ? { logFile } : {}),
  };
  if (!quiet || !ok || deletedCount > 0 || errors.length > 0) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  }
  if (mode === 'check' && !ok) {
    process.exit(1);
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  runCli().catch(err => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: String(err?.message || err) })}\n`);
    process.exit(1);
  });
}
