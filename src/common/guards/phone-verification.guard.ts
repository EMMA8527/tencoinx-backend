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
export class UserPhoneVerificationGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthRequest>();

    const user = request.user;
    if (!user) {
      throw new UnauthorizedException();
    }

    let phone = user.phone;
    let phoneVerified = user.profile?.phoneVerified;

    if (phoneVerified === undefined || !phone) {
      const dbUser = await this.prisma.user.findUnique({
        where: { id: user.id },
        include: { profile: true },
      });
      phone = dbUser?.phone ?? null;
      phoneVerified = dbUser?.profile?.phoneVerified ?? false;
    }

    if (!phone || !phoneVerified) {
      throw new BadRequestException(
        'Phone number verification is required before proceeding',
      );
    }

    return true;
  }
}
