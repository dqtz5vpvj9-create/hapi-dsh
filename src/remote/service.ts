// Shared implementation and license: Remote fork packages/native-runtime.
export * from '@dsh-remote/native-runtime/remote/service';
import type { Context } from '@deepseek-ai/cordis';
import { NATIVE_CONTINUITY_HOST_CONTRACT } from '../workspace/native-continuity-api.ts';
import { installSources as baseInstallSources, SOURCE_HOST_CONTRACT as BASE } from '@dsh-remote/native-runtime/remote/service';
import { installNativeContinuity } from '../workspace/native-continuity-host.ts';

export function installSources(
    ...args: Parameters<typeof baseInstallSources>
): ReturnType<typeof baseInstallSources> {
    const gateway = baseInstallSources(...args);
    installNativeContinuity(args[0], gateway, args[2]);
    return gateway;
}

// One Typert package face per process. WorkspaceShell consumes this same
// composite contract on the display Host, while the Runner registers it here.
export const SOURCE_HOST_CONTRACT = {
    invocations: [...BASE.invocations, ...NATIVE_CONTINUITY_HOST_CONTRACT.invocations],
    services: [...BASE.services, ...NATIVE_CONTINUITY_HOST_CONTRACT.services],
};

export function registerSourceContract(ctx: Context): void {
    ctx.effect(() => ctx.typert.register({
        package: 'hapi-dsh', face: 'host', schemas: [],
        invocations: SOURCE_HOST_CONTRACT.invocations,
        model: { services: SOURCE_HOST_CONTRACT.services, events: [], objects: [] },
    }), 'hhpi: source Remote contract');
}
