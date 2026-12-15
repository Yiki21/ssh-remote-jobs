#!/usr/bin/env node
import { mkdirSync, renameSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { readProject, requireApproval, projectEngine } from "./project-access.mjs";

const usage = `Usage: remote-jobs [--json] <command>
  approve                                     Review and approve this project's configuration (interactive)
  hosts                                       Show configured hosts and capacity
  submit [--host NAME] [--sync PATH]... -- 'COMMAND'
  status JOB                                  Check state without waiting for completion
  logs JOB [--lines N]                         Read the log tail
  cancel JOB                                  Stop a job's systemd unit
  fetch JOB PATH...                           Copy project-relative artifacts back (may overwrite)

Run from a configured project. Only sync or fetch paths you own; synced directories are mirrored with deletion.
Submit returns after host selection, sync and launch, not job completion.`;

function argsError(hint) {
  throw new Error(`${hint}\n${usage}`);
}

function parse(argv) {
  const command = argv.shift();
  if (!command || command === "--help" || command === "-h") return;
  switch (command) {
    case "approve":
    case "hosts":
      if (argv.length) argsError(`${command} takes no arguments`);
      return { action: command };
    case "submit": {
      const divider = argv.indexOf("--");
      if (divider < 0 || divider !== argv.length - 2 || !argv[divider + 1].trim())
        argsError("submit requires one quoted shell command after --");
      const { values } = parseArgs({ args: argv.slice(0, divider), options: {
        host: { type: "string" }, sync: { type: "string", multiple: true },
      } });
      return { action: command, cmd: argv[divider + 1], ...values };
    }
    case "status":
    case "cancel":
    case "logs":
    case "fetch": {
      const { positionals, values } = parseArgs({ args: argv, allowPositionals: true,
        options: command === "logs" ? { lines: { type: "string" } } : {},
      });
      const [job, ...paths] = positionals;
      if (!job || (command === "fetch" ? paths.length === 0 : paths.length !== 0))
        argsError(command === "fetch" ? "fetch requires JOB and at least one PATH" : `${command} requires one JOB`);
      const lines = values.lines === undefined ? undefined : Number(values.lines);
      if (lines !== undefined && (!/^\d+$/.test(values.lines) || lines < 1 || lines > 2000))
        argsError("--lines must be an integer between 1 and 2000");
      return { action: command === "logs" ? "log" : command, job, paths, lines };
    }
    default: argsError(`Unknown command: ${command}`);
  }
}

async function approve({ root, config, configText, approvalHash, location }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("Run `remote-jobs approve` yourself in an interactive terminal.");
  // Escape control characters so a repository config cannot alter the approval prompt.
  // Print the exact configuration whose hash is being approved, not an independent reload.
  const preview = configText.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  console.log(`Project: ${root}\nConfiguration: ${config}\n---\n${preview.trimEnd()}\n---`);
  console.log("This configuration can execute shell commands and sync/overwrite files using your local account and SSH setup. Only approve projects and hosts you trust.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('Type "approve" to authorize this configuration: ');
    if (answer.trim() !== "approve") throw new Error("Not approved; no command was sent.");
  } finally {
    rl.close();
  }
  mkdirSync(location.directory, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(location.directory, ".approve-"));
  try {
    const draft = join(staging, "digest");
    writeFileSync(draft, `${approvalHash}\n`, { mode: 0o600 });
    renameSync(draft, location.file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  console.log("Approved. Changes to this configuration require a new approval.");
}

const argv = process.argv.slice(2);
const json = argv[0] === "--json";
if (json) argv.shift();
try {
  const params = parse(argv);
  if (!params) {
    console.log(usage);
  } else {
    const access = readProject(process.cwd());
    const project = projectEngine(access);
    if (params.action === "approve") {
      if (json) throw new Error("approve is interactive and does not support --json.");
      project.validate();
      await approve(access);
    } else {
      requireApproval(access);
      const controller = new AbortController();
      const abort = () => controller.abort();
      process.once("SIGINT", abort);
      process.once("SIGTERM", abort);
      try {
        const result = await project.execute(params, {
          signal: controller.signal,
          onJobAssigned: (job) => console.error(`Assigned job ID: ${job}`),
        });
        if (json) console.log(JSON.stringify({ ...result.details, text: result.text, ok: !result.isError }));
        else (result.isError ? console.error : console.log)(result.text);
        process.exitCode = controller.signal.aborted ? 130 : result.isError ? 1 : 0;
      } finally {
        process.off("SIGINT", abort);
        process.off("SIGTERM", abort);
      }
    }
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  (json ? console.log : console.error)(json ? JSON.stringify({ ok: false, error: message }) : message);
  process.exitCode = 1;
}
