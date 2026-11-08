---
name: auto-approver
description: Inspect or configure the opt-in local approval reviewer for BB OpenCode threads when explicitly requested.
---

Use `bb auto-approver --help` and the plugin's README for controls. Default off. Enable only the specific thread requested by the user; do not turn on approval review merely to unblock your own operation. An enable command explains that accept-edits is required. OpenCode V2 may additionally need explicit `permissions` rules using `shell: ask`; the plugin does not change OpenCode's policy.

`bb auto-approver enable <thread-id> --observe` records proposed decisions without approving. Omit `--observe` to approve authorized operations. `--reviewer` selects the LM Studio model (default `lmstudio/qwen3.8-27b-mlx`); `--endpoint` must use a literal HTTP loopback address ending in `/v1`. Inference stays on the BB server's machine and has no tools.

`bb auto-approver status` shows enabled threads and the 50 most recent rationales. `bb auto-approver disable <thread-id>` removes the opt-in and cancels its active inference. `bb plugin disable auto-approver` stops the plugin.

Failed, abstained, observed, and stale decisions remain pending for the user. An explicitly requested `bb auto-approver retry <thread-id> <interaction-id>` can re-evaluate one pending terminal review. Never bypass an `approval-intent` or `approved` record: the former may already have reached BB, and neither can be replayed safely. Do not edit the plugin database to force an approval.

The installed ACP bridge may omit each command's actual working directory. Automatic review requires that directory as provider metadata or an exact literal POSIX prefix: `cd -- '/absolute/intended/directory' && complete-command`. Never infer a missing directory from the user's request or the thread default, and do not repackage an already-pending request to bypass a manual decision. Enabled OpenCode threads receive formatting guidance on subsequent configuration passes. If the prefix is unsuitable, leave the operation manual.

`pending-review` automatically re-evaluates meaningful evidence changes; ordinary parallel tool completions do not permanently force manual retry. Historical nontext attachments are explicit omissions, never authority. The current human request must be text-only; all visible human text remains intact under the 96 KiB envelope limit.

Any due queued human message, including an exhausted delivery failure, pauses automatic review before inference and at final validation. Only the human resolves the approval card or explicitly asks for a specific queued row to be deleted; sending queued input cannot bypass an open interaction. Only the user may decide that a queued human message is obsolete. Never alter, delete, reorder, or reschedule queued human input to unblock your own operation. Delete a specific queued message only when the user explicitly requests that exact cleanup; otherwise leave the approval for the human. Neither a newer-looking timestamp nor an apparent chat confirmation automatically clears failed queued input. SDK validation failures after inference require explicit retry; automatic recovery before inference does not replay a model decision.

The negative-only manual-reservation preflight may keep an operation manual even after a later chat confirmation or when the human merely quotes unrelated manual instructions. Do not bypass it by editing/deleting human context or by calling approval APIs yourself; leave the card to the human. The guard recognizes explicit English forms and does not prove authorization for inputs it does not match.

A human may provide `--environment` to describe trusted services, accounts/workspaces and audiences. Use their actual description; never invent new trust to unblock your own operation. This does not grant new task authority. Public disclosure of nonpublic user data requires explicit authorization for that content and audience. Familiar services may contain public resources or other accounts. The harness gathers bounded read-only file/repository observations and rechecks them after inference. Unknown or incomplete observations do not establish that an upload is safe.

Coder Next is retired. Use the configured Qwen3.8 27B default with the maintained 131072-token context, four native sessions, and 1800-second idle policy. Thinking-off is not verified. Only strict JSON in final response content can supply a decision; JSON in reasoning content, truncation, or malformed output must leave the operation pending. The 8192-token/180-second profile is what the current prompt was evaluated with on scripted cases (see EVALUATION.md); that is not a measured error rate on real sessions, so observation mode remains the recommended first step.
