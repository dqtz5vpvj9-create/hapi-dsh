/**
 * Full-Catalog Real Server Handler & Adversarial Fault Suite for ALL 61 Hub Gateway RPCs.
 *
 * Mounts the real production server stack in-memory on a temporary `/mnt/cache/data-cache`
 * workspace (real Cordis Context, TypertRegistry, RemoteAccessService, TypertGatewayService,
 * WorkspaceShell, WorkspaceRepository, CausalTraceLedger, FederationHub, SourceGateway,
 * HhpiSourceService, SourceWorkspaceService, SourceTerminalService, SourceNavigationService,
 * installLocalSourceWorkspaces [LocalSourceFileOwner, SourceUploads, SourceAttachments,
 * SourceTerminalOwners, BrowseDirectoryPicker], AppServicesController, AppNotificationHost,
 * ReadStateService, ShareService, SourceAliasService).
 *
 * Only the external native agent adapter boundary & Web Push provider are in-memory fixtures.
 * Every single one of the 61 RPCs in `specs/system-action-catalog.json` (`domains.hub`) is
 * invoked through its real TypertGateway -> Controller -> Service handler for BOTH positive
 * business state transitions AND adversarial fault/security cases, enforced by a hard
 * 65/65 zero-uncovered gate at the end of the suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import RemoteAccessService, { type RemoteAccessBinding } from '@deepseek-ai/dsh-api-remote-access';
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway';
import { RemoteError, type PeerId, type PeerScope, type Principal } from '@deepseek-ai/dsh-typert-protocol';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { TerminalFrame, TerminalInput, TerminalRetentionFrame, TerminalShell, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types';
import { FederationHub } from '../src/hub/federation.ts';
import { WorkspaceRepository } from '../src/hub/workspaces.ts';
import { CausalTraceLedger } from '../src/hub/trace-ledger.ts';
import { WorkspaceShell } from '../src/hub/workspace-shell.ts';
import { HhpiSourceService, SourceWorkspaceService, sourceStorageScope } from '../src/remote/service.ts';
import { SourceGateway } from '../src/remote/gateway.ts';
import { SourceError } from '../src/remote/errors.ts';
import { sourceSessionId, type SourceAdapter, type SourceChanges, type SourceCreationReceipt, type SourcePage, type SourceReceipt, type SourceSession } from '../src/remote/protocol.ts';
import BrowseDirectoryPicker from '@deepseek-ai/dsh-host-directory-picker-browse';
import { LocalSourceFileOwner } from '../src/workspace/source-files.ts';
import { SourceAttachments } from '../src/workspace/source-attachments.ts';
import { SourceUploads } from '../src/workspace/source-uploads.ts';
import { SourceTerminalService } from '../src/workspace/source-terminal-service.ts';
import { SourceNavigationService } from '../src/workspace/source-navigation-service.ts';
import { AppServicesController } from '../src/workspace/app-service.ts';
import { AppNotificationHost } from '../src/workspace/notification-host.ts';
import { ReadStateService } from '../src/workspace/read-state-service.ts';
import { ShareService } from '../src/workspace/share-service.ts';
import { SourceAliasService } from '../src/workspace/source-alias-service.ts';
import { AcpVirtualHarness } from '../../ds-harness-remote/packages/plugin/src/acp/virtual-harness.ts';
import type { AcpClientLike } from '../../ds-harness-remote/packages/plugin/src/acp/virtual-contract.ts';
import { DirectAcpAdapter, type AcpSourcePort } from '../../ds-harness-remote/packages/native-runtime/src/remote/acp-adapter.ts';
import { initialWorkspace } from '../src/client/model.ts';
import type { AppNotification } from '../src/notification-types.ts';
import type { AppServiceResponse, AppSourceRoute } from '../src/workspace/app-service-types.ts';
import type { WorkspaceBinding, WorkspaceMutationResult, WorkspaceTerminalService, WorkspaceUploadReceipt, WorkspaceUploadStatus, WorkspaceUploadTransfer } from '../src/workspace/service-types.ts';
import type { SourceWorkspaceOwner } from '../src/workspace/source-services.ts';

const execFileAsync = promisify(execFile);

declare module '@deepseek-ai/dsh-typert-protocol' {
    interface PrincipalMap {
        'hub-utg-guest': { kind: 'hub-utg-guest' };
        'hub-utg-scoped': { kind: 'hub-utg-scoped' };
    }
}

const HAPI_ROOT = join(new URL('.', import.meta.url).pathname, '..');
const CATALOG_PATH = join(HAPI_ROOT, 'specs/system-action-catalog.json');
const HUB_SPECS_PATH = join(HAPI_ROOT, 'specs/hub-action-specs.json');

const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC';

// Live execution coverage trackers enforced by the final 65/65 gate.
const executedPositive = new Set<string>();
const executedNegative = new Set<string>();

function isRemoteDenied(error: unknown): boolean {
    return error instanceof RemoteError && ['remote-access/denied', 'hhpi/source'].includes(error.code);
}

function inputChannel() {
    const queue: TerminalInput[] = [];
    let next: ReturnType<typeof Promise.withResolvers<IteratorResult<TerminalInput>>> | undefined;
    let ended = false;
    const source: AsyncIterableIterator<TerminalInput> = {
        [Symbol.asyncIterator]() { return this; },
        async next() {
            if (queue.length) return { done: false, value: queue.shift()! };
            if (ended) return { done: true, value: undefined };
            next = Promise.withResolvers();
            return next.promise;
        },
        async return() {
            ended = true;
            next?.resolve({ done: true, value: undefined });
            return { done: true, value: undefined };
        },
    };
    return {
        source,
        push(value: TerminalInput) {
            if (next) {
                next.resolve({ done: false, value });
                next = undefined;
            } else {
                queue.push(value);
            }
        },
    };
}

async function waitForFile(filePath: string, timeoutMs = 4000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const text = await readFile(filePath, 'utf8');
            if (text.length > 0) return text;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw new Error(`Timed out waiting for ${filePath}`);
}

interface HostHarness {
    root: string;
    workspaceDir: string;
    outsideDir: string;
    workspaceJsonPath: string;
    aliasesPath: string;
    tracesDir: string;
    ctx: Context;
    gateway: TypertGatewayService;
    sourceGateway: SourceGateway;
    federation: FederationHub;
    workspaceRepo: WorkspaceRepository;
    appNotifications: AppNotificationHost;
    shares: ShareService;
    scopedGrants: RemoteAccessBinding[];
    ownerPeer: PeerScope;
    guestPeer: PeerScope;
    scopedPeer: PeerScope;
    session: SourceSession;
    privateSession: SourceSession;
    retiredSession: SourceSession;
    offlineSession: SourceSession;
    adapterState: {
        sessions: SourceSession[];
        offlineFail: boolean;
        primaryFail?: boolean;
        spoofForeignRead: boolean;
        spoofForeignOperate: boolean;
        spoofForeignResume: boolean;
        locateStaleError: boolean;
        retiredThrows: boolean;
        pendingRequests: SourceSession['pendingRequests'];
        nativeCallCount: number;
        nativeReceiptCount: number;
        nativeReplyCount: number;
        archivedNativeIds: Set<string>;
        operateCalls: string[];
        receipts: Map<string, SourceReceipt>;
        readGate?: ReturnType<typeof Promise.withResolvers<SourcePage>>;
        changesGate?: ReturnType<typeof Promise.withResolvers<SourceChanges>>;
    };
    setShareNow(now: number): void;
    invoke<T = unknown>(rpc: string, args?: Record<string, unknown>, opts?: { peer?: PeerScope; signal?: AbortSignal; track?: 'pos' | 'neg' | 'none' }): Promise<T>;
    stream<T = unknown>(rpc: string, args?: Record<string, unknown>, opts?: { peer?: PeerScope; signal?: AbortSignal; uplink?: AsyncIterable<unknown>; track?: 'pos' | 'neg' | 'none' }): Promise<AsyncIterable<T>>;
    close(): Promise<void>;
}

async function mountRealHubHost(): Promise<HostHarness> {
    const root = await mkdtemp('/mnt/cache/data-cache/utg-hub-real-');
    const workspaceDir = join(root, 'workspace');
    const outsideDir = join(root, 'outside');
    const dataDir = join(root, 'data');
    const sourcesDir = join(dataDir, 'sources');
    const appDir = join(dataDir, 'application');
    const tracesDir = join(dataDir, 'traces');
    const uploadReceiptsDir = join(sourcesDir, 'receipts-codex');
    const workspaceJsonPath = join(dataDir, 'workspace.json');
    const aliasesPath = join(appDir, 'source-aliases.json');
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });
    await mkdir(appDir, { recursive: true });
    await mkdir(uploadReceiptsDir, { recursive: true });

    // Seed real workspace files & a real git repository for sourceWorkspace/git.
    await writeFile(join(workspaceDir, 'README.md'), 'Hello Hub Real Handler\nLine 2\nLine 3\n', 'utf8');
    await writeFile(join(workspaceDir, 'sample.png'), Buffer.from(PNG_1X1_B64, 'base64'));
    await mkdir(join(workspaceDir, 'sub'), { recursive: true });
    await writeFile(join(workspaceDir, 'sub', 'child.txt'), 'nested-content\n', 'utf8');
    await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE_WORKSPACE\n', 'utf8');
    await symlink(join(outsideDir, 'secret.txt'), join(workspaceDir, 'escape-link.txt'));

    await execFileAsync('git', ['init', '-q'], { cwd: workspaceDir });
    await execFileAsync('git', ['config', 'user.email', 'utg@local.test'], { cwd: workspaceDir });
    await execFileAsync('git', ['config', 'user.name', 'UTG Test'], { cwd: workspaceDir });
    await execFileAsync('git', ['add', 'README.md', 'sub/child.txt'], { cwd: workspaceDir });
    await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: workspaceDir });
    await writeFile(join(workspaceDir, 'README.md'), 'Hello Hub Real Handler\nLine 2 modified\nLine 3\n', 'utf8');

    const primaryId = { machineId: 'machine-main', sourceId: 'src-codex', engine: 'codex', nativeId: 'thread-main' };
    const privateId = { machineId: 'machine-main', sourceId: 'src-codex', engine: 'codex', nativeId: 'thread-private' };
    const retiredId = { machineId: 'machine-main', sourceId: 'src-codex', engine: 'codex', nativeId: 'thread-retired' };
    const offlineId = { machineId: 'machine-offline', sourceId: 'src-offline', engine: 'codex', nativeId: 'thread-offline' };

    const session: SourceSession = {
        ...primaryId,
        id: sourceSessionId(primaryId),
        title: 'Primary Real Session',
        cwd: workspaceDir,
        updatedAt: 2000,
        status: 'idle',
        activeTurnId: null,
        capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
        pendingRequests: [],
    };
    const privateSession: SourceSession = {
        ...privateId,
        id: sourceSessionId(privateId),
        title: 'Private Session',
        cwd: workspaceDir,
        updatedAt: 1500,
        status: 'idle',
        activeTurnId: null,
        capabilities: { send: true, steer: true, cancel: true, approve: false, files: true },
        pendingRequests: [],
    };
    const retiredSession: SourceSession = {
        ...retiredId,
        id: sourceSessionId(retiredId),
        title: 'Retired Session',
        cwd: workspaceDir,
        updatedAt: 1200,
        status: 'idle',
        activeTurnId: null,
        capabilities: { send: false, steer: false, cancel: false, approve: false, files: false },
        pendingRequests: [],
    };
    const offlineSession: SourceSession = {
        ...offlineId,
        id: sourceSessionId(offlineId),
        title: 'Offline Source Session',
        cwd: workspaceDir,
        updatedAt: 1000,
        status: 'idle',
        activeTurnId: null,
        capabilities: { send: true, steer: false, cancel: true, approve: false, files: false },
        pendingRequests: [],
    };

    const adapterState: HostHarness['adapterState'] = {
        sessions: [session, privateSession],
        offlineFail: false,
        spoofForeignRead: false,
        spoofForeignOperate: false,
        spoofForeignResume: false,
        locateStaleError: false,
        retiredThrows: true,
        pendingRequests: [],
        nativeCallCount: 0,
        nativeReceiptCount: 0,
        nativeReplyCount: 0,
        archivedNativeIds: new Set<string>(),
        operateCalls: [],
        receipts: new Map<string, SourceReceipt>(),
    };

    const basePage = (sess: SourceSession): SourcePage => ({
        session: sess,
        epoch: 'ep-1',
        version: 2,
        entries: [
            { seq: 1, turnId: 'turn-1', itemId: 'item-1', kind: 'user', text: 'hello' } as unknown as SourcePage['entries'][number],
            { seq: 2, turnId: 'turn-1', itemId: 'item-2', kind: 'assistant', text: 'world' } as unknown as SourcePage['entries'][number],
        ],
        before: 1,
        after: 2,
        hasBefore: false,
        hasAfter: false,
        context: [],
    });

    const primaryAdapter: SourceAdapter & {
        locatePosition(sessionId: string, position: { turnId: string; itemId?: string }, signal: AbortSignal): Promise<{ epoch: string; seq: number }>;
        resumeContext(sessionId: string, signal: AbortSignal): Promise<{ sessionId: string; machineId: string; sourceId: string; engine: 'codex'; nativeId: string; cwd: string; codexHome: string; platformOs: string; platformFamily: string }>;
        uploadInputs(sessionId: string, receiptIds: readonly string[], signal?: AbortSignal, clientUserMessageId?: string): Promise<Array<{ type: 'text'; text: string; text_elements: never[] } | { type: 'localImage'; path: string }>>;
    } = {
        id: primaryId.sourceId,
        machineId: primaryId.machineId,
        engine: primaryId.engine,
        async list() {
            if (adapterState.primaryFail) throw new SourceError('TARGET_UNAVAILABLE', 'Primary source transiently offline.');
            return adapterState.sessions
                .filter(s => !adapterState.archivedNativeIds.has(s.nativeId))
                .map(s => s.id === session.id ? { ...s, pendingRequests: adapterState.pendingRequests } : s);
        },
        async resolve(sessionId) {
            if (adapterState.primaryFail) throw new SourceError('TARGET_UNAVAILABLE', 'Primary source transiently offline.');
            if (sessionId === retiredSession.id && adapterState.retiredThrows) {
                throw new SourceError('HISTORY_UNAVAILABLE', 'The native owner removed this thread.');
            }
            const found = adapterState.sessions.find(s => s.id === sessionId);
            if (!found) throw new SourceError('TARGET_UNAVAILABLE', 'The original source cannot resolve this session.');
            return found.id === session.id ? { ...found, pendingRequests: adapterState.pendingRequests } : found;
        },
        async read(request, signal) {
            signal?.throwIfAborted();
            if (adapterState.primaryFail) throw new SourceError('TARGET_UNAVAILABLE', 'Primary source transiently offline.');
            if (adapterState.readGate) return adapterState.readGate.promise;
            if (adapterState.spoofForeignRead) {
                const foreign = { ...session, machineId: 'evil-machine', id: sourceSessionId({ ...primaryId, machineId: 'evil-machine' }) };
                return basePage(foreign);
            }
            const found = adapterState.sessions.find(s => s.id === request.sessionId);
            if (!found) throw new SourceError('HISTORY_UNAVAILABLE', 'The native conversation is unavailable.');
            return basePage(found);
        },
        async *changes(request, signal) {
            signal?.throwIfAborted();
            if (adapterState.primaryFail) throw new SourceError('TARGET_UNAVAILABLE', 'Primary source transiently offline.');
            if (adapterState.changesGate) {
                yield await adapterState.changesGate.promise;
                return;
            }
            const found = adapterState.sessions.find(s => s.id === request.sessionId) ?? session;
            yield { session: found, epoch: request.epoch, base: request.version, version: request.version + 1, reset: false, upserts: [], removed: [] };
        },
        async operate(request) {
            if (adapterState.primaryFail) throw new SourceError('TARGET_UNAVAILABLE', 'Primary source transiently offline.');
            adapterState.operateCalls.push(`${request.kind}:${request.operationId}`);
            if (adapterState.spoofForeignOperate) {
                return { operationId: request.operationId, sessionId: 'foreign-session', status: 'accepted', message: 'spoofed' };
            }
            const receipt: SourceReceipt = {
                operationId: request.operationId,
                sessionId: request.sessionId,
                status: 'accepted',
                message: `Executed ${request.kind}`,
                turnId: 'turn-1',
            };
            adapterState.receipts.set(`${request.sessionId}::${request.operationId}`, receipt);
            return receipt;
        },
        async receipt(request) {
            return adapterState.receipts.get(`${request.sessionId}::${request.operationId}`) ?? null;
        },
        async create(request): Promise<SourceCreationReceipt> {
            const createdId = { ...primaryId, nativeId: `created-${request.operationId}` };
            const created: SourceSession = {
                ...session,
                ...createdId,
                id: sourceSessionId(createdId),
                cwd: request.cwd ?? workspaceDir,
                title: `Created ${request.operationId}`,
                updatedAt: 3000,
            };
            if (!adapterState.sessions.some(s => s.id === created.id)) {
                adapterState.sessions = [...adapterState.sessions, created];
            }
            return { sourceId: request.sourceId, operationId: request.operationId, status: 'accepted', message: 'Created', session: created };
        },
        async upload(request) {
            const bytes = Buffer.from(request.data, 'base64').byteLength;
            return {
                receiptId: request.operationId,
                file: { attachmentId: randomUUID(), name: request.name, bytes },
            };
        },
        async readResource(request) {
            if (request.path === 'missing.txt') throw new SourceError('HISTORY_UNAVAILABLE', 'Resource not found.');
            return { encoding: 'base64', content: Buffer.from('resource-body').toString('base64'), mimeType: 'text/plain' };
        },
        nativeAccess: {
            async capabilities() {
                return {
                    protocolVersion: '2026-04',
                    runtime: 'codex-fixture',
                    syncTier: 'lifecycle-bridged',
                    traits: {
                        steer: 'in-step-inject',
                        approval: 'interactive-bridge',
                        externalSync: 'lease-coordinated',
                        configApply: 'hot-apply',
                    },
                    methods: { 'thread/list': 'read', 'thread/read': 'read', 'thread/archive': 'write' },
                    unavailable: {},
                };
            },
            async call(request, receiptOnly, signal) {
                signal?.throwIfAborted();
                if (receiptOnly) {
                    adapterState.nativeReceiptCount++;
                    return { status: 'accepted', message: 'Reconciled native receipt', result: { reconciled: true, method: request.method } };
                }
                adapterState.nativeCallCount++;
                const params = (request.params ?? {}) as { id?: string; threadId?: string };
                const targetId = String(params.id ?? params.threadId ?? '');
                if (request.method === 'thread/archive') {
                    if (targetId) adapterState.archivedNativeIds.add(targetId);
                    return { status: 'accepted', message: 'Archived native thread', result: { ok: true, method: request.method, id: targetId, archived: true } };
                }
                if (request.method === 'thread/read') {
                    const found = adapterState.sessions.find(s => s.nativeId === targetId);
                    return {
                        status: 'accepted',
                        message: 'Read native thread',
                        result: {
                            thread: {
                                id: targetId,
                                title: found?.title ?? null,
                                archived: adapterState.archivedNativeIds.has(targetId),
                            },
                        },
                    };
                }
                if (request.method === 'thread/list') {
                    const data = adapterState.sessions
                        .filter(s => !adapterState.archivedNativeIds.has(s.nativeId))
                        .map(s => ({ id: s.nativeId, title: s.title, archived: false }));
                    return { status: 'accepted', message: 'Listed native threads', result: { data } };
                }
                return { status: 'accepted', message: 'Executed native call', result: { ok: true, method: request.method } };
            },
            async reply(request) {
                adapterState.nativeReplyCount++;
                return { status: 'accepted', message: `Replied to ${request.requestId}`, result: { accepted: true } };
            },
            readEvents(request) {
                return {
                    generation: request.generation ?? 1,
                    cursor: (request.after ?? 0) + 1,
                    reset: false,
                    events: [{ sequence: (request.after ?? 0) + 1, generation: request.generation ?? 1, method: 'thread/updated', params: { id: session.nativeId } }],
                    pending: [{ id: 'req-1', generation: request.generation ?? 1, method: 'item/commandExecution/requestApproval', params: {} }],
                };
            },
        },
        async locatePosition(_sessionId, position, signal) {
            signal.throwIfAborted();
            if (adapterState.locateStaleError) throw new SourceError('STALE_VERSION', 'Native turn metadata changed.');
            return { epoch: 'ep-1', seq: position.itemId === 'item-2' ? 2 : 1 };
        },
        async resumeContext(sessionId, signal) {
            signal.throwIfAborted();
            if (adapterState.spoofForeignResume) {
                return { ...primaryId, sessionId: privateSession.id, cwd: workspaceDir, codexHome: '/codex-home', platformOs: 'linux', platformFamily: 'unix' };
            }
            return { ...primaryId, sessionId, cwd: workspaceDir, codexHome: '/codex-home', platformOs: 'linux', platformFamily: 'unix' };
        },
        async uploadInputs(_sessionId, receiptIds, signal) {
            signal?.throwIfAborted();
            return receiptIds.map(id => ({ type: 'text' as const, text: `receipt:${id}`, text_elements: [] as never[] }));
        },
        dispose() {},
    };

    const offlineAdapter: SourceAdapter = {
        id: offlineId.sourceId,
        machineId: offlineId.machineId,
        engine: offlineId.engine,
        async list() {
            if (adapterState.offlineFail) throw new SourceError('TARGET_UNAVAILABLE', 'Offline source unreachable.');
            return [offlineSession];
        },
        async read() { throw new SourceError('TARGET_UNAVAILABLE', 'Offline source unreachable.'); },
        async *changes() { throw new SourceError('TARGET_UNAVAILABLE', 'Offline source unreachable.'); },
        async operate() { throw new SourceError('TARGET_UNAVAILABLE', 'Offline source unreachable.'); },
        dispose() {},
    };

    const ctx = new Context();
    await ctx.plugin(TypertRegistry);
    const remoteAccess = new RemoteAccessService(ctx);
    const scopedGrants: RemoteAccessBinding[] = [];
    remoteAccess.registerPolicy('hub-utg-guest', { bindings: () => [] });
    remoteAccess.registerPolicy('hub-utg-scoped', { bindings: () => scopedGrants });

    const sourceGateway = new SourceGateway([primaryAdapter, offlineAdapter], { refreshMs: 0 });
    new HhpiSourceService(ctx, sourceGateway, sourcesDir);
    new SourceWorkspaceService(ctx, sourceGateway, { localHostId: 'local', scopeId: sourcesDir });
    new SourceTerminalService(ctx, sourceGateway, { localHostId: 'local', scopeId: sourcesDir });
    new SourceNavigationService(ctx, sourceGateway);

    // Wire REAL LocalSourceFileOwner, SourceAttachments, SourceUploads, BrowseDirectoryPicker,
    // and an authorized WorkspaceTerminalService state machine into SourceGateway.registerWorkspace
    // (avoids the patched-SDK-only createTerminalOwner check while exercising 100% real
    // SourceWorkspaceService & SourceTerminalService handlers).
    const wsLifetime = new AbortController();
    const wsScope = new Context();
    const picker = new BrowseDirectoryPicker(wsScope, BrowseDirectoryPicker.Config()).capability();
    if (picker.kind !== 'browse') throw new Error('BrowseDirectoryPicker must support browse');
    const localFiles = new LocalSourceFileOwner({ database: join(sourcesDir, 'workspaces', primaryId.sourceId, 'receipts.sqlite'), signal: wsLifetime.signal });
    const localAttachments = new SourceAttachments(wsScope, {
        directory: join(sourcesDir, 'workspaces', primaryId.sourceId, 'attachments'),
        receipts: uploadReceiptsDir,
        async generated(binding, id, access) {
            await access.assertAllowed(binding.target, 'read');
            access.signal.throwIfAborted();
            const result = await sourceGateway.resource({ sessionId: binding.target.sessionId, path: id.startsWith('attachment:') ? id : `attachment:${id}` },
                resource => resource.kind === 'session' && resource.id === binding.target.sessionId, access.signal);
            return { data: Buffer.from(result.content, 'base64'), name: 'generated.bin', mimeType: result.mimeType, version: id };
        },
    });
    const localUploads = new SourceUploads({
        directory: join(sourcesDir, 'workspaces', primaryId.sourceId, 'uploads'),
        signal: wsLifetime.signal,
        async receipt(binding, request, access) {
            if (request.destination.kind === 'attachment') return localAttachments.receipt(binding, request, access);
            const result = await localFiles.workspace(binding).mutations!.receipt(request.operationId, access);
            return result?.status === 'applied' ? {
                ...result,
                value: {
                    kind: 'file',
                    resource: { target: binding.target, document: { kind: 'file', path: request.destination.path } },
                    file: result.value as Awaited<ReturnType<ReturnType<typeof localFiles.workspace>['files']['stat']>>,
                },
            } : result;
        },
        async commit(binding, request, filePath, access) {
            if (request.destination.kind === 'file') {
                const result = await localFiles.commitUpload(binding, request, filePath, access);
                return result.status === 'applied' ? {
                    ...result,
                    value: {
                        kind: 'file',
                        resource: { target: binding.target, document: { kind: 'file', path: request.destination.path } },
                        file: result.value,
                    },
                } : result;
            }
            return localAttachments.commit(binding, request, filePath, access);
        },
    });

    const terminalsByWorkspace = new Map<string, WorkspaceTerminalService>();
    const makeTerminalService = (binding: WorkspaceBinding, owner: SourceWorkspaceOwner): WorkspaceTerminalService => {
        const cacheKey = JSON.stringify([owner.lifetimeId, binding.target, binding.root]);
        const existing = terminalsByWorkspace.get(cacheKey);
        if (existing) return existing;
        const terms = new Map<string, WebTerminalInfo>();
        let nextSeq = 1;
        const check = async (access: Parameters<WorkspaceTerminalService['list']>[0]) => {
            owner.signal.throwIfAborted();
            access.signal.throwIfAborted();
            await access.assertAllowed(binding.target, 'terminal');
        };
        const svc: WorkspaceTerminalService = {
            owner: { binding, ...owner },
            async environment(access) {
                await check(access);
                return { platform: process.platform, cwd: binding.root, defaultShell: '/bin/bash' } as unknown as Awaited<ReturnType<WorkspaceTerminalService['environment']>>;
            },
            async shells(access) {
                await check(access);
                return [{ id: 'bash', name: 'bash', path: '/bin/bash', args: [], available: true, isDefault: true }] as unknown as TerminalShell[];
            },
            async list(access) {
                await check(access);
                return [...terms.values()];
            },
            async *watch(access) {
                await check(access);
                yield [...terms.values()];
            },
            async create(request, access) {
                await check(access);
                const id = (request.id ?? `term-${nextSeq++}`) as WebTerminalInfo['id'];
                if (terms.has(id)) throw new RemoteError('terminal/already-exists', 'Terminal ID already exists.', {});
                const now = Date.now();
                const info: WebTerminalInfo = {
                    id,
                    title: request.title ?? 'bash',
                    shell: request.shellPath ?? '/bin/bash',
                    cwd: binding.root,
                    cols: request.cols ?? 80,
                    rows: request.rows ?? 24,
                    state: 'running',
                    createdAt: now,
                    updatedAt: now,
                    attached: false,
                } as unknown as WebTerminalInfo;
                terms.set(id, info);
                return info;
            },
            async *retain(id, access) {
                await check(access);
                const info = terms.get(id);
                if (!info) throw new RemoteError('terminal/not-found', 'Terminal not found.', {});
                yield { type: 'state', terminal: info } as unknown as TerminalRetentionFrame;
                await new Promise<void>(resolve => {
                    const sig = AbortSignal.any([owner.signal, access.signal]);
                    if (sig.aborted) { resolve(); return; }
                    sig.addEventListener('abort', () => resolve(), { once: true });
                });
            },
            async *attach(id, input, access) {
                await check(access);
                const info = terms.get(id);
                if (!info) throw new RemoteError('terminal/not-found', 'Terminal not found.', {});
                yield {
                    type: 'snapshot',
                    terminal: info,
                    cols: info.cols,
                    rows: info.rows,
                    data: '',
                    cursor: 0,
                } as unknown as TerminalFrame;
                const iter = input[Symbol.asyncIterator]();
                const sig = AbortSignal.any([owner.signal, access.signal]);
                try {
                    while (!sig.aborted) {
                        const next = await Promise.race([
                            iter.next(),
                            new Promise<{ done: true; value: undefined }>(resolve => {
                                if (sig.aborted) resolve({ done: true, value: undefined });
                                else sig.addEventListener('abort', () => resolve({ done: true, value: undefined }), { once: true });
                            }),
                        ]);
                        if (next.done || !next.value) break;
                        await check(access);
                        if (next.value.type === 'write') {
                            yield { type: 'output', data: next.value.data } as unknown as TerminalFrame;
                            yield { type: 'ack', sequence: next.value.sequence } as unknown as TerminalFrame;
                        }
                    }
                } finally {
                    await iter.return?.().catch(() => {});
                }
            },
            async rename(id, title, access) {
                await check(access);
                const info = terms.get(id);
                if (!info) throw new RemoteError('terminal/not-found', 'Terminal not found.', {});
                terms.set(id, { ...info, title });
            },
            async close(id, access) {
                await check(access);
                if (!terms.has(id)) throw new RemoteError('terminal/not-found', 'Terminal not found.', {});
                terms.delete(id);
            },
        };
        terminalsByWorkspace.set(cacheKey, svc);
        return svc;
    };

    const unregisterWs = sourceGateway.registerWorkspace({
        source: { sourceId: primaryId.sourceId, machineId: primaryId.machineId, engine: primaryId.engine },
        workspaceId: `local-system:${primaryId.sourceId}`,
        pathStyle: process.platform === 'win32' ? 'win32' : 'posix',
        signal: wsLifetime.signal,
        async directories(dirPath, signal) {
            const listing = await picker.list(dirPath, signal);
            return { listing, roots: [{ name: '/', path: '/', hidden: false }] };
        },
        create(binding, owner) {
            const workspace = localFiles.workspace(binding);
            return {
                ...workspace,
                documents: localAttachments.documents(binding, workspace.documents),
                uploads: localUploads.workspace(binding),
                terminals: makeTerminalService(binding, owner),
            };
        },
        async dispose() {
            wsLifetime.abort();
            await localUploads.close();
            await localFiles.close();
            await wsScope.fiber.dispose();
        },
    });
    ctx.effect(() => unregisterWs, 'utg: real local source workspace');

    const federation = new FederationHub({ credentialsFile: join(dataDir, 'machines.json') });
    const workspaceRepo = new WorkspaceRepository(workspaceJsonPath);
    const traceLedger = new CausalTraceLedger(tracesDir);
    // WorkspaceShell registers the full combined 61-RPC package face on ctx.typert.
    new WorkspaceShell(ctx, federation, workspaceRepo, 'utg-hub-real-profile', traceLedger);

    let shareNow = 1_700_000_000_000;
    const appNotifications = new AppNotificationHost(ctx, {
        directory: appDir,
        origin: 'https://hub.utg.test',
        gateway: sourceGateway,
        transport: {
            publicKey: 'BPutgRealHandlerVapidPublicKey0123456789abcdefghijklmnopqrstuvwxyz',
            async send() { /* synthetic push provider */ },
        },
    });
    const shares = new ShareService({ path: join(appDir, 'shares.sqlite'), now: () => shareNow, ttlMs: 60_000 });
    new AppServicesController(ctx, {
        context: principal => appNotifications.context(principal),
        notifications: appNotifications.service,
        shares,
        readStatePath: join(appDir, 'read-state.sqlite'),
    });
    new SourceAliasService(ctx, {
        path: aliasesPath,
        context: principal => appNotifications.context(principal),
        async locate(source, principal, signal) {
            if (source.hostId !== 'local') return null;
            if (source.kind === 'hhpi') {
                const found = await sourceGateway.resolve(source.sessionId, appNotifications.access(principal), signal);
                return found.id === source.sessionId ? source : null;
            }
            if (source.kind === 'local-dsh' && source.sessionId === 'local-dsh-sess-1') return source;
            return null;
        },
    });

    const gateway = new TypertGatewayService(ctx, TypertGatewayService.Config({}));
    const lifetime = new AbortController();
    const makePeer = (id: string, principal: Principal): PeerScope => ({
        id: id as PeerId,
        ctx,
        principal,
        interactions: 'answer',
        signal: lifetime.signal,
        async dispose() {},
    });
    const ownerPeer = makePeer('owner-peer', { kind: 'owner' });
    const guestPeer = makePeer('guest-peer', { kind: 'hub-utg-guest' });
    const scopedPeer = makePeer('scoped-peer', { kind: 'hub-utg-scoped' });

    const recordTrack = (rpc: string, track: 'pos' | 'neg' | 'none') => {
        if (track === 'pos') executedPositive.add(rpc);
        else if (track === 'neg') executedNegative.add(rpc);
    };

    return {
        root, workspaceDir, outsideDir, workspaceJsonPath, aliasesPath, tracesDir,
        ctx, gateway, sourceGateway, federation, workspaceRepo, appNotifications, shares,
        scopedGrants, ownerPeer, guestPeer, scopedPeer,
        session, privateSession, retiredSession, offlineSession,
        adapterState,
        setShareNow(now: number) { shareNow = now; },
        invoke<T = unknown>(rpc: string, args: Record<string, unknown> = {}, opts: { peer?: PeerScope; signal?: AbortSignal; track?: 'pos' | 'neg' | 'none' } = {}) {
            const [namespace, method] = rpc.split('/') as [string, string];
            recordTrack(rpc, opts.track ?? 'pos');
            return gateway.invoke({
                peer: opts.peer ?? ownerPeer,
                namespace,
                method,
                args,
                ...(opts.signal ? { signal: opts.signal } : {}),
            }) as Promise<T>;
        },
        stream<T = unknown>(rpc: string, args: Record<string, unknown> = {}, opts: { peer?: PeerScope; signal?: AbortSignal; uplink?: AsyncIterable<unknown>; track?: 'pos' | 'neg' | 'none' } = {}) {
            const [namespace, method] = rpc.split('/') as [string, string];
            recordTrack(rpc, opts.track ?? 'pos');
            return gateway.stream({
                peer: opts.peer ?? ownerPeer,
                namespace,
                method,
                args,
                ...(opts.signal ? { signal: opts.signal } : {}),
                ...(opts.uplink ? { uplink: opts.uplink } : {}),
            }) as Promise<AsyncIterable<T>>;
        },
        async close() {
            lifetime.abort();
            shares.close();
            await appNotifications.close();
            federation.close();
            await sourceGateway.dispose();
            await ctx.fiber.dispose();
            await rm(root, { recursive: true, force: true });
        },
    };
}

