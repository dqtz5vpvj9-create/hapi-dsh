import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';

export const APP_DOWNLOAD_INFO_PATH = '/api/hapi-dsh/app-download/info';
export const APP_DOWNLOAD_FILE_PATH = '/download/dsh-go-latest.apk';
export const HHPI_UPDATES_PREFIX = '/download/hhpi-updates';
const DEFAULT_HHPI_UPDATES_DIR = '/mnt/cache/hapi-dsh-runtime/hhpi-updates';
const SAFE_UPDATE_FILE_NAME = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;

const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PUBSPEC_PATH = '/mnt/cache/src/dsh-Go/app/pubspec.yaml';
const DEFAULT_APK_DIRS = [
    '/mnt/cache/src/dsh-Go/app/build/app/outputs/flutter-apk',
    '/mnt/cache/hapi-dsh-runtime/remote-packages',
] as const;

export interface ResolvedApkArtifact {
    readonly filePath: string;
    readonly fileName: string;
    readonly downloadFileName: string;
    readonly version?: string;
    readonly buildNumber?: number;
    readonly sizeBytes: number;
    readonly updatedAt: number;
}

export interface AppDownloadInfo {
    readonly available: boolean;
    readonly fileName?: string;
    readonly version?: string;
    readonly buildNumber?: number;
    readonly sizeBytes?: number;
    readonly updatedAt?: number;
    readonly downloadPath?: string;
}

export interface AppDownloadServices {
    connection: { requestRejection(req: IncomingMessage): number | undefined };
    webServer: {
        register(route: { kind: 'exact' | 'prefix'; auth?: 'anonymous'; path: string; handler(req: IncomingMessage, res: ServerResponse): void }): () => void;
    };
}

export interface AppDownloadOptions {
    readonly apkDirs?: readonly string[];
    readonly updatesDir?: string;
    readonly metadataPaths?: readonly string[];
    readonly pubspecPath?: string;
    readonly secret?: Buffer;
    readonly tokenTtlMs?: number;
    readonly now?: () => number;
}

function apkTier(name: string): number {
    if (/debug/i.test(name)) return -1;
    if (/arm64.*release|release.*arm64/i.test(name)) return 3;
    if (/release/i.test(name) && !/x64|x86/i.test(name)) return 2;
    if (!/x64|x86/i.test(name)) return 1;
    return 0;
}

