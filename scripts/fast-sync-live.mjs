#!/usr/bin/env node
/**
 * Fast cross-repo hot-sync and live verification for ds-harness-remote + hapi-dsh.
 * Avoids repacking 40+ unchanged dsh-ext tarballs or running pnpm install twice when
 * only native-runtime, plugin, or hapi-dsh changed.
 */
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, realpath, rm, symlink, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { buildIdentity } from './build-identity.mjs';
import { DeploymentBuildMismatch, verifyDeploymentBuild } from './deploy-verification.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const remoteRepo = '/mnt/cache/src/ds-harness-remote';
const nativeRuntimeDir = join(remoteRepo, 'packages/native-runtime');
const remotePluginDir = join(remoteRepo, 'packages/plugin');
const hostProfileHapiDsh = '/mnt/cache/hapi-dsh-runtime/dsh-home/profiles/hapi/node_modules/hapi-dsh';
const hostProfileRemotePlugin = '/mnt/cache/hapi-dsh-runtime/dsh-home/profiles/hapi/node_modules/ds-harness-remote';
const skipDts = process.argv.includes('--no-dts');
const noRestart = process.argv.includes('--no-restart');
const forceRestart = process.argv.includes('--force-restart');
const deferRestart = process.argv.includes('--defer-restart');
const skipGate = process.argv.includes('--skip-gate');

function run(cmd, args, cwd = root) {
    const t0 = performance.now();
    const res = spawnSync(cmd, args, {
        cwd,
        stdio: 'inherit',
        env: { ...process.env, TMPDIR: '/mnt/cache/data-cache', ...(skipDts ? { HAPI_SKIP_DTS: '1' } : {}) },
    });
    if (res.error || res.status !== 0) {
        throw new Error(`${cmd} ${args.join(' ')} failed (${res.status ?? res.error?.message})`);
    }
    return Math.round(performance.now() - t0);
}

const startedAt = performance.now();
const ROLLBACK_DIR = '/mnt/cache/data-cache/hapi-last-good-release';
const ANOMALIES_PATH = '/mnt/cache/hapi-dsh-runtime/dsh-home/profiles/hapi/data/hapi-dsh/traces/anomalies.jsonl';

// 0a. Unconditional Crash Consistency & Recoverability hand-authored spec gates (never bypassed by --skip-gate)
const ccGateMs = run(process.execPath, ['scripts/crash-consistency-gate.mjs', '--static-only'], root);
const recGateMs = run(process.execPath, ['scripts/utg-recoverability-gate.mjs', '--gate'], root);
process.stdout.write(`[fast-sync] Passed crash-consistency (${ccGateMs}ms) + recoverability (${recGateMs}ms) spec gates\n`);

// 0b. Dev-path performance, UTG invariants & changed-impact gate (AST + O(1) + UTG specs + git-impacted regression tests)
if (!skipGate) {
    const gateMs = run(process.execPath, ['scripts/test-fast.mjs', '--domain', 'perf-gate', '--changed'], root);
    process.stdout.write(`[fast-sync] Passed dev perf+UTG+impact gate in ${gateMs}ms\n`);
}

// 0c. Snapshot current known-good live dist before overwriting so failed post-deploy smoke auto-rolls back
const rollbackEntries = [];
async function snapshotLiveBeforeOverwrite() {
    await rm(ROLLBACK_DIR, { recursive: true, force: true }).catch(() => undefined);
    await mkdir(ROLLBACK_DIR, { recursive: true });
    const recordDir = async (label, liveDir) => {
        if (!existsSync(liveDir)) return;
        const backupDir = join(ROLLBACK_DIR, label);
        await cp(liveDir, backupDir, { recursive: true, force: true });
        rollbackEntries.push({ label, liveDir, backupDir });
    };
    if (existsSync(hostProfileHapiDsh)) {
        const activeHostDir = await realpath(hostProfileHapiDsh);
        await recordDir('hapi-dsh-dist', join(activeHostDir, 'dist'));
        for (const candidate of [
            join(activeHostDir, 'node_modules/@dsh-remote/native-runtime'),
            join(activeHostDir, '..', '@dsh-remote/native-runtime'),
        ]) {
            if (existsSync(candidate)) {
                const resolvedNr = await realpath(candidate);
                await recordDir(`nr-dist-${rollbackEntries.length}`, join(resolvedNr, 'dist'));
            }
        }
    }
    if (existsSync(hostProfileRemotePlugin)) {
        const activePluginDir = await realpath(hostProfileRemotePlugin);
        await recordDir('plugin-dist', join(activePluginDir, 'dist'));
    }
}
await snapshotLiveBeforeOverwrite();

