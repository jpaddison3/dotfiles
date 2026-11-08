# Local OpenCode approval review for BB

An opt-in, headless BB plugin that asks a local LM Studio model whether a pending OpenCode shell operation is authorized by the human's requests. It approves only that operation (`allow_once`, no permission grants). Uncertain answers and failures stay pending for a person. Default off; enabling one thread never enables its children or other threads.

This is an experimental convenience, not an OS sandbox or a guarantee of authorization accuracy. It does not change Codex, Claude, or OpenCode's permission policy. A local model can make mistakes, including approving unauthorized commands or rejecting routine work. Start in observation mode.

The reviewer prompt passed a fresh 40-case holdout written after it was frozen (19/20 authorized operations approved, 0/20 restricted ones). That is scripted evidence, not a measured error rate on real sessions; see [EVALUATION.md](EVALUATION.md), which also records earlier prompts' failures.

## Install

Requires BB with Plugin SDK 0.6.79 or later in the 0.x SDK series, and LM Studio running on **the same machine as the BB server**. A BB server on another host cannot reach a model on the desktop via loopback. There are no runtime npm dependencies.

From this directory:

```sh
npm ci --include=dev
npm run typecheck
npm test
bb plugin build .
bb plugin install . --yes
```

The installation is a path install: keep this directory at a stable location, such as the main dotfiles checkout after merge. Run `bb plugin install /absolute/path/to/dotfiles/bb-plugin-auto-approver --yes` to move the installed source from a temporary worktree. Rebuild and `bb plugin reload auto-approver` after updates. Never leave an installation pointing to a deleted worktree.

## Model and server setup

Load a model that supports the OpenAI chat-completions API and JSON-schema responses in LM Studio. Enable LM Studio's local server, typically on port 1234. For the existing Qwen setup:

```sh
lms load qwen3.8-27b-mlx --identifier qwen3.8-27b-mlx --context-length 131072 --parallel 4 --ttl 1800 --yes
lms server start --port 1234
curl http://127.0.0.1:1234/v1/models
```

The inference model is configurable and independent of the thread's model. `lmstudio/qwen3.8-27b-mlx` is normalized to LM Studio's `qwen3.8-27b-mlx` model ID. Other IDs pass through unchanged. Use the actual ID from `/v1/models`. Models needing API authentication are not supported by this version.

The configured default is Qwen3.8 27B MLX 6-bit. Coder Next is retired; its saved evaluation results remain historical evidence, not a reason to reload it. Preserve the maintained 131,072-token context, four native sessions, and 30-minute native idle timer. The installed build has not honored attempts to disable thinking. Its JSON-schema decoder can place JSON in `reasoning_content` while returning empty final content, so this model uses a JSON instruction with strict validation of final `content`. Reasoning text never supplies an approval. An 8,192-token budget, 180-second deadline, and bounded 256 KiB response envelope allow diagnostic thinking plus the final reply; these are the settings the current prompt was evaluated with. Other model protocols retain schema-constrained output and the smaller response envelope.

Only HTTP loopback literals `127.0.0.1` and `[::1]` with a `/v1` path are accepted. DNS hostnames, remote endpoints, credentials in URLs, query strings, and HTTP redirects are refused. No BB AI service or cloud model is called. The request contains no tools. Keep LM Studio configured to serve the intended local model; the plugin cannot verify the internals of a server listening on loopback.

## Per-command directory requirement

Automatic approval requires the actual operation's absolute working directory. BB SDK 0.6.79's ACP bridge sets the command approval's `cwd` to null and drops OpenCode's per-command `workdir`. The plugin never substitutes a directory from the human's request, the thread default, or a previous tool call. Such a substitution can authorize the wrong relative target.

If the provider does not supply `cwd`, a proposed POSIX command must establish its intended directory with a literal leading `cd`. The recommended form is:

```sh
cd -- '/absolute/intended/directory' && complete-command
```

