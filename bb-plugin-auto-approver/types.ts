import type { PluginBbSdk } from "@get-bb/plugin-sdk";
export type Interaction = Awaited<
  ReturnType<PluginBbSdk["threads"]["interactions"]["get"]>
>;
export type Event = Awaited<
  ReturnType<PluginBbSdk["threads"]["events"]["list"]>
>[number];
export type Config = {
  threadId: string;
  reviewer: string;
  endpoint: string;
  observe: boolean;
  timeoutMs: number;
  revision: string;
  environment?: string;
};
export type Decision = { decision: "approve" | "abstain"; rationale: string };
export type ReviewInput = {
  environment?: string;
  disclosureFacts?: DisclosureFacts;
  currentRequestSeq?: number;
  currentAgentRequest?: unknown;
  executionContext?: {
    nativeExecutionSettings: "unavailable";
    cwd?: string;
    leadingDirectory?: string;
    source: "provider" | "literal-command-prefix";
  };
  userRequests: {
    seq: number;
    text: string;
    omittedAttachments?: string[];
  }[];
  rejectedHumanRequests?: { seq: number; text: string }[];
  recentEvidence: unknown[];
  operation: unknown;
};

export type DisclosureFacts = {
  source: "harness-read-only";
  literalCommandWords?: string[];
  files: {
    argument: string;
    status: "read" | "unknown";
    path?: string;
    complete?: boolean;
    sizeBytes?: number;
    sha256?: string;
    text?: string;
    reason?: string;
  }[];
  repositories: {
    repository: string;
    status: "checked" | "unknown";
    visibility?: "public" | "private";
    reason?: string;
  }[];
  limitations: string[];
};
