import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { z } from "zod";
import { PROJECT_RE } from "./okf/paths.js";

export interface Logger {
  info(objOrMsg: unknown, msg?: string): void;
  warn(objOrMsg: unknown, msg?: string): void;
  error(objOrMsg: unknown, msg?: string): void;
  debug(objOrMsg: unknown, msg?: string): void;
}

export interface AccessPolicy {
  allowedSubjects: string[];
  allowedEmails: string[];
  requiredGroups: string[];
  groupsClaim: string;
  allowedClientIds: string[];
}

export type ApiKeyPermission = "read" | "write" | "admin";

export interface ApiKey {
  name: string;
  permission: ApiKeyPermission;
  secret: string;
}

export interface ApiKeyConfig {
  header: string;
  keys: ApiKey[];
}

export type AuthConfig =
  | { mode: "none" }
  | {
      mode: "oidc";
      issuer: string;
      audiences: string[];
      jwksUri?: string;
      identityClaims: string[];
      allowInsecureIssuer: boolean;
      access: AccessPolicy;
      /** Public OAuth client the web UI signs in with; unset = dynamic client registration. */
      uiClientId?: string;
      apiKeys: ApiKeyConfig;
    }
  | {
      mode: "api_key";
      apiKeys: ApiKeyConfig;
    };

/** Settings the storage and service layers read; enough for the stdio transport. */
export interface StorageConfig {
  logLevel: string;
  dataDir: string;
  gitBranch: string;
  hubProject: string;
  gitRemoteUrl?: string;
  gitSyncIntervalSeconds: number;
  gitSshKeyPath?: string;
  gitSshKnownHostsPath?: string;
  gitHttpUsername?: string;
  gitHttpPassword?: string;
  /** Local CLI only: env for git child processes (HOME, SSH agent, git config, credential helpers). Unset = isolated HOME under DATA_DIR/home. */
  gitHostEnv?: Record<string, string>;
  maxFileBytes: number;
  maxArchiveBytes: number;
  defaultStaleAfterDays?: number;
  metricsRetentionDays: number;
  projectAccess: Record<string, ProjectAccess>;
}

export interface ProjectAccess {
  readGroups: string[];
  writeGroups: string[];
}

export interface Config extends StorageConfig {
  port: number;
  host: string;
  publicBaseUrl: string;
  auth: AuthConfig;
  scopeNames: {
    read: string;
    write: string;
    admin: string;
  };
  allowUnauthenticatedNetwork: boolean;
  trustProxy: boolean | number | string;
}

export interface LoadOptions {
  /** Local CLI runs: git inherits `env` instead of an isolated HOME. */
  inheritGitEnv?: boolean;
}

/** A whole-string decimal integer env var (rejects `8080junk`, `1x`, `1.5`, and blanks). */
function intEnv(name: string, fallback: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  return z
    .string()
    .default(fallback)
    .refine((v) => /^\d+$/.test(v), { message: `${name} must be a whole decimal integer` })
    .transform(Number)
    .pipe(z.number().int().min(min, `${name} must be >= ${min}`).max(max, `${name} must be <= ${max}`));
}

/** An optional whole-string decimal integer env var; unset or empty string evaluates to undefined. */
function optionalIntEnv(name: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  return z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? undefined : v))
    .pipe(
      z
        .string()
        .refine((v) => /^\d+$/.test(v), { message: `${name} must be a whole decimal integer` })
        .transform(Number)
        .pipe(z.number().int().min(min, `${name} must be >= ${min}`).max(max, `${name} must be <= ${max}`))
        .optional(),
    );
}

function httpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") {
    return true;
  }
  if (isIPv4(normalized)) {
    const octets = normalized.split(".");
    if (octets[0] === "127") {
      return true;
    }
  }
  return false;
}

function parseTrustProxy(val: string | undefined): boolean | number | string {
  if (val === undefined || val === "") {
    return "loopback,linklocal,uniquelocal";
  }
  const trimmed = val.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  return trimmed;
}

