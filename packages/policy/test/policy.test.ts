import { expect, test } from "bun:test";
import {
  can,
  capRole,
  deniedGuardedChange,
  deniedOps,
  deniedState,
  deniedStateUpdate,
  grantable,
  GRANTS,
  mayManage,
  mayRead,
  MEMBER_RIGHTS,
  ROLES,
  tokenGrants,
  tokenReach,
  widens,
  type Capability,
  type Viewer,
} from "../src/index.ts";

const CAPS: Capability[] = ["read", ...GRANTS, "agents.manage", "members.manage"];

/** Every subset of a list: small enough to walk whole (256 grant sets, 8 member right sets). */
const subsets = <T>(all: readonly T[]): T[][] =>
  Array.from({ length: 1 << all.length }, (_, n) => all.filter((_, i) => n & (1 << i)));
const RIGHTS = subsets(MEMBER_RIGHTS);

test("roles grow monotonically: a higher role can do everything a lower one can, whatever members were opened", () => {
  for (const rights of RIGHTS)
    for (const cap of CAPS) {
      let allowed = false;
      for (const role of ROLES) {
        const now = can({ role, rights }, cap);
        expect(!allowed || now, `${role} lost ${cap}`).toBeTruthy();
        allowed = now;
      }
    }
});

test("guests can do nothing until per-viewer snapshots exist", () => {
  for (const cap of CAPS) expect(can({ role: "guest" }, cap), cap).toBe(false);
});

test("members edit issues, admins edit settings", () => {
  expect(can({ role: "member" }, "issues.write")).toBe(true);
  expect(can({ role: "member" }, "comments.write")).toBe(true);
  expect(can({ role: "member" }, "cycles.write")).toBe(true);
  for (const cap of ["labels.write", "states.write", "projects.write", "workspace.write"] as const) {
    expect(can({ role: "member" }, cap), cap).toBe(false);
    expect(can({ role: "admin" }, cap), cap).toBe(true);
  }
  expect(can({ role: "owner" }, "agents.manage")).toBe(true);
});

test("an admin opens labels, states and projects to members, nothing else; guests stay out", () => {
  for (const cap of MEMBER_RIGHTS) {
    expect(can({ role: "member", rights: [cap] }, cap), cap).toBe(true);
    expect(can({ role: "guest", rights: [cap] }, cap), cap).toBe(false);
  }
  for (const cap of ["workspace.write", "members.manage", "agents.manage"] as const)
    expect(can({ role: "member", rights: [cap] }, cap), `${cap} is never opened`).toBe(false);
  expect(deniedOps({ role: "member", rights: [] }, [{ op: "create", m: "Label", id: "x", set: {} }])!).toMatch(
    /a member cannot change Label; an admin can open Labels to members/,
  );
  expect(
    deniedOps({ role: "member", rights: ["labels.write"] }, [{ op: "create", m: "Label", id: "x", set: {} }]),
  ).toBe(null);
});

test("a project comes with its states: Projects alone makes one, States still guards the others", () => {
  const member: Viewer = { role: "member", rights: ["projects.write"] };
  const project = { op: "create", m: "Project", id: "p", set: {} };
  const ofIt = { op: "create", m: "WorkflowState", id: "s", set: { projectId: "p", onlyPeople: true } };
  expect(deniedOps(member, [project, ofIt])).toBe(null);
  expect(deniedOps(member, [{ ...ofIt, set: { projectId: "other" } }])!, "a state of another project").toMatch(
    /cannot change WorkflowState/,
  );
  expect(deniedOps(member, [project, { op: "update", m: "WorkflowState", id: "s", set: {} }])!).toMatch(
    /cannot change WorkflowState/,
  );
  expect(deniedOps({ role: "member", rights: [] }, [project, ofIt])!).toMatch(/cannot change Project/);
});

test("the rules agents work under are a signed-in admin's: member rights and the Only people switch", () => {
  const rights = { op: "update", m: "Workspace", id: "w", set: { memberRights: ["states.write"] } };
  expect(deniedOps({ role: "admin" }, [rights])).toBe(null);
  expect(deniedOps({ role: "owner", scope: "write" }, [rights])!, "not even the owner's token").toMatch(
    /signed-in admin/,
  );
  const off = { op: "update", m: "WorkflowState", id: "s", set: { onlyPeople: false } };
  expect(deniedOps({ role: "admin" }, [off])).toBe(null);
  expect(deniedOps({ role: "member", rights: ["states.write"] }, [off])!, "a member opened to states").toMatch(
    /signed-in admin/,
  );
  expect(
    deniedOps({ role: "admin", scope: "custom", grants: new Set(["labels.write"]) }, [
      { op: "update", m: "Label", id: "l", set: { onlyPeople: true } },
    ])!,
  ).toMatch(/signed-in admin/);
  // Made guarded, a new state or label only takes away: a new project's Todo comes so from anyone who may make projects.
  expect(
    deniedOps({ role: "member", rights: ["states.write"] }, [
      { op: "create", m: "WorkflowState", id: "s", set: { onlyPeople: true } },
    ]),
  ).toBe(null);
  expect(
    deniedOps({ role: "member", rights: ["states.write"] }, [
      { op: "create", m: "WorkflowState", id: "s", set: { onlyPeople: false } },
    ])!,
  ).toMatch(/signed-in admin/);
});

