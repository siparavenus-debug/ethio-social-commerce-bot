import { describe, expect, it, vi } from "vitest";

const authenticationMocks = vi.hoisted(() => ({
  authenticateUser: vi.fn(() => {
    throw new Error(
      "Authentication must not execute during inactive wiring."
    );
  }),

  createAuthToken: vi.fn(() => {
    throw new Error(
      "Token creation must not execute during inactive wiring."
    );
  })
}));

vi.mock("../src/services/auth.js", () => ({
  authenticateUser: authenticationMocks.authenticateUser,
  createAuthToken: authenticationMocks.createAuthToken
}));

import type {
  ApiMaintenanceRuntime
} from "../src/services/api-maintenance-runtime.js";

import {
  createMaintenanceMerchantLoginWiring
} from "../src/services/api-maintenance-merchant-login-wiring.js";

describe(
  "maintenance merchant login wiring — inactive composition",
  () => {
    it("constructs distinct handlers without activating admission", () => {
      const runtime = {
        middlewareExecution: {
          execute: vi.fn()
        },
        loginExecution: {
          execute: vi.fn()
        },
        admissionMiddleware: vi.fn()
      } as unknown as ApiMaintenanceRuntime;

      const wiring =
        createMaintenanceMerchantLoginWiring(runtime);

      expect(typeof wiring.generalApiLimiter)
        .toBe("function");

      expect(typeof wiring.outerLoginLimiter)
        .toBe("function");

      expect(wiring.generalApiLimiter)
        .not.toBe(wiring.outerLoginLimiter);

      expect(wiring.generalApiLimiter)
        .not.toBe(wiring.sharedLoginLimiter);

      expect(typeof wiring.sharedLoginLimiter)
        .toBe("function");

      expect(typeof wiring.merchantLoginHandler)
        .toBe("function");

      expect(wiring.outerLoginLimiter)
        .not.toBe(wiring.sharedLoginLimiter);

      expect(wiring.outerLoginLimiter)
        .not.toBe(wiring.merchantLoginHandler);

      expect(wiring.sharedLoginLimiter)
        .not.toBe(wiring.merchantLoginHandler);

      expect(runtime.admissionMiddleware)
        .not.toHaveBeenCalled();

      expect(runtime.middlewareExecution.execute)
        .not.toHaveBeenCalled();

      expect(runtime.loginExecution.execute)
        .not.toHaveBeenCalled();

      expect(authenticationMocks.authenticateUser)
        .not.toHaveBeenCalled();

      expect(authenticationMocks.createAuthToken)
        .not.toHaveBeenCalled();
    });
  }
);