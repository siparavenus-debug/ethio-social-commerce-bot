import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

import express from "express";
import type {
  Request,
  Response
} from "express";
import type { Server } from "node:http";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceLifecycleAttachmentManager
} from "../src/services/api-maintenance-lifecycle-attachment.js";

import {
  ApiMaintenanceLifecycleCompletion
} from "../src/services/api-maintenance-lifecycle-completion.js";

import type {
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

import {
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";

import {
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";

import {
  bindMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

import {
  createMaintenanceWebhookResponseCompatibility
} from "../src/services/api-maintenance-webhook-response-compatibility.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

const servers: Server[] = [];
let sequence = 0;

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>((resolve, reject) => {
          server.close(error =>
            error ? reject(error) : resolve()
          );
        })
    )
  );
});

function deferred() {
  let resolve!: () => void;

  const promise = new Promise<void>(res => {
    resolve = res;
  });

  return { promise, resolve };
}

type Handler = (
  req: Request,
  res: Response
) => Promise<void>;

function createFixture(options: {
  bindAdmission?: boolean;
  completionOperation?: () => Promise<void>;
  handler?: Handler;
} = {}) {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  } as unknown as ApiMaintenanceHeartbeatScheduler;

  const attachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler
    );

  const completionOperation = vi.fn(
    options.completionOperation ??
      (async () => {})
  );

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler,
      completionOperation
    );

  const execution =
    new ApiMaintenanceRequestExecution(
      completion,
      coordinator
    );

  const handler = vi.fn(
    options.handler ??
      (async (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
      })
  );

  const endpoint =
    createMaintenanceWebhookResponseCompatibility({
      execution,
      workIdPrefix: "merchant-telegram",
      handler
    });

  const admissionIds: string[] = [];

  const app = express();
  app.use(express.json());

  app.use((req, _res, next) => {
    if (options.bindAdmission === false) {
      next();
      return;
    }

    const admissionId =
      `merchant-webhook-${++sequence}`;

    coordinator.registerAdmission({
      admissionId,
      admittedGeneration: 1,
      admissionCapability: "a".repeat(64)
    });

    coordinator.markProcessing(admissionId);

    const attachment =
      attachments.attach(admissionId);

    bindMaintenanceRequestContext(
      req,
      createMaintenanceRequestContext(
        coordinator,
        attachment
      )
    );

    admissionIds.push(admissionId);
    next();
  });

  app.post("/merchant-webhook-test", endpoint);

  async function start() {
    const server = app.listen(0);
    servers.push(server);

    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Test server address unavailable");
    }

    return `http://127.0.0.1:${address.port}`;
  }

  async function request(baseUrl: string) {
    const response = await fetch(
      `${baseUrl}/merchant-webhook-test`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify({
          update_id: 123
        })
      }
    );

    return {
      status: response.status,
      body: await response.json()
    };
  }

  return {
    start,
    request,
    coordinator,
    completionOperation,
    handler,
    admissionIds
  };
}

describe(
  "merchant webhook response real lifecycle compatibility",
  () => {
    it("publishes HTTP 200 after completion", async () => {
      const f = createFixture();
      const baseUrl = await f.start();

      const result = await f.request(baseUrl);

      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      expect(f.handler).toHaveBeenCalledTimes(1);
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it.each([401, 404])(
      "preserves HTTP %i after completion",
      async status => {
        const f = createFixture({
          handler: async (_req, res) => {
            res.status(status).json({
              error: "Rejected"
            });
          }
        });

        const baseUrl = await f.start();
        const result = await f.request(baseUrl);

        expect(result.status).toBe(status);
        expect(f.completionOperation)
          .toHaveBeenCalledTimes(1);
      }
    );

    it("preserves duplicate acknowledgment", async () => {
      const f = createFixture({
        handler: async (_req, res) => {
          res.status(200).json({
            ok: true,
            duplicate: true
          });
        }
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(200);
      expect(result.body).toEqual({
        ok: true,
        duplicate: true
      });
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it("preserves suspended merchant acknowledgment", async () => {
      const f = createFixture({
        handler: async (_req, res) => {
          res.status(200).json({ ok: true });
        }
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(200);
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it("withholds response during completion", async () => {
      const gate = deferred();

      const f = createFixture({
        completionOperation: () => gate.promise
      });

      const baseUrl = await f.start();

      let published = false;

      const pending = f.request(baseUrl).then(
        result => {
          published = true;
          return result;
        }
      );

      try {
        await vi.waitFor(() => {
          expect(f.completionOperation)
            .toHaveBeenCalledTimes(1);
        });

        expect(published).toBe(false);
      } finally {
        gate.resolve();
      }

      const result = await pending;

      expect(result.status).toBe(200);
      expect(published).toBe(true);
    });

    it("fails closed after completion failure", async () => {
      const f = createFixture({
        completionOperation: async () => {
          throw new Error("Completion uncertain");
        }
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.handler).toHaveBeenCalledTimes(1);
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it("retains ownership after uncertain processing", async () => {
      const f = createFixture({
        handler: async () => {
          throw new Error("Processing uncertain");
        }
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.handler).toHaveBeenCalledTimes(1);
      expect(f.completionOperation)
        .not.toHaveBeenCalled();

      expect(f.admissionIds).toHaveLength(1);
      expect(
        f.coordinator.getOwnership(
          f.admissionIds[0]
        )
      ).toBeDefined();
    });

    it("blocks processing without admission", async () => {
      const f = createFixture({
        bindAdmission: false
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.handler).not.toHaveBeenCalled();
      expect(f.completionOperation)
        .not.toHaveBeenCalled();
    });

    it("does not repeat a send after persistence failure", async () => {
      const send = vi.fn(async () => "telegram-message-1");

      const f = createFixture({
        handler: async () => {
          await send();
          throw new Error(
            "Persistence failed after Telegram send"
          );
        }
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(send).toHaveBeenCalledTimes(1);
      expect(f.handler).toHaveBeenCalledTimes(1);
      expect(f.completionOperation)
        .not.toHaveBeenCalled();
    });

    it("fails closed without a terminal response", async () => {
      const f = createFixture({
        handler: async () => {}
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.completionOperation)
        .not.toHaveBeenCalled();
    });

    it("fails closed on multiple terminal responses", async () => {
      const f = createFixture({
        handler: async (_req, res) => {
          res.status(200).json({ ok: true });
          res.status(200).json({ ok: true });
        }
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.completionOperation)
        .not.toHaveBeenCalled();
    });
  }
);