// 1. Build @dsh-remote/native-runtime incrementally and sync into hapi-dsh + active Host release
if (existsSync(nativeRuntimeDir)) {
    const tscBin = join(remoteRepo, 'node_modules/typescript/bin/tsc');
    const ms1 = run(process.execPath, [tscBin, '-p', 'tsconfig.json', '--incremental', '--tsBuildInfoFile', '/mnt/cache/data-cache/hhpi-native-runtime.tsbuildinfo'], nativeRuntimeDir);
    const ms2 = run(process.execPath, ['scripts/copy-helpers.mjs'], nativeRuntimeDir);
    process.stdout.write(`[fast-sync] Built @dsh-remote/native-runtime in ${ms1 + ms2}ms\n`);
    const targets = [join(root, 'node_modules/@dsh-remote/native-runtime')];
    if (existsSync(hostProfileHapiDsh)) {
        const activeHostDir = await realpath(hostProfileHapiDsh);
        for (const candidate of [
            join(activeHostDir, 'node_modules/@dsh-remote/native-runtime'),
            join(activeHostDir, '..', '@dsh-remote/native-runtime'),
        ]) {
            if (existsSync(candidate)) targets.push(await realpath(candidate));
        }
    }
    for (const target of new Set(targets)) {
        if ((await realpath(target)) === (await realpath(nativeRuntimeDir))) continue;
        await Promise.all([
            cp(join(nativeRuntimeDir, 'dist'), join(target, 'dist'), { recursive: true, force: true }),
            cp(join(nativeRuntimeDir, 'src'), join(target, 'src'), { recursive: true, force: true }),
        ]);
    }
}

// 1b. Build @dsh-remote/crypto + ds-harness-remote plugin esbuild bundles and sync into active Host profile
if (existsSync(remotePluginDir) && existsSync(hostProfileRemotePlugin)) {
    const tscBin = join(remoteRepo, 'node_modules/typescript/bin/tsc');
    const cryptoDir = join(remoteRepo, 'packages/crypto');
    if (existsSync(cryptoDir)) {
        run(process.execPath, [tscBin, '-p', 'tsconfig.json'], cryptoDir);
    }
    const pluginCheckMs = run(process.execPath, [tscBin, '-p', 'tsconfig.json', '--noEmit', '--incremental', '--tsBuildInfoFile', '/mnt/cache/data-cache/hhpi-plugin.tsbuildinfo'], remotePluginDir);
    const pluginMs = run(process.execPath, ['scripts/build-bundles.mjs'], remotePluginDir);
    process.stdout.write(`[fast-sync] Checked + built ds-harness-remote plugin bundles in ${pluginCheckMs + pluginMs}ms\n`);
    const activePluginDir = await realpath(hostProfileRemotePlugin);
    await cp(join(remotePluginDir, 'dist'), join(activePluginDir, 'dist'), { recursive: true, force: true });
}

// 2. Build hapi-dsh and sync into active Host release
const buildMs = run(process.execPath, ['scripts/build.mjs', ...(skipDts ? ['--no-dts'] : [])], root);
process.stdout.write(`[fast-sync] Built hapi-dsh in ${buildMs}ms\n`);

if (existsSync(hostProfileHapiDsh)) {
    const activeHostDir = await realpath(hostProfileHapiDsh);
    await Promise.all([
        cp(join(root, 'dist'), join(activeHostDir, 'dist'), { recursive: true, force: true }),
        cp(join(root, 'config'), join(activeHostDir, 'config'), { recursive: true, force: true }),
    ]);
}

