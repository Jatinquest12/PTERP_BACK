import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AllowRoles, SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type {
  AssociateAuthorisation,
  DepartmentCode,
  UnitPermission,
  UnitSubRole,
} from '../common/types.js';
import { AuthPersistenceService } from './auth-persistence.service.js';
import { AuthService } from './auth.service.js';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly authPersistence: AuthPersistenceService,
  ) {}

  @Get('demo-personas')
  getDemoPersonas() {
    return this.authService.listDemoPersonas();
  }

  @Post('login')
  login(
    @Body() body: { username: string; password: string },
    @Req() req: RequestWithAuth,
  ) {
    return this.authService.initiateLogin(body.username, body.password, req.ip);
  }

  @Post('verify-otp')
  verifyOtp(
    @Body() body: { challengeId: string; otp: string },
    @Req() req: RequestWithAuth,
  ) {
    return this.authService.verifyOtpAndCreateSession(
      body.challengeId,
      body.otp,
      req.ip,
    );
  }

  @Post('activate-account')
  async activateAccount(@Body() body: { token: string; newPassword: string }) {
    await this.authPersistence.activateAccountWithSetupToken(
      body.token,
      body.newPassword,
    );
    return { activated: true };
  }

  @Post('demo-switch')
  demoSwitch(@Body() body: { userId: string }) {
    return this.authService.demoSwitchSession(body.userId);
  }

  @Post('register-unit')
  registerUnit(
    @Body()
    body: {
      gidcUnitId: string;
      pan: string;
      fullName: string;
      email: string;
      mobile: string;
      username: string;
      password: string;
    },
  ) {
    return this.authService.registerUnitLogin(body);
  }

  @Post('register-demo-unit')
  registerDemoUnit(
    @Body()
    body: {
      name: string;
      code: string;
      email: string;
      password: string;
    },
  ) {
    return this.authService.registerDemoUnit(body);
  }

  @UseGuards(SessionAuthGuard)
  @Get('users')
  listUsers(@Req() req: RequestWithAuth) {
    return this.authService.listUsersForActor(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @AllowRoles('SYSTEM_ADMIN')
  @Post('users/:userId/credential-setup')
  issueCredentialSetup(
    @Req() req: RequestWithAuth,
    @Param('userId') userId: string,
  ) {
    return this.authPersistence.issueCredentialSetupToken(
      userId,
      req.auth!.user.id,
    );
  }

  @UseGuards(SessionAuthGuard)
  @Get('unit-permissions-catalog')
  getUnitPermissionsCatalog() {
    return this.authService.getUnitPermissionsCatalog();
  }

  @UseGuards(SessionAuthGuard)
  @Post('sub-users')
  createSubUser(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      username: string;
      fullName: string;
      email: string;
      mobile: string;
      subRole: UnitSubRole;
      designation: string;
      department?: DepartmentCode;
      permissions?: UnitPermission[];
      password?: string;
    },
  ) {
    return this.authService.createSubUser(req.auth!, body);
  }

  @UseGuards(SessionAuthGuard)
  @Patch('sub-users/:userId')
  updateSubUser(
    @Req() req: RequestWithAuth,
    @Param('userId') userId: string,
    @Body()
    body: {
      fullName?: string;
      email?: string;
      mobile?: string;
      designation?: string;
      subRole?: UnitSubRole;
      department?: DepartmentCode;
      permissions?: UnitPermission[];
    },
  ) {
    return this.authService.updateSubUser(req.auth!, userId, body);
  }

  @UseGuards(SessionAuthGuard)
  @Post('sub-users/:userId/status')
  setSubUserStatus(
    @Req() req: RequestWithAuth,
    @Param('userId') userId: string,
    @Body() body: { active: boolean },
  ) {
    return this.authService.setSubUserStatus(req.auth!, userId, Boolean(body.active));
  }

  @UseGuards(SessionAuthGuard)
  @Post('sub-users/:userId/reset-password')
  resetSubUserPassword(
    @Req() req: RequestWithAuth,
    @Param('userId') userId: string,
    @Body() body: { newPassword?: string },
  ) {
    return this.authService.resetSubUserPassword(req.auth!, userId, body.newPassword);
  }

  @UseGuards(SessionAuthGuard)
  @Get('authorisations')
  listAuthorisations(@Req() req: RequestWithAuth) {
    return this.authService.listAssociateAuthorisations(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @Post('authorisations')
  requestAuthorisation(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      unitId: string;
      services: AssociateAuthorisation['services'];
      validFrom: string;
      validTo: string;
    },
  ) {
    return this.authService.requestAssociateAuthorisation(req.auth!, body);
  }

  @UseGuards(SessionAuthGuard)
  @Post('authorisations/:id/decide')
  decideAuthorisation(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: { decision: 'APPROVE' | 'REVOKE'; eSignRef?: string },
  ) {
    return this.authService.approveOrRevokeAuthorisation(
      req.auth!,
      id,
      body.decision,
      body.eSignRef,
    );
  }

  @UseGuards(SessionAuthGuard)
  @Get('delegations')
  listDelegations(@Req() req: RequestWithAuth) {
    return this.authService.listDelegations(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @Get('delegation-candidates')
  listDelegationCandidates(@Req() req: RequestWithAuth) {
    return this.authService.listDelegationCandidates(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @Post('delegations')
  createDelegation(
    @Req() req: RequestWithAuth,
    @Body()
    body: {
      toUserId: string;
      validFrom: string;
      validTo: string;
      reason: string;
    },
  ) {
    return this.authService.createDelegation(req.auth!, body);
  }

  @UseGuards(SessionAuthGuard)
  @Get('login-history')
  listLoginHistory(@Req() req: RequestWithAuth) {
    return this.authService.listLoginHistory(req.auth!);
  }

  @UseGuards(SessionAuthGuard)
  @Post('logout')
  async logout(@Req() req: RequestWithAuth) {
    const token =
      (req.headers['x-session-token'] as string | undefined) ??
      req.headers.authorization?.replace(/^Bearer\s+/i, '');
    const revoked = await this.authPersistence.revokeSession(
      token ?? '',
      req.auth!.user.id,
    );
    return { revoked };
  }

  @UseGuards(SessionAuthGuard)
  @Post('recover-access/:userId')
  recoverAccess(
    @Req() req: RequestWithAuth,
    @Param('userId') userId: string,
    @Body() body: { reason: string },
  ) {
    return this.authService.unlockOrResetAccess(req.auth!, userId, body.reason);
  }
}
