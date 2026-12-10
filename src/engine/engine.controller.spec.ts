import { INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { signSessionToken, SessionAuthGuard } from '../common/auth.guard.js';
import { StorageService } from '../common/storage.service.js';
import { EmployeePersistenceService } from '../employees/employee-persistence.service.js';
import { EngineController } from './engine.controller.js';
import { EngineService } from './engine.service.js';

describe('EngineController access control', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EngineController],
      providers: [
        EngineService,
        StorageService,
        SessionAuthGuard,
        Reflector,
        {
          provide: EmployeePersistenceService,
          inject: [StorageService],
          useFactory: (storage: StorageService) => ({
            listEmployees: async (unitIds?: string[]) =>
              storage.db.employees.filter(
                (employee) => !unitIds || unitIds.includes(employee.unitId),
              ),
            getMonthlyPays: async (unitId: string, period: string) =>
              storage.db.monthlyPays.filter(
                (pay) => pay.unitId === unitId && pay.period === period,
              ),
          }),
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const tokenFor = (userId: string) => signSessionToken(userId);

  it('requires authentication for calculation and verification test routes', async () => {
    await request(app.getHttpServer())
      .post('/engine/calculate')
      .send({ period: '2026-10' })
      .expect(401);
    await request(app.getHttpServer()).get('/engine/test-pack').expect(401);
  });

  it('rejects unauthorized roles and cross-unit calculation requests', async () => {
    const unitToken = tokenFor('usr-unit-1');
    await request(app.getHttpServer())
      .post('/engine/calculate')
      .set('x-session-token', unitToken)
      .send({ period: '2026-10', unitId: 'UNIT-ANK-118' })
      .expect(403);

    await request(app.getHttpServer())
      .get('/engine/test-pack')
      .set('x-session-token', unitToken)
      .expect(403);
  });

  it('allows authorized unit calculation and restricts test packs to rule-table roles', async () => {
    const unitToken = tokenFor('usr-unit-1');
    await request(app.getHttpServer())
      .post('/engine/calculate')
      .set('x-session-token', unitToken)
      .send({ period: '2026-10' })
      .expect(201)
      .expect(({ body }) => {
        expect(body.employeeCount).toBeGreaterThan(0);
        expect(
          body.employees.every((employee: { name: string }) => employee.name),
        ).toBe(true);
      });

    const adminToken = tokenFor('usr-admin-1');
    await request(app.getHttpServer())
      .get('/engine/test-pack')
      .set('x-session-token', adminToken)
      .expect(200)
      .expect(({ body }) => expect(body.allPassed).toBe(true));
  });
});
