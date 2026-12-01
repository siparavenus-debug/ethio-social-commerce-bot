import {
  describe,
  expect,
  it
} from "vitest";

import type {
  Request
} from "express";

import {
  bindMaintenanceRequestContext,
  getMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

import type {
  MaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";

function createRequest(): Request {
  return {} as Request;
}

function createContext(
  admissionId: string
): MaintenanceRequestContext {
  return {
    admissionId,
    work: {} as MaintenanceRequestContext["work"]
  };
}

describe("maintenance request-context binding", () => {
  it("rejects access before context binding", () => {
    const req = createRequest();

    expect(() => {
      getMaintenanceRequestContext(req);
    }).toThrow(
      "Maintenance request context is unavailable."
    );
  });

  it("returns the context bound to a request", () => {
    const req = createRequest();
    const context = createContext("admission-1");

    bindMaintenanceRequestContext(req, context);

    expect(getMaintenanceRequestContext(req))
      .toBe(context);
  });

  it("isolates contexts between requests", () => {
    const requestA = createRequest();
    const requestB = createRequest();

    bindMaintenanceRequestContext(
      requestA,
      createContext("admission-A")
    );

    bindMaintenanceRequestContext(
      requestB,
      createContext("admission-B")
    );

    expect(
      getMaintenanceRequestContext(requestA).admissionId
    ).toBe("admission-A");

    expect(
      getMaintenanceRequestContext(requestB).admissionId
    ).toBe("admission-B");
  });

  it("rejects rebinding the same request", () => {
    const req = createRequest();

    bindMaintenanceRequestContext(
      req,
      createContext("admission-A")
    );

    expect(() => {
      bindMaintenanceRequestContext(
        req,
        createContext("admission-B")
      );
    }).toThrow(
      "Maintenance request context is already bound."
    );

    expect(
      getMaintenanceRequestContext(req).admissionId
    ).toBe("admission-A");
  });

  it("does not expose context through request properties", () => {
    const req = createRequest();

    bindMaintenanceRequestContext(
      req,
      createContext("admission-private")
    );

    expect(Object.keys(req)).toEqual([]);

    expect(JSON.stringify(req)).not.toContain(
      "admission-private"
    );
  });
});