function parseList(val: string | undefined): string[] {
  if (!val) return [];
  return val
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const storageEnvShape = {
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATA_DIR: z
    .string()
    .default("/data")
    .refine((v) => v.startsWith("/"), "DATA_DIR must be an absolute path"),
  GIT_BRANCH: z.string().default("main"),
  HUB_PROJECT: z
    .string()
    .default("org")
    .transform((v) => (v.trim() === "" ? "org" : v.trim())),
  GIT_REMOTE_URL: z.string().optional(),
  GIT_SYNC_INTERVAL_SECONDS: intEnv("GIT_SYNC_INTERVAL_SECONDS", "60", 0),
  GIT_SSH_KEY_PATH: z.string().optional(),
  GIT_SSH_KNOWN_HOSTS_PATH: z.string().optional(),
  GIT_HTTP_USERNAME: z.string().optional(),
  GIT_HTTP_PASSWORD: z.string().optional(),
  MAX_FILE_BYTES: intEnv("MAX_FILE_BYTES", "1048576", 1),
  MAX_ARCHIVE_BYTES: intEnv("MAX_ARCHIVE_BYTES", "52428800", 1),
  DEFAULT_STALE_AFTER_DAYS: optionalIntEnv("DEFAULT_STALE_AFTER_DAYS", 1, 36500),
  METRICS_RETENTION_DAYS: intEnv("METRICS_RETENTION_DAYS", "30", 1, 3650),
  PROJECT_ACCESS: z.string().optional(),
  PROJECT_ACCESS_FILE: z.string().optional(),
};

// Strict: a misspelled key would otherwise leave the project open to everyone.
const projectAccessRuleSchema = z.strictObject({
  readGroups: z.array(z.string()).default([]),
  writeGroups: z.array(z.string()).default([]),
});

const projectAccessMapSchema = z.record(z.string(), projectAccessRuleSchema);

function refineProjectAccess(
  data: {
    PROJECT_ACCESS?: string | undefined;
    PROJECT_ACCESS_FILE?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.PROJECT_ACCESS && data.PROJECT_ACCESS_FILE) {
    ctx.addIssue({
      code: "custom",
      path: ["PROJECT_ACCESS"],
      message: "PROJECT_ACCESS and PROJECT_ACCESS_FILE cannot both be set",
    });
    return;
  }

  let jsonStr: string | undefined;
  let targetPath = "PROJECT_ACCESS";

  if (data.PROJECT_ACCESS !== undefined && data.PROJECT_ACCESS.trim() !== "") {
    jsonStr = data.PROJECT_ACCESS;
    targetPath = "PROJECT_ACCESS";
  } else if (data.PROJECT_ACCESS_FILE !== undefined && data.PROJECT_ACCESS_FILE.trim() !== "") {
    targetPath = "PROJECT_ACCESS_FILE";
    try {
      jsonStr = readFileSync(data.PROJECT_ACCESS_FILE, "utf-8");
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        path: ["PROJECT_ACCESS_FILE"],
        message: `could not read PROJECT_ACCESS_FILE: ${(err as Error).message}`,
      });
      return;
    }
  }

  if (jsonStr === undefined) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    ctx.addIssue({
      code: "custom",
      path: [targetPath],
      message: `${targetPath} must be valid JSON`,
    });
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    ctx.addIssue({
      code: "custom",
      path: [targetPath],
      message: `${targetPath} must be a JSON object`,
    });
    return;
  }

  for (const key of Object.keys(parsed)) {
    if (!PROJECT_RE.test(key)) {
      ctx.addIssue({
        code: "custom",
        path: [targetPath, key],
        message: `invalid project name "${key}": must match ${PROJECT_RE}`,
      });
    }
  }

  const result = projectAccessMapSchema.safeParse(parsed);
  if (!result.success) {
    for (const issue of result.error.issues) {
      ctx.addIssue({
        code: "custom",
        path: [targetPath, ...issue.path],
        message: issue.message,
      });
    }
  }
}

function parseProjectAccess(projectAccess?: string, projectAccessFile?: string): Record<string, ProjectAccess> {
  let jsonStr: string | undefined;
  if (projectAccess !== undefined && projectAccess.trim() !== "") {
    jsonStr = projectAccess;
  } else if (projectAccessFile !== undefined && projectAccessFile.trim() !== "") {
    jsonStr = readFileSync(projectAccessFile, "utf-8");
  }
  if (!jsonStr) return {};
  const parsed = JSON.parse(jsonStr);
  return projectAccessMapSchema.parse(parsed);
}

