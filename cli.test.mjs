import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { projectConfig } from "./dist/core.js";

const pkg = fileURLToPath(new URL(".", import.meta.url));
const cli = resolve(pkg, "ssh-remote-jobs.mjs");
const fixture = (t, hosts) => {
  mkdirSync(join(pkg, ".tmp"), { recursive: true });
  const dir = mkdtempSync(join(pkg, ".tmp/cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, "project");
  const bin = join(dir, "bin");
  const config = join(project, ".remote-jobs.json");
  const env = { ...process.env, XDG_CONFIG_HOME: join(dir, "config"), PATH: `${bin}:${process.env.PATH}` };
  mkdirSync(project);
  mkdirSync(bin);
  writeFileSync(config, JSON.stringify({ hosts: hosts ?? [{ name: "fake" }] }));
  const call = (args, cwd = project) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd, env, timeout: 10_000 });
  const json = (...args) => {
    const r = call(["--json", ...args]);
    assert.ok(r.stdout, r.stderr || String(r.error));
    return { ...JSON.parse(r.stdout), code: r.status, stderr: r.stderr };
  };
  const fake = (name, src) => writeFileSync(join(bin, name), src, { mode: 0o755 });
  const interactive = (command, input) => {
    const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
    return spawnSync("script", ["-qec", `${quote(process.execPath)} ${quote(cli)} ${command}`, "/dev/null"], {
      encoding: "utf8", cwd: project, env, input, timeout: 10_000,
    });
  };
  const approve = () => {
    const r = interactive("approve", "approve\n");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Approved/);
  };
  return { dir, project, config, env, call, json, fake, approve, interactive };
};

const scriptAvailable = spawnSync("script", ["--version"], { encoding: "utf8" }).stdout?.includes("util-linux");
const rsyncAvailable = spawnSync("rsync", ["--version"]).status === 0;

test("init validates before SSH, never clobbers config and only approves explicitly", { skip: !scriptAvailable }, (t) => {
  const f = fixture(t);
  const marker = join(f.dir, "contacted");
  f.fake("ssh", `#!/bin/bash\ntouch '${marker}'\nexit 1\n`);
  const init = (input) => f.interactive("init", input);
  const input = "build-server\n/data/project\n0-3\n";
  assert.match(init(input).stdout, /already exists/);
  assert.equal(JSON.parse(readFileSync(f.config)).hosts[0].name, "fake");
  rmSync(f.config);
  assert.match(f.call(["init"]).stderr, /interactive terminal/);
  assert.match(init("-bad\n/data/project\n\ny\n").stdout, /bad host name/);
  assert.equal(existsSync(marker), false);
  assert.match(init(input + "y\n").stdout, /check failed/);
  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(f.config), false);
  rmSync(marker);
  assert.match(init(input + "\n\n").stdout, /without approval/);
  assert.deepEqual(JSON.parse(readFileSync(f.config)), { hosts: [{ name: "build-server", root: "/data/project", cpus: "0-3" }] });
  assert.match(f.json("hosts").error, /not approved/);
  assert.equal(existsSync(marker), false);
  mkdirSync(join(f.project, ".pi"));
  const legacy = join(f.project, ".pi/remote.json");
  renameSync(f.config, legacy);
  assert.match(init(input).stdout, /already exists/);
  rmSync(legacy);
  f.fake("ssh", "#!/bin/bash\nexit 0\n");
  assert.match(init("build-server\n\n\ny\napprove\n").stdout, /Approved/);
  assert.deepEqual(JSON.parse(readFileSync(f.config)), { hosts: [{ name: "build-server", root: f.project }] });
  assert.equal(f.json("hosts").ok, true);
});

test("unapproved, unconfigured, noninteractive approval and invalid inputs do not touch a host", (t) => {
  const f = fixture(t);
  const contacted = join(f.dir, "contacted");
  f.fake("ssh", `#!/bin/bash\ntouch '${contacted}'\nexit 99\n`);
  assert.equal(f.call(["--help"]).status, 0);
  assert.match(f.json("submit", "--", "true").error, /not approved/);
  assert.match(f.call(["approve"]).stderr, /interactive terminal/);
  assert.match(f.json("submit", "true").error, /one quoted shell command/);
  assert.match(f.json("logs", "fake.0123456789", "--lines=-4").error, /between 1 and 2000/);
  assert.match(f.call(["hosts"], f.dir).stderr, /not configured/);
  const nested = join(f.project, "nested");
  mkdirSync(join(nested, ".pi"), { recursive: true });
  assert.match(f.call(["hosts"], nested).stderr, /not configured/);
  assert.equal(existsSync(contacted), false);
});

test("nearest config wins without crossing a nested project boundary", (t) => {
  const f = fixture(t);
  const nested = join(f.project, "nested");
  const subdir = join(nested, "src");
  mkdirSync(subdir, { recursive: true });
  assert.equal(projectConfig(subdir).config, f.config);
  writeFileSync(join(nested, ".git"), "gitdir: elsewhere");
  assert.throws(() => projectConfig(subdir), /not configured/);
  mkdirSync(join(nested, ".pi"));
  const legacy = join(nested, ".pi/remote.json");
  writeFileSync(legacy, "{}");
  assert.equal(projectConfig(subdir).config, legacy);
  const primary = join(nested, ".remote-jobs.json");
  writeFileSync(primary, "invalid");
  assert.equal(projectConfig(subdir).config, primary);
});

