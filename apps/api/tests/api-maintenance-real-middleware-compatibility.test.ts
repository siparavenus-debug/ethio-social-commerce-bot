import { describe, expect, it } from "vitest";
import express from "express";
import rateLimit from "express-rate-limit";
import type { AddressInfo } from "node:net";

async function withServer(
  configure: (app: express.Express) => void,
  run: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = express();

  configure(app);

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
    const address = server.address() as AddressInfo;

    await run(
      `http://127.0.0.1:${address.port}`
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

describe("real Express middleware compatibility — B2-B2-D", () => {
  it("continues after valid JSON parsing", async () => {
    let reachedHandler = false;

    await withServer(
      (app) => {
        app.use(express.json({ limit: "100kb" }));

        app.post("/test", (_req, res) => {
          reachedHandler = true;
          res.status(200).json({ ok: true });
        });
      },
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/test`, {
          method: "POST",
          headers: {
            "content-type": "application/json"
          },
          body: JSON.stringify({ value: 1 })
        });

        expect(response.status).toBe(200);
        expect(reachedHandler).toBe(true);
      }
    );
  });

  it("blocks protected handler on malformed JSON", async () => {
    let reachedHandler = false;

    await withServer(
      (app) => {
        app.use(express.json({ limit: "100kb" }));

        app.post("/test", (_req, res) => {
          reachedHandler = true;
          res.status(200).json({ ok: true });
        });

        app.use(
          (
            _error: unknown,
            _req: express.Request,
            res: express.Response,
            _next: express.NextFunction
          ) => {
            res.status(400).json({
              error: "Malformed JSON"
            });
          }
        );
      },
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/test`, {
          method: "POST",
          headers: {
            "content-type": "application/json"
          },
          body: '{"invalid":'
        });

        expect(response.status).toBe(400);
        expect(reachedHandler).toBe(false);
      }
    );
  });

  it("continues when rate limit permits a request", async () => {
    let handlerCalls = 0;

    await withServer(
      (app) => {
        app.use(rateLimit({
          windowMs: 60_000,
          limit: 2,
          standardHeaders: "draft-8",
          legacyHeaders: false
        }));

        app.get("/test", (_req, res) => {
          handlerCalls++;
          res.status(200).json({ ok: true });
        });
      },
      async (baseUrl) => {
        const response = await fetch(`${baseUrl}/test`);

        expect(response.status).toBe(200);
        expect(handlerCalls).toBe(1);
      }
    );
  });

  it("terminates rejected rate-limited requests", async () => {
    let handlerCalls = 0;

    await withServer(
      (app) => {
        app.use(rateLimit({
          windowMs: 60_000,
          limit: 1,
          standardHeaders: "draft-8",
          legacyHeaders: false,
          message: {
            error: "Rate limit exceeded"
          }
        }));

        app.get("/test", (_req, res) => {
          handlerCalls++;
          res.status(200).json({ ok: true });
        });
      },
      async (baseUrl) => {
        const first = await fetch(`${baseUrl}/test`);
        const second = await fetch(`${baseUrl}/test`);

        expect(first.status).toBe(200);
        expect(second.status).toBe(429);
        expect(handlerCalls).toBe(1);
      }
    );
  });
});
