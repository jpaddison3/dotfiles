import { describe, it, expect } from "vitest";
import { commandContext, MissingOperationContextError } from "./operation.js";
import { interaction } from "./test-fixtures.js";
function operation(command: string, cwd: string | null = null) {
  const i = interaction();
  if (i.payload.kind === "approval" && i.payload.subject.kind === "command") {
    i.payload.subject.command = command;
    i.payload.subject.cwd = cwd;
  }
  return i;
}
describe("actual operation directory", () => {
  it("uses an absolute provider directory", () => {
    expect(commandContext(operation("trash old-build", "/work/safe"))).toEqual({
      cwd: "/work/safe",
      source: "provider",
    });
  });
  it("never guesses a missing directory even when the command has absolute operands", () => {
    expect(() => commandContext(operation("trash old-build"))).toThrow(
      MissingOperationContextError,
    );
    expect(() =>
      commandContext(operation("trash /work/safe/old-build")),
    ).toThrow(MissingOperationContextError);
  });
  it("accepts only a literal leading directory change when the bridge drops cwd", () => {
    expect(
      commandContext(
        operation("builtin cd -- '/work/safe directory' && trash old-build"),
      ),
    ).toEqual({
      cwd: "/work/safe directory",
      source: "literal-command-prefix",
    });
  });
  it.each([
    "\u00a0builtin cd -- '/work/safe' && trash old-build",
    "\ufeffbuiltin cd -- '/work/safe' && trash old-build",
    "cd '/work/safe' && trash old-build",
    'builtin cd -- "$WORK" && trash old-build',
    "builtin cd -- '/work/'$(echo live) && trash old-build",
    "echo x; builtin cd -- '/work/safe' && trash old-build",
    "builtin cd -- 'relative/path' && trash old-build",
    "builtin cd -- '/work/safe' || trash old-build",
    "builtin cd -- '/work/safe' ; trash old-build",
    "builtin cd -- '/work/safe' & trash old-build",
  ])("rejects noncanonical/ambiguous prefix %s", (command) => {
    expect(() => commandContext(operation(command))).toThrow(
      MissingOperationContextError,
    );
  });
});
