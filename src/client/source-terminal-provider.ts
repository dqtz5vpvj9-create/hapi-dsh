/** The official ClientTerminals model receives one exact source-aware Remote adapter. */
import { Context, type Fiber } from '@deepseek-ai/cordis';
import type { Entry } from '@deepseek-ai/cordis-plugin-loader';
import type { TerminalRemote } from '@deepseek-ai/dsh-api-terminal-controller/client';
import { isSourceSessionId, parseSourceSessionId } from '../remote/protocol.ts';
import type { SourceTerminalApi } from '../workspace/terminal-api.ts';

export const SOURCE_TERMINAL_CONSUMER = '@deepseek-ai/dsh-api-terminal-controller';
export const SOURCE_TERMINAL_REALM = 'hhpi:source-terminal';


/** Stream handles pass through by identity, preserving send(), cancellation and input-window acknowledgements. */
export function sourceTerminalRemote(ordinary: TerminalRemote, source: SourceTerminalApi): TerminalRemote {
    const route = (sessionId: string): TerminalRemote => {
        if (!isSourceSessionId(sessionId)) return ordinary;
        parseSourceSessionId(sessionId);
        return source;
    };
    return {
        environment: (sessionId, signal) => route(sessionId).environment(sessionId, signal),
        shells: (sessionId, signal) => route(sessionId).shells(sessionId, signal),
        watch: (sessionId, signal) => route(sessionId).watch(sessionId, signal),
        handBack: (sessionId, id, confirmed) => route(sessionId).handBack(sessionId, id, confirmed),
        list: sessionId => route(sessionId).list(sessionId),
        create: (sessionId, request, signal) => route(sessionId).create(sessionId, request, signal),
        retain: (sessionId, id, signal) => route(sessionId).retain(sessionId, id, signal),
        attach: (sessionId, id, signal) => route(sessionId).attach(sessionId, id, signal),
        rename: (sessionId, id, title) => route(sessionId).rename(sessionId, id, title),
        close: (sessionId, id) => route(sessionId).close(sessionId, id),
    };
}

/** Isolate only the official model's namespace dependency; its service, UI, stores and lifecycle stay official. */
export async function installSourceTerminalProvider(ctx: Context): Promise<() => Promise<void>> {
    return installNamespace(ctx, SOURCE_TERMINAL_CONSUMER, SOURCE_TERMINAL_REALM, 'remote.terminal', 'remote.sourceTerminal',
        owner=>sourceTerminalRemote(owner.remote.terminal, owner.remote.sourceTerminal))
}

export async function installNamespace<K extends 'remote.terminal' | 'remote.forgePanel'>(
    ctx: Context, consumer: string, realm:string, service:K, source:'remote.sourceTerminal'|'remote.sourceWorkspace',
    create:(owner:Context)=>object,
): Promise<() => Promise<void>> {
    const providers = new Map<symbol, Fiber>(), prior = new Map<Entry, Record<string, true | string> | null>();
    let stopped = false;
    const isolate = (entry: Entry): void => {
        if (entry.options.isolate?.[service] === realm) return;
        if (!prior.has(entry)) prior.set(entry, entry.options.isolate ? { ...entry.options.isolate } : null);
        entry.options.isolate = { ...entry.options.isolate, [service]: realm };
    };
    const provide = (entry: Entry): void => {
        const symbol = entry.context[Context.isolate][service];
        if (stopped || !symbol || providers.has(symbol)) return;
        providers.set(symbol, ctx.inject(['remote', service, source], async owner => {
            const adapter = create(owner);
            const provider = owner.isolate(service, symbol).plugin({ name: realm, apply(scope: Context) {
                scope.reflect.provide(service, adapter);
            } });
            await provider;
            return async () => { await provider.dispose(); };
        }));
    };
    const stopHook = ctx.on('loader/patch-context', (entry, next) => {
        if (entry.options.name !== consumer) { next(); return; }
        isolate(entry); next(); provide(entry);
    }, { prepend: true });
    const stop = async (): Promise<void> => {
        if (stopped) return; stopped = true; stopHook();
        await Promise.all([...providers.values()].map(provider => provider.dispose()));
        const current = new Set(ctx.loader.entries());
        for (const [entry, isolation] of prior) {
            if (!current.has(entry) || entry.options.isolate?.[service] !== realm) continue;
            if (!entry.fiber) { if (isolation) entry.options.isolate = isolation; else delete entry.options.isolate; }
            else await entry.update({ isolate: isolation && Object.keys(isolation).length ? isolation : null });
        }
    };
    try {
        for (const entry of ctx.loader.entries()) {
            if (entry.options.name !== consumer) continue;
            if (!entry.fiber) { isolate(entry); continue; }
            if (entry.options.isolate?.[service] !== realm) {
                prior.set(entry, entry.options.isolate ? { ...entry.options.isolate } : null);
                await entry.update({ isolate: { ...entry.options.isolate, [service]: realm } });
            }
            provide(entry);
        }
        return stop;
    } catch (error) { await stop(); throw error; }
}
