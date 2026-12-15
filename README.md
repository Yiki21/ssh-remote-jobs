# SSH Remote Jobs

Run builds, tests, and other long jobs on a Linux host over SSH. Jobs run under systemd and keep running if you disconnect or close your agent. Use the job ID to check progress, read logs, or copy results back.

## Quick start

You'll need Node.js 22+, `ssh`, `rsync`, and a [Linux build host](#configure-the-remote-host) you can reach by SSH. No repository clone or global npm install is required.

**1. From your local project root**, run this yourself in a terminal:

```sh
npx ssh-remote-jobs init
```

Enter the SSH alias (for example `build-server`), remote working directory, and optional CPU set. The optional SSH check verifies that the remote tools are on `PATH`; it doesn't launch a job. Review the generated `.remote-jobs.json` and type `approve` for MCP or CLI. Pi users can press Enter to skip approval. Already have a config? `init` won't overwrite it. Use `npx ssh-remote-jobs approve` for MCP or CLI instead.

**2. Choose one integration:**

```sh
# Claude Code
claude mcp add remote-jobs -- npx -y ssh-remote-jobs

# Codex CLI
codex mcp add remote-jobs -- npx -y ssh-remote-jobs

# Pi (native extension, no MCP needed)
pi install npm:ssh-remote-jobs
```

