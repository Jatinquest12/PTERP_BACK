import { Injectable } from '@nestjs/common';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInitialSeedState } from './seed-data.js';
import type { DatabaseState } from './types.js';

@Injectable()
export class StorageService {
  private state: DatabaseState;
  private readonly persistToDisk: boolean;
  private readonly dbFilePath: string;

  constructor() {
    const isProduction = process.env.NODE_ENV === 'production';
    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    this.persistToDisk = !isTest && !isProduction;
    const dataDir = join(process.cwd(), 'data');
    this.dbFilePath = join(dataDir, 'pterp-db.json');

    if (isProduction) {
      this.state = createEmptyDatabaseState();
      return;
    }

    if (this.persistToDisk && existsSync(this.dbFilePath)) {
      try {
        const raw = readFileSync(this.dbFilePath, 'utf-8');
        this.state = JSON.parse(raw) as DatabaseState;
        this.state.hrPtSubmissions ??= [];
        this.state.employeeBanks ??= [];
        this.state.ptStatements ??= [];
        this.state.ptStatementLines ??= [];
        this.state.ptEmployeePayments ??= [];
        this.state.ptReceiptSequences ??= {};
      } catch {
        this.state = createInitialSeedState();
        this.save();
      }
    } else {
      this.state = createInitialSeedState();
      if (this.persistToDisk) {
        if (!existsSync(dataDir)) {
          mkdirSync(dataDir, { recursive: true });
        }
        this.save();
      }
    }
  }

  get db(): DatabaseState {
    return this.state;
  }

  save(): void {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'Production business data must be persisted through PostgreSQL.',
      );
    }
    if (!this.persistToDisk) return;
    const dataDir = join(process.cwd(), 'data');
    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }
    writeFileSync(this.dbFilePath, JSON.stringify(this.state, null, 2), 'utf-8');
  }

  resetToSeed(): DatabaseState {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Seed data cannot be written in production.');
    }
    this.state = createInitialSeedState();
    this.save();
    return this.state;
  }
}

function createEmptyDatabaseState(): DatabaseState {
  return {
    users: [],
    associateAuthorisations: [],
    officerDelegations: [],
    loginActivities: [],
    estates: [],
    jurisdictions: [],
    units: [],
    unitLedgers: [],
    ruleVersions: [],
    registrations: [],
    certificates: [],
    employees: [],
    monthlyPays: [],
    returns: [],
    hrPtSubmissions: [],
    employeeBanks: [],
    ptStatements: [],
    ptStatementLines: [],
    ptEmployeePayments: [],
    ptReceiptSequences: {},
    challans: [],
    paymentExceptions: [],
    demands: [],
    scrutinyCases: [],
    refundClaims: [],
    appeals: [],
    defaulters: [],
    vaultDocuments: [],
    notifications: [],
    templates: [],
    workflows: [],
    tickets: [],
    auditLogs: [],
  };
}
