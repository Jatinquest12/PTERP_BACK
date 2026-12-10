import { Module, type DynamicModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { DrizzleModule } from '@nestjs/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import { DatabaseHealthController } from './database-health.controller.js';
import { DatabaseHealthService } from './database-health.service.js';
import { schema } from './schema.js';

@Module({})
export class DatabaseModule {
  static register(): DynamicModule {
    return {
      module: DatabaseModule,
      global: true,
      imports: [
        DrizzleModule.forRootAsync({
          imports: [ConfigModule],
          inject: [ConfigService],
          useFactory: (config: ConfigService) => {
            const connectionString = config.get<string>('DATABASE_URL')?.trim();

            if (!connectionString && process.env.NODE_ENV === 'production') {
              throw new Error('DATABASE_URL is required in production.');
            }

            return {
              drizzle,
              connection: {
                connectionString:
                  connectionString ??
                  'postgresql://pterp:local-dev-only@localhost:5432/pterp_dev',
              },
              schema,
            };
          },
        }),
      ],
      controllers: [DatabaseHealthController],
      providers: [DatabaseHealthService],
      exports: [DatabaseHealthService],
    };
  }
}
