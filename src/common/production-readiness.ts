export function assertProductionDependencies(
  serviceName: string,
  dependencies: Record<string, unknown>,
): void {
  if (process.env.NODE_ENV !== 'production') return;

  const missing = Object.entries(dependencies)
    .filter(([, dependency]) => dependency === undefined || dependency === null)
    .map(([name]) => name);

  if (missing.length > 0) {
    throw new Error(
      `${serviceName} requires PostgreSQL persistence in production: ${missing.join(', ')}.`,
    );
  }
}
