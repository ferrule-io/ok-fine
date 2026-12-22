import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type AuthInfo,
  buildOAuthProtectedResourceMetadata,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  type OAuthMetadata,
} from "@modelcontextprotocol/server";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { createApiKeyAuthenticator } from "./auth/api-key.js";
import { type DiscoveredAuthorizationServer, discoverAuthorizationServer } from "./auth/discovery.js";
import { createAuthenticator } from "./auth/http-auth.js";
import { JwtTokenVerifier, principalFromAuthInfo } from "./auth/verifier.js";
import type { Config, Logger, StorageConfig } from "./config.js";
import { OkfError } from "./errors.js";
import { registerMcpRoute } from "./http/mcp-route.js";
import { registerMetricsRoutes } from "./http/metrics.js";
import { registerRestRoutes } from "./http/rest.js";
import { DEFAULT_UI_DIR, endpointOrigins, registerUiRoutes } from "./http/ui.js";
import { createLocalHost, type RunningLocalHost } from "./local-host.js";
import { createMcpServer } from "./mcp/server.js";
import { InstrumentedStorage, instrumentService } from "./metrics/instrument.js";
import { METRICS_DB_FILE, MetricsStore } from "./metrics/store.js";
import { KnowledgeService } from "./service/knowledge-service.js";
import type { Principal } from "./service/principal.js";
import { Catalog } from "./store/catalog.js";
import { GitBackend } from "./store/git-backend.js";
import { VERSION } from "./version.js";

type Permission = "read" | "write" | "admin";

type AuthHandler =
  | {
      mode: "oidc";
      authenticate(req: FastifyRequest): Promise<Response | null>;
      insufficientScope(scopeName: string): Response;
    }
  | {
      mode: "api_key";
      authenticate(req: FastifyRequest): Promise<Response | null>;
    }
  | {
      mode: "none";
      authenticate(req: FastifyRequest): Promise<Response | null>;
    };

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
    authInfo: AuthInfo | null;
  }
  interface FastifyContextConfig {
    permission?: Permission;
  }
}

export interface RunningServer {
  app: FastifyInstance;
  url: string;
  close(): Promise<void>;
}

const DISCOVERY_ATTEMPTS = 5;
const DISCOVERY_RETRY_MS = 2000;

function parseHostHeader(hostHeader: string | undefined): string | null {
  if (!hostHeader || typeof hostHeader !== "string") return null;
  const trimmed = hostHeader.trim();
  if (trimmed.length === 0 || /[/\s\\@]/.test(trimmed)) return null;

  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    if (closeBracket === -1) return null;
    const rest = trimmed.slice(closeBracket + 1);
    if (rest.length > 0 && !/^:\d+$/.test(rest)) return null;
    return trimmed.slice(0, closeBracket + 1).toLowerCase();
  }

  const colonIndex = trimmed.indexOf(":");
  if (colonIndex !== -1) {
    const port = trimmed.slice(colonIndex + 1);
    if (!/^\d+$/.test(port)) return null;
    return trimmed.slice(0, colonIndex).toLowerCase();
  }

  return trimmed.toLowerCase();
}

export interface StartServerOptions {
  /** Built web UI directory; default DEFAULT_UI_DIR. */
  uiDir?: string;
  /** When true, also host the local endpoint socket/pipe for stdio sessions. */
  hostEndpoint?: boolean;
}

