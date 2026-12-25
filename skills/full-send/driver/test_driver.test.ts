import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const RUNNER = join(import.meta.dir, "..", "scripts", "test-driver.ts");

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a file blocked in a synchronous child is killed at the limit with its child, and a file that ran nothing fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "test-driver-"));
  try {
    const pidFile = join(dir, "pid");
    // The child ignores SIGTERM, which is all bun's own --timeout sends it.
    const script = `trap "" TERM; echo about to hang; sleep 300 & echo $! > ${pidFile}; wait`;
    const files = {
      "hang.test.ts": `import { test } from "bun:test";\ntest("hangs", () => { Bun.spawnSync(["sh", "-c", ${JSON.stringify(script)}], { stdio: ["ignore", "inherit", "inherit"] }); }, 100);\n`,
      "empty.test.ts": "process.exit(0);\n",
      "good.test.ts": `import { test } from "bun:test";\ntest("passes", () => {});\n`,
    };
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    const proc = Bun.spawn(
      [process.execPath, RUNNER, "--limit", "8", "--jobs", "3", ...Object.keys(files).map((name) => join(dir, name))],
      { stdout: "pipe", stderr: "pipe" },
    );
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(1);
    expect(output).toContain("about to hang");
    const lines = output.replaceAll(`${dir}/`, "").replace(/\d+\.\ds\b/gu, "Ns").trimEnd().split("\n");
    expect(lines.filter((line) => /^=== .*: /u.test(line)).sort()).toEqual([
      "=== empty.test.ts: ran no tests (0 tests, Ns)",
      "=== good.test.ts: ok (1 tests, Ns)",
      "=== hang.test.ts: timed out after 8s (0 tests, Ns)",
    ]);
    expect(lines.slice(lines.indexOf("1 tests, 3 files, 2 failed, Ns"))).toEqual([
      "1 tests, 3 files, 2 failed, Ns",
      "FAILED hang.test.ts: timed out after 8s",
      "FAILED empty.test.ts: ran no tests",
    ]);
    const pid = Number(readFileSync(pidFile, "utf8"));
    for (let i = 0; i < 100 && isAlive(pid); i += 1) await Bun.sleep(50);
    expect(isAlive(pid)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("--affected follows imports from committed, staged, unstaged and untracked changes, and runs all when unsure", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "test-driver-repo-")));
  const git = (...args: string[]) =>
    expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo }).exitCode).toBe(0);
  const write = (path: string, body: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), body);
  };
  const driver = (name: string) => `skills/full-send/driver/${name}`;
  const chosen = () => {
    const out = Bun.spawnSync([process.execPath, "skills/full-send/scripts/test-driver.ts", "--affected", "base", "--list"], { cwd: repo });
    expect(out.exitCode).toBe(0);
    return out.stdout.toString().trim().split("\n").slice(1).map((file) => file.replace(driver(""), "").replace(".test.ts", ""));
  };
  try {
    for (const name of ["a", "b", "c", "d"]) {
      write(driver(`${name}.ts`), "export const x = 1;\n");
      write(driver(`${name}_mid.ts`), `export * from "./${name}.ts";\n`);
      write(driver(`${name}.test.ts`), `import "./${name}_mid.ts";\n`);
    }
    write(driver("cli.test.ts"), `const bin = join(dir, "..", "scripts", "fullsend");\n`);
    write(driver("fullsend.ts"), `import "./d.ts";\n`);
    write(driver("lock.json"), "{}\n");
    write("skills/council/SKILL.md", "x\n");
    mkdirSync(join(repo, "skills/full-send/scripts"), { recursive: true });
    copyFileSync(RUNNER, join(repo, "skills/full-send/scripts/test-driver.ts"));
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("branch", "base");
    expect(chosen()).toEqual([]);

    write("skills/council/SKILL.md", "changed\n");
    write(driver("a.ts"), "export const x = 2;\n");
    git("commit", "-qam", "committed");
    expect(chosen()).toEqual(["a"]);
    write(driver("b.ts"), "export const x = 2;\n");
    git("add", "-A");
    expect(chosen()).toEqual(["a", "b"]);
    write(driver("d.ts"), "export const x = 2;\n");
    expect(chosen()).toEqual(["a", "b", "cli", "d"]);
    write(driver("new.test.ts"), `import "./c.ts";\n`);
    expect(chosen()).toEqual(["a", "b", "cli", "d", "new"]);

    write(driver("lock.json"), "[]\n");
    expect(chosen()).toEqual(["a", "b", "c", "cli", "d", "new"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}, 60_000);
