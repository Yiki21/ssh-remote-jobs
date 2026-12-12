# Remote Jobs

Submit builds and other long-running tasks over SSH, then use the job ID to check status, read logs, or copy artifacts back. Jobs run under systemd and outlive the client. Pi has a native tool; the Claude Code and Codex plugins start the same local stdio MCP server and expose six structured tools. The CLI also works independently.

## Try the Claude Code and Codex plugins locally

Use Node.js 22 or later. In a checkout of this version, build and install the CLI and MCP executables once:

```sh
npm install
mkdir -p .tmp
npm pack --pack-destination .tmp
npm install --global ./.tmp/pi-remote-jobs-0.3.0.tgz
```

Add the checkout as a marketplace and install the plugin in either or both clients. Substitute its absolute path:

```sh
# Claude Code
claude plugin marketplace add /absolute/path/to/pi-remote-jobs
claude plugin install remote-jobs@remote-jobs

# Codex CLI
codex plugin marketplace add /absolute/path/to/pi-remote-jobs
codex plugin add remote-jobs@remote-jobs
```

Configure the project's hosts as shown below, then run `remote-jobs approve` **yourself in a terminal**. Approval is for the exact `.pi/remote.json` contents and canonical project root (`$XDG_CONFIG_HOME/remote-jobs/approvals`, or `~/.config/remote-jobs/approvals`). Config changes require reapproval. Open a new client session in that project, with `remote-jobs-mcp` on the client's `PATH`. Check `/mcp` and ask the agent to use Remote Jobs explicitly. The plugin starts the server automatically; do not also register it manually. This setup is for local clients, not Codex Cloud.

### MCP tools

| Tool | What it does |
| --- | --- |
| `hosts` | Show the approved project's execution hosts and available capacity. |
| `submit` | Submit `cmd` with a unique `request_id`, optionally `host` and project-relative `sync` paths. Waits for sync and launch, not job completion. |
| `status` | Check `job`, optionally waiting briefly (`wait_s: 0–15`). Nonzero exits have `rc` and a short `log_tail` when available. No automatic fetch. |
| `logs` | Read the log tail for `job`. |
| `cancel` | Stop the job's systemd unit. |
| `fetch` | Fetch specified `paths` from the completed job's host; can overwrite local files. |

If a submit times out or disconnects, **repeat the same `request_id` and arguments**. The server records the request locally before launch and records the assigned job ID before contacting systemd. Replaying a request never starts another job, even in another client process sharing the same user config. If an ID was assigned, check `status`. If a replay remains `pending` after the original server has stopped, no launch was attempted before assignment; the request will not be resumed automatically. Use a new request only after verifying the original isn't still in flight. Keep the local submission journal (`remote-jobs/submissions` in the same user config directory) to retain deduplication.

The server binds to one project, using the Claude project directory when provided, otherwise its startup directory. For a manual registration in another MCP client, launch `remote-jobs-mcp --project /absolute/path/to/project` over stdio. Project approval allows commands to run with your local SSH credentials; it is separate from client tool approvals. Only approve projects and hosts you trust.

### Terminal CLI

For manual use or debugging:

```sh
remote-jobs hosts
remote-jobs submit --sync src/component -- 'mkdir -p "$WORK/reports"; bash scripts/check.sh > "$WORK/reports/check.txt"'
remote-jobs --json status build-server.0123456789
remote-jobs logs build-server.0123456789 --lines 80
remote-jobs fetch build-server.0123456789 .work/reports/check.txt
# To stop a running job: remote-jobs cancel build-server.0123456789
```

`submit` waits for host selection, optional sync, and launch, **not** for the job to finish. It writes the assigned job ID to stderr before launching. If the terminal call is interrupted or reports an unknown outcome, check that ID before retrying. Subsequent commands work in a fresh process or another client in the same project. `--json` puts the result on stdout; for `status`, an `exited` result includes the job's own `rc` (different from the CLI exit code). Use a unique output path for each job if jobs run concurrently: `fetch JOB PATH...` chooses the host using the job ID but reads from the shared remote project directory.

## Pi native plugin

Install once for your Pi user:

```sh
pi install npm:pi-remote-jobs
```

