import {
  prisma as shutdownPrisma
} from "@ethio-commerce/database";

import {
  createApiMaintenanceShutdownOrchestrator
} from "./services/api-maintenance-shutdown-orchestrator.js";

import {
  registerApiMaintenanceShutdownSignals
} from "./services/api-maintenance-shutdown-signals.js";

import express from "express";
import { createMaintenanceJsonParser } from "./services/api-maintenance-json-parser.js";
import { createMaintenanceOrdinaryRouteChain } from "./services/api-maintenance-ordinary-route-chain.js";
import { createMaintenanceRateLimiter } from "./services/api-maintenance-rate-limiter.js";

import { env } from "./config/env.js";
import { createMaintenanceAdmissionPool } from "./services/api-maintenance-admission.js";
import { ApiMaintenanceCoordinator } from "./services/api-maintenance-coordinator.js";
import { createMaintenanceRuntime } from "./services/api-maintenance-runtime.js";
import {
  isSafeMaintenanceBypass
} from "./middleware/api-maintenance-admission.js";

import { createAuthRouter } from "./routes/auth.js";
import { createPlatformAuthRouter } from "./routes/platform-auth.js";
import { createPlatformAdminRouter } from "./routes/platform-admin.js";
import { createPlatformUsersRouter } from "./routes/platform-users.js";
import { createMerchantsRouter } from "./routes/merchants.js";
import { createMerchantProfileRouter } from "./routes/merchant-profile.js";
import { createProductsRouter } from "./routes/products.js";
import { createCustomersRouter } from "./routes/customers.js";
import { createOrdersRouter } from "./routes/orders.js";
import { createConversationsRouter } from "./routes/conversations.js";
import { createMaintenanceMerchantTelegramRouter } from "./routes/telegram.js";
import { createMerchantTelegramIntegrationRouter } from "./routes/merchant-telegram-integration.js";
import { createPaymentMethodsRouter } from "./routes/payment-methods.js";
import { createPaymentsRouter } from "./routes/payments.js";
import { createMerchantSettlementsRouter } from "./routes/merchant-settlements.js";
import { createMerchantUsersRouter } from "./routes/merchant-users.js";
import { createMerchantBillingTelegramRouter } from "./routes/merchant-billing-telegram.js";
import { createMaintenancePlatformBillingTelegramRouter } from "./routes/platform-billing-telegram.js";

