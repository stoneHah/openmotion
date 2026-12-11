import {
  WorkBuddySignInError,
  WorkBuddySignInService as CoreWorkBuddySignInService,
} from '../../../packages/local-agent-runner/workbuddy-sign-in.ts';
import type { WorkBuddySignInStatus } from '../../../shared/local-agent-chat.ts';
import { CloudError } from '../../contracts/errors.ts';

function toCloudError(error: unknown): never {
  if (error instanceof WorkBuddySignInError) {
    if (error.code === 'CONFLICT') {
      throw new CloudError('REQUEST_ID_CONFLICT', error.message, { status: 409, applied: false });
    }
    if (error.code === 'NOT_FOUND') {
      throw new CloudError('NOT_FOUND', error.message, { status: 404, applied: false });
    }
    throw new CloudError('SERVICE_UNAVAILABLE', error.message, { status: 502, applied: false });
  }
  throw error;
}

export class WorkBuddySignInService extends CoreWorkBuddySignInService {
  override async start(owner: string): Promise<WorkBuddySignInStatus> {
    try {
      return await super.start(owner);
    } catch (error) {
      return toCloudError(error);
    }
  }

  override async cancel(owner: string, id: string): Promise<WorkBuddySignInStatus> {
    try {
      return await super.cancel(owner, id);
    } catch (error) {
      return toCloudError(error);
    }
  }
}
