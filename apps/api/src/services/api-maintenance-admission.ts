
import { Pool } from "pg";

export interface ApiMaintenanceAdmission {
  admissionId: string;
  admittedGeneration: number;
  admissionCapability: string;
}

interface AdmissionRow {
  admission_id: string;
  admitted_generation: number;
  admission_capability: string;
}

export interface AdmissionRequest {
  instanceId: string;
  requestCategory: string;
  leaseSeconds: number;
}


export interface AdmissionQueryClient {
    query<Row = AdmissionRow>(
      sql: string,
      values: readonly unknown[]
    ): Promise<{ rows: Row[] }>;
  }


export function createMaintenanceAdmissionPool(
    connectionString: string
  ): Pool {
    if (!connectionString.trim()) {
      throw new Error(
        "Maintenance database connection is not configured."
      );
    }
  
    return new Pool({
      connectionString,
      max: 5,
      application_name: "api-maintenance-admission"
    });
  }


  export async function withMaintenanceRuntimeClient<T>(
    pool: Pool,
    operation: (client: AdmissionQueryClient) => Promise<T>
  ): Promise<T> {
    const client = await pool.connect();
    let discardConnection = true;
  
    try {
      const identity = await client.query(
        "SELECT session_user AS authenticated_role"
      );
  
      if (
        identity.rows.length !== 1 ||
        identity.rows[0]?.authenticated_role !==
          "api_maintenance_runtime_login"
      ) {
        throw new Error(
          "Unauthorized maintenance database identity."
        );
      }
  
      await client.query("SET ROLE api_maintenance_runtime");
  
      const result = await operation(client);
  
      await client.query("RESET ROLE");
  
      discardConnection = false;
      return result;
    } finally {
      client.release(discardConnection);
    }
  }
  
export async function admitApiRequest(
  client: AdmissionQueryClient,
  request: AdmissionRequest
): Promise<ApiMaintenanceAdmission> {
  if (
    !request.instanceId.trim() ||
    !request.requestCategory.trim() ||
    !Number.isInteger(request.leaseSeconds) ||
    request.leaseSeconds < 1 ||
    request.leaseSeconds > 300
  ) {
    throw new Error("Invalid maintenance admission request.");
  }

  const result = await client.query(
    `SELECT
       admission_id,
       admitted_generation,
       admission_capability
     FROM api_maintenance.admit_api_request($1, $2, $3)`,
    [
      request.instanceId,
      request.requestCategory,
      request.leaseSeconds
    ]
  );

  if (result.rows.length !== 1) {
    throw new Error(
      "Maintenance admission returned an unexpected result."
    );
  }

  const row = result.rows[0];

  if (
    !row ||
    typeof row.admission_id !== "string" ||
    !row.admission_id.trim() ||
    !Number.isInteger(row.admitted_generation) ||
    row.admitted_generation < 0 ||
    row.admitted_generation > 2147483647 ||
    typeof row.admission_capability !== "string" ||
    !/^[0-9a-f]{64}$/.test(row.admission_capability)
  ) {
    throw new Error(
      "Maintenance admission returned invalid credentials."
    );
  }

  return {
    admissionId: row.admission_id,
    admittedGeneration: row.admitted_generation,
    admissionCapability: row.admission_capability
  };
}


export interface AdmissionCredentials {
    admissionId: string;
    admissionCapability: string;
  }
  
  export interface HeartbeatRequest
    extends AdmissionCredentials {
    leaseSeconds: number;
  }
  
  interface HeartbeatRow {
    expires_at: Date;
  }
  
  interface CompletionRow {
    completed: boolean;
  }
  
  function validateAdmissionCredentials(
    credentials: AdmissionCredentials
  ): void {
    if (
      !credentials.admissionId.trim() ||
      !/^[0-9a-f]{64}$/.test(
        credentials.admissionCapability
      )
    ) {
      throw new Error(
        "Invalid maintenance admission credentials."
      );
    }
  }
  
  export async function heartbeatApiRequest(
    client: AdmissionQueryClient,
    request: HeartbeatRequest
  ): Promise<Date> {
    validateAdmissionCredentials(request);
  
    if (
      !Number.isInteger(request.leaseSeconds) ||
      request.leaseSeconds < 1 ||
      request.leaseSeconds > 300
    ) {
      throw new Error(
        "Invalid maintenance admission lease."
      );
    }
  
    const result = await client.query<HeartbeatRow>(
      `SELECT
         api_maintenance.heartbeat_api_request(
           $1, $2, $3
         ) AS expires_at`,
      [
        request.admissionId,
        request.admissionCapability,
        request.leaseSeconds
      ]
    );
  
    if (
      result.rows.length !== 1 ||
      !(result.rows[0]?.expires_at instanceof Date) ||
      Number.isNaN(
        result.rows[0].expires_at.getTime()
      )
    ) {
      throw new Error(
        "Maintenance heartbeat returned an invalid result."
      );
    }
  
    return result.rows[0].expires_at;
  }
  
  export async function completeApiRequest(
    client: AdmissionQueryClient,
    credentials: AdmissionCredentials
  ): Promise<void> {
    validateAdmissionCredentials(credentials);
  
    const result = await client.query<CompletionRow>(
      `SELECT
         api_maintenance.complete_api_request(
           $1, $2
         ) AS completed`,
      [
        credentials.admissionId,
        credentials.admissionCapability
      ]
    );
  
    if (
      result.rows.length !== 1 ||
      result.rows[0]?.completed !== true
    ) {
      throw new Error(
        "Maintenance completion was not confirmed."
      );
    }
  }
  
