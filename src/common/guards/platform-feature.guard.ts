import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  PlatformFeature,
  PlatformSettingsService,
  PROFILE_FEATURES,
  ProfileFeature,
} from 'src/services/platform-settings/platform-settings.service';
import { API_MESSAGES } from '../constants/api-messages';
import { AuthRequest } from '../types/guards.types';

const PLATFORM_FEATURE_KEY = 'platform_feature';

const isProfileFeature = (feature: PlatformFeature): feature is ProfileFeature =>
  (PROFILE_FEATURES as readonly string[]).includes(feature);

/** Requires the feature to be enabled platform-wide and on the user's profile. */
@Injectable()
export class PlatformFeatureGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly platformSettingsService: PlatformSettingsService,
  ) { }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const feature = this.reflector.get<PlatformFeature | undefined>(
      PLATFORM_FEATURE_KEY,
      context.getHandler(),
    );
    if (!feature) return true;

    const settings = await this.platformSettingsService.getStatus();
    if (!settings[feature]) {
      throw new ForbiddenException(API_MESSAGES.PLATFORM_FEATURE_DISABLED[feature]);
    }

    const profile = context.switchToHttp().getRequest<AuthRequest>().user?.profile;
    if (isProfileFeature(feature) && profile?.[feature] === false) {
      throw new ForbiddenException(API_MESSAGES.PROFILE_FEATURE_RESTRICTED[feature]);
    }

    return true;
  }
}

export const RequirePlatformFeature = (feature: PlatformFeature) =>
  applyDecorators(
    SetMetadata(PLATFORM_FEATURE_KEY, feature),
    UseGuards(PlatformFeatureGuard),
  );
