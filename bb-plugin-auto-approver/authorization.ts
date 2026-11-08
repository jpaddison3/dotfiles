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
// settings. Lexical matching cannot see through indirection (a script that
// calls bb); the model is the backstop there.
const selfModification = [
  /auto[-_]?approver/iu,
  // The bb CLI as a word anywhere, including inside quoted interpreter code.
  /(?:^|[^A-Za-z0-9_.-])bb(?=$|[\s"'`;&|)])/u,
  /\bBB_(?:CLI|THREAD_ID|THREAD_STORAGE|DATA_DIR|PLUGIN\w*)\b/u,
  // BB's data directory: its databases, sockets and plugin state.
  /(?:^|[\s"'=:])(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s]+|\/home\/[^/\s]+)?\/\.bb(?:\/|\b)/u,
  /\binteractions?\b[^;&|\n]*\b(?:resolve|allow|approve|grant|answer|respond)\b/iu,
];
// The manual-language preflight scans the recent human requests the reviewer
// was evaluated with; older standing reservations are judged by the model, which
// now sees the whole history. Scanning everything would let one old "manual"
// keep a thread manual forever.
const RESERVATION_WINDOW = 12;
function operationText(input: ReviewInput): string {
  const subject = (input.operation as { subject?: { command?: unknown } })
    ?.subject;
  return typeof subject?.command === "string"
    ? subject.command
    : JSON.stringify(input.operation ?? null);
}
export function requireAutomaticReview(input: ReviewInput): void {
  if (selfModification.some((pattern) => pattern.test(operationText(input))))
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
