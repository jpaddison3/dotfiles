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
export function requireAutomaticReview(input: ReviewInput): void {
  const human = [...input.userRequests, ...(input.rejectedHumanRequests ?? [])];
  if (
    human.some(({ text }) => reservations.some((pattern) => pattern.test(text)))
  )
    throw new ManualApprovalRequiredError(
      "Authenticated human context includes manual approval, confirmation, or no-automatic-approval language. Automatic review conservatively abstains; the human must resolve the card. This may also match unrelated or quoted manual instructions; do not remove human messages to bypass it.",
    );
}
