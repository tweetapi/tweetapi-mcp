import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";

import { TweetApiDocsService } from "./docs.js";
import { readPositiveIntegerEnv } from "./fetch-timeout.js";
import { resolveTweetApiBaseUrl } from "./live.js";
import {
  buildMcpAuthConfig,
  DEFAULT_PROTECTED_RESOURCE_METADATA_PATH,
  protectedResourceMetadata,
  resolveVerifiedMcpAuthorization,
  verifyMcpAuthorization,
  type McpAuthConfig,
  type McpAuthFailure,
} from "./mcp-auth.js";
import { createTweetApiMcpServer } from "./server.js";

const DEFAULT_PORT = 3100;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
// Most array elements plus object keys one MCP request may contain, counted across the whole
// JSON-RPC body (any method, batches included) before the SDK validates it. The SDK's tool limit
// only covers tool arguments; without this, a 1 MB prompts/get or initialize request could use
// gigabytes of memory while it is validated. It sits above MAX_TOOL_INPUT_ELEMENTS plus the
// JSON-RPC envelope, so an oversized tool call still gets the tool error.
export const MAX_REQUEST_ELEMENTS = 2_000;
const DEFAULT_RATE_LIMIT = 300;
const DEFAULT_INVALID_AUTH_RATE_LIMIT = 30;
const DEFAULT_ACCOUNT_RATE_LIMIT = 600;
const DEFAULT_ACCOUNT_RESERVED_REQUESTS = 100;
const DEFAULT_GLOBAL_RATE_LIMIT = 3000;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_CLIENT_IP_HEADER = "cf-connecting-ip";
const MAX_RATE_LIMIT_KEYS = 10_000;
const GLOBAL_RATE_LIMIT_KEY = "global";
const DEFAULT_ALLOWED_HOSTS = ["mcp.tweetapi.com", "localhost", "127.0.0.1", "[::1]", "::1"];
export const GLAMA_OWNERSHIP_PATH = "/.well-known/glama.json";
const GLAMA_OWNERSHIP_DOCUMENT = {
  $schema: "https://glama.ai/mcp/schemas/connector.json",
  maintainers: [{ email: "support@tweetapi.com" }],
};
const JSON_SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

type FetchLike = typeof fetch;

export type HostedMcpServerOptions = {
  host?: string;
  port?: number;
  allowedHosts?: string[];
  maxBodyBytes?: number;
  rateLimit?: number;
  invalidAuthRateLimit?: number;
  accountRateLimit?: number;
  accountReservedRequests?: number;
  globalRateLimit?: number;
  rateLimitWindowMs?: number;
  clientIpHeader?: string | null;
  apiBaseUrl?: string;
  fetch?: FetchLike;
  authFetch?: FetchLike;
  docsService?: TweetApiDocsService;
  authIssuer?: string;
  mcpResource?: string;
  protectedResourceMetadataUrl?: string;
  dashboardResolveUrl?: string;
  dashboardInternalToken?: string;
  oauthJwtSecret?: string;
  authResolveTimeoutMs?: number;
};

export function createHostedMcpHttpServer(options: HostedMcpServerOptions = {}): Server {
  const handler = createHostedMcpRequestHandler(options);

  return createServer((req, res) => {
    void handler(req, res);
  });
}

export function startHostedMcpHttpServer(options: HostedMcpServerOptions = {}): Server {
  const port = options.port ?? readPositiveIntegerEnv("PORT", DEFAULT_PORT);
  const host = options.host ?? process.env.HOST ?? DEFAULT_HOST;
  const server = createHostedMcpHttpServer(options);

  server.listen(port, host, () => {
    // eslint-disable-next-line no-console
    console.log(`TweetAPI hosted MCP listening on ${host}:${port}`);
  });

  return server;
}

