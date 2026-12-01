import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";

import {
  ApiMaintenanceTerminalOutcome
} from "../src/services/api-maintenance-terminal-outcome.js";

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

  const terminal = new ApiMaintenanceTerminalOutcome(
    { execute } as unknown as
      ApiMaintenanceMiddlewareExecution
  );

  return {
    terminal,
    execute,
    request: {} as Request
  };
}

describe("maintenance terminal outcome — B2-B2-E1", () => {
  it("accepts explicitly verified definitive rejection", async () => {
    const context = setup();

    const result = await context.terminal.execute(
      context.request,
      "parser-rejection",
      async () => ({
        kind: "DEFINITIVE_REJECTION",
        status: 400,
        body: { error: "Malformed JSON" },
        evidence: {
          operationSettled: true,
          downstreamNotStarted: true
        }
      })
    );

    expect(result).toEqual({
      status: 400,
      body: { error: "Malformed JSON" }
    });

    expect(context.execute).toHaveBeenCalledOnce();
  });

  it("rejects unresolved terminal outcome", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "unknown-rejection",
        async () => ({ kind: "UNRESOLVED" })
      )
    ).rejects.toThrow(
      "Maintenance terminal outcome is unresolved."
    );
  });

  it("rejects missing settlement evidence", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "unverified-rejection",
        async () => ({
          kind: "DEFINITIVE_REJECTION",
          status: 429,
          body: { error: "Rate limited" },
          evidence: {
            operationSettled: false,
            downstreamNotStarted: true
          }
        } as never)
      )
    ).rejects.toThrow(
      "Maintenance terminal outcome is unresolved."
    );
  });

  it("rejects missing downstream isolation evidence", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "downstream-uncertain",
        async () => ({
          kind: "DEFINITIVE_REJECTION",
          status: 429,
          body: { error: "Rate limited" },
          evidence: {
            operationSettled: true,
            downstreamNotStarted: false
          }
        } as never)
      )
    ).rejects.toThrow(
      "Maintenance terminal outcome is unresolved."
    );
  });

  it("rejects invalid terminal status", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "invalid-status",
        async () => ({
          kind: "DEFINITIVE_REJECTION",
          status: 200,
          body: { error: "Invalid rejection" },
          evidence: {
            operationSettled: true,
            downstreamNotStarted: true
          }
        })
      )
    ).rejects.toThrow(
      "Maintenance terminal outcome is unresolved."
    );
  });

  it("propagates operation failure", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "operation-failure",
        async () => {
          throw new Error("Uncertain operation");
        }
      )
    ).rejects.toThrow("Uncertain operation");
  });
});
