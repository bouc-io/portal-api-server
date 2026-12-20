import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Payment methods: listed and replaced in the caller's org scope (or user
 * scope without an org), with at most one default at a time.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({ paymentMethod: ["findMany", "updateMany", "create"] }),
);
const caller = vi.hoisted(() => ({
  ctx: null as Record<string, unknown> | null,
}));

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/auth")>()),
  getUserContextFromRequest: () => caller.ctx,
}));

const c = await import("./paymentController");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, body: unknown = {}) {
  const r = recordingRes();
  await handler(fakeReq({ body }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];

const CARD = { brand: "visa", last4: "4242", expiry: "12/30" };

beforeEach(() => {
  vi.clearAllMocks();
  caller.ctx = { ...USER_CTX };
});

describe("listPaymentMethods", () => {
  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(c.listPaymentMethods))).toBe(401);
  });

  it.each([
    ["the org", USER_CTX, { org_id: "org-1" }],
    [
      "the user without an org",
      { ...USER_CTX, orgId: null },
      { user_id: "piuser-1" },
    ],
  ])("scopes to %s", async (_c, ctx, where) => {
    caller.ctx = ctx;
    prisma.paymentMethod.findMany.mockResolvedValue([{ id: "pm-1" }]);
    const r = await call(c.listPaymentMethods);
    expect(prisma.paymentMethod.findMany).toHaveBeenCalledWith({
      where,
      orderBy: { created_at: "desc" },
    });
    expect(bodyOf(r)).toEqual({ payment_methods: [{ id: "pm-1" }] });
  });

  it("answers 500 on a database error", async () => {
    prisma.paymentMethod.findMany.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.listPaymentMethods))).toBe(500);
  });
});

describe("upsertPaymentMethod", () => {
  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(c.upsertPaymentMethod, CARD))).toBe(401);
  });

  it.each([
    [{ ...CARD, brand: "" }],
    [{ ...CARD, last4: undefined }],
    [{ ...CARD, expiry: undefined }],
  ])("requires brand, last4 and expiry (%o)", async (body) => {
    expect(statusOf(await call(c.upsertPaymentMethod, body))).toBe(400);
    expect(prisma.paymentMethod.updateMany).not.toHaveBeenCalled();
  });

  it("clears the current default, then stores the new card as default", async () => {
    prisma.paymentMethod.create.mockResolvedValue({ id: "pm-2", ...CARD });
    const r = await call(c.upsertPaymentMethod, CARD);

    expect(prisma.paymentMethod.updateMany).toHaveBeenCalledWith({
      where: { org_id: "org-1", is_default: true },
      data: { is_default: false },
    });
    expect(prisma.paymentMethod.create).toHaveBeenCalledWith({
      data: { org_id: "org-1", ...CARD, is_default: true },
    });
    expect(
      prisma.paymentMethod.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(prisma.paymentMethod.create.mock.invocationCallOrder[0]);
    expect(bodyOf(r)).toEqual({ id: "pm-2", ...CARD });
  });

  it("answers 500 on a database error", async () => {
    prisma.paymentMethod.create.mockRejectedValue(new Error("db"));
    expect(statusOf(await call(c.upsertPaymentMethod, CARD))).toBe(500);
  });
});
