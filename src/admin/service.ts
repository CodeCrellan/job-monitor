import type { RuntimeConfiguration } from '../config/runtime';
import { ConfigRepository, type ConfigurationResult } from '../storage/config-repository';

export class ConfigService {
  constructor(private readonly revisions: ConfigRepository) {}
  save(payload: RuntimeConfiguration, expectedHeadRevisionId: number): ConfigurationResult { return this.revisions.save(payload, expectedHeadRevisionId, 'admin'); }
  restore(revisionId: number, expectedHeadRevisionId: number): ConfigurationResult { return this.revisions.restore(revisionId, expectedHeadRevisionId, 'admin'); }
}