// 3. Restart Host and Runner and poll readiness at 250ms intervals
const launch = new URL((await readFile(`${homedir()}/.config/hapi-dsh/launch-url`, 'utf8')).trim());
const auth = await fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
const headers = { cookie: auth.headers.getSetCookie().map(v => v.split(';', 1)[0]).join('; ') };

const BROKER_SOCK_PATH = process.env.HAPI_DSH_ENGINE_BROKER_SOCK || '/mnt/cache/hapi-dsh-runtime/host-engine.sock';

function probeBrokerSocketStatus(sockPath = BROKER_SOCK_PATH, timeoutMs = 500) {
    return new Promise(resolve => {
        let settled = false;
        let buf = '';
        const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { sock.destroy(); } catch {}
            resolve(value);
        };
        const sock = net.createConnection(sockPath);
        const timer = setTimeout(() => finish(null), timeoutMs);
        timer.unref?.();
        sock.once('connect', () => sock.write('{"__broker":"status"}\n'));
        sock.on('data', chunk => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl === -1) return;
            try {
                const parsed = JSON.parse(buf.slice(0, nl));
                finish(parsed?.ok === true ? parsed : null);
            } catch {
                finish(null);
            }
        });
        sock.once('error', () => finish(null));
        sock.once('close', () => finish(null));
    });
}

