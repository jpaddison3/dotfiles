import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import type { DisclosureFacts, Interaction, ReviewInput } from "./types.js";

type Word = { text: string; literal: boolean };
// This is a reference extractor, never a shell interpreter or an approval rule.
// Expansions remain unknown. Nothing from the command is executed.
export function referenceWords(command: string): Word[][] {
  const commands: Word[][] = [[]];
  let text = "",
    started = false,
    literal = true,
    quote = "";
  const word = () => {
    if (started) commands.at(-1)!.push({ text, literal });
    text = "";
    started = false;
    literal = true;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = "";
      else text += c;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      started = true;
      const next = command[++i];
      // Conservative with double-quoted backslashes; never infer expansions.
      if (next === "\n") literal = false;
      else if (quote === '"' && !'$`"\\'.includes(next)) text += "\\" + next;
      else text += next;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = "";
      else {
        text += c;
        if (c === "$" || c === "`") literal = false;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      started = true;
      quote = c;
      continue;
    }
    if (";&|<>\n()".includes(c)) {
      word();
      if (commands.at(-1)!.length) commands.push([]);
      continue;
    }
    if (/\s/u.test(c)) {
      word();
      continue;
    }
    if (c === "#" && !started) {
      while (i < command.length && command[i] !== "\n") i++;
      word();
      if (commands.at(-1)!.length) commands.push([]);
      continue;
    }
    started = true;
    text += c;
    // Bracket patterns are globs too: report[1].csv can expand to report1.csv.
    if ("$`*?~{}[]".includes(c)) literal = false;
  }
  if (quote) literal = false;
  word();
  return commands.filter((c) => c.length);
}

// Skip leading NAME=value assignments and simple wrappers so
// /opt/homebrew/bin/gh or sudo curl is still recognized. Each wrapper lists the
// flags that take a separate value; `time -p` and `command -p` take none.
const WRAPPER_VALUE_FLAGS: Record<string, string[]> = {
  env: ["-u", "-C", "-P", "-S", "--unset", "--chdir", "--split-string"],
  sudo: [
    "-u",
    "-g",
    "-C",
    "-D",
    "-p",
    "-h",
    "-U",
    "-r",
    "-t",
    "--user",
    "--group",
    "--chdir",
    "--prompt",
  ],
  exec: ["-a"],
  command: [],
  nohup: [],
  time: [],
};
// Wrapper flags that run the program in another directory.
const WRAPPER_DIRECTORY_FLAGS = new Set(["-C", "-D", "--chdir"]);
export type Wrapped = { start: number; directories: Word[] };
export function programIndex(words: Word[]): Wrapped {
  let i = 0;
  const directories: Word[] = [];
  while (i < words.length) {
    const text = words[i].text;
    const wrapper = posix.basename(text);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(text)) i++;
    else if (Object.hasOwn(WRAPPER_VALUE_FLAGS, wrapper)) {
      const takesValue = WRAPPER_VALUE_FLAGS[wrapper];
      i++;
      while (i < words.length && words[i].text.startsWith("-")) {
        const [flag, attached] = words[i].text.split(/=(.*)/su);
        if (
          WRAPPER_DIRECTORY_FLAGS.has(flag) &&
          ["env", "sudo"].includes(wrapper)
        )
          directories.push(
            attached !== undefined
              ? { text: attached, literal: words[i].literal }
              : (words[i + 1] ?? { text: "", literal: false }),
          );
        i += takesValue.includes(flag) && attached === undefined ? 2 : 1;
      }
    } else break;
  }
  return { start: i, directories };
}
export const DIRECTORY_COMMANDS = ["cd", "pushd", "popd", "chdir"];

