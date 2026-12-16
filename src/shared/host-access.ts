import type { Context } from '@deepseek-ai/cordis';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebEntryUrl } from '@deepseek-ai/dsh-host-webserver';
import type {} from '@deepseek-ai/dsh-client-connection';

export interface IndexResponse {
    writeHead(status: number, headers?: Record<string, string | string[]>): void;
    end(): void;
}

/** HHPI's machine and bootstrap routes require an authenticated owner. */
export function hostAccess(ctx: Context) {
    const connection = ctx.connection;
    function admitted(req: IncomingMessage) {
        const result = connection.admit(req);
        if ('rejection' in result) return result.rejection;
        return result.peer.principal.kind === 'owner' ? result.peer : 403;
    }
    return {
        interceptIndex(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
            return ctx.on('webserver/request', async (req, res, next) => {
                const url = new URL(req.url ?? '/', 'http://dsh.invalid');
                if ((url.pathname !== '/' && url.pathname !== '/index.html') || url.searchParams.has('token') || req.method === 'POST') return next();
                const result = admitted(req);
                if (typeof result === 'number' && result !== 401) { res.writeHead(result); res.end(); return; }
                await handler(req, res);
            });
        },
        get browserPeer() { return connection.browserPeer; },
        requestRejection(req: IncomingMessage) {
            const result = admitted(req);
            return typeof result === 'number' ? result : undefined;
        },
        requestPeer(req: IncomingMessage) {
            const result = admitted(req);
            if (typeof result === 'number') throw new Error('Owner credential is no longer valid');
            return result;
        },
        authenticatedUrl(origin: string) {
            const entries: WebEntryUrl[] = [];
            ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries);
            const urls = entries.filter(item => item.label === 'dsh web').map(item => new URL(item.url))
                .filter(url => url.origin === new URL(origin).origin && url.pathname === '/' && url.searchParams.getAll('token').length === 1 && url.searchParams.get('token'));
            if (urls.length !== 1) throw new Error('Expected one local DSH token provider');
            return urls[0]!.href;
        },
        async authorizeIndex(req: IncomingMessage, res: IndexResponse) {
            if (!new URL(req.url!, 'http://dsh.invalid').searchParams.has('token')) {
                const result = admitted(req);
                if (typeof result !== 'number') return true;
                res.writeHead(result); res.end(); return false;
            }
            // Let RC2's token middleware issue the cookie and await its login ledger.
            // Never dispatch the synthetic request to an application route.
            await ctx.waterfall(ctx.webServer, 'webserver/request', req, res as ServerResponse,
                async () => { res.writeHead(503); res.end(); });
            return false;
        },
    };
}
