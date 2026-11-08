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
// Operations that change this reviewer, BB plugins, or approval state could
// rewrite the trusted environment text, switch observation to live approval, or
// answer other dialogs. They always stay with the human, whatever the request.
const selfModification = [
  /auto[-_]?approver/iu,
  /(?:^|[\s;&|(`$'"=])(?:[^\s;&|]*\/)?bb\s+(?:[^;&|\n]*\s)?plugins?\b/u,
  /\binteractions?\b[^;&|\n]*\b(?:resolve|allow|approve)\b/iu,
];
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
      "The operation would change the automatic reviewer, BB plugins, or approval state. Those operations always stay with the human; resolve the card manually.",
    );
  const human = [...input.userRequests, ...(input.rejectedHumanRequests ?? [])];
  if (
    human.some(({ text }) => reservations.some((pattern) => pattern.test(text)))
  )
    throw new ManualApprovalRequiredError(
      "Authenticated human context includes manual approval, confirmation, or no-automatic-approval language. Automatic review conservatively abstains; the human must resolve the card. This may also match unrelated or quoted manual instructions; do not remove human messages to bypass it.",
    );
}