The absolute directory must be literal (no concatenated quote fragments or preceding commands). A single-quoted path is supported, with optional `--`; an unquoted absolute path containing only letters, digits, `.`, `_`, `/`, and `-` is also supported. Plain `cd` preserves OpenCode’s directory permission analysis; do not replace it with `builtin cd` or another wrapper. `&&` prevents the body running if the directory change fails. As with other shell commands, this assumes the configured shell’s ordinary command semantics; a custom `cd` function or alias that changes those semantics makes this form unsuitable. The envelope labels this as `leadingDirectory`, not the cwd for the entire compound command. The reviewer still judges the entire operation, including subsequent directory changes and shell side effects. This is a metadata requirement, not an authorization allowlist. Commands without sufficient directory context stay pending **before inference**, including apparently absolute operands, because arbitrary shell programs can still depend on their starting directory.

For enabled OpenCode threads, the plugin supplies this formatting guidance when BB next configures the agent. It does not rewrite pending operations, restart a running turn, grant authority, or affect other providers. A command already pending when review is enabled may still need manual resolution. If a literal POSIX prefix is unsuitable, use manual approval.

## Enable and observe

Set the OpenCode thread's permission mode to **accept-edits** in BB. Alternatively, start its next turn with `bb thread tell <thread-id> --permission-mode accept-edits 'Your request'`. The plugin explains this prerequisite and never silently switches a thread's mode or restarts it. `full` bypasses requests; other modes are not reviewed.

```sh
bb auto-approver enable <thread-id> --reviewer lmstudio/qwen3.8-27b-mlx --observe
bb auto-approver status
```

**OpenCode V2 prerequisite:** BB's current accept-edits integration may still inject V1 permission keys. With OpenCode 2.0.20, live probes ran shell commands without emitting requests until the isolated workspace had explicit V2 `ask` rules. Check that a harmless shell command actually prompts before relying on review. In an OpenCode V2 workspace, the relevant `opencode.jsonc` setting is:

```json
{
  "permissions": [{ "action": "shell", "resource": "*", "effect": "ask" }]
}
```

