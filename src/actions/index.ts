import type { RuntimeConfiguration } from '../config/runtime';
import { ConfigService } from '../admin/service';
import type { ConfigRepository, ConfigurationResult } from '../storage/config-repository';

// Reserved for Astro's file-based actions discovery; guarded form mutations stay in the HTTP host.
export const server = {};

export class AdminActions {
  private readonly service: ConfigService;
  constructor(private readonly configuration: ConfigRepository) { this.service = new ConfigService(configuration); }
  current(): ConfigurationResult { return this.configuration.status(); }
  history() { return this.configuration.history(); }
  save(payload: RuntimeConfiguration, expectedHeadRevisionId: number): ConfigurationResult { return this.service.save(payload, expectedHeadRevisionId); }
  restore(revisionId: number, expectedHeadRevisionId: number): ConfigurationResult { return this.service.restore(revisionId, expectedHeadRevisionId); }
}
