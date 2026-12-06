import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Portal instructions are personal. Two defects were measured on 2026-11-02 and
 * each has a test here:
 *
 * 1. createInstruction wrote `{ org_id }` whenever the caller's token carried an
 *    org, so a "personal" instruction became an org-wide row that every
 *    colleague could edit and delete.
 * 2. Because /v1/portal/config/instructions (what agent-api fetches) filters on
 *    user_id, those rows were never delivered to the agent. Each half was
 *    defensible alone; only the pair was wrong. The round-trip test below is
 *    the one that would have caught it.
 */
const findMany = vi.fn().mockResolvedValue([]);
const findUnique = vi.fn();
const create = vi.fn().mockResolvedValue({ id: "i1" });
const update = vi.fn().mockResolvedValue({ id: "i1", is_active: false });
const destroy = vi.fn().mockResolvedValue({ id: "i1" });

const caller = vi.hoisted(() => ({
  ctx: {} as Record<string, unknown> | null,
}));

vi.mock("../lib/prisma", () => ({
  prisma: {
    llmInstruction: { findMany, findUnique, create, update, delete: destroy },
  },
}));
vi.mock("../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth")>();
  return {
    ...actual,
    getUserContextFromRequest: () => caller.ctx,
  };
});

const {
  listInstructions,
  createInstruction,
  updateInstruction,
  deleteInstruction,
  toggleInstruction,
  listActiveInstructions,
} = await import("./instructionsController");

const ORG = "a0000000-0000-4000-8000-000000000001";
const ME = "piuser-1";
const COLLEAGUE = "piuser-2";

/** A caller WITH an org, which is the case that used to break. */
const asOrgMember = () => {
  caller.ctx = {
    userId: ME,
    orgId: ORG,
    roles: ["bouc_admin"],
    accessToken: "tok",
  };
};

function fakeRes() {
  const res = {
    json: vi.fn(() => res),
    status: vi.fn(() => res),
    send: vi.fn(() => res),
  } as unknown as Response;
  return res;
}

const req = (over: Record<string, unknown> = {}) =>
  ({ params: {}, body: {}, headers: {}, ...over }) as unknown as Request;

describe("portal instructions are personal, not org-wide", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    asOrgMember();
  });

  it("creates with user_id and never writes org_id, even for a caller with an org", async () => {
    await createInstruction(
      req({ body: { title: "t", content: "c" } }),
      fakeRes(),
    );

    const { data } = create.mock.calls[0][0];
    expect(data.user_id).toBe(ME);
    expect("org_id" in data).toBe(false);
  });

  it("keeps the create scope and the agent's read filter on the same column", async () => {
    await createInstruction(
      req({ body: { title: "t", content: "c" } }),
      fakeRes(),
    );
    await listActiveInstructions(req(), fakeRes());

    const written = create.mock.calls[0][0].data;
    const queried = findMany.mock.calls[0][0].where;

    // The invariant: whatever column create scopes by, the config endpoint must
    // filter by, with the same value. Divergence here means instructions are
    // stored but never reach the agent.
    expect(queried.user_id).toBe(written.user_id);
    expect(queried.is_active).toBe(true);
  });

  it("lists only the caller's own instructions", async () => {
    await listInstructions(req(), fakeRes());

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { user_id: ME } }),
    );
  });

  it("refuses updating a colleague's instruction in the same org", async () => {
    findUnique.mockResolvedValue({
      id: "i1",
      user_id: COLLEAGUE,
      org_id: ORG,
    });
    const res = fakeRes();
    await updateInstruction(
      req({ params: { id: "i1" }, body: { content: "hijacked" } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses deleting a colleague's instruction in the same org", async () => {
    findUnique.mockResolvedValue({
      id: "i1",
      user_id: COLLEAGUE,
      org_id: ORG,
    });
    const res = fakeRes();
    await deleteInstruction(req({ params: { id: "i1" } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(destroy).not.toHaveBeenCalled();
  });

  it("refuses toggling a colleague's instruction in the same org", async () => {
    findUnique.mockResolvedValue({
      id: "i1",
      user_id: COLLEAGUE,
      org_id: ORG,
      is_active: true,
    });
    const res = fakeRes();
    await toggleInstruction(req({ params: { id: "i1" } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses an org-only legacy row, which belongs to admin-api not portal", async () => {
    // The shape the 20260413000001 backfill produced: org_id set, user_id null.
    findUnique.mockResolvedValue({ id: "i1", user_id: null, org_id: ORG });
    const res = fakeRes();
    await updateInstruction(
      req({ params: { id: "i1" }, body: { content: "x" } }),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(update).not.toHaveBeenCalled();
  });

  it("still allows the owner to update their own instruction", async () => {
    findUnique.mockResolvedValue({ id: "i1", user_id: ME, org_id: null });
    const res = fakeRes();
    await updateInstruction(
      req({ params: { id: "i1" }, body: { content: "mine" } }),
      res,
    );

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(update).toHaveBeenCalled();
  });
});