async function inspectBrokerCgroupEngines() {
    const uid = process.getuid?.() ?? 1002;
    const cgPath = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/hapi-dsh-engine-broker.service/cgroup.procs`;
    const svcRes = spawnSync('systemctl', ['--user', 'show', '-p', 'ActiveState', '-p', 'MainPID', 'hapi-dsh-engine-broker.service'], { encoding: 'utf8' });
    const svcText = svcRes.status === 0 ? (svcRes.stdout || '') : '';
    const activeState = /^ActiveState=(.+)$/m.exec(svcText)?.[1]?.trim() || 'unknown';
    const mainPid = Number(/^MainPID=(\d+)$/m.exec(svcText)?.[1] || 0);
    if ((activeState === 'inactive' || activeState === 'failed') && mainPid === 0 && !existsSync(cgPath)) {
        return { status: 'confirmed_idle', engines: [], activeState, mainPid };
    }
    if (!existsSync(cgPath)) {
        return { status: 'unreadable', reason: `cgroup path missing (${cgPath}) while service state=${activeState} mainPid=${mainPid}`, engines: [] };
    }
    let raw;
    try {
        raw = await readFile(cgPath, 'utf8');
    } catch (err) {
        return { status: 'unreadable', reason: `failed to read ${cgPath}: ${err?.code || err?.message || String(err)}`, engines: [] };
    }
    const pids = raw.trim().split(/\s+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n > 0);
    const enginePids = [];
    for (const pid of pids) {
        if (mainPid > 0 && pid === mainPid) continue;
        let cmd;
        try {
            cmd = await readFile(`/proc/${pid}/cmdline`, 'utf8');
        } catch (err) {
            if (err && err.code === 'ENOENT') continue; // exited between reading cgroup.procs and /proc
            return { status: 'unreadable', reason: `failed to inspect /proc/${pid}/cmdline: ${err?.code || err?.message}`, engines: enginePids };
        }
        const text = cmd.replace(/\0/g, ' ').trim();
        enginePids.push({ pid, cmd: text.slice(0, 100) });
    }
    return { status: enginePids.length === 0 ? 'confirmed_idle' : 'active_engines', engines: enginePids, activeState, mainPid };
}

async function ensureLinuxBrokerReady() {
    // Retry for 6.5s first so a transient busyness or the 5s socket self-heal watchdog can recover
    // without ever restarting a broker that holds live agent sessions.
    const probeDeadline = Date.now() + 6_500;
    while (Date.now() < probeDeadline) {
        const existing = await probeBrokerSocketStatus(BROKER_SOCK_PATH, 500);
        if (existing) {
            process.stdout.write(`[fast-sync] Engine Broker healthy (pid=${existing.pid}, engines=${Array.isArray(existing.engines) ? existing.engines.length : 0})\n`);
            return existing;
        }
        await new Promise(r => setTimeout(r, 300));
    }
    const inspection = await inspectBrokerCgroupEngines();
    if (inspection.status !== 'confirmed_idle') {
        const detail = inspection.status === 'active_engines'
            ? `${inspection.engines.length} live child process(es) in broker cgroup (${inspection.engines.map(e => e.pid).join(', ')})`
            : `unable to confirm zero live engines (${inspection.reason})`;
        throw new Error(
            `Refusing to restart hapi-dsh-engine-broker.service: ${detail}, while ${BROKER_SOCK_PATH} did not respond within 6.5s.`,
        );
    }
    process.stdout.write(`[fast-sync] Engine Broker socket (${BROKER_SOCK_PATH}) unreachable and cgroup confirmed idle (0 engines); restarting hapi-dsh-engine-broker.service...\n`);
    run('systemctl', ['--user', 'restart', 'hapi-dsh-engine-broker.service']);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
        const status = await probeBrokerSocketStatus(BROKER_SOCK_PATH, 400);
        if (status) {
            process.stdout.write(`[fast-sync] Engine Broker ready (pid=${status.pid}, sock=${BROKER_SOCK_PATH})\n`);
            return status;
        }
        await new Promise(r => setTimeout(r, 150));
    }
    throw new Error(`Engine Broker socket ${BROKER_SOCK_PATH} did not become connectable within 8s after restart`);
}

const myCgroup = existsSync('/proc/self/cgroup') ? await readFile('/proc/self/cgroup', 'utf8').catch(() => '') : '';
const insideHostCgroup = myCgroup.includes('hapi-dsh-host.service');
const shouldRestartHost = !noRestart && (!insideHostCgroup || forceRestart);

const deployRestartWallAt = Date.now();
if (shouldRestartHost) {
    await ensureLinuxBrokerReady();
    run('systemctl', ['--user', 'restart', 'hapi-dsh-host.service']);
} else if (insideHostCgroup && !noRestart) {
    if (deferRestart) {
        await ensureLinuxBrokerReady();
        const unitName = `hapi-dsh-deferred-restart-${Date.now()}`;
        process.stdout.write(`[fast-sync] Caller is inside legacy hapi-dsh-host.service cgroup; Engine Broker verified ready, scheduling external 3s deferred Host restart (${unitName}).\n`);
        run('systemd-run', ['--user', '--unit', unitName, '--on-active=3s', 'systemctl', '--user', 'restart', 'hapi-dsh-host.service']);
    } else {
        throw new Error(
            'Refusing fake reload: caller is inside legacy hapi-dsh-host.service cgroup (not hapi-dsh-engine-broker.service). '
            + 'Pass --defer-restart to schedule an external 3s restart (auto-ensuring Engine Broker first), or migrate this session onto hapi-dsh-engine-broker.service.',
        );
    }
}

async function runPostDeploySmokeAndRollback() {
    const rollback = async (reason) => {
        if (!shouldRestartHost || rollbackEntries.length === 0) throw reason;
        process.stderr.write(`[fast-sync] Post-deploy smoke failed (${reason instanceof Error ? reason.message : String(reason)}); rolling back live dist...\n`);
        for (const entry of rollbackEntries) {
            await cp(entry.backupDir, entry.liveDir, { recursive: true, force: true });
        }
        run('systemctl', ['--user', 'restart', 'hapi-dsh-host.service']);
        throw new Error(`Post-deploy smoke failed and was automatically rolled back: ${reason instanceof Error ? reason.message : String(reason)}`);
    };

    try {
        const localClient = await readFile(join(root, 'dist/client.js'));
        const expectedHostBuildId = shouldRestartHost ? JSON.parse(await buildIdentity()) : undefined;
        let ready = false;
        for (let attempt = 0; attempt < 160; attempt++) {
            try {
                const verification = await verifyDeploymentBuild({ launch, headers, localClient, expectedHostBuildId });
                if (verification.ready) { ready = true; break; }
            } catch (error) {
                if (error instanceof DeploymentBuildMismatch && (shouldRestartHost || attempt >= 24)) throw error;
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        if (!ready) throw new Error('Host HTTP endpoint did not become ready in time');

        await new Promise((resolve, reject) => {
            const url = new URL('/hapi-dsh/remote.mux', launch);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            const socket = new WebSocket(url, { headers: { ...headers, origin: launch.origin }, handshakeTimeout: 10_000 });
            socket.once('error', reject);
            socket.once('open', () => {
                const compressed = socket.extensions.includes('permessage-deflate');
                socket.close();
                if (compressed) resolve(); else reject(new Error('WebSocket did not negotiate permessage-deflate'));
            });
        });

        // Live session-read smoke check (verifies Antigravity session including `/goal` transcripts + zero new INTERNAL_ERROR anomalies)
        const rpc = async (method, payloadArgs) => {
            const res = await fetch(`${launch.origin}/api/${method}`, {
                method: 'POST',
                headers: { ...headers, 'content-type': 'application/json' },
                body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: payloadArgs } }),
                signal: AbortSignal.timeout(15_000),
            });
            if (!res.ok) throw new Error(`${method} returned HTTP ${res.status}`);
            const json = await res.json();
            if (!json?.result?.ok) throw new Error(`${method} rejected: ${json?.result?.error?.message || 'unknown'}`);
            return json.result.value;
        };
        let catalog;
        for (let catAttempt = 0; catAttempt < 40; catAttempt++) {
            try {
                catalog = await rpc('hhpi/catalog', {});
                break;
            } catch (catErr) {
                const msg = catErr instanceof Error ? catErr.message : String(catErr);
                if (catAttempt < 39 && msg.includes('The Remote Agent service is unavailable on this Host')) {
                    await new Promise(resolve => setTimeout(resolve, 250));
                    continue;
                }
                throw catErr;
            }
        }
        const sessions = Array.isArray(catalog?.sessions) ? catalog.sessions : [];
        const agyTarget = sessions.find(s => String(s.id || '').includes('ed54233f'))
            || sessions.find(s => s.engine === 'antigravity');
        if (agyTarget?.id) {
            await rpc('hhpi/read', { request: { sessionId: agyTarget.id, limit: 20 } });
        }
        if (existsSync(ANOMALIES_PATH)) {
            const raw = await readFile(ANOMALIES_PATH, 'utf8');
            const recent = raw.trim().split('\n').slice(-40);
            for (const line of recent) {
                try {
                    const row = JSON.parse(line);
                    if ((row.startedAt ?? 0) < deployRestartWallAt) continue;
                    const errMsg = String(row.rpcs?.[0]?.errorMessage ?? '');
                    if (row.effectCode === 'INTERNAL_ERROR' || /\b(?:ReferenceError|TypeError|SyntaxError|RangeError)\b|is not defined/.test(errMsg)) {
                        throw new Error(`New live crash anomaly detected after deploy: ${row.effectCode} ${errMsg}`);
                    }
                } catch (e) {
                    if (e instanceof Error && e.message.startsWith('New live crash anomaly')) throw e;
                }
            }
        }
    } catch (err) {
        await rollback(err);
    }
}
await runPostDeploySmokeAndRollback();

// Post-sync disk & session hygiene: prune stale .tmp / flutter_build / oversized logs & orphaned test sessions
try {
    run(process.execPath, ['scripts/disk-hygiene.mjs', '--prune', '--quiet'], root);
} catch {
    // Non-fatal: never abort an already-verified deployment on hygiene warning
}
try {
    run(process.execPath, ['scripts/session-hygiene.mjs', '--prune', '--quiet'], root);
} catch {
    // Non-fatal: never abort an already-verified deployment on session hygiene warning
}

const totalSec = ((performance.now() - startedAt) / 1000).toFixed(2);
const modeLabel = shouldRestartHost ? 'service restart + buildId + live read smoke + rollback guard' : deferRestart ? 'deferred 3s restart' : 'sync only (--no-restart)';
process.stdout.write(`[fast-sync] Completed build + ${modeLabel} + WS verification in ${totalSec}s\n`);
