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
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'The application still uses JSON storage for business data and cannot run in production.',
      );
    }

    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    this.persistToDisk = !isTest;
    const dataDir = join(process.cwd(), 'data');
    this.dbFilePath = join(dataDir, 'pterp-db.json');

    if (this.persistToDisk && existsSync(this.dbFilePath)) {
      try {
        const raw = readFileSync(this.dbFilePath, 'utf-8');
        this.state = JSON.parse(raw) as DatabaseState;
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
    if (!this.persistToDisk) return;
    const dataDir = join(process.cwd(), 'data');
    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }
    writeFileSync(this.dbFilePath, JSON.stringify(this.state, null, 2), 'utf-8');
  }

  resetToSeed(): DatabaseState {
    this.state = createInitialSeedState();
    this.save();
    return this.state;
  }
}