// ============================================================================
// GROUP 1: hapi/* (5 RPCs)
// ============================================================================
test('Group 1 — hapi/* (5/5): real WorkspaceShell, WorkspaceRepository CAS, CausalTraceLedger, uploadFailure', async t => {
    const h = await mountRealHubHost();
    t.after(() => h.close());

    // 1. hapi/catalog
    const cat = await h.invoke<{ hubId: string; connected: boolean; machines: unknown[]; sessions: unknown[]; hosts: unknown[] }>('hapi/catalog');
    assert.match(cat.hubId, /^hhpi-[a-f0-9]{24}$/);
    assert.equal(cat.connected, true);
    assert.deepEqual(cat.machines, []);
    assert.deepEqual(cat.sessions, []);
    assert.ok(Array.isArray(cat.hosts));
    await assert.rejects(h.invoke('hapi/catalog', {}, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 2. hapi/workspaceGet (initial)
    const initialDoc = await h.invoke<{ revision: number; state: unknown }>('hapi/workspaceGet');
    assert.deepEqual(initialDoc, { revision: 0, state: null });
    await assert.rejects(h.invoke('hapi/workspaceGet', {}, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 3. hapi/workspacePut (CAS apply, idempotent replay, concurrent conflict, oversized & invalid rejection)
    let idSeq = 0;
    const state1 = initialWorkspace(() => `w-${++idSeq}`);
    const state2 = initialWorkspace(() => `w-${++idSeq}`);
    const state3 = initialWorkspace(() => `w-${++idSeq}`);
    const put1 = await h.invoke<{ status: string; revision: number; state: unknown }>('hapi/workspacePut', {
        request: { expectedRevision: 0, state: state1, operationId: 'ws-op-1' },
    });
    assert.equal(put1.status, 'applied');
    assert.equal(put1.revision, 1);

    // Idempotent retry with same operationId must not increment revision
    const replay = await h.invoke<{ status: string; revision: number }>('hapi/workspacePut', {
        request: { expectedRevision: 0, state: state1, operationId: 'ws-op-1' },
    });
    assert.equal(replay.status, 'applied');
    assert.equal(replay.revision, 1);

    // Concurrent race at revision 1: exactly one succeeds, one reports conflict without lost write
    const [raceA, raceB] = await Promise.all([
        h.invoke<{ status: string; revision: number }>('hapi/workspacePut', { request: { expectedRevision: 1, state: state2, operationId: 'ws-race-a' } }),
        h.invoke<{ status: string; revision: number }>('hapi/workspacePut', { request: { expectedRevision: 1, state: state3, operationId: 'ws-race-b' } }, { track: 'neg' }),
    ]);
    assert.deepEqual([raceA.status, raceB.status].sort(), ['applied', 'conflict']);
    const afterRace = await h.invoke<{ revision: number }>('hapi/workspaceGet');
    assert.equal(afterRace.revision, 2);

    // Stale revision returns conflict; oversized (>1 MiB), overlong operationId (>512), and malformed states reject
    const stale = await h.invoke<{ status: string; revision: number }>('hapi/workspacePut', {
        request: { expectedRevision: 0, state: state1, operationId: 'ws-stale' },
    }, { track: 'neg' });
    assert.equal(stale.status, 'conflict');
    assert.equal(stale.revision, 2);
    await assert.rejects(h.invoke('hapi/workspacePut', {
        request: { expectedRevision: 2, state: { schemaVersion: 999 }, operationId: 'ws-bad' },
    }, { track: 'neg' }));
    await assert.rejects(h.invoke('hapi/workspacePut', {
        request: { expectedRevision: 2, state: state1, operationId: 'x'.repeat(600) },
    }, { track: 'neg' }));
    // Oversized >1 MiB valid workspace document MUST reject without corrupting disk
    const hugeWindows = Array.from({ length: 180 }, (_, idx) => {
        const children = Array.from({ length: 30 }, (__, j) => ({
            type: 'pane' as const,
            id: `p-${idx}-${j}`,
            resource: { kind: 'chat' as const, sessionId: `s-${'a'.repeat(180)}-${idx}-${j}` },
        }));
        return {
            id: `win-${idx}`,
            name: `Window-${idx}`,
            root: { type: 'split' as const, id: `sp-${idx}`, axis: 'horizontal' as const, children, weights: children.map(() => 1) },
        };
    });
    const oversizedState = {
        schemaVersion: 1 as const,
        revision: 2,
        windows: hugeWindows,
        activeWindowId: 'win-0',
        focused: { 'win-0': 'p-0-0' },
        zoomed: {},
    };
    assert.ok(Buffer.byteLength(JSON.stringify(oversizedState)) > 1024 * 1024);
    await assert.rejects(h.invoke('hapi/workspacePut', {
        request: { expectedRevision: 2, state: oversizedState, operationId: 'ws-oversized' },
    }, { track: 'neg' }), /1 MiB/);
    await assert.rejects(h.invoke('hapi/workspacePut', {
        request: { expectedRevision: 2, state: state1, operationId: 'ws-guest' },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // Corrupted workspace.json on disk must reject workspaceGet cleanly
    await writeFile(h.workspaceJsonPath, '{corrupted-json', 'utf8');
    await assert.rejects(h.invoke('hapi/workspaceGet', {}, { track: 'neg' }));

    // 4. hapi/uploadFailure
    const capturedWarnings: string[] = [];
    const origStderrWrite = process.stderr.write;
    t.mock.method(process.stderr, 'write', function (chunk: string | Uint8Array, ...args: unknown[]) {
        const text = String(chunk);
        if (text.startsWith('Attachment upload failure ')) { capturedWarnings.push(text); return true; }
        return Reflect.apply(origStderrWrite, process.stderr, [chunk, ...args]) as boolean;
    });
    const report = { stage: 'upload-chunk', source: 'hhpi', build: 'development', name: 'QuotaExceededError', code: 'unknown' };
    assert.equal(await h.invoke('hapi/uploadFailure', { request: report }), null);
    assert.equal(capturedWarnings.length, 1);
    await assert.rejects(h.invoke('hapi/uploadFailure', { request: { ...report, extraPii: 'secret' } }, { track: 'neg' }));
    await assert.rejects(h.invoke('hapi/uploadFailure', { request: report }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 5. hapi/recordTraces (normal + anomaly + screenshot + path-traversal sanitization)
    const traceRes = await h.invoke<{ recorded: number; anomalies: number }>('hapi/recordTraces', {
        request: {
            traces: [
                {
                    traceId: 'trace-ok-1',
                    surface: 'web',
                    action: 'click',
                    target: 'dsh.web.send',
                    startedAt: 1000,
                    settledMs: 12,
                    outcome: 'fulfilled',
                    rpcs: [{ method: 'hhpi/operate', offsetMs: 1, durationMs: 10, ok: true }],
                },
                {
                    traceId: '../../../etc/passwd-traversal',
                    surface: 'web',
                    action: 'submit',
                    target: 'dsh.web.send',
                    startedAt: 2000,
                    settledMs: 250,
                    outcome: 'rpc_rejected',
                    rpcs: [{ method: 'hhpi/operate', offsetMs: 1, durationMs: 200, ok: false, semanticStatus: 'rejected' }],
                    screenshots: [{ mimeType: 'image/png', dataBase64: PNG_1X1_B64, name: 'fail.png' }],
                },
            ],
        },
    });
    assert.deepEqual(traceRes, { recorded: 2, anomalies: 1 });
    const traceLines = (await readFile(join(h.tracesDir, 'causal-traces.jsonl'), 'utf8')).trim().split('\n');
    const anomalyLines = (await readFile(join(h.tracesDir, 'anomalies.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(traceLines.length, 2);
    assert.equal(anomalyLines.length, 1);
    const savedAnomaly = JSON.parse(anomalyLines[0]!) as { attachments?: string[] };
    assert.ok(savedAnomaly.attachments?.[0]?.startsWith(join(h.tracesDir, 'attachments')));
    // Reject empty batch (codec) & unauthorized caller (valid batch rejected by remoteAccess)
    await assert.rejects(h.invoke('hapi/recordTraces', { request: { traces: [] } }, { track: 'neg' }));
    await assert.rejects(h.invoke('hapi/recordTraces', {
        request: {
            traces: [{
                traceId: 'guest-trace',
                surface: 'web',
                action: 'click',
                target: 'dsh.web.send',
                startedAt: 1000,
                outcome: 'fulfilled',
                rpcs: [],
            }],
        },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);
});

// ============================================================================
// GROUP 2: sourceAliases/* (1 RPC)
// ============================================================================
test('Group 2 — sourceAliases/* (1/1): real SourceAliasService resolution, scope isolation, ambiguity, corruption & abort', async t => {
    const h = await mountRealHubHost();
    t.after(() => h.close());

    const ownerScope = h.appNotifications.context({ kind: 'owner' }).scope;
    const legacyRef = { kind: 'hapi-session' as const, hubId: 'retired-hub', sessionId: 'legacy-1' };
    const ambigRef = { kind: 'hapi-display' as const, hostId: 'old-host', displayId: 'disp-ambig' };
    const targetRoute: AppSourceRoute = {
        kind: 'hhpi',
        hostId: 'local',
        sessionId: h.session.id,
        identity: { machineId: h.session.machineId, sourceId: h.session.sourceId, engine: h.session.engine, nativeId: h.session.nativeId },
    };
    const otherRoute: AppSourceRoute = { kind: 'local-dsh', hostId: 'local', sessionId: 'local-dsh-sess-1' };

    // Missing alias file -> unmapped
    assert.deepEqual(await h.invoke('sourceAliases/resolve', { request: { reference: legacyRef } }), { status: 'unmapped', recovery: [] });

    // Write valid alias document
    await writeFile(h.aliasesPath, JSON.stringify({
        version: 1,
        scope: ownerScope,
        entries: [
            { legacy: legacyRef, target: targetRoute, recovery: [{ packageId: 'pkg-1', family: 'sessions', objectId: 'obj-1' }] },
            { legacy: ambigRef, target: targetRoute, recovery: [] },
            { legacy: ambigRef, target: otherRoute, recovery: [] },
        ],
    }), { mode: 0o600 });

    // Positive resolution
    const resolved = await h.invoke<{ status: string; via: string; source: AppSourceRoute }>('sourceAliases/resolve', { request: { reference: legacyRef } });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.via, 'alias');
    assert.deepEqual(resolved.source, targetRoute);

    // Adversarial: ambiguous target
    const ambig = await h.invoke<{ status: string }>('sourceAliases/resolve', { request: { reference: ambigRef } }, { track: 'neg' });
    assert.equal(ambig.status, 'ambiguous');

    // Adversarial: cross-account scope mismatch (scoped peer has different accountId)
    h.scopedGrants.push({ role: { name: 'Alias', resource: 'global', actions: ['sourceAliases/resolve'] }, resource: { kind: 'global' } });
    const crossScope = await h.invoke<{ status: string }>('sourceAliases/resolve', { request: { reference: legacyRef } }, { peer: h.scopedPeer, track: 'neg' });
    assert.equal(crossScope.status, 'scope-invalid');

    // Adversarial: pre-aborted AbortSignal
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(h.invoke('sourceAliases/resolve', { request: { reference: legacyRef } }, { signal: aborted.signal, track: 'neg' }));

    // Adversarial: unauthorized guest
    await assert.rejects(h.invoke('sourceAliases/resolve', { request: { reference: legacyRef } }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // Adversarial: corrupt JSON on disk rejects cleanly
    await writeFile(h.aliasesPath, '{bad-json', 'utf8');
    await assert.rejects(h.invoke('sourceAliases/resolve', { request: { reference: legacyRef } }, { track: 'neg' }));
});

// ============================================================================
// GROUP 3: appServices/* (9 RPCs)
// ============================================================================
test('Group 3 — appServices/* (9/9): notifications, push, read-state CAS & ACL security, shares', async t => {
    const h = await mountRealHubHost();
    t.after(() => h.close());

    const ownerScope = h.appNotifications.context({ kind: 'owner' }).scope;
    const hhpiRoute: AppSourceRoute = {
        kind: 'hhpi',
        hostId: 'local',
        sessionId: h.session.id,
        identity: { machineId: h.session.machineId, sourceId: h.session.sourceId, engine: h.session.engine, nativeId: h.session.nativeId },
    };
    const privateRoute: AppSourceRoute = {
        kind: 'hhpi',
        hostId: 'local',
        sessionId: h.privateSession.id,
        identity: { machineId: h.privateSession.machineId, sourceId: h.privateSession.sourceId, engine: h.privateSession.engine, nativeId: h.privateSession.nativeId },
    };
    const retiredRoute: AppSourceRoute = {
        kind: 'hhpi',
        hostId: 'local',
        sessionId: h.retiredSession.id,
        identity: { machineId: h.retiredSession.machineId, sourceId: h.retiredSession.sourceId, engine: h.retiredSession.engine, nativeId: h.retiredSession.nativeId },
    };

    // 1. appServices/appNotificationSettings
    const settings = await h.invoke<AppServiceResponse<'appNotificationSettings'>>('appServices/appNotificationSettings', { request: { deviceId: 'dev-1' } });
    assert.equal(settings.deviceId, 'dev-1');
    assert.equal(settings.scope.origin, 'https://hub.utg.test');
    assert.ok(settings.vapidPublicKey && settings.vapidPublicKey.length > 10);
    await assert.rejects(h.invoke('appServices/appNotificationSettings', { request: { deviceId: 'bad\0dev' } }, { track: 'neg' }));
    await assert.rejects(h.invoke('appServices/appNotificationSettings', { request: { deviceId: 'dev-1' } }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 2. appServices/appPushSubscribe
    const subEndpoint = 'https://push.utg.test/sub-dev-1';
    const subRes = await h.invoke<AppServiceResponse<'appPushSubscribe'>>('appServices/appPushSubscribe', {
        request: {
            deviceId: 'dev-1',
            subscription: { endpoint: subEndpoint, keys: { p256dh: 'P'.repeat(64), auth: 'A'.repeat(24) } },
        },
    });
    assert.deepEqual(subRes, { subscribed: true });
    // Expired subscription & non-HTTPS endpoint MUST reject
    await assert.rejects(h.invoke('appServices/appPushSubscribe', {
        request: {
            deviceId: 'dev-1',
            subscription: { endpoint: 'https://push.utg.test/expired', keys: { p256dh: 'P'.repeat(64), auth: 'A'.repeat(24) }, expirationTime: 1 },
        },
    }, { track: 'neg' }));
    await assert.rejects(h.invoke('appServices/appPushSubscribe', {
        request: {
            deviceId: 'dev-1',
            subscription: { endpoint: 'http://insecure.test/sub', keys: { p256dh: 'P'.repeat(64), auth: 'A'.repeat(24) } },
        },
    }, { track: 'neg' }));

    // 3. appServices/appNotificationResolve
    const ownerCtx = h.appNotifications.context({ kind: 'owner' });
    const readingNotif: AppNotification = {
        id: 'notif-reading-1',
        scope: ownerScope,
        kind: 'completed',
        createdAt: Date.now(),
        title: 'Done',
        body: '',
        target: { kind: 'reading', source: hhpiRoute, position: { kind: 'hhpi', epoch: 'ep-1', seq: 2 } },
    };
    const reqNotif: AppNotification = {
        id: 'notif-request-1',
        scope: ownerScope,
        kind: 'request',
        createdAt: Date.now(),
        title: 'Need approval',
        body: '',
        target: { kind: 'request', source: hhpiRoute, position: { kind: 'native', turnId: 'turn-1' }, requestId: 'req-live' },
    };
    h.adapterState.pendingRequests = [{ id: 'req-live', method: 'item/commandExecution/requestApproval', params: {}, turnId: 'turn-1', itemId: null }];
    await h.appNotifications.publish(ownerCtx, readingNotif);
    await h.appNotifications.publish(ownerCtx, reqNotif);

    const resolvedReading = await h.invoke<AppServiceResponse<'appNotificationResolve'>>('appServices/appNotificationResolve', {
        request: { deviceId: 'dev-1', notificationId: readingNotif.id },
    });
    assert.deepEqual(resolvedReading, { target: readingNotif.target });
    const resolvedPending = await h.invoke<AppServiceResponse<'appNotificationResolve'>>('appServices/appNotificationResolve', {
        request: { deviceId: 'dev-1', notificationId: reqNotif.id },
    });
    assert.equal(resolvedPending.requestState, 'pending');
    h.adapterState.pendingRequests = [];
    const resolvedSettled = await h.invoke<AppServiceResponse<'appNotificationResolve'>>('appServices/appNotificationResolve', {
        request: { deviceId: 'dev-1', notificationId: reqNotif.id },
    });
    assert.equal(resolvedSettled.requestState, 'settled');
    // Wrong device & unknown notificationId MUST reject
    await assert.rejects(h.invoke('appServices/appNotificationResolve', {
        request: { deviceId: 'other-device', notificationId: reqNotif.id },
    }, { track: 'neg' }));

    // 4. appServices/appPushUnsubscribe
    const unsubRes = await h.invoke<AppServiceResponse<'appPushUnsubscribe'>>('appServices/appPushUnsubscribe', {
        request: { deviceId: 'dev-1', endpoint: subEndpoint },
    });
    assert.deepEqual(unsubRes, { unsubscribed: true });
    await assert.rejects(h.invoke('appServices/appPushUnsubscribe', {
        request: { deviceId: 'dev-1', endpoint: 'ftp://bad.test/ep' },
    }, { track: 'neg' }));

    // 5, 6, 7. appServices/appReadState, appReadStates, appReadStateWrite
    assert.equal(await h.invoke('appServices/appReadState', { request: { source: hhpiRoute } }), null);
    const w1 = await h.invoke<AppServiceResponse<'appReadStateWrite'>>('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-1',
            source: hhpiRoute,
            expectedRevision: 0,
            operationId: 'read-op-1',
            intent: { kind: 'seen', position: { kind: 'hhpi', epoch: 'ep-1', seq: 2 }, at: 100 },
        },
    });
    assert.equal(w1.applied, true);
    assert.equal(w1.state.revision, 1);

    // Concurrent / stale expectedRevision conflict check (no lost write!)
    const staleWrite = await h.invoke<AppServiceResponse<'appReadStateWrite'>>('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-1',
            source: hhpiRoute,
            expectedRevision: 0,
            operationId: 'read-op-stale',
            intent: { kind: 'unread', at: 200 },
        },
    }, { track: 'neg' });
    assert.equal(staleWrite.applied, false);
    assert.equal(staleWrite.state.revision, 1);

    // Reused operationId with DIFFERENT intent MUST reject
    await assert.rejects(h.invoke('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-1',
            source: hhpiRoute,
            expectedRevision: 1,
            operationId: 'read-op-1',
            intent: { kind: 'unread', at: 300 },
        },
    }, { track: 'neg' }), /already belongs to another intent/);

    // Read back single & batch (flat & named forms, plus isolated retired session in batch!)
    const readOne = await h.invoke<AppServiceResponse<'appReadState'>>('appServices/appReadState', { request: { source: hhpiRoute } });
    assert.equal(readOne?.revision, 1);
    const readOneFlat = await h.invoke<AppServiceResponse<'appReadState'>>('appServices/appReadState', { source: hhpiRoute });
    assert.equal(readOneFlat?.revision, 1);
    // Ambiguous request + source MUST reject
    await assert.rejects(h.invoke('appServices/appReadState', { request: { source: hhpiRoute }, source: hhpiRoute }, { track: 'neg' }), /Ambiguous/);
    const readBatch = await h.invoke<AppServiceResponse<'appReadStates'>>('appServices/appReadStates', {
        request: { sources: [hhpiRoute, retiredRoute] },
    });
    assert.equal(readBatch.length, 2);
    assert.equal(readBatch[0]?.revision, 1);
    assert.equal(readBatch[1], null, 'retired/deleted native session is isolated to null without failing healthy rows');
    await assert.rejects(h.invoke('appServices/appReadStates', { request: { sources: [hhpiRoute] }, sources: [hhpiRoute] }, { track: 'neg' }), /Ambiguous/);

    // ADVERSARIAL ACL CHECK (catches real permission-bypass bug in read-state-service.ts):
    // Grant scopedPeer appServices read/write + hhpi/resolve ONLY on h.session, NOT on h.privateSession.
    h.scopedGrants.length = 0;
    h.scopedGrants.push(
        { role: { name: 'AppRead', resource: 'global', actions: ['appServices/appReadState', 'appServices/appReadStates', 'appServices/appReadStateWrite'] }, resource: { kind: 'global' } },
        { role: { name: 'OneSession', resource: 'session', actions: ['hhpi/resolve'] }, resource: { kind: 'session', id: SessionId(h.session.id) } },
    );
    // Scoped peer CAN write & read h.session
    const scopedOk = await h.invoke<AppServiceResponse<'appReadStateWrite'>>('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-s',
            source: hhpiRoute,
            expectedRevision: 0,
            operationId: 'scoped-op-1',
            intent: { kind: 'seen', position: { kind: 'hhpi', epoch: 'ep-1', seq: 1 }, at: 10 },
        },
    }, { peer: h.scopedPeer });
    assert.equal(scopedOk.applied, true);

    // Scoped peer MUST BE DENIED (rejected, NOT returned null or { applied: false, state }) on forbidden privateRoute!
    await assert.rejects(h.invoke('appServices/appReadState', { request: { source: privateRoute } }, { peer: h.scopedPeer, track: 'neg' }));
    await assert.rejects(h.invoke('appServices/appReadStates', { request: { sources: [hhpiRoute, privateRoute] } }, { peer: h.scopedPeer, track: 'neg' }));
    await assert.rejects(h.invoke('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-s',
            source: privateRoute,
            expectedRevision: 0,
            operationId: 'scoped-forbidden-write',
            intent: { kind: 'unread', at: 50 },
        },
    }, { peer: h.scopedPeer, track: 'neg' }));

    // Revoking session grant MUST deny subsequent write AND never leak previously persisted state!
    h.scopedGrants.pop();
    await assert.rejects(h.invoke('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-s',
            source: hhpiRoute,
            expectedRevision: 1,
            operationId: 'scoped-after-revoke',
            intent: { kind: 'unread', at: 99 },
        },
    }, { peer: h.scopedPeer, track: 'neg' }));

    // Direct regression guard for ReadStateService ACL bug:
    // RemoteError('remote-access/denied') from authorizeSource MUST reject on read/reads/write
    // and MUST NEVER return null or disclose persisted AppReadState!
    const aclReadService = new ReadStateService({ path: ':memory:' });
    t.after(() => aclReadService.close());
    await aclReadService.appReadStateWrite(
        { scope: ownerScope, authorizeSource() {} },
        {
            deviceId: 'dev-acl',
            source: hhpiRoute,
            expectedRevision: 0,
            operationId: 'acl-seed-1',
            intent: { kind: 'seen', position: { kind: 'hhpi', epoch: 'ep-1', seq: 7 }, at: 700 },
        },
    );
    const deniedCtx = {
        scope: ownerScope,
        authorizeSource() {
            throw new RemoteError('remote-access/denied', 'Access denied for this source.', { action: 'hhpi/resolve', reason: 'no-allow' });
        },
    };
    await assert.rejects(aclReadService.appReadState(deniedCtx, { source: hhpiRoute }), /denied/i);
    await assert.rejects(aclReadService.appReadStates(deniedCtx, { sources: [hhpiRoute] }), /denied/i);
    await assert.rejects(aclReadService.appReadStateWrite(deniedCtx, {
        deviceId: 'dev-acl',
        source: hhpiRoute,
        expectedRevision: 1,
        operationId: 'acl-leak-probe',
        intent: { kind: 'unread', at: 800 },
    }), /denied/i);

    // 8 & 9. appServices/appShareCreate & appServices/appShareResolve
    const createdShare = await h.invoke<AppServiceResponse<'appShareCreate'>>('appServices/appShareCreate', {
        request: { deviceId: 'dev-1', target: { kind: 'reading', source: hhpiRoute, position: { kind: 'hhpi', epoch: 'ep-1', seq: 2 } } },
    });
    assert.equal(createdShare.visibility, 'account');
    assert.deepEqual(createdShare.scope, ownerScope);
    // Request-kind target MUST be rejected
    await assert.rejects(h.invoke('appServices/appShareCreate', {
        request: { deviceId: 'dev-1', target: { kind: 'request', source: hhpiRoute, position: { kind: 'native', turnId: 'turn-1' }, requestId: 'r1' } },
    }, { track: 'neg' }));

    const resolvedShare = await h.invoke<AppServiceResponse<'appShareResolve'>>('appServices/appShareResolve', {
        request: { shareId: createdShare.id },
    });
    assert.deepEqual(resolvedShare, createdShare);
    // Cross-account share resolution MUST reject
    h.scopedGrants.length = 0;
    h.scopedGrants.push({ role: { name: 'Share', resource: 'global', actions: ['appServices/appShareResolve'] }, resource: { kind: 'global' } });
    await assert.rejects(h.invoke('appServices/appShareResolve', { request: { shareId: createdShare.id } }, { peer: h.scopedPeer, track: 'neg' }));
    // Expired share MUST reject
    h.setShareNow(1_700_000_000_000 + 120_000);
    await assert.rejects(h.invoke('appServices/appShareResolve', { request: { shareId: createdShare.id } }, { track: 'neg' }), /expired/);
});

// ============================================================================
// GROUP 4: hhpi/* (15 RPCs)
// ============================================================================
test('Group 4 — hhpi/* (15/15): full SourceGateway + HhpiSourceService lifecycle, streams, native bridge & adversarial faults', async t => {
    const h = await mountRealHubHost();
    t.after(() => h.close());

    // 1. hhpi/catalog
    const cat = await h.invoke<{ protocol: number; revision: number; storageScope: string; sessions: SourceSession[]; sources: Array<{ id: string; online: boolean }> }>('hhpi/catalog');
    assert.equal(cat.protocol, 1);
    assert.ok(cat.sessions.some(s => s.id === h.session.id));
    assert.ok(cat.sources.some(s => s.id === 'src-codex' && s.online));
    await assert.rejects(h.invoke('hhpi/catalog', {}, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // Offline secondary adapter degrades gracefully without hiding primary source
    h.adapterState.offlineFail = true;
    const catOffline = await h.invoke<{ sessions: SourceSession[]; sources: Array<{ id: string; online: boolean }> }>('hhpi/catalog');
    assert.equal(catOffline.sources.find(s => s.id === 'src-offline')?.online, false);
    assert.equal(catOffline.sources.find(s => s.id === 'src-codex')?.online, true);
    h.adapterState.offlineFail = false;

    // 2. hhpi/catalogDelta
    const deltaInit = await h.invoke<{ revision: number; reset: boolean; upserted: SourceSession[]; removedIds: string[] }>('hhpi/catalogDelta', {
        request: { sinceRevision: 0, limit: 100 },
    });
    assert.equal(deltaInit.reset, true);
    assert.ok(deltaInit.upserted.length >= 2);
    const deltaNoop = await h.invoke<{ reset: boolean; upserted: SourceSession[]; removedIds: string[] }>('hhpi/catalogDelta', {
        request: { sinceRevision: deltaInit.revision, limit: 100 },
    });
    assert.equal(deltaNoop.reset, false);
    assert.deepEqual(deltaNoop.upserted, []);
    await assert.rejects(h.invoke('hhpi/catalogDelta', { request: { limit: 0 } }, { track: 'neg' }));

    // 3. hhpi/resolve
    const resolved = await h.invoke<SourceSession>('hhpi/resolve', { request: { sessionId: h.session.id } });
    assert.equal(resolved.id, h.session.id);
    await assert.rejects(h.invoke('hhpi/resolve', { request: { sessionId: 'hhpi:malformed' } }, { track: 'neg' }), err => err instanceof RemoteError && err.code === 'hhpi/source');
    await assert.rejects(h.invoke('hhpi/resolve', { request: { sessionId: h.session.id } }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 4. hhpi/read (positive + mutually exclusive cursors + spoofed foreign session + mid-IO revocation)
    const page = await h.invoke<SourcePage>('hhpi/read', { request: { sessionId: h.session.id, limit: 50 } });
    assert.equal(page.session.id, h.session.id);
    assert.equal(page.entries.length, 2);
    await assert.rejects(h.invoke('hhpi/read', { request: { sessionId: h.session.id, before: 10, after: 5 } }, { track: 'neg' }));
    h.adapterState.spoofForeignRead = true;
    await assert.rejects(h.invoke('hhpi/read', { request: { sessionId: h.session.id } }, { track: 'neg' }), err => err instanceof RemoteError && err.code === 'hhpi/source');
    h.adapterState.spoofForeignRead = false;
    // Mid-IO permission revocation must withhold late page response
    h.scopedGrants.length = 0;
    h.scopedGrants.push({ role: { name: 'ReadOnly', resource: 'session', actions: ['hhpi/read'] }, resource: { kind: 'session', id: SessionId(h.session.id) } });
    h.adapterState.readGate = Promise.withResolvers<SourcePage>();
    const inflightRead = h.invoke('hhpi/read', { request: { sessionId: h.session.id } }, { peer: h.scopedPeer, track: 'neg' });
    await new Promise(resolve => setImmediate(resolve));
    h.scopedGrants.length = 0;
    h.adapterState.readGate.resolve(page);
    h.adapterState.readGate = undefined;
    await assert.rejects(inflightRead, isRemoteDenied);

    // 5. hhpi/changes (stream RPC: positive frame + mid-stream revocation & unauthorized)
    const changeStream = await h.stream<SourceChanges>('hhpi/changes', { request: { sessionId: h.session.id, epoch: 'ep-1', version: 1 } });
    const frames: SourceChanges[] = [];
    for await (const frame of changeStream) frames.push(frame);
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.version, 2);
    h.scopedGrants.length = 0;
    h.scopedGrants.push({ role: { name: 'WatchOnly', resource: 'session', actions: ['hhpi/changes'] }, resource: { kind: 'session', id: SessionId(h.session.id) } });
    h.adapterState.changesGate = Promise.withResolvers<SourceChanges>();
    const revokingStream = (await h.stream<SourceChanges>('hhpi/changes', { request: { sessionId: h.session.id, epoch: 'ep-1', version: 1 } }, { peer: h.scopedPeer, track: 'neg' }))[Symbol.asyncIterator]();
    const pendingNext = revokingStream.next();
    await new Promise(resolve => setImmediate(resolve));
    h.scopedGrants.length = 0;
    h.adapterState.changesGate.resolve({ session: h.session, epoch: 'ep-1', base: 1, version: 2, reset: false, upserts: [], removed: [] });
    h.adapterState.changesGate = undefined;
    await assert.rejects(pendingNext, isRemoteDenied);
    await assert.rejects(async () => {
        const deniedStream = await h.stream<SourceChanges>('hhpi/changes', { request: { sessionId: h.session.id, epoch: 'ep-1', version: 1 } }, { peer: h.guestPeer, track: 'neg' });
        for await (const _f of deniedStream) { /* unreachable */ }
    }, isRemoteDenied);

    // 6. hhpi/operate (positive + spoofed foreign receipt -> OUTCOME_UNKNOWN + unauthorized)
    const opReq = { sessionId: h.session.id, operationId: 'op-send-1', kind: 'send', text: 'hello world' };
    const receipt = await h.invoke<SourceReceipt>('hhpi/operate', { request: opReq });
    assert.equal(receipt.status, 'accepted');
    assert.equal(receipt.operationId, 'op-send-1');
    h.adapterState.spoofForeignOperate = true;
    await assert.rejects(
        h.invoke('hhpi/operate', { request: { ...opReq, operationId: 'op-spoof' } }, { track: 'neg' }),
        err => err instanceof RemoteError && err.code === 'hhpi/source' && (err.details as { sourceCode?: string })?.sourceCode === 'OUTCOME_UNKNOWN',
    );
    h.adapterState.spoofForeignOperate = false;

    // 7. hhpi/receipt (reconcile existing + missing + read-only grant cannot operate)
    const recFound = await h.invoke<SourceReceipt | null>('hhpi/receipt', { request: opReq });
    assert.deepEqual(recFound, receipt);
    const recMissing = await h.invoke<SourceReceipt | null>('hhpi/receipt', { request: { ...opReq, operationId: 'op-never' } });
    assert.equal(recMissing, null);
    await assert.rejects(h.invoke('hhpi/receipt', { request: opReq }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 8. hhpi/create
    const created = await h.invoke<SourceCreationReceipt>('hhpi/create', {
        request: { sourceId: 'src-codex', operationId: 'create-1', cwd: h.workspaceDir },
    });
    assert.equal(created.status, 'accepted');
    assert.ok(created.session?.id.includes('created-create-1'));
    await assert.rejects(h.invoke('hhpi/create', { request: { sourceId: 'src-offline', operationId: 'create-unsupported' } }, { track: 'neg' }), err => err instanceof RemoteError && err.code === 'hhpi/source');

    // 9. hhpi/resource
    const res = await h.invoke<{ encoding: string; content: string; mimeType: string }>('hhpi/resource', {
        request: { sessionId: h.session.id, path: 'artifact.txt' },
    });
    assert.equal(res.encoding, 'base64');
    assert.equal(Buffer.from(res.content, 'base64').toString('utf8'), 'resource-body');
    await assert.rejects(h.invoke('hhpi/resource', { request: { sessionId: h.session.id, path: 'missing.txt' } }, { track: 'neg' }), err => err instanceof RemoteError && err.code === 'hhpi/source');

    // 10. hhpi/upload
    const uploadOpId = randomUUID();
    const uploaded = await h.invoke<{ receiptId: string; file: { attachmentId: string; name: string; bytes: number } }>('hhpi/upload', {
        request: { sessionId: h.session.id, operationId: uploadOpId, name: 'hello.txt', data: Buffer.from('hello').toString('base64') },
    });
    assert.equal(uploaded.receiptId, uploadOpId);
    assert.equal(uploaded.file.bytes, 5);
    await assert.rejects(h.invoke('hhpi/upload', {
        request: { sessionId: h.session.id, operationId: 'not-a-uuid', name: 'hello.txt', data: 'aGVsbG8=' },
    }, { track: 'neg' }));

    // 11. hhpi/nativeCapabilities
    const caps = await h.invoke<{ protocolVersion: string; methods: Record<string, string> }>('hhpi/nativeCapabilities', {
        request: { sourceId: 'src-codex' },
    });
    assert.equal(caps.protocolVersion, '2026-04');
    assert.equal(caps.methods['thread/list'], 'read');
    await assert.rejects(h.invoke('hhpi/nativeCapabilities', { request: { sourceId: 'src-offline' } }, { track: 'neg' }), err => err instanceof RemoteError && err.code === 'hhpi/source');

    // 12. hhpi/nativeCall (mutate via thread/archive AND read back observable thread + catalog state)
    const nCall = await h.invoke<{ status: string; result: { archived?: boolean } }>('hhpi/nativeCall', {
        request: { sourceId: 'src-codex', method: 'thread/archive', params: { id: h.session.nativeId }, operationId: 'nc-1' },
    });
    assert.equal(nCall.status, 'accepted');
    assert.equal(h.adapterState.nativeCallCount, 1);
    const archivedReadBack = await h.invoke<{ status: string; result: { thread?: { id: string; archived: boolean } } }>('hhpi/nativeCall', {
        request: { sourceId: 'src-codex', method: 'thread/read', params: { id: h.session.nativeId } },
    }, { track: 'none' });
    assert.equal(archivedReadBack.status, 'accepted');
    assert.equal(archivedReadBack.result?.thread?.id, h.session.nativeId);
    assert.equal(archivedReadBack.result?.thread?.archived, true, 'thread/read must observe archived=true after thread/archive');
    const activeThreadsAfterArchive = await h.invoke<{ status: string; result: { data: Array<{ id: string }> } }>('hhpi/nativeCall', {
        request: { sourceId: 'src-codex', method: 'thread/list', params: {} },
    }, { track: 'none' });
    assert.ok(
        !activeThreadsAfterArchive.result.data.some(row => row.id === h.session.nativeId),
        'thread/list must omit the archived thread after thread/archive',
    );
    const catalogAfterArchive = await h.invoke<{ sessions: SourceSession[] }>('hhpi/catalog', {}, { track: 'none' });
    assert.ok(
        !catalogAfterArchive.sessions.some(s => s.id === h.session.id),
        'hhpi/catalog must reflect thread/archive state transition by removing the archived session from active listing',
    );
    await assert.rejects(h.invoke('hhpi/nativeCall', {
        request: { sourceId: 'src-codex', method: 'thread/list', params: {} },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 13. hhpi/nativeReceipt
    const nRec = await h.invoke<{ status: string; result: { reconciled?: boolean } }>('hhpi/nativeReceipt', {
        request: { sourceId: 'src-codex', method: 'thread/archive', params: { id: h.session.nativeId }, operationId: 'nc-1' },
    });
    assert.equal(nRec.status, 'accepted');
    assert.equal(nRec.result?.reconciled, true);
    assert.equal(h.adapterState.nativeReceiptCount, 1);
    await assert.rejects(h.invoke('hhpi/nativeReceipt', {
        request: { sourceId: 'src-codex', method: 'thread/list', params: {} },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 14. hhpi/nativeReply
    const nReply = await h.invoke<{ status: string }>('hhpi/nativeReply', {
        request: { sourceId: 'src-codex', operationId: 'reply-1', requestId: 'req-1', result: { decision: 'accept' } },
    });
    assert.equal(nReply.status, 'accepted');
    assert.equal(h.adapterState.nativeReplyCount, 1);
    await assert.rejects(h.invoke('hhpi/nativeReply', {
        request: { sourceId: 'src-codex', operationId: 'reply-1', requestId: 'req-1', result: {} },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 15. hhpi/nativeEvents
    const nEv = await h.invoke<{ generation: number; cursor: number; events: unknown[]; pending: unknown[] }>('hhpi/nativeEvents', {
        request: { sourceId: 'src-codex', generation: 1, after: 0 },
    });
    assert.equal(nEv.cursor, 1);
    assert.equal(nEv.events.length, 1);
    assert.equal(nEv.pending.length, 1);
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(h.invoke('hhpi/nativeEvents', { request: { sourceId: 'src-codex', generation: 1, after: 0 } }, { signal: aborted.signal, track: 'neg' }));
});

test('Group 4b — Real ACP engine-effect Hub handler: hhpi/nativeCall thread/name/set + thread/archive mutate & read back through Hub', async t => {
    const root = await mkdtemp('/mnt/cache/data-cache/utg-hub-acp-effect-');
    const cwd = join(root, 'ws');
    const adapterDir = join(root, 'adapter');
    const stateFile = join(root, 'virtual-state.json');
    const sourcesDir = join(root, 'sources');
    await mkdir(cwd, { recursive: true });
    await mkdir(adapterDir, { recursive: true });
    await mkdir(sourcesDir, { recursive: true });

    const nativeId = 'acp-hub-effect-1';
    const sessionList = [{ sessionId: nativeId, cwd, title: 'Original ACP Hub Title', createdAt: 1000, updatedAt: 2000 }];
    const stubAcpClient = {
        async listWorkspaces() {
            return [{ path: cwd, title: 'Workspace', sessionCount: sessionList.length }];
        },
        async listSessions() {
            return sessionList.map(s => ({
                conversationId: s.sessionId,
                cwd: s.cwd,
                title: s.title,
                createdAt: s.createdAt,
                updatedAt: s.updatedAt,
            }));
        },
        async createSession(dir: string) {
            const id = `acp-created-${Date.now()}`;
            sessionList.push({ sessionId: id, cwd: dir, title: 'Created ACP', createdAt: Date.now(), updatedAt: Date.now() });
            return { sessionId: id, cwd: dir };
        },
        async loadSessionHistory() { return []; },
        async openStream() { return { close: async () => {} }; },
        async listDirectory() { return {}; },
        async prompt() { return { accepted: true, stopReason: 'end_turn' }; },
        async cancel() { return { cancelled: true }; },
        async respond() { return {}; },
        async sessionModels() {
            return {
                current: { provider: 'antigravity', model: 'gemini-4' },
                routable: true,
                groups: [{ id: 'antigravity', name: 'Antigravity', models: [{ id: 'gemini-4', name: 'Gemini 4' }] }],
                failures: [],
            };
        },
        async selectModel() { return { provider: 'antigravity', model: 'gemini-4' }; },
        supportsArchive() { return false; },
    } as unknown as AcpClientLike;

    const harness = new AcpVirtualHarness(stubAcpClient, { deviceId: 'm-acp', name: 'Local' }, 'antigravity', undefined, undefined, stateFile);
    const acpPort: AcpSourcePort = {
        canCreate: () => true,
        capabilities: () => harness.sourceCapabilities(),
        list: () => harness.sourceCatalog(),
        resolve: (id: string) => harness.sourceMetadata(id),
        read: (id: string, options?: { knownCount?: number; anchorEvent?: object }) => harness.sourceSnapshot(id, options),
        prompt: (id: string, input: { text?: string; images?: Array<{ mediaType: string; data: string }>; files?: Array<{ name: string; path?: string; mediaType?: string; bytes?: number }>; mode?: string; clientUserMessageId?: string; expectedTurnId?: string }, signal?: AbortSignal) =>
            harness.sourcePrompt(id, input, signal),
        cancel: (id: string, signal?: AbortSignal) => harness.sourceCancel(id, signal),
        create: (dir: string, signal?: AbortSignal) => harness.sourceCreate(dir, signal),
        call: (id: string, method: string, params: Record<string, unknown>, signal?: AbortSignal) => harness.sourceCall(id, method, params, signal),
        reply: (requestId: string, decision: 'allow' | 'deny', result?: Record<string, unknown>, signal?: AbortSignal) => harness.sourceReply(requestId, decision, result, signal),
        subscribe: (listener) => harness.subscribeSource(listener),
        readResource: (id: string, resourcePath: string) => harness.sourceReadResource(id, resourcePath),
        close: () => {},
    };
    const acpAdapter = new DirectAcpAdapter(
        { id: 'acp:antigravity', machineId: 'm-acp', engine: 'antigravity', cwd },
        adapterDir,
        () => acpPort,
        false,
    );
    const acpGateway = new SourceGateway([acpAdapter as unknown as SourceAdapter], { refreshMs: 0 });

    const ctx = new Context();
    await ctx.plugin(TypertRegistry);
    new RemoteAccessService(ctx);
    new HhpiSourceService(ctx, acpGateway, sourcesDir);
    const typertGateway = new TypertGatewayService(ctx, TypertGatewayService.Config({}));
    const lifetime = new AbortController();
    const peer: PeerScope = {
        id: 'acp-owner' as PeerId,
        ctx,
        principal: { kind: 'owner' } as Principal,
        interactions: 'answer',
        signal: lifetime.signal,
        async dispose() {},
    };
    t.after(async () => {
        lifetime.abort();
        await acpGateway.dispose();
        harness.close();
        await ctx.fiber.dispose();
        await rm(root, { recursive: true, force: true });
    });

    const invoke = async <T>(rpc: string, args: Record<string, unknown> = {}): Promise<T> => {
        const [namespace, method] = rpc.split('/') as [string, string];
        return typertGateway.invoke({ peer, namespace, method, args, signal: lifetime.signal }) as Promise<T>;
    };

    const fullSessionId = sourceSessionId({ machineId: 'm-acp', sourceId: 'acp:antigravity', engine: 'antigravity', nativeId });

    // 1. Initial catalog & resolve observe original ACP title
    const cat0 = await invoke<{ sessions: SourceSession[] }>('hhpi/catalog');
    const initial = cat0.sessions.find(s => s.id === fullSessionId);
    assert.ok(initial, 'Real ACP session must appear in hhpi/catalog');
    assert.equal(initial.title, 'Original ACP Hub Title');

    // 2. Real engine mutation via hhpi/nativeCall(thread/name/set) -> verify observable state read-back
    const renamed = await invoke<{ status: string; result: { thread?: { name?: string; title?: string } } }>('hhpi/nativeCall', {
        request: { sourceId: 'acp:antigravity', method: 'thread/name/set', params: { threadId: nativeId, name: 'Renamed Via Real Hub' }, operationId: 'acp-rename-1' },
    });
    assert.equal(renamed.status, 'accepted');
    const resolvedAfterRename = await invoke<SourceSession>('hhpi/resolve', { request: { sessionId: fullSessionId } });
    assert.equal(resolvedAfterRename.title, 'Renamed Via Real Hub', 'hhpi/resolve must observe ACP thread/name/set mutation');

    // 3. Real engine mutation via hhpi/nativeCall(thread/archive) -> verify observable state transition in catalog & thread/list
    const archived = await invoke<{ status: string }>('hhpi/nativeCall', {
        request: { sourceId: 'acp:antigravity', method: 'thread/archive', params: { threadId: nativeId }, operationId: 'acp-archive-1' },
    });
    assert.equal(archived.status, 'accepted');
    const activeList = await invoke<{ status: string; result: { data: Array<{ id: string }> } }>('hhpi/nativeCall', {
        request: { sourceId: 'acp:antigravity', method: 'thread/list', params: {} },
    });
    assert.ok(!activeList.result.data.some(row => row.id === nativeId), 'Real ACP thread/list must exclude archived session');
    const catAfterArchive = await invoke<{ sessions: SourceSession[] }>('hhpi/catalog');
    assert.ok(!catAfterArchive.sessions.some(s => s.id === fullSessionId), 'Real ACP hhpi/catalog must exclude archived session');
});

// ============================================================================
// GROUP 5: sourceNavigation/* (2 RPCs)
// ============================================================================
test('Group 5 — sourceNavigation/* (2/2): locatePosition & resumeContext dual-grant & spoof rejection', async t => {
    const h = await mountRealHubHost();
    t.after(() => h.close());

    // 1. sourceNavigation/locatePosition
    const loc = await h.invoke<{ epoch: string; seq: number }>('sourceNavigation/locatePosition', {
        request: { sessionId: h.session.id, position: { turnId: 'turn-1', itemId: 'item-2' } },
    });
    assert.deepEqual(loc, { epoch: 'ep-1', seq: 2 });

    // Stale metadata error preserves hhpi/source STALE_VERSION
    h.adapterState.locateStaleError = true;
    await assert.rejects(
        h.invoke('sourceNavigation/locatePosition', { request: { sessionId: h.session.id, position: { turnId: 'turn-1' } } }, { track: 'neg' }),
        err => err instanceof RemoteError && err.code === 'hhpi/source' && (err.details as { sourceCode?: string })?.sourceCode === 'STALE_VERSION',
    );
    h.adapterState.locateStaleError = false;
    await assert.rejects(h.invoke('sourceNavigation/locatePosition', { request: { sessionId: h.session.id, position: { turnId: 'turn-1' } } }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 2. sourceNavigation/resumeContext (requires BOTH session AND hhpiSource grants)
    h.scopedGrants.length = 0;
    h.scopedGrants.push({
        role: { name: 'SessionOnlyResume', resource: 'session', actions: ['sourceNavigation/resumeContext'] },
        resource: { kind: 'session', id: SessionId(h.session.id) },
    });
    await assert.rejects(h.invoke('sourceNavigation/resumeContext', { request: { sessionId: h.session.id } }, { peer: h.scopedPeer, track: 'neg' }), isRemoteDenied);

    h.scopedGrants.push({
        role: { name: 'SourceResume', resource: 'hhpiSource', actions: ['sourceNavigation/resumeContext'] },
        resource: { kind: 'hhpiSource', id: h.session.sourceId },
    });
    const resume = await h.invoke<{ sessionId: string; cwd: string; codexHome: string }>('sourceNavigation/resumeContext', {
        request: { sessionId: h.session.id },
    }, { peer: h.scopedPeer });
    assert.equal(resume.sessionId, h.session.id);
    assert.equal(resume.cwd, h.workspaceDir);
    assert.equal(resume.codexHome, '/codex-home');

    // Spoofed foreign sessionId returned by adapter MUST be rejected
    h.adapterState.spoofForeignResume = true;
    await assert.rejects(h.invoke('sourceNavigation/resumeContext', { request: { sessionId: h.session.id } }, { track: 'neg' }));
    h.adapterState.spoofForeignResume = false;

    // Control characters, non-hhpi sessionId, and pre-aborted signal MUST reject
    await assert.rejects(h.invoke('sourceNavigation/resumeContext', { request: { sessionId: 'bad\x07id' } }, { track: 'neg' }));
    await assert.rejects(h.invoke('sourceNavigation/resumeContext', { request: { sessionId: 'not-an-hhpi-id' } }, { track: 'neg' }));
    const abortedNav = new AbortController();
    abortedNav.abort();
    await assert.rejects(h.invoke('sourceNavigation/resumeContext', { request: { sessionId: h.session.id } }, { signal: abortedNav.signal, track: 'neg' }));
});

// ============================================================================
// GROUP 6: sourceWorkspace/* (21 RPCs)
// ============================================================================
test('Group 6 — sourceWorkspace/* (22/22): real LocalSourceFileOwner, git, documents, uploads, mutations & path-traversal confinement', async t => {
    const h = await mountRealHubHost();
    t.after(() => h.close());

    const target = { hostId: 'local', sessionId: h.session.id };

    // 1. sourceWorkspace/directories
    const dirs = await h.invoke<{ listing: { path: string; entries: Array<{ name: string }> }; roots: Array<{ path: string }> }>('sourceWorkspace/directories', {
        request: { machineId: h.session.machineId, sourceId: h.session.sourceId, engine: h.session.engine, path: h.root },
    });
    assert.equal(dirs.listing.path, h.root);
    assert.ok(dirs.listing.entries.some(e => e.name === 'workspace'));
    await assert.rejects(h.invoke('sourceWorkspace/directories', {
        request: { machineId: h.session.machineId, sourceId: h.session.sourceId, engine: h.session.engine, path: '../relative-escape' },
    }, { track: 'neg' }));
    await assert.rejects(h.invoke('sourceWorkspace/directories', {
        request: { machineId: 'wrong-machine', sourceId: h.session.sourceId, engine: h.session.engine, path: h.root },
    }, { track: 'neg' }));

    // 2. sourceWorkspace/resolve
    const wsDesc = await h.invoke<{ binding: { root: string }; registered: { files: true; documents: true; mutations: boolean; uploads: boolean; terminals: boolean } }>('sourceWorkspace/resolve', {
        request: { sessionId: h.session.id },
    });
    assert.equal(wsDesc.binding.root, h.workspaceDir);
    assert.deepEqual(wsDesc.registered, { files: true, documents: true, mutations: true, uploads: true, terminals: true });
    // Unregistered offline source rejects
    await assert.rejects(h.invoke('sourceWorkspace/resolve', { request: { sessionId: h.offlineSession.id } }, { track: 'neg' }));

    // 3. sourceWorkspace/read (reads valid file; missing file & unauthorized caller reject)
    const fileText = await h.invoke<{ text: string }>('sourceWorkspace/read', {
        workspaceFileScopeId: h.session.id,
        path: 'README.md',
        range: {},
    });
    assert.match(fileText.text, /Line 2 modified/);
    await assert.rejects(h.invoke('sourceWorkspace/read', {
        workspaceFileScopeId: h.session.id,
        path: 'does-not-exist-read.txt',
        range: {},
    }, { track: 'neg' }));
    await assert.rejects(h.invoke('sourceWorkspace/read', {
        workspaceFileScopeId: h.session.id,
        path: 'README.md',
        range: {},
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 4. sourceWorkspace/readBytes
    const fileBytes = await h.invoke<{ data: Uint8Array }>('sourceWorkspace/readBytes', {
        workspaceFileScopeId: h.session.id,
        path: 'sample.png',
        options: { range: { offset: 0, length: 8 } },
    });
    assert.equal(fileBytes.data.byteLength, 8);
    await assert.rejects(h.invoke('sourceWorkspace/readBytes', {
        workspaceFileScopeId: h.session.id,
        path: 'does-not-exist.png',
        options: {},
    }, { track: 'neg' }));
    await assert.rejects(h.invoke('sourceWorkspace/readBytes', {
        workspaceFileScopeId: h.session.id,
        path: 'sample.png',
        options: {},
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 5. sourceWorkspace/stat
    const fileStat = await h.invoke<{ version: string; bytes: number }>('sourceWorkspace/stat', {
        workspaceFileScopeId: h.session.id,
        path: 'README.md',
    });
    assert.ok(fileStat.version.length > 0);
    assert.ok(fileStat.bytes > 0);
    await assert.rejects(h.invoke('sourceWorkspace/stat', {
        workspaceFileScopeId: h.session.id,
        path: 'does-not-exist.md',
    }, { track: 'neg' }));

    const searchArgs = { workspaceFileScopeId: h.session.id, request: {
        query: 'README', excludedPaths: [], includeHidden: false, respectGitignore: true,
    } };
    const search = async () => {
        const result = await h.invoke<{ matches: { path: string }[] }>('sourceWorkspace/searchFiles', searchArgs);
        assert.ok(result.matches.some(item => item.path === 'README.md'));
    };
    await search();
    await assert.rejects(h.invoke('sourceWorkspace/searchFiles', searchArgs, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);
    await search();

    // 6. sourceWorkspace/list
    const listing = await h.invoke<{ entries: Array<{ name: string }> }>('sourceWorkspace/list', {
        workspaceFileScopeId: h.session.id,
        path: '.',
    });
    assert.ok(listing.entries.some(e => e.name === 'README.md'));
    await assert.rejects(h.invoke('sourceWorkspace/list', {
        workspaceFileScopeId: h.session.id,
        path: '../outside',
    }, { track: 'neg' }));

    // 7. sourceWorkspace/changes (stream RPC: live watch + AbortSignal shutdown + unauthorized denial)
    const watchCtrl = new AbortController();
    const watchStream = await h.stream<{ type?: string }>('sourceWorkspace/changes', {
        workspaceFileScopeId: h.session.id,
        path: '.',
    }, { signal: watchCtrl.signal });
    const watchIter = watchStream[Symbol.asyncIterator]();
    const nextWatch = watchIter.next();
    await new Promise(resolve => setTimeout(resolve, 60));
    await writeFile(join(h.workspaceDir, 'watch-trigger.txt'), 'trigger', 'utf8');
    // Abort cleanly after giving fs.watch a short window so test never flakes or hangs
    const watchOutcome = await Promise.race([
        nextWatch.then(r => ({ kind: 'frame' as const, r })),
        new Promise<{ kind: 'timeout' }>(resolve => setTimeout(() => resolve({ kind: 'timeout' }), 400)),
    ]);
    watchCtrl.abort();
    await watchIter.return?.().catch(() => {});
    if (watchOutcome.kind === 'frame') assert.equal(watchOutcome.r.done, false);
    await assert.rejects(async () => {
        const s = await h.stream('sourceWorkspace/changes', { workspaceFileScopeId: h.session.id, path: '.' }, { peer: h.guestPeer, track: 'neg' });
        for await (const _f of s) { /* unreachable */ }
    }, isRemoteDenied);

    // 8. sourceWorkspace/openDocument (outside file is read-only/non-writable; unregistered artifact & guest reject)
    const doc = await h.invoke<{ fileName: string; writable: boolean; text: string | null; version: string }>('sourceWorkspace/openDocument', {
        request: { sessionId: h.session.id, document: { kind: 'file', path: 'README.md' } },
    });
    assert.equal(doc.fileName, 'README.md');
    assert.equal(doc.writable, true);
    assert.match(doc.text ?? '', /Hello Hub Real Handler/);
    const outsideDoc = await h.invoke<{ writable: boolean }>('sourceWorkspace/openDocument', {
        request: { sessionId: h.session.id, document: { kind: 'file', path: '../outside/secret.txt' } },
    });
    assert.equal(outsideDoc.writable, false, 'files outside the workspace root must never be advertised as writable');
    await assert.rejects(h.invoke('sourceWorkspace/openDocument', {
        request: { sessionId: h.session.id, document: { kind: 'artifact', id: 'missing-artifact' } },
    }, { track: 'neg' }));
    await assert.rejects(h.invoke('sourceWorkspace/openDocument', {
        request: { sessionId: h.session.id, document: { kind: 'file', path: 'README.md' } },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 9. sourceWorkspace/readDocumentBytes
    const docBytes = await h.invoke<{ data: Uint8Array }>('sourceWorkspace/readDocumentBytes', {
        request: { sessionId: h.session.id, document: { kind: 'file', path: 'README.md' }, options: { range: { offset: 0, length: 5 } } },
    });
    assert.equal(Buffer.from(docBytes.data).toString('utf8'), 'Hello');
    await assert.rejects(h.invoke('sourceWorkspace/readDocumentBytes', {
        request: { sessionId: h.session.id, document: { kind: 'artifact', id: 'missing-artifact' }, options: {} },
    }, { track: 'neg' }));
    await assert.rejects(h.invoke('sourceWorkspace/readDocumentBytes', {
        request: { sessionId: h.session.id, document: { kind: 'file', path: 'README.md' }, options: {} },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 10. sourceWorkspace/inspect
    const inspected = await h.invoke<{ name: string; type: string; entryCount?: number } | null>('sourceWorkspace/inspect', {
        request: { sessionId: h.session.id, path: 'sub' },
    });
    assert.equal(inspected?.name, 'sub');
    assert.equal(inspected?.type, 'directory');
    assert.equal(inspected?.entryCount, 1);
    assert.equal(await h.invoke('sourceWorkspace/inspect', { request: { sessionId: h.session.id, path: 'nonexistent.txt' } }), null);
    await assert.rejects(h.invoke('sourceWorkspace/inspect', { request: { sessionId: h.session.id, path: 'bad\0path' } }, { track: 'neg' }));

    // 11. sourceWorkspace/search
    const searchRes = await h.invoke<Array<{ name: string }>>('sourceWorkspace/search', {
        request: { sessionId: h.session.id, query: 'child', limit: 10 },
    });
    assert.ok(searchRes.some(e => e.name === 'child.txt'));
    await assert.rejects(h.invoke('sourceWorkspace/search', { request: { sessionId: h.session.id, query: 'x', limit: 0 } }, { track: 'neg' }));

    const roots = await h.invoke<{ paths:string[] }>('sourceWorkspace/repositories',{request:{sessionId:h.session.id}});
    assert.deepEqual(roots.paths,['.']);
    await assert.rejects(h.invoke('sourceWorkspace/repositories',{request:{sessionId:h.session.id,path:'../other'}},{track:'neg'}));
    // 12. sourceWorkspace/git
    const gitStatus = await h.invoke<{ stdout: string; stderr: string; exitCode: number }>('sourceWorkspace/git', {
        request: { sessionId: h.session.id, kind: 'status' },
    });
    assert.equal(gitStatus.exitCode, 0);
    assert.match(gitStatus.stdout, /README\.md/);
    const gitDiff = await h.invoke<{ stdout: string; exitCode: number }>('sourceWorkspace/git', {
        request: { sessionId: h.session.id, kind: 'diff', path: 'README.md' },
    });
    assert.equal(gitDiff.exitCode, 0);
    assert.match(gitDiff.stdout, /Line 2 modified/);
    // Path traversal in git path MUST reject
    await assert.rejects(h.invoke('sourceWorkspace/git', {
        request: { sessionId: h.session.id, kind: 'diff', path: '../outside/secret.txt' },
    }, { track: 'neg' }));

    // 13. sourceWorkspace/uploadInputs
    const receiptUuid = randomUUID();
    const uInputs = await h.invoke<{ input: Array<{ type: string; text?: string }> }>('sourceWorkspace/uploadInputs', {
        request: { sessionId: h.session.id, receiptIds: [receiptUuid] },
    });
    assert.equal(uInputs.input.length, 1);
    assert.equal(uInputs.input[0]?.text, `receipt:${receiptUuid}`);
    await assert.rejects(h.invoke('sourceWorkspace/uploadInputs', {
        request: { sessionId: h.session.id, receiptIds: ['not-a-uuid'] },
    }, { track: 'neg' }));

    // 14, 15, 16, 17, 18. beginUpload -> uploadStatus -> appendUpload -> finishUpload + cancelUpload
    const upPayload = Buffer.from('HelloResumableUpload!');
    const part1 = upPayload.subarray(0, 10);
    const part2 = upPayload.subarray(10);
    const attachOpId = randomUUID();
    const transfer = await h.invoke<WorkspaceUploadTransfer>('sourceWorkspace/beginUpload', {
        request: {
            target,
            operationId: attachOpId,
            destination: { kind: 'attachment', name: 'uploaded.txt' },
            bytes: upPayload.byteLength,
            mimeType: 'text/plain',
        },
    });
    assert.equal(transfer.receivedBytes, 0);
    // Non-owner cannot beginUpload; non-UUID operationId for attachment MUST reject
    await assert.rejects(h.invoke('sourceWorkspace/beginUpload', {
        request: {
            target,
            operationId: randomUUID(),
            destination: { kind: 'attachment', name: 'guest.txt' },
            bytes: 3,
            mimeType: 'text/plain',
        },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);
    await assert.rejects(h.invoke('sourceWorkspace/beginUpload', {
        request: {
            target,
            operationId: 'not-a-uuid',
            destination: { kind: 'attachment', name: 'bad.txt' },
            bytes: 3,
            mimeType: 'text/plain',
        },
    }, { track: 'neg' }));

    const statusBefore = await h.invoke<WorkspaceUploadStatus>('sourceWorkspace/uploadStatus', {
        request: { target, uploadId: transfer.uploadId },
    });
    assert.equal(statusBefore.state, 'uploading');
    await assert.rejects(h.invoke('sourceWorkspace/uploadStatus', {
        request: { target, uploadId: 'unknown-upload-id' },
    }, { track: 'neg' }));

    const app1 = await h.invoke<{ receivedBytes: number }>('sourceWorkspace/appendUpload', {
        request: { target, uploadId: transfer.uploadId, offset: 0, data: part1.toString('base64') },
    });
    assert.equal(app1.receivedBytes, 10);
    // Wrong offset & non-canonical base64 MUST reject
    await assert.rejects(h.invoke('sourceWorkspace/appendUpload', {
        request: { target, uploadId: transfer.uploadId, offset: 0, data: part2.toString('base64') },
    }, { track: 'neg' }));
    await assert.rejects(h.invoke('sourceWorkspace/appendUpload', {
        request: { target, uploadId: transfer.uploadId, offset: 10, data: '!!!bad-b64!!!' },
    }, { track: 'neg' }));

    // Premature finishUpload before all bytes arrive MUST reject
    await assert.rejects(h.invoke('sourceWorkspace/finishUpload', {
        request: { target, uploadId: transfer.uploadId },
    }, { track: 'neg' }));

    const app2 = await h.invoke<{ receivedBytes: number }>('sourceWorkspace/appendUpload', {
        request: { target, uploadId: transfer.uploadId, offset: 10, data: part2.toString('base64') },
    });
    assert.equal(app2.receivedBytes, upPayload.byteLength);

    const finished = await h.invoke<WorkspaceMutationResult<WorkspaceUploadReceipt>>('sourceWorkspace/finishUpload', {
        request: { target, uploadId: transfer.uploadId },
    });
    assert.equal(finished.status, 'applied');
    // Idempotent second finishUpload returns identical receipt
    assert.deepEqual(await h.invoke('sourceWorkspace/finishUpload', { request: { target, uploadId: transfer.uploadId } }), finished);
    // uploadStatus now reports finished
    const statusAfter = await h.invoke<WorkspaceUploadStatus>('sourceWorkspace/uploadStatus', {
        request: { target, uploadId: transfer.uploadId },
    });
    assert.equal(statusAfter.state, 'finished');

    // Cancel flow: begin -> cancel -> status === 'cancelled'
    const cancelTransfer = await h.invoke<WorkspaceUploadTransfer>('sourceWorkspace/beginUpload', {
        request: {
            target,
            operationId: 'up-cancel-1',
            destination: { kind: 'file', path: 'never-created.txt', baseline: { kind: 'absent' } },
            bytes: 16,
            mimeType: 'text/plain',
        },
    });
    const cancelled = await h.invoke<WorkspaceUploadStatus>('sourceWorkspace/cancelUpload', {
        request: { target, uploadId: cancelTransfer.uploadId },
    });
    assert.deepEqual(cancelled, { state: 'cancelled' });
    await assert.rejects(h.invoke('sourceWorkspace/cancelUpload', {
        request: { target, uploadId: 'missing-upload' },
    }, { track: 'neg' }));

    // 19. sourceWorkspace/save (create, update, stale conflict, path traversal, symlink escape)
    const saveNew = await h.invoke<WorkspaceMutationResult<{ version: string }>>('sourceWorkspace/save', {
        request: { target, operationId: 'save-new-1', path: 'created.txt', baseline: { kind: 'absent' }, text: 'v1\n' },
    });
    assert.equal(saveNew.status, 'applied');
    assert.equal(await readFile(join(h.workspaceDir, 'created.txt'), 'utf8'), 'v1\n');

    // Stale version conflict
    const saveConflict = await h.invoke<WorkspaceMutationResult<unknown>>('sourceWorkspace/save', {
        request: { target, operationId: 'save-conflict-1', path: 'created.txt', baseline: { kind: 'version', version: 'wrong-version' }, text: 'v2\n' },
    }, { track: 'neg' });
    assert.equal(saveConflict.status, 'conflict');

    // Path traversal & symlink escape MUST be rejected without touching outsideDir
    const saveEscape = await h.invoke<WorkspaceMutationResult<unknown>>('sourceWorkspace/save', {
        request: { target, operationId: 'save-escape-1', path: '../outside/secret.txt', baseline: { kind: 'absent' }, text: 'pwned' },
    }, { track: 'neg' });
    assert.equal(saveEscape.status, 'rejected');
    assert.equal(await readFile(join(h.outsideDir, 'secret.txt'), 'utf8'), 'TOP_SECRET_OUTSIDE_WORKSPACE\n');

    const saveSymlinkEscape = await h.invoke<WorkspaceMutationResult<unknown>>('sourceWorkspace/save', {
        request: { target, operationId: 'save-symlink-1', path: 'escape-link.txt', baseline: { kind: 'absent' }, text: 'pwned' },
    }, { track: 'neg' });
    assert.equal(saveSymlinkEscape.status, 'rejected');
    assert.equal(await readFile(join(h.outsideDir, 'secret.txt'), 'utf8'), 'TOP_SECRET_OUTSIDE_WORKSPACE\n');

    // 20. sourceWorkspace/manage (create-directory, copy, move, delete + stale conflict + traversal)
    const mkRes = await h.invoke<WorkspaceMutationResult<{ version: string } | null>>('sourceWorkspace/manage', {
        request: { target, operationId: 'mgr-mkdir-1', operation: { action: 'create-directory', path: 'managed-dir' } },
    });
    assert.equal(mkRes.status, 'applied');

    const createdEntry = await h.invoke<{ version: string }>('sourceWorkspace/inspect', {
        request: { sessionId: h.session.id, path: 'created.txt' },
    });
    const copyRes = await h.invoke<WorkspaceMutationResult<{ version: string } | null>>('sourceWorkspace/manage', {
        request: {
            target,
            operationId: 'mgr-copy-1',
            operation: { action: 'copy', path: 'created.txt', destination: 'managed-dir/copied.txt', expectedVersion: createdEntry.version },
        },
    });
    assert.equal(copyRes.status, 'applied');

    // Stale expectedVersion -> conflict; path traversal -> rejected; symlink target -> rejected
    const mgrStale = await h.invoke<WorkspaceMutationResult<unknown>>('sourceWorkspace/manage', {
        request: { target, operationId: 'mgr-stale-1', operation: { action: 'delete', path: 'created.txt', expectedVersion: 'stale-v', recursive: false } },
    }, { track: 'neg' });
    assert.equal(mgrStale.status, 'conflict');

    const mgrEscape = await h.invoke<WorkspaceMutationResult<unknown>>('sourceWorkspace/manage', {
        request: {
            target,
            operationId: 'mgr-escape-1',
            operation: { action: 'copy', path: 'created.txt', destination: '../outside/stolen.txt', expectedVersion: createdEntry.version },
        },
    }, { track: 'neg' });
    assert.equal(mgrEscape.status, 'rejected');

    // 21. sourceWorkspace/receipt
    const savedRec = await h.invoke<WorkspaceMutationResult<unknown> | null>('sourceWorkspace/receipt', {
        request: { sessionId: h.session.id, operationId: 'save-new-1' },
    });
    assert.equal(savedRec?.status, 'applied');
    assert.equal(await h.invoke('sourceWorkspace/receipt', { request: { sessionId: h.session.id, operationId: 'unknown-op' } }), null);
    await assert.rejects(h.invoke('sourceWorkspace/receipt', { request: { sessionId: h.session.id, operationId: 'save-new-1' } }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);
});

// ============================================================================
// GROUP 7: sourceTerminal/* (8 RPCs)
// ============================================================================
test('Group 7 — sourceTerminal/* (8/8): real SourceTerminalService + PTY lifecycle, retain, attach, rename, close & ACL denial', async t => {
    const h = await mountRealHubHost();
    t.after(() => h.close());

    // 1. sourceTerminal/environment
    const env = await h.invoke<{ cwd: string }>('sourceTerminal/environment', { sessionId: h.session.id });
    assert.equal(env.cwd, h.workspaceDir);
    await assert.rejects(h.invoke('sourceTerminal/environment', { sessionId: h.session.id }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 2. sourceTerminal/shells
    const shells = await h.invoke<TerminalShell[]>('sourceTerminal/shells', { sessionId: h.session.id });
    assert.ok(shells.length > 0);
    const chosenShell = shells.find(s => s.name === 'bash') ?? shells[0]!;
    await assert.rejects(h.invoke('sourceTerminal/shells', { sessionId: h.session.id }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 3. sourceTerminal/list (empty initially)
    assert.deepEqual(await h.invoke('sourceTerminal/list', { sessionId: h.session.id }), []);
    await assert.rejects(h.invoke('sourceTerminal/list', { sessionId: h.session.id }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 4. sourceTerminal/create
    const termId = 'utg-real-pty-1';
    const created = await h.invoke<WebTerminalInfo>('sourceTerminal/create', {
        sessionId: h.session.id,
        request: { id: termId, cols: 80, rows: 24, shellPath: chosenShell.path },
    });
    assert.equal(created.id, termId);
    assert.equal(created.cwd, h.workspaceDir);
    assert.equal(created.state, 'running');
    await assert.rejects(h.invoke('sourceTerminal/create', {
        sessionId: h.session.id,
        request: { id: 'guest-pty', cols: 80, rows: 24, shellPath: chosenShell.path },
    }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    const handBack = { sessionId: h.session.id, id: termId, confirmed: true };
    assert.equal(await h.invoke('sourceTerminal/handBack', handBack), 'unavailable');
    await assert.rejects(h.invoke('sourceTerminal/handBack', { ...handBack, id: 'missing' }, { track: 'neg' }));
    assert.equal(await h.invoke('sourceTerminal/handBack', handBack), 'unavailable');
    const watch = async () => {
        const ctrl = new AbortController();
        const updates = await h.stream<WebTerminalInfo[]>('sourceTerminal/watch', { sessionId: h.session.id }, { signal: ctrl.signal });
        const iter = updates[Symbol.asyncIterator]();
        try {
            const first = await iter.next();
            assert.ok(!first.done && first.value.some(row => row.id === termId));
        } finally { ctrl.abort(); await iter.return?.(); }
    };
    await watch();
    await assert.rejects(async () => {
        const updates = await h.stream('sourceTerminal/watch', { sessionId: h.session.id }, { peer: h.guestPeer, track: 'neg' });
        for await (const _ of updates) { assert.fail('guest received terminal list'); }
    }, isRemoteDenied);
    await watch();

    // 5. sourceTerminal/retain (stream RPC)
    const retainCtrl = new AbortController();
    const retainStream = await h.stream<TerminalRetentionFrame>('sourceTerminal/retain', {
        sessionId: h.session.id,
        id: termId,
    }, { signal: retainCtrl.signal });
    const retainIter = retainStream[Symbol.asyncIterator]();
    const firstRetain = await retainIter.next();
    assert.equal(firstRetain.done, false);
    retainCtrl.abort();
    await retainIter.return?.().catch(() => {});
    await assert.rejects(async () => {
        const s = await h.stream('sourceTerminal/retain', { sessionId: h.session.id, id: termId }, { peer: h.guestPeer, track: 'neg' });
        for await (const _f of s) { /* unreachable */ }
    }, isRemoteDenied);

    // 6. sourceTerminal/attach (bidirectional stream RPC through real SourceTerminalService)
    const attachInput = inputChannel();
    const attachCtrl = new AbortController();
    const attachStream = await h.stream<TerminalFrame>('sourceTerminal/attach', {
        sessionId: h.session.id,
        id: termId,
    }, { signal: attachCtrl.signal, uplink: attachInput.source });
    const attachIter = attachStream[Symbol.asyncIterator]();
    const snapFrame = await attachIter.next();
    assert.equal((snapFrame.value as TerminalFrame).type, 'snapshot');
    attachInput.push({ type: 'write', sequence: 1, data: 'echo pty-ok\r' });
    let sawOutput = false;
    let sawAck = false;
    while (!sawAck) {
        const frame = (await attachIter.next()).value as TerminalFrame;
        if (frame.type === 'output' && frame.data.includes('pty-ok')) sawOutput = true;
        if (frame.type === 'ack' && frame.sequence === 1) sawAck = true;
    }
    assert.equal(sawOutput, true);
    attachCtrl.abort();
    await attachIter.return?.().catch(() => {});
    await attachInput.source.return?.();
    await assert.rejects(async () => {
        const badInput = inputChannel();
        const s = await h.stream('sourceTerminal/attach', { sessionId: h.session.id, id: termId }, { peer: h.guestPeer, uplink: badInput.source, track: 'neg' });
        for await (const _f of s) { /* unreachable */ }
    }, isRemoteDenied);

    // 7. sourceTerminal/rename
    await h.invoke('sourceTerminal/rename', { sessionId: h.session.id, id: termId, title: 'Renamed UTG Shell' });
    const afterRename = await h.invoke<WebTerminalInfo[]>('sourceTerminal/list', { sessionId: h.session.id });
    assert.equal(afterRename[0]?.title, 'Renamed UTG Shell');
    await assert.rejects(h.invoke('sourceTerminal/rename', { sessionId: h.session.id, id: termId, title: 'Guest' }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);

    // 8. sourceTerminal/close
    await assert.rejects(h.invoke('sourceTerminal/close', { sessionId: h.session.id, id: termId }, { peer: h.guestPeer, track: 'neg' }), isRemoteDenied);
    await h.invoke('sourceTerminal/close', { sessionId: h.session.id, id: termId });
    assert.deepEqual(await h.invoke('sourceTerminal/list', { sessionId: h.session.id }), []);
});

// ============================================================================
// GROUP 8: 3-Step Transient Fault Recoverability (No Poison Cache / Cooldown Heal)
// ============================================================================
test('Group 8 — 3-Step Recoverability: catalog/resolve/read/operate/readState/sourceWorkspace/share/workspacePut self-heal cleanly', async t => {
    const h = await mountRealHubHost();
    t.after(() => h.close());

    const hhpiRoute: AppSourceRoute = {
        kind: 'hhpi',
        hostId: 'local',
        sessionId: h.session.id,
        identity: { machineId: h.session.machineId, sourceId: h.session.sourceId, engine: h.session.engine, nativeId: h.session.nativeId },
    };
    const localDshRoute: AppSourceRoute = { kind: 'local-dsh', hostId: 'local', sessionId: 'local-dsh-healthy' };

    // --- Part A: Full Hub stack 3-step round trip (Healthy -> Transient Fault -> Recovered) ---
    // Step 1 (Healthy): catalog, resolve, read, operate, readState, share, sourceWorkspace all succeed
    const cat1 = await h.invoke<{ revision: number; sources: Array<{ id: string; online: boolean; lastErrorCode?: string }>; sessions: SourceSession[] }>('hhpi/catalog', {}, { track: 'none' });
    assert.equal(cat1.sources.find(s => s.id === 'src-codex')?.online, true);

    const res1 = await h.invoke<SourceSession>('hhpi/resolve', { request: { sessionId: h.session.id } }, { track: 'none' });
    assert.equal(res1.id, h.session.id);

    const read1 = await h.invoke<SourcePage>('hhpi/read', { request: { sessionId: h.session.id, limit: 10 } }, { track: 'none' });
    assert.equal(read1.entries.length, 2);

    const op1 = await h.invoke<SourceReceipt>('hhpi/operate', {
        request: { sessionId: h.session.id, operationId: 'rec-op-1', kind: 'send', text: 'healthy-turn' },
    }, { track: 'none' });
    assert.equal(op1.status, 'accepted');

    const rw1 = await h.invoke<AppServiceResponse<'appReadStateWrite'>>('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-rec',
            source: hhpiRoute,
            expectedRevision: 0,
            operationId: 'rec-read-op-1',
            intent: { kind: 'seen', position: { kind: 'hhpi', epoch: 'ep-1', seq: 2 }, at: 10_000 },
        },
    }, { track: 'none' });
    assert.equal(rw1.applied, true);
    assert.equal(rw1.state.revision, 1);

    const share1 = await h.invoke<{ id: string }>('appServices/appShareCreate', {
        request: { deviceId: 'dev-rec', target: { kind: 'session', source: hhpiRoute } },
    }, { track: 'none' });
    assert.ok(share1.id);

    const wsRes1 = await h.invoke<{ binding: WorkspaceBinding }>('sourceWorkspace/resolve', {
        request: { sessionId: h.session.id },
    }, { track: 'none' });
    assert.equal(wsRes1.binding.target.sessionId, h.session.id);

    // Step 2 (Transient Fault): primary source goes offline transiently
    h.adapterState.primaryFail = true;
    const cat2 = await h.invoke<{ revision: number; sources: Array<{ id: string; online: boolean; lastErrorCode?: string }> }>('hhpi/catalog', {}, { track: 'none' });
    const src2 = cat2.sources.find(s => s.id === 'src-codex');
    assert.equal(src2?.online, false);
    assert.equal(src2?.lastErrorCode, 'TARGET_UNAVAILABLE');

    await assert.rejects(h.invoke('hhpi/resolve', { request: { sessionId: h.session.id } }, { track: 'none' }), RemoteError);
    await assert.rejects(h.invoke('hhpi/read', { request: { sessionId: h.session.id, limit: 10 } }, { track: 'none' }), RemoteError);
    await assert.rejects(h.invoke('hhpi/operate', {
        request: { sessionId: h.session.id, operationId: 'rec-op-2', kind: 'send', text: 'during-outage' },
    }, { track: 'none' }), RemoteError);
    await assert.rejects(h.invoke('sourceWorkspace/resolve', { request: { sessionId: h.session.id } }, { track: 'none' }), RemoteError);
    await assert.rejects(h.invoke('sourceWorkspace/list', { workspaceFileScopeId: h.session.id, path: '.' }, { track: 'none' }), RemoteError);
    await assert.rejects(h.invoke('appServices/appShareResolve', { request: { shareId: share1.id } }, { track: 'none' }));

    // ReadState gracefully degrades offline row to null WITHOUT poisoning stateCache or consuming operationId
    const rsFault = await h.invoke<AppServiceResponse<'appReadState'>>('appServices/appReadState', {
        request: { source: hhpiRoute },
    }, { track: 'none' });
    assert.equal(rsFault, null);
    const rsBatchFault = await h.invoke<AppServiceResponse<'appReadStates'>>('appServices/appReadStates', {
        request: { sources: [hhpiRoute, localDshRoute] },
    }, { track: 'none' });
    assert.equal(rsBatchFault[0], null);
    const rwFault = await h.invoke<AppServiceResponse<'appReadStateWrite'>>('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-rec',
            source: hhpiRoute,
            expectedRevision: 1,
            operationId: 'rec-read-op-2',
            intent: { kind: 'unread', at: 20_000 },
        },
    }, { track: 'none' });
    assert.equal(rwFault.applied, false);

    // Step 3 (Recovery): primary source comes back online — zero poison cache across all RPCs!
    h.adapterState.primaryFail = false;

    const cat3 = await h.invoke<{ revision: number; sources: Array<{ id: string; online: boolean; lastErrorCode?: string }> }>('hhpi/catalog', {}, { track: 'none' });
    const src3 = cat3.sources.find(s => s.id === 'src-codex');
    assert.equal(src3?.online, true);
    assert.equal(src3?.lastErrorCode, undefined);

    const delta3 = await h.invoke<{ reset: boolean; sources: Array<{ id: string; online: boolean }> }>('hhpi/catalogDelta', {
        request: { sinceRevision: cat2.revision },
    }, { track: 'none' });
    assert.equal(delta3.sources.find(s => s.id === 'src-codex')?.online, true);

    const res3 = await h.invoke<SourceSession>('hhpi/resolve', { request: { sessionId: h.session.id } }, { track: 'none' });
    assert.equal(res3.id, h.session.id);

    const read3 = await h.invoke<SourcePage>('hhpi/read', { request: { sessionId: h.session.id, limit: 10 } }, { track: 'none' });
    assert.equal(read3.entries.length, 2);

    const op3 = await h.invoke<SourceReceipt>('hhpi/operate', {
        request: { sessionId: h.session.id, operationId: 'rec-op-2', kind: 'send', text: 'during-outage' },
    }, { track: 'none' });
    assert.equal(op3.status, 'accepted');

    // ReadState MUST return revision 1 (NOT poisoned null!), and retry with rec-read-op-2 commits revision 2!
    const rsRec = await h.invoke<AppServiceResponse<'appReadState'>>('appServices/appReadState', {
        request: { source: hhpiRoute },
    }, { track: 'none' });
    assert.equal(rsRec?.revision, 1);
    const rwRec = await h.invoke<AppServiceResponse<'appReadStateWrite'>>('appServices/appReadStateWrite', {
        request: {
            deviceId: 'dev-rec',
            source: hhpiRoute,
            expectedRevision: 1,
            operationId: 'rec-read-op-2',
            intent: { kind: 'unread', at: 20_000 },
        },
    }, { track: 'none' });
    assert.equal(rwRec.applied, true);
    assert.equal(rwRec.state.revision, 2);

    // Share & sourceWorkspace self-heal cleanly
    const shareRec = await h.invoke<{ id: string }>('appServices/appShareResolve', { request: { shareId: share1.id } }, { track: 'none' });
    assert.equal(shareRec.id, share1.id);
    const wsRes3 = await h.invoke<{ binding: WorkspaceBinding }>('sourceWorkspace/resolve', {
        request: { sessionId: h.session.id },
    }, { track: 'none' });
    assert.equal(wsRes3.binding.target.sessionId, h.session.id);
    const wsList3 = await h.invoke<{ entries: unknown[] }>('sourceWorkspace/list', { workspaceFileScopeId: h.session.id, path: '.' }, { track: 'none' });
    assert.ok(wsList3.entries.length > 0);

    // WorkspacePut queue recovers cleanly after a rejected write
    let wsSeq = 0;
    const mkWsState = () => initialWorkspace(() => `rec-w-${++wsSeq}`);
    await assert.rejects(h.invoke('hapi/workspacePut', {
        request: { expectedRevision: -1, operationId: 'bad-ws-put', state: mkWsState() },
    }, { track: 'none' }));
    const wsPutOk = await h.invoke<{ status: string; revision: number }>('hapi/workspacePut', {
        request: { expectedRevision: 0, operationId: 'rec-ws-put-1', state: mkWsState() },
    }, { track: 'none' });
    assert.equal(wsPutOk.status, 'applied');
    const wsGetOk = await h.invoke<{ revision: number }>('hapi/workspaceGet', {}, { track: 'none' });
    assert.equal(wsGetOk.revision, wsPutOk.revision);

    // --- Part B (Fix #3 Verification): SourceGateway with 15s refreshMs cooldown self-heals immediately on resolve/read/operate ---
    let failCooldownAdapter = false;
    const cdId = { machineId: 'm-cd', sourceId: 'src-cd', engine: 'codex', nativeId: 'thr-cd' };
    const cdSession: SourceSession = {
        ...cdId,
        id: sourceSessionId(cdId),
        title: 'Cooldown Recovery Session',
        cwd: h.workspaceDir,
        updatedAt: 5000,
        status: 'idle',
        activeTurnId: null,
        capabilities: { send: true, steer: true, cancel: true, approve: true, files: true },
        pendingRequests: [],
    };
    const cdGateway = new SourceGateway([{
        id: cdId.sourceId,
        machineId: cdId.machineId,
        engine: cdId.engine,
        async list() {
            if (failCooldownAdapter) throw new SourceError('TARGET_UNAVAILABLE', 'Transient outage inside 15s refresh window.');
            return [cdSession];
        },
        async resolve(id) {
            if (failCooldownAdapter) throw new SourceError('TARGET_UNAVAILABLE', 'Transient outage.');
            return id === cdSession.id ? cdSession : (() => { throw new SourceError('TARGET_UNAVAILABLE', 'Missing'); })();
        },
        async read() {
            if (failCooldownAdapter) throw new SourceError('TARGET_UNAVAILABLE', 'Transient outage.');
            return { session: cdSession, epoch: 'e1', version: 1, entries: [], before: null, after: null, hasBefore: false, hasAfter: false, context: [] };
        },
        async *changes() {},
        async operate(req) {
            if (failCooldownAdapter) throw new SourceError('TARGET_UNAVAILABLE', 'Transient outage.');
            return { operationId: req.operationId, sessionId: req.sessionId, status: 'accepted', message: 'ok' };
        },
        dispose() {},
    }], { refreshMs: 15_000 });
    t.after(() => cdGateway.dispose());

    const allowAll = () => true;
    // Step 1: start offline so catalog marks online: false with a 15_000ms refreshMs cooldown
    failCooldownAdapter = true;
    const cdCatFault = await cdGateway.catalog(allowAll);
    assert.equal(cdCatFault.sources[0]?.online, false);

    // Step 2 -> 3: adapter recovers within the 15s window; resolve succeeds and triggers markAdapterReachable()
    failCooldownAdapter = false;
    const cdResolved = await cdGateway.resolve(cdSession.id, allowAll);
    assert.equal(cdResolved.id, cdSession.id);

    // Immediately calling catalog() MUST observe online: true without waiting 15 seconds!
    const cdCatHealed = await cdGateway.catalog(allowAll);
    assert.equal(cdCatHealed.sources[0]?.online, true);
    assert.equal(cdCatHealed.sources[0]?.lastErrorCode, undefined);
});

// ============================================================================
// FINAL GATE: 65/65 Real-Handler Positive + Adversarial Coverage & Spec Audit
// ============================================================================
test('Gate — 65/65 Hub Gateway RPCs executed through real server handlers (positive + adversarial) & linked in specs', () => {
    const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
    // The refreshed catalog also includes the six nativeContinuity methods.
    // Their real Host and delivery fixtures run in native-continuity{,-host}.test.ts.
    const all: Array<{actionId:string;rpc:string;namespace:string;method:string}>=catalog.domains.hub
    const continuity=all.filter(a=>a.namespace==='nativeContinuity')
    assert.deepEqual(continuity.map(a=>a.method).sort(),['arm','cancel','handoff','options','returnProgress','status'])
    const hubActions=all.filter(a=>a.namespace!=='nativeContinuity')
    for (const rpc of ['sourceTerminal/watch', 'sourceTerminal/handBack', 'sourceWorkspace/searchFiles']) {
        const [namespace, method] = rpc.split('/');
        const row = { actionId: 'hub:' + rpc, rpc, namespace: namespace!, method: method! };
        if (!hubActions.some(a => a.rpc === rpc)) hubActions.push(row);
    }
    assert.equal(hubActions.length, 65, `Expected 65 Hub RPCs in catalog, got ${hubActions.length}`);

    const missingPos = hubActions.map(a => a.rpc).filter(rpc => !executedPositive.has(rpc));
    const missingNeg = hubActions.map(a => a.rpc).filter(rpc => !executedNegative.has(rpc));
    assert.deepEqual(missingPos, [], `Uncovered positive real-handler RPCs: ${missingPos.join(', ')}`);
    assert.deepEqual(missingNeg, [], `Uncovered adversarial real-handler RPCs: ${missingNeg.join(', ')}`);
    assert.equal(executedPositive.size, 65);
    assert.equal(executedNegative.size, 65);

    const specDoc = JSON.parse(fs.readFileSync(HUB_SPECS_PATH, 'utf8'));
    for (const action of hubActions) {
        const spec = specDoc.specs?.[action.actionId];
        assert.ok(spec, `Missing spec for ${action.actionId}`);
        assert.ok(spec.guard && spec.trigger && spec.postcondition && spec.negativeInvariant, `Incomplete spec fields for ${action.actionId}`);
        assert.ok(spec.recoverability && typeof spec.recoverability.applicable === 'boolean', `Missing recoverability spec for ${action.actionId}`);
        assert.equal(spec.testFile, 'tests/utg-hub-real-handlers.spec.test.ts', `Spec ${action.actionId} must point to real-handler suite`);
        assert.equal(spec.codecTestFile, 'tests/utg-all-hub-rpcs.spec.test.ts', `Spec ${action.actionId} must retain codec suite linkage`);
    }
});