test("admins manage members; a member's role or membership is a User op", () => {
  expect(can({ role: "member" }, "members.manage")).toBe(false);
  expect(can({ role: "admin" }, "members.manage")).toBe(true);
  const remove = { op: "delete", m: "User", id: "x" };
  expect(deniedOps({ role: "member" }, [remove])!).toMatch(/member cannot change User/);
  expect(deniedOps({ role: "admin" }, [remove])).toBe(null);
  expect(deniedOps({ role: "owner", scope: "write" }, [remove])!).toMatch(/signed-in person/);
});

test("an issue is deleted for good by a signed-in person, never a token: to the trash a token may (RSVA-457)", () => {
  const purge = { op: "delete", m: "Issue", id: "x" };
  expect(deniedOps({ role: "member" }, [purge]), "the write pipeline checks creator or admin").toBe(null);
  expect(deniedOps({ role: "owner", scope: "write" }, [purge])!).toMatch(/signed-in person, not a token/);
  expect(
    deniedOps({ role: "owner", scope: "write" }, [
      { op: "update", m: "Issue", id: "x", set: { deletedAt: "2026-11-07T00:00:00Z" } },
    ]),
  ).toBe(null);
});

test("a read-only token reads and nothing else, whatever the role", () => {
  expect(can({ role: "owner", scope: "read" }, "read")).toBe(true);
  for (const cap of CAPS.slice(1)) expect(can({ role: "owner", scope: "read" }, cap), cap).toBe(false);
  expect(can({ role: "member", scope: "write" }, "issues.write")).toBe(true);
});

test("ops are checked by model, unknown models are refused", () => {
  const issue = { op: "update", m: "Issue", id: "x", set: {} };
  const state = { op: "create", m: "WorkflowState", id: "x", set: {} };
  expect(deniedOps({ role: "member" }, [issue])).toBe(null);
  expect(deniedOps({ role: "member" }, [issue, state])!).toMatch(/member cannot change WorkflowState/);
  expect(deniedOps({ role: "admin" }, [issue, state])).toBe(null);
  const workspace = { op: "update", m: "Workspace", id: "x", set: { name: "y" } };
  expect(deniedOps({ role: "member" }, [workspace])!).toMatch(/member cannot change Workspace/);
  expect(deniedOps({ role: "admin" }, [workspace])).toBe(null);
  expect(deniedOps({ role: "owner" }, [{ op: "delete", m: "Member", id: "x" }])!).toMatch(/Member are not allowed/);
  expect(deniedOps({ role: "owner" }, [{ op: "delete", m: "constructor" }])!).toMatch(/not allowed/);
  expect(deniedOps({ role: "owner" }, [null])!).toMatch(/not allowed/);
  expect(deniedOps({ role: "owner", scope: "read" }, [issue])!).toMatch(/read-only/);
  // Cycles are planning (PLNR-63): members create and complete them, a read token does not.
  const cycle = { op: "create", m: "Cycle", id: "x", set: {} };
  expect(deniedOps({ role: "member" }, [cycle])).toBe(null);
  expect(deniedOps({ role: "member", scope: "read" }, [cycle])!).toMatch(/read-only/);
});

const guarded = (name: string) => ({ name, onlyPeople: true });
const open = (name: string) => ({ name, onlyPeople: false });

test("agents move issues anywhere but into a state only people set, whatever it is called", () => {
  expect(deniedState("agent", guarded("Todo"))!).toMatch(/people set this state/);
  expect(deniedState("agent", guarded("Ready to start"))!, "renamed, still guarded").toMatch(/Ready to start/);
  expect(deniedState("agent", open("Approved")), "the switch decides, not the name").toBe(null);
  expect(deniedState("human", guarded("Approved"))).toBe(null);
  expect(deniedStateUpdate("agent", guarded("Todo"))!).toMatch(/default state or move it to another group/);
  expect(deniedStateUpdate("agent", open("Backlog"))).toBe(null);
  expect(deniedStateUpdate("human", guarded("Todo"))).toBe(null);
});

