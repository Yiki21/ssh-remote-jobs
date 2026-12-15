import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
export interface Details {
  action: string;
  host?: string;
  job?: string;
  state?: string;
  rc?: number;
  pinned?: string;
}

export interface CoreParams {
  action?: "run" | "submit" | "status" | "wait" | "log" | "stop" | "cancel" | "fetch" | "hosts";
  cmd?: string;
  sync?: string[];
  host?: string;
  wait_s?: number;
  failure_tail?: boolean;
  job?: string;
  lines?: number;
  grep?: string;
  fetch?: string[];
  paths?: string[];
}

interface CoreContext {
  sessionKey?: string;
  restorePin?: () => string | undefined;
  pinHost?: boolean;
  signal?: AbortSignal;
  onUpdate?: (text: string, details: Details) => void;
  onJobAssigned?: (job: string) => void;
}

export const MAX_WAIT_S = 290;
export const DEFAULT_WAIT_S = 240;

function truncateTail(content: string, limits: { maxBytes: number; maxLines: number }) {
  const lines = content === "" ? [] : content.replace(/\n$/, "").split("\n");
  if (lines.length <= limits.maxLines && Buffer.byteLength(content) <= limits.maxBytes)
    return { content, outputLines: lines.length, truncated: false };

  const kept: string[] = [];
  let remaining = limits.maxBytes;
  for (let i = lines.length - 1; i >= 0 && kept.length < limits.maxLines; i--) {
    if (kept.length) remaining--;
    const bytes = Buffer.from(lines[i]);
    if (bytes.length > remaining) {
      if (remaining > 0 && kept.every((line) => line.trim() === "")) {
        let start = bytes.length - remaining;
        while ((bytes[start] & 0xc0) === 0x80) start++;
        kept.push(bytes.subarray(start).toString());
      }
      break;
    }
    kept.push(lines[i]);
    remaining -= bytes.length;
  }
  return { content: kept.reverse().join("\n"), outputLines: kept.length, truncated: true };
}

/** Prefer the shared config at each level, without crossing a nested project boundary. */
export function projectConfig(cwd: string, configDir = ".pi"): { root: string; config: string } {
  // A broken symlink or inaccessible config must not silently select another project's hosts.
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  let root = realpathSync(cwd);
  for (;;) {
    const config = join(root, ".remote-jobs.json");
    if (present(config)) return { root, config };
    const dir = join(root, configDir);
    const legacy = join(dir, "remote.json");
    if (present(legacy)) return { root, config: legacy };
    const parent = dirname(root);
    if (present(dir) || present(join(root, ".git")) || parent === root)
      throw new Error(
        `Remote is not configured for ${cwd}. Create .remote-jobs.json in this project; no command was sent.`,
      );
    root = parent;
  }
}

