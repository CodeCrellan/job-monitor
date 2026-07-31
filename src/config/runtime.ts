import { loadRuntimeConfiguration } from './loader';
import type { RuntimeConfiguration } from './types';

export type { RuntimeConfiguration } from './types';

export function loadBootstrapConfiguration(configDir?: string): RuntimeConfiguration {
  return loadRuntimeConfiguration(configDir);
}
