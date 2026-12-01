import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

import express from "express";
import type { Request, Response } from "express";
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
    servers.splice(0).map(server =>
      new Promise<void>((resolve, reject) => {
        server.close(error =>
          error ? reject(error) : resolve()
        );
      })
    )
  );
});

function deferred() {
  let release!: () => void;

  const promise = new Promise<void>(resolve => {
    release = resolve;
  });

  return { promise, release };
}

type EventStatus =
  | "PROCESSING"
  | "PROCESSED"
  | "REJECTED"
  | "REVIEW_REQUIRED";

type ConfirmationStatus =
  | "PENDING"
  | "SENDING"
  | "SENT"
  | "REVIEW_REQUIRED";

interface SimulatedEvent {
  status: EventStatus;
  confirmation: ConfirmationStatus;
}

type Scenario =
  | "SUCCESS"
  | "DUPLICATE"
  | "REDEMPTION_UNCERTAIN"
  | "SEND_UNCERTAIN"
  | "RECORDING_FAILURE"
  | "REJECTED";

function createFixture(options: {
  scenario?: Scenario;
  bindAdmission?: boolean;
  completionOperation?: () => Promise<void>;
} = {}) {
  const scenario = options.scenario ?? "SUCCESS";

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

  const event: SimulatedEvent = {
    status: "PROCESSING",
    confirmation: "PENDING"
  };

  const calls: string[] = [];

  const claim = vi.fn(async () => {
    calls.push("claim");
    return scenario !== "DUPLICATE";
  });

  const redeem = vi.fn(async () => {
    calls.push("redeem");

    if (scenario === "REDEMPTION_UNCERTAIN") {
      throw new Error("Redemption uncertain");
    }

    return scenario !== "REJECTED";
  });

  const send = vi.fn(async () => {
    calls.push("send");

    if (scenario === "SEND_UNCERTAIN") {
      throw new Error("Telegram delivery uncertain");
    }

    return "telegram-message-1";
  });

  const recordSent = vi.fn(async () => {
    calls.push("record-sent");

    if (scenario === "RECORDING_FAILURE") {
      return false;
    }

    event.confirmation = "SENT";
    return true;
  });

  const handler = vi.fn(
    async (_req: Request, res: Response): Promise<void> => {
      if (!(await claim())) {
        res.status(200).json({ ok: true });
        return;
      }

      let redeemed: boolean;

      try {
        redeemed = await redeem();
      } catch {
        event.status = "REVIEW_REQUIRED";

        res.status(503).json({
          error: "Webhook processing unavailable"
        });
        return;
      }

      if (!redeemed) {
        event.status = "REJECTED";

        res.status(200).json({ ok: true });
        return;
      }

      event.status = "PROCESSED";

      // Simulates the existing confirmation reservation.
      event.confirmation = "SENDING";
      calls.push("reserve");

      try {
        await send();
      } catch {
        event.confirmation = "REVIEW_REQUIRED";

        res.status(503).json({
          error: "Confirmation delivery unavailable"
        });
        return;
      }

      if (!(await recordSent())) {
        res.status(503).json({
          error: "Confirmation recording unavailable"
        });
        return;
      }

      res.status(200).json({ ok: true });
    }
  );

  const endpoint =
    createMaintenanceWebhookResponseCompatibility({
      execution,
      workIdPrefix: "platform-billing-telegram",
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
      `platform-billing-test-${++sequence}`;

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

  app.post("/billing-webhook-test", endpoint);

  async function start(): Promise<string> {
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
      `${baseUrl}/billing-webhook-test`,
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
    event,
    calls,
    claim,
    redeem,
    send,
    recordSent,
    handler,
    completionOperation,
    coordinator,
    admissionIds
  };
}

describe(
  "platform-billing webhook real maintenance lifecycle",
  () => {
    it("publishes success after maintenance completion", async () => {
      const f = createFixture();
      const baseUrl = await f.start();

      const result = await f.request(baseUrl);

      expect(result).toEqual({
        status: 200,
        body: { ok: true }
      });

      expect(f.event.status).toBe("PROCESSED");
      expect(f.event.confirmation).toBe("SENT");
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it("keeps SENT while maintenance completion is pending", async () => {
      const gate = deferred();

      const f = createFixture({
        completionOperation: () => gate.promise
      });

      const baseUrl = await f.start();

      let published = false;

      const pending = f.request(baseUrl).then(result => {
        published = true;
        return result;
      });

      try {
        await vi.waitFor(() => {
          expect(f.completionOperation)
            .toHaveBeenCalledTimes(1);
        });

        expect(f.event.confirmation).toBe("SENT");
        expect(f.send).toHaveBeenCalledTimes(1);
        expect(published).toBe(false);
      } finally {
        gate.release();
      }

      expect((await pending).status).toBe(200);
      expect(f.send).toHaveBeenCalledTimes(1);
    });

    it("does not reverse SENT after maintenance completion failure", async () => {
      const f = createFixture({
        completionOperation: async () => {
          throw new Error("Maintenance completion failed");
        }
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.event.status).toBe("PROCESSED");
      expect(f.event.confirmation).toBe("SENT");
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it("acknowledges duplicates without redemption or send", async () => {
      const f = createFixture({
        scenario: "DUPLICATE"
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(200);
      expect(f.redeem).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it("preserves redemption uncertainty", async () => {
      const f = createFixture({
        scenario: "REDEMPTION_UNCERTAIN"
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.event.status).toBe("REVIEW_REQUIRED");
      expect(f.send).not.toHaveBeenCalled();

      // A completed maintenance request does not imply
      // successful billing redemption.
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it("preserves rejected redemption", async () => {
      const f = createFixture({
        scenario: "REJECTED"
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(200);
      expect(f.event.status).toBe("REJECTED");
      expect(f.send).not.toHaveBeenCalled();
      expect(f.completionOperation)
        .toHaveBeenCalledTimes(1);
    });

    it("does not retry uncertain Telegram delivery", async () => {
      const f = createFixture({
        scenario: "SEND_UNCERTAIN"
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.event.status).toBe("PROCESSED");
      expect(f.event.confirmation)
        .toBe("REVIEW_REQUIRED");
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.recordSent).not.toHaveBeenCalled();
    });

    it("keeps SENDING after failed SENT recording", async () => {
      const f = createFixture({
        scenario: "RECORDING_FAILURE"
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.event.status).toBe("PROCESSED");
      expect(f.event.confirmation).toBe("SENDING");
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.recordSent).toHaveBeenCalledTimes(1);
    });

    it("prevents all processing without maintenance admission", async () => {
      const f = createFixture({
        bindAdmission: false
      });

      const baseUrl = await f.start();
      const result = await f.request(baseUrl);

      expect(result.status).toBe(503);
      expect(f.handler).not.toHaveBeenCalled();
      expect(f.claim).not.toHaveBeenCalled();
      expect(f.redeem).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(f.completionOperation)
        .not.toHaveBeenCalled();
    });
  }
);