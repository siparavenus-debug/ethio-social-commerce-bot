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
  claimId: string | null;
}

function createFixture(options: {
  responseStatus?: number;
  responseBody?: Record<string, unknown>;
  event?: SimulatedEvent;
  claimAvailable?: boolean;
  redemption?: "SUCCESS" | "REJECTED" | "UNCERTAIN";
  send?: "SUCCESS" | "FAIL";
  recordSent?: boolean;
  completionFails?: boolean;
  missingAdmission?: boolean;
} = {}) {
  const event: SimulatedEvent = options.event ?? {
    status: "PROCESSING",
    confirmation: "PENDING",
    claimId: "claim-1"
  };

  const calls: string[] = [];

  const claim = vi.fn(async () => {
    calls.push("claim");
    return options.claimAvailable !== false;
  });

  const redeem = vi.fn(async () => {
    calls.push("redeem");

    if (options.redemption === "UNCERTAIN") {
      throw new Error("Redemption outcome uncertain");
    }

    return options.redemption !== "REJECTED";
  });

  const reserve = vi.fn(async () => {
    calls.push("reserve");

    if (
      event.status !== "PROCESSED" ||
      event.confirmation !== "PENDING"
    ) {
      return false;
    }

    event.confirmation = "SENDING";
    return true;
  });

  const send = vi.fn(async () => {
    calls.push("send");

    if (options.send === "FAIL") {
      throw new Error("Telegram send uncertain");
    }

    return "telegram-message-1";
  });

  const recordSent = vi.fn(async () => {
    calls.push("record-sent");

    if (options.recordSent === false) {
      return false;
    }

    event.confirmation = "SENT";
    return true;
  });

  const handler = vi.fn(async (
    _req: Request,
    res: Response
  ): Promise<void> => {
    if (options.responseStatus !== undefined) {
      res.status(options.responseStatus).json(
        options.responseBody ?? { error: "Rejected" }
      );
      return;
    }

    if (!(await claim())) {
      res.status(200).json({ ok: true });
      return;
    }

    let redeemed: boolean;

    try {
      redeemed = await redeem();
    } catch {
      event.status = "REVIEW_REQUIRED";
      event.claimId = null;

      res.status(503).json({
        error: "Webhook processing unavailable"
      });
      return;
    }

    if (!redeemed) {
      event.status = "REJECTED";
      event.claimId = null;

      res.status(200).json({ ok: true });
      return;
    }

    event.status = "PROCESSED";
    event.claimId = null;

    if (!(await reserve())) {
      res.status(503).json({
        error: "Confirmation reservation unavailable"
      });
      return;
    }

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
  });

  const execute = vi.fn(
    async (
      _req: Request,
      _workId: string,
      operation: () => Promise<unknown>
    ) => {
      const value = await operation();

      calls.push("maintenance-completion");

      if (options.completionFails) {
        throw new Error("Maintenance completion uncertain");
      }

      return {
        value,
        admissionId: "admission-1"
      };
    }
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
      workIdPrefix: "platform-billing-telegram",
      handler
    });

  async function run() {
    if (options.missingAdmission) {
      vi.mocked(getMaintenanceRequestContext)
        .mockImplementationOnce(() => {
          throw new Error("Missing admission");
        });
    }

    await endpoint(
      {} as Request,
      response as unknown as Response,
      vi.fn()
    );

    return {
      status: response.status.mock.lastCall?.[0],
      body: response.json.mock.lastCall?.[0]
    };
  }

  return {
    run,
    event,
    calls,
    claim,
    redeem,
    reserve,
    send,
    recordSent,
    handler,
    execute
  };
}

describe(
  "platform-billing Telegram maintenance compatibility",
  () => {
    it.each([
      [401, { error: "Unauthorized" }],
      [404, { error: "Not found" }],
      [400, { error: "Invalid Telegram update" }]
    ])(
      "preserves HTTP %i rejection",
      async (status, body) => {
        const f = createFixture({
          responseStatus: status,
          responseBody: body
        });

        expect(await f.run()).toEqual({
          status,
          body
        });

        expect(f.claim).not.toHaveBeenCalled();
        expect(f.send).not.toHaveBeenCalled();
      }
    );

    it("preserves ignored update acknowledgment", async () => {
      const f = createFixture({
        responseStatus: 200,
        responseBody: { ok: true }
      });

      expect(await f.run()).toEqual({
        status: 200,
        body: { ok: true }
      });

      expect(f.claim).not.toHaveBeenCalled();
    });

    it("does not redeem or send on duplicate claim", async () => {
      const f = createFixture({
        claimAvailable: false
      });

      expect((await f.run()).status).toBe(200);
      expect(f.redeem).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    });

    it("retains redemption uncertainty for review", async () => {
      const f = createFixture({
        redemption: "UNCERTAIN"
      });

      expect((await f.run()).status).toBe(503);
      expect(f.event.status).toBe("REVIEW_REQUIRED");
      expect(f.event.claimId).toBeNull();
      expect(f.send).not.toHaveBeenCalled();
    });

    it("preserves definitive redemption rejection", async () => {
      const f = createFixture({
        redemption: "REJECTED"
      });

      expect((await f.run()).status).toBe(200);
      expect(f.event.status).toBe("REJECTED");
      expect(f.send).not.toHaveBeenCalled();
    });

    it("reserves confirmation before sending", async () => {
      const f = createFixture();

      expect((await f.run()).status).toBe(200);
      expect(f.event.confirmation).toBe("SENT");

      expect(f.calls.indexOf("reserve"))
        .toBeLessThan(f.calls.indexOf("send"));

      expect(f.calls.indexOf("record-sent"))
        .toBeLessThan(
          f.calls.indexOf("maintenance-completion")
        );
    });

    it("does not retry an uncertain confirmation send", async () => {
      const f = createFixture({
        send: "FAIL"
      });

      expect((await f.run()).status).toBe(503);
      expect(f.event.confirmation)
        .toBe("REVIEW_REQUIRED");
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.recordSent).not.toHaveBeenCalled();
    });

    it("does not acknowledge failed SENT recording", async () => {
      const f = createFixture({
        recordSent: false
      });

      expect((await f.run()).status).toBe(503);
      expect(f.event.confirmation).toBe("SENDING");
      expect(f.send).toHaveBeenCalledTimes(1);
    });

    it("withholds success after maintenance completion failure", async () => {
      const f = createFixture({
        completionFails: true
      });

      expect((await f.run()).status).toBe(503);

      // Business delivery may have succeeded even though
      // maintenance completion did not.
      expect(f.event.confirmation).toBe("SENT");
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.execute).toHaveBeenCalledTimes(1);
    });

    it("prevents processing without admission", async () => {
      const f = createFixture({
        missingAdmission: true
      });

      expect((await f.run()).status).toBe(503);
      expect(f.handler).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.claim).not.toHaveBeenCalled();
    });
  }
);