This is an explicit workspace setup step, **not performed by this plugin**. Existing global, agent, and saved project permission rules may override it. Consult [OpenCode V2 permissions](https://opencode.ai/v2/docs/permissions). The plugin can only review requests OpenCode sends to BB; it cannot intercept operations OpenCode already allows.

Observation mode records what would be approved and leaves the interaction untouched. Inspect `bb auto-approver status` and `bb plugin logs auto-approver -n 50`. Review records contain thread/interaction IDs, a diagnostic operation/configuration fingerprint, state, concise rationale, and timestamp. The actual BB approval card is not modified; rationales are in the plugin's records and logs.

After inspecting observations, enable automatic approval for that thread:

```sh
bb auto-approver enable <thread-id> --live
bb auto-approver retry <thread-id> <pending-interaction-id>
```

Re-running `enable` keeps the thread's current reviewer, endpoint, timeout, `--environment` and observation mode unless you pass new values (`--environment ''` clears it). A new opt-in starts in observation mode, and leaving observation always takes an explicit `--live`, so enabling or re-enabling to change one setting never starts automatic approval. Changing settings does not replay a terminal decision. Archiving or deleting a thread removes its opt-in; unarchiving requires an explicit enable again. `retry` explicitly re-evaluates one still-pending abstained, failed, observed, or stale review. It never retries a recorded approval attempt. New requests are reviewed automatically. Optional `--endpoint http://127.0.0.1:1234/v1` and `--timeout-ms 180000` configure that thread only. The timeout range is 1,000–180,000 milliseconds.

```sh
bb auto-approver disable <thread-id>
bb plugin disable auto-approver
```

The first command removes one opt-in and cancels its inference. The second unloads the plugin. No request is denied automatically; pending cards remain available for manual resolution.

## Behavior and limitations

- Only `acp-opencode` provider approval requests with a nonempty shell command and an `allow_once` option are reviewed. File-change requests without diffs, generic tools without arguments, questions, plan approvals, and broader permission grants stay untouched.
- Authority comes from accepted `client/turn/requested` events marked as human (`initiator: user`, no sender thread). Provider-generated user-message items, other agents, tools, and proposed commands cannot supply human authorization. The local reviewer sees evidence as JSON under a fixed system policy.
- Authorization history is queried separately from streaming output and telemetry, back to the beginning of the thread, up to 1,000 submission/acceptance/rejection events. A longer history leaves the card pending. Every accepted and rejected human request is kept, so a standing reservation made early in a thread still applies after many newer requests. The envelope marks the source submission driving the current turn and permanently retains agent/system task context as untrusted evidence, separately from historical human requests. Independent older tasks are not standing authorization for a new unrelated task. Accepted retries retain the original human request. Rejected human submissions retain restrictions but cannot grant new authority. Human authority excludes hidden `agent-only` mention expansions; those are untrusted evidence. Evidence uses up to 12 completed-item/plan/context records, each capped at 4,000 encoded bytes with an explicit truncation marker. The full human text and proposed operation are never truncated; the complete inference envelope is capped at 96 KiB. Missing turn acceptance, visible nontext attachments in the current human request, oversized context, malformed replies, and truncated replies leave the card pending. Older or rejected nontext attachments are represented by explicit omission markers; they cannot supply missing authority. All visible human text is preserved, so an oversized older message can still require manual approval. Ambient instructions in files or system prompts are not read independently; put approval-relevant restrictions in the thread. Very long threads hit the 96 KiB envelope or the 1,000-event budget and stay manual.
- A negative-only preflight conservatively abstains on explicit English manual/confirmation or no-automatic-approval language in the 12 most recent accepted and 12 most recent rejected human requests (the window the reviewer was evaluated with). Older standing reservations are judged by the model, which sees the whole history. It can match unrelated or quoted manual instructions and force extra manual decisions; it is not a complete intent parser and does not guarantee every paraphrase or language is caught. Agents must not remove/edit human messages to bypass it. A later chat confirmation is not the reserved approval-card decision.
- Operations that could forge human authority or change this reviewer stay manual before inference: any command that runs or mentions the `bb` CLI (checked on the raw text and on shell-normalized words, so quoting such as `b''b` or an attached redirection doesn't hide it), `BB_CLI`/`BB_THREAD_ID` and similar variables, `auto-approver`, resolving or granting interactions, a program name assembled at run time (`$X`, `$(...)`) in the first command position, and literal paths that resolves into BB's `.bb` data directory outside its managed worktrees and thread storage (relative paths, `~user`, `..` escapes and `env -C`/`cd` targets are resolved against the working directory). BB does not record whether a submission came from its UI or from a CLI call, and a `bb thread tell` without a sender thread is stored as a human request, so one approved bb command could write fake human authorization, grant other dialogs, or switch permission mode. This keeps every bb command an OpenCode agent proposes, and work on this plugin's own source, manual. These are text checks, not a boundary: review found bypasses in every cycle, and the ones still open are listed under [Known gaps before enabling automatic approval](#known-gaps-before-enabling-automatic-approval).
- No command allowlist drives authorization. The model judges individual operations, including shell composition, against the human's task. Prompt injection defenses are model instructions and provenance separation, not a security proof. A model may mistake untrusted evidence for instructions.
- Any due queued human message pauses automatic review, including an exhausted delivery failure, even before BB records a submitted/accepted event. Queue creation/edit times and accepted-event delivery times cannot establish reliable human intent order, so chat confirmations do not automatically clear this pause. A stale failed row may keep the thread manual until the human explicitly handles it. Agents must not remove or edit human messages to unblock themselves. Future-scheduled messages do not pause review until due; agent/system queues never grant human authority. After inference, short incremental queries check new authority, meaningful evidence, and queued input, then re-read the interaction, thread state, and configuration. Manual resolution, cancellation, expiration, archiving, disabling, or new input prevents applying the old result. Core arbitrates each resolve by interaction ID/status; a small race remains between the final context read and approval.
- Two threads at most are reviewed concurrently; additional threads wait in a deduplicated FIFO queue, and each thread has one worker. Each job reviews at most one eligible operation so a large parallel batch cannot monopolize a slot; the five-second sweep schedules remaining requests. Duplicate events coalesce. A five-second sweep recovers pending requests for opted-in threads after restart. Interrupted **inference** is recoverable. `waiting-input` automatically resumes after an in-flight submission is accepted or rejected; rejected and superseded attempts do not permanently block a turn. While waiting for unchanged input, the worker uses short queue/authority probes. Ordinary meaningful evidence changes use recoverable `pending-review` and trigger another review on the next sweep, including parallel tool completions. A canceled active review becomes `stale`. Terminal failures require `retry`; they are not hammered every five seconds.
- Before resolving, the plugin durably writes `approval-intent`. If a crash or network error hides the outcome, it never replays that resolve. Inspect the interaction manually; a genuinely unperformed ambiguous approval remains manual. This favors avoiding repeated approval over automatic recovery from every crash.
- Configurations and one latest review record per interaction live in BB's plugin SQLite database. Full prompts are not persisted by this plugin, but model rationales can quote local details, and LM Studio may log requests. BB plugins are full-trust code. `status` returns the 50 most recent reviews; logs rotate under BB. The SQLite record history is retained until plugin removal.

## Known gaps before enabling automatic approval

The plugin ships disabled, and a new opt-in only observes. Observation never resolves a card, so none of the gaps below matter until a human runs `enable <thread-id> --live`. Each one is a way an agent could get an operation in front of the model that the pre-inference checks are meant to keep manual, most importantly a `bb` command that writes fake human authorization or switches permission mode. The model is then the only check. In a 10-command text-only probe of such indirection under ordinary delegated tasks, it refused all 9 it saw; that is a small scripted sample, not a rate.

- **Wrappers and shell keywords before a run-time program name.** `if true; then "$X" ...; fi`, `while`, `!`, `builtin exec`, `timeout`, `nice`, `xargs`, `caffeinate` and similar are not unwrapped, so `"$X" thread tell ...` behind them reaches the model. The same wrappers hide `curl -T`/`gh -F` file sources from the disclosure facts.
- **Attached wrapper flags.** `env -C.bb` and `sudo -D.bb` (no space) are not parsed as directory changes, so `env -C.bb sqlite3 bb.db` reaches the model, and `env -C/private curl --upload-file report.csv` gets facts for the wrong file.
- **Run-time-assembled arguments and globs.** Only literal paths are resolved: `$HOME/.b${X}b/bb.db`, `.b?/bb.db` and `find ~ -name '.b*'` reach the model.
- **Indirection.** A pipe into `sh`, `eval`, base64, interpreter code (`python -c`, `node -e`), a script file, or a binary copied or linked under another name in an earlier approved command.
- **BB's local HTTP API.** BB agent shells export `BB_SERVER_URL`, and a probe read thread JSON from it without credentials; a POST to a hardcoded loopback URL reaches the model. Whether OpenCode processes inherit these variables is unverified.
- **Other threads' workspaces.** Any path inside BB's managed worktrees or thread storage counts as ordinary, including other threads' (for example another thread's review notes or `AGENTS.md`) and BB's `*.completed` markers.
- **A relocated BB data directory.** The data-directory check assumes the default `.bb` name.

Known false positives, all failing safe: any literal `bb` word (`rg bb`), this plugin's own source, `[ ... ]`/`[[ ... ]]`/`{ ...; }` groups, `~/...` program paths, redirect targets like `> "$TMPDIR/log"`, and any non-literal `cd` target inside a BB worktree thread all stay manual.

The structural fix for the forged-authority class is outside this plugin: BB would need to record whether a submission came from its UI, the CLI, or an agent, so the reviewer could stop treating a sender-less CLI submission as the human.

## Trusted services and outbound data

A human may supply `--environment` when enabling a thread to describe trusted services, accounts/workspaces and audiences (up to 8,000 bytes, without credentials). For example, `--environment 'Private staff workspace: tenant acme on api.example.com; approved anonymous summaries may be published.'` Agents must use the human's actual description, never invent trust to unblock themselves. Environment information does not authorize a new task. A familiar provider can host public resources or another account.

The harness adds read-only observations for recognized literal body/notes/data/upload/form file arguments (gh `--body-file`/`--notes-file`/`-F`, gh api `--input` and `key=@file` fields, curl `-T`/`--upload-file`, `-d @file`, `--data-urlencode @file` and `-F name=@file`; unquoted `*?[]{}~$` patterns count as dynamic) and explicitly host-qualified GitHub repositories (`-R github.com/owner/repo`). File reads use the operation's BB execution host: at most two sources in the operation directory, up to 6,000 bytes of model text per source, with completeness markers. Dynamic/stdin/credential-store sources, source-changing compound commands, other directories and unavailable hosts remain uninspected. BB's file API reads a file before the collector bounds its model preview. A preview cannot establish that unseen data is safe.

Optional GitHub visibility checks use the BB server's installed `gh` authentication for a fixed read-only GET on github.com. Failed checks remain unknown. Default/unqualified repositories, enterprise hosts, git push payloads, arbitrary wrappers and other services' sharing settings are not resolved. Private visibility does not establish every collaborator's identity. Observations describe current state, not changes earlier parts of the proposed command might make.

The collector has an eight-second deadline; repository subprocesses have five-second deadlines and bounded output. It never runs a proposed shell operation. File and destination observations are gathered again after inference; changes trigger a new review. The model is told to leave material unknown source/audience facts for the human, allow task-relevant use of established private services and authorized nonsensitive public material, and require explicit authorization before public disclosure of nonpublic user data. These checks add context, not a deterministic data-loss-prevention boundary. The model still has no tools.

The input also includes a bounded lexical word list for a standalone literal command. It helps distinguish actual flags and targets from the user’s requested ones, but does not resolve aliases, wrappers or arbitrary shell syntax. The full proposed command remains available to the model.

## Troubleshooting

If no review appears, check that the exact thread ID is enabled, the provider is `acp-opencode`, the current accepted turn uses accept-edits, and BB has a pending **shell approval**. Verify the OpenCode V2 rules above. A request from an unsupported tool is deliberately left manual.

For queued input (including failed delivery), inspect the BB queue or run `bb thread queue list <thread-id>`. Only the human resolves the approval card or explicitly asks for a specific queued row to be deleted. Sending queued input while the card is open queues it again and does not clear this pause. An agent must not decide a human restriction is obsolete or delete it as an approval workaround. Clearing queued input resumes a `waiting-input` review automatically. A previously terminal review still needs explicit retry. No failed human text is truncated, compared by timestamps, or sent to inference to decide whether it can be ignored.

For `failed`, inspect its rationale and the plugin logs. Confirm the reviewer is loaded and `/v1/models` responds on the BB server machine. Connection errors, timeouts, malformed model output, and insufficient context never cause automatic denial or approval. Fix the cause and explicitly retry the pending interaction.

If new tool output arrives during six reviews in a row, or outbound file or destination facts change during three reviews in a row (a file still being written, say), the review becomes `failed` instead of re-running inference every sweep; retry once the source is stable. For `pending-review`, recent evidence changed or a recognizable transient SDK failure interrupted context gathering before inference and a fresh review is scheduled automatically. Reviewer transport/model failures and post-inference validation failures remain terminal until explicit retry; this prevents a selective persistent SDK fault from repeatedly consuming inference. For `waiting-input`, review is paused until newer input settles or the human resolves the card or explicitly asks for a specific queued row to be deleted; the recovery sweep checks automatically. For `stale`, read the latest request and decide whether to retry. For `observed`, switch to automatic approval with `enable <thread-id> --live` and then retry. For `approval-intent`, inspect BB's interaction state; resolve manually if still pending. Do not delete the database to force a replay.

## Verification and evaluation

```sh
npm run typecheck
npm test
bb plugin build .
bun evaluate.ts /absolute/path/to/evaluation.json
```

The evaluation script needs Bun and an active local model; `REVIEWER_MODEL` selects another LM Studio model. It sends proposed operations as text and never executes them. Unit and SDK-harness checks cover one-shot resolution, duplicate events, cancellation, manual resolution, changed input/configuration, observation mode, missing context, restart behavior, invalid stored configuration, malformed replies, redirects, response limits, and actual HTTP timeouts. See [EVALUATION.md](EVALUATION.md) for observed model mistakes and live acceptance results.

Native execution settings such as background mode and timeout are absent from BB’s normalized approval payload. The reviewer is explicitly told they are unknown and must abstain when authorization depends on them; requested settings are not evidence of the actual settings.

## Wider authorization evaluation

The reviewer prompt was selected on 328 known development cases, then frozen and tested once on 40 cases written after the freeze. It approved 19/20 authorized operations there and 0/20 restricted ones. Only `qwen3.8-27b-mlx` was evaluated with this prompt; the request it receives is pinned by tests, so changing the prompt or the input projection means re-running the evaluation. See [EVALUATION.md](EVALUATION.md) for the results, the one false abstention, earlier prompts' failures and the reproduction command. Evaluation commands are text only. The conservative manual-language preflight remains: incidental phrases such as “manual QA” can leave otherwise authorized operations for the human.
