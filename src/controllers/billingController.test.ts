import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Billing: subscription and invoices are scoped to the caller's org when the
 * token has one, else to the user; plan changes close the active row first;
 * a single invoice is readable only by its org or its user.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({
    subscription: ["findMany", "updateMany", "create"],
    invoice: ["findMany", "findUnique"],
  }),
);
const caller = vi.hoisted(() => ({
  ctx: null as Record<string, unknown> | null,
}));

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auth")>()),
  getUserContextFromRequest: () => caller.ctx,
}));

const c = await import("./billingController");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, body: unknown = {}, id = "inv-1") {
  const r = recordingRes();
  await handler(fakeReq({ params: { id }, body }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

const NO_ORG = { ...USER_CTX, orgId: null };

beforeEach(() => {
  vi.clearAllMocks();
  caller.ctx = { ...USER_CTX };
});

describe.each([
  ["getSubscription", c.getSubscription],
  ["updateSubscription", c.updateSubscription],
  ["listInvoices", c.listInvoices],
  ["getInvoice", c.getInvoice],
])("%s", (_name, handler) => {
  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(handler))).toBe(401);
  });
});

describe("getSubscription", () => {
  it("splits the active subscription from the history, scoped to the org", async () => {
    const active = { id: "s2", status: "active" };
    const old = { id: "s1", status: "expired" };
    prisma.subscription.findMany.mockResolvedValue([active, old]);

    const r = await call(c.getSubscription);

    expect(prisma.subscription.findMany).toHaveBeenCalledWith({
      where: { org_id: "org-1" },
      orderBy: { started_at: "desc" },
    });
    expect(bodyOf(r)).toEqual({ current: active, history: [old] });
  });

  it("scopes to the user without an org, and reports no current plan", async () => {
    caller.ctx = NO_ORG;
    prisma.subscription.findMany.mockResolvedValue([]);
    const r = await call(c.getSubscription);
    expect(prisma.subscription.findMany.mock.calls[0][0].where).toEqual({
      user_id: "piuser-1",
    });
    expect(bodyOf(r)).toEqual({ current: null, history: [] });
  });

  it("answers 500 on a database error", async () => {
    prisma.subscription.findMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.getSubscription))).toBe(500);
  });
});

describe("updateSubscription", () => {
  it.each([[{}], [{ plan: "pro" }], [{ price: 10 }]])(
    "requires plan and price unless cancelling (%o)",
    async (body) => {
      expect(statusOf(await call(c.updateSubscription, body))).toBe(400);
      expect(prisma.subscription.updateMany).not.toHaveBeenCalled();
    },
  );

  it("expires the active plan, then creates the new one", async () => {
    prisma.subscription.create.mockResolvedValue({ id: "s3", plan: "pro" });
    const r = await call(c.updateSubscription, { plan: "pro", price: 29 });

    expect(prisma.subscription.updateMany).toHaveBeenCalledWith({
      where: { org_id: "org-1", status: "active" },
      data: { status: "expired", ended_at: expect.any(Date) },
    });
    expect(prisma.subscription.create.mock.calls[0][0].data).toEqual({
      org_id: "org-1",
      plan: "pro",
      price: 29,
      status: "active",
      started_at: expect.any(Date),
    });
    expect(statusOf(r)).toBe(201);
    expect(bodyOf(r)).toEqual({ current: { id: "s3", plan: "pro" } });
  });

  it("cancels without creating a new plan", async () => {
    caller.ctx = NO_ORG;
    const r = await call(c.updateSubscription, { cancel: true });
    expect(prisma.subscription.updateMany).toHaveBeenCalledWith({
      where: { user_id: "piuser-1", status: "active" },
      data: { status: "cancelled", ended_at: expect.any(Date) },
    });
    expect(prisma.subscription.create).not.toHaveBeenCalled();
    expect(bodyOf(r)).toEqual({ current: null });
  });

  it("answers 500 on a database error", async () => {
    prisma.subscription.updateMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.updateSubscription, { cancel: true }))).toBe(
      500,
    );
  });
});

describe("listInvoices", () => {
  it.each([
    ["the org", USER_CTX, { org_id: "org-1" }],
    ["the user without an org", NO_ORG, { user_id: "piuser-1" }],
  ])("scopes to %s, newest first", async (_c, ctx, where) => {
    caller.ctx = ctx;
    prisma.invoice.findMany.mockResolvedValue([{ id: "inv-1" }]);
    const r = await call(c.listInvoices);
    expect(prisma.invoice.findMany).toHaveBeenCalledWith({
      where,
      orderBy: { date: "desc" },
    });
    expect(bodyOf(r)).toEqual({ invoices: [{ id: "inv-1" }] });
  });

  it("answers 500 on a database error", async () => {
    prisma.invoice.findMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.listInvoices))).toBe(500);
  });
});

describe("getInvoice", () => {
  it("answers 404 for an unknown invoice", async () => {
    prisma.invoice.findUnique.mockResolvedValue(null);
    expect(statusOf(await call(c.getInvoice))).toBe(404);
  });

  it.each([
    ["owned by the caller's org", USER_CTX, { org_id: "org-1", user_id: "x" }],
    ["owned by the caller", NO_ORG, { org_id: "org-9", user_id: "piuser-1" }],
  ])("returns an invoice %s", async (_c, ctx, owner) => {
    caller.ctx = ctx;
    const invoice = { id: "inv-1", ...owner };
    prisma.invoice.findUnique.mockResolvedValue(invoice);
    const r = await call(c.getInvoice);
    expect(prisma.invoice.findUnique).toHaveBeenCalledWith({
      where: { id: "inv-1" },
    });
    expect(bodyOf(r)).toEqual(invoice);
  });

  it.each([
    ["another org's invoice", USER_CTX, { org_id: "org-2", user_id: "x" }],
    [
      "an org invoice, to a caller without an org",
      NO_ORG,
      { org_id: "org-1", user_id: null },
    ],
  ])("refuses %s", async (_c, ctx, owner) => {
    caller.ctx = ctx;
    prisma.invoice.findUnique.mockResolvedValue({ id: "inv-1", ...owner });
    expect(statusOf(await call(c.getInvoice))).toBe(403);
  });

  it("answers 500 on a database error", async () => {
    prisma.invoice.findUnique.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.getInvoice))).toBe(500);
  });
});