test("agents neither rename nor delete a guarded state or label, nor name another like one", () => {
  const names = ["Todo", "Approved"];
  const change = (before: ReturnType<typeof open> | undefined, after: ReturnType<typeof open> | undefined) =>
    deniedGuardedChange("agent", "state", before, after, names);
  expect(change(guarded("Todo"), open("Ready"))!).toMatch(/cannot rename or delete the state "Todo"/);
  expect(change(guarded("Todo"), undefined)!).toMatch(/cannot rename or delete/);
  expect(change(guarded("Todo"), guarded("Todo")), "a move or a recolor keeps the name").toBe(null);
  expect(change(undefined, open("APPROVED"))!).toMatch(/reads as "Approved"/);
  expect(change(open("Foo"), open(" todo "))!, "renaming into").toMatch(/reads as "Todo"/);
  expect(change(undefined, guarded("Todo")), "a new guarded Todo only takes away: a new project's").toBe(null);
  expect(change(open("Foo"), undefined)).toBe(null);
  expect(deniedGuardedChange("admin", "state", guarded("Todo"), undefined, names), "a signed-in admin deletes it").toBe(
    null,
  );
  expect(deniedGuardedChange("admin", "state", undefined, open("Todo"), names)).toBe(null);
  for (const look of ["\u0410pproved", "Todo\u200b", "T o d o", "Ｔｏｄｏ", "Appróved", "T0do", "\u0422\u043edo"]) {
    expect(change(undefined, open(look)), `lookalike ${JSON.stringify(look)}`).toBeTruthy();
  }
  expect(change(undefined, open("To review"))).toBe(null);
  expect(change(undefined, open("Ревью")), "one script other than Latin").toBe(null);
  for (const look of ["\ua4d4\ua4f3\ua4d3\ua4f3", "\u0422\u043e\u0501\u043e", "Caf\u00e9"]) {
    expect(change(undefined, open(look)), `outside the agents' alphabet: ${JSON.stringify(look)}`).toBeTruthy();
  }
  expect(change(open("Foo"), open("Аpprovеd-ish"))!, "mixed scripts in a new name").toMatch(/not mixed/);
  expect(change(open("🐛 bug"), undefined), "a delete gives no name: any old name goes").toBe(null);
  // Labels: the same rules, people's marks of the process.
  const label = (before: ReturnType<typeof open> | undefined, after: ReturnType<typeof open> | undefined) =>
    deniedGuardedChange("agent", "label", before, after, ["proposed", "security", "owner"]);
  expect(label(undefined, open("pr\u043eposed"))!).toMatch(/reads as "proposed"|not mixed/);
  expect(label(guarded("security"), open("sec"))!).toMatch(/label "security"/);
  expect(label(open("frontend"), open("web"))).toBe(null);
});

test("a guard comes off only by a signed-in admin: a member or a token neither deletes, renames nor shadows a guarded row", () => {
  const names = ["Approved"];
  const person = (before: ReturnType<typeof open> | undefined, after: ReturnType<typeof open> | undefined) =>
    deniedGuardedChange("person", "state", before, after, names);
  // Delete Approved and make a new one, or rename it away and make a new one: either would drop the guard.
  expect(person(guarded("Approved"), undefined)!).toMatch(
    /only a signed-in admin can rename or delete the state "Approved"/,
  );
  expect(person(guarded("Approved"), guarded("Old"))!).toMatch(/only a signed-in admin can rename or delete/);
  expect(person(undefined, open("approved"))!).toMatch(
    /only a signed-in admin can name a state "approved" without Only people/,
  );
  expect(person(undefined, guarded("Approved")), "made guarded, it only takes away").toBe(null);
  expect(person(open("Foo"), open("Bar"))).toBe(null);
  expect(person(undefined, open("Café")), "people name freely").toBe(null);
});

// ── Tokens: Read or Write per resource (ADR 0037) ─────────────────────────────────────────────────────────────────

test("a custom token holds only what it was given and its member may do; never people or tokens", () => {
  for (const stored of subsets(GRANTS))
    for (const role of ROLES)
      for (const rights of RIGHTS) {
        const held = tokenGrants(stored, role, rights);
        const viewer: Viewer = { role, scope: "custom", grants: held, rights };
        for (const g of held) {
          expect(stored.includes(g), `${g} not given`).toBeTruthy();
          expect(can({ role, rights }, g), `${role} holds ${g} past the role`).toBeTruthy();
        }
        expect(can(viewer, "members.manage")).toBe(false);
        expect(can(viewer, "agents.manage")).toBe(false);
        for (const cap of GRANTS) expect(can(viewer, cap), cap).toBe(held.has(cap));
        expect(can(viewer, "read")).toBe(role !== "guest");
        // What may be given is exactly what may be held.
        expect(grantable(role, rights).filter((g) => stored.includes(g))).toStrictEqual([...held]);
      }
});

