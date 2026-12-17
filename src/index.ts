import { hostAccess } from './shared/host-access.ts';
import { installNativeTurnChanges } from './workspace/native-turn-changes.ts';
import type { Context } from '@deepseek-ai/cordis';
import S from '@deepseek-ai/schemastery';
import { join } from 'node:path';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-persistence';
import type {} from '@deepseek-ai/dsh-client-connection';
import type {} from '@deepseek-ai/dsh-host-webserver';
import type {} from '@deepseek-ai/dsh-client-modules';
import { readConfig, DSH_VERSION } from './cli/config.ts';
import { installSources } from './remote/service.ts';
import { mountCompatibilityRoutes } from './hub/compatibility-routes.ts';
import { mountHostOpsRoutes } from './hub/host-ops-routes.ts';
import { createInspectorMutex, installHostMemoryWatchdog, type HostMemoryWatchdogHandle } from './hub/memory-profiler.ts';
import { mountTestTurnGateRoutes } from './hub/test-turn-gate.ts';
import { WorkspaceShell } from './hub/workspace-shell.ts';
import { WorkspaceRepository } from './hub/workspaces.ts';
import { CausalTraceLedger } from './hub/trace-ledger.ts';
import { installHostTraceMiddleware, recordGatewayTrace, type GatewayTraceEvent } from './hub/host-trace-middleware.ts';
import { FederationHub } from './hub/federation.ts';
import { runtimeIdentity } from './runner/identity.ts';
import { installRemoteWebSource, mountRemoteCarrier, type RemoteOwnerRuntime } from './shared/remote-carrier.ts';
import { AppServicesController } from './workspace/app-service.ts';
import { ShareService } from './workspace/share-service.ts';
import { AppNotificationHost } from './workspace/notification-host.ts';
import { applicationPushTransport } from './workspace/notification-vapid.ts';
import { createSourceAttentionClient } from './workspace/source-attention-client.ts';
import { SourceAliasService } from './workspace/source-alias-service.ts';
import { mountShareTarget } from './workspace/browser-share.ts';
import { mountBootstrapRoute } from './shared/bootstrap.ts';
import { deferWorkspaceEntry, workspaceBootInjections } from './shared/workspace-boot.ts';
import { stageWorkspaceBoot } from './shared/boot-graph.ts';
import { compressedStreamInjection, mountCompressedStream } from './shared/compressed-stream.ts';
import { mountPasswordLogin } from './shared/password-login.ts';
import { mountAppDownloadRoutes } from './shared/app-download.ts';
import { mountVersionedAssets } from './shared/versioned-assets.ts';
import { mountPluginEvents } from './shared/plugin-events.ts';
import { installSourceTranslation } from './workspace/source-translation.ts';

export const name = 'hapi-dsh';
export const inject = ['sessions', 'sessionPersistence', 'typert', 'webServer', 'connection', 'connection.authentication', 'clientModules', 'appReady', 'remoteAccess'];
export interface Config { configFile: string }
export const Config: S<Config> = S.object({ configFile: S.string().required() });

