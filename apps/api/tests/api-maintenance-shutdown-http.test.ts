import express from "express";

import {
  Agent,
  request
} from "node:http";

import type { Socket } from "node:net";
import type { Pool } from "pg";

import {
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  createMaintenanceRuntime
} from "../src/services/api-maintenance-runtime.js";

const ADMISSION_ID =
  "11111111-1111-4111-8111-111111111111";

function sendRequest(
  port: number,
  agent: Agent
): Promise<{
  statusCode: number | undefined;
  body: string;
  socket: Socket;
  reusedSocket: boolean;
}> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1",
      port,
      path: "/protected",
      method: "GET",
      agent
    }, (res) => {
      const socket = res.socket;

      if (!socket) {
        res.resume();
        reject(new Error("HTTP response socket missing."));
        return;
      }

      let body = "";

      res.setEncoding("utf8");

      res.on("data", (chunk: string) => {
        body += chunk;
      });

      res.once("error", reject);

      res.once("aborted", () => {
        reject(new Error("HTTP response aborted."));
      });

      res.once("end", () => {
        resolve({
          statusCode: res.statusCode,
          body,
          socket,
          reusedSocket: req.reusedSocket
        });
      });
    });

    req.once("error", reject);

    req.setTimeout(1500, () => {
      req.destroy(new Error("HTTP test request timed out."));
    });

    req.end();
  });
}

describe("API maintenance shutdown HTTP keep-alive", () => {
  it("rejects protected requests on the same existing TCP connection after cutoff", async () => {
    const query = vi.fn(async (sql: string) => {
      const normalized = sql
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();

      if (
        normalized ===
        "select session_user as authenticated_role"
      ) {
        return {
          rowCount: 1,
          rows: [
            {
              authenticated_role:
                "api_maintenance_runtime_login"
            }
          ]
        };
      }

      if (
        normalized ===
          "set role api_maintenance_runtime" ||
        normalized === "reset role"
      ) {
        return {
          rowCount: 0,
          rows: []
        };
      }

      if (
        normalized.includes(
          "api_maintenance.admit_api_request("
        )
      ) {
        return {
          rowCount: 1,
          rows: [
            {
              admission_id: ADMISSION_ID,
              admitted_generation: 0,
              admission_capability: "a".repeat(64)
            }
          ]
        };
      }

      throw new Error("Unexpected synthetic SQL operation.");
    });

    const release = vi.fn();

    const connect = vi.fn(async () => ({
      query,
      release
    }));

    const pool = {
      connect
    } as unknown as Pool;

    const reportUnresolvedAdmission = vi.fn();

    const runtime = createMaintenanceRuntime({
      pool,
      coordinator: new ApiMaintenanceCoordinator(),
      allowedOrigins: [],
      reportUnresolvedAdmission
    });

    const app = express();

    const protectedHandler = vi.fn();

    const serverSockets: Socket[] = [];

    app.use(runtime.admissionMiddleware);

    app.get("/protected", (req, res) => {
      protectedHandler();
      serverSockets.push(req.socket);

      res.status(200).json({
        ok: true
      });
    });

    const observedSockets: Socket[] = [];

    app.use((_req, res) => {
      res.status(404).end();
    });

    const server = app.listen(0, "127.0.0.1");

    server.on("request", (req) => {
      observedSockets.push(req.socket);
    });

    const connectionCount = vi.fn();

    server.on("connection", connectionCount);

    const agent = new Agent({
      keepAlive: true,
      maxSockets: 1,
      maxFreeSockets: 1
    });

    try {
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
        throw new Error("Loopback server address unavailable.");
      }

      const first = await sendRequest(
        address.port,
        agent
      );

      expect(first.statusCode).toBe(200);
      expect(JSON.parse(first.body)).toEqual({
        ok: true
      });

      expect(first.reusedSocket).toBe(false);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(protectedHandler).toHaveBeenCalledTimes(1);
      expect(connectionCount).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(false);

      expect(
        runtime.coordinator.getOwnership(ADMISSION_ID)
      ).toEqual({
        admissionId: ADMISSION_ID,
        admittedGeneration: 0,
        state: "PROCESSING"
      });

      expect(
        runtime.shutdownControl.getPendingAdmissionCount()
      ).toBe(0);

      const queryCountBeforeCutoff =
        query.mock.calls.length;

      expect(queryCountBeforeCutoff).toBe(4);

      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      expect(
        runtime.shutdownControl.beginShutdown("SIGTERM")
      ).toBe(true);

      expect(server.listening).toBe(true);

      const second = await sendRequest(
        address.port,
        agent
      );

      expect(second.reusedSocket).toBe(true);
      expect(second.socket).toBe(first.socket);

      expect(observedSockets).toHaveLength(2);
      expect(observedSockets[1]).toBe(observedSockets[0]);
      expect(serverSockets[0]).toBe(observedSockets[0]);

      expect(connectionCount).toHaveBeenCalledTimes(1);

      expect(second.statusCode).toBe(503);

      expect(JSON.parse(second.body)).toEqual({
        error: "Maintenance admission unavailable."
      });

      expect(connect).toHaveBeenCalledTimes(1);

      expect(query.mock.calls).toHaveLength(
        queryCountBeforeCutoff
      );

      expect(protectedHandler).toHaveBeenCalledTimes(1);

      expect(
        runtime.shutdownControl.getPendingAdmissionCount()
      ).toBe(0);

      expect(
        runtime.coordinator.getOwnership(ADMISSION_ID).state
      ).toBe("PROCESSING");

      expect(
        runtime.coordinator.getUnresolvedAdmissionCount()
      ).toBe(0);

      expect(
        reportUnresolvedAdmission
      ).not.toHaveBeenCalled();
    } finally {
      runtime.heartbeatScheduler.stop(ADMISSION_ID);

      agent.destroy();

      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });

        server.closeAllConnections();
      });
    }

    expect(server.listening).toBe(false);
  });
});
