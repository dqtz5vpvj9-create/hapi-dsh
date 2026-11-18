import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { buildIdentity as computeBuildIdentity } from './build-identity.mjs';
import { buildClientBundle, buildSourceProvider } from './client-bundle.mjs';

await mkdir('dist', { recursive: true });
const buildIdentity = await computeBuildIdentity();
const entryPoints = { index: 'src/index.ts', cli: 'src/cli/index.ts', 'session-controller': 'src/workspace/ordinary-session-controller.ts', 'workspace-files': 'src/workspace/ordinary-workspace-files.ts', 'file-references': 'src/workspace/ordinary-file-references.ts', 'terminal-controller': 'src/workspace/ordinary-terminal-controller.ts', 'subagent-controller': 'src/workspace/ordinary-subagent-controller.ts', 'runner/index': 'src/runner/index.ts', 'session-provider/index': 'src/session-provider/index.ts' };

await Promise.all([
    build({
        entryPoints, outdir: 'dist', bundle: true, format: 'esm', platform: 'node',
        target: 'node24', packages: 'external', sourcemap: true,
        define: { __HAPI_DSH_BUILD_ID__: buildIdentity },
        banner: { js: '// hapi-dsh: compiled from the accompanying AGPL-3.0-only source.' },
    }),
    // SSH sources attach to an existing native socket with a portable single file.
    build({ entryPoints: ['src/remote/native-stdio.ts'], outfile: 'dist/remote/native-stdio.cjs',
        bundle: true, platform: 'node', format: 'cjs', target: 'node24' }),
    build({ entryPoints: ['src/remote/codex-metadata-helper.mjs'], outfile: 'dist/remote/codex-metadata.mjs',
        bundle: true, platform: 'node', format: 'esm', target: 'node24' }),
    buildClientBundle(buildIdentity),
    buildSourceProvider(buildIdentity),
]);

if (!process.argv.includes('--no-dts') && process.env.HAPI_SKIP_DTS !== '1') {
    const cacheDir = existsSync('/mnt/cache/data-cache') ? '/mnt/cache/data-cache' : tmpdir();
    // Host and Client have different Cordis service declarations; emit them in parallel incremental TS programs.
    await Promise.all([
        ['host', ['src/index.ts', 'src/client-api.ts', 'src/remote/**/*.ts', 'src/workspace/ordinary-*.ts', 'src/hhpi-api.ts', 'src/shared/**/*.ts', 'src/hub/**/*.ts', 'src/runner/**/*.ts', 'src/cli/**/*.ts', 'src/session-provider/**/*.ts']],
        ['client', ['src/client/**/*.ts', 'src/client/**/*.tsx', 'src/client-api.ts']],
    ].map(async ([name, include]) => {
        const path = `tsconfig.build-${name}.json`;
        await writeFile(path, JSON.stringify({
            extends: `./tsconfig.${name}.json`,
            compilerOptions: {
                rootDir: 'src', outDir: 'dist/types', declaration: true, emitDeclarationOnly: true,
                incremental: true, tsBuildInfoFile: join(cacheDir, `hhpi-build-${name}.tsbuildinfo`),
            },
            include, exclude: ['node_modules', 'dist', 'tests'],
        }, null, 2) + '\n');
        const code = await new Promise(resolve => {
            const child = spawn(process.execPath, ['node_modules/typescript/bin/tsc', '-p', path], { stdio: 'inherit' });
            child.once('close', status => resolve(status ?? 1));
        });
        if (code !== 0) process.exit(code);
    }));
}
// The runner is a separate DSH Host-only bundle. It never installs the workspace Client on itself.
const manifest = JSON.parse(await readFile('package.json', 'utf8'));
await writeFile('dist/runner/package.json', JSON.stringify({
    name: 'hapi-dsh-runner', version: manifest.version, type: 'module', license: manifest.license,
    main: './index.js', exports: { '.': './index.js', './package.json': './package.json', './cordis.patch.yml': './cordis.patch.yml' },
    engines: { node: '>=24', dsh: manifest.engines.dsh },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    peerDependencies: { '@deepseek-ai/cordis': manifest.peerDependencies['@deepseek-ai/cordis'] },
}, null, 2) + '\n');
await writeFile('dist/runner/cordis.patch.yml', await readFile('config/runner.patch.yml', 'utf8'));