const API_KEY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const API_KEY_HEADER_RE = /^[A-Za-z0-9-]+$/;

interface RawApiKeyEntry {
  name: string;
  permission: string;
  secret: string;
}

function parseApiKeyEntry(entry: string): RawApiKeyEntry | null {
  const firstColon = entry.indexOf(":");
  if (firstColon === -1) return null;
  const secondColon = entry.indexOf(":", firstColon + 1);
  if (secondColon === -1) return null;
  return {
    name: entry.slice(0, firstColon),
    permission: entry.slice(firstColon + 1, secondColon),
    secret: entry.slice(secondColon + 1),
  };
}

export function parseApiKeys(raw: string | undefined): ApiKey[] {
  if (!raw || raw.trim() === "") return [];
  const entries = raw
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  const keys: ApiKey[] = [];
  for (const entry of entries) {
    const parsed = parseApiKeyEntry(entry);
    if (!parsed) continue;
    keys.push({
      name: parsed.name,
      permission: parsed.permission as ApiKeyPermission,
      secret: parsed.secret,
    });
  }
  return keys;
}

function refineApiKeys(
  data: {
    AUTH_MODE?: string | undefined;
    API_KEYS?: string | undefined;
    API_KEY_HEADER?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.API_KEY_HEADER !== undefined) {
    const trimmed = data.API_KEY_HEADER.trim();
    if (!API_KEY_HEADER_RE.test(trimmed)) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEY_HEADER"],
        message: "API_KEY_HEADER must match ^[A-Za-z0-9-]+$",
      });
    } else if (trimmed.toLowerCase() === "authorization") {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEY_HEADER"],
        message: 'API_KEY_HEADER must not be "authorization"',
      });
    }
  }

  if (data.AUTH_MODE === "none") {
    if (data.API_KEYS !== undefined && data.API_KEYS.trim() !== "") {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: "API_KEYS has no effect when AUTH_MODE=none",
      });
    }
    return;
  }

  const rawKeys = data.API_KEYS?.trim();
  if (data.AUTH_MODE === "api_key" && (!rawKeys || rawKeys.length === 0)) {
    ctx.addIssue({
      code: "custom",
      path: ["API_KEYS"],
      message: "API_KEYS is required when AUTH_MODE=api_key",
    });
    return;
  }

  if (!rawKeys || rawKeys.length === 0) {
    return;
  }

  const rawEntries = rawKeys
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e.length > 0);

  if (data.AUTH_MODE === "api_key" && rawEntries.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["API_KEYS"],
      message: "API_KEYS is required when AUTH_MODE=api_key",
    });
    return;
  }

  const seenNames = new Set<string>();
  const seenSecrets = new Set<string>();

  let entryNum = 0;
  for (const entry of rawEntries) {
    entryNum++;
    const parsed = parseApiKeyEntry(entry);

    if (!parsed) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: `entry ${entryNum} is malformed: must be <name>:<permission>:<secret>`,
      });
      continue;
    }

    const { name, permission, secret } = parsed;
    const validName = API_KEY_NAME_RE.test(name);
    const nameLabel = validName ? ` ("${name}")` : "";

    if (!validName) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: `entry ${entryNum} has an invalid name: must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`,
      });
    } else if (seenNames.has(name)) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: `duplicate API key name "${name}"`,
      });
    } else {
      seenNames.add(name);
    }

    if (permission !== "read" && permission !== "write" && permission !== "admin") {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: `entry ${entryNum}${nameLabel} has an invalid permission: must be read, write, or admin`,
      });
    }

    if (secret.length < 32) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: `entry ${entryNum}${nameLabel} secret must be at least 32 characters`,
      });
    }

    if (/\s/.test(secret)) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: `entry ${entryNum}${nameLabel} secret must not contain whitespace`,
      });
    }

    if (secret.includes(",")) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: `entry ${entryNum}${nameLabel} secret must not contain commas`,
      });
    }

    if (seenSecrets.has(secret)) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEYS"],
        message: `duplicate API key secret for entry ${entryNum}${nameLabel}`,
      });
    } else {
      seenSecrets.add(secret);
    }
  }
}

