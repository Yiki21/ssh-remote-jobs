import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createProject, projectConfig } from "./dist/core.js";

export const digest = (value) => createHash("sha256").update(value).digest("hex");

export function dataDirectory() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "remote-jobs");
}

export function readProject(cwd, expectedRoot) {
  const { root, config } = projectConfig(cwd);
  if (expectedRoot !== undefined && root !== expectedRoot)
    throw new Error("Project boundary changed; restart the MCP server in the intended project. No command was sent.");
  const bytes = readFileSync(config);
  const directory = join(dataDirectory(), "approvals");
  return {
    root, config, configText: bytes.toString("utf8"), configHash: digest(bytes),
    location: { directory, file: join(directory, `${digest(root)}.sha256`) },
  };
}

export function requireApproval({ configHash, location }) {
  let approved;
  try {
    approved = readFileSync(location.file, "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (approved !== configHash)
    throw new Error("Project configuration is not approved or has changed; no command was sent. Ask the user to review it and run `remote-jobs approve` in their terminal.");
}

export function projectEngine({ root, config, configText }) {
  return createProject(root, config, configText);
}