For other clients, see [stdio MCP configuration](#mcp-server). For scripts, use the [CLI](#cli). To pin a release, replace `ssh-remote-jobs` in the `npx` command with `ssh-remote-jobs@0.3.0`.

**3. Open a new session in the project** and ask: “Use Remote Jobs to list hosts, run `hostname && pwd` on `build-server`, and show me the output.” Substitute your own alias. No source files are copied by default.

## Configure the remote host

All three integrations read **`.remote-jobs.json` in the project you want to run**. The client runs locally and connects over SSH. You don't install Pi, an MCP server, or this package on the build host.

### 1. Set up SSH on your local machine

You need `ssh` and `rsync` locally. The remote host needs Linux with systemd, Bash, GNU coreutils, `rsync`, and your build tools. The SSH account must be able to write to the remote project directory and start **system** services with `systemd-run` without an interactive prompt. Jobs don't use `systemd-run --user`.

Add an alias to `~/.ssh/config`, substituting your host, account, and key:

```sshconfig
Host build-server
    HostName build.example.com
    User builder
    IdentityFile ~/.ssh/id_ed25519
```

Connect once to verify the host key, then check that SSH works without prompting:

```sh
ssh build-server 'hostname'
ssh -o BatchMode=yes build-server 'command -v bash rsync systemd-run systemctl'
```

### 2. Map your local project to a remote directory

Use `npx ssh-remote-jobs init`, or write the configuration manually. For a **local** checkout at `/home/alex/my-project`, create `/home/alex/my-project/.remote-jobs.json` with these contents:

```json
{
  "hosts": [
    { "name": "build-server", "root": "/data/my-project" }
  ]
}
```

- `name` is the SSH alias above, not `user@host`. Put the user, port, and key in your SSH config.
- `root` is the **remote** working directory. Use a dedicated path per project. If omitted, it defaults to the local project's absolute path. Both roots must be absolute paths without spaces or shell metacharacters.
- **No source files are copied by default.** The host can start with an empty writable directory for the first test. For a real build, prepare a checkout there or [sync the required files](#sync-and-fetch).

Only use trusted projects and hosts. Jobs can run arbitrary shell commands with the privileges of the remote system service. Sync and fetch can overwrite files.

### Existing projects and config lookup

Remote Jobs searches upward from the project or working directory. At each level it checks `.remote-jobs.json` first, then the legacy `.pi/remote.json`. The nearest match wins. An invalid file is an error, not a reason to try another config. The search stops at a Git repository boundary (`.git`) or a `.pi` directory, even if neither config exists there. There is no global fallback.

**Migrating from Pi:** existing `.pi/remote.json` files still work. To migrate, move that file to `.remote-jobs.json` at the project root without changing its contents. If both files exist, review them before merging. For MCP and CLI, run `npx ssh-remote-jobs approve` again even if only the path changed. Upgrade older Pi extensions before removing the legacy file.

## MCP server

With no arguments, `npx -y ssh-remote-jobs` starts a **local stdio server**. Use the [quick start](#quick-start) commands for Claude Code or Codex CLI, or add this to a client that uses `mcpServers`:

```json
{
  "mcpServers": {
    "remote-jobs": {
      "command": "npx",
      "args": ["-y", "ssh-remote-jobs"]
    }
  }
}
```

Start the client in the intended project. If it launches servers elsewhere, set `args` to `["-y", "ssh-remote-jobs", "--project", "/home/alex/my-project"]`. Use the absolute **local** project directory, not the remote `root`. Only use a fixed path in a registration dedicated to that project. These instructions are for local clients, not Codex Cloud.

The server binds to one project at startup. Without `--project`, it uses an absolute `CLAUDE_PROJECT_DIR` if provided, otherwise the server's startup directory. Restart the server when switching projects or if you created the config after startup.

### Approval and connectivity

After editing the config or moving a project, run these commands yourself from the local project root:

```sh
npx ssh-remote-jobs approve
npx ssh-remote-jobs hosts
```

Review the configuration before typing `approve`. Approval is tied to the canonical project root, config path, and exact file contents. MCP tools cannot approve a project. Client permissions still apply. Look for `build-server: up` in the host list.

### Optional Claude Code or Codex CLI plugin

The plugins add an agent skill and start the same server via `npx`. Install a plugin **instead of** direct MCP registration, not alongside it.

Use the absolute path to the **Remote Jobs repository** as the marketplace. Run only the pair for your client:

```sh
# Claude Code
claude plugin marketplace add /absolute/path/to/ssh-remote-jobs
claude plugin install remote-jobs@remote-jobs

# Codex CLI
codex plugin marketplace add /absolute/path/to/ssh-remote-jobs
codex plugin add remote-jobs@remote-jobs
```

Open a new session in **your project** and check `/mcp`. Do not also register the server manually.

### Verify a job

Ask the agent:

> Use Remote Jobs to list hosts, then submit `hostname && pwd` on `build-server`. Check status until it exits and show me the job ID, exit code, and logs. Don't sync or fetch any files.

Expect `rc: 0` and a log containing the remote hostname and `/data/my-project`. If the host is up but launch fails, check the account's systemd permissions and write access to `root`. If only the client fails, check that it has the same `PATH`, `SSH_AUTH_SOCK` (if using an SSH agent), and `XDG_CONFIG_HOME` as your terminal.

### MCP tools

| Tool | Inputs and behavior |
| --- | --- |
| `hosts` | No arguments. Lists configured hosts and current capacity. |
| `submit` | `cmd`, a fresh `request_id` (use a UUID), optional `host` and `sync` paths. Returns after sync and launch, not job completion. |
| `status` | `job`, optional `wait_s` (0–15). An `exited` job has `rc`; nonzero exits include `log_tail` when available. Does not fetch files. |
| `logs` | `job`, optional `lines` (1–2000). Reads the end of the log. |
| `cancel` | `job`. Stops the systemd unit, not Docker containers it started. |
| `fetch` | `job` and `paths`. Copies selected outputs from the completed job's host. |

**If `submit` times out, repeat the same `request_id` and identical arguments.** If you have a job ID, check `status` instead of submitting again. A replay returns the recorded result or assignment without launching another job.

The server records the request locally before assigning a job ID and saves that ID before contacting systemd. A `pending` replay means there's no recorded job ID yet. If the original server stopped before assignment, the job won't resume automatically. Only use a new ID after verifying the original request is no longer in flight. Keep the `submissions` journal to retain deduplication across clients. It sits alongside `approvals` under `$XDG_CONFIG_HOME/remote-jobs` (default `~/.config/remote-jobs`).

## Native Pi extension

Install the native extension once:

```sh
pi install npm:ssh-remote-jobs
```

If migrating from `pi-remote-jobs`, remove the old extension first (`pi remove npm:pi-remote-jobs`) so only one package registers `remote`. The old npm package remains available for legacy setups.

Open Pi in your project and trust the project after reviewing its configuration. Run `/reload` in an existing session. Pi uses its own project trust check, **not** `npx ssh-remote-jobs approve`. Local file tools stay local.

Ask Pi to list hosts and run `hostname && pwd` with `remote`. These are agent tool calls, not shell commands:

```js
remote({action: "hosts"})
remote({host: "build-server", cmd: "hostname && pwd"})
```

For a longer job, Pi can sync inputs and fetch results in the same call. This example assumes `scripts/check.sh` and `src/component` exist locally:

```js
remote({cmd: 'bash scripts/check.sh > "$WORK/report.txt"', sync: ["scripts/check.sh", "src/component"], fetch: [".work/report.txt"]})
```

A call waits 240 seconds by default (290 maximum). The job itself has no tool-imposed time limit. If it is still running or the submission outcome is unknown, use the returned job ID rather than resubmitting:

```js
remote({action: "wait", job: "build-server.0123456789"})
remote({action: "log", job: "build-server.0123456789", lines: 100})
```

Pi pins an automatically selected host per project and session. An explicit `host` affects only that call. If the pinned host disappears, Pi selects another for new work. Host config changes take effect without a reload.

## CLI

Use `npx ssh-remote-jobs hosts` or substitute any command below after `npx ssh-remote-jobs`. For frequent use, install globally:

```sh
npm install -g ssh-remote-jobs
```

This also provides `remote-jobs-mcp` for clients that don't use `npx`. Run `remote-jobs init` or [approve an existing config](#approval-and-connectivity) first. No MCP client is required.

```sh
remote-jobs hosts
remote-jobs submit --host build-server -- 'hostname | tee "$WORK/hostname.txt"'
# Replace this example ID with the one printed by submit.
remote-jobs --json status build-server.0123456789
remote-jobs logs build-server.0123456789 --lines 80
# After the job exits:
remote-jobs fetch build-server.0123456789 .work/hostname.txt
# To stop a running job: remote-jobs cancel build-server.0123456789
```

`submit` prints the job ID to stderr before launch and returns without waiting for completion. If interrupted, check that ID before retrying. `--json` writes the result to stdout. For `status`, the job's `rc` is distinct from the CLI exit code.

## Sync and fetch

Commands run in the remote `root` with `WORK=<root>/.work`, `TMPDIR=$WORK/tmp`, and a predefined `PATH`. Paths for transfers are relative to the project root, so a file written to `$WORK/report.txt` is fetched as `.work/report.txt`.

- **Per-job inputs:** use `sync: ["src/component"]` in MCP or Pi, or `--sync src/component` in the CLI. Directories are mirrored with `rsync --delete`: remote-only files inside them can be deleted. Only sync paths you own.
- **Shared inputs:** add `code_sync` to `.remote-jobs.json` for files used across jobs. Unlike per-job `sync`, this does not delete remote-only files. A running engine refreshes these paths at most once per minute per host.
- **Outputs:** `fetch` can overwrite local files. A job ID identifies the host, not a snapshot of its filesystem. Use unique output paths for concurrent jobs sharing a remote root.

For example, to keep a local `scripts/` directory available on the build host:

```json
{
  "hosts": [
    { "name": "build-server", "root": "/data/my-project", "cpus": "0-11" }
  ],
  "code_sync": { "paths": ["scripts/"], "exclude": ["__pycache__/"], "max_size": "5M" }
}
```

Remember to reapprove changes for MCP and the CLI.

## Host selection and optional settings

Add more entries to `hosts` with unique SSH aliases. Without an explicit host or a Pi session pin, Remote Jobs ranks reachable, non-drained hosts by available capacity. `hosts` shows load, idle cores, IO and memory stalls, free disk, and the score.

| Host field | Effect |
| --- | --- |
| `cpus` | Restrict jobs to a CPU set such as `"0-11"`. Defaults to all CPUs. |
| `reserve_gb` | Subtract this much memory from available capacity when ranking hosts. |
| `drain: true` | Exclude the host from new automatic placements. |
| `local: true` | Run on the client machine using the local project root. Still requires systemd. |

The optional top-level `placement` object tunes ranking. Capacity is the smaller of available CPU cores and free memory divided by `gb_per_core` (default 2), adjusted for run queue load and IO and memory stalls. Ties favor more free memory, then fewer running jobs.

Hosts rank behind healthy hosts if free memory after reserves falls below `min_free_gb` (4), free space under the project or Docker data root falls below `min_disk_gb` (50), or IO pressure exceeds `max_io_pressure` (20%, PSI full avg60). These are preferences, not hard limits.

The top-level `env` object sets non-secret job environment variables. Never put credentials there. `unit_prefix` defaults to a value derived from the local project root. Leave it unchanged while jobs are running.

## Verification

`npm test` builds the core and checks CLI and MCP approval, tool discovery, job lifecycle, and recovery of a lost submission response without duplicate launch. CLI integration fixtures require util-linux `script` and `rsync`; they use real rsync with isolated stand-ins for SSH and systemd, never a real remote host.

Run the isolated configuration checks with Pi's installed loader:

```sh
node selftest.mjs /absolute/path/to/pi-coding-agent
```

These checks make no model requests and send no SSH commands.
