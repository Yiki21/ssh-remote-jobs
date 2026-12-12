# Remote Jobs

This plugin starts the `remote-jobs-mcp` local stdio server automatically in Claude Code and Codex CLI. It exposes `hosts`, `submit`, `status`, `logs`, `cancel`, and `fetch`, with a Skill that explains when to use them and how to retry safely.

Build and install the npm package first so `remote-jobs` and `remote-jobs-mcp` are both on the client's `PATH`. See the [project README](https://github.com/Yiki21/pi-remote-jobs#try-the-claude-code-and-codex-plugins-locally) for setup. Add the repository's marketplace, then install `remote-jobs@remote-jobs` using `claude plugin install` or `codex plugin add`. Start the client in the intended project; the server does not accept project paths from tool calls.

Remote execution is opt-in. Review the project's `.pi/remote.json` and run `remote-jobs approve` in your terminal. The agent cannot approve it through MCP. A manual MCP registration with `remote-jobs-mcp --project /absolute/path/to/project` is an alternative for clients without plugin support, not a second installation step.
