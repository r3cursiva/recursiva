import { expect, test } from "bun:test";
import { settingsPath, cyclePath, issuePath } from "../src/models.ts";

// The addresses emails, chat cards, the terminal and the web router all build: links already sent must keep opening.
test("app paths are built byte for byte as before", () => {
  expect(issuePath("arsen", "PLNR-418")).toBe("/arsen/browse/PLNR-418");
  expect(cyclePath("arsen", "PLNR", 12)).toBe("/arsen/projects/PLNR/cycles/12");
  expect(settingsPath("arsen", "notifications")).toBe("/arsen/settings/notifications");
  expect(settingsPath("arsen", "notifications/email")).toBe("/arsen/settings/notifications/email");
  expect(settingsPath("arsen", "notifications/telegram")).toBe("/arsen/settings/notifications/telegram");
});
