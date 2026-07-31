interface ReadinessConfiguration {
  status(): { ok: boolean };
}

interface HealthyDatabase {
  isHealthy(): boolean;
  close(): void;
}

interface DrainableScheduler {
  stop(): void;
  drain?(): Promise<void>;
}

interface CloseableServer {
  close(callback: () => void): void;
}

export interface ServiceLifecycleDependencies {
  configuration: ReadinessConfiguration;
  database: HealthyDatabase;
  scheduler: DrainableScheduler;
  server: CloseableServer;
  shutdownTimeoutMs?: number;
}

export interface ServiceLifecycle {
  ready(): boolean;
  shutdown(): Promise<number>;
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;

function closeServer(server: CloseableServer): Promise<void> {
  return new Promise((resolve) => server.close(resolve));
}

function timeoutAfter(timeoutMs: number): Promise<false> {
  return new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs));
}

export function createServiceLifecycle(dependencies: ServiceLifecycleDependencies): ServiceLifecycle {
  let accepting = true;
  const ready = (): boolean => {
    try {
      return accepting && dependencies.configuration.status().ok && dependencies.database.isHealthy();
    } catch {
      return false;
    }
  };
  const shutdown = async (): Promise<number> => {
    accepting = false;
    dependencies.scheduler.stop();
    const drained = (async (): Promise<true> => {
      await dependencies.scheduler.drain?.();
      await closeServer(dependencies.server);
      return true;
    })();
    const completed = await Promise.race([drained, timeoutAfter(dependencies.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS)]);
    if (!completed) return 1;
    dependencies.database.close();
    return 0;
  };
  return { ready, shutdown };
}
