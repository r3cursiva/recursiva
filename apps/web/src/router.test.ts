import { expect, test } from "bun:test";

// router.ts starts the app's router on import: give it the browser globals it reads.
const pushed: string[] = [];
const fakeHistory = {
  state: null as unknown,
  replaceState: () => {},
  pushState(state: unknown, _: string, path: string) {
    fakeHistory.state = state;
    pushed.push(path);
  },
};
Object.assign(globalThis, {
  location: { pathname: "/", search: "" },
  history: fakeHistory,
  addEventListener: () => {},
});
const { parseRoute, routePath, router } = await import("./router.ts");

test("routes: segments are decoded, a malformed escape matches no route instead of throwing", () => {
  expect(parseRoute("/atlas/browse/plnr-7")).toStrictEqual({
    name: "browse",
    ws: "atlas",
    projectKey: "PLNR",
    issueKey: "PLNR-7",
  });
  expect(parseRoute("/join/a%2Fb")).toStrictEqual({ name: "join", ws: null, secret: "a/b" });
  // The workspace "%E0" does not exist: the app shows its "not found" screen.
  expect(parseRoute("/%E0")).toStrictEqual({ name: "home", ws: "%E0" });
  expect(parseRoute("/atlas/browse/%E0")).toStrictEqual({ name: "home", ws: "atlas" });
});

test("routes: a query or a hash does not change the route", () => {
  expect(parseRoute("/atlas/settings/members?invite")).toStrictEqual({ name: "workspaceMembers", ws: "atlas" });
  expect(parseRoute("/atlas/projects/plnr/issues#top")).toStrictEqual({
    name: "issues",
    ws: "atlas",
    projectKey: "PLNR",
  });
});

test("routes: the settings' pages for tokens and for the person's own security", () => {
  expect(parseRoute("/atlas/settings/tokens")).toStrictEqual({ name: "workspaceTokens", ws: "atlas" });
  expect(routePath({ name: "workspaceTokens", ws: "atlas" })).toBe("/atlas/settings/tokens");
  expect(parseRoute("/atlas/settings/tokens/x")).toStrictEqual({ name: "home", ws: "atlas" });
});

test("routes: the person's own pages name no workspace; with one in front they open beside it (PLNR-225)", () => {
  for (const [path, name] of [
    ["/settings/profile", "accountProfile"],
    ["/settings/preferences", "accountPreferences"],
    ["/settings/appearance", "accountAppearance"],
    ["/settings/notifications", "accountNotifications"],
    ["/settings/notifications/email", "accountEmail"],
    ["/settings/notifications/telegram", "accountTelegram"],
    ["/settings/security", "accountSecurity"],
  ] as const) {
    expect(parseRoute(path)).toStrictEqual({ name, ws: null });
    expect(routePath(parseRoute(path))).toBe(path);
    // The address with a workspace still opens the page, and its path drops the workspace.
    expect(parseRoute(`/atlas${path}`)).toStrictEqual({ name, ws: "atlas" });
    expect(routePath(parseRoute(`/atlas${path}`))).toBe(path);
  }
  expect(parseRoute("/settings")).toStrictEqual({ name: "accountProfile", ws: null });
  expect(parseRoute("/settings/members")).toStrictEqual({ name: "home", ws: "settings" });
  expect(parseRoute("/settings/security/x")).toStrictEqual({ name: "home", ws: "settings" });
  expect(parseRoute("/atlas/settings/notifications/sms")).toStrictEqual({ name: "home", ws: "atlas" });
});

test("routes: a project's cycles and one cycle by number (PLNR-63); a number that is no number matches no route", () => {
  expect(parseRoute("/atlas/projects/plnr/cycles")).toStrictEqual({ name: "cycles", ws: "atlas", projectKey: "PLNR" });
  expect(parseRoute("/atlas/projects/plnr/cycles/12")).toStrictEqual({
    name: "cycle",
    ws: "atlas",
    projectKey: "PLNR",
    cycle: 12,
  });
  expect(parseRoute("/atlas/projects/plnr/cycles/0")).toStrictEqual({ name: "home", ws: "atlas" });
  expect(routePath({ name: "cycle", ws: "atlas", projectKey: "PLNR", cycle: 12 })).toBe(
    "/atlas/projects/PLNR/cycles/12",
  );
  // The project's history is at /history again (RSVA-498); /timeline, its address from 2026-10-30, opens nothing of it.
  expect(parseRoute("/atlas/projects/plnr/history")).toStrictEqual({
    name: "history",
    ws: "atlas",
    projectKey: "PLNR",
  });
  expect(parseRoute("/atlas/projects/plnr/timeline").name).not.toBe("history");
  expect(routePath({ name: "history", ws: "atlas", projectKey: "PLNR" })).toBe("/atlas/projects/PLNR/history");
});

