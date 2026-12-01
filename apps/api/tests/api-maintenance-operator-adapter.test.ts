import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

const driver = vi.hoisted(() => ({
  construct: vi.fn(),
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
  on: vi.fn()
}));

vi.mock("pg", () => ({
  Client: class {
    constructor(configuration: unknown) {
      driver.construct(configuration);
    }

    connect = driver.connect;
    query = driver.query;
    end = driver.end;
    on = driver.on;
  }
}));

import {
  executeMaintenanceOperator
} from "../src/services/api-maintenance-operator";

const LOGIN = "api_maintenance_operator_login";

const REQUEST = {
  action: "ACTIVATE" as const,
  reason: "Database-free adapter test"
};

const LOCAL_URL =
  `postgresql://${LOGIN}:test-password@127.0.0.1:55432/operator_test`;

const REMOTE_URL =
  `postgresql://${LOGIN}:test-password@db.example.invalid:5432/operator_test?sslmode=verify-full`;

type AdapterConfiguration = {
  user: string;
  password: string;
  host: string;
  port: number;
  database: string;
  ssl: false | {
    rejectUnauthorized: boolean;
    checkServerIdentity: (
      hostname: string,
      certificate: unknown
    ) => Error | undefined;
  };
};

function configuration(): AdapterConfiguration {
  expect(driver.construct).toHaveBeenCalledTimes(1);

  return driver.construct.mock.calls[0][0] as
    AdapterConfiguration;
}

