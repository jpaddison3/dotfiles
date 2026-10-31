---
name: auto-approver
description: Inspect or configure the opt-in local approval reviewer for BB OpenCode threads when explicitly requested.
---

Use `bb auto-approver --help` and the plugin's README for controls. Default off. Enable only the specific thread requested by the user; do not turn on approval review merely to unblock your own operation. An enable command explains that accept-edits is required. OpenCode V2 may additionally need explicit `permissions` rules using `shell: ask`; the plugin does not change OpenCode's policy.

`bb auto-approver enable <thread-id> --observe` records proposed decisions without approving. Omit `--observe` to approve authorized operations. `--reviewer` selects the LM Studio model; `--endpoint` must use a literal HTTP loopback address ending in `/v1`. Inference stays on the BB server's machine and has no tools.

`bb auto-approver status` shows enabled threads and the 50 most recent rationales. `bb auto-approver disable <thread-id>` removes the opt-in and cancels its active inference. `bb plugin disable auto-approver` stops the plugin.

Failed, abstained, observed, and stale decisions remain pending for the user. An explicitly requested `bb auto-approver retry <thread-id> <interaction-id>` can re-evaluate one pending terminal review. Never bypass an `approval-intent` or `approved` record: the former may already have reached BB, and neither can be replayed safely. Do not edit the plugin database to force an approval.
