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
  // Keep legacy approvals and submission fingerprints compatible. A migration
  // requires fresh approval even when the config bytes are identical.
  const configHash = digest(bytes);
  const approvalHash = config === join(root, ".pi/remote.json") ? configHash : digest(`${config}\0${configHash}`);
  const directory = join(dataDirectory(), "approvals");
  return {
    root, config, configText: bytes.toString("utf8"), configHash, approvalHash,
    location: { directory, file: join(directory, `${digest(root)}.sha256`) },
  };
}

export function requireApproval({ approvalHash, location }) {
  let approved;
  try {
    approved = readFileSync(location.file, "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (approved !== approvalHash)
    throw new Error("Project configuration is not approved or has changed; no command was sent. Ask the user to review it and run `npx ssh-remote-jobs approve` in their terminal.");
}

export function projectEngine({ root, config, configText }) {
  return createProject(root, config, configText);
}
