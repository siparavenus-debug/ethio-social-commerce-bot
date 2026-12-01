import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";

import {
  ApiMaintenanceExpressBridge
} from "../src/services/api-maintenance-express-bridge.js";

import type {
  ApiMaintenanceMiddlewareExecution
} from "../src/services/api-maintenance-middleware-execution.js";

function setup() {
  const execute = vi.fn(
    async (
      _request: Request,
      _workId: string,
      operation: () => Promise<unknown>
    ) => operation()
  );

  const bridge = new ApiMaintenanceExpressBridge(
    { execute } as unknown as
      ApiMaintenanceMiddlewareExecution
  );

  const request = {} as Request;

  return { bridge, execute, request };
}

describe("maintenance Express bridge — B2-B2-B", () => {
  it("continues after qualified middleware calls next", async () => {
    const { bridge, execute, request } = setup();

    await bridge.execute(
      request,
      "qualified-middleware",
      async (_request, next) => {
        next();
      }
    );

    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[1])
      .toBe("qualified-middleware");
  });

  it("rejects next(error)", async () => {
    const { bridge, request } = setup();

    await expect(
      bridge.execute(
        request,
        "qualified-middleware",
        async (_request, next) => {
          next(new Error("Middleware failed"));
        }
      )
    ).rejects.toThrow("Middleware failed");
  });

  it("rejects middleware promise failures", async () => {
    const { bridge, request } = setup();

    await expect(
      bridge.execute(
        request,
        "qualified-middleware",
        async () => {
          throw new Error("Async middleware failed");
        }
      )
    ).rejects.toThrow("Async middleware failed");
  });

  it("rejects missing continuation", async () => {
    const { bridge, request } = setup();

    await expect(
      bridge.execute(
        request,
        "qualified-middleware",
        async () => {}
      )
    ).rejects.toThrow(
      "Maintenance middleware did not confirm continuation."
    );
  });

  it("rejects duplicate continuation", async () => {
    const { bridge, request } = setup();

    await expect(
      bridge.execute(
        request,
        "qualified-middleware",
        async (_request, next) => {
          next();
          next();
        }
      )
    ).rejects.toThrow(
      "Maintenance middleware called next more than once."
    );
  });

  it("waits for middleware promise completion", async () => {
    const { bridge, request } = setup();

    let release!: () => void;

    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });

    let completed = false;

    const execution = bridge.execute(
      request,
      "qualified-middleware",
      async (_request, next) => {
        next();
        await pending;
        completed = true;
      }
    );

    expect(completed).toBe(false);

    release();
    await execution;

    expect(completed).toBe(true);
  });
});