describe("maintenance operator default connection adapter", () => {
  const savedEnvironment = new Map<string, string>();

  beforeEach(() => {
    vi.resetAllMocks();

    savedEnvironment.clear();

    for (const key of Object.keys(process.env)) {
      if (
        /^PG/i.test(key) ||
        key.toUpperCase() === "NODE_TLS_REJECT_UNAUTHORIZED"
      ) {
        const value = process.env[key];

        if (value !== undefined) {
          savedEnvironment.set(key, value);
        }

        delete process.env[key];
      }
    }

    // No real connection is possible.
    // Stop execution at the mocked connection boundary.
    driver.connect.mockRejectedValue(
      new Error("Mocked connection boundary")
    );

    driver.end.mockResolvedValue(undefined);
    driver.on.mockReturnValue(undefined);
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (
        /^PG/i.test(key) ||
        key.toUpperCase() === "NODE_TLS_REJECT_UNAUTHORIZED"
      ) {
        delete process.env[key];
      }
    }

    for (const [key, value] of savedEnvironment) {
      process.env[key] = value;
    }
  });

  it("constructs explicit connection parameters without forwarding a URL", async () => {
    await executeMaintenanceOperator(REQUEST, LOCAL_URL);

    expect(configuration()).toMatchObject({
      user: LOGIN,
      password: "test-password",
      host: "127.0.0.1",
      port: 55432,
      database: "operator_test",
      ssl: false,
      application_name: "api-maintenance-operator",
      client_encoding: "UTF8",
      statement_timeout: 30000,
      lock_timeout: 5000
    });

    expect(configuration()).not.toHaveProperty(
      "connectionString"
    );

    expect(driver.connect).toHaveBeenCalledTimes(1);
    expect(driver.query).not.toHaveBeenCalled();
    expect(driver.end).toHaveBeenCalledTimes(1);
  });

  it("decodes credentials and database names explicitly", async () => {
    await executeMaintenanceOperator(
      REQUEST,
      `postgresql://${LOGIN}:p%40ss%3Aword@127.0.0.1/operator%5Ftest`
    );

    expect(configuration()).toMatchObject({
      password: "p@ss:word",
      database: "operator_test",
      port: 5432
    });
  });

  it.each([
    "127.0.0.1",
    "[::1]"
  ])("explicitly disables TLS for loopback %s", async (host) => {
    await executeMaintenanceOperator(
      REQUEST,
      `postgresql://${LOGIN}:password@${host}:55432/operator_test?sslmode=disable`
    );

    expect(configuration()).toMatchObject({
      host: host === "[::1]" ? "::1" : host,
      ssl: false
    });
  });

  it("requires certificate verification for remote connections", async () => {
    await executeMaintenanceOperator(REQUEST, REMOTE_URL);

    expect(configuration().ssl).toMatchObject({
      rejectUnauthorized: true,
      checkServerIdentity: expect.any(Function)
    });
  });

  it("verifies the intended remote hostname rather than a supplied alternative", async () => {
    await executeMaintenanceOperator(REQUEST, REMOTE_URL);

    const ssl = configuration().ssl;

    if (!ssl) {
      throw new Error("Expected explicit TLS configuration");
    }

    const matchingCertificate = {
      subject: { CN: "db.example.invalid" },
      subjectaltname: "DNS:db.example.invalid"
    };

    const mismatchingCertificate = {
      subject: { CN: "other.example.invalid" },
      subjectaltname: "DNS:other.example.invalid"
    };

    expect(
      ssl.checkServerIdentity(
        "other.example.invalid",
        matchingCertificate
      )
    ).toBeUndefined();

    expect(
      ssl.checkServerIdentity(
        "other.example.invalid",
        mismatchingCertificate
      )
    ).toBeInstanceOf(Error);
  });

  it("verifies the intended remote IP address", async () => {
    await executeMaintenanceOperator(
      REQUEST,
      `postgresql://${LOGIN}:password@192.0.2.10/operator_test?sslmode=verify-full`
    );

    const ssl = configuration().ssl;

    if (!ssl) {
      throw new Error("Expected explicit TLS configuration");
    }

    expect(
      ssl.checkServerIdentity("192.0.2.20", {
        subject: {},
        subjectaltname: "IP Address:192.0.2.10"
      })
    ).toBeUndefined();

    expect(
      ssl.checkServerIdentity("192.0.2.20", {
        subject: {},
        subjectaltname: "IP Address:192.0.2.20"
      })
    ).toBeInstanceOf(Error);
  });

  it.each([
    "PGHOST",
    "PGPORT",
    "PGUSER",
    "PGPASSWORD",
    "PGDATABASE",
    "PGOPTIONS",
    "PGSSLMODE",
    "PGSERVICE",
    "PGCLIENTENCODING",
    "PGREPLICATION",
    "PGCONNECT_TIMEOUT",
    "PGAPPNAME",
    "NODE_TLS_REJECT_UNAUTHORIZED"
  ])("rejects conflicting environment variable %s", async (key) => {
    process.env[key] = "synthetic-conflict";

    const result = await executeMaintenanceOperator(
      REQUEST,
      LOCAL_URL
    );

    expect(result).toEqual({
      outcome: "REJECTED",
      reasonCode: "INVALID_OPERATOR_CONFIGURATION"
    });

    expect(driver.construct).not.toHaveBeenCalled();
    expect(driver.connect).not.toHaveBeenCalled();
    expect(driver.query).not.toHaveBeenCalled();
    expect(driver.end).not.toHaveBeenCalled();

    expect(process.env[key]).toBe("synthetic-conflict");

    expect(JSON.stringify(result)).not.toContain(
      "synthetic-conflict"
    );
  });

  it("does not modify the environment during valid adapter construction", async () => {
    const before = { ...process.env };

    await executeMaintenanceOperator(REQUEST, LOCAL_URL);

    expect({ ...process.env }).toEqual(before);
  });

  it.each([
    `postgresql://${LOGIN}:password@db.example.invalid/operator_test`,
    `postgresql://${LOGIN}:password@db.example.invalid/operator_test?sslmode=disable`,
    `${LOCAL_URL}?sslmode=require`,
    `${LOCAL_URL}?sslmode=prefer`,
    `${LOCAL_URL}?sslmode=verify-ca`,
    `${LOCAL_URL}?sslmode=disable&sslmode=disable`,
    `${LOCAL_URL}?options=unsafe`,
    `${LOCAL_URL}?host=other.example.invalid`,
    `${LOCAL_URL}?sslmode=disable#fragment`,
    `postgresql://wrong_login:password@127.0.0.1/operator_test`,
    `postgresql://${LOGIN}@127.0.0.1/operator_test`,
    `postgresql://${LOGIN}:password@127.0.0.1/`,
    `postgresql://${LOGIN}:password@127.0.0.1:0/operator_test`,
    `postgresql://${LOGIN}:password@127.0.0.1:65536/operator_test`,
    `postgresql://${LOGIN}:%00@127.0.0.1/operator_test`,
    `postgresql://${LOGIN}:password@127.0.0.1/%00`,
    `postgresql://${LOGIN}:%ZZ@127.0.0.1/operator_test`
  ])("rejects invalid connection configuration %#", async (url) => {
    const result = await executeMaintenanceOperator(
      REQUEST,
      url
    );

    expect(result).toEqual({
      outcome: "REJECTED",
      reasonCode: "INVALID_OPERATOR_CONFIGURATION"
    });

    expect(driver.construct).not.toHaveBeenCalled();
    expect(driver.connect).not.toHaveBeenCalled();
    expect(driver.query).not.toHaveBeenCalled();
  });

  it("preserves sanitized rejection and cleanup after connection failure", async () => {
    const result = await executeMaintenanceOperator(
      REQUEST,
      LOCAL_URL
    );

    expect(result).toEqual({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_CONNECTION_FAILED"
    });

    expect(driver.end).toHaveBeenCalledTimes(1);

    expect(JSON.stringify(result)).not.toContain(
      "Mocked connection boundary"
    );
  });

  it("preserves cleanup warnings without exposing driver errors", async () => {
    driver.end.mockRejectedValue(
      new Error("Synthetic cleanup detail")
    );

    const result = await executeMaintenanceOperator(
      REQUEST,
      LOCAL_URL
    );

    expect(result).toEqual({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_CONNECTION_FAILED",
      cleanupWarning: true
    });

    expect(JSON.stringify(result)).not.toContain(
      "Synthetic cleanup detail"
    );
  });
});
