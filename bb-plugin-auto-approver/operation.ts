import { isAbsolute, win32 } from "node:path";
import type { Interaction } from "./types.js";
export class MissingOperationContextError extends Error {}

/** Never fill a missing operation cwd from a human request or thread default. */
export function commandContext(interaction: Interaction): {
  cwd?: string;
  leadingDirectory?: string;
  source: "provider" | "literal-command-prefix";
} {
  if (
    interaction.payload.kind !== "approval" ||
    interaction.payload.subject.kind !== "command"
  )
    throw new MissingOperationContextError(
      "This request does not describe a shell command",
    );
  const { cwd, command } = interaction.payload.subject;
  if (cwd && (isAbsolute(cwd) || win32.isAbsolute(cwd)))
    return { cwd, source: "provider" };
  // The current ACP bridge drops rawInput.workdir. A narrow literal POSIX prefix
  // makes the effective directory explicit in the *operation*, independent of
  // that lost field. No expansions, concatenated quotes, substitutions, or prior
  // commands are accepted here. The model must still authorize the entire text,
  // including any subsequent directory changes and all side effects.
  const prefix =
    /^[ \t]*cd[ \t]+(?:--[ \t]+)?(?:'(\/[^'\x00-\x1f]*)'|(\/[A-Za-z0-9._/-]*))[ \t]*&&[ \t]*\S/u.exec(
      command,
    );
  if (prefix)
    return {
      leadingDirectory: prefix[1] ?? prefix[2],
      source: "literal-command-prefix",
    };
  throw new MissingOperationContextError(
    "The pending operation has no actual working directory. Resolve manually, or propose a new command beginning with cd -- '/absolute/directory' &&. The thread default and human-requested directory are not substitutes.",
  );
}
