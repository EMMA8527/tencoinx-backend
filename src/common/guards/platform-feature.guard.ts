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

const isProfileFeature = (
  feature: PlatformFeature,
): feature is ProfileFeature =>
  (PROFILE_FEATURES as readonly string[]).includes(feature);

/**
 * Requires every listed feature to be enabled platform-wide and, for profile features, on the user's profile. Checked in
 * the order given; the first one off answers (403).
 */
@Injectable()
export class PlatformFeatureGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly platformSettingsService: PlatformSettingsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const features =
      this.reflector.get<readonly PlatformFeature[] | undefined>(
        PLATFORM_FEATURE_KEY,
        context.getHandler(),
      ) ?? [];
    if (!features.length) return true;

    const settings = await this.platformSettingsService.getStatus();
    const profile = context.switchToHttp().getRequest<AuthRequest>()
      .user?.profile;
    for (const feature of features) {
      if (!settings[feature]) {
        throw new ForbiddenException(
          API_MESSAGES.PLATFORM_FEATURE_DISABLED[feature],
        );
      }
      if (isProfileFeature(feature) && profile?.[feature] === false) {
        throw new ForbiddenException(
          API_MESSAGES.PROFILE_FEATURE_RESTRICTED[feature],
        );
      }
    }

    return true;
  }
}

/** B26: several features at once (a sale is a trade AND a crypto withdrawal), all required. */
export const RequirePlatformFeature = (
  feature: PlatformFeature,
  ...more: PlatformFeature[]
) =>
  applyDecorators(
    SetMetadata(PLATFORM_FEATURE_KEY, [feature, ...more]),
    UseGuards(PlatformFeatureGuard),
  );
