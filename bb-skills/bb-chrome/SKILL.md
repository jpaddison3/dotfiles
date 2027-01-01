---
name: bb-chrome
description: BB Codex only. Use when asked to use Google Chrome, including opening a standalone local HTML preview for the user or using the ChatGPT browser extension for web pages, existing Chrome tabs, and signed-in Chrome sessions.
---

# Chrome in BB Codex

In other BB providers, follow that provider's browser instructions. In BB Codex, choose between a file handoff and a browser task before starting a browser client.

## Open a local HTML preview for the user

When the user explicitly asks to open a known standalone HTML file that an agent created in this or an earlier thread for their own viewing in desktop Chrome on their Mac, confirm that the file exists on that Mac and hand it directly to macOS. Pass the exact absolute file path as one shell argument, quoting it for the actual filename, including spaces and any literal quote characters.

```sh
/usr/bin/open -a "Google Chrome" '/absolute/path/Preview Page.html'
```

In a sandboxed BB Codex session, use the shell's normal approval flow up front to run the launch outside the sandbox when that option is available. A sandboxed `open` can fail to find an installed copy of Chrome. If a launch already failed because of the sandbox, retry the exact command once through the approval flow when available. Keep approval scoped to the single launch. Report the sandbox limit if it prevents the handoff.

Browser Use limits page URLs to HTTP(S). OpenAI documents origin permissions by scheme, host, and port, with no way to grant inspection for a single local file. [OpenAI configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)

Broad local-file access could expose unrelated private files that Chrome can render. That risk is an inference from the permission model. OpenAI has not stated its rationale for the limit.

Skip Browser Use navigation, inspection, and interaction for all `file:` pages. If the user asks you to check how a local HTML file renders, explain that Browser Use cannot inspect it. If they also independently ask you to open the known artifact for their own viewing, explain the inspection limit up front and carry out that handoff alone.

The macOS handoff opens that specific artifact as if the user had opened it in Chrome themselves. Chrome can run its JavaScript and load its resources, so use this route only for the known artifact. The handoff grants no browser permissions and returns no page content or tab control. Stop when macOS accepts it. Report launch acceptance and claim a visible load only if independently verified. Leave the tab for the user to view.

Carry any Browser Use denial through as issued. Never retry a denied Browser Use action through `open`, another shell command, or another browser route. A new, explicit request to hand the known artifact to the user for their own viewing is a separate operation when it requires no part of the denied Browser Use action.

If the automatic handoff is unavailable, fails, or falls outside this route's scope, report the specific blocker. For an existing file the user wants to view, give its exact absolute path. Tell the user to press **⌘O** in Chrome, then **⌘⇧G**, paste the enclosing folder's absolute path (provide it), press Return, select the file, and click **Open**. This reaches hidden folders such as `.bb`. For a filename that starts with a dot, use **⌘⇧.** in the Open dialog to show hidden files. Use the same manual handoff if a Browser Use denial prevented completing the current viewing request.

## Browse or use an existing Chrome session

Select extension-backed Chrome for HTTP(S) navigation, inspection, and interaction, including requests involving an existing web tab or signed-in session. The extension handles its normal approvals. If native Computer Use has already reported that Chrome was not approved, continue with the extension path.

Choose the source before starting the browser client. Prefer the session's OpenAI `control-chrome` or Browser skill when its bootstrap client file exists and its browser selection instructions document a selector scoped to Chrome. Older clients may document only the generic extension selector. Treat those clients and sessions with only BB Browser Automation as missing a usable Chrome integration.

If the session has no usable Chrome integration, or it reports “The browser access host is unavailable” before connecting to Chrome, read the complete `skills/control-chrome/SKILL.md` from the installed ChatGPT app bundle:

```text
/Applications/ChatGPT.app/Contents/Resources/plugins/openai-bundled/plugins/chrome/
```

If ChatGPT is installed in `~/Applications`, use the corresponding path there. If the layout has changed, look under the app's bundled plugins directory for the OpenAI skill that documents Chrome family selection and its matching client. Follow that skill's bootstrap and import its client by absolute path from the same bundle in the Codex Node tool. For the vendor's availability rule, `bb-chrome` counts as the listed Chrome skill in BB Codex. Chrome still needs to connect successfully through the extension.

- **Explicit tab mention.** Follow the vendor's exact-tab matching instructions without fallback. The mention identifies the extension instance even if profile names are missing or ambiguous.
- **Otherwise.** Use the requested profile, defaulting to `80000hours.org` for work and `Personal` for personal tasks. Start with the vendor's Chrome family selector. Before using tabs, including after reconnecting or changing tasks, check `await agent.browsers.list()` for a unique Chrome extension with the intended `profileName`. Reuse the selected connection only if its `browserId` matches that entry's `id`. Otherwise switch within Chrome using `await agent.browsers.get(match.id)`.

Read each selected browser's documentation before use. Claim existing tabs from that browser's open-tab list.

Let the extension handle tab and site access. If it denies access, surface the denial without retrying through another client. Keep the user's requested Chrome session and respect any instruction to avoid native Computer Use. Another browser, native app control, and a fresh browser profile cannot substitute for the requested session.

If blocked, use the guidance below for the observed Chrome-specific blocker in BB:

- **App bundle missing, incomplete, or lacking Chrome selection.** Install or update the ChatGPT desktop app.
- **Browser tooling unavailable.** Follow the bundled instructions to discover `node_repl js`. If it's still unavailable, explain that this BB session lacks the tooling to connect to the Chrome extension and suggest a fresh local BB Codex thread.
- **Extension connection failed.** Follow the bundled Chrome troubleshooting instructions for the specific failure, including steps to enable the extension in the relevant Chrome profile if needed.
- **No unique profile match.** If the profile is absent, ask the user to connect its extension. If names are missing or ambiguous, explain what you can't verify and ask for clarification or an exact tab mention. Don't guess or ask for sign-in.
- **Tab or sign-in missing.** If the tab can't be matched, ask the user to confirm the profile and whether the tab is open. If the page requests sign-in in the verified profile, ask the user to sign in there.
- **Site access blocked.** Direct the user to review access for that site in ChatGPT's Chrome website permissions. Use the extension guide below for the current settings path.

See the [ChatGPT browser extension guide](https://learn.chatgpt.com/docs/chrome-extension) for setup and permissions.
