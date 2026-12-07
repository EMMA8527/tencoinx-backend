import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthRequest } from '../types/guards.types';

@Injectable()
export class UserIdVerificationGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthRequest>();

    const user = request.user;
    if (!user) {
      throw new UnauthorizedException();
    }

    let isVerified =
      Boolean(user.profile?.identityVerified) ||
      user.profile?.kycStatus === 'VERIFIED';

    if (user.profile === undefined) {
      const profile = await this.prisma.userProfile.findUnique({
        where: { userId: user.id },
      });
      isVerified =
        Boolean(profile?.identityVerified) ||
        profile?.kycStatus === 'VERIFIED';
    }

    if (!isVerified) {
      throw new BadRequestException(
        'Identity verification is required before proceeding',
      );
    }

    return true;
  }
}