const httpEnvShape = {
  AUTH_MODE: z.enum(["oidc", "none", "api_key"], "AUTH_MODE must be oidc, none, or api_key").default("oidc"),
  API_KEYS: z.string().optional(),
  API_KEY_HEADER: z.string().optional(),
  PORT: intEnv("PORT", "8080", 0, 65535),
  HOST: z.string().default("0.0.0.0"),
  PUBLIC_BASE_URL: z
    .string({ message: "PUBLIC_BASE_URL is required" })
    .refine(httpUrl, "PUBLIC_BASE_URL must be a valid http or https URL"),
  OAUTH_ISSUER: z.string().optional(),
  OAUTH_AUDIENCE: z.string().optional(),
  OAUTH_JWKS_URI: z.string().optional(),
  OAUTH_SCOPE_READ: z.string().default("okf:read"),
  OAUTH_SCOPE_WRITE: z.string().default("okf:write"),
  OAUTH_SCOPE_ADMIN: z.string().default("okf:admin"),
  OAUTH_IDENTITY_CLAIMS: z.string().default("email,preferred_username,sub"),
  OAUTH_ALLOW_INSECURE_ISSUER: z.string().optional(),
  OAUTH_ALLOWED_SUBJECTS: z.string().optional(),
  OAUTH_ALLOWED_EMAILS: z.string().optional(),
  OAUTH_REQUIRED_GROUPS: z.string().optional(),
  OAUTH_GROUPS_CLAIM: z.string().default("groups"),
  OAUTH_ALLOWED_CLIENT_IDS: z.string().optional(),
  ALLOW_UNAUTHENTICATED_NETWORK: z.string().optional(),
  TRUST_PROXY: z.string().optional(),
  OAUTH_UI_CLIENT_ID: z.string().optional(),
};

function isValidGitRemoteUrl(url: string): boolean {
  if (url.startsWith("/") || url.startsWith("https://") || url.startsWith("ssh://") || url.startsWith("file://")) {
    return true;
  }
  if (!url.includes("://")) {
    const at = url.indexOf("@");
    const colon = url.indexOf(":");
    if (at !== -1 && colon !== -1 && at < colon) {
      const slash = url.indexOf("/");
      return slash === -1 || slash > colon;
    }
  }
  return false;
}