export async function startServer(config: Config, options: StartServerOptions = {}): Promise<RunningServer> {
  if (options.hostEndpoint && config.auth.mode !== "none") {
    throw new Error(`Cannot enable hostEndpoint with auth mode ${config.auth.mode}`);
  }
  const tp = config.trustProxy;
  const trustProxy =
    typeof tp === "number"
      ? (_addr: string, hop: number) => hop < tp
      : typeof tp === "string"
        ? tp
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : tp;
  const redactPaths = ["req.headers.authorization"];
  if (config.auth.mode === "api_key" || config.auth.mode === "oidc") {
    const keyHeader = config.auth.apiKeys.header.toLowerCase();
    redactPaths.push(`req.headers["${keyHeader}"]`);
  }
  const app = Fastify({
    logger: { level: config.logLevel, redact: redactPaths },
    trustProxy,
    requestTimeout: 120_000,
    connectionTimeout: 120_000,
    bodyLimit: 4 * 1024 * 1024,
  });
  app.removeContentTypeParser("text/plain");

  let authHandler: AuthHandler;

  let uiConnectSrc: string[] = [];
  if (config.auth.mode === "oidc") {
    let discovered: DiscoveredAuthorizationServer | undefined;
    for (let attempt = 1; !discovered; attempt++) {
      try {
        discovered = await discoverAuthorizationServer(config.auth.issuer, {
          timeoutMs: 5000,
          allowInsecureIssuer: config.auth.allowInsecureIssuer,
          ...(config.auth.jwksUri === undefined ? {} : { jwksUri: config.auth.jwksUri }),
        });
      } catch (err) {
        if (attempt >= DISCOVERY_ATTEMPTS) throw err;
        app.log.warn({ err, attempt }, "authorization server discovery failed; retrying");
        await sleep(DISCOVERY_RETRY_MS);
      }
    }
    const { metadata, jwksUri } = discovered;
    // The web UI fetches these cross-origin; it reaches authorization_endpoint by navigation, which CSP does not cover.
    uiConnectSrc = endpointOrigins(metadata.token_endpoint, metadata.registration_endpoint);

    const resourceServerUrl = new URL(`${config.publicBaseUrl}/mcp`);
    const prm = buildOAuthProtectedResourceMetadata({
      // Discovery checked `issuer`; buildOAuthProtectedResourceMetadata validates the rest and throws on misconfiguration.
      oauthMetadata: metadata as unknown as OAuthMetadata,
      resourceServerUrl,
      scopesSupported: [config.scopeNames.read, config.scopeNames.write, config.scopeNames.admin],
      resourceName: "ok-fine",
      dangerouslyAllowInsecureIssuerUrl: config.auth.allowInsecureIssuer,
    });

    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      app.get(path, async (_req, reply) => reply.header("access-control-allow-origin", "*").send(prm));
    }
    app.get("/.well-known/oauth-authorization-server", async (_req, reply) =>
      reply.header("access-control-allow-origin", "*").send(metadata),
    );

    const { access } = config.auth;
    if (
      access.allowedSubjects.length === 0 &&
      access.allowedEmails.length === 0 &&
      access.requiredGroups.length === 0 &&
      access.allowedClientIds.length === 0
    ) {
      app.log.warn(
        `no OAUTH_ALLOWED_* / OAUTH_REQUIRED_GROUPS policy set: every token from ${config.auth.issuer} with an ok-fine scope can read all projects`,
      );
    }

    const verifier = new JwtTokenVerifier({
      issuer: config.auth.issuer,
      audiences: config.auth.audiences,
      jwksUri,
      identityClaims: config.auth.identityClaims,
      access: config.auth.access,
    });
    const authenticator = createAuthenticator({
      verifier,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
      scopeNames: config.scopeNames,
    });

    if (config.auth.apiKeys.keys.length > 0) {
      app.log.info(
        {
          keys: config.auth.apiKeys.keys.map((k) => ({ name: k.name, permission: k.permission })),
        },
        "configured API keys",
      );
    }

    const apiKeyAuth = createApiKeyAuthenticator({
      header: config.auth.apiKeys.header,
      keys: config.auth.apiKeys.keys,
      scopeNames: config.scopeNames,
    });

    authHandler = {
      mode: "oidc",
      authenticate: async (req) => {
        const keyResult = apiKeyAuth(req.headers);
        if (keyResult.status === "matched") {
          req.principal = keyResult.principal;
          req.authInfo = keyResult.authInfo;
          return null;
        }
        if (keyResult.status === "invalid" && keyResult.source === "header") {
          return Response.json(
            { error: { code: "unauthorized", message: "missing or invalid API key" } },
            { status: 401 },
          );
        }
        const result = await authenticator.authenticate(req.headers.authorization);
        if (!result.ok) return result.response;
        req.principal = result.principal;
        req.authInfo = result.authInfo;
        return null;
      },
      insufficientScope: (scopeName) => authenticator.insufficientScope(scopeName),
    };
  } else if (config.auth.mode === "api_key") {
    app.log.info(
      {
        keys: config.auth.apiKeys.keys.map((k) => ({ name: k.name, permission: k.permission })),
      },
      "configured API keys",
    );
    const apiKeyAuth = createApiKeyAuthenticator({
      header: config.auth.apiKeys.header,
      keys: config.auth.apiKeys.keys,
      scopeNames: config.scopeNames,
    });
    authHandler = {
      mode: "api_key",
      authenticate: async (req) => {
        const result = apiKeyAuth(req.headers);
        if (result.status === "matched") {
          req.principal = result.principal;
          req.authInfo = result.authInfo;
          return null;
        }
        return Response.json(
          { error: { code: "unauthorized", message: "missing or invalid API key" } },
          { status: 401 },
        );
      },
    };
  } else {
    app.log.warn("authentication disabled, every request has admin access; never expose this beyond localhost");

    const allowedHosts: Record<string, true> = {
      localhost: true,
      "127.0.0.1": true,
      "[::1]": true,
      "::1": true,
    };
    const publicHost = new URL(config.publicBaseUrl).hostname.toLowerCase();
    allowedHosts[publicHost] = true;
    if (publicHost.startsWith("[") && publicHost.endsWith("]")) {
      allowedHosts[publicHost.slice(1, -1)] = true;
    }

    app.addHook("onRequest", async (req, reply) => {
      if (req.method === "GET" && (req.url === "/healthz" || req.url.startsWith("/healthz?"))) {
        return;
      }
      const host = parseHostHeader(req.headers.host);
      if (!host || !allowedHosts[host]) {
        return reply
          .code(403)
          .header("x-content-type-options", "nosniff")
          .send({
            error: {
              code: "forbidden",
              message: `Host header '${req.headers.host ?? ""}' is not allowed in AUTH_MODE=none`,
            },
          });
      }
      if (req.headers.origin !== undefined) {
        const rawOrigin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
        let originAllowed = false;
        if (typeof rawOrigin === "string") {
          try {
            const parsed = new URL(rawOrigin);
            if (
              (parsed.protocol === "http:" || parsed.protocol === "https:") &&
              allowedHosts[parsed.hostname.toLowerCase()]
            ) {
              originAllowed = true;
            }
          } catch {
            // invalid origin URL
          }
        }
        if (!originAllowed) {
          return reply
            .code(403)
            .header("x-content-type-options", "nosniff")
            .send({
              error: {
                code: "forbidden",
                message: `Origin '${rawOrigin ?? ""}' is not allowed in AUTH_MODE=none`,
              },
            });
        }
      }
    });

    const allScopes = [config.scopeNames.read, config.scopeNames.write, config.scopeNames.admin];
    const anonymousAuthInfo: AuthInfo = {
      token: "",
      clientId: "anonymous",
      scopes: allScopes,
      extra: { sub: "anonymous", identity: null },
    };
    const anonymousPrincipal = principalFromAuthInfo(anonymousAuthInfo, config.scopeNames);

    authHandler = {
      mode: "none",
      authenticate: async (req) => {
        req.principal = anonymousPrincipal;
        req.authInfo = anonymousAuthInfo;
        return null;
      },
    };
  }

  const knowledge = await openKnowledge(config, app.log);
  const service = knowledge.service;
  const mcpHandler = createMcpHandler(
    ({ authInfo }) => {
      if (!authInfo) throw new Error("MCP request reached the handler without authInfo");
      return createMcpServer(service, principalFromAuthInfo(authInfo, config.scopeNames), app.log);
    },
    { legacy: "stateless", responseMode: "json" },
  );

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof OkfError) {
      return reply
        .code(error.status)
        .send({ error: { code: error.code, message: error.message, details: error.details } });
    }
    if (error instanceof ZodError) {
      return reply
        .code(400)
        .send({ error: { code: "bad_request", message: "invalid request", details: error.issues } });
    }
    const fastifyError = error as { code?: string; statusCode?: number; message?: string };
    if (fastifyError.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.code(413).send({ error: { code: "payload_too_large", message: "request body too large" } });
    }
    if (fastifyError.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
      return reply.code(415).send({ error: { code: "unsupported_media", message: "unsupported content type" } });
    }
    const status = fastifyError.statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return reply
        .code(status)
        .send({ error: { code: "bad_request", message: fastifyError.message ?? "bad request" } });
    }
    req.log.error({ err: error }, "unhandled error");
    return reply.code(500).send({ error: { code: "internal", message: "internal error" } });
  });

  app.get("/healthz", async () => ({ status: "ok" }));
  await registerUiRoutes(app, {
    dir: options.uiDir ?? DEFAULT_UI_DIR,
    publicBaseUrl: config.publicBaseUrl,
    clientConfig: {
      authMode: config.auth.mode,
      oauthClientId: config.auth.mode === "oidc" ? (config.auth.uiClientId ?? null) : null,
      scope: config.scopeNames.read,
      version: VERSION,
    },
    connectSrc: uiConnectSrc,
  });

  app.decorateRequest("principal", null);
  app.decorateRequest("authInfo", null);
  await app.register(async (secured) => {
    // Registered here, not on the root: these limits are large, and only routes in this scope authenticate first.
    secured.addContentTypeParser(
      /^text\//,
      { parseAs: "string", bodyLimit: config.maxFileBytes + 65536 },
      (_req, body, done) => done(null, body),
    );
    secured.addContentTypeParser(
      ["application/gzip", "application/x-gzip", "application/octet-stream"],
      { parseAs: "buffer", bodyLimit: config.maxArchiveBytes },
      (_req, body, done) => done(null, body),
    );
    secured.addHook("onRequest", async (req, reply) => {
      const challenge = await authHandler.authenticate(req);
      if (challenge) return reply.send(challenge);
      if (authHandler.mode === "oidc" || authHandler.mode === "api_key") {
        const need = req.routeOptions?.config?.permission ?? "read";
        const p = req.principal;
        const permitted = p !== null && (need === "admin" ? p.canAdmin : need === "write" ? p.canWrite : p.canRead);
        if (!permitted) {
          if (authHandler.mode === "oidc") {
            return reply.send(authHandler.insufficientScope(config.scopeNames[need]));
          }
          return reply.code(403).send({
            error: {
              code: "forbidden",
              message: `requires ${config.scopeNames[need]}`,
            },
          });
        }
      }
    });
    registerMcpRoute(secured, (request, options) => mcpHandler.fetch(request, options), config.publicBaseUrl);
    registerRestRoutes(secured, service);
    registerMetricsRoutes(secured, knowledge.metrics);
  });

  const stopSync = startPeriodicSync(config, service, app.log);

  let localHost: RunningLocalHost | undefined;
  if (options.hostEndpoint) {
    localHost = await createLocalHost({ service, config, log: app.log });
  }

  let address: string;
  try {
    address = await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    stopSync();
    await localHost?.close();
    await knowledge.close();
    await mcpHandler.close();
    throw err;
  }

  return {
    app,
    url: address,
    close: async () => {
      stopSync();
      await localHost?.close();
      await app.close();
      await knowledge.close();
      await mcpHandler.close();
    },
  };
}

