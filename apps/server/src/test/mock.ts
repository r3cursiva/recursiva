// Test doubles that undo themselves when the test ends, as node:test's `t.mock` did.
import { onTestFinished, setSystemTime, spyOn } from "bun:test";

/** Replaces `obj[name]` with `impl` for the rest of the test; the spy counts calls (`spy.mock.calls`). */
export function mockMethod<T extends object, K extends keyof T>(
  obj: T,
  name: K,
  impl: T[K] extends (...args: infer A) => infer R ? (...args: A) => R : never,
) {
  const spy = spyOn(obj, name as never).mockImplementation(impl as never);
  onTestFinished(() => spy.mockRestore());
  return spy;
}

/** Stops the clock at now for the rest of the test: windows of rate limits do not move on while it runs. */
export function freezeTime(): void {
  setSystemTime(Date.now());
  onTestFinished(() => setSystemTime());
}
