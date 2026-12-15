---
name: remote-jobs
description: Use the remote-jobs MCP tools to submit and manage remote jobs when the user explicitly opts into remote execution.
---

# Remote jobs

Use this only when the user explicitly chooses remote execution. Never replace or automatically run a local shell command remotely. The plugin launches `npx -y ssh-remote-jobs` automatically; do not install or launch another server. MCP server name is `remote-jobs`.

Before any operation, confirm the trusted project has a configuration. At each level check `.remote-jobs.json` first, then legacy `.pi/remote.json`. Stop at the first match or `.git` or `.pi` boundary. Never create or alter configuration. Client approval and sandbox rules apply.

Prefer the structured MCP tools `submit`, `status`, `logs`, `cancel`, `fetch`, and `hosts`. Do not use a shell fallback by default; use one only if the user chooses it.

`npx ssh-remote-jobs init` or `npx ssh-remote-jobs approve` is interactive and is for the user to run manually from a trusted project. An agent must never run it or approve on the user's behalf.

Use structured MCP tools as follows:

- `hosts` — inspect configured hosts.
- `submit` — submit only the user's explicitly requested command. Every submission requires a `request_id` stable for that logical request; a random UUID is recommended. If the outcome is uncertain, repeat the original identical call with the same `request_id` to query/recover its result. Do not create a new request ID to retry the same logical submission. Sync mirrors and deletes remote contents, so only sync paths the user owns.
- `status` and `logs` — inspect a job and its output.
- `cancel` — cancel a job only when the user requests it.
- `fetch` — copy outputs into local paths. Fetch can overwrite local files; inspect destinations and get user direction before risking valuable existing data.

Report the job ID and outcome clearly. Do not infer permission to execute remotely from a request to run a command locally. Do not submit extra commands, sync extra paths, fetch into unrequested paths, or cancel jobs without the user's direction.