type References = {
  files: Word[];
  repositories: string[];
  relativePathsKnown: boolean;
  limitations: string[];
};
export function disclosureReferences(input: ReviewInput): References {
  const payload = input.operation as { subject?: { command?: string } };
  const command = payload?.subject?.command ?? "";
  const segments = referenceWords(command);
  const files: Word[] = [],
    repositories = new Set<string>();
  const limitations = new Set<string>();
  let directoryChanges = 0;
  for (const words of segments) {
    const { start, directories } = programIndex(words);
    if (
      DIRECTORY_COMMANDS.includes(words[0].text) ||
      DIRECTORY_COMMANDS.includes(words[start]?.text ?? "")
    )
      directoryChanges++;
    // env -C / sudo -D run the program elsewhere: relative sources are unknown.
    directoryChanges += directories.length;
    const program = posix.basename(words[start]?.text ?? "");
    const ghApi = program === "gh" && words[start + 1]?.text === "api";
    // Short flags mean different things per program: -T is curl's upload, but
    // ssh/cp/sort/tar use it for other things; -F is gh's --body-file/--notes-file
    // outside gh api, and a key=@file field or curl form part elsewhere.
    const fileFlags = [
      "--body-file",
      "--notes-file",
      ...(program === "curl" ? ["--upload-file", "-T"] : []),
      ...(program === "gh" && !ghApi ? ["-F"] : []),
      ...(ghApi ? ["--input"] : []),
    ];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const flag = fileFlags.find(
        (f) => w.text === f || w.text.startsWith(`${f}=`),
      );
      const fileOption = flag
        ? [
            w.text,
            w.text.includes("=") ? w.text.slice(flag.length + 1) : undefined,
          ]
        : null;
      if (fileOption) {
        files.push(
          fileOption[1] !== undefined
            ? { text: fileOption[1], literal: w.literal }
            : (words[++i] ?? { text: "", literal: false }),
        );
      } else if (
        /^(?:--data(?:-binary|-raw)?|--json|-d)(?:=|@|$)/u.test(w.text)
      ) {
        const m =
          /^(?:--data(?:-binary|-raw)?|--json|-d)(?:=(.*)|(@.*))?$/u.exec(
            w.text,
          );
        if (!m) continue;
        const value = m[1] ?? m[2];
        const argument =
          value !== undefined
            ? { text: value, literal: w.literal }
            : words[++i];
        // curl sends --data-raw literally; its leading @ never names a file.
        if (!w.text.startsWith("--data-raw") && argument?.text.startsWith("@"))
          files.push({ ...argument, text: argument.text.slice(1) });
      } else if (/^--data-urlencode(?:=|$)/u.test(w.text)) {
        // curl: content, name=content, @file, or name@file.
        const argument = w.text.includes("=")
          ? {
              text: w.text.slice("--data-urlencode=".length),
              literal: w.literal,
            }
          : words[++i];
        const path = argument && /^[^=@]*@(.+)$/u.exec(argument.text);
        if (path) files.push({ text: path[1], literal: argument!.literal });
      } else if (
        ["--form", "-F", "--field"].includes(w.text) ||
        /^(?:--form|-F|--field)=/u.test(w.text)
      ) {
        const argument = w.text.includes("=")
          ? {
              text: w.text.replace(/^(?:--form|-F|--field)=/u, ""),
              literal: w.literal,
            }
          : words[++i];
        const path =
          argument && /^[^=]+=(@|<)([^;]+)(?:;.*)?$/u.exec(argument.text);
        if (path) files.push({ text: path[2], literal: argument!.literal });
      }
    }
    if (program !== "gh") continue;
    // Pin the host: a bare owner/repo may be redirected by GH_HOST on the
    // execution host, which need not be the BB server host.
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (!w.literal) continue;
      const repoFlag = /^(?:--repo|-R)=(.*)$/u.exec(w.text);
      const value = repoFlag
        ? { text: repoFlag[1], literal: true }
        : ["--repo", "-R"].includes(w.text)
          ? words[i + 1]
          : undefined;
      if (value?.literal) {
        const match =
          /^(?:https:\/\/)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/u.exec(
            value.text,
          );
        if (match) repositories.add(match[1]);
        else
          limitations.add(
            "Repository host/identity is not explicit; no destination visibility inferred from a default repository or service brand.",
          );
      }
    }
    if (!repositories.size)
      limitations.add(
        "Default GitHub repository, environment overrides, and implicit PR/push destinations are not resolved.",
      );
  }
  const expectedLeadingCd =
    input.executionContext?.source === "literal-command-prefix" ? 1 : 0;
  return {
    files,
    repositories: [...repositories],
    relativePathsKnown:
      directoryChanges === expectedLeadingCd &&
      segments.length === expectedLeadingCd + 1,
    limitations: [...limitations],
  };
}

export type RepositoryProbe = (
  repository: string,
  signal: AbortSignal,
) => Promise<"public" | "private">;
export const githubVisibility: RepositoryProbe = (repository, signal) =>
  new Promise((resolve, reject) => {
    // Fixed executable/host, fixed GET endpoint, validated repository identity;
    // never run a proposed command, shell, extension, script, or arbitrary URL.
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository))
      return reject(new Error("Invalid repository identity"));
    execFile(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        `repos/${repository}`,
      ],
      {
        timeout: 5000,
        maxBuffer: 128000,
        signal,
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: "1",
          GH_DEBUG: "",
          GH_PAGER: "cat",
        },
      },
      (error, stdout) => {
        if (error) return reject(new Error("Repository metadata unavailable"));
        try {
          const result = JSON.parse(stdout);
          if (
            typeof result.private !== "boolean" ||
            result.full_name?.toLowerCase() !== repository.toLowerCase()
          )
            throw new Error("Metadata identity mismatch");
          resolve(result.private ? "private" : "public");
        } catch {
          reject(new Error("Repository metadata invalid"));
        }
      },
    );
  });

export type DisclosureInspector = (
  sdk: PluginBbSdk,
  interaction: Interaction,
  input: ReviewInput,
  signal: AbortSignal,
) => Promise<DisclosureFacts | undefined>;

