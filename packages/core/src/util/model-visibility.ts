import type { ConnectionOperationInfo } from '@noetic-tools/types';

/** Whether a model may call the operation: not one the server keeps for its own page. */
export function isForModel(info: Pick<ConnectionOperationInfo, 'ui'>): boolean {
  return info.ui?.visibility?.includes('model') ?? true;
}