async function start() {
  // Restricted M2 maintenance runtime: never fall back to application credentials.
  const maintenancePool = createMaintenanceAdmissionPool(
    env.apiMaintenanceDatabaseUrl
  );
  const maintenanceRuntime = createMaintenanceRuntime({
    pool: maintenancePool,
    coordinator: new ApiMaintenanceCoordinator(),
    allowedOrigins: env.corsAllowedOrigins,
    reportUnresolvedAdmission: ({ admissionId, reason }) => {
      console.error("Maintenance admission unresolved", { admissionId, reason });
    }
  });
  const app = express();

  /*
   * Trust the reverse proxy / Cloudflare Tunnel.
   *
   * This allows Express to correctly determine the
   * original client IP from X-Forwarded-For.
   *
   * Required for express-rate-limit when the API is
   * accessed through a proxy.
   */
  app.set("trust proxy", 1);

  /*
   * CORS
   *
   * The Authorization header is explicitly allowed
   * because the merchant dashboard uses Bearer tokens.
   */
  app.use((req, res, next) => {
    const origin =
      req.headers.origin;

    if (
      origin &&
      env.corsAllowedOrigins.includes(origin)
    ) {
      res.header(
        "Access-Control-Allow-Origin",
        origin
      );

      res.header(
        "Vary",
        "Origin"
      );
    }

    res.header(
      "Access-Control-Allow-Methods",
      "GET,POST,PUT,PATCH,DELETE,OPTIONS"
    );

    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization"
    );

    if (
      req.method === "OPTIONS" &&
      isSafeMaintenanceBypass(
        req,
        env.corsAllowedOrigins
      )
    ) {
      res.sendStatus(204);
      return;
    }

    next();
  });

  /*
   * General API rate limiting.
   *
   * Protects the API from excessive request bursts
   * while allowing normal merchant-dashboard usage.
   */
  const generalApiLimiter =
    createMaintenanceRateLimiter({
      execution: maintenanceRuntime.middlewareExecution,
      windowMs: 15 * 60 * 1000,
      limit: 300,
      message: {
        error:
          "Too many requests. Please try again later."
      }
    });

  /*
   * Login rate limiting.
   *
   * Login receives a stricter limit because repeated
   * authentication attempts are a common abuse target.
   */
  const loginLimiter =
    createMaintenanceRateLimiter({
      execution: maintenanceRuntime.middlewareExecution,
      windowMs: 15 * 60 * 1000,
      limit: 10,
      message: {
        error:
          "Too many login attempts. Please try again later."
      }
    });

  /*
   * Telegram webhook rate limiting.
   *
   * Telegram webhook traffic is handled separately
   * from authenticated merchant API traffic.
   */
  const telegramWebhookLimiter =
    createMaintenanceRateLimiter({
      execution: maintenanceRuntime.middlewareExecution,
      windowMs: 60 * 1000,
      limit: 60,
      message: {
        error:
          "Too many webhook requests."
      }
    });

  const platformBillingTelegramWebhookLimiter =
    createMaintenanceRateLimiter({
      execution: maintenanceRuntime.middlewareExecution,
      windowMs: 60 * 1000,
      limit: 60,
      message: {
        error: "Too many platform Telegram webhook requests"
      }
    });

  /*
   * Health check.
   *
   * Kept outside the general API rate limiter so it
   * remains available for monitoring.
   */
  app.get(
    "/health",
    (_req, res, next) => {
      if (_req.method !== "GET" || _req.path !== "/health") {
        next();
        return;
      }

      if (
        env.nodeEnv === "test" &&
        process.env.TEST_API_INSTANCE_TOKEN
      ) {
        res.setHeader(
          "X-Test-API-Instance",
          process.env.TEST_API_INSTANCE_TOKEN
        );
      }

      res.json({
        status: "ok",
        service: "api"
      });
    }
  );

  // Durable admission precedes /health/db, webhook parsers and all other routes.
  app.use(maintenanceRuntime.admissionMiddleware);

  /*
   * Database health check.
   */
  app.get(
    "/health/db",
    ...createMaintenanceOrdinaryRouteChain(
      maintenanceRuntime,
      "GET /health/db",
      [],
    async (_req, res) => {
      try {
        const { prisma } =
          await import(
            "@ethio-commerce/database"
          );

        await prisma.$queryRaw`SELECT 1`;

        res.json({
          status: "ok",
          service: "api",
          database: "connected"
        });
      } catch (error) {
        console.error(
          "Database health check failed:",
          error
        );

        res.status(503).json({
          status: "error",
          service: "api",
          database: "unavailable"
        });
      }
    }
      ,
      () => {
        console.error("Maintenance database health unresolved");
      }
    )
  );

  /*
   * Telegram webhook.
   *
   * IMPORTANT:
   *
   * This is mounted BEFORE the general JSON parser.
   * Therefore Telegram gets its own JSON body limit.
   *
   * The webhook itself does not use merchant
   * authentication because Telegram calls it directly.
   */
  app.use(
    "/webhooks/telegram",
    createMaintenanceJsonParser({
      execution: maintenanceRuntime.middlewareExecution,
      limit: "100kb"
    }),
    telegramWebhookLimiter,
    createMaintenanceMerchantTelegramRouter(maintenanceRuntime.requestExecution)
  );

  /*
 * Dedicated platform billing Telegram webhook.
 *
 * Separate from merchant commerce Telegram.
 * Uses independent JSON parsing and rate limiting.
 */
