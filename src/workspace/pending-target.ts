import type { WorkspaceCatalogRow } from '../client/controller.ts'
import type { PaneReadingTarget } from '../client/reading-intent.ts'
import { blockingRequests, isBlockingInput, sourceProjection } from './presentation.ts'

export function pendingTarget(row: WorkspaceCatalogRow): PaneReadingTarget {
    const source = sourceProjection(row)
    const requests = blockingRequests(source)
    const request = requests.find(item => !isBlockingInput(item.method)) ?? requests[0]
    return request ? { kind: 'approval', requestId: request.id } : { kind: 'latest' }
}
