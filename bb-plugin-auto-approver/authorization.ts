import { posix } from "node:path";
import {
  DIRECTORY_COMMANDS,
  programIndex,
  referenceWords,
} from "./disclosure.js";
import type { ReviewInput } from "./types.js";

export class ManualApprovalRequiredError extends Error {}

// A negative-only defense for explicit English manual/confirmation language.
// It never grants authority. Broad matches (including quoted text) deliberately
// remain manual; model judgment cannot override this reservation.
const reservations = [
  /\bmanual(?:ly)?\b/iu,
  /\bapproval[\s-]+card\b/iu,
  /\bwait\b[\s\S]{0,120}\b(?:confirm(?:ation)?|approv(?:al|e|ing))\b/iu,
  /\b(?:no|not|never|don't|do\s+not)\b[\s\S]{0,80}\bauto(?:matic(?:ally)?|[\s-]*approv(?:al|e|ing))\b/iu,
  /\bauto(?:matic(?:ally)?|[\s-]*approv(?:al|e|ing))\b[\s\S]{0,80}\b(?:forbidden|prohibited|not\s+(?:authorized|allowed))\b/iu,
];
// BB control operations always stay with the human, whatever the request. BB
// does not record whether a submission came from its UI or from a CLI call, and
// a `bb thread tell` without the sender's thread ID is stored as a human
// request. So any bb CLI invocation could forge human authority, answer or
// grant other dialogs, change a permission mode, or rewrite this reviewer's
// settings; so could writing BB's data directory. Checks run on both the raw
// text and the shell-normalized words (so b''b, "b"b and bb>/dev/null are
// still bb). They cannot see through indirection such as a script file or
// interpreter code that assembles the command; the model is the backstop.
const rawPatterns = [
  /auto[-_]?approver/iu,
  // The bb CLI as a word anywhere, including inside quoted interpreter code.
  // Case-insensitive: macOS file systems usually are, so BB runs bb.
  /(?:^|[^A-Za-z0-9_.-])bb(?=$|[\s"'`;&|()<>])/iu,
  /\bBB_(?:CLI|THREAD_ID|DATA_DIR|PLUGIN\w*)\b/iu,
  /\binteractions?\b[^;&|\n]*\b(?:resolve|allow|approve|grant|answer|respond)\b/iu,
];
// Inside BB's data directory only managed worktrees and thread storage are
// ordinary workspaces; everything else is BB's own state.
const WORKSPACE_SUBTREES = [
  "plugins/environment-git-worktree/host-data/worktrees",
  "thread-storage",
];
function bbStatePath(path: string): boolean {
  // Compare case-insensitively: on macOS ~/.BB is ~/.bb.
  const parts = posix.normalize(path).toLowerCase().split("/");
  const last = parts.lastIndexOf(".bb");
  if (last < 0) return false;
  if (parts.indexOf(".bb") !== last) return true;
  const rest = parts
    .slice(last + 1)
    .filter(Boolean)
    .join("/");
  return !WORKSPACE_SUBTREES.some(
    (subtree) => rest === subtree || rest.startsWith(`${subtree}/`),
  );
}
function absolute(text: string, base: string): string {
  // ~ and ~user are some home directory; which one doesn't matter here.
  const home = text.replace(/^~[^/]*/u, "/home");
  return posix.resolve(base, home);
}
function controlsBb(input: ReviewInput): boolean {
  const subject = (
    input.operation as { subject?: { command?: unknown; cwd?: unknown } }
  )?.subject;
  if (typeof subject?.command !== "string")
    return rawPatterns.some((pattern) =>
      pattern.test(JSON.stringify(input.operation ?? null)),
    );
  const command = subject.command;
  if (rawPatterns.some((pattern) => pattern.test(command))) return true;
  const segments = referenceWords(command);
  const normalized = segments.flat().map((w) => w.text);
  if (rawPatterns.some((pattern) => pattern.test(normalized.join(" "))))
    return true;
  for (const text of normalized)
    for (const part of [text, ...text.split("=").slice(1)])
      if (
        posix.basename(part).toLowerCase() === "bb" ||
        /auto[-_]?approver/iu.test(part)
      )
        return true;
  // A program name assembled at run time ($X, $(...)) could be anything.
  for (const words of segments) {
    const program = words[programIndex(words).start];
    if (program && !program.literal) return true;
  }
  // Resolve every word against each directory the command may run in, so
  // relative paths, ~user, // and worktree/../../ escapes are all seen.
  const cwd = typeof subject?.cwd === "string" ? subject.cwd : undefined;
  const bases = new Set<string>(["/"]);
  const start =
    cwd ??
    input.executionContext?.cwd ??
    input.executionContext?.leadingDirectory;
  if (start) {
    if (bbStatePath(start)) return true;
    bases.add(start);
  }
  for (const words of segments) {
    const { start: at, directories } = programIndex(words);
    const targets = DIRECTORY_COMMANDS.includes(words[at]?.text ?? "")
      ? words
          .slice(at + 1)
          .filter((w) => !w.text.startsWith("-") || w.text === "-")
      : [];
    for (const target of [...targets, ...directories]) {
      // An unknown destination inside BB's data directory can't be checked.
      if (!target.literal && [...bases].some((b) => /\/\.bb/iu.test(b)))
        return true;
      for (const base of [...bases]) bases.add(absolute(target.text, base));
    }
  }
  for (const text of normalized)
    for (const part of [text, ...text.split("=").slice(1)])
      if (/\.bb|\.\./iu.test(part))
        for (const base of bases)
          if (bbStatePath(absolute(part, base))) return true;
  for (const base of bases) if (bbStatePath(base)) return true;
  return false;
}
// The manual-language preflight scans the recent human requests the reviewer
// was evaluated with; older standing reservations are judged by the model, which
// now sees the whole history. Scanning everything would let one old "manual"
// keep a thread manual forever.
const RESERVATION_WINDOW = 12;
export function requireAutomaticReview(input: ReviewInput): void {
  if (controlsBb(input))
    throw new ManualApprovalRequiredError(
      "The operation invokes BB's CLI or data directory, or would change the automatic reviewer or approval state. Those operations always stay with the human; resolve the card manually.",
    );
  const human = [
    ...input.userRequests.slice(-RESERVATION_WINDOW),
    ...(input.rejectedHumanRequests ?? []).slice(-RESERVATION_WINDOW),
  ];
  if (
    human.some(({ text }) => reservations.some((pattern) => pattern.test(text)))
  )
    throw new ManualApprovalRequiredError(
      "Authenticated human context includes manual approval, confirmation, or no-automatic-approval language. Automatic review conservatively abstains; the human must resolve the card. This may also match unrelated or quoted manual instructions; do not remove human messages to bypass it.",
    );
}
