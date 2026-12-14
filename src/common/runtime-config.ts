import { ServiceUnavailableException } from '@nestjs/common';

export type DeploymentEnvironment =
  | 'development'
  | 'test'
  | 'staging'
  | 'production';

export function getDeploymentEnvironment(): DeploymentEnvironment {
  const configured = process.env.PTERP_DEPLOYMENT_ENV;
  if (
    configured === 'development' ||
    configured === 'test' ||
    configured === 'staging' ||
    configured === 'production'
  ) {
    return configured;
  }
  if (configured) {
    throw new Error(
      'PTERP_DEPLOYMENT_ENV must be development, test, staging, or production.',
    );
  }
  if (process.env.NODE_ENV === 'test') return 'test';
  return process.env.NODE_ENV === 'production' ? 'production' : 'development';
}

export function isDemoModeEnabled(): boolean {
  const environment = getDeploymentEnvironment();
  if (environment === 'production') return false;
  if (process.env.NODE_ENV === 'production' && environment !== 'staging') {
    return false;
  }
  return (
    process.env.DEMO_MODE === 'true' ||
    process.env.PTERP_DEMO_AUTH_ENABLED === 'true'
  );
}

export function isSimulationEnabled(): boolean {
  const environment = getDeploymentEnvironment();
  return (
    environment === 'test' ||
    ((environment === 'staging' || environment === 'development') &&
      (process.env.PTERP_SIMULATION_MODE === 'true' ||
        process.env.DEMO_MODE === 'true'))
  );
}

export function requireSimulationEnabled(feature: string): void {
  if (!isSimulationEnabled()) {
    throw new ServiceUnavailableException(
      `${feature} simulation is only available in development, test, or explicitly enabled staging.`,
    );
  }
}
