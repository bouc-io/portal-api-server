import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The assembled app over a real socket: public endpoints (health under
 * /v1/portal, metrics, OpenAPI, Swagger UI), token verification, the role
 * guard on each portal router, schema validation through the global error
 * handler, and the 404 handler. Controllers have their own tests; here a 2xx
 * only proves the route is wired.
 */

const prisma = vi.hoisted(() => {
  const list = () => vi.fn().mockResolvedValue([]);
  return {
    $queryRaw: vi.fn(),
    llmInstruction: { findMany: list() },
    subscription: { findMany: list() },
    invoice: { findMany: list() },
    paymentMethod: { findMany: list() },
  };
});

vi.mock("./lib/prisma", () => ({ prisma }));
vi.mock("./lib/tokenVerifier", () => ({
  // The token is the caller's single realm role; "bad" fails verification and
  // "anon" verifies without a preferred_username.
  verifyAccessToken: async (token: string) => {
    if (token === "bad") return { ok: false, reason: "signature" };
    if (token === "anon") return { ok: true, payload: {}, alg: "RS256" };
    return {
      ok: true,
      alg: "RS256",
      payload: {
        preferred_username: `${token}-user`,
        org_id: "org-1",
        realm_access: { roles: [token] },
      },
    };
  },
}));

const { default: app } = await import("./app");

let server: Server;
let base: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  prisma.$queryRaw.mockReset();
});

async function hit(
  path: string,
  {
    token,
    method = "GET",
    body,
  }: { token?: string; method?: string; body?: unknown } = {},
) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON (metrics, Swagger UI)
  }
  return { status: res.status, text, json: json as Record<string, unknown> };
}

describe("public endpoints", () => {
  it.each([
    ["/v1/portal/health", { status: "ok" }],
    ["/v1/portal/health/live", { status: "live" }],
  ])("%s answers without a token or database", async (path, body) => {
    const r = await hit(path);
    expect(r.status).toBe(200);
    expect(r.json).toEqual(body);
  });

  it("reports ready and healthy when the database answers", async () => {
    prisma.$queryRaw.mockResolvedValue([]);
    expect((await hit("/v1/portal/health/ready")).status).toBe(200);
    expect((await hit("/v1/portal/health/detailed")).json).toMatchObject({
      status: "healthy",
    });
  });

  it("reports not ready and unhealthy when the database is down", async () => {
    prisma.$queryRaw.mockRejectedValue(new Error("refused"));
    expect((await hit("/v1/portal/health/ready")).status).toBe(503);
    const detailed = await hit("/v1/portal/health/detailed");
    expect(detailed.status).toBe(503);
    expect(detailed.json).toMatchObject({
      checks: { database: { status: "unhealthy", error: "refused" } },
    });
  });

  it("names a non-Error database failure", async () => {
    prisma.$queryRaw.mockRejectedValue("nope");
    expect((await hit("/v1/portal/health/detailed")).json).toMatchObject({
      checks: { database: { error: "Unknown error" } },
    });
  });

  it("serves the OpenAPI spec, Swagger UI and Prometheus metrics", async () => {
    expect((await hit("/openapi.json")).json).toHaveProperty("openapi");
    expect((await hit("/api-docs/")).text).toContain("swagger-ui");
    expect((await hit("/metrics")).text).toMatch(/^# HELP/m);
  });

  it("answers an unknown route with the 404 envelope", async () => {
    const r = await hit("/v1/portal/nope");
    expect(r.status).toBe(404);
    expect(r.json).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

describe("token and role gates", () => {
  it.each([
    ["no token", undefined, 401],
    ["a token that fails verification", "bad", 401],
    ["a verified token without a username", "anon", 401],
    ["an org user", "org_user", 200],
  ])(
    "/v1/portal/instructions with %s answers %i",
    async (_c, token, status) => {
      expect((await hit("/v1/portal/instructions", { token })).status).toBe(
        status,
      );
    },
  );

  it.each([
    ["/v1/portal/billings/subscription", "org_user", 403],
    ["/v1/portal/billings/subscription", "org_admin", 200],
    ["/v1/portal/billings/invoices", "bouc_finance", 200],
    ["/v1/portal/payments", "bouc_finance", 403],
    ["/v1/portal/payments", "org_admin", 200],
    ["/v1/portal/config/instructions", "public_user", 200],
    ["/v1/portal/config/instructions", undefined, 401],
  ])("GET %s as %s answers %i", async (path, token, status) => {
    expect((await hit(path, { token })).status).toBe(status);
  });

  it("keeps billing writes from finance staff", async () => {
    const r = await hit("/v1/portal/billings/subscription", {
      token: "bouc_finance",
      method: "PUT",
      body: { cancel: true },
    });
    expect(r.status).toBe(403);
  });
});

describe("schema validation", () => {
  it.each([
    ["POST", "/v1/portal/instructions"],
    ["PUT", "/v1/portal/instructions/i-1"],
    ["PUT", "/v1/portal/billings/subscription"],
    ["PUT", "/v1/portal/payments"],
  ])("%s %s rejects a non-object body", async (method, path) => {
    const r = await hit(path, { token: "org_admin", method, body: [] });
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
  });
});
