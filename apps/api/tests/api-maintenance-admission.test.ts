
import { describe, expect, it, vi } from "vitest";


import {
    admitApiRequest,
    withMaintenanceRuntimeClient,
    heartbeatApiRequest,
    completeApiRequest,
    type AdmissionQueryClient
  } from "../src/services/api-maintenance-admission.js";
  

const VALID_CAPABILITY = "a".repeat(64);

function createClient(
  rows: Array<{
    admission_id: string;
    admitted_generation: number;
    admission_capability: string;
  }>
) {
  const query = vi.fn().mockResolvedValue({ rows });

  return {
    client: { query } as AdmissionQueryClient,
    query
  };
}

const validRequest = {
  instanceId: "api-instance-1",
  requestCategory: "protected-write",
  leaseSeconds: 60
};

describe("M2-I1 atomic admission service", () => {
  it("returns a database-confirmed admission", async () => {
    const { client, query } = createClient([
      {
        admission_id: "admission-1",
        admitted_generation: 3,
        admission_capability: VALID_CAPABILITY
      }
    ]);

    await expect(
      admitApiRequest(client, validRequest)
    ).resolves.toEqual({
      admissionId: "admission-1",
      admittedGeneration: 3,
      admissionCapability: VALID_CAPABILITY
    });

    expect(query).toHaveBeenCalledOnce();

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        "api_maintenance.admit_api_request($1, $2, $3)"
      ),
      ["api-instance-1", "protected-write", 60]
    );
  });

  it.each([0, -1, 301, 1.5])(
    "rejects invalid lease %s",
    async (leaseSeconds) => {
      const { client, query } = createClient([]);

      await expect(
        admitApiRequest(client, {
          ...validRequest,
          leaseSeconds
        })
      ).rejects.toThrow(
        "Invalid maintenance admission request."
      );

      expect(query).not.toHaveBeenCalled();
    }
  );

  it("rejects an empty instance identifier", async () => {
    const { client, query } = createClient([]);

    await expect(
      admitApiRequest(client, {
        ...validRequest,
        instanceId: " "
      })
    ).rejects.toThrow();

    expect(query).not.toHaveBeenCalled();
  });

  it("rejects an empty request category", async () => {
    const { client, query } = createClient([]);

    await expect(
      admitApiRequest(client, {
        ...validRequest,
        requestCategory: " "
      })
    ).rejects.toThrow();

    expect(query).not.toHaveBeenCalled();
  });

  it("fails closed when the database denies admission", async () => {
    const query = vi.fn().mockRejectedValue(
      new Error("API maintenance admission unavailable")
    );

    const client = { query } as AdmissionQueryClient;

    await expect(
      admitApiRequest(client, validRequest)
    ).rejects.toThrow(
      "API maintenance admission unavailable"
    );
  });

  it("fails closed on database connection failure", async () => {
    const query = vi.fn().mockRejectedValue(
      new Error("Connection unavailable")
    );

    await expect(
      admitApiRequest(
        { query } as AdmissionQueryClient,
        validRequest
      )
    ).rejects.toThrow("Connection unavailable");
  });

  it("rejects a missing database admission result", async () => {
    const { client } = createClient([]);

    await expect(
      admitApiRequest(client, validRequest)
    ).rejects.toThrow(
      "Maintenance admission returned an unexpected result."
    );
  });

  it("rejects multiple database admission results", async () => {
    const row = {
      admission_id: "admission-1",
      admitted_generation: 3,
      admission_capability: VALID_CAPABILITY
    };

    const { client } = createClient([row, row]);

    await expect(
      admitApiRequest(client, validRequest)
    ).rejects.toThrow(
      "Maintenance admission returned an unexpected result."
    );
  });

  it.each([
    ["empty admission identity", { admission_id: "" }],
    ["whitespace admission identity", { admission_id: "   " }],
    ["numeric admission identity", { admission_id: 123 }],
    ["object admission identity", { admission_id: {} }],
    ["null admission identity", { admission_id: null }],
    ["negative generation", { admitted_generation: -1 }],
    ["fractional generation", { admitted_generation: 1.5 }],
    ["NaN generation", { admitted_generation: NaN }],
    ["infinite generation", { admitted_generation: Infinity }],
    ["out-of-range generation", { admitted_generation: 2147483648 }],
    ["unsafe generation", { admitted_generation: Number.MAX_SAFE_INTEGER + 1 }],
    ["string generation", { admitted_generation: "3" }],
    ["null generation", { admitted_generation: null }],
    ["empty capability", { admission_capability: "" }],
    ["uppercase capability", { admission_capability: "A".repeat(64) }],
    ["null capability", { admission_capability: null }],
    ["array capability", { admission_capability: [VALID_CAPABILITY] }],
    ["object capability", {
      admission_capability: {
        toString: () => VALID_CAPABILITY
      }
    }]
  ])("rejects %s in an admission result", async (_name, invalidFields) => {
    const query = vi.fn().mockResolvedValue({
      rows: [{
        admission_id: "admission-1",
        admitted_generation: 3,
        admission_capability: VALID_CAPABILITY,
        ...invalidFields
      }]
    });

    const client = { query } as AdmissionQueryClient;

    await expect(
      admitApiRequest(client, validRequest)
    ).rejects.toThrow(
      "Maintenance admission returned invalid credentials."
    );

    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([null, undefined])(
    "rejects an absent admission row: %s",
    async (row) => {
      const query = vi.fn().mockResolvedValue({
        rows: [row]
      });

      const client = { query } as AdmissionQueryClient;

      await expect(
        admitApiRequest(client, validRequest)
      ).rejects.toThrow(
        "Maintenance admission returned invalid credentials."
      );
    }
  );

  it.each([0, 2147483647])(
    "accepts valid generation boundary %s",
    async (generation) => {
      const query = vi.fn().mockResolvedValue({
        rows: [{
          admission_id: "admission-1",
          admitted_generation: generation,
          admission_capability: VALID_CAPABILITY
        }]
      });

      const client = { query } as AdmissionQueryClient;

      await expect(
        admitApiRequest(client, validRequest)
      ).resolves.toEqual({
        admissionId: "admission-1",
        admittedGeneration: generation,
        admissionCapability: VALID_CAPABILITY
      });
    }
  );

  it("rejects malformed admission credentials", async () => {
    const { client } = createClient([
      {
        admission_id: "admission-1",
        admitted_generation: 3,
        admission_capability: "invalid"
      }
    ]);

    await expect(
      admitApiRequest(client, validRequest)
    ).rejects.toThrow(
      "Maintenance admission returned invalid credentials."
    );
  });


describe("M2-I2 heartbeat and completion", () => {
    const credentials = {
      admissionId: "admission-1",
      admissionCapability: VALID_CAPABILITY
    };
  
    const heartbeatRequest = {
      ...credentials,
      leaseSeconds: 60
    };
  
    function mockClient(rows: unknown[]) {
      const query = vi.fn().mockResolvedValue({ rows });
  
      return {
        client: { query } as AdmissionQueryClient,
        query
      };
    }
  
    describe("heartbeat", () => {
      it("returns the database-confirmed expiration", async () => {
        const expiresAt = new Date("2026-11-19T12:00:00Z");
        const { client, query } = mockClient([
          { expires_at: expiresAt }
        ]);
  
        await expect(
          heartbeatApiRequest(client, heartbeatRequest)
        ).resolves.toEqual(expiresAt);
  
        expect(query).toHaveBeenCalledWith(
          expect.stringContaining(
            "api_maintenance.heartbeat_api_request("
          ),
          ["admission-1", VALID_CAPABILITY, 60]
        );
      });
  
      it.each([1, 300])(
        "accepts lease boundary %s",
        async (leaseSeconds) => {
          const expiresAt = new Date(
            "2026-11-19T12:00:00Z"
          );
          const { client } = mockClient([
            { expires_at: expiresAt }
          ]);
  
          await expect(
            heartbeatApiRequest(client, {
              ...heartbeatRequest,
              leaseSeconds
            })
          ).resolves.toEqual(expiresAt);
        }
      );
  
      it.each([0, -1, 301, 1.5, NaN])(
        "rejects invalid lease %s before querying",
        async (leaseSeconds) => {
          const { client, query } = mockClient([]);
  
          await expect(
            heartbeatApiRequest(client, {
              ...heartbeatRequest,
              leaseSeconds
            })
          ).rejects.toThrow(
            "Invalid maintenance admission lease."
          );
  
          expect(query).not.toHaveBeenCalled();
        }
      );
  
      it.each<{ rows: unknown[] }>([
        { rows: [] },
        { rows: [{ expires_at: null }] },
        { rows: [{ expires_at: "2026-11-19" }] },
        { rows: [{ expires_at: new Date(NaN) }] },
        {
          rows: [
            { expires_at: new Date() },
            { expires_at: new Date() }
          ]
        }
      ])(
        "rejects missing or malformed heartbeat results",
        async (rows) => {
          const { client } = mockClient(rows);
  
          await expect(
            heartbeatApiRequest(client, heartbeatRequest)
          ).rejects.toThrow(
            "Maintenance heartbeat returned an invalid result."
          );
        }
      );
  
      it("propagates database heartbeat rejection", async () => {
        const query = vi.fn().mockRejectedValue(
          new Error("Admission heartbeat unavailable")
        );
  
        await expect(
          heartbeatApiRequest(
            { query } as AdmissionQueryClient,
            heartbeatRequest
          )
        ).rejects.toThrow(
          "Admission heartbeat unavailable"
        );
      });
    });
  
    describe("completion", () => {
      it("requires database-confirmed completion", async () => {
        const { client, query } = mockClient([
          { completed: true }
        ]);
  
        await expect(
          completeApiRequest(client, credentials)
        ).resolves.toBeUndefined();
  
        expect(query).toHaveBeenCalledWith(
          expect.stringContaining(
            "api_maintenance.complete_api_request("
          ),
          ["admission-1", VALID_CAPABILITY]
        );
      });
  
      it.each<{ rows: unknown[] }>([
        { rows: [] },
        { rows: [{ completed: false }] },
        { rows: [{ completed: null }] },
        { rows: [{ completed: "true" }] },
        {
          rows: [
            { completed: true },
            { completed: true }
          ]
        }
      ])(
        "rejects unconfirmed completion",
        async (rows) => {
          const { client } = mockClient(rows);
  
          await expect(
            completeApiRequest(client, credentials)
          ).rejects.toThrow(
            "Maintenance completion was not confirmed."
          );
        }
      );
  
      it("propagates database completion rejection", async () => {
        const query = vi.fn().mockRejectedValue(
          new Error("Admission completion unavailable")
        );
  
        await expect(
          completeApiRequest(
            { query } as AdmissionQueryClient,
            credentials
          )
        ).rejects.toThrow(
          "Admission completion unavailable"
        );
      });
    });
  
    describe("credential validation", () => {
      it.each([
        { admissionId: " ", admissionCapability: VALID_CAPABILITY },
        { admissionId: "admission-1", admissionCapability: "" },
        { admissionId: "admission-1", admissionCapability: "invalid" },
        { admissionId: "admission-1", admissionCapability: "A".repeat(64) }
      ])(
        "rejects invalid credentials before database access",
        async (invalidCredentials) => {
          const { client, query } = mockClient([]);
  
          await expect(
            heartbeatApiRequest(client, {
              ...invalidCredentials,
              leaseSeconds: 60
            })
          ).rejects.toThrow(
            "Invalid maintenance admission credentials."
          );
  
          await expect(
            completeApiRequest(client, invalidCredentials)
          ).rejects.toThrow(
            "Invalid maintenance admission credentials."
          );
  
          expect(query).not.toHaveBeenCalled();
        }
      );
    });
  });
  
  describe("M2-I1 runtime client role enforcement", () => {
    function createRuntimePool() {
      const query = vi.fn();
      const release = vi.fn();
      const client = { query, release };
      const connect = vi.fn().mockResolvedValue(client);
  
      return {
        pool: { connect } as unknown as import("pg").Pool,
        query,
        release,
        connect
      };
    }
  
    const authorizedIdentity = {
      rows: [
        {
          authenticated_role: "api_maintenance_runtime_login"
        }
      ]
    };
  
    it("verifies identity before assuming runtime role", async () => {
      const { pool, query, release } = createRuntimePool();
  
      query
        .mockResolvedValueOnce(authorizedIdentity)
        .mockResolvedValue({ rows: [] });
  
      const operation = vi.fn().mockResolvedValue("admitted");
  
      await expect(
        withMaintenanceRuntimeClient(pool, operation)
      ).resolves.toBe("admitted");
  
      expect(query).toHaveBeenNthCalledWith(
        1,
        "SELECT session_user AS authenticated_role"
      );
  
      expect(query).toHaveBeenNthCalledWith(
        2,
        "SET ROLE api_maintenance_runtime"
      );
  
      expect(operation).toHaveBeenCalledOnce();
  
      expect(query).toHaveBeenNthCalledWith(
        3,
        "RESET ROLE"
      );
  
      expect(release).toHaveBeenCalledWith(false);
    });
  
    it("rejects a privileged or unexpected login", async () => {
      const { pool, query, release } = createRuntimePool();
  
      query.mockResolvedValueOnce({
        rows: [{ authenticated_role: "m1_test_admin" }]
      });
  
      const operation = vi.fn();
  
      await expect(
        withMaintenanceRuntimeClient(pool, operation)
      ).rejects.toThrow(
        "Unauthorized maintenance database identity."
      );
  
      expect(query).toHaveBeenCalledTimes(1);
      expect(operation).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(true);
    });
  
    it("fails closed when identity verification fails", async () => {
      const { pool, query, release } = createRuntimePool();
  
      query.mockRejectedValueOnce(
        new Error("Identity query failed")
      );
  
      const operation = vi.fn();
  
      await expect(
        withMaintenanceRuntimeClient(pool, operation)
      ).rejects.toThrow("Identity query failed");
  
      expect(operation).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(true);
    });
  
    it("does not execute admission when SET ROLE fails", async () => {
      const { pool, query, release } = createRuntimePool();
  
      query
        .mockResolvedValueOnce(authorizedIdentity)
        .mockRejectedValueOnce(
          new Error("SET ROLE denied")
        );
  
      const operation = vi.fn();
  
      await expect(
        withMaintenanceRuntimeClient(pool, operation)
      ).rejects.toThrow("SET ROLE denied");
  
      expect(operation).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(true);
    });
  
    it("discards the connection when admission fails", async () => {
      const { pool, query, release } = createRuntimePool();
  
      query.mockResolvedValue(authorizedIdentity);
  
      const operation = vi.fn().mockRejectedValue(
        new Error("Admission denied")
      );
  
      await expect(
        withMaintenanceRuntimeClient(pool, operation)
      ).rejects.toThrow("Admission denied");
  
      expect(release).toHaveBeenCalledWith(true);
    });
  
    it("discards the connection when RESET ROLE fails", async () => {
      const { pool, query, release } = createRuntimePool();
  
      query
        .mockResolvedValueOnce(authorizedIdentity)
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(
          new Error("RESET ROLE failed")
        );
  
      const operation = vi.fn().mockResolvedValue("admitted");
  
      await expect(
        withMaintenanceRuntimeClient(pool, operation)
      ).rejects.toThrow("RESET ROLE failed");
  
      expect(release).toHaveBeenCalledWith(true);
    });
  
    it("propagates connection acquisition failure", async () => {
      const connect = vi.fn().mockRejectedValue(
        new Error("Connection unavailable")
      );
  
      const pool = {
        connect
      } as unknown as import("pg").Pool;
  
      const operation = vi.fn();
  
      await expect(
        withMaintenanceRuntimeClient(pool, operation)
      ).rejects.toThrow("Connection unavailable");
  
      expect(operation).not.toHaveBeenCalled();
    });
  });  
});
