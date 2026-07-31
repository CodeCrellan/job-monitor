/**
 * Scheduler
 * Runs scrapers on configurable cron schedules
 */

import cron from 'node-cron';
import type { ISourceFetcher } from '../scrapers/types';
import type { Pipeline } from '../pipeline';
import type { INotificationService } from '../notifications/types';
import type { IJobRepository } from '../storage/types';
import { getScrapersByType } from '../scrapers';
import type { RuntimeConfiguration } from '../config/runtime';
import type { ConfigRepository, ConfigurationResult } from '../storage/config-repository';

/**
 * Scheduler configuration
 */
export interface SchedulerConfig {
  ats: string;
  rss: string;
  cleanup: string;
}

export interface CycleRuntime {
  scrapers: ISourceFetcher[];
  pipeline: Pipeline;
}

interface SchedulerDependencies {
  configuration: Pick<ConfigRepository, 'activatePending' | 'status'>;
  createRuntime: (configuration: Readonly<RuntimeConfiguration>) => CycleRuntime;
}

function immutableSnapshot(configuration: RuntimeConfiguration): Readonly<RuntimeConfiguration> {
  return deepFreeze(JSON.parse(JSON.stringify(configuration)) as RuntimeConfiguration);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    Object.values(value).forEach((entry) => deepFreeze(entry));
  }
  return value;
}

/**
 * Main scheduler that orchestrates scraping cycles
 */
export class Scheduler {
  private running = new Set<string>();
  private cycles = new Set<Promise<void>>();
  private tasks: cron.ScheduledTask[] = [];

  constructor(
    private scrapers: ISourceFetcher[],
    private pipeline: Pipeline,
    private notifier: INotificationService,
    private repository: IJobRepository,
    private config: SchedulerConfig,
    private retentionDays: number,
    private dependencies?: SchedulerDependencies
  ) {}

  /**
   * Start all scheduled tasks
   */
  start(): void {
    console.log('Starting scheduler...');

    // ATS feeds (every 6 hours)
    const atsTask = cron.schedule(this.config.ats, () => this.trackCycle('ats'));
    this.tasks.push(atsTask);

    // RSS feeds (daily)
    const rssTask = cron.schedule(this.config.rss, () => this.trackCycle('rss'));
    this.tasks.push(rssTask);

    // Cleanup (weekly)
    const cleanupTask = cron.schedule(this.config.cleanup, () => this.trackCleanup());
    this.tasks.push(cleanupTask);

    console.log('Scheduler started');
    console.log(`  ATS: ${this.config.ats}`);
    console.log(`  RSS: ${this.config.rss}`);
    console.log(`  Cleanup: ${this.config.cleanup}`);
  }

  /**
   * Stop all scheduled tasks
   */
  stop(): void {
    for (const task of this.tasks) {
      task.stop();
    }
    this.tasks = [];
    console.log('Scheduler stopped');
  }

  async drain(): Promise<void> {
    await Promise.all(this.cycles);
  }

  /**
   * Run a scraping cycle
   */
  private async runCycle(type: 'ats' | 'rss'): Promise<void> {
    const key = `cycle:${type}`;
    
    if (this.running.has(key)) {
      console.log(`[${type}] Cycle already running, skipping`);
      return;
    }

    const runtime = this.admitRuntime();
    this.running.add(key);
    console.log(`[${type}] Starting cycle at ${new Date().toISOString()}`);

    try {
      const subset = getScrapersByType(runtime.scrapers, type);
      let totalNew = 0;

      // Send batch separator header
      const now = new Date();
      const header = `━━━ 🔍 Job Monitor · ${type.toUpperCase()} · ${now.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })} ━━━`;
      await this.notifier.sendRaw(header);

      for (const scraper of subset) {
        try {
          console.log(`[${type}] Fetching from ${scraper.name}...`);
          const rawJobs = await scraper.fetch();
          console.log(`[${type}] ${scraper.name}: fetched ${rawJobs.length} jobs`);

          const newJobs = await runtime.pipeline.process(rawJobs);
          console.log(`[${type}] ${scraper.name}: ${newJobs.length} new jobs`);

          for (const job of newJobs) {
            await this.notifier.send(job);
          }

          totalNew += newJobs.length;
        } catch (error) {
          console.error(`[${type}] ${scraper.name} failed:`, error);
        }
      }

      console.log(`[${type}] Cycle complete: ${totalNew} new jobs total`);
    } finally {
      this.running.delete(key);
    }
  }

  /**
   * Cleanup old jobs
   */
  private async cleanup(): Promise<void> {
    console.log('Running cleanup...');
    const deleted = await this.repository.cleanup(this.retentionDays);
    console.log(`Cleanup complete: deleted ${deleted} old jobs`);
  }

  /**
   * Run a cycle immediately (for testing)
   */
  async runNow(type: 'ats' | 'rss'): Promise<void> {
    await this.trackCycle(type);
  }

  private async trackCycle(type: 'ats' | 'rss'): Promise<void> {
    await this.track(this.runCycle(type));
  }

  private async trackCleanup(): Promise<void> {
    const cleanup = this.cleanup().then(
      () => undefined,
      (error: unknown) => console.error('Cleanup failed:', error)
    );
    await this.track(cleanup);
  }

  private async track(work: Promise<void>): Promise<void> {
    this.cycles.add(work);
    try {
      await work;
    } finally {
      this.cycles.delete(work);
    }
  }

  private admitRuntime(): CycleRuntime {
    if (!this.dependencies) return { scrapers: this.scrapers, pipeline: this.pipeline };
    const result = this.running.size === 0
      ? this.dependencies.configuration.activatePending()
      : this.dependencies.configuration.status();
    return this.runtimeFrom(result);
  }

  private runtimeFrom(result: ConfigurationResult): CycleRuntime {
    if (!result.ok || !result.revision) throw new Error(`Configuration activation failed: ${result.code}`);
    return this.dependencies!.createRuntime(immutableSnapshot(result.revision.payload));
  }
}

/**
 * Create a scheduler instance
 */
export function createScheduler(
  scrapers: ISourceFetcher[],
  pipeline: Pipeline,
  notifier: INotificationService,
  repository: IJobRepository,
  config: SchedulerConfig,
  retentionDays: number
): Scheduler {
  return new Scheduler(scrapers, pipeline, notifier, repository, config, retentionDays);
}