Run `/reload` in existing Pi sessions. New sessions load it automatically. The package registers one tool, `remote`.
File tools remain local. Linux execution hosts need SSH key authentication, bash, rsync, GNU coreutils and systemd.
The SSH user must be allowed to create system services. The plugin does not install software or alter sshd.

## Configure a project

Create `.pi/remote.json` in a trusted project:

```json
{
  "hosts": [
    { "name": "build-server", "root": "/data/my-project", "cpus": "0-11" }
  ],
  "code_sync": { "paths": ["scripts/"], "exclude": ["__pycache__/"], "max_size": "5M" }
}
```

Host names are aliases in `~/.ssh/config`. `root` defaults to the local project root, so use distinct remote roots
for distinct projects. `local: true` runs on the Pi machine and always uses the local project root.
`reserve_gb` subtracts from available memory when selecting a host. `drain: true` excludes a host from new automatic
placements. CPU affinity defaults to all host CPUs; set `cpus` for reserved cores.

The optional `placement` object tunes host selection: `gb_per_core` (default 2) converts free memory into
core-equivalents. A host ranks after every healthy host when its free memory after `reserve_gb` is below
`min_free_gb` (default 4), when free space under the project root or Docker's data root is below `min_disk_gb`
(default 50), or when its IO stall (`/proc/pressure/io` "full avg60", percent) exceeds `max_io_pressure` (default 20).

The nearest parent `.pi` directory defines the project boundary. A nested project without `remote.json` fails
without contacting a host. Configuration is read on every call; adding or draining hosts needs no Pi reload
(but the CLI requires reapproval). There is no global server fallback. Environment variables do not override project selection.

The optional `env` object adds non-secret environment variables to jobs. Never put credentials there.
`unit_prefix` normally derives from the local project root; leave it unchanged while jobs are running.
The default job environment includes `WORK=<remote-root>/.work`, `TMPDIR=$WORK/tmp` and a tool PATH.
Remote root paths currently must be absolute and contain no spaces or shell metacharacters.

## Pi agent usage

```js
remote({cmd: "python3 scripts/check.py", sync: ["src/component"], fetch: [".work/report.json"]})
remote({action: "wait", job: "build-server.0123456789"})
remote({action: "log", job: "build-server.0123456789", lines: 100})
remote({action: "hosts"})
```

The tool chooses a reachable host with the most spare capacity, then pins it per project and session. Capacity is
the smaller of free cores and free memory / `gb_per_core`, multiplied by the share of time the host is not fully
stalled on IO or memory (PSI "full avg60" of `/proc/pressure/io` and `/proc/pressure/memory`). Free cores are the
idle cores of the allowed `cpus` set (iowait is not idle), sampled from `/proc/stat` over one second, minus the share
of any run queue beyond the host's cores (1-minute load average above `nproc`). Ties go to more free memory, then
fewer running jobs. `remote({action: "hosts"})` shows load, idle cores, IO and memory stall, disk and the score.
An explicit `host` affects only that call. A disappeared pinned host is replaced for new submissions.
Jobs keep running after a connection drops or Pi exits. A call waits up to 290 seconds; the job has no tool-imposed
time limit. Resume with `wait`. An unknown submission outcome returns its job id; inspect it before resubmitting.

Paths in `sync` and `fetch` are relative to the local project root. Sync directories are mirrored with `--delete`;
fetch overwrites matching local files. Only name paths you own. Configured code directories are refreshed at most
once per minute. Nothing is synced by default. Use `stop` only for your own jobs; Docker containers started by the
job must be removed separately.

Host preparation and project-specific build rules belong to the project's own scripts and docs.
This package does not change subagent concurrency or model caching.

## Verification

`npm test` builds the core and checks CLI and MCP approval, tool discovery, job lifecycle, and recovery of a lost submission response without duplicate launch. CLI integration fixtures require util-linux `script` and `rsync`; they use real rsync with isolated stand-ins for SSH and systemd, never a real remote host.

Run the isolated configuration checks with Pi's installed loader:

```sh
node selftest.mjs /absolute/path/to/pi-coding-agent
```

These checks make no model requests and send no SSH commands. Execution and file transfer were also exercised
against a configured Linux build host and from a real background subagent.
