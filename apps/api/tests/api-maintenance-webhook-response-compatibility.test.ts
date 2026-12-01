import {
  beforeEach,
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
  createMaintenanceWebhookResponseCompatibility
} from "../src/services/api-maintenance-webhook-response-compatibility.js";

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

beforeEach(() => {
  vi.resetAllMocks();

  vi.mocked(getMaintenanceRequestContext)
    .mockReturnValue({} as never);
});

function deferred() {
  let release!: () => void;

  const promise = new Promise<void>(resolve => {
    release = resolve;
  });

  return { promise, release };
}

function fixture(
  handler: (
    req: Request,
    res: Response
  ) => Promise<void>
) {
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

  const response = {
    headersSent: false,
    status: vi.fn(),
    json: vi.fn()
  };

  response.status.mockReturnValue(response);
  response.json.mockReturnValue(response);

  const endpoint =
    createMaintenanceWebhookResponseCompatibility({
      execution: {
        execute
      } as unknown as ApiMaintenanceRequestExecution,
      workIdPrefix: "merchant-telegram",
      handler
    });

  const req = {} as Request;

  async function run() {
    await endpoint(
      req,
      response as unknown as Response,
      vi.fn()
    );
  }

  return {
    execute,
    response,
    run
  };
}

describe(
  "maintenance webhook response compatibility",
  () => {
    it("publishes a successful response", async () => {
      const f = fixture(async (_req, res) => {
        res.status(200).json({ ok: true });
      });

      await f.run();

      expect(f.response.status)
        .toHaveBeenCalledWith(200);
      expect(f.response.json)
        .toHaveBeenCalledWith({ ok: true });
    });

    it.each([401, 404])(
      "preserves definitive HTTP %i",
      async code => {
        const f = fixture(async (_req, res) => {
          res.status(code).json({
            error: "Rejected"
          });
        });

        await f.run();

        expect(f.response.status)
          .toHaveBeenCalledWith(code);
      }
    );

    it("preserves duplicate acknowledgment", async () => {
      const f = fixture(async (_req, res) => {
        res.status(200).json({
          ok: true,
          duplicate: true
        });
      });

      await f.run();

      expect(f.response.json)
        .toHaveBeenCalledWith({
          ok: true,
          duplicate: true
        });
    });

    it("preserves suspended merchant acknowledgment", async () => {
      const f = fixture(async (_req, res) => {
        res.status(200).json({
          ok: true
        });
      });

      await f.run();

      expect(f.response.status)
        .toHaveBeenCalledWith(200);
    });

    it("withholds publication until execution resolves", async () => {
      const gate = deferred();

      const f = fixture(async (_req, res) => {
        res.status(200).json({ ok: true });
      });

      f.execute.mockImplementationOnce(
        async (
          _req: Request,
          _id: string,
          operation: () => Promise<unknown>
        ) => {
          const value = await operation();
          await gate.promise;

          return {
            value,
            admissionId: "admission-1"
          };
        }
      );

      const pending = f.run();

      await vi.waitFor(() => {
        expect(f.execute).toHaveBeenCalledOnce();
      });

      expect(f.response.status)
        .not.toHaveBeenCalled();

      gate.release();
      await pending;

      expect(f.response.status)
        .toHaveBeenCalledWith(200);
    });

    it("fails closed after completion failure", async () => {
      const f = fixture(async (_req, res) => {
        res.status(200).json({ ok: true });
      });

      f.execute.mockRejectedValueOnce(
        new Error("Completion uncertain")
      );

      await f.run();

      expect(f.response.status)
        .toHaveBeenCalledWith(503);
      expect(f.response.status)
        .not.toHaveBeenCalledWith(200);
    });

    it("blocks processing without admission", async () => {
      vi.mocked(getMaintenanceRequestContext)
        .mockImplementationOnce(() => {
          throw new Error("Missing admission");
        });

      const handler = vi.fn(async (
        _req: Request,
        res: Response
      ) => {
        res.status(200).json({ ok: true });
      });

      const f = fixture(handler);
      await f.run();

      expect(handler).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.response.status)
        .toHaveBeenCalledWith(503);
    });

    it("fails closed after handler exception", async () => {
      const f = fixture(async () => {
        throw new Error("Processing uncertain");
      });

      await f.run();

      expect(f.response.status)
        .toHaveBeenCalledWith(503);
    });

    it("does not retry a simulated Telegram send", async () => {
      const send = vi.fn(async () => "message-1");

      const f = fixture(async () => {
        await send();
        throw new Error(
          "Database write failed after send"
        );
      });

      await f.run();

      expect(send).toHaveBeenCalledTimes(1);
      expect(f.response.status)
        .toHaveBeenCalledWith(503);
    });

    it("rejects a missing terminal response", async () => {
      const f = fixture(async () => {});

      await f.run();

      expect(f.response.status)
        .toHaveBeenCalledWith(503);
    });

    it("rejects multiple terminal responses", async () => {
      const f = fixture(async (_req, res) => {
        res.status(200).json({ ok: true });
        res.status(200).json({ ok: true });
      });

      await f.run();

      expect(f.response.status)
        .toHaveBeenCalledWith(503);
      expect(f.response.status)
        .not.toHaveBeenCalledWith(200);
    });

    it("rejects unsupported response methods", async () => {
      const f = fixture(async (_req, res) => {
        res.send("unsupported");
      });

      await f.run();

      expect(f.response.status)
        .toHaveBeenCalledWith(503);
    });

    it("uses a distinct work ID per request", async () => {
      const f = fixture(async (_req, res) => {
        res.status(200).json({ ok: true });
      });

      await f.run();
      await f.run();

      const first = f.execute.mock.calls[0][1];
      const second = f.execute.mock.calls[1][1];

      expect(first).toMatch(/^merchant-telegram:/);
      expect(second).toMatch(/^merchant-telegram:/);
      expect(first).not.toBe(second);
    });
  }
);