interface OpenedKnowledge {
  service: KnowledgeService;
  metrics: MetricsStore;
  /** Closes storage first, so in-flight transactions commit before the final metrics flush. */
  close(): Promise<void>;
}

/** Opens git storage, the metrics database under DATA_DIR, and the instrumented service on top of them. */
async function openKnowledge(config: StorageConfig, log: Logger): Promise<OpenedKnowledge> {
  // Creates DATA_DIR, which the metrics database lives in.
  const git = await GitBackend.open(config, log);
  let metrics: MetricsStore;
  try {
    metrics = await MetricsStore.open({
      path: join(config.dataDir, METRICS_DB_FILE),
      retentionDays: config.metricsRetentionDays,
      log,
    });
  } catch (err) {
    await git.close();
    throw err;
  }
  const storage = new InstrumentedStorage(git, metrics);
  const close = async (): Promise<void> => {
    await storage.close();
    metrics.close();
  };
  // Not instrumented yet: the startup catalog rebuild records storage calls but no service op.
  const raw = new KnowledgeService({ config, storage, catalog: new Catalog(), log });
  try {
    await raw.initialize();
  } catch (err) {
    await close();
    throw err;
  }
  return { service: instrumentService(raw, metrics), metrics, close };
}

/** Runs `service.syncNow()` every GIT_SYNC_INTERVAL_SECONDS when a remote is configured; returns a stop function. */
function startPeriodicSync(config: StorageConfig, service: KnowledgeService, log: Logger): () => void {
  if (!config.gitRemoteUrl || config.gitSyncIntervalSeconds <= 0) return () => undefined;

  let syncTimer: NodeJS.Timeout | undefined;
  let stopped = false;
  const scheduleSync = (): void => {
    syncTimer = setTimeout(async () => {
      try {
        await service.syncNow();
      } catch (err) {
        log.error({ err }, "periodic sync failed");
      }
      if (!stopped) scheduleSync();
    }, config.gitSyncIntervalSeconds * 1000);
  };
  scheduleSync();
  return () => {
    stopped = true;
    clearTimeout(syncTimer);
  };
}

export interface LocalHostOptions {
  log: Logger;
}

/** Starts the local endpoint host that listens on a domain socket / named pipe. */
export async function startLocalHost(config: StorageConfig, options: LocalHostOptions): Promise<RunningLocalHost> {
  const { log } = options;
  const knowledge = await openKnowledge(config, log);
  const service = knowledge.service;

  const stopSync = startPeriodicSync(config, service, log);
  const host = await createLocalHost({ service, config, log });

  let closing: Promise<void> | undefined;
  return {
    endpointPath: host.endpointPath,
    close: () => {
      closing ??= (async () => {
        stopSync();
        await host.close();
        // Waits for the storage mutex, so an in-flight write still commits.
        await knowledge.close();
      })();
      return closing;
    },
  };
}