app.use(
  "/webhooks/platform-billing-telegram",
  createMaintenanceJsonParser({
    execution: maintenanceRuntime.middlewareExecution,
    limit: "100kb"
  }),
  platformBillingTelegramWebhookLimiter,
  createMaintenancePlatformBillingTelegramRouter(maintenanceRuntime.requestExecution)
);

  /*
   * General JSON body-size protection.
   *
   * Normal API endpoints should not need large JSON
   * request bodies.
   */
  app.use(
    createMaintenanceJsonParser({
      execution: maintenanceRuntime.middlewareExecution,
      limit: "100kb"
    })
  );

  /*
   * General API rate limiting.
   *
   * Applied to normal API routes after health checks
   * and the separately handled Telegram webhook.
   */
  app.use(
    generalApiLimiter
  );

  /*
   * Authentication routes.
   *
   * Login has an additional stricter limiter.
   */
  app.use(
    "/auth/login",
    loginLimiter
  );

  app.use(
    "/auth",
    createAuthRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance ordinary route unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); })
  );

  /*
 * Platform authentication routes.
 *
 * Platform identity is intentionally separate from
 * merchant identity. There is no public platform
 * registration endpoint.
 */
  app.use(
    "/platform/auth",
    createPlatformAuthRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance platform auth unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); })
  );

  app.use(
    "/platform",
    createPlatformAdminRouter(maintenanceRuntime, (error, request) => {
      console.error("Maintenance platform admin unresolved", {
        path: request.path,
        error: error instanceof Error ? error.message : "unknown"
      });
    })
  );

  app.use(
    "/platform/users",
    createPlatformUsersRouter(maintenanceRuntime, (error, request) => {
      console.error("Maintenance platform users unresolved", {
        path: request.path,
        error: error instanceof Error ? error.message : "unknown"
      });
    })
  );

  /*
   * Protected merchant routes.
   *
   * Authentication is enforced inside the
   * merchant routers themselves.
   */
  app.use(
  "/merchants",
  createMerchantsRouter(maintenanceRuntime, (error, request) => {
    console.error("Maintenance merchants unresolved", {
      path: request.path,
      error: error instanceof Error ? error.message : "unknown"
    });
  })
);

  app.use(
    "/merchants",
    createMerchantProfileRouter(maintenanceRuntime, (error, request) => {
      console.error("Maintenance merchant profile unresolved", {
        path: request.path,
        error: error instanceof Error ? error.message : "unknown"
      });
    })
  );

  app.use("/merchants", createProductsRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance products unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createMerchantUsersRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance merchant users unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createCustomersRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance customers unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createOrdersRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance orders unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createConversationsRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance conversations unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createPaymentMethodsRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance payment methods unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createMerchantTelegramIntegrationRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance merchant Telegram integration unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createPaymentsRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance payments unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createMerchantSettlementsRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance merchant settlements unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  app.use("/merchants", createMerchantBillingTelegramRouter(maintenanceRuntime, (error, request) => { console.error("Maintenance merchant billing Telegram unresolved", { path: request.path, error: error instanceof Error ? error.message : "unknown" }); }));

  // Explicit terminal ownership for unmatched admitted requests.
  app.use(
    ...createMaintenanceOrdinaryRouteChain(
      maintenanceRuntime,
      "HTTP unmatched route",
      [],
      async (_req, res) => {
        res.status(404).json({
          error: "Not found"
        });
      },
      () => {
        console.error("Maintenance unmatched request unresolved");
      }
    )
  );
  console.log(
    `API running on http://localhost:${env.apiPort}`
  );

  const server = app.listen(
    env.apiPort,
    () => {
      console.log(
        `API listening on port ${env.apiPort}`
      );
    }
  );

  const shutdownOrchestrator =
    createApiMaintenanceShutdownOrchestrator({
      control: maintenanceRuntime.shutdownControl,
      server,

      getActivity:
        maintenanceRuntime.getShutdownActivitySnapshot,

      closeProcessing:
        maintenanceRuntime.closeShutdownProcessing,

      disconnectPrisma: () =>
        shutdownPrisma.$disconnect(),

      closeMaintenancePool: () =>
        maintenancePool.end(),

      reportOutcome: (outcome) => {
        const message = JSON.stringify({
          event: "api_maintenance_shutdown",
          ...outcome
        });

        if (outcome.exitCode === 0) {
          console.log(message);
        } else {
          console.error(message);
        }
      },

      exit: (code) => {
        process.exit(code);
      }
    });

  registerApiMaintenanceShutdownSignals({
    control: maintenanceRuntime.shutdownControl,

    onShutdown: () =>
      shutdownOrchestrator.run(),

    onFailure: () => {
      try {
        console.error(JSON.stringify({
          event: "api_maintenance_shutdown",
          reason: "COORDINATION_FAILURE",
          exitCode: 1
        }));
      } finally {
        process.exit(1);
      }
    }
  });
}

start().catch(
  (error) => {
    console.error(
      "Failed to start API:",
      error
    );

    process.exit(1);
  }
);
