import {
  describe,
  expect,
  it,
  vi
} from "vitest";

import type {
  Request,
  Response
} from "express";

import {
  createMaintenanceWebhookExecution
} from "../src/services/api-maintenance-webhook-execution.js";

import {
  getMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

import type {
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";

vi.mock(
  "../src/services/api-maintenance-request-binding.js",
  () => ({
    getMaintenanceRequestContext: vi.fn()
  })
);

function createResponse() {
  const res = {
    headersSent: false,
    status: vi.fn(),
    json: vi.fn()
  };

  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);

  return res;
}

function createFixture() {
  const execute = vi.fn(
    async (
      _req: Request,
      _workId: string,
      operation: () => Promise<unknown>
    ) => ({
      value: await operation(),
      admissionId: "admission-1"
    })
  );

  const process = vi.fn(
    async () => ({
      status: 200,
      body: { ok: true }
    })
  );

  const handler = createMaintenanceWebhookExecution({
    execution: {
      execute
    } as unknown as ApiMaintenanceRequestExecution,
    workId: "telegram-webhook",
    process
  });

  const req = {} as Request;
  const res = createResponse();

  return { handler, execute, process, req, res };
}

describe("maintenance webhook execution adapter", () => {
  it("rejects missing admission without processing", async () => {
    vi.mocked(getMaintenanceRequestContext)
      .mockImplementationOnce(() => {
        throw new Error("Missing admission");
      });

    const fixture = createFixture();

    await fixture.handler(
      fixture.req,
      fixture.res as unknown as Response,
      vi.fn()
    );

    expect(fixture.res.status).toHaveBeenCalledWith(503);
    expect(fixture.process).not.toHaveBeenCalled();
    expect(fixture.execute).not.toHaveBeenCalled();
  });

  it("publishes a definitive response after execution", async () => {
    vi.mocked(getMaintenanceRequestContext)
      .mockReturnValueOnce({} as never);

    const fixture = createFixture();

    await fixture.handler(
      fixture.req,
      fixture.res as unknown as Response,
      vi.fn()
    );

    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect(fixture.res.status).toHaveBeenCalledWith(200);
    expect(fixture.res.json).toHaveBeenCalledWith({
      ok: true
    });
  });

  it("withholds response while execution remains pending", async () => {
    vi.mocked(getMaintenanceRequestContext)
      .mockReturnValueOnce({} as never);

    let release!: () => void;

    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    const fixture = createFixture();

    fixture.execute.mockImplementationOnce(
      async (
        _req: Request,
        _workId: string,
        operation: () => Promise<unknown>
      ) => {
        const value = await operation();
        await gate;
        return {
          value,
          admissionId: "admission-1"
        };
      }
    );

    const pending = fixture.handler(
      fixture.req,
      fixture.res as unknown as Response,
      vi.fn()
    );

    await vi.waitFor(() => {
      expect(fixture.process).toHaveBeenCalledTimes(1);
    });

    expect(fixture.res.status).not.toHaveBeenCalled();

    release();
    await pending;

    expect(fixture.res.status).toHaveBeenCalledWith(200);
  });

  it("fails closed when processing is uncertain", async () => {
    vi.mocked(getMaintenanceRequestContext)
      .mockReturnValueOnce({} as never);

    const fixture = createFixture();

    fixture.process.mockRejectedValueOnce(
      new Error("Processing uncertain")
    );

    await fixture.handler(
      fixture.req,
      fixture.res as unknown as Response,
      vi.fn()
    );

    expect(fixture.res.status).toHaveBeenCalledWith(503);
    expect(fixture.res.status).not.toHaveBeenCalledWith(200);
  });

  it("fails closed when durable completion fails", async () => {
    vi.mocked(getMaintenanceRequestContext)
      .mockReturnValueOnce({} as never);

    const fixture = createFixture();

    fixture.execute.mockRejectedValueOnce(
      new Error("Completion uncertain")
    );

    await fixture.handler(
      fixture.req,
      fixture.res as unknown as Response,
      vi.fn()
    );

    expect(fixture.res.status).toHaveBeenCalledWith(503);
    expect(fixture.res.status).not.toHaveBeenCalledWith(200);
  });

  it("does not retry processing after failure", async () => {
    vi.mocked(getMaintenanceRequestContext)
      .mockReturnValueOnce({} as never);

    const fixture = createFixture();

    fixture.process.mockRejectedValueOnce(
      new Error("Telegram outcome uncertain")
    );

    await fixture.handler(
      fixture.req,
      fixture.res as unknown as Response,
      vi.fn()
    );

    expect(fixture.process).toHaveBeenCalledTimes(1);
  });

  it("rejects an empty work identifier", () => {
    expect(() =>
      createMaintenanceWebhookExecution({
        execution: {} as ApiMaintenanceRequestExecution,
        workId: " ",
        process: async () => ({
          status: 200,
          body: { ok: true }
        })
      })
    ).toThrow("Maintenance webhook work ID is required");
  });
});