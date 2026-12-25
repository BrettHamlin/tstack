// Runs the driver tests, one `bun test <file>` process per file, with a hard wall-clock limit on each.
// `bun test --timeout` only sends SIGTERM to a blocked child, and a leftover child that holds the output
// pipe keeps the caller waiting, so either can hang a plain `bun test` for hours.
//
//   bun run test:driver [--affected [base]] [--list] [--jobs N] [--limit SECONDS] [--timeout MS] [file ...]
//
// --affected  only the files a change since the merge base (default origin/main) can reach
// --list      print the chosen files without running them
// --limit     wall-clock limit per file; --timeout is bun's own limit per test
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dir, "../../..");
const SKILL = "skills/full-send/";
const DRIVER = `${SKILL}driver/`;
const CONTRACT_TEST = `${DRIVER}t3_contract.test.ts`;
const RUNNER = `${SKILL}scripts/test-driver.ts`;

const scan = (pattern: string) => [...new Bun.Glob(DRIVER + pattern).scanSync(ROOT)].sort();
// The names `bun test <dir>` discovers.
const discover = () => scan("**/*{.,_}{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");

/** Driver sources a file imports, joins to DRIVER_DIR, or starts through scripts/fullsend. */
function reads(file: string, sources: ReadonlySet<string>): string[] {
  const text = readFileSync(join(ROOT, file), "utf8");
  const paths = [...text.matchAll(/["'`](\.{1,2}\/[^"'`\n]+|(?<=DRIVER_DIR, ["'`])[\w-]+\.ts)["'`]/gu)]
    .map((m) => (m[1]!.startsWith(".") ? join(dirname(file), m[1]!) : DRIVER + m[1]!))
    .flatMap((path) => [path, `${path}.ts`]);
  if (/["'`]fullsend["'`]/u.test(text)) paths.push(`${DRIVER}fullsend.ts`);
  return paths.filter((path) => sources.has(path));
}

function affected(base: string): { files: string[]; why: string } {
  const all = discover();
  const git = (...args: string[]) => {
    const out = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    return out.exitCode === 0 ? out.stdout.toString() : undefined;
  };
  const mergeBase = git("merge-base", base, "HEAD")?.trim();
  // The working tree against the merge base covers committed, staged and unstaged changes.
  const tracked = mergeBase && git("diff", "--name-only", "--no-renames", "-z", mergeBase);
  const staged = git("diff", "--name-only", "--no-renames", "-z", "--cached");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z");
  if (tracked === undefined || staged === undefined || untracked === undefined) {
    return { files: all, why: `all: cannot compare with ${base}` };
  }
  const changed = [...new Set(`${tracked}${staged}${untracked}`.split("\0").filter(Boolean))];

  const sources = new Set(scan("**/*.ts"));
  const edges = new Map([...sources].map((s) => [s, reads(s, sources)]));
  const reach = new Map(all.map((test) => {
    const seen = new Set([test]);
    for (const file of seen) for (const next of edges.get(file) ?? []) seen.add(next);
    return [test, seen] as const;
  }));
  const files = new Set<string>();
  for (const file of changed) {
    // No driver test reads these. The three skills named here are looked up beside full-send when present.
    if (/^(README\.md$|LICENSE$|\.github\/|tests\/)/u.test(file)) continue;
    if (/^skills\/(?!full-send\/|test-integrity\/|answer-key\/|correction-loop\/)[^/]+\//u.test(file)) continue;
    const hits = file === RUNNER ? [] : all.filter((test) => reach.get(test)!.has(file));
    if (hits.length === 0) return { files: all, why: `all: ${file} is not in any test's import graph` };
    for (const hit of hits) files.add(hit);
    // It scans the source of every top-level driver file.
    if (dirname(file) + "/" === DRIVER && all.includes(CONTRACT_TEST)) files.add(CONTRACT_TEST);
  }
  return { files: [...files].sort(), why: `${files.size} of ${all.length}, for ${changed.length} changed file(s)` };
}

/** SIGKILLs a test process's group, plus the groups of descendants that moved to their own. */
function killTree(leader: number): void {
  const ps = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,pgid="], { stdout: "pipe", timeout: 5_000 });
  const rows = ps.stdout.toString().trim().split("\n").map((row) => row.trim().split(/\s+/u).map(Number));
  const family = new Set([leader]);
  const groups = new Set([leader]);
  for (const parent of family) {
    for (const [pid, ppid, pgid] of rows) {
      if (ppid !== parent) continue;
      family.add(pid!);
      groups.add(pgid!);
    }
  }
  for (const group of groups) killGroup(group);
}

function killGroup(group: number): void {
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    // Already gone.
  }
}

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    affected: { type: "boolean" },
    list: { type: "boolean" },
    jobs: { type: "string", default: String(Math.max(1, Math.min(4, availableParallelism() >> 1))) },
    limit: { type: "string", default: "180" },
    timeout: { type: "string" },
  },
});
const jobs = Number(opts.jobs);
const limit = Number(opts.limit);
if (!(Number.isInteger(jobs) && jobs > 0 && limit > 0)) throw new Error("--jobs and --limit must be positive numbers");
if (opts.affected && positionals.length > 1) throw new Error("--affected takes one base, not files");

