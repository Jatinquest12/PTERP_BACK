import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHmac } from 'node:crypto';
import type { Request } from 'express';
import { canPerformAction } from './rbac.js';
import { StorageService } from './storage.service.js';
import type {
  RbacAction,
  RbacFunction,
  StakeholderRole,
  UserAccount,
} from './types.js';
import { AuthPersistenceService } from '../auth/auth-persistence.service.js';

export interface AuthenticatedContext {
  user: UserAccount;
  effectiveRole: StakeholderRole;
  authorisedUnitIds: string[];
  authorisedUnitServices?: Record<string, string[]>;
  delegatedJurisdictionIds?: string[];
  delegatedFromUserIds: string[];
  scopeType?: string;
  scopeId?: string | null;
}

export interface RequestWithAuth extends Request {
  auth?: AuthenticatedContext;
}

const DEVELOPMENT_SESSION_SECRET = 'gidc-pt-system-2026-hmac-secret';

export function resolveSessionSecret(
  nodeEnv: string | undefined,
  configuredSecret: string | undefined,
): string {
  if (nodeEnv === 'production') {
    if (!configuredSecret || Buffer.byteLength(configuredSecret, 'utf8') < 32) {
      throw new Error(
        'PTERP_SESSION_SECRET must be configured with at least 32 bytes in production.',
      );
    }
    return configuredSecret;
  }
  return configuredSecret ?? DEVELOPMENT_SESSION_SECRET;
}

function getSessionSecret(): string {
  return resolveSessionSecret(
    process.env.NODE_ENV,
    process.env.PTERP_SESSION_SECRET,
  );
}

export function signSessionToken(userId: string): string {
  const issuedAt = Date.now().toString();
  const payload = `${userId}.${issuedAt}`;
  const sig = createHmac('sha256', getSessionSecret())
    .update(payload)
    .digest('hex');
  return Buffer.from(`${payload}.${sig}`).toString('base64url');
}

export function verifySessionToken(token: string): string | null {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf-8');
    const parts = decoded.split('.');
    if (parts.length !== 3) return null;
    const [userId, issuedAt, sig] = parts;
    const expected = createHmac('sha256', getSessionSecret())
      .update(`${userId}.${issuedAt}`)
      .digest('hex');
    if (sig !== expected) return null;
    return userId;
  } catch {
    return null;
  }
}

export const REQUIRE_PERMISSION_KEY = 'require_permission';
export interface RequiredPermission {
  fn: RbacFunction;
  actions: RbacAction[];
}
export const RequirePermission = (fn: RbacFunction, actions: RbacAction[]) =>
  SetMetadata(REQUIRE_PERMISSION_KEY, {
    fn,
    actions,
  } satisfies RequiredPermission);

