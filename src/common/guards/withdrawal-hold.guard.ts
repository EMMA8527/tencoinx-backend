import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import {
  NEW_DEVICE_WITHDRAW_LOCK_HOURS,
  PIN_RESET_WITHDRAW_LOCK_HOURS,
} from 'src/modules/pay/constants/pay.constants';
import { formatTimeLeft, holdRemainingMs } from '../../utils/hold.util';
import { API_MESSAGES } from '../constants/api-messages';
import { AuthRequest } from '../types/guards.types';

/**
 * The 12-hour holds on money leaving the account (crypto withdraw and sell, fiat withdraw and send), a 403 saying why and
 * how long is left:
 * - a newly signed-in device. The customer's first device is exempt: they have just registered;
 * - a forgotten PIN that was reset (D-030), on every device, the first included. Changing the PIN with the old one starts
 *   nothing.
 * One guard, so a route cannot take one hold and miss the other. When both run, the one that ends later answers.
 *
 * The facts are the rows AuthGuard read for this request (nothing is cached). The reset writes the new PIN's hash and
 * pinRecoveredAt in one UPDATE, and UserPinGuard checks the PIN against the same user row this reads, so a request that
 * the new PIN passes always sees the hold.
 */
@Injectable()
export class WithdrawalHoldGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { session, user } = context.switchToHttp().getRequest<AuthRequest>();
    const device = session?.device;

    if (!session?.deviceId || !device?.createdAt) {
      throw new ForbiddenException(API_MESSAGES.NEW_DEVICE_WITHDRAW_LOCKED);
    }

    const now = new Date();
    const deviceMs = device.isFirstDevice
      ? 0
      : holdRemainingMs(device.createdAt, NEW_DEVICE_WITHDRAW_LOCK_HOURS, now);
    const pinResetMs = holdRemainingMs(
      user.pinRecoveredAt,
      PIN_RESET_WITHDRAW_LOCK_HOURS,
      now,
    );

    if (pinResetMs > 0 && pinResetMs >= deviceMs) {
      throw new ForbiddenException(
        API_MESSAGES.PIN_RESET_WITHDRAW_LOCKED(formatTimeLeft(pinResetMs)),
      );
    }
    if (deviceMs > 0) {
      throw new ForbiddenException(
        API_MESSAGES.NEW_DEVICE_WITHDRAW_LOCKED_FUNCTION(
          formatTimeLeft(deviceMs),
        ),
      );
    }
    return true;
  }
}
