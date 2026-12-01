import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { Request, Response, NextFunction, RequestHandler } from "express";

import {
  createMaintenanceJsonParser
} from "../src/services/api-maintenance-json-parser.js";

import type {
  ApiMaintenanceMiddlewareExecution
} from "../src/services/api-maintenance-middleware-execution.js";

function createTestApp() {
  const execute = vi.fn(
    async (
      _request: Request,
      _workId: string,
      operation: () => Promise<unknown>
    ) => operation()
  );

  const app = express();

  app.use(
    createMaintenanceJsonParser({
      execution: {
        execute
      } as unknown as ApiMaintenanceMiddlewareExecution,
      limit: "100kb"
    })
  );

  const protectedHandler = vi.fn(
    (_req: Request, res: Response) => {
      res.status(200).json({ reached: true });
    }
  );

  app.post("/protected", protectedHandler);

  app.use(
    (
      _error: unknown,
      _req: Request,
      res: Response,
      _next: NextFunction
    ) => {
      res.status(500).json({ error: "Unexpected error" });
    }
  );

  return { app, execute, protectedHandler };
}

async function send(
  app: ReturnType<typeof express>,
  body: string,
  contentType = "application/json"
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

  try {
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Test server address unavailable.");
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}/protected`,
      {
        method: "POST",
        headers: {
          "content-type": contentType
        },
        body
      }
    );

    return {
      status: response.status,
      body: await response.json()
    };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}
describe("maintenance JSON parser — B2-B2-E4-A1", () => {
  it("continues after valid JSON parsing", async () => {
    const context = createTestApp();

    const result = await send(
      context.app,
      '{"name":"example"}'
    );

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ reached: true });
    expect(context.protectedHandler).toHaveBeenCalledOnce();
    expect(context.execute).toHaveBeenCalledOnce();
  });

  it("rejects malformed JSON before protected execution", async () => {
    const context = createTestApp();

    const result = await send(
      context.app,
      '{"name":'
    );

    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      error: "Invalid JSON body"
    });

    expect(context.protectedHandler).not.toHaveBeenCalled();
    expect(context.execute).toHaveBeenCalledOnce();
  });

  it("preserves the 100kb JSON body limit", async () => {
    const context = createTestApp();

    const result = await send(
      context.app,
      JSON.stringify({
        value: "x".repeat(110_000)
      })
    );

    expect(result.status).toBe(413);
    expect(result.body).toEqual({ error: "Request body too large" });
    expect(context.protectedHandler).not.toHaveBeenCalled();
  });

  it("fails closed when middleware execution rejects", async () => {
    const context = createTestApp();

    context.execute.mockRejectedValueOnce(
      new Error("Maintenance execution unavailable")
    );

    const result = await send(
      context.app,
      '{"name":"example"}'
    );

    expect(result.status).toBe(503);
    expect(context.protectedHandler).not.toHaveBeenCalled();
  });
});


describe("maintenance JSON parser callback lifecycle — B2-B2-E4-A2-T", () => {
  function createControlledApp(
    parser: RequestHandler
  ) {
    const execute = vi.fn(
      async (
        _request: Request,
        _workId: string,
        operation: () => Promise<unknown>
      ) => operation()
    );

    const app = express();

    app.use(
      createMaintenanceJsonParser({
        execution: {
          execute
        } as unknown as ApiMaintenanceMiddlewareExecution,
        limit: "100kb",
        parser
      })
    );

    const protectedHandler = vi.fn(
      (_req: Request, res: Response) => {
        res.status(200).json({ reached: true });
      }
    );

    app.post("/protected", protectedHandler);

    return { app, execute, protectedHandler };
  }

  it("fails closed on synchronous duplicate success callbacks", async () => {
    const parser: RequestHandler = (_req, _res, next) => {
      next();
      next();
    };

    const context = createControlledApp(parser);

    const result = await send(
      context.app,
      '{"name":"example"}'
    );

    expect(result.status).toBe(503);
    expect(context.protectedHandler).not.toHaveBeenCalled();
    expect(context.execute).toHaveBeenCalledOnce();
  });

  it("fails closed when a parser throws after its callback", async () => {
    const parser: RequestHandler = (_req, _res, next) => {
      next();
      throw new Error("Parser threw after callback.");
    };

    const context = createControlledApp(parser);

    const result = await send(
      context.app,
      '{"name":"example"}'
    );

    expect(result.status).toBe(503);
    expect(context.protectedHandler).not.toHaveBeenCalled();
    expect(context.execute).toHaveBeenCalledOnce();
  });

  it("fails closed on an unknown parser error", async () => {
    const parser: RequestHandler = (_req, _res, next) => {
      next(new Error("Unknown parser failure."));
    };

    const context = createControlledApp(parser);

    const result = await send(
      context.app,
      '{"name":"example"}'
    );

    expect(result.status).toBe(503);
    expect(context.protectedHandler).not.toHaveBeenCalled();
  });

  it("does not allow a duplicate error callback to confirm rejection", async () => {
    const parser: RequestHandler = (_req, _res, next) => {
      const error = Object.assign(
        new Error("Malformed JSON"),
        {
          status: 400,
          type: "entity.parse.failed"
        }
      );

      next(error);
      next(error);
    };

    const context = createControlledApp(parser);

    const result = await send(
      context.app,
      '{"name":'
    );

    expect(result.status).toBe(503);
    expect(context.protectedHandler).not.toHaveBeenCalled();
  });
});
