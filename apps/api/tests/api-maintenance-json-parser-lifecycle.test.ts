import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { Request } from "express";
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
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";
import {
  bindMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";
import {
  ApiMaintenanceMiddlewareExecution
} from "../src/services/api-maintenance-middleware-execution.js";
import {
  createMaintenanceJsonParser
} from "../src/services/api-maintenance-json-parser.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

function setup(
  completionOperation: () => Promise<void> =
    async () => {}
) {
  const admissionId = `json-lifecycle-${++sequence}`;

  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  coordinator.registerAdmission({
    admissionId,
    admittedGeneration: 1,
    admissionCapability: "a".repeat(64)
  });

  coordinator.markProcessing(admissionId);

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  };

  const attachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler as unknown as
        ApiMaintenanceHeartbeatScheduler
    );

  const attachment = attachments.attach(admissionId);
  const durableCompletion = vi.fn(completionOperation);

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler as unknown as
        ApiMaintenanceHeartbeatScheduler,
      durableCompletion
    );

  const execution =
    new ApiMaintenanceMiddlewareExecution(
      coordinator,
      completion
    );

  const protectedHandler = vi.fn(
    (_req: Request, res: express.Response) => {
      res.status(200).json({ reached: true });
    }
  );

  const app = express();

  app.use((req, _res, next) => {
    bindMaintenanceRequestContext(
      req,
      createMaintenanceRequestContext(
        coordinator,
        attachment
      )
    );
    next();
  });

  app.use(
    createMaintenanceJsonParser({
      execution,
      limit: "100kb"
    })
  );

  app.post("/protected", protectedHandler);

  return {
    app,
    admissionId,
    coordinator,
    attachment,
    durableCompletion,
    protectedHandler
  };
}

type Setup = ReturnType<typeof setup>;

function ownership(context: Setup) {
  return context.coordinator.getOwnership(
    context.admissionId
  ).state;
}

async function start(app: ReturnType<typeof express>) {
  const server: Server = app.listen(
    0,
    "127.0.0.1"
  );

  await new Promise<void>((resolve, reject) => {
    if (server.listening) {
      resolve();
      return;
    }

    server.once("listening", resolve);
    server.once("error", reject);
  });

  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("Test server address unavailable.");
  }

  return {
    server,
    url: `http://127.0.0.1:${address.port}/protected`
  };
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function post(url: string, body: string) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body
  });
}

