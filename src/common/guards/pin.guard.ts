import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { verifySecret } from '../../utils/crypto.util';
import { AuthRequest } from '../types/guards.types';

@Injectable()
export class UserPinGuard implements CanActivate {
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

    const valid = await verifySecret(pin, user.pinHash);
    if (!valid) {
      throw new UnauthorizedException('Incorrect transaction PIN');
    }

    return true;
  }
}
