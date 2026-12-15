#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, renameSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { createProject } from "./dist/core.js";
import { readProject, requireApproval, projectEngine } from "./project-access.mjs";

const usage = `Usage: ssh-remote-jobs [--project /absolute/path]   Start the stdio MCP server
       ssh-remote-jobs [--json] <command>           Same as remote-jobs [--json] <command>
  init                                        Set up an SSH host in the current project (interactive)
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
    case "init":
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

async function interactive(action) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(`Run \`npx ssh-remote-jobs ${action}\` yourself in an interactive terminal.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (prompt) => {
    process.stdout.write(prompt);
    const { value, done } = await lines.next();
    if (done) throw new Error("Cancelled.");
    return value.trim();
  };
  try {
    if (action === "init") await init(ask);
    const access = readProject(process.cwd());
    projectEngine(access).validate();
    await approve(access, ask, action === "init");
  } finally {
    rl.close();
  }
}

async function init(ask) {
  const cwd = process.cwd();
  const config = join(cwd, ".remote-jobs.json");
  for (const file of [config, join(cwd, ".pi/remote.json")]) {
    if (lstatSync(file, { throwIfNoEntry: false }))
      throw new Error(`Configuration already exists: ${file}. Review it and run \`npx ssh-remote-jobs approve\` instead.`);
  }
  console.log(`SSH Remote Jobs — ${cwd}`);
  const name = await ask("SSH host alias: ");
  const root = await ask(`Remote project root [${cwd}]: `) || cwd;
  const cpus = await ask("CPU affinity (e.g. 0-3, blank for all): ");
  if (name === "auto") throw new Error("Use an SSH alias other than the reserved name 'auto'.");
  if (cpus && !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(cpus)) throw new Error("Invalid CPU affinity.");
  const text = JSON.stringify({ hosts: [{ name, root, ...(cpus && { cpus }) }] }, null, 2) + "\n";
  createProject(cwd, config, text).validate();
  if (/^y(es)?$/i.test(await ask(`Test SSH and required tools on ${name}? [y/N] `))) {
    const check = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", name,
      "for tool in bash rsync systemd-run systemctl; do command -v $tool || exit 1; done"],
      { stdio: ["ignore", "inherit", "inherit"], timeout: 20000 });
    if (check.error) throw check.error;
    if (check.status !== 0) throw new Error("SSH or remote tool check failed. No configuration written.");
    console.log("SSH and remote tools verified. Service permissions have not been tested.");
  }
  writeFileSync(config, text, { flag: "wx", mode: 0o600 });
  console.log(`Created ${config}`);
}

async function approve({ root, config, configText, approvalHash, location }, ask, optional) {
  // Escape control characters so a repository config cannot alter the approval prompt.
  // Print the exact configuration whose hash is being approved, not an independent reload.
  const preview = configText.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  console.log(`Project: ${root}\nConfiguration: ${config}\n---\n${preview.trimEnd()}\n---`);
  console.log("This configuration can execute shell commands and sync/overwrite files using your local account and SSH setup. Only approve projects and hosts you trust.");
  const answer = await ask('Type "approve" to authorize this configuration: ');
  if (answer !== "approve") {
    if (!optional) throw new Error("Not approved; no command was sent.");
    console.log("Saved without approval. For MCP or CLI, run `npx ssh-remote-jobs approve` later.");
    return;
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
  } else if (params.action === "init" || params.action === "approve") {
    if (json) throw new Error(`${params.action} is interactive and does not support --json.`);
    await interactive(params.action);
  } else {
    const access = readProject(process.cwd());
    const project = projectEngine(access);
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
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  (json ? console.log : console.error)(json ? JSON.stringify({ ok: false, error: message }) : message);
  process.exitCode = 1;
}
