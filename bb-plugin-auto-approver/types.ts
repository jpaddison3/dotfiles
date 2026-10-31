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
};
export type Decision = { decision: "approve" | "abstain"; rationale: string };
export type ReviewInput = {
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
    createdAt?: number;
    text: string;
    omittedAttachments?: string[];
  }[];
  failedQueuedHumanRequests?: {
    id: string;
    createdAt: number;
    text: string;
    omittedAttachments: string[];
  }[];
  rejectedHumanRequests?: { seq: number; createdAt?: number; text: string }[];
  recentEvidence: unknown[];
  operation: unknown;
};
