import express, { type Express, type Request } from "express";
import { createServer } from "node:http";
import { env } from "../../src/config/env.js";
import { createMaintenanceAdmissionPool } from "../../src/services/api-maintenance-admission.js";
import { ApiMaintenanceCoordinator } from "../../src/services/api-maintenance-coordinator.js";
import { createMaintenanceJsonParser } from "../../src/services/api-maintenance-json-parser.js";
import { createMaintenanceOrdinaryRouteChain } from "../../src/services/api-maintenance-ordinary-route-chain.js";
import { createMaintenanceRuntime, type ApiMaintenanceRuntime } from "../../src/services/api-maintenance-runtime.js";
import {
  createApiMaintenanceShutdownOrchestrator,
  type ApiMaintenanceShutdownOutcome
} from "../../src/services/api-maintenance-shutdown-orchestrator.js";

const FALLBACK_POOL_CLEANUP_MS = 4000;

export interface RouteTestHarness {
  baseUrl: string;
  close(): Promise<void>;
}

export async function startRouteTestHarness(
  mount: (app: Express, runtime: ApiMaintenanceRuntime, report: (error: unknown, request: Request) => void) => void
): Promise<RouteTestHarness> {
  const url = new URL(env.apiMaintenanceDatabaseUrl);
  if (
    process.env.NODE_ENV !== "test" || process.env.API_TEST_SUITE !== "standard" ||
    url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" ||
    url.port !== "55433" || url.pathname !== "/ethio_commerce_test" ||
    url.username !== "api_maintenance_runtime_login" || !/^[0-9a-f]{64}$/.test(url.password) ||
    url.search || url.hash
  ) {
    throw new Error("Unexpected test maintenance target");
  }

  const app = express();
  const server = createServer(app);
  const pool = createMaintenanceAdmissionPool(env.apiMaintenanceDatabaseUrl);
  let unresolved = false;
  const report = () => { unresolved = true; };
  let closePoolPromise: Promise<void> | undefined;
  const closePool = () => closePoolPromise ??= Promise.resolve().then(() => pool.end());
  let fallbackPoolPromise: Promise<void> | undefined;
  const closePoolWithDeadline = () => fallbackPoolPromise ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closePool(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Maintenance pool cleanup timed out")), FALLBACK_POOL_CLEANUP_MS);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  })();

  let close = closePoolWithDeadline;
  try {
    const runtime = createMaintenanceRuntime({
      pool,
      coordinator: new ApiMaintenanceCoordinator(),
      allowedOrigins: env.corsAllowedOrigins,
      reportUnresolvedAdmission: report
    });
    let outcome: ApiMaintenanceShutdownOutcome | undefined;
    let exitCode: number | undefined;
    const shutdown = createApiMaintenanceShutdownOrchestrator({
      control: runtime.shutdownControl,
      server: {
        close(callback) {
          if (server.listening) return server.close(callback);
          callback();
        },
        closeAllConnections: () => server.closeAllConnections()
      },
      getActivity: runtime.getShutdownActivitySnapshot,
      closeProcessing: runtime.closeShutdownProcessing,
      // The suite still owns its Prisma client and any fixture cleanup.
      disconnectPrisma: async () => {},
      closeMaintenancePool: closePool,
      reportOutcome: (result) => { outcome = result; },
      exit: (code) => { exitCode = code; }
    });
    let closing: Promise<void> | undefined;
    close = () => closing ??= Promise.resolve().then(async () => {
      try {
        runtime.shutdownControl.beginShutdown("SIGTERM");
        await shutdown.run();
        if (exitCode !== 0 || unresolved || runtime.getShutdownActivitySnapshot().unresolvedAdmissionCount !== 0) {
          throw new Error("Route test maintenance shutdown did not finish cleanly", { cause: outcome });
        }
      } catch (shutdownError) {
        // The orchestrator may fail before it calls the pool callback. If it
        // already started cleanup, preserve its result without starting again.
        if (closePoolPromise === undefined) {
          try {
            await closePoolWithDeadline();
          } catch (cleanupError) {
            throw new AggregateError([shutdownError, cleanupError], "Route shutdown and fallback pool cleanup failed");
          }
        }
        // Closing a pool supplies no evidence that an admission was settled.
        throw shutdownError;
      }
    });

    app.use(runtime.admissionMiddleware);
    app.use(createMaintenanceJsonParser({ execution: runtime.middlewareExecution, limit: "100kb" }));
    mount(app, runtime, report);
    app.use(...createMaintenanceOrdinaryRouteChain(
      runtime, "HTTP unmatched route", [],
      async (_req, res) => { res.status(404).json({ error: "Not found" }); },
      report
    ));
    await new Promise<void>((resolve, reject) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const finish = () => {
        clearTimeout(timer);
        server.off("error", onError);
        server.off("listening", onListening);
      };
      const onError = (error: Error) => { finish(); reject(error); };
      const onListening = () => { finish(); resolve(); };
      controller.signal.addEventListener("abort", () => {
        finish();
        reject(new Error("Route test listener startup timed out"));
      }, { once: true });
      server.once("error", onError);
      server.once("listening", onListening);
      try {
        server.listen({ port: 0, host: "127.0.0.1", signal: controller.signal });
      } catch (error) {
        finish();
        reject(error);
      }
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Invalid test listener");
    return { baseUrl: `http://127.0.0.1:${address.port}`, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Route harness initialization and cleanup failed");
    }
    throw error;
  }
}
