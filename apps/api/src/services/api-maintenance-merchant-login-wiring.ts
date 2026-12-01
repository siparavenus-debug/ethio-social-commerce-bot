import type { RequestHandler } from "express";

import {
  authenticateUser,
  createAuthToken
} from "./auth.js";

import type {
  ApiMaintenanceRuntime
} from "./api-maintenance-runtime.js";

import {
  createMaintenanceRateLimiter
} from "./api-maintenance-rate-limiter.js";

import {
  createMaintenanceMerchantLogin
} from "./api-maintenance-merchant-login.js";

export interface MaintenanceMerchantLoginWiring {
  readonly generalApiLimiter: RequestHandler;
  readonly outerLoginLimiter: RequestHandler;
  readonly sharedLoginLimiter: RequestHandler;
  readonly merchantLoginHandler: RequestHandler;
}

export function createMaintenanceMerchantLoginWiring(
  runtime: ApiMaintenanceRuntime
): MaintenanceMerchantLoginWiring {
  const generalApiLimiter =
    createMaintenanceRateLimiter({
      execution: runtime.middlewareExecution,
      windowMs: 15 * 60 * 1000,
      limit: 300,
      message: {
        error:
          "Too many requests. Please try again later."
      }
    });

  const outerLoginLimiter =
    createMaintenanceRateLimiter({
      execution: runtime.middlewareExecution,
      windowMs: 15 * 60 * 1000,
      limit: 10,
      message: {
        error:
          "Too many login attempts. Please try again later."
      }
    });

  const sharedLoginLimiter =
    createMaintenanceRateLimiter({
      execution: runtime.middlewareExecution,
      windowMs: 15 * 60 * 1000,
      limit: 10,
      message: {
        error:
          "Too many login attempts. Please try again later."
      }
    });

  const merchantLoginHandler =
    createMaintenanceMerchantLogin({
      execution: runtime.loginExecution,
      authenticate: authenticateUser,
      createToken: createAuthToken
    });

  return {
    generalApiLimiter,
    outerLoginLimiter,
    sharedLoginLimiter,
    merchantLoginHandler
  };
}