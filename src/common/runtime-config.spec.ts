import { afterEach, describe, expect, it } from 'vitest';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  getDeploymentEnvironment,
  isSimulationEnabled,
  requireSimulationEnabled,
} from './runtime-config.js';

const originalEnvironment = process.env.PTERP_DEPLOYMENT_ENV;
const originalNodeEnv = process.env.NODE_ENV;
const originalSimulationMode = process.env.PTERP_SIMULATION_MODE;

afterEach(() => {
  if (originalEnvironment === undefined) delete process.env.PTERP_DEPLOYMENT_ENV;
  else process.env.PTERP_DEPLOYMENT_ENV = originalEnvironment;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  if (originalSimulationMode === undefined) delete process.env.PTERP_SIMULATION_MODE;
  else process.env.PTERP_SIMULATION_MODE = originalSimulationMode;
});

describe('simulation environment gate', () => {
  it('requires explicit opt-in for staging simulations', () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'staging';
    delete process.env.PTERP_SIMULATION_MODE;

    expect(isSimulationEnabled()).toBe(false);
    expect(() => requireSimulationEnabled('Payment')).toThrow(
      ServiceUnavailableException,
    );

    process.env.PTERP_SIMULATION_MODE = 'true';
    expect(isSimulationEnabled()).toBe(true);
    expect(() => requireSimulationEnabled('Payment')).not.toThrow();
  });

  it('never enables simulations in production, even when the flag is true', () => {
    process.env.PTERP_DEPLOYMENT_ENV = 'production';
    process.env.PTERP_SIMULATION_MODE = 'true';

    expect(getDeploymentEnvironment()).toBe('production');
    expect(isSimulationEnabled()).toBe(false);
  });
});
