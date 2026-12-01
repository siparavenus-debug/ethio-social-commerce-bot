import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

const mocks = vi.hoisted(() => ({
  withMaintenanceRuntimeClient: vi.fn(),
  heartbeatApiRequest: vi.fn()
}));

vi.mock("../src/services/api-maintenance-admission.js", () => ({
  withMaintenanceRuntimeClient:
    mocks.withMaintenanceRuntimeClient,
  heartbeatApiRequest:
    mocks.heartbeatApiRequest
}));

import {
  createMaintenanceHeartbeatOperation
} from "../src/services/api-maintenance-heartbeat-adapter.js";

describe("M2 maintenance heartbeat adapter — I2-B2", () => {
  const admissionId = "test-admission";
  const capability = "d".repeat(64);
  const leaseSeconds = 60;

  const client = { maintenanceClient: true };

  const pool = {
    connect: vi.fn(),
    end: vi.fn()
  } as unknown as Pool;

  beforeEach(() => {
    vi.clearAllMocks();

    mocks.withMaintenanceRuntimeClient.mockImplementation(
      async (_pool, operation) => operation(client)
    );
  });

  it("uses the existing restricted M2 runtime wrapper", async () => {
    const expiry = new Date(Date.now() + 60_000);

    mocks.heartbeatApiRequest.mockResolvedValue(expiry);

    const heartbeat = createMaintenanceHeartbeatOperation(pool);

    await expect(
      heartbeat(admissionId, capability, leaseSeconds)
    ).resolves.toEqual(expiry);

    expect(
      mocks.withMaintenanceRuntimeClient
    ).toHaveBeenCalledTimes(1);

    expect(
      mocks.withMaintenanceRuntimeClient
    ).toHaveBeenCalledWith(
      pool,
      expect.any(Function)
    );

    expect(mocks.heartbeatApiRequest).toHaveBeenCalledWith(
      client,
      {
        admissionId,
        admissionCapability: capability,
        leaseSeconds
      }
    );
  });

  it("propagates uncertain database outcomes without retry", async () => {
    mocks.heartbeatApiRequest.mockRejectedValue(
      new Error("Database heartbeat outcome unknown")
    );

    const heartbeat = createMaintenanceHeartbeatOperation(pool);

    await expect(
      heartbeat(admissionId, capability, leaseSeconds)
    ).rejects.toThrow("Database heartbeat outcome unknown");

    expect(
      mocks.heartbeatApiRequest
    ).toHaveBeenCalledTimes(1);

    expect(
      mocks.withMaintenanceRuntimeClient
    ).toHaveBeenCalledTimes(1);
  });

  it("propagates restricted-runtime failures without retry", async () => {
    mocks.withMaintenanceRuntimeClient.mockRejectedValue(
      new Error("Restricted maintenance role unavailable")
    );

    const heartbeat = createMaintenanceHeartbeatOperation(pool);

    await expect(
      heartbeat(admissionId, capability, leaseSeconds)
    ).rejects.toThrow(
      "Restricted maintenance role unavailable"
    );

    expect(
      mocks.withMaintenanceRuntimeClient
    ).toHaveBeenCalledTimes(1);

    expect(
      mocks.heartbeatApiRequest
    ).not.toHaveBeenCalled();
  });

  it("does not create or close the caller-owned pool", async () => {
    mocks.heartbeatApiRequest.mockResolvedValue(
      new Date(Date.now() + 60_000)
    );

    const heartbeat = createMaintenanceHeartbeatOperation(pool);

    await heartbeat(admissionId, capability, leaseSeconds);

    expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.end).not.toHaveBeenCalled();
  });
});