function refineGitCredentials(
  data: {
    GIT_HTTP_USERNAME?: string | undefined;
    GIT_HTTP_PASSWORD?: string | undefined;
    GIT_REMOTE_URL?: string | undefined;
    GIT_SSH_KEY_PATH?: string | undefined;
    GIT_SSH_KNOWN_HOSTS_PATH?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (!data || typeof data !== "object") return;
  if (Boolean(data.GIT_HTTP_USERNAME) !== Boolean(data.GIT_HTTP_PASSWORD)) {
    ctx.addIssue({
      code: "custom",
      path: ["GIT_HTTP_USERNAME"],
      message: "GIT_HTTP_USERNAME and GIT_HTTP_PASSWORD must be provided together or neither",
    });
  }
  if (data.GIT_REMOTE_URL !== undefined && !isValidGitRemoteUrl(data.GIT_REMOTE_URL)) {
    ctx.addIssue({
      code: "custom",
      path: ["GIT_REMOTE_URL"],
      message: "GIT_REMOTE_URL must be https://, ssh://, user@host:path, file:// or an absolute path",
    });
  }
  if (data.GIT_SSH_KEY_PATH?.trim() && !data.GIT_SSH_KNOWN_HOSTS_PATH?.trim()) {
    ctx.addIssue({
      code: "custom",
      path: ["GIT_SSH_KNOWN_HOSTS_PATH"],
      message: "GIT_SSH_KNOWN_HOSTS_PATH is required when GIT_SSH_KEY_PATH is set",
    });
  }
}

const rawEnvSchema = z.object({ ...httpEnvShape, ...storageEnvShape }).superRefine(
  (data, ctx) => {
    if (!data || typeof data !== "object") return;
    refineGitCredentials(data, ctx);
    refineProjectAccess(data, ctx);
    refineApiKeys(data, ctx);
    if (data.AUTH_MODE === "none") {
      const isLoopback = isLoopbackHost(data.HOST ?? "0.0.0.0");
      const allowUnauthenticated = data.ALLOW_UNAUTHENTICATED_NETWORK === "true";
      if (!isLoopback && !allowUnauthenticated) {
        ctx.addIssue({
          code: "custom",
          path: ["HOST"],
          message:
            "AUTH_MODE=none requires a loopback HOST (127.0.0.0/8, ::1, localhost); set ALLOW_UNAUTHENTICATED_NETWORK=true only behind a loopback-only port mapping",
        });
      }
    }
    if (
      data.ALLOW_UNAUTHENTICATED_NETWORK !== undefined &&
      data.ALLOW_UNAUTHENTICATED_NETWORK !== "true" &&
      data.ALLOW_UNAUTHENTICATED_NETWORK !== "false"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["ALLOW_UNAUTHENTICATED_NETWORK"],
        message: "ALLOW_UNAUTHENTICATED_NETWORK must be true or false",
      });
    }
    if (data.AUTH_MODE === "oidc") {
      if (data.OAUTH_ISSUER === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["OAUTH_ISSUER"],
          message: "OAUTH_ISSUER is required",
        });
      } else if (!httpUrl(data.OAUTH_ISSUER)) {
        ctx.addIssue({
          code: "custom",
          path: ["OAUTH_ISSUER"],
          message: "OAUTH_ISSUER must be a valid URL",
        });
      }
      if (data.OAUTH_JWKS_URI !== undefined) {
        if (!httpUrl(data.OAUTH_JWKS_URI)) {
          ctx.addIssue({
            code: "custom",
            path: ["OAUTH_JWKS_URI"],
            message: "OAUTH_JWKS_URI must be a valid URL",
          });
        } else {
          try {
            const parsed = new URL(data.OAUTH_JWKS_URI);
            if (parsed.protocol !== "https:" && data.OAUTH_ALLOW_INSECURE_ISSUER !== "true") {
              ctx.addIssue({
                code: "custom",
                path: ["OAUTH_JWKS_URI"],
                message: "OAUTH_JWKS_URI must be https unless OAUTH_ALLOW_INSECURE_ISSUER=true",
              });
            }
          } catch {
            // Handled by httpUrl
          }
        }
      }
      if (
        data.OAUTH_ALLOW_INSECURE_ISSUER !== undefined &&
        data.OAUTH_ALLOW_INSECURE_ISSUER !== "true" &&
        data.OAUTH_ALLOW_INSECURE_ISSUER !== "false"
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["OAUTH_ALLOW_INSECURE_ISSUER"],
          message: "OAUTH_ALLOW_INSECURE_ISSUER must be true or false",
        });
      }
    }
  },
  { when: () => true },
);

const storageEnvSchema = z
  .object(storageEnvShape)
  .superRefine(refineGitCredentials, { when: () => true })
  .superRefine(refineProjectAccess, { when: () => true });

