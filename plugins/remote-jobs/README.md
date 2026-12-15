# Remote Jobs

This plugin starts the `npx -y ssh-remote-jobs` local stdio server automatically in Claude Code and Codex CLI. It exposes `hosts`, `submit`, `status`, `logs`, `cancel`, and `fetch`, with a Skill that explains when to use them and how to retry safely.

Use Node.js 22+ with `npx` on the client’s `PATH`. No global install is needed. See the [project README](https://github.com/Yiki21/ssh-remote-jobs#mcp-server) for setup. Add the repository's marketplace, then install `remote-jobs@remote-jobs` using `claude plugin install` or `codex plugin add`. Start the client in the intended project; the server does not accept project paths from tool calls.

Remote execution is opt-in. Review the project's `.remote-jobs.json` (legacy: `.pi/remote.json`) and run `npx ssh-remote-jobs init` (or `npx ssh-remote-jobs approve` for an existing config) in your terminal. The agent cannot approve it through MCP. A manual MCP registration with `npx -y ssh-remote-jobs --project /absolute/path/to/project` is an alternative for clients without plugin support, not a second installation step.
