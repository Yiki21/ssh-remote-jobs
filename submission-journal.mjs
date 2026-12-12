import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDirectory, digest } from "./project-access.mjs";

function read(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

// Always publish a complete record. A hard link is an atomic, no-clobber claim
// even if several MCP processes call submit for the same key concurrently.
function write(directory, file, value, exclusive = false) {
  const staging = mkdtempSync(join(directory, ".record-"));
  try {
    const draft = join(staging, "record");
    writeFileSync(draft, JSON.stringify(value), { mode: 0o600, flush: true });
    if (exclusive) linkSync(draft, file);
    else renameSync(draft, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function claimSubmission(access, requestId, params) {
  const directory = join(dataDirectory(), "submissions", digest(access.root));
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const base = join(directory, digest(requestId));
  const claimFile = `${base}.claim.json`;
  const jobFile = `${base}.job.json`;
  const resultFile = `${base}.result.json`;
  const requestHash = digest(JSON.stringify(params));
  const claim = { requestHash, configHash: access.configHash };
  let owner = false;
  try {
    write(directory, claimFile, claim, true);
    owner = true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const existing = read(claimFile);
    if (!existing || existing.requestHash !== requestHash)
      throw new Error("request_id is already in use for a different submission. Use the original arguments to recover it.");
    if (existing.configHash !== claim.configHash)
      throw new Error("Configuration changed since this request was recorded. This request will not be replayed; use its known job ID or verify the original outcome before submitting a new request.");
  }
  return {
    owner,
    job: () => read(jobFile)?.job,
    result: () => read(resultFile),
    recordJob: (job) => write(directory, jobFile, { job }),
    recordResult: (result) => write(directory, resultFile, result),
  };
}