export const ALLOW_ROLES_KEY = 'allow_roles';
export const AllowRoles = (...roles: StakeholderRole[]) =>
  SetMetadata(ALLOW_ROLES_KEY, roles);

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(
    @Optional() private readonly storage: StorageService,
    private readonly reflector: Reflector,
    @Optional()
    private readonly authPersistence?: AuthPersistenceService,
  ) {
    getSessionSecret();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithAuth>();
    const rawHeader =
      (req.headers['x-session-token'] as string | undefined) ??
      req.headers.authorization?.replace(/^Bearer\s+/i, '');

    if (!rawHeader) {
      throw new UnauthorizedException('Missing authentication session token');
    }

    if (process.env.NODE_ENV === 'production') {
      try {
        if (!this.authPersistence) {
          throw new UnauthorizedException(
            'PostgreSQL authentication is unavailable',
          );
        }
        const persisted = await this.authPersistence.resolveSession(rawHeader);
        if (!persisted) {
          throw new UnauthorizedException(
            'Invalid, revoked, or expired authentication session',
          );
        }
        req.auth = {
          user: persisted.user,
          effectiveRole: persisted.user.role,
          authorisedUnitIds: persisted.authorisedUnitIds,
          authorisedUnitServices: persisted.authorisedUnitServices,
          delegatedFromUserIds: persisted.delegatedFromUserIds,
          delegatedJurisdictionIds: persisted.delegatedJurisdictionIds,
          scopeType: persisted.scopeType,
          scopeId: persisted.scopeId,
        };
      } catch (error) {
        if (error instanceof UnauthorizedException) throw error;
        throw new UnauthorizedException(
          'Authentication session could not be verified',
        );
      }
    } else {
      if (!this.storage) {
        throw new UnauthorizedException(
          'Demo authentication storage is unavailable',
        );
      }
      const userId = verifySessionToken(rawHeader);
      if (!userId) {
        if (!this.authPersistence) {
          throw new UnauthorizedException('Invalid or expired session token');
        }
        try {
          const persisted =
            await this.authPersistence.resolveSession(rawHeader);
          if (!persisted) {
            throw new UnauthorizedException(
              'Invalid, revoked, or expired authentication session',
            );
          }
          req.auth = {
            user: persisted.user,
            effectiveRole: persisted.user.role,
            authorisedUnitIds: persisted.authorisedUnitIds,
            authorisedUnitServices: persisted.authorisedUnitServices,
            delegatedFromUserIds: persisted.delegatedFromUserIds,
            delegatedJurisdictionIds: persisted.delegatedJurisdictionIds,
            scopeType: persisted.scopeType,
            scopeId: persisted.scopeId,
          };
        } catch (error) {
          if (error instanceof UnauthorizedException) throw error;
          throw new UnauthorizedException(
            'Authentication session could not be verified',
          );
        }
      } else {
        const user = this.storage.db.users.find((u) => u.id === userId);
        if (!user || !user.active || user.locked) {
          throw new UnauthorizedException('User account is inactive or locked');
        }

        const today = new Date().toISOString().slice(0, 10);
        const authorisedUnitIds: string[] = [];
        const authorisedUnitServices: Record<string, string[]> = {};
        if (user.role === 'UNIT' && user.unitId) {
          authorisedUnitIds.push(user.unitId);
        } else if (user.role === 'ASSOCIATE') {
          for (const auth of this.storage.db.associateAuthorisations) {
            if (
              auth.associateUserId === user.id &&
              auth.status === 'ACTIVE' &&
              auth.validFrom <= today &&
              auth.validTo >= today
            ) {
              authorisedUnitIds.push(auth.unitId);
              authorisedUnitServices[auth.unitId] = auth.services;
            }
          }
        }

        const activeDelegations = this.storage.db.officerDelegations.filter(
          (d) =>
            d.toUserId === user.id &&
            d.status === 'ACTIVE' &&
            d.validFrom <= today &&
            d.validTo >= today,
        );
        const delegatedFromUserIds = activeDelegations.map((d) => d.fromUserId);
        const delegatedJurisdictionIds = activeDelegations
          .map((delegation) => delegation.jurisdictionId)
          .filter((jurisdictionId): jurisdictionId is string =>
            Boolean(jurisdictionId),
          );

        req.auth = {
          user,
          effectiveRole: user.role,
          authorisedUnitIds,
          authorisedUnitServices,
          delegatedJurisdictionIds,
          delegatedFromUserIds,
        };
      }
    }

    const user = req.auth.user;

    const allowedRoles = this.reflector.getAllAndOverride<StakeholderRole[]>(
      ALLOW_ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (
      allowedRoles &&
      allowedRoles.length > 0 &&
      !allowedRoles.includes(user.role)
    ) {
      throw new ForbiddenException(
        `Role ${user.role} is not permitted for this operation`,
      );
    }

    const reqPerm = this.reflector.getAllAndOverride<RequiredPermission>(
      REQUIRE_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (reqPerm && !canPerformAction(user.role, reqPerm.fn, reqPerm.actions)) {
      throw new ForbiddenException(
        `Role ${user.role} lacks ${reqPerm.actions.join('/')} permission for ${reqPerm.fn}`,
      );
    }

    return true;
  }
}
