import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { PinAttemptService } from '../security/pin-attempts.service';
import { AuthRequest } from '../types/guards.types';

/** A wrong PIN, on money actions and on unlocking the app alike (401). */
export const INCORRECT_PIN_MESSAGE = 'Incorrect transaction PIN';

@Injectable()
export class UserPinGuard implements CanActivate {
  constructor(private readonly pinAttempts: PinAttemptService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    const body: unknown = request.body;
    const pin =
      body &&
      typeof body === 'object' &&
      'pin' in body &&
      typeof body.pin === 'string'
        ? body.pin.trim()
        : '';

    if (!pin) {
      throw new BadRequestException('Please provide a transaction PIN');
    }

    const user = request.user;

    if (!user?.pinHash) {
      throw new BadRequestException(
        'Set a transaction PIN before moving funds',
      );
    }

    // The money-PIN lockout (B20): five wrong PINs lock money actions for 15 minutes. Its own counter, which PIN sign-in
    // failures (reachable by anyone who knows the userId) never touch.
    const valid = await this.pinAttempts.verifyForMoney(
      user.id,
      pin,
      user.pinHash,
    );
    if (!valid) {
      throw new UnauthorizedException(INCORRECT_PIN_MESSAGE);
    }

    return true;
  }
}
