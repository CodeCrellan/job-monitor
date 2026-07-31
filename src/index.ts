/**
 * Job Monitor - Entry Point
 * Main application that wires everything together
 */

import 'dotenv/config';
import { loadConfig, validateConfig } from './config';
import { loadBootstrapConfiguration } from './config/runtime';
import { createDatabase } from './storage/database';
import { createRepository } from './storage/repository';
import { ConfigRepository } from './storage/config-repository';
import { createScrapers } from './scrapers';
import { Pipeline } from './pipeline';
import { createTelegramNotifier } from './notifications/telegram';
import { Scheduler, type CycleRuntime } from './scheduler';
import type { RuntimeConfiguration } from './config/runtime';

async function main(): Promise<void> {
  console.log('Job Monitor starting...');
  console.log('');

  try {
    // 1. Load configuration
    console.log('Loading configuration...');
    const appConfig = loadConfig();
    validateConfig(appConfig);
    console.log('  Config loaded');

    // 2. Initialize database
    console.log('Initializing database...');
    const db = createDatabase(appConfig.storage.dbPath);
    const repository = createRepository(db);
    const configuration = new ConfigRepository(db);
    const activeConfiguration = configuration.bootstrap(loadBootstrapConfiguration());
    if (!activeConfiguration.ok || !activeConfiguration.revision) throw new Error(`Runtime configuration unavailable: ${activeConfiguration.code}`);
    console.log('  Database ready');

    const createRuntime = (runtime: Readonly<RuntimeConfiguration>): CycleRuntime => ({
      scrapers: createScrapers(runtime.companies),
      pipeline: new Pipeline(repository, {
        keywordConfig: runtime.filters,
        experienceConfig: runtime.filters.experience,
        locationConfig: runtime.filters.location,
      }),
    });
    const activeRuntime = createRuntime(activeConfiguration.revision.payload);
    console.log(`  ${activeRuntime.scrapers.length} scrapers created`);
    console.log('  Pipeline ready');

    // Log filters status
    if (activeConfiguration.revision.payload.filters.experience?.enabled) {
      console.log(`  Experience filter: max ${activeConfiguration.revision.payload.filters.experience.maxYears} years`);
    }
    if (activeConfiguration.revision.payload.filters.location?.enabled) {
      const location = activeConfiguration.revision.payload.filters.location;
      console.log(`  Location filter: ${location.userCountry}, remote=${location.allowRemote}, visa=${location.allowVisaSponsorship}`);
    }

    // 5. Create notification service
    console.log('Creating notification service...');
    const notifier = createTelegramNotifier(appConfig.notifications.telegram);
    console.log('  Notifications ready');

    // 6. Create and start scheduler
    console.log('Starting scheduler...');
    const scheduler = new Scheduler(
      activeRuntime.scrapers,
      activeRuntime.pipeline,
      notifier,
      repository,
      appConfig.schedule,
      appConfig.storage.retentionDays,
      { configuration, createRuntime }
    );
    scheduler.start();

    // 7. Run an initial RSS cycle immediately on startup
    console.log('Running initial cycle...');
    await scheduler.runNow('rss');

    console.log('');
    console.log('Job Monitor is running!');
    console.log('Press Ctrl+C to stop');
    console.log('');

    // Handle graceful shutdown
    const shutdown = () => {
      console.log('Shutting down...');
      scheduler.stop();
      db.close();
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

  } catch (error) {
    console.error('Failed to start Job Monitor:', error);
    process.exit(1);
  }
}

// Run if executed directly
if (require.main === module) {
  main();
}

export { main };
