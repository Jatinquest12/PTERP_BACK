import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { schema } from './schema.js';

@Injectable()
export class DatabaseHealthService {
  constructor(
    @InjectDrizzle()
    private readonly database: NodePgDatabase<typeof schema>,
  ) {}

  async check(): Promise<{ status: 'ok' }> {
    await this.database.execute(sql`select 1`);
    return { status: 'ok' };
  }
}
