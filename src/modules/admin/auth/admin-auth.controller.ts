import { Body, Get, HttpCode, Param, Post } from '@nestjs/common';
import type { AdminClient } from '../../../common/admin/admin-client';
import {
  AnyAdmin,
  Caller,
  CurrentAdmin,
  PublicAdminRoute,
  RequireStepUp,
  type SignedInContext,
} from '../access/admin-access';
import { AdminController } from '../access/admin-controller.decorator';
import {
  AdminChangePasswordDto,
  AdminEmailDto,
  AdminLinkPasswordDto,
  AdminLoginDto,
  AdminStepUpDto,
  AdminVerifyLoginDto,
} from './admin-auth.dto';
import { AdminAuthService } from './admin-auth.service';

const nothing = { data: {} } as const;

@AdminController('auth')
export class AdminAuthController {
  constructor(private readonly auth: AdminAuthService) {}

  @Post('login')
  @HttpCode(200)
  @PublicAdminRoute()
  async login(@Body() dto: AdminLoginDto, @Caller() client: AdminClient) {
    return { data: await this.auth.login(dto, client) };
  }

  @Post('login/verify')
  @HttpCode(200)
  @PublicAdminRoute()
  async verifyLogin(
    @Body() dto: AdminVerifyLoginDto,
    @Caller() client: AdminClient,
  ) {
    return { data: await this.auth.verifyLogin(dto, client) };
  }

  @Post('logout')
  @HttpCode(200)
  @AnyAdmin()
  async logout(@CurrentAdmin() admin: SignedInContext) {
    await this.auth.logout(admin);
    return nothing;
  }

  @Get('me')
  @AnyAdmin()
  me(@CurrentAdmin() { actor }: SignedInContext) {
    return { data: this.auth.me(actor) };
  }

  @Post('step-up')
  @HttpCode(200)
  @AnyAdmin()
  async stepUp(
    @Body() { code }: AdminStepUpDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    return { data: await this.auth.stepUp(admin, code) };
  }

  @Get('invitations/:token')
  @PublicAdminRoute()
  async invitation(
    @Param('token') token: string,
    @Caller() client: AdminClient,
  ) {
    return { data: await this.auth.invitation(token, client) };
  }

  @Post('invitations/accept')
  @HttpCode(200)
  @PublicAdminRoute()
  async acceptInvitation(
    @Body() dto: AdminLinkPasswordDto,
    @Caller() client: AdminClient,
  ) {
    await this.auth.acceptInvitation(dto, client);
    return nothing;
  }

  @Post('password/forgot')
  @HttpCode(200)
  @PublicAdminRoute()
  async forgotPassword(
    @Body() { email }: AdminEmailDto,
    @Caller() client: AdminClient,
  ) {
    await this.auth.forgotPassword(email, client);
    return nothing;
  }

  @Post('password/reset')
  @HttpCode(200)
  @PublicAdminRoute()
  async resetPassword(
    @Body() dto: AdminLinkPasswordDto,
    @Caller() client: AdminClient,
  ) {
    await this.auth.resetPassword(dto, client);
    return nothing;
  }

  @Post('password/change')
  @HttpCode(200)
  @AnyAdmin()
  @RequireStepUp()
  async changePassword(
    @Body() dto: AdminChangePasswordDto,
    @CurrentAdmin() admin: SignedInContext,
  ) {
    await this.auth.changePassword(admin, dto);
    return nothing;
  }

  @Post('recovery-codes')
  @HttpCode(200)
  @AnyAdmin()
  @RequireStepUp()
  async recoveryCodes(@CurrentAdmin() admin: SignedInContext) {
    return { data: { recoveryCodes: await this.auth.newRecoveryCodes(admin) } };
  }
}
