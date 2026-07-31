/**
 * Job Monitor - Entry Point
 * Main application that wires everything together
 */

import 'dotenv/config';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
import { createServiceLifecycle, parseShutdownTimeout, type ServiceLifecycle } from './operations';

interface AstroHost {
  createAstroAdminServer: (dependencies: import('./server.mjs').ServerDependencies) => Promise<import('node:http').Server>;
}

const importEsm = Function('specifier', 'return import(specifier)') as unknown as (specifier: string) => Promise<unknown>;

function isAstroHost(value: unknown): value is AstroHost {
  return typeof value === 'object' && value !== null && 'createAstroAdminServer' in value && typeof value.createAstroAdminServer === 'function';
}

function listen(server: import('node:http').Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function main(): Promise<void> {
  console.log('Job Monitor starting...');
  console.log('');

  try {
    const shutdownTimeoutMs = parseShutdownTimeout(process.env.SHUTDOWN_TIMEOUT_MS);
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
    let activeConfiguration = configuration.status();
    if (!activeConfiguration.ok && activeConfiguration.code === 'CONFIGURATION_UNAVAILABLE') {
      try {
        activeConfiguration = configuration.bootstrap(loadBootstrapConfiguration());
      } catch {
        activeConfiguration = configuration.status();
      }
    }
    console.log('  Database ready');

    const createRuntime = (runtime: Readonly<RuntimeConfiguration>): CycleRuntime => ({
      scrapers: createScrapers(runtime.companies),
      pipeline: new Pipeline(repository, {
        keywordConfig: runtime.filters,
        experienceConfig: runtime.filters.experience,
        locationConfig: runtime.filters.location,
      }),
    });
    const activeRuntime = activeConfiguration.revision ? createRuntime(activeConfiguration.revision.payload) : undefined;
    if (activeRuntime) {
      console.log(`  ${activeRuntime.scrapers.length} scrapers created`);
      console.log('  Pipeline ready');
    }

    // Log filters status
    if (activeConfiguration.revision?.payload.filters.experience?.enabled) {
      console.log(`  Experience filter: max ${activeConfiguration.revision.payload.filters.experience.maxYears} years`);
    }
    if (activeConfiguration.revision?.payload.filters.location?.enabled) {
      const location = activeConfiguration.revision.payload.filters.location;
      console.log(`  Location filter: ${location.userCountry}, remote=${location.allowRemote}, visa=${location.allowVisaSponsorship}`);
    }

    // 5. Create notification service
    console.log('Creating notification service...');
    const notifier = createTelegramNotifier(appConfig.notifications.telegram);
    console.log('  Notifications ready');

    // 6. Create and start scheduler
    console.log('Starting scheduler...');
    const scheduler = activeRuntime ? new Scheduler(
      activeRuntime.scrapers,
      activeRuntime.pipeline,
      notifier,
      repository,
      appConfig.schedule,
      appConfig.storage.retentionDays,
      { configuration, createRuntime }
    ) : undefined;
    let schedulerAccepting = false;
    let lifecycle: ServiceLifecycle | undefined;
    const hostModule = await importEsm(pathToFileURL(join(__dirname, 'astro-host.mjs')).href);
    if (!isAstroHost(hostModule)) throw new Error('Astro server host is unavailable; run pnpm run build.');
    const server = await hostModule.createAstroAdminServer({
      configuration,
      database: db,
      readiness: () => schedulerAccepting && lifecycle?.ready() === true,
    });
    lifecycle = createServiceLifecycle({
      configuration,
      database: db,
      scheduler: scheduler ?? { stop() {} },
      server,
      shutdownTimeoutMs,
    });
    await listen(server, Number(process.env.ADMIN_PORT ?? '3000'), process.env.ADMIN_HOST ?? '127.0.0.1');
    if (scheduler) {
      scheduler.start();
      schedulerAccepting = true;
      void scheduler.runNow('rss');
    }

    console.log('');
    console.log('Job Monitor is running!');
    console.log('Press Ctrl+C to stop');
    console.log('');

    // Handle graceful shutdown
    const shutdown = () => {
      console.log('Shutting down...');
      void lifecycle?.shutdown().then((exitCode) => process.exit(exitCode));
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
