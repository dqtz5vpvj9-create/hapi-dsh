import { execFileSync } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';

/** Lightweight build stamp without reading source bytes or SHA256-hashing lockfiles. */
export async function buildIdentity() {
    const pkg = JSON.parse(await readFile('package.json', 'utf8'));
    let latestMs = 0;
    async function walkMtime(directory) {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const path = `${directory}/${entry.name}`;
            if (entry.isDirectory()) await walkMtime(path);
            else if (entry.isFile()) latestMs = Math.max(latestMs, Math.trunc((await stat(path)).mtimeMs));
        }
    }
    await walkMtime('src');
    await walkMtime('config');
    let rev = 'local';
    try { rev = execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'local'; } catch {}
    return JSON.stringify(`${pkg.version}-${rev}-${latestMs.toString(36)}`);
}
