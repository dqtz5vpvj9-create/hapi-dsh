import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    APP_DOWNLOAD_FILE_PATH,
    APP_DOWNLOAD_INFO_PATH,
    HHPI_UPDATES_PREFIX,
    mountAppDownloadRoutes,
    resolveLatestApk,
    type AppDownloadInfo,
} from '../src/shared/app-download.ts';

test('app download routes always resolve the newest arm64 release APK and support signed phone links', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hapi-app-download-'));
    try {
        const pubspecPath = join(dir, 'pubspec.yaml');
        const metadataPath = join(dir, 'output-metadata.json');
        await writeFile(pubspecPath, 'name: dsh_app\nversion: 1.1.0-hhpi.17+1\n');
        await writeFile(metadataPath, JSON.stringify({
            elements: [{ versionCode: 11200048, versionName: '1.1.0-hhpi.17', outputFile: 'app-arm64-release.apk' }],
        }));

        const debugApk = join(dir, 'app-arm64-debug.apk');
        const x64Apk = join(dir, 'app-x64-release.apk');
        const arm64Apk = join(dir, 'app-arm64-release.apk');
        await writeFile(debugApk, 'debug-binary');
        await writeFile(x64Apk, 'x64-release-binary');
        await writeFile(arm64Apk, 'arm64-release-v1');
        await utimes(arm64Apk, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
        await utimes(x64Apk, new Date(1_700_000_060_000), new Date(1_700_000_060_000));

        const resolvedV1 = await resolveLatestApk({ apkDirs: [dir], metadataPaths: [metadataPath], pubspecPath });
        assert.equal(resolvedV1?.fileName, 'app-arm64-release.apk');
        assert.equal(resolvedV1?.version, '1.1.0-hhpi.17');
        assert.equal(resolvedV1?.buildNumber, 11200048);
        assert.equal(resolvedV1?.downloadFileName, 'DSH-Go-1.1.0-hhpi.17-11200048-arm64.apk');

        const routes = new Map<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void>();
        const unmount = mountAppDownloadRoutes({
            connection: {
                requestRejection(req) {
                    return req.headers.cookie?.includes('dsh_auth=ok') ? undefined : 401;
                },
            },
            webServer: {
                register(route) {
                    routes.set(route.path, route.handler);
                    return () => { routes.delete(route.path); };
                },
            },
        }, { apkDirs: [dir], metadataPaths: [metadataPath], pubspecPath });

        const server = createServer((req, res) => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const handler = routes.get(url.pathname);
            if (!handler) { res.writeHead(404); res.end(); return; }
            handler(req, res);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        assert(address && typeof address === 'object');
        const baseUrl = `http://127.0.0.1:${address.port}`;

        try {
            const unauthInfo = await fetch(`${baseUrl}${APP_DOWNLOAD_INFO_PATH}`);
            assert.equal(unauthInfo.status, 401);

            const unauthApk = await fetch(`${baseUrl}${APP_DOWNLOAD_FILE_PATH}`);
            assert.equal(unauthApk.status, 401);

            const infoRes = await fetch(`${baseUrl}${APP_DOWNLOAD_INFO_PATH}`, {
                headers: { cookie: 'dsh_auth=ok' },
            });
            assert.equal(infoRes.status, 200);
            const info = (await infoRes.json()) as AppDownloadInfo;
            assert.equal(info.available, true);
            assert.equal(info.version, '1.1.0-hhpi.17');
            assert.equal(info.sizeBytes, Buffer.byteLength('arm64-release-v1'));
            assert.ok(info.downloadPath?.startsWith(`${APP_DOWNLOAD_FILE_PATH}?dl=`));

            // Rebuild the APK after the link was copied: the same signed link must serve the NEW APK!
            await writeFile(arm64Apk, 'arm64-release-v2-rebuilt-fresh');
            await writeFile(metadataPath, JSON.stringify({
                elements: [{ versionCode: 11200055, versionName: '1.1.0-hhpi.18', outputFile: 'app-arm64-release.apk' }],
            }));
            await utimes(arm64Apk, new Date(1_700_000_120_000), new Date(1_700_000_120_000));

            const phoneRes = await fetch(`${baseUrl}${info.downloadPath!}`);
            assert.equal(phoneRes.status, 200);
            assert.equal(phoneRes.headers.get('content-type'), 'application/vnd.android.package-archive');
            assert.match(phoneRes.headers.get('content-disposition') ?? '', /DSH-Go-1\.1\.0-hhpi\.18-11200055-arm64\.apk/);
            assert.equal(await phoneRes.text(), 'arm64-release-v2-rebuilt-fresh');
        } finally {
            unmount();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('hhpi updates prefix serves manifests, supports HTTP Range 206/416, and blocks traversal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hapi-hhpi-updates-'));
    try {
        await writeFile(join(dir, 'update.json'), JSON.stringify({ schema: 1, version: '1.1.0-hhpi.17+11271800' }));
        await writeFile(join(dir, 'patch-from-base.dshdelta'), 'DSHDLT01payload-bytes-0123456789');

        const exactRoutes = new Map<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void>();
        const prefixRoutes: Array<{ path: string; handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void }> = [];
        const unmount = mountAppDownloadRoutes({
            connection: { requestRejection: () => 401 },
            webServer: {
                register(route) {
                    if (route.kind === 'prefix') {
                        prefixRoutes.push({ path: route.path, handler: route.handler });
                        return () => {
                            const idx = prefixRoutes.findIndex(r => r.path === route.path);
                            if (idx >= 0) prefixRoutes.splice(idx, 1);
                        };
                    }
                    exactRoutes.set(route.path, route.handler);
                    return () => { exactRoutes.delete(route.path); };
                },
            },
        }, { apkDirs: [dir], updatesDir: dir });

        const server = createServer((req, res) => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const exact = exactRoutes.get(url.pathname);
            if (exact) { exact(req, res); return; }
            const prefix = prefixRoutes.find(r => url.pathname === r.path || url.pathname.startsWith(`${r.path}/`));
            if (prefix) { prefix.handler(req, res); return; }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        assert(address && typeof address === 'object');
        const baseUrl = `http://127.0.0.1:${address.port}`;

        try {
            const manifestRes = await fetch(`${baseUrl}${HHPI_UPDATES_PREFIX}/update.json`);
            assert.equal(manifestRes.status, 200);
            assert.equal(manifestRes.headers.get('cache-control'), 'no-store');
            assert.equal(manifestRes.headers.get('accept-ranges'), 'bytes');
            assert.deepEqual(await manifestRes.json(), { schema: 1, version: '1.1.0-hhpi.17+11271800' });

            const rangeRes = await fetch(`${baseUrl}${HHPI_UPDATES_PREFIX}/patch-from-base.dshdelta`, {
                headers: { range: 'bytes=0-7' },
            });
            assert.equal(rangeRes.status, 206);
            assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-7/32');
            assert.equal(rangeRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
            assert.equal(await rangeRes.text(), 'DSHDLT01');

            const tailRes = await fetch(`${baseUrl}${HHPI_UPDATES_PREFIX}/patch-from-base.dshdelta`, {
                headers: { range: 'bytes=22-' },
            });
            assert.equal(tailRes.status, 206);
            assert.equal(await tailRes.text(), '0123456789');

            const badRangeRes = await fetch(`${baseUrl}${HHPI_UPDATES_PREFIX}/patch-from-base.dshdelta`, {
                headers: { range: 'bytes=999-1000' },
            });
            assert.equal(badRangeRes.status, 416);

            const traversalRes = await fetch(`${baseUrl}${HHPI_UPDATES_PREFIX}/..%2Fetc%2Fpasswd`);
            assert.equal(traversalRes.status, 404);

            const badEncodingRes = await fetch(`${baseUrl}${HHPI_UPDATES_PREFIX}/%E0%A4%A`);
            assert.equal(badEncodingRes.status, 404);

            const keyLeakRes = await fetch(`${baseUrl}${HHPI_UPDATES_PREFIX}/.download-token-key`);
            assert.equal(keyLeakRes.status, 404);
        } finally {
            unmount();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('app download signed tokens survive restarts via persisted key in updatesDir', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hapi-app-download-persist-'));
    try {
        const apkPath = join(dir, 'app-arm64-release.apk');
        await writeFile(apkPath, 'persisted-apk-bytes');

        const mountOnce = () => {
            const routes = new Map<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void>();
            const unmount = mountAppDownloadRoutes({
                connection: {
                    requestRejection(req) {
                        return req.headers.cookie?.includes('dsh_auth=ok') ? undefined : 401;
                    },
                },
                webServer: {
                    register(route) {
                        routes.set(route.path, route.handler);
                        return () => { routes.delete(route.path); };
                    },
                },
            }, { apkDirs: [dir], updatesDir: dir });
            const server = createServer((req, res) => {
                const url = new URL(req.url ?? '/', 'http://127.0.0.1');
                const handler = routes.get(url.pathname);
                if (!handler) { res.writeHead(404); res.end(); return; }
                handler(req, res);
            });
            return { server, unmount };
        };

        const first = mountOnce();
        await new Promise<void>(resolve => first.server.listen(0, '127.0.0.1', resolve));
        const addr1 = first.server.address();
        assert(addr1 && typeof addr1 === 'object');
        let downloadPath = '';
        try {
            const infoRes = await fetch(`http://127.0.0.1:${addr1.port}${APP_DOWNLOAD_INFO_PATH}`, {
                headers: { cookie: 'dsh_auth=ok' },
            });
            assert.equal(infoRes.status, 200);
            const info = (await infoRes.json()) as AppDownloadInfo;
            assert.ok(info.downloadPath?.startsWith(`${APP_DOWNLOAD_FILE_PATH}?dl=`));
            downloadPath = info.downloadPath!;
        } finally {
            first.unmount();
            await new Promise<void>(resolve => first.server.close(() => resolve()));
        }

        // Remount fresh routes (simulating Hub restart) without passing options.secret
        const second = mountOnce();
        await new Promise<void>(resolve => second.server.listen(0, '127.0.0.1', resolve));
        const addr2 = second.server.address();
        assert(addr2 && typeof addr2 === 'object');
        try {
            const dlRes = await fetch(`http://127.0.0.1:${addr2.port}${downloadPath}`);
            assert.equal(dlRes.status, 200);
            assert.equal(await dlRes.text(), 'persisted-apk-bytes');
        } finally {
            second.unmount();
            await new Promise<void>(resolve => second.server.close(() => resolve()));
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
