import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable
} from '@nestjs/common';
import { AuthRequest } from '../types/guards.types';
import { NEW_DEVICE_WITHDRAW_LOCK_HOURS } from 'src/modules/pay/constants/pay.constants';
import { API_MESSAGES } from '../constants/api-messages';

interface TimeRemainingResult {
  isLocked: boolean;
  timeRemainingMs: number;
  formatted: string; // e.g., "5 hours left", "12 mins left", "45 secs left"
  value: number;     // Numerical value (e.g., 5)
  unit: 'hours' | 'mins' | 'secs' | 'none';
}

@Injectable()
export class NewDeviceGuard implements CanActivate {

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthRequest>();

    const session = request.session;

    if (!session?.deviceId || !session?.device?.createdAt) {
      throw new ForbiddenException(API_MESSAGES.NEW_DEVICE_WITHDRAW_LOCKED);
    }

    // Ignore check if the device was the first device for the user. This means the user has just registered and is using their first device, so we allow withdrawals without restrictions.
    if (session?.device?.isFirstDevice) {
      return true;
    }

    const lockStatus = this.getWithdrawLockRemaining(
      session?.device?.createdAt,
      NEW_DEVICE_WITHDRAW_LOCK_HOURS
    );

    if (lockStatus.isLocked) {
      throw new ForbiddenException(API_MESSAGES.NEW_DEVICE_WITHDRAW_LOCKED_FUNCTION(lockStatus.formatted));
    }

    return true;
  }

  getWithdrawLockRemaining(
    createdAt: Date | string | number | undefined,
    lockHours: number
  ): TimeRemainingResult {
    if (!createdAt) {
      return { isLocked: false, timeRemainingMs: 0, formatted: '0 secs left', value: 0, unit: 'none' };
    }

    const createdTime = new Date(createdAt).getTime();
    const lockMs = lockHours * 60 * 60 * 1000;
    const elapsed = Date.now() - createdTime;
    const remainingMs = lockMs - elapsed;

    // Lock period has expired
    if (remainingMs <= 0) {
      return { isLocked: false, timeRemainingMs: 0, formatted: '0 secs left', value: 0, unit: 'none' };
    }

    const seconds = Math.ceil(remainingMs / 1000);
    const minutes = Math.ceil(remainingMs / (1000 * 60));
    const hours = Math.ceil(remainingMs / (1000 * 60 * 60));

    // Determine unit threshold
    if (hours > 1) {
      return {
        isLocked: true,
        timeRemainingMs: remainingMs,
        formatted: `${hours} hours`,
        value: hours,
        unit: 'hours',
      };
    }

    if (minutes > 1) {
      return {
        isLocked: true,
        timeRemainingMs: remainingMs,
        formatted: `${minutes} mins`,
        value: minutes,
        unit: 'mins',
      };
    }

    return {
      isLocked: true,
      timeRemainingMs: remainingMs,
      formatted: `${seconds} secs`,
      value: seconds,
      unit: 'secs',
    };
  }

}
