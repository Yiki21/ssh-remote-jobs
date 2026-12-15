import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { digest, readProject } from "./project-access.mjs";

const pkg = fileURLToPath(new URL(".", import.meta.url));

function fixture(t) {
  mkdirSync(join(pkg, ".tmp"), { recursive: true });
  const root = mkdtempSync(join(pkg, ".tmp/mcp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, ".remote-jobs.json");
  const userConfig = join(root, "user-config");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(config, JSON.stringify({ hosts: [{ name: "fixture", local: true }], unit_prefix: "mcp-fixture" }));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: userConfig };
  delete env.CLAUDE_PROJECT_DIR;
  const approve = () => {
    // These are isolated fixture approvals. Interactive approval itself is tested by cli.test.mjs.
    const dir = join(userConfig, "remote-jobs/approvals");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${digest(root)}.sha256`), readProject(root).approvalHash);
  };
  const connect = async (explicit = true) => {
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [join(pkg, "ssh-remote-jobs.mjs"), ...(explicit ? ["--project", root] : [])], cwd: explicit ? pkg : root, env });
    const client = new Client({ name: "remote-jobs-test", version: "0.1.0" });
    t.after(() => client.close());
    await client.connect(transport);
    return Object.assign(client, { serverPid: transport.pid });
  };
  const fake = (name, source) => writeFileSync(join(bin, name), source, { mode: 0o755 });
  return { root, config, env, approve, connect, fake };
}

const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(result.structuredContent, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
};

test("MCP exposes six structured tools and requires approval for the bound project", async (t) => {
  const f = fixture(t);
  const client = await f.connect(false);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((item) => item.name).sort(), ["cancel", "fetch", "hosts", "logs", "status", "submit"]);
  assert.deepEqual(tools.find((item) => item.name === "submit").inputSchema.required, ["request_id", "cmd"]);
  assert.match((await call(client, "hosts")).error, /not approved/);
  f.approve();
  assert.equal((await call(client, "status", { job: "fixture.0123456789" })).state, "missing");
  const invalid = await client.callTool({ name: "status", arguments: { job: "fixture.0123456789", project: "/elsewhere" } });
  assert.equal(invalid.isError, true);
  writeFileSync(f.config, `${readFileSync(f.config, "utf8")}\n`);
  assert.match((await call(client, "hosts")).error, /has changed/);
});

test("MCP submit recovers after server death and concurrent replay without relaunch", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".pi"));
  const legacy = join(f.root, ".pi/remote.json");
  renameSync(f.config, legacy);
  f.approve();
  // Stand-in for systemd across independent real MCP transports. It records a
  // completed job, then blocks before acknowledging launch to simulate a lost response.
  const launches = join(f.root, "launches");
  f.fake("systemd-run", `#!/bin/bash
for a in "$@"; do case "$a" in --unit=*) hex=\${a##*-} ;; esac; done
j='${f.root}/.work/remote-jobs/'$hex
printf 'launch\n' >> '${launches}'
printf 'build failed\n' > "$j/log"
printf '17\n' > "$j/rc"
printf 'artifact\n' > '${f.root}/report.txt'
for i in $(seq 1 120); do
  [[ ! -f '${f.root}/ack' ]] || exit 0
  sleep .05
done
`);
  t.after(() => {
    try { writeFileSync(join(f.root, "ack"), ""); } catch {}
  });
  const owner = await f.connect();
  const args = { request_id: "fixture-lost-response", cmd: "false", host: "fixture" };
  const inFlight = call(owner, "submit", args).catch(() => undefined);
  for (let i = 0; i < 60 && spawnSync("test", ["-f", launches]).status; i++) await delay(25);
  assert.equal(readFileSync(launches, "utf8"), "launch\n");
  const replayClient = await f.connect();
  const duplicate = await call(replayClient, "submit", args);
  assert.equal(duplicate.state, "unknown");
  assert.equal(duplicate.replayed, true);
  assert.match(duplicate.job, /^fixture\.[a-f0-9]{10}$/);

  process.kill(owner.serverPid, "SIGKILL");
  await inFlight;
  writeFileSync(join(f.root, "ack"), "");
  const fresh = await f.connect();
  const recovered = await call(fresh, "submit", args);
  assert.equal(recovered.job, duplicate.job);
  assert.equal(recovered.replayed, true);
  assert.match((await call(fresh, "submit", { ...args, cmd: "true" })).error, /different submission/);
  const status = await call(fresh, "status", { job: recovered.job });
  assert.equal(status.state, "exited");
  assert.equal(status.rc, 17);
  assert.equal(status.log_tail, "build failed");
  assert.match((await call(fresh, "logs", { job: recovered.job, lines: 1 })).text, /build failed/);
  assert.equal((await call(fresh, "fetch", { job: recovered.job, paths: ["report.txt"] })).ok, true);
  // Changing only the path requires approval, but preserves the submission journal.
  renameSync(legacy, f.config);
  assert.match((await call(fresh, "submit", args)).error, /not approved/);
  f.approve();
  assert.equal((await call(fresh, "submit", args)).job, recovered.job);
  assert.equal(readFileSync(launches, "utf8"), "launch\n");
});