/** Host composition. Optional source-built DSH reading extensions are pinned by the distribution. */
export async function apply(ctx: Context, input: Config): Promise<void> {
    const config = await readConfig(input.configFile);
    const dataDirectory = join(config.dsh.home, 'profiles', config.dsh.profile, 'data', 'hapi-dsh');
    const traceLedger = new CausalTraceLedger(join(dataDirectory, 'traces'));
    let memoryWatchdog: HostMemoryWatchdogHandle | undefined;
    ctx.effect(() => installHostTraceMiddleware(ctx, traceLedger, {
        getTopAllocatorHint: () => memoryWatchdog?.getTopAllocatorHint(),
        onMemoryAllocSpike: () => memoryWatchdog?.warmAllocatorHint(),
    }), 'hapi-dsh: host framework trace middleware');
    ctx.effect(() => {
        const key = Symbol.for('dsh.p0InterruptionSinks');
        const g = globalThis as Record<symbol, unknown>;
        let sinks = g[key] as Set<(incident: Record<string, unknown>) => void> | undefined;
        if (!sinks) {
            sinks = new Set();
            g[key] = sinks;
        }
        const listener = (incident: Record<string, unknown>) => {
            const at = typeof incident.at === 'number' ? incident.at : Date.now();
            const site = String(incident.site || 'unknown');
            const cause = String(incident.cause || 'unknown');
            const reasonKind = String(incident.reasonKind || 'interrupted');
            const sessionId = String(incident.sessionId || '');
            const nativeId = String(incident.nativeId || '');
            const turn = typeof incident.turn === 'number' ? incident.turn : 0;
            const detail = String(incident.detail || '');
            const alertText = `[P0] session=${nativeId || sessionId} turn=${turn} site=${site} reason=${reasonKind} cause=${cause}: ${detail}`.slice(0, 2000);
            const sceneSnapshot = JSON.stringify(incident).slice(0, 3900);
            void traceLedger.record({
                traces: [{
                    traceId: String(incident.incidentId || `p0-${at}`),
                    surface: 'host',
                    action: 'error',
                    target: `p0:session-interruption:${site}`.slice(0, 1024),
                    sessionId: sessionId || undefined,
                    startedAt: at,
                    settledMs: 0,
                    outcome: 'degraded_ui',
                    effectCode: 'P0_SESSION_INTERRUPTION',
                    alertText,
                    sceneSnapshot,
                    rpcs: [{
                        method: `p0:${site}`,
                        target: `${nativeId || sessionId}:turn=${turn}`.slice(0, 1024),
                        offsetMs: 0,
                        durationMs: 0,
                        ok: false,
                        semanticStatus: 'degraded',
                        code: `P0_${reasonKind.toUpperCase()}_${cause.toUpperCase()}`.slice(0, 256),
                        errorMessage: alertText.slice(0, 2000),
                    }],
                    identity: {
                        sessionId: sessionId || undefined,
                        engine: typeof incident.backend === 'string' ? incident.backend : undefined,
                    },
                    diagnosis: {
                        anomalyKind: `P0_SESSION_INTERRUPTION:${site}:${cause}`.slice(0, 128),
                    },
                }],
            }).catch(() => {});
        };
        sinks.add(listener);
        return () => { sinks!.delete(listener); };
    }, 'hapi-dsh: P0 unexpected session interruption trace sink');
    const access = hostAccess(ctx);
    let appNotifications: AppNotificationHost | undefined;
    if (config.server.loginPasswordFile) ctx.effect(() => mountPasswordLogin({ webServer: ctx.webServer, connection: access, onLogout: request => appNotifications?.logout(request) }, config.server.loginPasswordFile!), 'hapi-dsh: password login');
    const federation = new FederationHub({ credentialsFile: config.federation?.credentialsFile ?? join(dataDirectory, 'machines.json'),
        identity: runtimeIdentity({ dshVersion: DSH_VERSION, dshHome: config.dsh.home, profile: config.dsh.profile }), prewarmRunner: true });
    installRemoteWebSource(ctx, runtimeIdentity({ dshVersion: DSH_VERSION, dshHome: config.dsh.home, profile: config.dsh.profile }));
    if (config.remote?.hosts.length) ctx.inject(['dshRemoteClient'], scope => {
        const client = scope.get('dshRemoteClient') as Parameters<FederationHub['bindRemote']>[1];
        scope.effect(() => federation.bindRemote(config.remote!, client), 'hhpi: pinned Remote Web routes');
    });
    ctx.effect(() => () => federation.close(), 'hapi-dsh: Runner connections');
    ctx.effect(() => mountBootstrapRoute({
        webServer: ctx.webServer, clientModules: ctx.clientModules, connection: access,
        appReady: ctx.get('appReady') as { onReady(callback: () => void): () => void },
    }), 'hapi-dsh: local pane plugin bootstrap');
    ctx.effect(() => mountAppDownloadRoutes({ webServer: ctx.webServer, connection: access }), 'hapi-dsh: Android APK download');
    ctx.on('webserver/index-inject', table => {
        stageWorkspaceBoot(table, ctx.clientModules.graph());
        table.push(compressedStreamInjection);
        table.push(...workspaceBootInjections());
    });
    ctx.effect(() => ctx.webServer.tapIndex(html => {
        federation.prepareWorkspace();
        return deferWorkspaceEntry(html);
    }), 'hapi-dsh: first-paint workspace layout');
    ctx.effect(() => mountCompressedStream({ webServer: ctx.webServer, connection: access }), 'hapi-dsh: compressed official streams');
    ctx.effect(() => mountVersionedAssets(ctx.webServer), 'hapi-dsh: versioned Web shell assets');
    await federation.mount({ webServer: ctx.webServer, authorize: request => access.requestRejection(request) });
    ctx.effect(() => mountPluginEvents({ webServer: ctx.webServer, connection: access,
        hasHost: id => federation.listMachines().some(host => host.id === id && host.online),
    }), 'hapi-dsh: multiplexed official plugin events');
    // The Host controller publishes one package face containing both namespaces.
    const gateway = installSources(ctx, config.sources ?? [], join(dataDirectory, 'sources'), config.sourceWorkspaces, installNativeTurnChanges(ctx));
    type SubscribeGatewayTrace = (listener: (event: GatewayTraceEvent) => void) => void | (() => void);
    const tracedGateway = gateway as typeof gateway & { onTrace?: SubscribeGatewayTrace; setTraceSink?: SubscribeGatewayTrace };
    ctx.effect(() => {
        const stop = (tracedGateway.setTraceSink ?? tracedGateway.onTrace)?.call(tracedGateway,
            event => { void recordGatewayTrace(traceLedger, event); });
        return () => { stop?.(); };
    }, 'hapi-dsh: source gateway traces');
    // HHPI apps use the authenticated Hub HTTP API. Their Remote SDK still
    // speaks the retired Typert carrier, so do not redirect them to Web-only
    // source hosts. The Hub's pinned Remote Web source routes stay above.
    ctx.effect(() => mountRemoteCarrier({ webServer: ctx.webServer, connection: access,
        runtime: () => ctx.get('dshRemote') as RemoteOwnerRuntime | undefined }, undefined), 'hhpi: Hub HTTP client admission');
    installSourceTranslation(ctx, gateway, join(dataDirectory, 'application', 'translations.sqlite'));
    const appOrigin = new URL(config.server.publicUrl ?? `http://localhost:${config.server.port}`).origin;
    const appDirectory = join(dataDirectory, 'application');
    const pushTransport = await applicationPushTransport(appDirectory, appOrigin);
    const foreignAttention = createSourceAttentionClient(federation);
    const foreignAuthCache = new Map<string, number>();
    const MAX_FOREIGN_AUTH_CACHE = 4096;
    const setForeignAuthCache = (key: string, expiresAt: number): void => {
        foreignAuthCache.delete(key);
        while (foreignAuthCache.size >= MAX_FOREIGN_AUTH_CACHE) {
            foreignAuthCache.delete(foreignAuthCache.keys().next().value!);
        }
        foreignAuthCache.set(key, expiresAt);
    };
    ctx.effect(() => federation.subscribe(() => {
        const online = new Set(federation.listMachines().filter(m => m.online).map(m => m.id));
        for (const key of foreignAuthCache.keys()) {
            const hostId = key.split('\0', 1)[0]!;
            if (!online.has(hostId)) foreignAuthCache.delete(key);
        }
    }), 'hhpi: foreign source authorization cache');
    const foreignCacheKey = (principal: unknown, source: { hostId: string; kind: string; sessionId: string }) =>
        `${source.hostId}\0${JSON.stringify(principal)}\0${source.kind}\0${source.sessionId}`;
    appNotifications = new AppNotificationHost(ctx, { directory: appDirectory, origin: appOrigin, gateway, sources: config.sources ?? [],
        foreign: { machines: () => federation.listMachines(), subscribe: listener => federation.subscribe(listener),
            listSources: foreignAttention.listSources, feed: foreignAttention.feed },
        authorizeForeign: async (principal, source, signal) => {
            const key = foreignCacheKey(principal, source), now = Date.now(), expires = foreignAuthCache.get(key);
            if (expires !== undefined && expires > now) return;
            if (principal.kind === 'owner' && source.kind === 'hhpi' && federation.hasAdvertisedSession(source.hostId, source.sessionId)) {
                setForeignAuthCache(key, now + 120_000);
                return;
            }
            await foreignAttention.authorize(source.hostId, source, signal);
            setForeignAuthCache(key, Date.now() + 120_000);
        },
        authorizeForeignMany: async (principal, hostId, sources, signal) => {
            const now = Date.now();
            const uncached = sources.filter(source => {
                const key = foreignCacheKey(principal, source);
                if ((foreignAuthCache.get(key) ?? 0) > now) return false;
                if (principal.kind === 'owner' && source.kind === 'hhpi' && federation.hasAdvertisedSession(hostId, source.sessionId)) {
                    setForeignAuthCache(key, now + 120_000);
                    return false;
                }
                return true;
            });
            if (!uncached.length) return;
            await foreignAttention.authorizeMany!(hostId, uncached, signal);
            const exp = Date.now() + 120_000;
            for (const source of uncached) setForeignAuthCache(foreignCacheKey(principal, source), exp);
        },
        foreignRequestState: (target, signal) => foreignAttention.requestState(target.source.hostId, target, signal),
        ...(pushTransport ? { transport: pushTransport } : {}) });
    const appShares = new ShareService({ path: join(appDirectory, 'shares.sqlite') });
    ctx.effect(() => () => appShares.close(), 'hhpi: account source shares');
    new AppServicesController(ctx, { context: principal => appNotifications!.context(principal), notifications: appNotifications.service, shares: appShares,
        readStatePath: join(appDirectory, 'read-state.sqlite') });
    new SourceAliasService(ctx, { path: join(appDirectory, 'source-aliases.json'), context: principal => appNotifications!.context(principal),
        async locate(source, principal, signal) {
            if (source.hostId !== 'local') return foreignAttention.locate(source.hostId, source, signal);
            if (source.kind === 'hhpi') {
                const found = await gateway.resolve(source.sessionId, appNotifications!.access(principal), signal);
                return found.id === source.sessionId ? source : null;
            }
            if (source.kind !== 'local-dsh') return null;
            const id = SessionId(source.sessionId);
            return ctx.sessions.get(id) || await ctx.sessionPersistence.stat(id, { signal }) ? source : null;
        },
    });
    appNotifications.mount();
    ctx.effect(() => () => appNotifications!.close(), 'hhpi: application notifications');
    ctx.effect(() => mountShareTarget({ webServer: ctx.webServer }), 'hhpi: browser share target');
    ctx.effect(() => mountTestTurnGateRoutes(ctx.webServer, req => access.requestRejection(req), config.server.port), 'hhpi: zero-sleep test turn gate');
    const inspectorMutex = createInspectorMutex();
    memoryWatchdog = installHostMemoryWatchdog({ ledger: traceLedger, mutex: inspectorMutex });
    memoryWatchdog.warmAllocatorHint();
    ctx.effect(() => () => memoryWatchdog?.stop(), 'hhpi: host memory auto-alert watchdog');
    ctx.effect(() => mountHostOpsRoutes({
        webServer: ctx.webServer,
        reject: req => access.requestRejection(req),
        dataDirectory,
        gateway,
        federation,
        inspectorMutex,
        memoryWatchdog,
    }), 'hhpi: storage, export, cpu/heap-profile and memory routes');
    new WorkspaceShell(ctx, federation, new WorkspaceRepository(join(dataDirectory, 'workspace.json')), JSON.stringify([config.dsh.home, config.dsh.profile]),
        traceLedger);
    ctx.effect(() => {
        let remove: (() => void) | undefined;
        const ready = ctx.get('appReady') as { onReady(listener: () => void): () => void };
        const stop = ready.onReady(() => {
            remove = mountCompatibilityRoutes(ctx.webServer, req => access.requestRejection(req), !!ctx.typert.local.get('hapi/catalog'));
        });
        return () => { stop(); remove?.(); };
    }, 'hhpi: compatibility probes');

}
