import dotenv from "dotenv";
import path from "node:path";

dotenv.config({
  path: path.resolve(
    process.cwd(),
    ".env"
  ),
  override: false
});

export function resolveApiPort(
  railwayPort: string | undefined,
  apiPort: string | undefined
): number {
  return Number(
    railwayPort ??
    apiPort ??
    "3000"
  );
}

const port = resolveApiPort(
  process.env.PORT,
  process.env.API_PORT
);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("API_PORT must be a valid TCP port.");
}

const localCorsAllowedOrigins = [
  "http://localhost:5173",
  "http://localhost:5174"
] as const;

export function parseCorsAllowedOrigins(
  value: string | undefined
): string[] {
  if (!value?.trim()) {
    return [...localCorsAllowedOrigins];
  }

  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

const corsAllowedOrigins =
  parseCorsAllowedOrigins(
    process.env.CORS_ALLOWED_ORIGINS
  );

const publicApiBaseUrl =
  process.env.PUBLIC_API_BASE_URL?.trim();

export function getPublicApiBaseUrl(): string {
  if (!publicApiBaseUrl) {
    throw new Error(
      "PUBLIC_API_BASE_URL must be configured before managing Telegram webhooks."
    );
  }

  let parsedUrl: URL;

  try {
    parsedUrl = new URL(
      publicApiBaseUrl
    );
  } catch {
    throw new Error(
      "PUBLIC_API_BASE_URL must be a valid absolute URL."
    );
  }

  if (
    parsedUrl.protocol !== "http:" &&
    parsedUrl.protocol !== "https:"
  ) {
    throw new Error(
      "PUBLIC_API_BASE_URL must use http or https."
    );
  }

  return parsedUrl
    .toString()
    .replace(/\/$/, "");
}

const authSecret =
  process.env.AUTH_SECRET?.trim();

if (!authSecret || authSecret.length < 32) {
  throw new Error(
    "AUTH_SECRET must be configured and contain at least 32 characters."
  );
}

const platformAuthSecret =
  process.env.PLATFORM_AUTH_SECRET?.trim();

if (
  !platformAuthSecret ||
  platformAuthSecret.length < 32
) {
  throw new Error(
    "PLATFORM_AUTH_SECRET must be configured and contain at least 32 characters."
  );
}

export function validateAuthSecretSeparation(
  merchantSecret: string,
  platformSecret: string
): void {
  if (merchantSecret === platformSecret) {
    throw new Error(
      "AUTH_SECRET and PLATFORM_AUTH_SECRET must be different."
    );
  }
}

validateAuthSecretSeparation(
  authSecret,
  platformAuthSecret
);

const deliveryConfirmationSecret =
  process.env.DELIVERY_CONFIRMATION_SECRET?.trim();

if (
  !deliveryConfirmationSecret ||
  deliveryConfirmationSecret.length < 32
) {
  throw new Error(
    "DELIVERY_CONFIRMATION_SECRET must be configured and contain at least 32 characters."
  );
}

const telegramCredentialEncryptionKey =
  process.env.TELEGRAM_CREDENTIAL_ENCRYPTION_KEY?.trim();

if (
  !telegramCredentialEncryptionKey ||
  telegramCredentialEncryptionKey.length < 32
) {
  throw new Error(
    "TELEGRAM_CREDENTIAL_ENCRYPTION_KEY must be configured and contain at least 32 characters."
  );
}

const merchantInvitationEncryptionKey =
  process.env.MERCHANT_INVITATION_ENCRYPTION_KEY?.trim();

if (
  !merchantInvitationEncryptionKey ||
  merchantInvitationEncryptionKey.length < 32
) {
  throw new Error(
    "MERCHANT_INVITATION_ENCRYPTION_KEY must be configured and contain at least 32 characters."
  );
}

if (
  [
    authSecret,
    platformAuthSecret,
    deliveryConfirmationSecret,
    telegramCredentialEncryptionKey
  ].includes(merchantInvitationEncryptionKey)
) {
  throw new Error(
    "MERCHANT_INVITATION_ENCRYPTION_KEY must differ from existing security secrets."
  );
}

const platformBillingTelegramWebhookSecret =
  process.env.PLATFORM_BILLING_TELEGRAM_WEBHOOK_SECRET?.trim();

if (
  platformBillingTelegramWebhookSecret &&
  (
    platformBillingTelegramWebhookSecret.length < 32 ||
    [
      authSecret,
      platformAuthSecret,
      deliveryConfirmationSecret,
      telegramCredentialEncryptionKey,
      merchantInvitationEncryptionKey
    ].includes(platformBillingTelegramWebhookSecret)
  )
) {
  throw new Error(
    "PLATFORM_BILLING_TELEGRAM_WEBHOOK_SECRET must contain at least 32 characters and differ from existing security secrets."
  );
}

const resendApiKey =
  process.env.RESEND_API_KEY?.trim();

const resendFromEmail =
  process.env.RESEND_FROM_EMAIL?.trim();

const merchantActivationBaseUrl =
  process.env.MERCHANT_ACTIVATION_BASE_URL?.trim();

const authTokenTtlSeconds =
  Number(
    process.env.AUTH_TOKEN_TTL_SECONDS ??
    "86400"
  );

if (
  !Number.isInteger(authTokenTtlSeconds) ||
  authTokenTtlSeconds < 300 ||
  authTokenTtlSeconds > 604800
) {
  throw new Error(
    "AUTH_TOKEN_TTL_SECONDS must be an integer between 300 and 604800."
  );
}

const r2AccountId = process.env.R2_ACCOUNT_ID?.trim();
const r2AccessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
const r2SecretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
const r2BucketName = process.env.R2_BUCKET_NAME?.trim();
const r2PublicBaseUrl = process.env.R2_PUBLIC_BASE_URL?.trim();

const r2Configured = Boolean(
  r2AccountId &&
  r2AccessKeyId &&
  r2SecretAccessKey &&
  r2BucketName &&
  r2PublicBaseUrl
);

const r2SettlementBucketName =
  process.env.R2_SETTLEMENT_BUCKET_NAME?.trim();

const r2SettlementConfigured = Boolean(
  r2AccountId &&
  r2AccessKeyId &&
  r2SecretAccessKey &&
  r2SettlementBucketName
);

// Restricted M2 maintenance connection; no fallback to DATABASE_URL.
const apiMaintenanceDatabaseUrl =
  process.env.API_MAINTENANCE_DATABASE_URL?.trim();

if (!apiMaintenanceDatabaseUrl) {
  throw new Error("API_MAINTENANCE_DATABASE_URL is required for durable admission.");
}
if (apiMaintenanceDatabaseUrl === process.env.DATABASE_URL?.trim()) {
  throw new Error("API_MAINTENANCE_DATABASE_URL must not reuse DATABASE_URL.");
}

export const env = {
  apiMaintenanceDatabaseUrl,
  nodeEnv:
    process.env.NODE_ENV ??
    "development",

  apiPort: port,

  corsAllowedOrigins,

  publicApiBaseUrl,

  anthropicApiKey:
    process.env.ANTHROPIC_API_KEY,

  geminiApiKey:
    process.env.GEMINI_API_KEY,

  authSecret,

  platformAuthSecret,

  deliveryConfirmationSecret,

  telegramCredentialEncryptionKey,

  merchantInvitationEncryptionKey,

  platformBillingTelegramWebhookSecret,

  resendApiKey,
  resendFromEmail,
  merchantActivationBaseUrl,

  authTokenTtlSeconds,

  r2AccountId,
  r2AccessKeyId,
  r2SecretAccessKey,
  r2BucketName,
  r2PublicBaseUrl,
  r2Configured,

  r2SettlementBucketName,
  r2SettlementConfigured
} as const;