function sanitizeFileSegment(value: string): string {
    return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

async function readGradleMetadata(apkPath: string, explicitPaths?: readonly string[]): Promise<{ version?: string; buildNumber?: number }> {
    const candidates = explicitPaths ?? [
        join(dirname(apkPath), '..', 'apk', 'arm64', 'release', 'output-metadata.json'),
        '/mnt/cache/src/dsh-Go/app/build/app/outputs/apk/arm64/release/output-metadata.json',
    ];
    for (const metadataPath of candidates) {
        try {
            const raw = JSON.parse(await readFile(metadataPath, 'utf8')) as {
                elements?: Array<{ versionName?: unknown; versionCode?: unknown }>;
            };
            const first = raw.elements?.[0];
            const version = typeof first?.versionName === 'string' && first.versionName.trim() ? first.versionName.trim() : undefined;
            const buildNumber = typeof first?.versionCode === 'number' && Number.isFinite(first.versionCode) ? first.versionCode : undefined;
            if (version || buildNumber !== undefined) {
                return {
                    ...(version ? { version } : {}),
                    ...(buildNumber !== undefined ? { buildNumber } : {}),
                };
            }
        } catch {
            // Fall through to next metadata source.
        }
    }
    return {};
}

async function readPubspecVersion(pubspecPath: string): Promise<string | undefined> {
    try {
        const content = await readFile(pubspecPath, 'utf8');
        const match = /^version:\s*([^\s+#]+)/m.exec(content);
        return match?.[1]?.trim() || undefined;
    } catch {
        return undefined;
    }
}

export async function resolveLatestApk(options: AppDownloadOptions = {}): Promise<ResolvedApkArtifact | undefined> {
    const envDir = process.env.HAPI_DSH_APK_DIR?.trim();
    const dirs = options.apkDirs ?? [
        ...(envDir ? [envDir] : []),
        ...DEFAULT_APK_DIRS,
    ];
    const candidates: Array<{ filePath: string; fileName: string; tier: number; sizeBytes: number; mtimeMs: number }> = [];
    for (const dir of dirs) {
        let names: string[];
        try {
            names = await readdir(dir);
        } catch {
            continue;
        }
        for (const fileName of names) {
            if (!fileName.toLowerCase().endsWith('.apk')) continue;
            const tier = apkTier(fileName);
            if (tier < 0) continue;
            const filePath = join(dir, fileName);
            try {
                const info = await stat(filePath);
                if (!info.isFile() || info.size <= 0) continue;
                candidates.push({ filePath, fileName, tier, sizeBytes: info.size, mtimeMs: Math.floor(info.mtimeMs) });
            } catch {
                // Ignore disappearing files during a concurrent build.
            }
        }
    }
    if (!candidates.length) return undefined;
    candidates.sort((a, b) => b.tier - a.tier || b.mtimeMs - a.mtimeMs);
    const chosen = candidates[0]!;
    const gradleMeta = await readGradleMetadata(chosen.filePath, options.metadataPaths);
    const version = gradleMeta.version ?? await readPubspecVersion(options.pubspecPath ?? DEFAULT_PUBSPEC_PATH);
    const safeVersion = version ? sanitizeFileSegment(version) : '';
    const buildSuffix = gradleMeta.buildNumber !== undefined ? `-${gradleMeta.buildNumber}` : '';
    const downloadFileName = safeVersion
        ? `DSH-Go-${safeVersion}${buildSuffix}-arm64.apk`
        : sanitizeFileSegment(chosen.fileName) || 'DSH-Go-arm64.apk';
    return {
        filePath: chosen.filePath,
        fileName: chosen.fileName,
        downloadFileName,
        ...(version ? { version } : {}),
        ...(gradleMeta.buildNumber !== undefined ? { buildNumber: gradleMeta.buildNumber } : {}),
        sizeBytes: chosen.sizeBytes,
        updatedAt: chosen.mtimeMs,
    };
}

export function signAppDownloadToken(secret: Buffer, expiresAtMs: number): string {
    const exp = String(Math.floor(expiresAtMs / 1000));
    const sig = createHmac('sha256', secret).update(`dsh-go-apk:${exp}`).digest('base64url');
    return `${exp}.${sig}`;
}

export function verifyAppDownloadToken(secret: Buffer, token: string | null | undefined, nowMs = Date.now()): boolean {
    if (!token) return false;
    const dot = token.indexOf('.');
    if (dot <= 0 || dot >= token.length - 1) return false;
    const exp = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!/^\d{1,12}$/.test(exp)) return false;
    const expSeconds = Number(exp);
    if (!Number.isSafeInteger(expSeconds) || expSeconds * 1000 <= nowMs) return false;
    const expected = Buffer.from(createHmac('sha256', secret).update(`dsh-go-apk:${exp}`).digest('base64url'));
    const actual = Buffer.from(sig);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const DOWNLOAD_TOKEN_KEY_FILE = '.download-token-key';

function parseStoredSecret(raw: Buffer): Buffer | undefined {
    if (raw.length === 32) return Buffer.from(raw);
    const trimmed = raw.toString('utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
    return undefined;
}

function loadOrCreateDownloadSecret(keyPath: string): Buffer {
    try {
        const existing = parseStoredSecret(readFileSync(keyPath));
        if (existing) return existing;
    } catch {
        // Key file does not exist yet or cannot be read; try creating it below.
    }
    const fresh = randomBytes(32);
    const tmpPath = `${keyPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
        mkdirSync(dirname(keyPath), { recursive: true });
        writeFileSync(tmpPath, fresh, { mode: 0o600, flag: 'wx' });
        renameSync(tmpPath, keyPath);
        return Buffer.from(fresh);
    } catch {
        try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
        try {
            const raced = parseStoredSecret(readFileSync(keyPath));
            if (raced) return raced;
        } catch {
            // Fall through to in-memory secret below.
        }
        return fresh;
    }
}

export function mountAppDownloadRoutes(services: AppDownloadServices, options: AppDownloadOptions = {}): () => void {
    const updatesDir = options.updatesDir ?? process.env.HAPI_DSH_UPDATES_DIR?.trim() ?? DEFAULT_HHPI_UPDATES_DIR;
    const keyPath = join(updatesDir, DOWNLOAD_TOKEN_KEY_FILE);
    const secret = options.secret ? Buffer.from(options.secret) : loadOrCreateDownloadSecret(keyPath);
    const ttlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    const now = options.now ?? Date.now;

    const removeInfo = services.webServer.register({
        kind: 'exact',
        path: APP_DOWNLOAD_INFO_PATH,
        handler: (req, res) => {
            const rejection = services.connection.requestRejection(req);
            if (rejection) {
                res.writeHead(rejection, { 'cache-control': 'no-store' });
                res.end();
                return;
            }
            if (req.method !== 'GET') {
                res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' });
                res.end();
                return;
            }
            void (async () => {
                try {
                    const resolved = await resolveLatestApk(options);
                    const payload: AppDownloadInfo = resolved
                        ? {
                            available: true,
                            fileName: resolved.downloadFileName,
                            ...(resolved.version ? { version: resolved.version } : {}),
                            ...(resolved.buildNumber !== undefined ? { buildNumber: resolved.buildNumber } : {}),
                            sizeBytes: resolved.sizeBytes,
                            updatedAt: resolved.updatedAt,
                            downloadPath: `${APP_DOWNLOAD_FILE_PATH}?dl=${encodeURIComponent(signAppDownloadToken(secret, now() + ttlMs))}`,
                        }
                        : { available: false };
                    res.writeHead(200, {
                        'content-type': 'application/json; charset=utf-8',
                        'cache-control': 'no-store',
                        'x-content-type-options': 'nosniff',
                    });
                    res.end(JSON.stringify(payload));
                } catch {
                    res.writeHead(500, { 'cache-control': 'no-store' });
                    res.end();
                }
            })();
        },
    });

    const removeFile = services.webServer.register({
        kind: 'exact',
        path: APP_DOWNLOAD_FILE_PATH,
        handler: (req, res) => {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' });
                res.end();
                return;
            }
            const url = new URL(req.url ?? APP_DOWNLOAD_FILE_PATH, 'http://dsh.invalid');
            const rejection = services.connection.requestRejection(req);
            const tokenValid = verifyAppDownloadToken(secret, url.searchParams.get('dl'), now());
            if (rejection === 403 || (rejection !== undefined && !tokenValid)) {
                res.writeHead(rejection ?? 401, { 'cache-control': 'no-store' });
                res.end();
                return;
            }
            void (async () => {
                try {
                    const resolved = await resolveLatestApk(options);
                    if (!resolved) {
                        res.writeHead(404, {
                            'content-type': 'text/plain; charset=utf-8',
                            'cache-control': 'no-store',
                        });
                        res.end(req.method === 'HEAD' ? '' : '当前暂无可用的 Android 安装包。');
                        return;
                    }
                    res.writeHead(200, {
                        'content-type': 'application/vnd.android.package-archive',
                        'content-length': String(resolved.sizeBytes),
                        'content-disposition': `attachment; filename="${resolved.downloadFileName}"`,
                        'cache-control': 'no-store',
                        'x-content-type-options': 'nosniff',
                    });
                    if (req.method === 'HEAD') {
                        res.end();
                        return;
                    }
                    const stream = createReadStream(resolved.filePath);
                    res.on('close', () => { stream.destroy(); });
                    stream.on('error', () => {
                        if (!res.headersSent) res.writeHead(500, { 'cache-control': 'no-store' });
                        res.end();
                    });
                    stream.pipe(res);
                } catch {
                    if (!res.headersSent) res.writeHead(500, { 'cache-control': 'no-store' });
                    res.end();
                }
            })();
        },
    });

    const removeUpdates = services.webServer.register({
        kind: 'prefix',
        path: HHPI_UPDATES_PREFIX,
        auth: 'anonymous',
        handler: (req, res) => {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' });
                res.end();
                return;
            }
            const url = new URL(req.url ?? HHPI_UPDATES_PREFIX, 'http://dsh.invalid');
            const prefixWithSlash = `${HHPI_UPDATES_PREFIX}/`;
            if (!url.pathname.startsWith(prefixWithSlash)) {
                res.writeHead(404, { 'cache-control': 'no-store' });
                res.end();
                return;
            }
            let rawName = '';
            try {
                rawName = decodeURIComponent(url.pathname.slice(prefixWithSlash.length));
            } catch {
                res.writeHead(404, { 'cache-control': 'no-store' });
                res.end();
                return;
            }
            if (!rawName || !SAFE_UPDATE_FILE_NAME.test(rawName)) {
                res.writeHead(404, { 'cache-control': 'no-store' });
                res.end();
                return;
            }
            void (async () => {
                try {
                    const rootReal = await realpath(updatesDir);
                    const fileReal = await realpath(join(rootReal, rawName));
                    const rel = relative(rootReal, fileReal);
                    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
                        res.writeHead(404, { 'cache-control': 'no-store' });
                        res.end();
                        return;
                    }
                    const info = await stat(fileReal);
                    if (!info.isFile()) {
                        res.writeHead(404, { 'cache-control': 'no-store' });
                        res.end();
                        return;
                    }
                    const contentType = rawName.endsWith('.json')
                        ? 'application/json; charset=utf-8'
                        : rawName.endsWith('.apk')
                            ? 'application/vnd.android.package-archive'
                            : rawName === 'SHA256SUMS'
                                ? 'text/plain; charset=utf-8'
                                : 'application/octet-stream';
                    const isManifest = rawName === 'update.json' || rawName === 'SHA256SUMS';
                    const commonHeaders: Record<string, string> = {
                        'content-type': contentType,
                        'accept-ranges': 'bytes',
                        'cache-control': isManifest ? 'no-store' : 'public, max-age=31536000, immutable',
                        'x-content-type-options': 'nosniff',
                    };
                    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
                    let start = 0;
                    let end = info.size - 1;
                    let statusCode = 200;
                    if (rangeHeader && info.size > 0) {
                        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
                        if (!match || (match[1] === '' && match[2] === '')) {
                            res.writeHead(416, { 'content-range': `bytes */${info.size}`, 'cache-control': 'no-store' });
                            res.end();
                            return;
                        }
                        if (match[1] === '') {
                            const suffix = Number(match[2]);
                            if (!Number.isSafeInteger(suffix) || suffix <= 0) {
                                res.writeHead(416, { 'content-range': `bytes */${info.size}`, 'cache-control': 'no-store' });
                                res.end();
                                return;
                            }
                            start = Math.max(0, info.size - suffix);
                        } else {
                            start = Number(match[1]);
                            end = match[2] === '' ? info.size - 1 : Math.min(info.size - 1, Number(match[2]));
                        }
                        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= info.size) {
                            res.writeHead(416, { 'content-range': `bytes */${info.size}`, 'cache-control': 'no-store' });
                            res.end();
                            return;
                        }
                        statusCode = 206;
                        commonHeaders['content-range'] = `bytes ${start}-${end}/${info.size}`;
                    }
                    const length = info.size === 0 ? 0 : end - start + 1;
                    commonHeaders['content-length'] = String(length);
                    res.writeHead(statusCode, commonHeaders);
                    if (req.method === 'HEAD' || length === 0) {
                        res.end();
                        return;
                    }
                    const stream = createReadStream(fileReal, { start, end });
                    res.on('close', () => { stream.destroy(); });
                    stream.on('error', () => {
                        if (!res.headersSent) res.writeHead(500, { 'cache-control': 'no-store' });
                        res.end();
                    });
                    stream.pipe(res);
                } catch {
                    if (!res.headersSent) res.writeHead(404, { 'cache-control': 'no-store' });
                    res.end();
                }
            })();
        },
    });

    return () => {
        removeInfo();
        removeFile();
        removeUpdates();
        secret.fill(0);
    };
}
