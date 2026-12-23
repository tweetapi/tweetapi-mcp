import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DOCS_SOURCES, TweetApiDocsService } from "./docs.js";
import {
  createFixedWindowRateLimiter,
  createHostedMcpHttpServer,
  createHostedMcpRequestHandler,
  GLAMA_OWNERSHIP_PATH,
  MAX_REQUEST_ELEMENTS,
  parseAllowedHosts,
} from "./hosted.js";
import { LIVE_TOOL_ENDPOINTS } from "./live.js";
import {
  DEFAULT_MCP_AUTH_ISSUER,
  DEFAULT_MCP_RESOURCE,
  DEFAULT_PROTECTED_RESOURCE_METADATA_PATH,
  REQUIRED_MCP_SCOPE,
  signMcpAccessTokenForTesting,
} from "./mcp-auth.js";
import { MAX_TOOL_INPUT_ELEMENTS } from "./server.js";

const TEST_JWT_SECRET = "test-mcp-oauth-secret";
const TEST_INTERNAL_TOKEN = "test-dashboard-internal-token";
const TEST_RESOLVED_API_KEY = "sk_RESOLVED_TEST_KEY";

function response(body: string): Response {
  return new Response(body);
}

async function listen(options: Parameters<typeof createHostedMcpHttpServer>[0] = {}) {
  const server = createHostedMcpHttpServer({
    allowedHosts: ["127.0.0.1", "localhost"],
    ...options,
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;

  return {
    server,
    url: new URL(`http://127.0.0.1:${address.port}/mcp`),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function connectClient(url: URL, headers?: Record<string, string>) {
  const client = new Client({ name: "tweetapi-hosted-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: headers ? { headers } : undefined,
  });

  await client.connect(transport);

  return client;
}

async function postMcp(
  url: URL,
  headers: Record<string, string> = {},
  body: unknown = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  }
) {
  const result = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return {
    status: result.status,
    headers: result.headers,
    text: await result.text(),
  };
}

function makeAccessToken(
  overrides: Record<string, unknown> = {},
  secret: string = TEST_JWT_SECRET
) {
  const now = Math.floor(Date.now() / 1000);

  return signMcpAccessTokenForTesting(
    {
      iss: DEFAULT_MCP_AUTH_ISSUER,
      sub: "user_1",
      aud: DEFAULT_MCP_RESOURCE,
      scope: `${REQUIRED_MCP_SCOPE} offline_access`,
      grant_id: "grant_1",
      iat: now,
      exp: now + 900,
      ...overrides,
    },
    secret
  );
}

function authHeaders(token = makeAccessToken()) {
  return {
    Authorization: `Bearer ${token}`,
  };
}

function createGrantResolver(apiKey = TEST_RESOLVED_API_KEY) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe("https://tweetapi.com/api/internal/mcp/resolve");
    expect(init?.headers).toMatchObject({
      Authorization: `Bearer ${TEST_INTERNAL_TOKEN}`,
      "Content-Type": "application/json",
    });

    return new Response(
      JSON.stringify({
        apiKey,
        grantId: "grant_1",
        userId: "user_1",
        scopes: [REQUIRED_MCP_SCOPE],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  });
}

function protectedOptions(options: Parameters<typeof createHostedMcpHttpServer>[0] = {}) {
  return {
    oauthJwtSecret: TEST_JWT_SECRET,
    dashboardInternalToken: TEST_INTERNAL_TOKEN,
    authFetch: createGrantResolver(),
    ...options,
  };
}

// Headers for a signed-in request: which account, through which grant, from which address.
function accountHeaders(account: string, address = "198.51.100.1", grantId = `grant_${account}`) {
  return {
    ...authHeaders(makeAccessToken({ sub: account, grant_id: grantId })),
    "CF-Connecting-IP": address,
  };
}

function rpcErrorMessage(result: { text: string }) {
  return (JSON.parse(result.text) as { error?: { message?: string } }).error?.message;
}

// Sends signed-in GET requests, which skip the MCP handshake: 405 means served, 429 refused.
async function countServed(url: URL, headers: Record<string, string>, total: number) {
  let served = 0;
  for (let sent = 0; sent < total; sent += 50) {
    const batch = Array.from({ length: Math.min(50, total - sent) }, async () => {
      const result = await fetch(url, { headers });
      await result.text();
      return result.status;
    });
    for (const status of await Promise.all(batch)) {
      expect([405, 429]).toContain(status);
      served += status === 405 ? 1 : 0;
    }
  }
  return served;
}

// Sends GET requests straight to the request handler, for tests that need thousands of clients or a
// chosen socket address. Without a token, 401 means served.
function directSender(options: Parameters<typeof createHostedMcpHttpServer>[0]) {
  const handler = createHostedMcpRequestHandler({
    allowedHosts: ["localhost"],
    ...protectedOptions({
      authFetch: async () => Response.json({ apiKey: TEST_RESOLVED_API_KEY }),
      accountRateLimit: 100_000,
      globalRateLimit: 100_000,
      ...options,
    }),
  });

  return async (
    address: string | undefined,
    headers: Record<string, string> = {},
    socketAddress: string | undefined = "127.0.0.1"
  ) => {
    let status = 0;
    const req = {
      url: "/mcp",
      method: "GET",
      headers: { host: "localhost", "cf-connecting-ip": address, ...headers },
      socket: { remoteAddress: socketAddress },
    };
    const res = {
      writeHead: (statusCode: number) => {
        status = statusCode;
      },
      end: () => undefined,
    };
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return status;
  };
}

function parseMcpResponseText(text: string) {
  if (!text.startsWith("event:")) {
    return JSON.parse(text) as {
      result?: { content?: Array<{ type: "text"; text: string }>; isError?: boolean };
    };
  }

  const dataLine = text
    .split(/\r?\n/)
    .find((line) => line.startsWith("data: "))
    ?.slice("data: ".length);

  return JSON.parse(dataLine ?? "{}") as {
    result?: { content?: Array<{ type: "text"; text: string }>; isError?: boolean };
  };
}

describe("hosted MCP HTTP server", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("parses allowed hosts with production-safe defaults", () => {
    expect(parseAllowedHosts(undefined)).toContain("mcp.tweetapi.com");
    expect(parseAllowedHosts("mcp.tweetapi.com,localhost")).toEqual([
      "mcp.tweetapi.com",
      "localhost",
    ]);
  });

  it("serves health checks", async () => {
    const app = await listen();

    try {
      const healthUrl = new URL("/healthz", app.url);
      const result = await fetch(healthUrl);

      expect(result.status).toBe(200);
      expect(result.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains"
      );
      expect(result.headers.get("x-content-type-options")).toBe("nosniff");
      expect(result.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      await expect(result.json()).resolves.toMatchObject({
        ok: true,
        service: "tweetapi-mcp",
      });
    } finally {
      await app.close();
    }
  });

  it("serves OAuth protected resource metadata", async () => {
    const app = await listen();

    try {
      const metadataUrl = new URL(DEFAULT_PROTECTED_RESOURCE_METADATA_PATH, app.url);
      const result = await fetch(metadataUrl);
      const body = await result.json();

      expect(result.status).toBe(200);
      expect(result.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains"
      );
      expect(result.headers.get("x-content-type-options")).toBe("nosniff");
      expect(result.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(body).toMatchObject({
        resource: DEFAULT_MCP_RESOURCE,
        authorization_servers: [DEFAULT_MCP_AUTH_ISSUER],
        bearer_methods_supported: ["header"],
        scopes_supported: [REQUIRED_MCP_SCOPE, "offline_access"],
      });
    } finally {
      await app.close();
    }
  });

  it("serves Glama connector ownership metadata", async () => {
    const app = await listen();

    try {
      const ownershipUrl = new URL(GLAMA_OWNERSHIP_PATH, app.url);
      const result = await fetch(ownershipUrl);

      expect(result.status).toBe(200);
      expect(result.headers.get("content-type")).toContain("application/json");
      expect(result.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains"
      );
      await expect(result.json()).resolves.toEqual({
        $schema: "https://glama.ai/mcp/schemas/connector.json",
        maintainers: [{ email: "support@tweetapi.com" }],
      });
    } finally {
      await app.close();
    }
  });

  it("returns an OAuth challenge without Authorization", async () => {
    const app = await listen();

    try {
      const result = await postMcp(app.url);

      expect(result.status).toBe(401);
      expect(result.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains"
      );
      expect(result.headers.get("x-content-type-options")).toBe("nosniff");
      expect(result.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(result.headers.get("www-authenticate")).toContain("Bearer");
      expect(result.headers.get("www-authenticate")).toContain(
        `resource_metadata="https://mcp.tweetapi.com${DEFAULT_PROTECTED_RESOURCE_METADATA_PATH}"`
      );
    } finally {
      await app.close();
    }
  });

  it("lists docs and live tools with a dashboard-backed MCP access token", async () => {
    const authFetch = createGrantResolver();
    const app = await listen(protectedOptions({ authFetch }));
    const client = await connectClient(app.url, authHeaders());

    try {
      const tools = await client.listTools();
      const resources = await client.listResources();

      expect(tools.tools.map((tool) => tool.name)).toContain("tweetapi_docs_search");
      expect(tools.tools.map((tool) => tool.name)).toContain("tweetapi_search");
      expect(resources.resources.map((resource) => resource.uri)).toContain("tweetapi://docs/llms");
      expect(authFetch).toHaveBeenCalled();
    } finally {
      await client.close();
      await app.close();
    }
  });

  it("applies the all-request MCP limiter even with valid MCP token auth", async () => {
    const app = await listen(
      protectedOptions({
        rateLimit: 1,
        invalidAuthRateLimit: 10,
      })
    );

    try {
      const first = await postMcp(app.url, authHeaders());
      const second = await postMcp(app.url, authHeaders());

      expect(first.status).not.toBe(429);
      expect(second.status).toBe(429);
    } finally {
      await app.close();
    }
  });

  it("applies a stricter limiter to missing and invalid-looking auth", async () => {
    const app = await listen({
      rateLimit: 10,
      invalidAuthRateLimit: 1,
    });

    try {
      const first = await postMcp(app.url);
      const second = await postMcp(app.url, { Authorization: "Bearer bad" });

      expect(first.status).not.toBe(429);
      expect(second.status).toBe(429);
    } finally {
      await app.close();
    }
  });

  it("does not trust X-Forwarded-For for app-level rate limiting", async () => {
    const app = await listen(
      protectedOptions({
        rateLimit: 1,
        invalidAuthRateLimit: 10,
      })
    );

    try {
      const first = await postMcp(app.url, {
        ...authHeaders(),
        "X-Forwarded-For": "198.51.100.1",
      });
      const second = await postMcp(app.url, {
        ...authHeaders(),
        "X-Forwarded-For": "198.51.100.2",
      });

      expect(first.status).not.toBe(429);
      expect(second.status).toBe(429);
    } finally {
      await app.close();
    }
  });

  it("counts requests per client address from CF-Connecting-IP", async () => {
    const app = await listen(
      protectedOptions({
        rateLimit: 1,
        invalidAuthRateLimit: 10,
      })
    );

    try {
      const first = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.1",
      });
      const otherClient = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.2",
      });
      const repeat = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.1",
      });

      expect(first.status).not.toBe(429);
      expect(otherClient.status).not.toBe(429);
      expect(repeat.status).toBe(429);
    } finally {
      await app.close();
    }
  });

  it("falls back to the socket address when the client IP header is not an IP", async () => {
    const app = await listen(
      protectedOptions({
        rateLimit: 1,
        invalidAuthRateLimit: 10,
      })
    );

    try {
      const first = await postMcp(app.url, { ...authHeaders(), "CF-Connecting-IP": "not-an-ip" });
      const second = await postMcp(app.url, { ...authHeaders(), "CF-Connecting-IP": "also-bad" });

      expect(first.status).not.toBe(429);
      expect(second.status).toBe(429);
    } finally {
      await app.close();
    }
  });

  it("ignores CF-Connecting-IP when the client IP header is turned off", async () => {
    const app = await listen(
      protectedOptions({
        rateLimit: 1,
        invalidAuthRateLimit: 10,
        clientIpHeader: null,
      })
    );

    try {
      const first = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.1",
      });
      const second = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.2",
      });

      expect(first.status).not.toBe(429);
      expect(second.status).toBe(429);
    } finally {
      await app.close();
    }
  });

  it("caps total MCP traffic with the global limiter", async () => {
    const app = await listen(
      protectedOptions({
        rateLimit: 10,
        invalidAuthRateLimit: 10,
        accountReservedRequests: 1,
        globalRateLimit: 1,
      })
    );

    try {
      const first = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.1",
      });
      const second = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.2",
      });

      expect(first.status).not.toBe(429);
      expect(second.status).toBe(429);
    } finally {
      await app.close();
    }
  });

  it.each([
    ["no token", () => ({})],
    ["a malformed token", () => ({ Authorization: "Bearer not-a-token" })],
    [
      "an expired token",
      () => authHeaders(makeAccessToken({ exp: Math.floor(Date.now() / 1000) - 3600 })),
    ],
    ["a bad signature", () => authHeaders(makeAccessToken({}, "a-different-secret"))],
    ["a wrong issuer", () => authHeaders(makeAccessToken({ iss: "https://evil.example" }))],
    ["a wrong audience", () => authHeaders(makeAccessToken({ aud: "https://other.example/mcp" }))],
    ["a missing scope", () => authHeaders(makeAccessToken({ scope: "offline_access" }))],
  ])(
    "does not count a request with %s toward the account or shared limit",
    async (_label, strangerHeaders) => {
      const authFetch = createGrantResolver();
      const app = await listen(
        protectedOptions({
          rateLimit: 10,
          invalidAuthRateLimit: 10,
          accountRateLimit: 1,
          accountReservedRequests: 0,
          globalRateLimit: 1,
          authFetch,
        })
      );

      try {
        const stranger = await postMcp(app.url, {
          ...strangerHeaders(),
          "CF-Connecting-IP": "198.51.100.1",
        });
        const customer = await postMcp(app.url, {
          ...authHeaders(),
          "CF-Connecting-IP": "198.51.100.2",
        });

        expect([401, 403]).toContain(stranger.status);
        expect(customer.status).toBe(200);
        expect(authFetch).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    }
  );

  it("checks the global limiter before asking the dashboard for the grant", async () => {
    const authFetch = createGrantResolver();
    const app = await listen(
      protectedOptions({
        rateLimit: 10,
        invalidAuthRateLimit: 10,
        accountReservedRequests: 1,
        globalRateLimit: 1,
        authFetch,
      })
    );

    try {
      const first = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.1",
      });
      const second = await postMcp(app.url, {
        ...authHeaders(),
        "CF-Connecting-IP": "198.51.100.2",
      });

      expect(first.status).not.toBe(429);
      expect(second.status).toBe(429);
      expect(authFetch).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("limits one account across addresses and grants while another account is served", async () => {
    const app = await listen(protectedOptions({ rateLimit: 10, accountRateLimit: 2 }));

    try {
      const first = await postMcp(app.url, accountHeaders("user_1", "198.51.100.1", "grant_1"));
      const second = await postMcp(app.url, accountHeaders("user_1", "198.51.100.2", "grant_2"));
      const third = await postMcp(app.url, accountHeaders("user_1", "198.51.100.3", "grant_1"));
      const fourth = await postMcp(app.url, accountHeaders("user_1", "198.51.100.4", "grant_2"));
      const other = await postMcp(app.url, accountHeaders("user_2", "198.51.100.5", "grant_3"));

      expect([first.status, second.status]).toEqual([200, 200]);
      expect([third.status, fourth.status]).toEqual([429, 429]);
      expect(other.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("answers an account over its limit exactly like a client over its limit", async () => {
    const perClient = await listen(protectedOptions({ rateLimit: 1 }));
    const perAccount = await listen(protectedOptions({ rateLimit: 10, accountRateLimit: 1 }));

    try {
      await postMcp(perClient.url, accountHeaders("user_1"));
      await postMcp(perAccount.url, accountHeaders("user_1"));
      const clientRefusal = await postMcp(perClient.url, accountHeaders("user_1"));
      const accountRefusal = await postMcp(perAccount.url, accountHeaders("user_1"));

      expect(accountRefusal.status).toBe(429);
      expect(JSON.parse(accountRefusal.text)).toEqual({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Too many MCP requests." },
        id: null,
      });
      expect(clientRefusal.status).toBe(accountRefusal.status);
      expect(clientRefusal.text).toBe(accountRefusal.text);
      expect([...clientRefusal.headers.keys()]).toEqual([...accountRefusal.headers.keys()]);
    } finally {
      await perClient.close();
      await perAccount.close();
    }
  });

  it("keeps requests over the account limit out of the shared limit and the grant lookup", async () => {
    const authFetch = createGrantResolver();
    const app = await listen(
      protectedOptions({
        rateLimit: 10,
        accountRateLimit: 1,
        accountReservedRequests: 0,
        globalRateLimit: 2,
        authFetch,
      })
    );

    try {
      const statuses: number[] = [];
      for (let request = 0; request < 5; request += 1) {
        statuses.push((await postMcp(app.url, accountHeaders("user_1"))).status);
      }
      const other = await postMcp(app.url, accountHeaders("user_2", "198.51.100.2"));

      expect(statuses).toEqual([200, 429, 429, 429, 429]);
      expect(other.status).toBe(200);
      expect(authFetch).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it("still serves an account within its reserve when the shared limit is reached", async () => {
    const authFetch = createGrantResolver();
    const app = await listen(
      protectedOptions({
        rateLimit: 20,
        accountRateLimit: 10,
        accountReservedRequests: 2,
        globalRateLimit: 6,
        authFetch,
      })
    );

    try {
      for (const account of ["busy_1", "busy_2", "busy_1", "busy_2", "busy_1", "busy_2"]) {
        expect((await postMcp(app.url, accountHeaders(account))).status).toBe(200);
      }

      const busy = await postMcp(app.url, accountHeaders("busy_1"));
      const quiet = [
        await postMcp(app.url, accountHeaders("quiet", "198.51.100.2")),
        await postMcp(app.url, accountHeaders("quiet", "198.51.100.2")),
        await postMcp(app.url, accountHeaders("quiet", "198.51.100.2")),
      ];

      expect(busy.status).toBe(429);
      expect(rpcErrorMessage(busy)).toBe("The MCP service is busy. Try again shortly.");
      expect(quiet.map((result) => result.status)).toEqual([200, 200, 429]);
      expect(rpcErrorMessage(quiet[2]!)).toBe("The MCP service is busy. Try again shortly.");
      expect(authFetch).toHaveBeenCalledTimes(8);
    } finally {
      await app.close();
    }
  });

  it("applies the account limit first when the reserve is higher", async () => {
    const app = await listen(
      protectedOptions({
        rateLimit: 10,
        accountRateLimit: 2,
        accountReservedRequests: 5,
        globalRateLimit: 1,
      })
    );

    try {
      const results = [
        await postMcp(app.url, accountHeaders("user_1")),
        await postMcp(app.url, accountHeaders("user_1")),
        await postMcp(app.url, accountHeaders("user_1")),
      ];

      expect(results.map((result) => result.status)).toEqual([200, 200, 429]);
      expect(rpcErrorMessage(results[2]!)).toBe("Too many MCP requests.");
    } finally {
      await app.close();
    }
  });

  it("does not count a badly signed token toward the account it names", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = await listen(
      protectedOptions({
        rateLimit: 10,
        invalidAuthRateLimit: 10,
        accountRateLimit: 2,
        accountReservedRequests: 0,
        globalRateLimit: 2,
      })
    );
    const unsigned = makeAccessToken({ sub: "user_1" }, "a-different-secret");

    try {
      for (let request = 0; request < 4; request += 1) {
        expect((await postMcp(app.url, authHeaders(unsigned))).status).toBe(401);
      }
      const results = [
        await postMcp(app.url, accountHeaders("user_1")),
        await postMcp(app.url, accountHeaders("user_1")),
        await postMcp(app.url, accountHeaders("user_1")),
      ];

      expect(results.map((result) => result.status)).toEqual([200, 200, 429]);
      expect(rpcErrorMessage(results[2]!)).toBe("Too many MCP requests.");
    } finally {
      await app.close();
    }
  });

  it("serves an account again once its window is over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const app = await listen(protectedOptions({ rateLimit: 10, accountRateLimit: 1 }));

    try {
      expect((await postMcp(app.url, accountHeaders("user_1"))).status).toBe(200);
      vi.setSystemTime(Date.now() + 59_999);
      expect((await postMcp(app.url, accountHeaders("user_1"))).status).toBe(429);
      vi.setSystemTime(Date.now() + 1);
      expect((await postMcp(app.url, accountHeaders("user_1"))).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("reads the account limit and the reserve from the environment", async () => {
    vi.stubEnv("MCP_ACCOUNT_RATE_LIMIT_PER_MINUTE", "3");
    vi.stubEnv("MCP_ACCOUNT_RESERVED_REQUESTS_PER_MINUTE", "2");
    const limited = await listen(protectedOptions({ rateLimit: 100 }));
    const shared = await listen(protectedOptions({ rateLimit: 100, globalRateLimit: 1 }));

    try {
      expect(await countServed(limited.url, accountHeaders("user_1"), 5)).toBe(3);
      expect(await countServed(shared.url, accountHeaders("user_1"), 5)).toBe(2);
    } finally {
      await limited.close();
      await shared.close();
    }
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["zero", "0"],
    ["negative", "-5"],
    ["non-numeric", "many"],
  ])("uses the default account limit and reserve when the setting is %s", async (_label, value) => {
    vi.stubEnv("MCP_ACCOUNT_RATE_LIMIT_PER_MINUTE", value);
    vi.stubEnv("MCP_ACCOUNT_RESERVED_REQUESTS_PER_MINUTE", value);
    const limited = await listen(protectedOptions({ rateLimit: 1_000 }));
    const shared = await listen(protectedOptions({ rateLimit: 1_000, globalRateLimit: 1 }));

    try {
      expect(await countServed(limited.url, accountHeaders("user_1"), 605)).toBe(600);
      expect(await countServed(shared.url, accountHeaders("user_1"), 105)).toBe(100);
    } finally {
      await limited.close();
      await shared.close();
    }
  });

  it("logs one line per account and window, and one per window for the shared limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = await listen(
      protectedOptions({
        rateLimit: 100,
        accountRateLimit: 3,
        accountReservedRequests: 1,
        globalRateLimit: 4,
      })
    );
    const sent: Array<Record<string, string>> = [];
    const send = async (account: string, address: string, grantId: string) => {
      const headers = accountHeaders(account, address, grantId);
      sent.push(headers);
      await postMcp(app.url, headers);
    };
    const sendAll = async () => {
      for (let request = 0; request < 6; request += 1) {
        await send("user_1", `198.51.100.${request}`, `grant_${(request % 2) + 1}`);
      }
      for (let request = 0; request < 6; request += 1) {
        await send("user_2", `203.0.113.${request}`, "grant_3");
      }
    };
    const expected = [
      "[mcp] rate-limited grant=grant_2 limit=account",
      "[mcp] rate-limited limit=shared",
      "[mcp] rate-limited grant=grant_3 limit=account",
    ];

    try {
      await sendAll();
      expect(log.mock.calls.map(([line]) => line)).toEqual(expected);

      vi.setSystemTime(Date.now() + 60_000);
      await sendAll();
      const lines = [log, warn, error].flatMap((spy) => spy.mock.calls.map(([line]) => line));
      expect(lines).toEqual([...expected, ...expected]);

      const output = lines.join("\n");
      for (const headers of sent) {
        expect(output).not.toContain(headers.Authorization!.slice("Bearer ".length));
        expect(output).not.toContain(headers["CF-Connecting-IP"]);
      }
      for (const secret of ["user_", "127.0.0.1", "Bearer", TEST_RESOLVED_API_KEY]) {
        expect(output).not.toContain(secret);
      }
    } finally {
      await app.close();
    }
  });

  it("reports how many requests a rate-limit key made in its window", () => {
    const limiter = createFixedWindowRateLimiter(2, 60_000, "refuse", 1);

    expect(limiter.hit("a")).toEqual({ allowed: true, count: 1, firstOverLimit: false });
    expect(limiter.hit("a")).toEqual({ allowed: true, count: 2, firstOverLimit: false });
    expect(limiter.hit("a")).toEqual({ allowed: false, count: 3, firstOverLimit: true });
    expect(limiter.hit("a")).toEqual({ allowed: false, count: 4, firstOverLimit: false });
    expect(limiter.hit("b")).toEqual({ allowed: false, count: 0, firstOverLimit: false });
  });

  it("bounds the number of tracked rate-limit keys and reclaims expired ones", async () => {
    const limiter = createFixedWindowRateLimiter(5, 20, "refuse", 2);

    expect(limiter.allow("a")).toBe(true);
    expect(limiter.allow("b")).toBe(true);
    expect(limiter.allow("c")).toBe(false);
    expect(limiter.allow("a")).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(limiter.allow("c")).toBe(true);
  });

  it("tracks a new key in place of the oldest one when the list is full", () => {
    const limiter = createFixedWindowRateLimiter(1, 60_000, "drop-oldest", 3);

    for (let key = 0; key < 100; key += 1) {
      expect(limiter.allow(`key_${key}`)).toBe(true);
    }

    // With a limit of 1, a refused key is still tracked and a served one was dropped.
    expect(["key_97", "key_98", "key_99"].map(limiter.allow)).toEqual([false, false, false]);
    expect(limiter.allow("key_96")).toBe(true);
    expect(["key_98", "key_99", "key_96"].map(limiter.allow)).toEqual([false, false, false]);
    expect(limiter.allow("key_97")).toBe(true);
  });

  it("counts a restarted window as new when it drops the oldest key", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const limiter = createFixedWindowRateLimiter(1, 60_000, "drop-oldest", 3);
    const allowAt = (offset: number, key: string) => {
      vi.setSystemTime(start + offset);
      return limiter.allow(key);
    };

    expect([allowAt(0, "z"), allowAt(1, "a"), allowAt(2, "b"), allowAt(3, "c")]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    // "z" was dropped for "c". "a" starts a new window, so "b" is now the oldest, then "c".
    expect(allowAt(60_001, "a")).toBe(true);
    expect(allowAt(60_001, "d")).toBe(true);
    expect(["a", "c", "d"].map((key) => allowAt(60_001, key))).toEqual([false, false, false]);
    expect(allowAt(60_001, "e")).toBe(true);
    expect(["a", "d", "e"].map((key) => allowAt(60_001, key))).toEqual([false, false, false]);
  });

  it.each([
    ["requests", { rateLimit: 1 }, true, 405],
    ["missing auth", { rateLimit: 10, invalidAuthRateLimit: 1 }, false, 401],
  ])(
    "serves a new address when the client list for %s is full",
    async (_label, options, signedIn, served) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const send = directSender(options);
      const headers = signedIn ? { authorization: authHeaders().Authorization } : {};
      const address = (index: number) => `10.0.${index >> 8}.${index & 255}`;

      for (let index = 0; index < 10_000; index += 1) {
        expect(await send(address(index), headers)).toBe(served);
      }

      expect(await send(address(0), headers)).toBe(429);
      expect(await send("203.0.113.1", headers)).toBe(served);
      // Only the oldest address made room; the next oldest is still over its limit.
      expect(await send(address(1), headers)).toBe(429);
      expect(await send(address(9_999), headers)).toBe(429);
      expect(await send(address(0), headers)).toBe(served);
    }
  );

  it("refuses a new account when the account list is full, until a window is over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const send = directSender({ rateLimit: 100_000, accountRateLimit: 1 });
    const sendAs = (account: string) =>
      send("198.51.100.1", { authorization: accountHeaders(account).Authorization });

    for (let index = 0; index < 10_000; index += 1) {
      expect(await sendAs(`user_${index}`)).toBe(405);
    }

    expect(await sendAs("new_user")).toBe(429);
    expect(await sendAs("user_0")).toBe(429);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await sendAs("new_user")).toBe(405);
  });

  it.each([
    ["addresses in one /64", "2001:db8:1:2::1", "2001:db8:1:2:ffff:ffff:ffff:ffff"],
    ["a compressed and a full spelling", "2001:db8::1", "2001:0db8:0000:0000:0000:0000:0000:0001"],
    ["zeros compressed in two places", "2001:db8:0:2::1", "2001:db8::2:0:0:0:1"],
    ["lower and upper case", "2001:db8:a:b::1", "2001:DB8:A:B::1"],
    ["with and without a zone ID", "fe80::1", "fe80::1%eth0"],
    ["with and without a dotted part", "2001:db8:1:2::1", "2001:db8:1:2:3:4:203.0.113.7"],
    ["IPv4 and its IPv6 form", "203.0.113.7", "::ffff:203.0.113.7"],
    ["IPv4 and its IPv6 form in hex", "203.0.113.7", "::FFFF:CB00:7107"],
    ["IPv4 and its full IPv6 form", "203.0.113.7", "0:0:0:0:0:ffff:203.0.113.7"],
  ])("counts %s as one client", async (_label, first, second) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sendRequest = directSender({ rateLimit: 1 });
    const sendInvalidAuth = directSender({ rateLimit: 10, invalidAuthRateLimit: 1 });

    expect([await sendRequest(first), await sendRequest(second)]).toEqual([401, 429]);
    expect([await sendInvalidAuth(first), await sendInvalidAuth(second)]).toEqual([401, 429]);
  });

  it.each([
    ["two /64 networks", "2001:db8:1:2::1", "2001:db8:1:3::1"],
    ["two /64 networks with compressed zeros", "2001:db8::1", "2001:db8:0:1::1"],
    ["IPv4 neighbours", "203.0.113.7", "203.0.113.8"],
    ["IPv4 neighbours in IPv6 form", "::ffff:203.0.113.7", "::ffff:203.0.113.8"],
  ])("counts %s as two clients", async (_label, first, second) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sendRequest = directSender({ rateLimit: 1 });
    const sendInvalidAuth = directSender({ rateLimit: 10, invalidAuthRateLimit: 1 });

    expect([await sendRequest(first), await sendRequest(second)]).toEqual([401, 401]);
    expect([await sendInvalidAuth(first), await sendInvalidAuth(second)]).toEqual([401, 401]);
  });

  it.each([
    "2001:db8::/64",
    "[2001:db8::1]",
    "2001:db8::1::2",
    "2001:db8:1:2:3:4:5:6:7",
    "::ffff:203.0.113.300",
    "%eth0",
    ":",
    "",
  ])("counts the socket address when the client address is %j", async (invalid) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const send = directSender({ rateLimit: 1 });

    expect(await send(invalid, {}, "198.51.100.1")).toBe(401);
    expect(await send(undefined, {}, "198.51.100.1")).toBe(429);
    expect(await send(invalid, {}, "198.51.100.2")).toBe(401);
  });

  it("counts a socket address in IPv6 form as that IPv4 address", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const send = directSender({ rateLimit: 1 });

    expect(await send(undefined, {}, "198.51.100.1")).toBe(401);
    expect(await send(undefined, {}, "::ffff:198.51.100.1")).toBe(429);
  });

  it("keeps a grant ID with a line break on one log line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = await listen(protectedOptions({ accountRateLimit: 1 }));
    const grant_id = "grant_1\n[mcp] second\r\nline";
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    };

    try {
      const headers = authHeaders(makeAccessToken({ grant_id }));
      await postMcp(app.url, headers, initialize);
      await postMcp(app.url, headers, initialize);
      await postMcp(app.url, authHeaders(makeAccessToken({ grant_id, exp: 1 })));

      const lines = [...log.mock.calls, ...warn.mock.calls].map(([line]) => String(line));
      expect(lines).toEqual([
        expect.stringMatching(/^\[mcp\] initialize grant=grant_1\?\[mcp\] second\?\?line client=/u),
        "[mcp] rate-limited grant=grant_1?[mcp] second??line limit=account",
        expect.stringMatching(
          /^\[mcp-auth\] rejected .* grant=grant_1\?\[mcp\] second\?\?line ua=/u
        ),
      ]);
      expect(lines.join("")).not.toMatch(/[\r\n]/u);
    } finally {
      await app.close();
    }
  });

  it("calls docs tools with a dashboard-backed MCP access token", async () => {
    const docsService = new TweetApiDocsService(
      vi.fn(async (url: string | URL | Request) =>
        response(
          String(url) === DOCS_SOURCES.aiDocsV2
            ? "# Search\n\nGET /tw-v2/search accepts query and type."
            : "# TweetAPI\n\nTweetAPI public summary."
        )
      ),
      () => 1_000
    );
    const app = await listen(protectedOptions({ docsService }));
    const client = await connectClient(app.url, authHeaders());

    try {
      const result = await client.callTool({
        name: "tweetapi_docs_search",
        arguments: { query: "search", limit: 1 },
      });
      const body = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}");

      expect(result.isError).toBeUndefined();
      expect(body.matches[0]).toMatchObject({
        sourceUrl: DOCS_SOURCES.aiDocsV2,
      });
    } finally {
      await client.close();
      await app.close();
    }
  });

  it("rejects MCP access tokens without the read scope", async () => {
    const app = await listen(protectedOptions());

    try {
      const result = await postMcp(
        app.url,
        authHeaders(makeAccessToken({ scope: "offline_access" }))
      );
      const body = JSON.parse(result.text);

      expect(result.status).toBe(403);
      expect(result.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
      expect(body.error.message).toContain(REQUIRED_MCP_SCOPE);
    } finally {
      await app.close();
    }
  });

  it("rejects raw TweetAPI API keys instead of forwarding them to the upstream API", async () => {
    const authFetch = createGrantResolver();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] })));
    const app = await listen(
      protectedOptions({
        apiBaseUrl: "https://api.example.test",
        authFetch,
        fetch: fetchMock,
      })
    );

    try {
      const result = await postMcp(
        app.url,
        {
          Authorization: "Bearer sk_YOUR_TEST_KEY",
        },
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "tweetapi_search",
            arguments: { query: "tweetapi", type: "Latest" },
          },
        }
      );

      expect(result.status).toBe(401);
      expect(result.headers.get("www-authenticate")).toContain('error="invalid_token"');
      expect(authFetch).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("forwards hosted live tools with a resolved dashboard-backed API key", async () => {
    const authFetch = createGrantResolver(TEST_RESOLVED_API_KEY);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "1" }] })));
    const app = await listen(
      protectedOptions({
        apiBaseUrl: "https://api.example.test",
        authFetch,
        fetch: fetchMock,
      })
    );
    const client = await connectClient(app.url, authHeaders());

    try {
      const result = await client.callTool({
        name: "tweetapi_search",
        arguments: { query: "tweetapi", type: "Latest" },
      });
      const body = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}");

      expect(result.isError).toBeUndefined();
      expect(body).toMatchObject({
        tool: "tweetapi_search",
        statusCode: 200,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
      expect(url.toString()).toBe(
        "https://api.example.test/tw-v2/search?query=tweetapi&type=Latest"
      );
      expect(init.headers).toMatchObject({
        "X-API-Key": TEST_RESOLVED_API_KEY,
        "X-TweetAPI-Client": "hosted-mcp",
      });
      expect(authFetch).toHaveBeenCalled();
    } finally {
      await client.close();
      await app.close();
    }
  });

  it("rejects tool arguments over the element limit before schema validation", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { tweets: [] } })));
    const app = await listen(
      protectedOptions({ apiBaseUrl: "https://api.example.test", fetch: fetchMock })
    );
    const client = await connectClient(app.url, authHeaders());
    // The `ids` key counts as one element, so 999 IDs is exactly at the limit.
    const atLimit = Array.from({ length: MAX_TOOL_INPUT_ELEMENTS - 1 }, () => "1");
    const overLimit = [...atLimit, "1"];
    const text = (result: Awaited<ReturnType<typeof client.callTool>>) =>
      result.content[0]?.type === "text" ? result.content[0].text : "";

    try {
      const rejected = await client.callTool({
        name: "tweetapi_tweet_details_by_ids",
        arguments: { ids: overLimit },
      });
      const validated = await client.callTool({
        name: "tweetapi_tweet_details_by_ids",
        arguments: { ids: atLimit },
      });

      expect(rejected.isError).toBe(true);
      expect(text(rejected)).toContain(
        `arguments contain more than the maximum of ${MAX_TOOL_INPUT_ELEMENTS} elements`
      );
      expect(text(rejected)).not.toContain("Input validation error");
      // At the limit the input reaches schema validation, which caps the batch at 200.
      expect(validated.isError).toBe(true);
      expect(text(validated)).toContain("Input validation error");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await app.close();
    }
  });

  it("keeps the largest real input, 200 post IDs, within the element limit", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { tweets: [] } })));
    const app = await listen(
      protectedOptions({ apiBaseUrl: "https://api.example.test", fetch: fetchMock })
    );
    const client = await connectClient(app.url, authHeaders());

    try {
      const result = await client.callTool({
        name: "tweetapi_tweet_details_by_ids",
        arguments: {
          ids: Array.from({ length: 200 }, (_, index) => String(1_000 + index)),
          responseFormat: "compact",
        },
      });

      expect(result.isError).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      await app.close();
    }
  });

  it("rejects requests over the whole-request element limit before the SDK validates them", async () => {
    const app = await listen(protectedOptions());
    // jsonrpc, id, method, params, name and arguments are 6 elements; the rest are the values.
    const promptsGet = (values: number) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: {
        name: "integrate_tweetapi",
        arguments: Object.fromEntries(Array.from({ length: values }, (_, i) => [`a${i}`, 0])),
      },
    });
    const limitMessage = `MCP request body has more than ${MAX_REQUEST_ELEMENTS} JSON array elements and object keys.`;

    try {
      const atLimit = await postMcp(app.url, authHeaders(), promptsGet(MAX_REQUEST_ELEMENTS - 6));
      const overLimit = await postMcp(app.url, authHeaders(), promptsGet(MAX_REQUEST_ELEMENTS - 5));

      // At the limit the SDK gets the request and rejects the non-string prompt arguments itself.
      expect(atLimit.status).toBe(200);
      expect(atLimit.text).toContain('"error"');
      expect(atLimit.text).not.toContain(limitMessage);
      expect(overLimit.status).toBe(413);
      expect(JSON.parse(overLimit.text)).toEqual({
        jsonrpc: "2.0",
        error: { code: -32000, message: limitMessage },
        id: null,
      });
    } finally {
      await app.close();
    }
  });

  it("counts nested values and every message of a batch toward the request element limit", async () => {
    const app = await listen(protectedOptions());
    let nested: unknown = [];
    for (let depth = 0; depth < MAX_REQUEST_ELEMENTS; depth += 1) {
      nested = [nested];
    }
    // 50 messages of 46 elements each: every message is small, the batch as a whole is not.
    const batch = Array.from({ length: 50 }, (_, id) => ({
      jsonrpc: "2.0",
      id,
      method: "prompts/get",
      params: {
        name: "integrate_tweetapi",
        arguments: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`a${i}`, "x"])),
      },
    }));

    try {
      const deep = await postMcp(app.url, authHeaders(), {
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        params: { _meta: { nested } },
      });
      const batched = await postMcp(app.url, authHeaders(), batch);

      expect(deep.status).toBe(413);
      expect(batched.status).toBe(413);
    } finally {
      await app.close();
    }
  });

  it("logs who was rejected, with the grant of an expired token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = await listen(protectedOptions());

    try {
      const expired = makeAccessToken({ exp: Math.floor(Date.now() / 1000) - 3600 });
      await postMcp(app.url, { "User-Agent": "health-check/1.0" });
      await postMcp(app.url, { ...authHeaders(expired), "User-Agent": 'odd"agent\u00e9' });

      const lines = warn.mock.calls.map(([line]) => String(line));
      expect(lines[0]).toContain("status=missing");
      expect(lines[0]).toContain('ua="health-check/1.0"');
      expect(lines[0]).not.toContain("grant=");
      expect(lines[1]).toContain("grant=grant_1");
      expect(lines[1]).toContain(`ua="odd'agent?"`);
      expect(lines[1]).toContain("reason=MCP access token is expired.");
    } finally {
      await app.close();
    }
  });

  it("does not trust the grant of a token with a bad signature", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = await listen(protectedOptions());

    try {
      await postMcp(app.url, authHeaders(makeAccessToken({}, "wrong-secret")));

      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("reason=MCP access token is invalid.");
      expect(line).not.toContain("grant=");
    } finally {
      await app.close();
    }
  });

  it("logs the grant when the dashboard reports it inactive", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = await listen(
      protectedOptions({ authFetch: vi.fn(async () => new Response("{}", { status: 404 })) })
    );

    try {
      expect((await postMcp(app.url, authHeaders())).status).toBe(401);
      expect(String(warn.mock.calls[0]?.[0])).toContain("grant=grant_1");
    } finally {
      await app.close();
    }
  });

  it("logs each authenticated initialize with its grant and client", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const app = await listen(protectedOptions());
    const client = await connectClient(app.url, authHeaders());

    try {
      expect(log.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringContaining(
          '[mcp] initialize grant=grant_1 client="tweetapi-hosted-test/0.1.0"'
        )
      );
    } finally {
      await client.close();
      await app.close();
    }
  });

  it("serves protocol discovery: initialize, server instructions, and live output schemas", async () => {
    const app = await listen(protectedOptions());
    const client = await connectClient(app.url, authHeaders());

    try {
      expect(client.getServerVersion()).toMatchObject({ name: "tweetapi-mcp" });
      expect(client.getInstructions()).toContain("tweetapi_account_usage");
      const tools = await client.listTools();
      const usage = tools.tools.find((tool) => tool.name === "tweetapi_account_usage");

      expect(usage?.annotations?.readOnlyHint).toBe(true);
      expect(usage?.outputSchema?.properties).toHaveProperty("cost");
      const liveNames = new Set(LIVE_TOOL_ENDPOINTS.map((tool) => tool.name));
      const liveTools = tools.tools.filter((tool) => liveNames.has(tool.name));
      expect(liveTools).toHaveLength(LIVE_TOOL_ENDPOINTS.length);
      expect(liveTools.every((tool) => tool.outputSchema?.type === "object")).toBe(true);
    } finally {
      await client.close();
      await app.close();
    }
  });

  it.each([
    ["expired", { exp: Math.floor(Date.now() / 1000) - 3600 }, undefined, "expired"],
    ["wrong audience", { aud: "https://other.example/mcp" }, undefined, "audience"],
    ["wrong issuer", { iss: "https://evil.example" }, undefined, "issuer"],
    ["bad signature", {}, "a-different-secret", "invalid"],
    ["missing grant", { grant_id: undefined }, undefined, "grant"],
  ])(
    "rejects a %s token with an OAuth challenge before resolving a key",
    async (_label, overrides, secret, reason) => {
      const authFetch = createGrantResolver();
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] })));
      const app = await listen(
        protectedOptions({ authFetch, fetch: fetchMock, apiBaseUrl: "https://api.example.test" })
      );

      try {
        const result = await postMcp(app.url, authHeaders(makeAccessToken(overrides, secret)));
        const body = JSON.parse(result.text);

        expect(result.status).toBe(401);
        expect(result.headers.get("www-authenticate")).toContain('error="invalid_token"');
        expect(result.headers.get("www-authenticate")).toContain("resource_metadata=");
        expect(body.error.message.toLowerCase()).toContain(reason);
        expect(authFetch).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  );

  it("re-checks the grant on every request, so a revoked grant fails on the next call", async () => {
    let revoked = false;
    const authFetch = vi.fn(async () =>
      revoked
        ? new Response(JSON.stringify({ message: "MCP grant not found" }), { status: 404 })
        : new Response(JSON.stringify({ apiKey: TEST_RESOLVED_API_KEY }), { status: 200 })
    );
    const app = await listen(protectedOptions({ authFetch }));

    try {
      const before = await postMcp(app.url, authHeaders());
      // A refreshed access token for the same grant works the same way.
      const refreshed = await postMcp(
        app.url,
        authHeaders(makeAccessToken({ iat: Math.floor(Date.now() / 1000) + 1 }))
      );
      revoked = true;
      const after = await postMcp(app.url, authHeaders());

      expect(before.status).toBe(200);
      expect(refreshed.status).toBe(200);
      expect(after.status).toBe(401);
      expect(after.headers.get("www-authenticate")).toContain('error="invalid_token"');
      expect(JSON.parse(after.text).error.message).toBe("MCP grant is not active.");
      expect(authFetch).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
    }
  });

  it.each([
    ["is down", async () => Promise.reject(new TypeError("fetch failed")), "unavailable"],
    ["returns 500", async () => new Response("{}", { status: 500 }), "returned an error"],
    [
      "returns a malformed key",
      async () => new Response(JSON.stringify({ apiKey: "YOUR_MALFORMED_KEY" })),
      "valid backing API key",
    ],
  ])(
    "returns 503 without an OAuth challenge when the grant resolver %s",
    async (_label, resolver, reason) => {
      const app = await listen(protectedOptions({ authFetch: vi.fn(resolver) }));

      try {
        const result = await postMcp(app.url, authHeaders());

        expect(result.status).toBe(503);
        expect(result.headers.get("www-authenticate")).toBeNull();
        expect(JSON.parse(result.text).error.message).toContain(reason);
      } finally {
        await app.close();
      }
    }
  );

  it("reports a rejected TweetAPI key as a tool error, not as an MCP sign-in failure", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ statusCode: 401, message: "Invalid API key or no limit configured" }),
          { status: 401 }
        )
    );
    const app = await listen(
      protectedOptions({ apiBaseUrl: "https://api.example.test", fetch: fetchMock })
    );

    try {
      const result = await postMcp(app.url, authHeaders(), {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tweetapi_account_usage", arguments: {} },
      });
      const payload = parseMcpResponseText(result.text);
      const body = JSON.parse(payload.result?.content?.[0]?.text ?? "{}");

      expect(result.status).toBe(200);
      expect(result.headers.get("www-authenticate")).toBeNull();
      expect(payload.result?.isError).toBe(true);
      expect(body.error).toMatchObject({
        code: "TWEETAPI_AUTH_FAILED",
        details: { layer: "tweetapi_api_key" },
      });
      expect(JSON.stringify(body)).not.toContain(TEST_RESOLVED_API_KEY);
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("serves the usage tool and compact results over hosted HTTP with structured content", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("/account/usage")
        ? new Response(
            JSON.stringify({ data: { availableUnits: 5, rateLimit: { requestsPerMinute: 10 } } })
          )
        : new Response(
            JSON.stringify({
              data: { id: "12", username: "jack", name: "jack", banner: "b.jpg" },
            })
          )
    );
    const app = await listen(
      protectedOptions({ apiBaseUrl: "https://api.example.test", fetch: fetchMock })
    );
    const client = await connectClient(app.url, authHeaders());

    try {
      const usage = await client.callTool({ name: "tweetapi_account_usage", arguments: {} });
      const profile = await client.callTool({
        name: "tweetapi_user_by_username",
        arguments: { username: "https://x.com/jack", responseFormat: "compact" },
      });

      expect(usage.structuredContent).toMatchObject({
        cost: { estimatedUnits: 0 },
        result: { data: { availableUnits: 5 } },
      });
      expect(profile.structuredContent).toMatchObject({
        resolvedInput: { username: { value: "jack", source: "link" } },
        result: { user: { username: "jack", url: "https://x.com/jack" } },
        output: { format: "compact" },
      });
      expect(JSON.stringify(profile.structuredContent)).not.toContain("b.jpg");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        "https://api.example.test/tw-v2/user/by-username?username=jack"
      );
    } finally {
      await client.close();
      await app.close();
    }
  });

  it("rejects non-production API base URLs when NODE_ENV is production", async () => {
    vi.stubEnv("NODE_ENV", "production");

    expect(() =>
      createHostedMcpHttpServer({
        apiBaseUrl: "https://api.example.test",
      })
    ).toThrow("Invalid TWEETAPI_API_BASE_URL");
  });
});
