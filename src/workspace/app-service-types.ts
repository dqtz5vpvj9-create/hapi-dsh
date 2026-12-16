// Shared implementation and license: Remote fork packages/native-runtime.
export * from '@dsh-remote/native-runtime/workspace/app-service-types';

import { z } from 'zod';
import { appServiceInputs, type AppServiceContext, type AppSourceRoute } from '@dsh-remote/native-runtime/workspace/app-service-types';

function unwrapReadRequest(value: unknown): unknown {
    if (value && typeof value === 'object' && Object.hasOwn(value, 'request') && Object.keys(value).length === 1 && 'request' in value) {
        return value.request;
    }
    return value;
}
export const readStateInput = z.preprocess(unwrapReadRequest, appServiceInputs.appReadState);
export const readStatesInput = z.preprocess(unwrapReadRequest, appServiceInputs.appReadStates);

/** Authorization at the Host follows the lifetime of the calling gateway invocation. */
export interface HostAppContext extends AppServiceContext {
    authorizeSource(source: AppSourceRoute, signal?: AbortSignal): void | Promise<void>;
    authorizeSources?(sources: readonly AppSourceRoute[], signal?: AbortSignal): Promise<void>;
}
