#!/usr/bin/env node
/**
 * Fast cross-repo hot-sync and live verification for ds-harness-remote + hapi-dsh.
 * Avoids repacking 40+ unchanged dsh-ext tarballs or running pnpm install twice when
 * only native-runtime, plugin, or hapi-dsh changed.
 */
import { spawnSync } from 'node:child_process';
import { cp, readFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
    for (const target of targets) {
        await Promise.all([
            cp(join(nativeRuntimeDir, 'dist'), join(target, 'dist'), { recursive: true, force: true }),
            cp(join(nativeRuntimeDir, 'src'), join(target, 'src'), { recursive: true, force: true }),
        ]);
    }
}

// 1b. Build ds-harness-remote plugin esbuild bundles and sync into active Host profile
if (existsSync(remotePluginDir) && existsSync(hostProfileRemotePlugin)) {
    const pluginMs = run(process.execPath, ['scripts/build-bundles.mjs'], remotePluginDir);
    process.stdout.write(`[fast-sync] Built ds-harness-remote plugin bundles in ${pluginMs}ms\n`);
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

run('systemctl', ['--user', 'restart', 'hapi-dsh-host.service', 'hapi-dsh-runner.service']);

const localClient = await readFile(join(root, 'dist/client.js'));
const expectedHostBuildId = JSON.parse(await buildIdentity());
let ready = false;
for (let attempt = 0; attempt < 160; attempt++) {
    try {
        const verification = await verifyDeploymentBuild({ launch, headers, localClient, expectedHostBuildId });
        if (verification.ready) { ready = true; break; }
    } catch (error) {
        if (error instanceof DeploymentBuildMismatch) throw error;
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

const totalSec = ((performance.now() - startedAt) / 1000).toFixed(2);
process.stdout.write(`[fast-sync] Completed build + sync + service restart + WS verification in ${totalSec}s\n`);