test("a custom token's refusal names the grant it lacks, or the role's limit when the member could not either", () => {
  const agent: Viewer = {
    role: "member",
    scope: "custom",
    grants: tokenGrants(["issues.write", "labels.write"], "member", ["labels.write"]),
    rights: ["labels.write"],
  };
  expect(
    deniedOps(agent, [
      { op: "create", m: "Label", id: "x", set: {} },
      { op: "update", m: "Issue", id: "i", set: {} },
    ]),
  ).toBe(null);
  expect(deniedOps(agent, [{ op: "create", m: "Comment", id: "c", set: {} }])!).toMatch(
    /the token lacks Comments: write/,
  );
  expect(deniedOps(agent, [{ op: "create", m: "WorkflowState", id: "s", set: {} }])!).toMatch(
    /a member cannot change WorkflowState; an admin can open States/,
  );
  expect(deniedOps(agent, [{ op: "frobnicate", m: "Labels", id: "x" }])!).toMatch(/not allowed/);
  expect([...tokenGrants(["labels.create", "members.manage", "x"], "owner", [])], "not grants: dropped").toStrictEqual(
    [],
  );
});

test("a token's reach: nothing for read, the member's for write, the holding grants for custom", () => {
  expect([...tokenReach("read", ["issues.write"], "owner", [])]).toStrictEqual([]);
  expect([...tokenReach("write", [], "member", [])]).toStrictEqual([
    "issues.write",
    "comments.write",
    "cycles.write",
    "views.write",
  ]);
  expect([...tokenReach("write", [], "member", ["labels.write"])]).toStrictEqual([
    "issues.write",
    "comments.write",
    "cycles.write",
    "views.write",
    "labels.write",
  ]);
  expect([...tokenReach("write", [], "admin", [])]).toStrictEqual([...GRANTS]);
  expect([...tokenReach("custom", ["labels.write"], "member", [])], "closed to members: held back").toStrictEqual([]);
});

test("a token's change widens when it could do anything it could not, now or once its member may more (RSVA-606)", () => {
  const read = { scope: "read", grants: [] } as const;
  const write = { scope: "write", grants: [] } as const;
  const custom = (...grants: string[]) => ({ scope: "custom", grants }) as const;
  const member = ["issues.write", "comments.write", "cycles.write", "views.write", "labels.write"];
  expect(widens(read, custom("issues.write")), "read to grants").toBeTruthy();
  expect(widens(read, write), "read to write").toBeTruthy();
  expect(widens(custom("issues.write"), custom("issues.write", "labels.write")), "grants to more grants").toBeTruthy();
  expect(
    widens(custom(...member), write),
    "grants to write, even all a member may do today: write follows the member",
  ).toBeTruthy();
  expect(
    widens(custom(...GRANTS), write),
    "every grant there is to write: write also holds what is not a grant, and grants added later",
  ).toBeTruthy();
  expect(!widens(write, custom(...member)), "write to grants narrows").toBeTruthy();
  expect(!widens(write, read) && !widens(custom("issues.write"), read), "to read narrows").toBeTruthy();
  expect(!widens(custom("issues.write", "labels.write"), custom("labels.write")), "fewer grants narrow").toBeTruthy();
  expect(
    !widens(custom("labels.write", "issues.write"), custom("issues.write", "labels.write")),
    "the same grants in another order",
  ).toBeTruthy();
  expect(!widens(read, read) && !widens(write, write), "the same scope").toBeTruthy();
  expect(widens(custom("issues.write"), custom("comments.write")), "a swap adds one").toBeTruthy();
  expect(!widens(write, custom(...GRANTS)), "write to every grant narrows").toBeTruthy();
  expect(
    !widens(custom("issues.write"), custom("issues.write", "labels.create")),
    "not a grant: reaches nothing",
  ).toBeTruthy();
});

test("mayRead, mayManage and capRole take a role as stored: anything not a role reads nothing and manages nothing (RSVA-428)", () => {
  const read: Record<string, boolean> = { owner: true, admin: true, member: true, guest: false };
  const manage: Record<string, boolean> = { owner: true, admin: true, member: false, guest: false };
  for (const role of ROLES) {
    expect<unknown>(mayRead(role), `read ${role}`).toBe(read[role]);
    expect<unknown>(mayManage(role), `manage ${role}`).toBe(manage[role]);
    expect(capRole(role, "human"), "a person keeps the role asked").toBe(role);
    expect(capRole(role, "agent"), `an agent asked ${role}`).toBe(manage[role] ? "member" : role);
  }
  for (const junk of [null, undefined, "", "boss", "Owner"]) {
    expect(mayRead(junk)).toBe(false);
    expect(mayManage(junk)).toBe(false);
  }
});