function formatConfigError(error: z.ZodError): Error {
  const errorMessages = error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`);
  return new Error(`Configuration errors:\n  ${errorMessages.join("\n  ")}`);
}

function storageFromRaw(
  raw: z.infer<typeof storageEnvSchema>,
  env: Record<string, string | undefined>,
  options: LoadOptions,
): StorageConfig {
  return {
    logLevel: raw.LOG_LEVEL,
    dataDir: raw.DATA_DIR,
    gitBranch: raw.GIT_BRANCH,
    hubProject: raw.HUB_PROJECT,
    gitRemoteUrl: raw.GIT_REMOTE_URL,
    gitSyncIntervalSeconds: raw.GIT_SYNC_INTERVAL_SECONDS,
    gitSshKeyPath: raw.GIT_SSH_KEY_PATH,
    gitSshKnownHostsPath: raw.GIT_SSH_KNOWN_HOSTS_PATH,
    gitHttpUsername: raw.GIT_HTTP_USERNAME,
    gitHttpPassword: raw.GIT_HTTP_PASSWORD,
    ...(options.inheritGitEnv
      ? {
          gitHostEnv: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)),
        }
      : {}),
    maxFileBytes: raw.MAX_FILE_BYTES,
    maxArchiveBytes: raw.MAX_ARCHIVE_BYTES,
    defaultStaleAfterDays: raw.DEFAULT_STALE_AFTER_DAYS,
    metricsRetentionDays: raw.METRICS_RETENTION_DAYS,
    projectAccess: parseProjectAccess(raw.PROJECT_ACCESS, raw.PROJECT_ACCESS_FILE),
  };
}

/** Storage-only settings for the stdio transport: needs neither PUBLIC_BASE_URL nor OAUTH_*. */
export function loadStorageConfig(env: Record<string, string | undefined>, options: LoadOptions = {}): StorageConfig {
  const result = storageEnvSchema.safeParse(env);
  if (!result.success) throw formatConfigError(result.error);
  return storageFromRaw(result.data, env, options);
}

export function loadConfig(env: Record<string, string | undefined> = process.env, options: LoadOptions = {}): Config {
  const result = rawEnvSchema.safeParse(env);
  if (!result.success) throw formatConfigError(result.error);

  const raw = result.data;
  const publicBaseUrl = raw.PUBLIC_BASE_URL.replace(/\/+$/, "");

  const trustProxy = parseTrustProxy(raw.TRUST_PROXY);
  const allowUnauthenticatedNetwork = raw.ALLOW_UNAUTHENTICATED_NETWORK === "true";

  const apiKeyHeader =
    raw.API_KEY_HEADER && raw.API_KEY_HEADER.trim().length > 0 ? raw.API_KEY_HEADER.trim().toLowerCase() : "x-api-key";

  let auth: AuthConfig;
  if (raw.AUTH_MODE === "none") {
    auth = { mode: "none" };
  } else if (raw.AUTH_MODE === "api_key") {
    auth = {
      mode: "api_key",
      apiKeys: {
        header: apiKeyHeader,
        keys: parseApiKeys(raw.API_KEYS),
      },
    };
  } else {
    if (raw.OAUTH_ISSUER === undefined) {
      throw new Error("OAUTH_ISSUER is required when AUTH_MODE is oidc");
    }
    let oauthAudiences: string[];
    if (raw.OAUTH_AUDIENCE && raw.OAUTH_AUDIENCE.trim().length > 0) {
      oauthAudiences = raw.OAUTH_AUDIENCE.split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    } else {
      oauthAudiences = [`${publicBaseUrl}/mcp`];
    }

    const identityClaims = raw.OAUTH_IDENTITY_CLAIMS.split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const allowInsecureIssuer = raw.OAUTH_ALLOW_INSECURE_ISSUER === "true";
    const uiClientId = raw.OAUTH_UI_CLIENT_ID?.trim();

    const groupsClaim =
      raw.OAUTH_GROUPS_CLAIM && raw.OAUTH_GROUPS_CLAIM.trim().length > 0 ? raw.OAUTH_GROUPS_CLAIM.trim() : "groups";

    const access: AccessPolicy = {
      allowedSubjects: parseList(raw.OAUTH_ALLOWED_SUBJECTS),
      allowedEmails: parseList(raw.OAUTH_ALLOWED_EMAILS).map((s) => s.toLowerCase()),
      requiredGroups: parseList(raw.OAUTH_REQUIRED_GROUPS),
      groupsClaim,
      allowedClientIds: parseList(raw.OAUTH_ALLOWED_CLIENT_IDS),
    };

    auth = {
      mode: "oidc",
      issuer: raw.OAUTH_ISSUER,
      audiences: oauthAudiences,
      ...(raw.OAUTH_JWKS_URI === undefined ? {} : { jwksUri: raw.OAUTH_JWKS_URI }),
      identityClaims,
      allowInsecureIssuer,
      access,
      ...(uiClientId ? { uiClientId } : {}),
      apiKeys: {
        header: apiKeyHeader,
        keys: parseApiKeys(raw.API_KEYS),
      },
    };
  }

  return {
    ...storageFromRaw(raw, env, options),
    port: raw.PORT,
    host: raw.HOST,
    publicBaseUrl,
    auth,
    scopeNames: {
      read: raw.OAUTH_SCOPE_READ,
      write: raw.OAUTH_SCOPE_WRITE,
      admin: raw.OAUTH_SCOPE_ADMIN,
    },
    allowUnauthenticatedNetwork,
    trustProxy,
  };
}
