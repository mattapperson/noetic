import type { ConnectionOperationInfo, ConnectionRequirement } from '@noetic-tools/types';

/** What a document requires of a connection. */
export interface DocumentRequirement extends ConnectionRequirement {
  /** The operations it calls with its own arguments: each must be one a model may call. */
  readonly documentOperations?: ReadonlyArray<string>;
}

/** Whether a model may call the operation: not one the server keeps for its own page. */
export function isForModel(info: Pick<ConnectionOperationInfo, 'ui'>): boolean {
  return info.ui?.visibility?.includes('model') ?? true;
}
