import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import type { AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

import {
  createProject,
  projectConfig as findProjectConfig,
  MAX_WAIT_S,
  DEFAULT_WAIT_S,
  type Details,
} from "./core.ts";

export const projectConfig = (cwd: string) => findProjectConfig(cwd, CONFIG_DIR_NAME);

const DESCRIPTION = `Run commands on a host configured in this project's .remote-jobs.json (legacy: .pi/remote.json). Commands use the remote project root as cwd, WORK=<root>/.work and TMPDIR=$WORK/tmp. Local file tools stay local.
	run (default): {cmd, sync?, fetch?, host?, wait_s?}. Sync named project-relative paths before running; sync directories are mirrored with --delete. Configured code_sync paths are also copied. Fetch named paths back on completion. Jobs run as systemd units with no tool-imposed lifetime; a call waits up to 240 seconds by default, 290 max. Use wait with the returned job id to continue.
	wait: {job, wait_s?}; log: {job, lines?, grep?}; stop: {job} stops the unit, not Docker containers it started; fetch: {paths, host?}; hosts: show configured hosts and available resources.
	Auto-selects a reachable host and pins it per project and session; explicit host applies only to that call. If the pinned host disappears before a new job starts, another host is selected; rebuild artifacts there. A lost connection after submission is an unknown outcome: inspect the returned job before retrying. Requires Linux hosts with bash, Python, rsync and systemd. Unconfigured projects fail before contacting any host.`;

const Params = Type.Object({
  action: Type.Optional(
    StringEnum(["run", "wait", "log", "stop", "fetch", "hosts"] as const, {
      description: "default run",
    }),
  ),
  cmd: Type.Optional(
    Type.String({
      description:
        "bash command executed in the configured remote project root",
    }),
  ),
  sync: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "project-relative paths to mirror to the host before run, e.g. src/component",
    }),
  ),
  host: Type.Optional(
    Type.String({
      description: "host name from the registry, or auto (default)",
    }),
  ),
  wait_s: Type.Optional(
    Type.Number({
      description: `seconds to wait (default ${DEFAULT_WAIT_S}, max ${MAX_WAIT_S})`,
    }),
  ),
  job: Type.Optional(
    Type.String({ description: "job id <host>.<hex> for wait/log/stop" }),
  ),
  lines: Type.Optional(
    Type.Number({
      description: "log: number of lines (default 200, max 2000)",
    }),
  ),
  grep: Type.Optional(
    Type.String({ description: "log: extended regex filter" }),
  ),
  fetch: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "run: project-relative paths copied back here when the job ends, e.g. .work/jobs/oracle-<slug>",
    }),
  ),
  paths: Type.Optional(
    Type.Array(Type.String(), {
      description: "action fetch: project-relative paths on the host",
    }),
  ),
});

function pinnedFromBranch(ctx: ExtensionToolContext, root: string): string | undefined {
    try {
      const branch = ctx.sessionManager.getBranch();
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        const m =
          entry.type === "message"
            ? (entry.message as {
                role: string;
                toolName?: string;
                details?: { project?: string; pinned?: string };
              })
            : undefined;
        if (
          m?.role === "toolResult" &&
          m?.toolName === "remote" &&
          m?.details?.project === root &&
          m?.details?.pinned
        )
          return m.details.pinned;
      }
    } catch {}
    return undefined;
  }

function sessionKey(ctx: ExtensionToolContext): string {
    try {
      return (
        ctx.sessionManager.getSessionId() ||
        ctx.sessionManager.getSessionFile() ||
        "default"
      );
    } catch {
      return "default";
    }
  }

export default function (pi: ExtensionAPI) {
  const projects = new Map<string, ReturnType<typeof createProject>>();
  pi.registerTool({
    name: "remote",
    label: "Remote",
    description: DESCRIPTION,
    promptSnippet: "Run builds, gates and docker work on a build host; no hand-written ssh",
    parameters: Params,
    async execute(
      _id: string,
      params: Static<typeof Params>,
      signal: AbortSignal | undefined,
      update: AgentToolUpdateCallback<Details> | undefined,
      ctx: ExtensionToolContext,
    ) {
      if (!ctx.isProjectTrusted())
        throw new Error("Trust this project before using its remote configuration.");
      const { root, config } = projectConfig(ctx.cwd);
      let project = projects.get(config);
      if (!project) {
        project = createProject(root, config);
        projects.set(config, project);
      }
      const result = await project.execute(params, {
        signal,
        sessionKey: sessionKey(ctx),
        restorePin: () => pinnedFromBranch(ctx, root),
        onUpdate: update && ((text, details) => update({
          content: [{ type: "text", text }],
          details,
        })),
      });
      return {
        content: [{ type: "text", text: result.text }],
        details: result.details,
        isError: result.isError,
      };
    },
  });
}