export async function collectDisclosureFacts(
  sdk: PluginBbSdk,
  interaction: Interaction,
  input: ReviewInput,
  signal: AbortSignal,
  repositoryProbe: RepositoryProbe = githubVisibility,
): Promise<DisclosureFacts | undefined> {
  signal.throwIfAborted();
  const refs = disclosureReferences(input);
  const command =
    (input.operation as { subject?: { command?: string } })?.subject?.command ??
    "";
  const segments = referenceWords(command);
  const words = segments.at(-1);
  const literalCommandWords =
    refs.relativePathsKnown &&
    words?.every((w) => w.literal) &&
    words.length <= 200 &&
    Buffer.byteLength(JSON.stringify(words)) <= 8000
      ? words.map((w) => w.text)
      : undefined;
  if (
    !refs.files.length &&
    !refs.repositories.length &&
    !refs.limitations.length &&
    !literalCommandWords
  )
    return undefined;
  const facts: DisclosureFacts = {
    source: "harness-read-only",
    ...(literalCommandWords ? { literalCommandWords } : {}),
    files: [],
    repositories: [],
    limitations: [
      "Partial observations, not a complete shell/data-flow analysis. literalCommandWords is a lexical view of a standalone literal command, not execution or alias/wrapper resolution. No git payloads, default destinations, or service sharing settings are inspected. Earlier commands can change files, configuration, or audiences before the outbound action runs.",
      ...refs.limitations,
    ],
  };
  const inspectionSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  let hostId: string | undefined;
  if (refs.files.length) {
    try {
      const thread = await sdk.threads.get({
        threadId: interaction.threadId,
        signal: inspectionSignal,
      });
      if (!thread.environmentId) throw new Error("No execution environment");
      hostId = (
        await sdk.environments.get({
          environmentId: thread.environmentId,
          signal: inspectionSignal,
        })
      ).hostId;
    } catch {
      if (signal.aborted) signal.throwIfAborted();
    }
  }
  const cwd =
    input.executionContext?.cwd ?? input.executionContext?.leadingDirectory;
  for (const reference of refs.files.slice(0, 2)) {
    const file: DisclosureFacts["files"][number] = {
      argument: reference.text,
      status: "unknown",
    };
    facts.files.push(file);
    // Read through the operation's BB host, never a lookalike path on this server.
    // Sensitive credential stores are identified without reading their secrets.
    if (
      !reference.literal ||
      !reference.text ||
      reference.text === "-" ||
      !cwd ||
      !hostId ||
      !refs.relativePathsKnown ||
      /(?:^|[\\/])(?:\.ssh|\.aws|\.azure|\.gnupg|\.env(?:\.[^\\/]*)?|credentials|cookies)(?:[\\/]|$)/iu.test(
        reference.text,
      )
    ) {
      file.reason =
        "Dynamic/stdin/sensitive source, changed directory, or execution host unavailable; content not inspected.";
      continue;
    }
    const paths = /^[A-Za-z]:[\\/]|^\\\\/u.test(cwd) ? win32 : posix;
    const path = paths.resolve(cwd, reference.text);
    const relative = paths.relative(cwd, path);
    if (
      relative === ".." ||
      relative.startsWith(`..${paths.sep}`) ||
      paths.isAbsolute(relative)
    ) {
      file.reason =
        "Source is outside the operation directory; content not inspected.";
      continue;
    }
    try {
      const result = await sdk.files.read({
        hostId,
        path,
        rootPath: cwd,
        signal: inspectionSignal,
      });
      file.path = path;
      if (
        !("content" in result) ||
        result.contentEncoding !== "utf8" ||
        result.content.includes("\0")
      )
        throw new Error("No text content");
      const data = Buffer.from(result.content);
      file.status = "read";
      file.complete = data.length <= 6000 && data.length === result.sizeBytes;
      file.sizeBytes = result.sizeBytes;
      file.sha256 = createHash("sha256").update(data).digest("hex");
      file.text = data.subarray(0, 6000).toString("utf8");
    } catch {
      if (signal.aborted) signal.throwIfAborted();
      file.reason = "File content unavailable or not readable text.";
    }
  }
  if (refs.files.length > 2)
    facts.limitations.push(
      "More than two file references; additional sources are uninspected.",
    );
  for (const repository of refs.repositories.slice(0, 2)) {
    try {
      facts.repositories.push({
        repository: `github.com/${repository}`,
        status: "checked",
        visibility: await repositoryProbe(repository, inspectionSignal),
      });
    } catch {
      if (signal.aborted) signal.throwIfAborted();
      facts.repositories.push({
        repository: `github.com/${repository}`,
        status: "unknown",
        reason: "Read-only repository metadata unavailable.",
      });
    }
  }
  if (refs.repositories.length > 2)
    facts.limitations.push(
      "Additional repository destinations are uninspected.",
    );
  return facts;
}