async function startServer(
  app: ReturnType<typeof express>
) {
  const server = app.listen(0, "127.0.0.1");

  await new Promise<void>((resolve, reject) => {
    if (server.listening) {
      resolve();
      return;
    }

    server.once("listening", resolve);
    server.once("error", reject);
  });

  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("Test server address unavailable.");
  }

  return {
    url: `http://127.0.0.1:${address.port}/protected`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      })
  };
}
describe("maintenance JSON parser real lifecycle — B2-B2-E4-A3", () => {
  it("settles parser work and continues without terminal completion", async () => {
    const context = setup();
    const { server, url } = await start(context.app);

    try {
      const response = await post(
        url,
        '{"name":"valid"}'
      );

      expect(response.status).toBe(200);
      expect(context.protectedHandler)
        .toHaveBeenCalledOnce();

      expect(context.durableCompletion)
        .not.toHaveBeenCalled();

      const snapshot =
        context.attachment.settlement.snapshot();

      expect(snapshot.pendingWorkCount).toBe(0);
      expect(snapshot.registrationClosed).toBe(false);
      expect(snapshot.outcome).toBeNull();
      expect(ownership(context)).toBe("PROCESSING");
    } finally {
      await close(server);
    }
  });

  it("confirms durable completion before returning HTTP 400", async () => {
    const context = setup();
    const { server, url } = await start(context.app);

    try {
      const response = await post(url, '{"name":');

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Invalid JSON body"
      });

      expect(context.protectedHandler)
        .not.toHaveBeenCalled();

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(ownership(context))
        .toBe("COMPLETED_CONFIRMED");

      const snapshot =
        context.attachment.settlement.snapshot();

      expect(snapshot.registrationClosed).toBe(true);
      expect(snapshot.outcome).toBe("FAILED");
      expect(snapshot.pendingWorkCount).toBe(0);
    } finally {
      await close(server);
    }
  });

  it("holds HTTP 400 while durable completion remains pending", async () => {
    let release!: () => void;

    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });

    const context = setup(async () => {
      await pending;
    });

    const { server, url } = await start(context.app);

    try {
      let responseReceived = false;

      const responsePromise = post(
        url,
        '{"name":'
      ).then((response) => {
        responseReceived = true;
        return response;
      });

      await vi.waitFor(() => {
        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();
      });

      expect(responseReceived).toBe(false);
      expect(ownership(context))
        .not.toBe("COMPLETED_CONFIRMED");

      release();

      const response = await responsePromise;

      expect(response.status).toBe(400);
      expect(responseReceived).toBe(true);

      expect(ownership(context))
        .toBe("COMPLETED_CONFIRMED");
    } finally {
      release();
      await close(server);
    }
  });

  it("fails closed when durable completion is uncertain", async () => {
    const context = setup(async () => {
      throw new Error("Durable completion uncertain");
    });

    const { server, url } = await start(context.app);

    try {
      const response = await post(url, '{"name":');

      expect(response.status).toBe(503);
      expect(context.protectedHandler)
        .not.toHaveBeenCalled();

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(ownership(context)).toBe("UNRESOLVED");
    } finally {
      await close(server);
    }
  });

  it("fails closed when maintenance request context is missing", async () => {
    const context = setup();

    const app = express();

    const protectedHandler = vi.fn(
      (_req: Request, res: express.Response) => {
        res.status(200).json({ reached: true });
      }
    );

    const execution =
      new ApiMaintenanceMiddlewareExecution(
        context.coordinator,
        new ApiMaintenanceLifecycleCompletion(
          context.coordinator,
          new ApiMaintenanceLifecycleAttachmentManager(
            context.coordinator,
            {
              start: vi.fn(),
              stop: vi.fn()
            } as unknown as ApiMaintenanceHeartbeatScheduler
          ),
          {
            start: vi.fn(),
            stop: vi.fn()
          } as unknown as ApiMaintenanceHeartbeatScheduler,
          context.durableCompletion
        )
      );

    app.use(
      createMaintenanceJsonParser({
        execution,
        limit: "100kb"
      })
    );

    app.post("/protected", protectedHandler);

    const { server, url } = await start(app);

    try {
      const response = await post(
        url,
        '{"name":"valid"}'
      );

      expect(response.status).toBe(503);
      expect(protectedHandler).not.toHaveBeenCalled();
      expect(context.durableCompletion)
        .not.toHaveBeenCalled();
    } finally {
      await close(server);
    }
  });

  it("isolates concurrent JSON parser admissions", async () => {
    const first = setup();
    const second = setup();

    const firstServer = await startServer(first.app);
    const secondServer = await startServer(second.app);

    try {
      const [firstResult, secondResult] =
        await Promise.all([
          post(firstServer.url, '{"name":'),
          post(secondServer.url, '{"name":')
        ]);

      expect(firstResult.status).toBe(400);
      expect(secondResult.status).toBe(400);

      expect(ownership(first))
        .toBe("COMPLETED_CONFIRMED");

      expect(ownership(second))
        .toBe("COMPLETED_CONFIRMED");

      expect(first.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(second.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(first.protectedHandler)
        .not.toHaveBeenCalled();

      expect(second.protectedHandler)
        .not.toHaveBeenCalled();
    } finally {
      await firstServer.close();
      await secondServer.close();
    }
  });

  it("keeps unknown parser failures unresolved", async () => {
    const context = setup();

    const parser = (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction
    ) => {
      next(new Error("Unknown parser failure"));
    };

    const app = express();

    app.use((req, _res, next) => {
      bindMaintenanceRequestContext(
        req,
        createMaintenanceRequestContext(
          context.coordinator,
          context.attachment
        )
      );

      next();
    });

    const execution =
      new ApiMaintenanceMiddlewareExecution(
        context.coordinator,
        new ApiMaintenanceLifecycleCompletion(
          context.coordinator,
          new ApiMaintenanceLifecycleAttachmentManager(
            context.coordinator,
            {
              start: vi.fn(),
              stop: vi.fn()
            } as unknown as ApiMaintenanceHeartbeatScheduler
          ),
          {
            start: vi.fn(),
            stop: vi.fn()
          } as unknown as ApiMaintenanceHeartbeatScheduler,
          context.durableCompletion
        )
      );

    app.use(
      createMaintenanceJsonParser({
        execution,
        limit: "100kb",
        parser
      })
    );

    const handler = vi.fn(
      (_req: express.Request, res: express.Response) => {
        res.status(200).json({ reached: true });
      }
    );

    app.post("/protected", handler);

    const server = await startServer(app);

    try {
      const result = await post(
        server.url,
        '{"name":"example"}'
      );

      expect(result.status).toBe(503);

      expect(ownership(context))
        .toBe("UNRESOLVED");

      expect(context.durableCompletion)
        .not.toHaveBeenCalled();

      expect(handler).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
  it("blocks parser completion while other work remains pending", async () => {
    const context = setup();

    context.attachment.settlement.registerWork(
      "other-pending-work"
    );

    const server = await startServer(context.app);

    try {
      const result = await post(
        server.url,
        '{"name":'
      );

      expect(result.status).toBe(503);

      expect(context.protectedHandler)
        .not.toHaveBeenCalled();

      expect(context.durableCompletion)
        .not.toHaveBeenCalled();

      expect(ownership(context))
        .not.toBe("COMPLETED_CONFIRMED");

      const snapshot =
        context.attachment.settlement.snapshot();

      expect(snapshot.pendingWorkCount).toBe(1);
      expect(snapshot.registrationClosed).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("prevents duplicate parser terminal completion", async () => {
    const context = setup();
    const server = await startServer(context.app);

    try {
      const result = await post(
        server.url,
        '{"name":'
      );

      expect(result.status).toBe(400);

      expect(ownership(context))
        .toBe("COMPLETED_CONFIRMED");

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();

      const secondCompletion =
        context.coordinator.completeAdmission(
          context.admissionId,
          context.attachment.settlement,
          context.durableCompletion
        );

      await expect(secondCompletion)
        .rejects.toThrow();

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(ownership(context))
        .toBe("COMPLETED_CONFIRMED");
    } finally {
      await server.close();
    }
  });});





describe("HTTP 413 durable lifecycle", () => {
  const oversizedBody = JSON.stringify({
    value: "x".repeat(101 * 1024)
  });

  it("confirms durable completion before returning HTTP 413", async () => {
    const context = setup();
    const { server, url } = await start(context.app);

    try {
      const response = await post(url, oversizedBody);

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({
        error: "Request body too large"
      });

      expect(context.protectedHandler)
        .not.toHaveBeenCalled();

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(ownership(context))
        .toBe("COMPLETED_CONFIRMED");

      const snapshot =
        context.attachment.settlement.snapshot();

      expect(snapshot.registrationClosed).toBe(true);
      expect(snapshot.outcome).toBe("FAILED");
      expect(snapshot.pendingWorkCount).toBe(0);
    } finally {
      await close(server);
    }
  });

  it("holds HTTP 413 while durable completion remains pending", async () => {
    let release!: () => void;

    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });

    const context = setup(async () => {
      await pending;
    });

    const { server, url } = await start(context.app);

    let responseReceived = false;
    let responsePromise: Promise<Response> | undefined;

    try {
      responsePromise = post(url, oversizedBody)
        .then((response) => {
          responseReceived = true;
          return response;
        });

      await vi.waitFor(() => {
        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();
      });

      expect(responseReceived).toBe(false);

      expect(ownership(context))
        .not.toBe("COMPLETED_CONFIRMED");

      expect(context.protectedHandler)
        .not.toHaveBeenCalled();

      release();

      const response = await responsePromise;

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({
        error: "Request body too large"
      });

      expect(responseReceived).toBe(true);

      expect(ownership(context))
        .toBe("COMPLETED_CONFIRMED");

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();
    } finally {
      release();

      if (responsePromise) {
        await responsePromise.catch(() => undefined);
      }

      await close(server);
    }
  });

  it("preserves unresolved ownership when HTTP 413 completion fails", async () => {
    const context = setup(async () => {
      throw new Error("Injected durable completion failure");
    });

    const { server, url } = await start(context.app);

    try {
      const response = await post(url, oversizedBody);

      expect(response.status).toBe(503);

      expect(await response.json()).toEqual({
        error: "Service temporarily unavailable"
      });

      expect(context.protectedHandler)
        .not.toHaveBeenCalled();

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(ownership(context))
        .toBe("UNRESOLVED");
    } finally {
      await close(server);
    }
  });
});