export function createHostedMcpRequestHandler(options: HostedMcpServerOptions = {}) {
  const allowedHosts = options.allowedHosts ?? parseAllowedHosts(process.env.MCP_ALLOWED_HOSTS);
  const maxBodyBytes =
    options.maxBodyBytes ?? readPositiveIntegerEnv("MCP_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES);
  const rateLimit =
    options.rateLimit ?? readPositiveIntegerEnv("MCP_RATE_LIMIT_PER_MINUTE", DEFAULT_RATE_LIMIT);
  const invalidAuthRateLimit =
    options.invalidAuthRateLimit ??
    readPositiveIntegerEnv(
      "MCP_INVALID_AUTH_RATE_LIMIT_PER_MINUTE",
      DEFAULT_INVALID_AUTH_RATE_LIMIT
    );
  const accountRateLimit =
    options.accountRateLimit ??
    readPositiveIntegerEnv("MCP_ACCOUNT_RATE_LIMIT_PER_MINUTE", DEFAULT_ACCOUNT_RATE_LIMIT);
  const accountReservedRequests =
    options.accountReservedRequests ??
    readPositiveIntegerEnv(
      "MCP_ACCOUNT_RESERVED_REQUESTS_PER_MINUTE",
      DEFAULT_ACCOUNT_RESERVED_REQUESTS
    );
  const globalRateLimit =
    options.globalRateLimit ??
    readPositiveIntegerEnv("MCP_GLOBAL_RATE_LIMIT_PER_MINUTE", DEFAULT_GLOBAL_RATE_LIMIT);
  const rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const clientIpHeader =
    options.clientIpHeader !== undefined
      ? normalizeClientIpHeader(options.clientIpHeader)
      : normalizeClientIpHeader(process.env.MCP_CLIENT_IP_HEADER ?? DEFAULT_CLIENT_IP_HEADER);
  const requestLimiter = createFixedWindowRateLimiter(rateLimit, rateLimitWindowMs, "drop-oldest");
  const invalidAuthLimiter = createFixedWindowRateLimiter(
    invalidAuthRateLimit,
    rateLimitWindowMs,
    "drop-oldest"
  );
  const accountLimiter = createFixedWindowRateLimiter(
    accountRateLimit,
    rateLimitWindowMs,
    "refuse"
  );
  const globalLimiter = createFixedWindowRateLimiter(globalRateLimit, rateLimitWindowMs, "refuse");
  const apiBaseUrl = resolveTweetApiBaseUrl(
    options.apiBaseUrl ?? process.env.TWEETAPI_API_BASE_URL
  );
  const docsService = options.docsService ?? new TweetApiDocsService();
  const authConfig = buildMcpAuthConfig({
    issuer: options.authIssuer,
    resource: options.mcpResource,
    protectedResourceMetadataUrl: options.protectedResourceMetadataUrl,
    dashboardResolveUrl: options.dashboardResolveUrl,
    dashboardInternalToken: options.dashboardInternalToken,
    jwtSecret: options.oauthJwtSecret,
    fetch: options.authFetch,
    resolveTimeoutMs: options.authResolveTimeoutMs,
  });

  return async (req: IncomingMessage, res: ServerResponse) => {
    const path = getRequestPath(req);

    if (path === "/healthz" && req.method === "GET") {
      sendJson(res, 200, { ok: true, service: "tweetapi-mcp" });
      return;
    }

    if (path === DEFAULT_PROTECTED_RESOURCE_METADATA_PATH && req.method === "GET") {
      const hostError = validateHost(req.headers.host, allowedHosts);
      if (hostError) {
        sendJsonRpcError(res, 403, -32000, hostError);
        return;
      }

      sendJson(res, 200, protectedResourceMetadata(authConfig));
      return;
    }

    if (path === GLAMA_OWNERSHIP_PATH && req.method === "GET") {
      const hostError = validateHost(req.headers.host, allowedHosts);
      if (hostError) {
        sendJsonRpcError(res, 403, -32000, hostError);
        return;
      }

      sendJson(res, 200, GLAMA_OWNERSHIP_DOCUMENT);
      return;
    }

    if (path !== "/mcp") {
      sendJsonRpcError(res, 404, -32000, "Not found");
      return;
    }

    const hostError = validateHost(req.headers.host, allowedHosts);
    if (hostError) {
      sendJsonRpcError(res, 403, -32000, hostError);
      return;
    }

    const client = clientRateLimitKey(getClientIp(req, clientIpHeader));
    if (!requestLimiter.allow(client)) {
      sendJsonRpcError(res, 429, -32000, "Too many MCP requests.");
      return;
    }

    // The account and shared limits count only requests with a token the dashboard signed, and both
    // are checked before the grant lookup. The account is the token's subject, so all connections
    // of one account share one limit.
    const verified = verifyMcpAuthorization(req.headers.authorization, authConfig);
    if (verified.status === "verified") {
      const account = accountLimiter.hit(verified.claims.subject);
      if (account.firstOverLimit) {
        console.log(`[mcp] rate-limited grant=${logSafe(verified.claims.grantId)} limit=account`);
      }
      if (!account.allowed) {
        sendJsonRpcError(res, 429, -32000, "Too many MCP requests.");
        return;
      }

      // Once the shared limit is reached, an account is still served up to its reserved requests.
      // The account limit is checked first, so a reserve above it has no extra effect.
      const shared = globalLimiter.hit(GLOBAL_RATE_LIMIT_KEY);
      if (shared.firstOverLimit) {
        // No grant here: the request that reaches the shared limit can come from any account.
        console.log("[mcp] rate-limited limit=shared");
      }
      if (!shared.allowed && account.count > accountReservedRequests) {
        sendJsonRpcError(res, 429, -32000, "The MCP service is busy. Try again shortly.");
        return;
      }
    }

    const auth =
      verified.status === "verified"
        ? await resolveVerifiedMcpAuthorization(verified, authConfig)
        : verified;
    if (auth.status !== "valid" && !invalidAuthLimiter.allow(client)) {
      sendJsonRpcError(res, 429, -32000, "Too many MCP requests with missing or invalid auth.");
      return;
    }

    if (auth.status !== "valid") {
      sendMcpAuthFailure(req, res, auth, authConfig);
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      sendJsonRpcError(res, 405, -32000, "Method not allowed.");
      return;
    }

    if (req.method !== "POST") {
      sendJsonRpcError(res, 405, -32000, "Method not allowed.");
      return;
    }

    let mcpServer: ReturnType<typeof createTweetApiMcpServer> | undefined;
    let transport: StreamableHTTPServerTransport | undefined;

    try {
      const parsedBody = await readJsonBody(req, maxBodyBytes);
      const initializingClient = getInitializingClient(parsedBody);
      if (initializingClient) {
        // One line per authenticated initialize request, so a client's checks show up even when
        // they pass. It's logged before the MCP handshake runs.
        console.log(
          `[mcp] initialize grant=${logSafe(auth.grantId)} client="${initializingClient}" ua="${userAgent(req)}"`
        );
      }
      mcpServer = createTweetApiMcpServer({
        live: true,
        docsService,
        liveTools: {
          apiKey: auth.apiKey,
          apiBaseUrl,
          fetch: options.fetch,
          missingApiKeyCode: "MCP_GRANT_API_KEY_MISSING",
          missingApiKeyMessage:
            "Hosted TweetAPI MCP live tools require a valid dashboard-backed MCP grant.",
        },
      });
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      const closeOnce = once(() => {
        void transport?.close();
        void mcpServer?.close();
      });

      res.on("finish", closeOnce);
      res.on("close", closeOnce);

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      if (error instanceof BodyTooLargeError || error instanceof TooManyElementsError) {
        sendJsonRpcError(res, 413, -32000, error.message);
        return;
      }

      if (error instanceof InvalidJsonError) {
        sendJsonRpcError(res, 400, -32700, error.message);
        return;
      }

      // eslint-disable-next-line no-console
      console.error(
        "Hosted MCP request failed:",
        error instanceof Error ? error.message : "Unknown error"
      );

      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  };
}

export function parseAllowedHosts(value: string | undefined): string[] {
  if (!value) {
    return DEFAULT_ALLOWED_HOSTS;
  }

  const hosts = value
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);

  return hosts.length > 0 ? hosts : DEFAULT_ALLOWED_HOSTS;
}

function validateHost(hostHeader: string | undefined, allowedHosts: string[]) {
  if (!hostHeader) {
    return "Missing Host header";
  }

  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname;
  } catch {
    return "Invalid Host header";
  }

  return allowedHosts.includes(hostname) ? undefined : `Invalid Host: ${hostname}`;
}

