export function validCacheBudget(value: unknown): value is number {
  return typeof value === 'number' && [0, 64, 128, 256, 512].includes(value);
}

export function managedCacheArgs(value: unknown): string[] {
  return validCacheBudget(value) && value ? [`--disk-cache-size=${value * 1024 ** 2}`] : [];
}