test("routes: all projects and the archived ones; a project named ARCHIVED still opens with a page after its key", () => {
  expect(parseRoute("/atlas/projects")).toStrictEqual({ name: "projects", ws: "atlas", archived: false });
  expect(parseRoute("/atlas/projects/archived")).toStrictEqual({ name: "projects", ws: "atlas", archived: true });
  expect(parseRoute("/atlas/projects/archived/issues")).toStrictEqual({
    name: "issues",
    ws: "atlas",
    projectKey: "ARCHIVED",
  });
});

test("routes: a project's key alone opens its home (RSVA-508)", () => {
  expect(parseRoute("/atlas/projects/plnr")).toStrictEqual({ name: "projectHome", ws: "atlas", projectKey: "PLNR" });
  expect(parseRoute("/atlas/projects/ARCHIVED")).toStrictEqual({
    name: "projectHome",
    ws: "atlas",
    projectKey: "ARCHIVED",
  });
  expect(routePath({ name: "projectHome", ws: "atlas", projectKey: "PLNR" })).toBe("/atlas/projects/PLNR");
});

test("a route's path is built from its parts and never leaves the site", () => {
  for (const path of [
    "/atlas/projects/INFRA",
    "/atlas/projects/INFRA/issues",
    "/atlas/projects/INFRA/archive",
    "/atlas/projects/INFRA/history",
    "/atlas/projects",
    "/atlas/projects/archived",
    "/atlas/projects/INFRA/issues/INFRA-12",
    "/atlas/browse/INFRA-12",
    "/atlas/settings/members",
    "/atlas/inbox",
    "/atlas/my-work",
    "/atlas/decisions",
    "/new",
    "/join/abc",
    "/atlas/",
    "/",
  ])
    expect(routePath(parseRoute(path))).toBe(path);
  for (const path of [
    "//3405803781/x",
    "//0x7f000001/",
    "///evil.example/projects/A/issues",
    "/%2F%2Fevil.example/",
    "/%5C%5Cevil.example/inbox",
    "/\\evil.example/",
    "/%E0",
  ]) {
    const built = routePath(parseRoute(path));
    expect(new URL(built, "https://plan.example").host, `${path} → ${built}`).toBe("plan.example");
  }
});

test("an animated move shows its path when it applies; a second click meanwhile adds no entry; a newer change wins", () => {
  const waiting: (() => void)[] = [];
  router.animate = (_from, _to, apply) => void waiting.push(apply);
  try {
    router.replace("/atlas/projects/INFRA/issues");
    router.push("/atlas/projects/INFRA/issues/INFRA-1");
    router.push("/atlas/projects/INFRA/issues/INFRA-1");
    expect(pushed).toStrictEqual(["/atlas/projects/INFRA/issues/INFRA-1"]);
    expect(router.path).toBe("/atlas/projects/INFRA/issues");
    waiting.shift()!();
    expect(router.path).toBe("/atlas/projects/INFRA/issues/INFRA-1");

    router.push("/atlas/projects/INFRA/issues");
    router.replace("/atlas/projects/INFRA/issues/INFRA-2");
    waiting.shift()!();
    expect(router.path).toBe("/atlas/projects/INFRA/issues/INFRA-2");
  } finally {
    router.animate = null;
  }
});

test("routes: the views index and a workspace view (PLNR-74)", () => {
  expect(parseRoute("/atlas/views")).toStrictEqual({ name: "views", ws: "atlas" });
  const id = "0193a6f0-0000-7000-8000-000000000001";
  expect(parseRoute(`/atlas/views/${id}`)).toStrictEqual({ name: "view", ws: "atlas", viewId: id });
  expect(routePath({ name: "view", ws: "atlas", viewId: id })).toBe(`/atlas/views/${id}`);
  expect(parseRoute(`/atlas/views/${id}/more`)).toStrictEqual({ name: "home", ws: "atlas" });
});
