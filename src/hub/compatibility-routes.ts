import type { IncomingMessage, ServerResponse } from 'node:http';
import { clientRequestSchema } from '@deepseek-ai/dsh-client-connection';
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver';

const oauthPath = '/api/v1/auth/oauth/providers';
const probes = new Map<string, unknown>([
    ['/ds-harness-remote/status', { ok: true, mode: 'hhpi' }],
    [oauthPath, { providers: [], items: [], capabilities: { devicePairing: false } }],
    ['/dsh-go/v1/capabilities', { protocolMajor: 1, routes: [], hhpi: true, v: 1, bridge: 'hhpi', capabilities: [] }],
    ['/dsh-go/v1/contributions', { contributions: [], v: 1, plugins: [] }],
    ['/dsh-go/v1/inventory', { routeGuard: false, entries: [] }],
    ['/dsh-go/v1/plugin-config', { entries: [] }],
    ['/dsh-go/v1/sessions/deletion', { version: 1, supported: false }],
    // Dart maps only a codeless 404 to a missing companion.
    ['/dsh-go/v1/companion', null],
]);
const iconPrefix = '/open-in-app/icon';
const badges = new Map<string, [string, string]>([
    ['vscode', ['#146caa', 'm4 9 4 3-4 3m3-3 10-7v14L7 12']],
    ['cursor', ['#343a40', 'm6 4 13 8-6 1-3 6z']],
    ['zed', ['#2e415c', 'M6 6h12L6 18h12M9 12h6']],
    ['windsurf', ['#176358', 'M3 15c4 0 3-7 7-7s1 8 5 8 3-6 6-6']],
    ['xcode', ['#1765a4', 'm6 17 10-10m-6-2 8 8 2-2-8-8z']],
    ['terminal', ['#36404a', 'm5 7 5 5-5 5m8 0h6']],
    ['finder', ['#156798', 'M7 8v2m9-2v2m-4-5-2 8h3m-6 2q5 4 10-1']],
]);
export function appBadge(path: string): string | undefined {
    if (!/^\/open-in-app\/icon\/[^/]+$/.test(path)) return;
    const [color, glyph] = badges.get(path.slice(iconPrefix.length + 1)) ?? ['#4d5968', 'M6 6h12v12H6zM6 10h12'];
    return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="${color}"/><path d="${glyph}" fill="none" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}
export function serveBadge(res: ServerResponse, svg: string): void {
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
    res.end(svg);
}

/** Mount after configured plugins. Inspect the pinned registry without changing its route tables. */
export function mountCompatibilityRoutes(webServer: Pick<WebServer, 'register'>,
    reject: (req: IncomingMessage) => number | undefined, hasCatalog: boolean): () => void {
    const registry = webServer as typeof webServer & { match?(path: string): Pick<WebRoute, 'path' | 'kind'> | undefined };
    const removers: (() => void)[] = [];
    function register(path: string, kind: 'exact' | 'prefix', methods: string[], handler: WebRoute['handler']) {
        removers.push(webServer.register({ path, kind, handler(req, res) {
            const denied = reject(req);
            if (denied !== undefined && !(path === oauthPath && denied === 401)) { res.writeHead(denied); res.end(); return; }
            if (!methods.includes(req.method ?? '')) { res.writeHead(405, { allow: methods.join(', ') }); res.end(); return; }
            return handler(req, res);
        } }));
    }
    try {
        for (const [path, payload] of probes) {
            const owner = registry.match?.(path);
            if (owner && owner.path !== '/api') continue;
            const body = JSON.stringify(payload);
            register(path, 'exact', path === '/ds-harness-remote/status' ? ['GET', 'POST'] : ['GET'], (_req, res) => {
                res.writeHead(payload === null ? 404 : 200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(body);
            });
        }
        const catalogPath = '/api/hapi/catalog';
        const catalogOwner = registry.match?.(catalogPath);
        if (!hasCatalog && (!catalogOwner || catalogOwner.path === '/api')) {
            register(catalogPath, 'exact', ['POST'], async (req, res) => {
                let bytes = 0;
                const chunks: Buffer[] = [];
                for await (const chunk of req) {
                    const data = Buffer.from(chunk);
                    bytes += data.length;
                    if (bytes > 8192) { res.writeHead(413); res.end(); return; }
                    chunks.push(data);
                }
                let body: unknown;
                try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
                catch { res.writeHead(400); res.end(); return; }
                const message = clientRequestSchema.safeParse(body);
                const empty = body && typeof body === 'object' && !Array.isArray(body) && !Object.keys(body).length;
                if (!empty && (!message.success || message.data.method !== 'hapi/catalog')) {
                    res.writeHead(400); res.end(); return;
                }
                const result = { ok: true, value: {
                    hubId: 'hhpi', connected: true, machines: [], sessions: [], hosts: [], hostsComplete: false,
                } };
                res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
                res.end(JSON.stringify(message.success ? { type: 'server-response', rpcId: message.data.rpcId, result } : result));
            });
        }
        const icon: WebRoute['handler'] = (req, res) => {
            const svg = appBadge(new URL(req.url!, 'http://host.local').pathname);
            if (svg) serveBadge(res, svg);
            else { res.writeHead(404); res.end(); }
        };
        if (!registry.match?.(iconPrefix)) register(iconPrefix, 'prefix', ['GET'], icon);
        else for (const name of [...badges.keys(), 'generic']) {
            const path = iconPrefix + '/' + name;
            if (registry.match?.(path)?.kind !== 'exact') register(path, 'exact', ['GET'], icon);
        }
    } catch (error) { for (const remove of removers.reverse()) remove(); throw error; }
    return () => { for (const remove of removers.reverse()) remove(); };
}