const chosen = opts.affected
  ? affected(positionals[0] ?? "origin/main")
  : positionals.length > 0
    ? { files: positionals, why: "named on the command line" }
    : { files: discover(), why: "all" };
const missing = chosen.files.filter((file) => !existsSync(resolve(ROOT, file)));
if (missing.length > 0) throw new Error(`no such test file: ${missing.join(", ")}`);
if (!opts.affected && chosen.files.length === 0) throw new Error(`no test files under ${DRIVER}`);
console.log(`test-driver: ${chosen.why}`);
if (opts.list || chosen.files.length === 0) {
  for (const file of chosen.files) console.log(file);
  process.exit(0);
}

const scratch = mkdtempSync(join(tmpdir(), "drv-"));
const running = new Set<number>();
const cleanup = () => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, () => {
    for (const pid of running) killTree(pid);
    try {
      cleanup();
    } finally {
      process.exit(code);
    }
  });
}

const started = Date.now();
const verdicts = new Map<string, string>();
let tests = 0;

async function runFile(file: string, index: number): Promise<void> {
  // Its own TMPDIR, and a log file rather than a pipe, which a leftover child could hold open.
  const dir = join(scratch, String(index));
  mkdirSync(dir);
  const log = join(scratch, `${index}.log`);
  const fd = openSync(log, "w");
  const begun = Date.now();
  const proc = Bun.spawn(
    [process.execPath, "test", ...(opts.timeout ? ["--timeout", opts.timeout] : []), resolve(ROOT, file)],
    { cwd: ROOT, env: { ...process.env, TMPDIR: dir }, stdio: ["ignore", fd, fd], detached: true },
  );
  closeSync(fd);
  running.add(proc.pid);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc.pid);
  }, limit * 1000);
  const code = await proc.exited;
  clearTimeout(timer);
  killGroup(proc.pid);
  running.delete(proc.pid);

  const output = Bun.stripANSI(readFileSync(log, "utf8"));
  const count = (kind: string) => Number([...output.matchAll(new RegExp(`^\\s*(\\d+) ${kind}$`, "gmu"))].at(-1)?.[1] ?? 0);
  const total = count("pass") + count("fail");
  tests += total;
  const verdict = timedOut ? `timed out after ${limit}s` : code !== 0 ? `failed (exit ${code})` : total === 0 ? "ran no tests" : "ok";
  verdicts.set(file, verdict);
  const seconds = ((Date.now() - begun) / 1000).toFixed(1);
  await Bun.write(Bun.stdout, `\n=== ${file}\n${output.trim()}\n=== ${file}: ${verdict} (${total} tests, ${seconds}s)\n`);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A process that left the group may still be writing there.
  }
}

const queue = [...chosen.files.entries()];
await Promise.all(Array.from({ length: jobs }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) await runFile(next[1], next[0]);
}));
cleanup();

const failures = chosen.files.filter((file) => verdicts.get(file) !== "ok");
const wall = ((Date.now() - started) / 1000).toFixed(1);
await Bun.write(Bun.stdout, [
  `\n${tests} tests, ${chosen.files.length} files, ${failures.length} failed, ${wall}s`,
  ...failures.map((file) => `FAILED ${file}: ${verdicts.get(file) ?? "did not run"}`),
  "",
].join("\n"));
process.exit(failures.length > 0 ? 1 : 0);
