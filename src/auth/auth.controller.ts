import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { SessionAuthGuard } from '../common/auth.guard.js';
import type { RequestWithAuth } from '../common/auth.guard.js';
import type { AssociateAuthorisation, UnitSubRole } from '../common/types.js';
import { AuthService } from './auth.service.js';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Get('demo-personas')
  getDemoPersonas() {
    return this.authService.listDemoPersonas();
  }

  @Post('login')
  login(@Body() body: { username: string; password: string }) {
    return this.authService.initiateLogin(body.username, body.password);
  }

  @Post('verify-otp')
  verifyOtp(@Body() body: { challengeId: string; otp: string }) {
    return this.authService.verifyOtpAndCreateSession(body.challengeId, body.otp);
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

  @UseGuards(SessionAuthGuard)
  @Get('users')
  listUsers(@Req() req: RequestWithAuth) {
    return this.authService.listUsersForActor(req.auth!);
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
    },
  ) {
    return this.authService.createSubUser(req.auth!, body);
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
  listDelegations() {
    return this.authService.listDelegations();
  }

  @UseGuards(SessionAuthGuard)
  @Post('delegations')
  createDelegation(
    @Req() req: RequestWithAuth,
    @Body() body: { toUserId: string; validFrom: string; validTo: string; reason: string },
  ) {
    return this.authService.createDelegation(req.auth!, body);
  }

  @UseGuards(SessionAuthGuard)
  @Get('login-history')
  listLoginHistory(@Req() req: RequestWithAuth) {
    return this.authService.listLoginHistory(req.auth!);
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
