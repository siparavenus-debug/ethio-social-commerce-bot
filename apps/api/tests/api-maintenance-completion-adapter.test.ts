import {
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

const mocks = vi.hoisted(() => ({
  completeApiRequest: vi.fn(),
  withMaintenanceRuntimeClient: vi.fn()
}));

vi.mock(
  "../src/services/api-maintenance-admission.js",
  () => ({
    completeApiRequest: mocks.completeApiRequest,
    withMaintenanceRuntimeClient:
      mocks.withMaintenanceRuntimeClient
  })
);

import {
  createMaintenanceCompletionOperation
} from "../src/services/api-maintenance-completion-adapter.js";

import type { Pool } from "pg";

describe("M2 durable-completion adapter — I4-C", () => {
  const pool = {} as Pool;

  beforeEach(() => {
    vi.resetAllMocks();

    mocks.withMaintenanceRuntimeClient.mockImplementation(
      async (_pool, callback) => callback({})
    );

    mocks.completeApiRequest.mockResolvedValue(undefined);
  });

  it("uses the maintenance runtime wrapper", async () => {
    const operation =
      createMaintenanceCompletionOperation(pool);

    await operation("admission-1", "capability-1");

    expect(
      mocks.withMaintenanceRuntimeClient
    ).toHaveBeenCalledTimes(1);

    expect(
      mocks.withMaintenanceRuntimeClient.mock.calls[0][0]
    ).toBe(pool);
  });

  it("passes the exact admission credentials to M2 completion", async () => {
    const operation =
      createMaintenanceCompletionOperation(pool);

    await operation("admission-1", "capability-1");

    expect(mocks.completeApiRequest).toHaveBeenCalledWith(
      expect.anything(),
      {
        admissionId: "admission-1",
        admissionCapability: "capability-1"
      }
    );
  });

  it("propagates an uncertain M2 completion without retry", async () => {
    mocks.completeApiRequest.mockRejectedValue(
      new Error("Uncertain database completion")
    );

    const operation =
      createMaintenanceCompletionOperation(pool);

    await expect(
      operation("admission-1", "capability-1")
    ).rejects.toThrow(
      "Uncertain database completion"
    );

    expect(
      mocks.completeApiRequest
    ).toHaveBeenCalledTimes(1);
  });

  it("does not bypass the maintenance runtime wrapper", async () => {
    mocks.withMaintenanceRuntimeClient.mockRejectedValue(
      new Error("Maintenance runtime role unavailable")
    );

    const operation =
      createMaintenanceCompletionOperation(pool);

    await expect(
      operation("admission-1", "capability-1")
    ).rejects.toThrow(
      "Maintenance runtime role unavailable"
    );

    expect(
      mocks.completeApiRequest
    ).not.toHaveBeenCalled();
  });
});