async function readJsonBody(req: IncomingMessage, maxBodyBytes: number) {
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string" && Number(contentLength) > maxBodyBytes) {
    throw new BodyTooLargeError(maxBodyBytes);
  }

  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBodyBytes) {
      throw new BodyTooLargeError(maxBodyBytes);
    }
    chunks.push(buffer);
  }

  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) {
    return undefined;
  }

  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    throw new InvalidJsonError();
  }

  if (countJsonElements(body, MAX_REQUEST_ELEMENTS) > MAX_REQUEST_ELEMENTS) {
    throw new TooManyElementsError(MAX_REQUEST_ELEMENTS);
  }

  return body;
}

// Counts array elements and object keys in parsed JSON, stopping once the total passes `max`.
// Uses an explicit stack, so deep nesting cannot overflow the call stack.
function countJsonElements(value: unknown, max: number) {
  let count = 0;
  const stack = [value];

  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") {
      continue;
    }

    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      count += 1;
      if (count > max) {
        return count;
      }
      if (child !== null && typeof child === "object") {
        stack.push(child);
      }
    }
  }

  return count;
}

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`MCP request body exceeds ${limit} bytes.`);
  }
}

class TooManyElementsError extends Error {
  constructor(limit: number) {
    super(`MCP request body has more than ${limit} JSON array elements and object keys.`);
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super("Invalid JSON-RPC request body.");
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown) {
  if (res.headersSent) {
    return;
  }

  res.writeHead(statusCode, {
    ...JSON_SECURITY_HEADERS,
    "Content-Type": "application/json",
  });
  res.end(JSON.stringify(payload));
}

function sendMcpAuthFailure(
  req: IncomingMessage,
  res: ServerResponse,
  failure: McpAuthFailure,
  authConfig: McpAuthConfig
) {
  console.warn(
    [
      "[mcp-auth] rejected",
      `status=${failure.status}`,
      `http_status=${failure.httpStatus}`,
      failure.error ? `error=${failure.error}` : undefined,
      failure.grantId ? `grant=${logSafe(failure.grantId)}` : undefined,
      `ua="${userAgent(req)}"`,
      `reason=${failure.reason}`,
    ]
      .filter(Boolean)
      .join(" ")
  );

  const headers: Record<string, string> = {};

  if (failure.httpStatus === 401 || failure.httpStatus === 403) {
    headers["WWW-Authenticate"] = buildAuthenticateHeader(failure, authConfig);
  }

  sendJsonWithHeaders(
    res,
    failure.httpStatus,
    {
      jsonrpc: "2.0",
      error: {
        code: failure.httpStatus === 403 ? -32003 : -32001,
        message: failure.reason,
      },
      id: null,
    },
    headers
  );
}

function getInitializingClient(body: unknown) {
  const messages = Array.isArray(body) ? body : [body];
  const initialize = messages.find(
    (message): message is { params?: { clientInfo?: { name?: unknown; version?: unknown } } } =>
      typeof message === "object" &&
      message !== null &&
      (message as { method?: unknown }).method === "initialize"
  );
  if (!initialize) {
    return undefined;
  }

  const clientInfo = initialize.params?.clientInfo;
  return logSafe(`${String(clientInfo?.name ?? "unknown")}/${String(clientInfo?.version ?? "?")}`);
}

function userAgent(req: IncomingMessage) {
  return logSafe(req.headers["user-agent"] ?? "none");
}

// Client-supplied text: keep log lines on one line and the quoting intact.
function logSafe(value: string) {
  return value
    .replace(/[^\x20-\x7E]/gu, "?")
    .replace(/["\\]/gu, "'")
    .slice(0, 120);
}

function sendJsonRpcError(res: ServerResponse, httpStatus: number, code: number, message: string) {
  sendJson(res, httpStatus, {
    jsonrpc: "2.0",
    error: {
      code,
      message,
    },
    id: null,
  });
}

function sendJsonWithHeaders(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headers: Record<string, string>
) {
  if (res.headersSent) {
    return;
  }

  res.writeHead(statusCode, {
    ...JSON_SECURITY_HEADERS,
    "Content-Type": "application/json",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function buildAuthenticateHeader(failure: McpAuthFailure, authConfig: McpAuthConfig) {
  const params = [
    `resource_metadata="${escapeHeaderValue(authConfig.protectedResourceMetadataUrl)}"`,
  ];

  if (failure.error) {
    params.push(`error="${failure.error}"`);
  }

  if (failure.error === "insufficient_scope") {
    params.push(`scope="${escapeHeaderValue(REQUIRED_SCOPE_HEADER_VALUE)}"`);
  }

  return `Bearer ${params.join(", ")}`;
}

const REQUIRED_SCOPE_HEADER_VALUE = "tweetapi:read";

function escapeHeaderValue(value: string) {
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
}

function getRequestPath(req: IncomingMessage) {
  return new URL(req.url ?? "/", "http://localhost").pathname;
}

function normalizeClientIpHeader(value: string | null): string | null {
  const header = value?.trim().toLowerCase();
  if (!header || header === "none") {
    return null;
  }

  return header;
}

// The client address is used only for request limits, never for sign-in. `X-Forwarded-For` is not
// trusted. An edge limit should be set in front of this server.
export function getClientIp(req: IncomingMessage, clientIpHeader: string | null): string {
  if (clientIpHeader) {
    const raw = req.headers[clientIpHeader];
    const value = (Array.isArray(raw) ? raw[0] : raw)?.split(",")[0]?.trim();
    if (value && isIP(value)) {
      return value;
    }
  }

  return req.socket.remoteAddress ?? "unknown";
}

// The client a request limit counts: an IPv4 address, or the /64 network of an IPv6 address. An IPv4
// address written as IPv6 counts as that IPv4 address.
function clientRateLimitKey(address: string): string {
  if (isIP(address) !== 6) {
    return address;
  }

  let hostname: string;
  try {
    // A URL has one spelling per IPv6 address: lower case, shortest form, no dotted part. It takes
    // no zone ID.
    hostname = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1);
  } catch {
    return address;
  }

  const ipv4 = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/u.exec(hostname);
  if (ipv4) {
    return ipv4
      .slice(1)
      .map((group) => parseInt(group, 16))
      .map((group) => `${group >> 8}.${group & 255}`)
      .join(".");
  }

  const [start = [], end = []] = hostname
    .split("::")
    .map((part) => part.split(":").filter(Boolean));
  const zeros = Array<string>(8 - start.length - end.length).fill("0");
  return `${[...start, ...zeros, ...end].slice(0, 4).join(":")}::/64`;
}

type RateLimitHit = {
  allowed: boolean;
  // Requests from this key in its current window, this one included. 0 when the key isn't tracked.
  count: number;
  // True for one request per key and window: the first one over the limit.
  firstOverLimit: boolean;
};

// What a limiter does with a new key when it already tracks `maxKeys` keys in open windows: refuse
// it, or drop the key whose window started longest ago and track the new one.
type WhenFull = "refuse" | "drop-oldest";

export function createFixedWindowRateLimiter(
  limit: number,
  windowMs: number,
  whenFull: WhenFull,
  maxKeys = MAX_RATE_LIMIT_KEYS
) {
  // In the order the windows started, so the first key is always the oldest.
  const buckets = new Map<string, { count: number; resetAt: number }>();
  // Kept between calls: a new iterator would first step over the slots of all recently deleted keys.
  let oldestKeys: Iterator<string> | undefined;

  function hit(key: string): RateLimitHit {
    if (limit <= 0) {
      return { allowed: false, count: 0, firstOverLimit: false };
    }

    const now = Date.now();
    const current = buckets.get(key);

    if (!current || current.resetAt <= now) {
      if (current) {
        // Deleting the key first moves it to the end. The iterator is let go because one that isn't
        // advanced keeps old copies of the Map in memory.
        buckets.delete(key);
        oldestKeys = undefined;
      } else if (buckets.size >= maxKeys) {
        if (whenFull === "drop-oldest") {
          oldestKeys ??= buckets.keys();
          const oldest = oldestKeys.next();
          if (!oldest.done) {
            buckets.delete(oldest.value);
          }
        } else {
          for (const [bucketKey, bucket] of buckets) {
            if (bucket.resetAt <= now) {
              buckets.delete(bucketKey);
            }
          }
        }

        if (buckets.size >= maxKeys) {
          return { allowed: false, count: 0, firstOverLimit: false };
        }
      }

      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, count: 1, firstOverLimit: false };
    }

    current.count += 1;
    return {
      allowed: current.count <= limit,
      count: current.count,
      firstOverLimit: current.count === limit + 1,
    };
  }

  return {
    hit,
    allow(key: string) {
      return hit(key).allowed;
    },
  };
}

function once(callback: () => void) {
  let called = false;

  return () => {
    if (called) {
      return;
    }

    called = true;
    callback();
  };
}