export function createProject(ROOT: string, REGISTRY: string, configText?: string) {
  const readConfig = () => JSON.parse(configText ?? readFileSync(REGISTRY, "utf8"));
  const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
  const HEX_RE = /^[0-9a-f]{8,16}$/;
  const TAIL_LINES = 60;
  const MAX_OUTPUT_BYTES = 12 * 1024;
  const SSH_CONCURRENCY = 4;
  const PATH_ENV =
    "/root/.local/bin:/root/.local/share/pnpm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

  interface HostEntry {
    name: string;
    local?: boolean;
    reserve_gb?: number;
    drain?: boolean;
    root?: string;
    cpus?: string;
  }

  interface Placement {
    gb_per_core: number;
    min_free_gb: number;
    min_disk_gb: number;
    max_io_pressure: number;
  }

  interface Registry {
    hosts: HostEntry[];
    code_sync: { paths: string[]; exclude: string[]; max_size: string };
    placement: Placement;
  }

  function loadRegistry(): Registry {
    if (configText === undefined && !existsSync(REGISTRY))
      throw new Error(`host registry missing: ${REGISTRY}`);
    const raw = readConfig();
    if (!Array.isArray(raw?.hosts) || !raw.hosts.length)
      throw new Error(`hosts must be a nonempty array in ${REGISTRY}`);
    const hosts: HostEntry[] = raw.hosts;
    if (new Set(hosts.map((h) => h.name)).size !== hosts.length)
      throw new Error("duplicate host name");
    if (!/^\/[A-Za-z0-9._/-]+$/.test(ROOT))
      throw new Error(
        "project root must be an absolute path without spaces or shell metacharacters",
      );
    for (const h of hosts) {
      if (typeof h?.name !== "string" || !NAME_RE.test(h.name))
        throw new Error(`bad host name in ${REGISTRY}: ${JSON.stringify(h)}`);
      if (h.local !== undefined && typeof h.local !== "boolean")
        throw new Error("local must be boolean");
      if (h.drain !== undefined && typeof h.drain !== "boolean")
        throw new Error("drain must be boolean");
      if (
        h.reserve_gb !== undefined &&
        (!Number.isFinite(h.reserve_gb) || h.reserve_gb < 0)
      )
        throw new Error("invalid reserve_gb");
      if (h.cpus !== undefined && !/^[0-9,-]+$/.test(h.cpus))
        throw new Error(`bad cpus for ${h.name}`);
      if (h.root !== undefined && !/^\/[A-Za-z0-9._/-]+$/.test(h.root))
        throw new Error(`bad root for ${h.name}`);
    }
    unitPrefix();
    jobEnv();
    const cs = raw?.code_sync ?? {};
    if (
      cs.paths !== undefined &&
      (!Array.isArray(cs.paths) ||
        !cs.paths.every((p: unknown) => typeof p === "string"))
    )
      throw new Error("invalid code_sync.paths");
    if (
      cs.exclude !== undefined &&
      (!Array.isArray(cs.exclude) ||
        !cs.exclude.every((p: unknown) => typeof p === "string"))
    )
      throw new Error("invalid code_sync.exclude");
    const pl = raw?.placement ?? {};
    for (const k of [
      "gb_per_core",
      "min_free_gb",
      "min_disk_gb",
      "max_io_pressure",
    ])
      if (
        pl[k] !== undefined &&
        (!Number.isFinite(pl[k]) ||
          pl[k] < 0 ||
          (k === "gb_per_core" && pl[k] === 0) ||
          (k === "max_io_pressure" && pl[k] > 100))
      )
        throw new Error(`invalid placement.${k}`);
    return {
      hosts,
      placement: {
        gb_per_core: pl.gb_per_core ?? 2,
        min_free_gb: pl.min_free_gb ?? 4,
        min_disk_gb: pl.min_disk_gb ?? 50,
        max_io_pressure: pl.max_io_pressure ?? 20,
      },
      code_sync: {
        paths: Array.isArray(cs.paths) ? cs.paths : [],
        exclude: Array.isArray(cs.exclude) ? cs.exclude : [],
        max_size: typeof cs.max_size === "string" ? cs.max_size : "5M",
      },
    };
  }

  const rootOf = (h: HostEntry) => (h.local ? ROOT : (h.root ?? ROOT));
  const unitPrefix = () => {
    const value = readConfig().unit_prefix;
    if (value !== undefined && !/^[a-zA-Z][a-zA-Z0-9-]{0,40}$/.test(value))
      throw new Error("invalid unit_prefix");
    return (
      value ??
      `pi-rj-${createHash("sha256").update(ROOT).digest("hex").slice(0, 10)}`
    );
  };
  const jobEnv = () => {
    const env = readConfig().env ?? {};
    return Object.entries(env)
      .map(([k, v]) => {
        if (
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ||
          typeof v !== "string" ||
          /[\n\r]/.test(v)
        )
          throw new Error("invalid remote env");
        return `-E '${k}=${v.replaceAll("'", "'\\''")}'`;
      })
      .join(" ");
  };

  // ---------- process helpers ----------

  interface Proc {
    code: number;
    stdout: string;
    stderr: string;
  }

  function exec(
    cmd: string,
    args: string[],
    opts: {
      input?: string;
      timeoutMs: number;
      signal?: AbortSignal;
      cwd?: string;
    },
  ): Promise<Proc> {
    return new Promise((resolveP) => {
      if (opts.signal?.aborted) {
        resolveP({ code: 130, stdout: "", stderr: "[aborted]" });
        return;
      }
      const child = spawn(cmd, args, {
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      let done = false;
      const finish = (code: number, extra = "") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolveP({ code, stdout: out, stderr: err + extra });
      };
      const onAbort = () => {
        child.kill("SIGTERM");
        finish(130, "\n[aborted]");
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(
          124,
          `\n[timed out after ${Math.round(opts.timeoutMs / 1000)} s]`,
        );
      }, opts.timeoutMs);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (d) => {
        if (out.length < 4_000_000) out += d.toString();
      });
      child.stderr.on("data", (d) => {
        if (err.length < 200_000) err += d.toString();
      });
      child.on("error", (e) => finish(127, String(e)));
      child.on("close", (code) => finish(code ?? 1));
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input ?? "");
    });
  }

  const SSH_OPTS = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ];
  const NO_MUX = ["-o", "ControlMaster=no", "-o", "ControlPath=none"];
  const MUX_ERR =
    /Session open refused|mux_client|control socket|ControlSocket|master.*(refused|closed)/i;
  const CONN_ERR =
    /Connection (refused|reset|closed|timed out)|timed out|No route to host|Could not resolve|kex_exchange|Broken pipe|Network is unreachable/i;

  // Per-host limiter: the lane runner hosts many sessions in one process; keep ssh fan-in bounded.
  const slots = new Map<string, { busy: number; queue: Array<() => void> }>();
  async function withSlot<T>(host: string, fn: () => Promise<T>): Promise<T> {
    let s = slots.get(host);
    if (!s) {
      s = { busy: 0, queue: [] };
      slots.set(host, s);
    }
    const slot = s;
    if (slot.busy >= SSH_CONCURRENCY)
      await new Promise<void>((r) => slot.queue.push(r));
    slot.busy++;
    try {
      return await fn();
    } finally {
      slot.busy--;
      slot.queue.shift()?.();
    }
  }

  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          r();
        },
        { once: true },
      );
    });

  /** Run a bash script on a host (stdin), with mux fallback and one reconnect retry. */
  async function onHost(
    h: HostEntry,
    script: string,
    timeoutMs: number,
    signal?: AbortSignal,
    retryConn = true,
  ): Promise<Proc> {
    if (h.local)
      return exec("bash", ["-s"], { input: script, timeoutMs, signal });
    return withSlot(h.name, async () => {
      let r = await exec("ssh", [...SSH_OPTS, h.name, "bash -s"], {
        input: script,
        timeoutMs,
        signal,
      });
      if (
        r.code === 255 &&
        retryConn &&
        (MUX_ERR.test(r.stderr) || CONN_ERR.test(r.stderr)) &&
        !signal?.aborted
      ) {
        await sleep(1500, signal);
        r = await exec("ssh", [...SSH_OPTS, ...NO_MUX, h.name, "bash -s"], {
          input: script,
          timeoutMs,
          signal,
        });
      }
      return r;
    });
  }

  async function rsync(
    h: HostEntry,
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Proc> {
    return withSlot(h.name, async () => {
      const run = (extra: string[]) =>
        exec(
          "rsync",
          ["-s", "-e", ["ssh", ...SSH_OPTS, ...extra].join(" "), ...args],
          { cwd: ROOT, timeoutMs, signal },
        );
      let r = await run([]);
      if (
        r.code !== 0 &&
        (MUX_ERR.test(r.stderr) || CONN_ERR.test(r.stderr)) &&
        !signal?.aborted
      ) {
        await sleep(1500, signal);
        r = await run(NO_MUX);
      }
      return r;
    });
  }

  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const sshErr = (h: HostEntry, r: Proc) =>
    `${h.name}: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ") || `exit ${r.code}`}`;

  // ---------- host state ----------

  interface Probe {
    host: HostEntry;
    ok: boolean;
    avail_gb?: number;
    nproc?: number;
    load1?: number;
    cpuset?: number; // cores in the host's allowed set
    idle?: number; // idle cores in that set, sampled over 1 s
    io_psi?: number; // /proc/pressure/io "full avg60", percent
    mem_psi?: number; // /proc/pressure/memory "full avg60", percent
    jobs?: number;
    disk_gb?: number; // free space under the project root
    docker_disk_gb?: number; // free space under Docker's data root, when Docker answers
    error?: string;
  }

  // CPU idle is sampled from /proc/stat over 1 s, restricted to the cores jobs may use (`cpus`);
  // iowait is not idle: IO stalls are measured by PSI instead.
  const PROBE = (h: HostEntry) => `n=$(nproc --all); C='${h.cpus ?? ""}'
	if [ -z "$C" ]; then C=0-$((n-1)); fi
	echo AVAIL=$(awk '/MemAvailable/{print int($2/1048576)}' /proc/meminfo)
	echo NPROC=$n
	echo LOAD1=$(cut -d' ' -f1 /proc/loadavg)
	echo JOBS=$(systemctl list-units --no-legend --plain '${unitPrefix()}-*' 2>/dev/null | grep -c ' running ')
	echo DISK=$(df -BG --output=avail '${rootOf(h)}' 2>/dev/null | tail -1 | tr -dc 0-9)
	psi() { awk '/^full/ { split($3, a, "="); print a[2] }' "/proc/pressure/$1" 2>/dev/null; }
	echo IOPSI=$(psi io); echo MEMPSI=$(psi memory)
	d=$(timeout 5 docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)
	if [ -n "$d" ]; then v=$(df -BG --output=avail "$d" 2>/dev/null | tail -1 | tr -dc 0-9); if [ -n "$v" ]; then echo DDISK=$v; fi; fi
	s1=$(grep '^cpu[0-9]' /proc/stat); sleep 1; s2=$(grep '^cpu[0-9]' /proc/stat)
	printf '%s\\n--\\n%s\\n' "$s1" "$s2" | awk -v C="$C" '
	BEGIN { m = split(C, p, ","); for (i = 1; i <= m; i++) { if (split(p[i], r, "-") == 2) { for (k = r[1]; k <= r[2]; k++) want[k] = 1 } else want[p[i] + 0] = 1 } }
	/^--$/ { second = 1; next }
	{ id = substr($1, 4) + 0; if (!(id in want)) next
	  tot = 0; for (i = 2; i <= 9 && i <= NF; i++) tot += $i; idl = $5
	  if (second) { dt = tot - T[id]; if (dt > 0) free += (idl - I[id]) / dt; cnt++ } else { T[id] = tot; I[id] = idl } }
	END { printf "CPUSET=%d\\nIDLE=%.2f\\n", cnt, free }'
	`;

  async function probe(h: HostEntry, signal?: AbortSignal): Promise<Probe> {
    const r = await onHost(h, PROBE(h), 15_000, signal, false);
    if (r.code !== 0) return { host: h, ok: false, error: sshErr(h, r) };
    const kv = Object.fromEntries(
      r.stdout
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.split("=")[0], Number(l.split("=")[1])]),
    );
    return {
      host: h,
      ok: true,
      avail_gb: kv.AVAIL,
      nproc: kv.NPROC,
      load1: kv.LOAD1,
      cpuset: kv.CPUSET,
      idle: kv.IDLE,
      io_psi: kv.IOPSI,
      mem_psi: kv.MEMPSI,
      jobs: kv.JOBS,
      disk_gb: kv.DISK,
      docker_disk_gb: kv.DDISK,
    };
  }

  const diskFree = (p: Probe) =>
    Math.min(p.disk_gb ?? 0, p.docker_disk_gb ?? Number.POSITIVE_INFINITY);

  // Share of time not fully stalled on IO or memory (PSI "full avg60"; 1 when PSI is absent).
  const unstalled = (p: Probe) =>
    (1 - Math.min(p.io_psi ?? 0, 100) / 100) *
    (1 - Math.min(p.mem_psi ?? 0, 100) / 100);

  const memFree = (p: Probe) => (p.avail_gb ?? 0) - (p.host.reserve_gb ?? 0);

  // Free cores in the allowed set; a run queue beyond the host's cores (load1 > nproc) counts
  // against it in proportion to the set's share, so an oversubscribed host ranks below an idle one.
  function cpuFree(p: Probe): number {
    const n = p.nproc || 1;
    const set = p.cpuset || n;
    const over = Math.max(0, (p.load1 ?? 0) - n) * (set / n);
    return (p.idle ?? 0) - over;
  }

  // Capacity in core-equivalents: the scarcer of free cores and free memory / gb_per_core,
  // scaled down by IO and memory stalls (an oversubscribed host is pushed further down).
  function score(p: Probe, pl: Placement): number {
    const base = Math.min(cpuFree(p), memFree(p) / pl.gb_per_core);
    const f = unstalled(p);
    return base >= 0 ? base * f : base * (2 - f);
  }

  // Hosts under any floor (memory, disk, IO stall) still run work, but only after every healthy host.
  function rank(probes: Probe[], pl: Placement): Probe[] {
    const roomy = (p: Probe) =>
      memFree(p) >= pl.min_free_gb &&
      diskFree(p) >= pl.min_disk_gb &&
      (p.io_psi ?? 0) <= pl.max_io_pressure
        ? 1
        : 0;
    return [...probes].sort(
      (a, b) =>
        roomy(b) - roomy(a) ||
        score(b, pl) - score(a, pl) ||
        memFree(b) - memFree(a) ||
        (a.jobs ?? 0) - (b.jobs ?? 0),
    );
  }

  async function pickHost(
    reg: Registry,
    exclude: Set<string>,
    signal?: AbortSignal,
  ): Promise<Probe> {
    const cands = reg.hosts.filter((h) => !h.drain && !exclude.has(h.name));
    if (cands.length === 0)
      throw new Error(
        `no usable host in ${REGISTRY} (all drained or excluded)`,
      );
    const probes = await Promise.all(cands.map((h) => probe(h, signal)));
    const ok = probes.filter((p) => p.ok);
    if (ok.length === 0)
      throw new Error(
        `no reachable host: ${probes.map((p) => p.error).join("; ")}`,
      );
    return rank(ok, reg.placement)[0];
  }

  // Pinned host per session (in memory), reconstructed from the branch after a restart.
  const pins = new Map<string, string>();

  // ---------- paths ----------

  function checkRel(p: string, forSync: boolean): string {
    if (p.split("/").includes("..") || p.startsWith("-"))
      throw new Error(`unsafe path: ${p}`);
    const n = normalize(p.trim()).replace(/\/+$/, "");
    let existing = resolve(ROOT, n);
    while (!existsSync(existing) && existing !== ROOT)
      existing = dirname(existing);
    const real = realpathSync(existing);
    if (real !== ROOT && !real.startsWith(ROOT + "/"))
      throw new Error(`path escapes project through a symlink: ${p}`);
    if (
      !n ||
      n === "." ||
      n.startsWith("/") ||
      n.startsWith("..") ||
      n.includes("/../") ||
      n.startsWith("-") ||
      /[\s'"`$\\:]/.test(n)
    )
      throw new Error(
        `path must be relative to ${ROOT}, without spaces or '..': ${JSON.stringify(p)}`,
      );
    if (forSync && ["tasks", ".work", "docs", "scripts"].includes(n))
      throw new Error(
        `refusing to sync a whole top-level tree: ${n} (name the task dir, e.g. src/component)`,
      );
    if (forSync && !existsSync(`${ROOT}/${n}`))
      throw new Error(`sync path does not exist locally: ${ROOT}/${n}`);
    return n;
  }

  const lastCodeSync = new Map<string, number>();

  async function syncTo(
    h: HostEntry,
    reg: Registry,
    paths: string[],
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (h.local) return undefined;
    const root = rootOf(h);
    const mk = await onHost(
      h,
      `mkdir -p '${root}/.work/tmp' '${root}/.work/remote-jobs' '${root}/.work/controls' '${root}/.work/logs' '${root}/.work/jobs'`,
      30_000,
      signal,
    );
    if (mk.code !== 0) return sshErr(h, mk);
    if (
      reg.code_sync.paths.length &&
      Date.now() - (lastCodeSync.get(h.name) ?? 0) > 60_000
    ) {
      const codePaths = reg.code_sync.paths.map((p) => checkRel(p, false));
      const ex = reg.code_sync.exclude.flatMap((e) => ["--exclude", e]);
      const r = await rsync(
        h,
        [
          "-aR",
          `--max-size=${reg.code_sync.max_size}`,
          ...ex,
          ...codePaths,
          `${h.name}:${root}/`,
        ],
        600_000,
        signal,
      );
      if (r.code !== 0) return `code sync: ${sshErr(h, r)}`;
      lastCodeSync.set(h.name, Date.now());
    }
    if (paths.length) {
      const r = await rsync(
        h,
        ["-aR", "--delete", ...paths, `${h.name}:${root}/`],
        1_800_000,
        signal,
      );
      if (r.code !== 0) return `sync ${paths.join(" ")}: ${sshErr(h, r)}`;
    }
    return undefined;
  }

  // ---------- jobs ----------

  async function fetchBack(
    h: HostEntry,
    paths: string[] | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    if (h.local || !paths?.length) return "";
    const root = rootOf(h);
    const r = await rsync(
      h,
      [
        "-aR",
        "--ignore-missing-args",
        ...paths.map((p) => `${h.name}:${root}/./${p}`),
        `${ROOT}/`,
      ],
      1_800_000,
      signal,
    );
    return r.code === 0
      ? `fetched back to ${ROOT}: ${paths.join(" ")}`
      : `FETCH FAILED (${sshErr(h, r)}); retry with {action:"fetch", host:"${h.name}", paths:[...]}`;
  }

  const finished = (s: JobStatus) => s.state === "exited" || s.state === "lost" || s.state === "cancelled";

  function parseJob(
    job: string,
    reg: Registry,
  ): { host: HostEntry; hex: string } {
    const i = job.lastIndexOf(".");
    const name = job.slice(0, i);
    const hex = job.slice(i + 1);
    if (i < 1 || !HEX_RE.test(hex))
      throw new Error(`bad job id: ${job} (expected <host>.<hex>)`);
    const host = reg.hosts.find((h) => h.name === name);
    if (!host)
      throw new Error(
        `host ${name} of job ${job} is no longer in ${REGISTRY} (destroyed or removed); the job is gone`,
      );
    return { host, hex };
  }

  function startScript(
    h: HostEntry,
    hex: string,
    cmd: string,
    fetch: string[],
  ): string {
    const root = rootOf(h);
    return `set -eu
	R='${root}'; J="$R/.work/remote-jobs/${hex}"
	mkdir -p "$J" "$R/.work/tmp"
	printf %s '${b64(cmd)}' | base64 -d > "$J/cmd.sh"
	printf %s '${b64(fetch.join("\n"))}' | base64 -d > "$J/fetch"
	date +%s > "$J/start"
	n=$(nproc --all); C='${h.cpus ?? ""}'
	if [ -z "$C" ]; then C=0-$((n-1)); fi
	systemd-run --quiet --collect --unit="${unitPrefix()}-${hex}" -p Nice=10 -p AllowedCPUs="$C" --working-directory="$R" \\
			-E WORK="$R/.work" -E TMPDIR="$R/.work/tmp" ${jobEnv()} -E PATH='${PATH_ENV}' \\
			/bin/bash -c 'bash "$1/cmd.sh" > "$1/log" 2>&1; echo $? > "$1/rc.tmp"; mv "$1/rc.tmp" "$1/rc"' _ "$J"
	echo STARTED
	`;
  }

  function statusScript(h: HostEntry, hex: string, tail: number, failureOnly: boolean): string {
    return `J='${rootOf(h)}/.work/remote-jobs/${hex}'
	[ -d "$J" ] || { echo STATE=missing; exit 0; }
	now=$(date +%s); st=$(cat "$J/start" 2>/dev/null || echo "$now"); echo "ELAPSED=$((now-st))"
	if [ ! -f "$J/rc" ]; then
			a=$(systemctl is-active "${unitPrefix()}-${hex}" 2>/dev/null || true)
			case "$a" in active|activating|deactivating|reloading) echo STATE=running ;;
					*) if [ -f "$J/rc" ]; then :; elif [ -f "$J/cancelled" ]; then echo STATE=cancelled; else echo STATE=lost; echo "UNIT=$a"; fi ;; esac
	fi
	[ -f "$J/rc" ] && { echo STATE=exited; echo "RC=$(cat "$J/rc")"; }
	[ -s "$J/fetch" ] && echo "FETCH=$(base64 -w0 < "$J/fetch")"
	if [ ${tail} -gt 0 ]${failureOnly ? ' && [ -f "$J/rc" ] && [ "$(cat "$J/rc")" != 0 ]' : ""}; then echo ---TAIL---; tail -n ${tail} "$J/log" 2>/dev/null | cut -c1-400; fi
	exit 0
	`;
  }

  interface JobStatus {
    state: "running" | "exited" | "cancelled" | "lost" | "missing" | "unreachable";
    rc?: number;
    elapsed?: number;
    tail: string;
    error?: string;
    fetch?: string[];
  }

  async function jobStatus(
    h: HostEntry,
    hex: string,
    tail: number,
    signal?: AbortSignal,
    failureOnly = false,
  ): Promise<JobStatus> {
    const r = await onHost(h, statusScript(h, hex, tail, failureOnly), 30_000, signal);
    if (r.code !== 0)
      return { state: "unreachable", tail: "", error: sshErr(h, r) };
    const [head, ...rest] = r.stdout.split("---TAIL---\n");
    const kv = Object.fromEntries(
      head
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    return {
      state: (kv.STATE as JobStatus["state"]) ?? "lost",
      rc: kv.RC !== undefined ? Number(kv.RC) : undefined,
      elapsed: kv.ELAPSED !== undefined ? Number(kv.ELAPSED) : undefined,
      tail: rest.join("---TAIL---\n"),
      fetch: kv.FETCH
        ? Buffer.from(kv.FETCH, "base64")
            .toString("utf8")
            .split("\n")
            .filter(Boolean)
        : undefined,
    };
  }

  async function waitJob(
    h: HostEntry,
    hex: string,
    waitS: number,
    signal?: AbortSignal,
    onTick?: (s: JobStatus) => void,
    failureOnly = false,
  ): Promise<JobStatus> {
    const deadline =
      Date.now() + Math.min(Math.max(waitS, 0), MAX_WAIT_S) * 1000;
    let delay = 1000;
    let misses = 0;
    for (;;) {
      const s = await jobStatus(h, hex, 0, signal);
      if (s.state === "unreachable") misses++;
      else misses = 0;
      const final =
        finished(s) ||
        s.state === "missing" ||
        misses >= 3;
      if (final || Date.now() >= deadline || signal?.aborted) {
        const full = await jobStatus(h, hex, failureOnly ? 20 : TAIL_LINES, signal, failureOnly);
        return full.state === "unreachable" ? s : full;
      }
      onTick?.(s);
      await sleep(Math.min(delay, Math.max(deadline - Date.now(), 0)), signal);
      delay = Math.min(delay * 1.5, 15_000);
    }
  }

  const fmtDur = (s?: number) =>
    s === undefined
      ? "?"
      : s < 90
        ? `${s}s`
        : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;

  function render(
    job: string,
    h: HostEntry,
    s: JobStatus,
    note?: string,
    fetched?: string,
    includePiHint = true,
  ): string {
    const lines: string[] = [];
    if (note) lines.push(note);
    const head = `job ${job} on ${h.name}: `;
    switch (s.state) {
      case "exited":
        lines.push(`${head}exited ${s.rc} after ${fmtDur(s.elapsed)}`);
        break;
      case "running":
        lines.push(
          `${head}still running after ${fmtDur(s.elapsed)}${includePiHint ? ` -> call remote({action:"wait", job:"${job}"})` : ""}`,
        );
        break;
      case "cancelled":
        lines.push(`${head}cancelled after ${fmtDur(s.elapsed)}`);
        break;
      case "lost":
        lines.push(
          `${head}LOST (unit ended without an exit code: host rebooted or unit killed) after ${fmtDur(s.elapsed)}${includePiHint ? "; rerun it" : ""}`,
        );
        break;
      case "missing":
        lines.push(
          `${head}MISSING (no job dir; host was replaced or cleaned)${includePiHint ? "; rerun it" : ""}`,
        );
        break;
      case "unreachable":
        lines.push(
          `${head}host UNREACHABLE (${s.error})${includePiHint ? "; if the host was destroyed, rerun the command (a new host is picked)" : ""}`,
        );
        break;
    }
    if (fetched) lines.push(fetched);
    if (s.tail.trim())
      lines.push(
        `--- last ${TAIL_LINES} lines of ${rootOf(h)}/.work/remote-jobs/${job.split(".").pop()}/log ---`,
        s.tail.trimEnd(),
      );
    return clip(lines.join("\n"));
  }

  function clip(text: string): string {
    const t = truncateTail(text, { maxBytes: MAX_OUTPUT_BYTES, maxLines: 400 });
    return t.truncated
      ? `[output clipped to the last ${t.outputLines} lines; use action "log"]\n${t.content}`
      : t.content;
  }

  // ---------- tool ----------

  const result = (text: string, details: Details, isError = false) => ({
    text,
    details: { ...details, project: ROOT },
    isError,
  });

  return {
    validate: () => { loadRegistry(); },
    async execute(params: CoreParams, ctx: CoreContext = {}) {
      const action = params.action ?? "run";
      const reg = loadRegistry();
      const key = ctx.sessionKey ?? "default";
      const { signal, onUpdate } = ctx;
      const pinnedHost = () => ctx.pinHost === false ? undefined : (pins.get(key) ?? ctx.restorePin?.());

      if (action === "hosts") {
        const probes = await Promise.all(
          reg.hosts.map((h) => probe(h, signal)),
        );
        const pinned = pinnedHost();
        const rows = probes.map((p) => {
          const flags = [
            p.host.local ? "local" : "",
            p.host.drain ? "DRAINED" : "",
            p.host.name === pinned ? "pinned here" : "",
          ]
            .filter(Boolean)
            .join(",");
          return p.ok
            ? `${p.host.name}: up  free ${p.avail_gb} GB (reserve ${p.host.reserve_gb ?? 0})  ${p.nproc} cores  load ${p.load1}  idle ${(p.idle ?? 0).toFixed(1)}/${p.cpuset} allowed cores  io-stall ${p.io_psi ?? 0}%  mem-stall ${p.mem_psi ?? 0}%  score ${score(p, reg.placement).toFixed(1)}  ${p.jobs} jobs  disk ${p.disk_gb} GB free${p.docker_disk_gb !== undefined && p.docker_disk_gb !== p.disk_gb ? ` (docker ${p.docker_disk_gb} GB)` : ""} ${flags}`
            : `${p.host.name}: DOWN ${p.error} ${flags}`;
        });
        return result(rows.join("\n"), { action, pinned });
      }

      if (action === "run" || action === "submit") {
        const cmd = params.cmd?.trim();
        if (!cmd) throw new Error(`${action} needs a command`);
        const sync = (params.sync ?? []).map((p) => checkRel(p, true));
        const back = (params.fetch ?? []).map((p) => checkRel(p, false));
        let note: string | undefined;
        let h: HostEntry | undefined;
        const want =
          params.host && params.host !== "auto" ? params.host : undefined;
        const tried = new Set<string>();
        if (want) {
          h = reg.hosts.find((x) => x.name === want);
          if (!h)
            throw new Error(
              `host ${want} is not in ${REGISTRY}; hosts: ${reg.hosts.map((x) => x.name).join(", ")}`,
            );
        } else {
          const pinned = pinnedHost();
          const ph = reg.hosts.find((x) => x.name === pinned);
          if (pinned && (!ph || ph.drain)) {
            note = `NOTE: pinned host ${pinned} is ${ph ? "drained" : "no longer in the registry"}; moved to another host. Images and files built there are not available: rebuild them.`;
            tried.add(pinned);
          } else if (ph) h = ph;
        }
        for (let attempt = 0; attempt < 3; attempt++) {
          if (!h) h = (await pickHost(reg, tried, signal)).host;
          if (!want && ctx.pinHost !== false) pins.set(key, h.name);
          const pinned = want
            ? (pinnedHost())
            : h.name;
          const err = await syncTo(h, reg, sync, signal);
          if (err && !want && CONN_ERR.test(err) && attempt < 2) {
            note = `NOTE: host ${h.name} is unreachable (${err}); moved to another host. Images and files built there are not available: rebuild them.`;
            tried.add(h.name);
            h = undefined;
            continue;
          }
          if (err)
            return result(
              `sync failed: ${err}`,
              { action, host: h.name, pinned },
              true,
            );
          const hex = randomBytes(5).toString("hex");
          const job = `${h.name}.${hex}`;
          ctx.onJobAssigned?.(job);
          const st = await onHost(
            h,
            startScript(h, hex, cmd, back),
            60_000,
            signal,
            false,
          );
          if (st.code !== 0 || !st.stdout.includes("STARTED")) {
            return result(
              `Submission outcome unknown for ${job}: ${sshErr(h, st)}. Inspect ${action === "submit" ? `with remote-jobs status ${job}` : `{action:"wait", job:"${job}"}`} before retrying; the remote job may be running.`,
              { action, host: h.name, job, pinned, state: "unknown" },
              true,
            );
          }
          const host = h;
          if (action === "submit")
            return result(
              [note, `job ${job} submitted to ${host.name}`].filter(Boolean).join("\n"),
              { action, host: host.name, job, state: "submitted" },
            );
          const update = (text: string, state: string) =>
            onUpdate?.(text, { action, host: host.name, job, state, pinned });
          update(`job ${job} started on ${host.name}`, "running");
          const s = await waitJob(
            host,
            hex,
            params.wait_s ?? DEFAULT_WAIT_S,
            signal,
            (x) => update(`job ${job} on ${host.name}: running ${fmtDur(x.elapsed)}`, x.state),
          );
          const got = finished(s) ? await fetchBack(host, s.fetch, signal) : "";
          return result(
            render(job, host, s, note, got),
            { action, host: host.name, job, state: s.state, rc: s.rc, pinned },
            s.state === "exited" ? s.rc !== 0 : s.state !== "running",
          );
        }
        throw new Error("no reachable host after 3 attempts");
      }

      if (action === "status" || action === "wait" || action === "stop" || action === "cancel" || action === "log") {
        const job = params.job;
        if (!job) throw new Error(`${action} needs job`);
        const { host, hex } = parseJob(job, reg);
        const pinned = pinnedHost();
        if (action === "status" || action === "cancel") {
          const failureTail = action === "status" && params.failure_tail === true;
          let s = failureTail && params.wait_s
            ? await waitJob(host, hex, params.wait_s, signal, undefined, true)
            : await jobStatus(host, hex, failureTail ? 20 : 0, signal, failureTail);
          if (action === "cancel" && s.state === "running") {
            const J = `${rootOf(host)}/.work/remote-jobs/${hex}`;
            const stopped = await onHost(host,
              `systemctl stop '${unitPrefix()}-${hex}' && touch '${J}/cancelled'`,
              120_000, signal,
            );
            s = await jobStatus(host, hex, 0, signal);
            if (stopped.code !== 0 && !["exited", "cancelled"].includes(s.state))
              return result(`cancel failed: ${sshErr(host, stopped)}`, { action, host: host.name, job, state: s.state }, true);
          }
          const note = action === "cancel" && s.state === "cancelled"
            ? "Stopped the unit only; Docker containers it started may still be running."
            : undefined;
          return result(
            render(job, host, s, note, undefined, false),
            { action, host: host.name, job, state: s.state, rc: s.rc, ...(failureTail && s.tail ? { log_tail: s.tail.trimEnd() } : {}) },
            s.state === "unreachable" || s.state === "missing" ||
              (action === "cancel" && !["exited", "cancelled"].includes(s.state)),
          );
        }
        if (action === "wait") {
          const s = await waitJob(
            host,
            hex,
            params.wait_s ?? DEFAULT_WAIT_S,
            signal,
            (x) => onUpdate?.(`job ${params.job}: running ${fmtDur(x.elapsed)}`, {
              action, host: host.name, job: params.job, state: x.state, pinned,
            }),
          );
          const got = finished(s) ? await fetchBack(host, s.fetch, signal) : "";
          return result(
            render(job, host, s, undefined, got),
            {
              action,
              host: host.name,
              job: params.job,
              state: s.state,
              rc: s.rc,
              pinned,
            },
            s.state === "exited" ? s.rc !== 0 : s.state !== "running",
          );
        }
        if (action === "stop") {
          const r = await onHost(
            host,
            `systemctl stop '${unitPrefix()}-${hex}' 2>&1 || true`,
            120_000,
            signal,
          );
          if (r.code !== 0)
            return result(
              `stop failed: ${sshErr(host, r)}`,
              { action, host: host.name, job: params.job, pinned },
              true,
            );
          const s = await jobStatus(host, hex, 20, signal);
          if (s.state === "lost") ((s.state = "exited"), (s.rc = s.rc ?? 143));
          return result(
            `${render(job, host, s)}\nStopped the unit. Containers the job started with docker run keep running: remove yours with docker rm -f <name>.`,
            {
              action,
              host: host.name,
              job: params.job,
              state: s.state,
              pinned,
            },
          );
        }
        const n = Math.min(Math.max(Math.floor(params.lines ?? 200), 1), 2000);
        const J = `${rootOf(host)}/.work/remote-jobs/${hex}`;
        const filter = params.grep
          ? `printf %s '${b64(params.grep)}' | base64 -d > "$J/.grep"; grep -n -E -f "$J/.grep" "$J/log"`
          : `cat "$J/log"`;
        const r = await onHost(
          host,
          `J='${J}'; [ -f "$J/log" ] || { echo "(no log at $J/log)"; exit 0; }\n{ ${filter}; } | tail -n ${n} | cut -c1-1000\necho "--- $(wc -l < "$J/log") lines total in $J/log"\n`,
          60_000,
          signal,
        );
        if (r.code !== 0)
          return result(
            `log failed: ${sshErr(host, r)}`,
            { action, host: host.name, job: params.job, pinned },
            true,
          );
        const t = truncateTail(r.stdout, {
          maxBytes: 48 * 1024,
          maxLines: 2000,
        });
        return result(
          t.truncated
            ? `[clipped to last ${t.outputLines} lines]\n${t.content}`
            : t.content,
          { action, host: host.name, job: params.job, pinned },
        );
      }

      if (action === "fetch") {
        const paths = (params.paths ?? []).map((p) => checkRel(p, false));
        if (!paths.length) throw new Error("fetch needs paths");
        const jobHost = params.job ? parseJob(params.job, reg) : undefined;
        const name = jobHost?.host.name ??
          (params.host && params.host !== "auto" ? params.host : pinnedHost());
        const h = reg.hosts.find((x) => x.name === name);
        if (!h)
          throw new Error(
            `no host to fetch from (pinned: ${name ?? "none"}); pass host`,
          );
        const details = { action, host: h.name, job: params.job, pinned: name };
        if (jobHost) {
          const s = await jobStatus(h, jobHost.hex, 0, signal);
          if (!finished(s))
            return result(`cannot fetch from job ${params.job} in state ${s.state}`, { ...details, state: s.state }, true);
        }
        if (h.local) {
          const missing = jobHost ? paths.filter((path) => !existsSync(resolve(ROOT, path))) : [];
          return missing.length
            ? result(`not found: ${missing.join(", ")}`, details, true)
            : result(`${h.name} is this machine; the paths are already local under ${ROOT}`, details);
        }
        const root = rootOf(h);
        const r = await rsync(
          h,
          [
            "-aR",
            ...(jobHost ? [] : ["--ignore-missing-args"]),
            ...paths.map((p) => `${h.name}:${root}/./${p}`),
            `${ROOT}/`,
          ],
          1_800_000,
          signal,
        );
        if (r.code !== 0)
          return result(`fetch failed: ${sshErr(h, r)}`, details, true);
        return result(
          `fetched from ${h.name}: ${paths.map((p) => `${ROOT}/${p}`).join(", ")}`,
          details,
        );
      }

      throw new Error(`unknown action ${action}`);
    },
  };
}