test("migrating an identical legacy config requires fresh approval", { skip: !scriptAvailable }, (t) => {
  const f = fixture(t, [{ name: "local", local: true }]);
  mkdirSync(join(f.project, ".pi"));
  const legacy = join(f.project, ".pi/remote.json");
  renameSync(f.config, legacy);
  const status = () => f.json("status", "local.0123456789");
  f.approve();
  assert.equal(status().state, "missing");
  writeFileSync(f.config, readFileSync(legacy));
  assert.match(status().error, /not approved/);
  f.approve();
  assert.equal(status().state, "missing");
  rmSync(f.config);
  assert.match(status().error, /not approved/);
});

test("config edits invalidate interactive approval before host access", { skip: !scriptAvailable }, (t) => {
  const f = fixture(t, [{ name: "local", local: true }]);
  f.approve();
  assert.equal(f.json("status", "local.0123456789").state, "missing");
  writeFileSync(f.config, `${readFileSync(f.config, "utf8")}\n`);
  assert.match(f.json("status", "local.0123456789").error, /has changed/);
});

test("fresh CLI processes resume jobs and fetch with real rsync, using isolated SSH and systemd stand-ins", {
  skip: !scriptAvailable || !rsyncAvailable,
}, async (t) => {
  const f = fixture(t);
  const remote = join(f.dir, "remote");
  writeFileSync(f.config, JSON.stringify({ hosts: [{ name: "fake", root: remote }], unit_prefix: "cli-fixture" }));
  f.env.FIXTURE_ROOT = f.dir;
  f.fake("ssh", `#!/bin/bash
while [[ "$1" == '-o' ]]; do shift 2; done
[[ "$1" == fake ]] || exit 66
shift
if [[ "$1" == 'bash -s' ]]; then exec bash -s; fi
exec "$@"
`);
  f.fake("systemd-run", `#!${process.execPath}
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const command = args.indexOf("/bin/bash");
const option = (name) => args.find((a) => a.startsWith(name + "=")).slice(name.length + 1);
const env = { ...process.env };
for (let i = 0; i < command; i++) if (args[i] === "-E") {
  const value = args[++i], eq = value.indexOf("=");
  env[value.slice(0, eq)] = value.slice(eq + 1);
}
const child = spawn(args[command], args.slice(command + 1), { cwd: option("--working-directory"), stdio: "ignore", detached: true, env });
writeFileSync(join(process.env.FIXTURE_ROOT, option("--unit") + ".pid"), String(child.pid));
child.unref();
if (process.env.FIXTURE_UNCERTAIN) process.exitCode = 1;
`);
  f.fake("systemctl", `#!/bin/bash
pid=$(cat "$FIXTURE_ROOT/$2.pid") || exit 3
case "$1" in
  is-active) kill -0 "$pid" 2>/dev/null && echo active ;;
  stop) kill -TERM -- "-$pid" ;;
  *) exit 3 ;;
esac
`);
  f.approve();
  assert.match(f.json("submit", "--sync", "../escape", "--", "true").error, /unsafe path/);
  mkdirSync(join(f.project, "inputs"));
  writeFileSync(join(f.project, "inputs/example"), "test-input");
  const submit = f.json("submit", "--host", "fake", "--sync", "inputs", "--",
    'for i in $(seq 1 100); do [ -f go ] && break; sleep 0.04; done; [ -f go ] && cat inputs/example > report && echo finished');
  assert.equal(submit.state, "submitted", JSON.stringify(submit));
  assert.match(submit.job, /^fake\.[0-9a-f]{10}$/);
  assert.match(submit.stderr, new RegExp(submit.job));
  assert.equal(f.json("status", submit.job).state, "running");
  assert.equal(f.json("fetch", submit.job, "report").ok, false);
  writeFileSync(join(remote, "go"), "");
  for (let i = 0; i < 60 && !existsSync(join(remote, ".work/remote-jobs", submit.job.split(".")[1], "rc")); i++)
    await delay(50);
  const done = f.json("status", submit.job);
  assert.equal(done.state, "exited");
  assert.equal(done.rc, 0);
  assert.match(f.json("logs", submit.job, "--lines", "10").text, /finished/);
  assert.equal(f.json("fetch", submit.job, "report").ok, true);
  assert.equal(readFileSync(join(f.project, "report"), "utf8"), "test-input");
  assert.equal(f.json("fetch", submit.job, "no-such-file").ok, false);

  f.env.FIXTURE_UNCERTAIN = "1";
  const uncertain = f.json("submit", "--host", "fake", "--", "sleep 4");
  delete f.env.FIXTURE_UNCERTAIN;
  assert.equal(uncertain.state, "unknown");
  assert.match(uncertain.text, /before retrying/);
  assert.equal(f.json("status", uncertain.job).state, "running");
  assert.equal(f.json("cancel", uncertain.job).state, "cancelled");
  assert.equal(f.json("status", uncertain.job).state, "cancelled");
});
