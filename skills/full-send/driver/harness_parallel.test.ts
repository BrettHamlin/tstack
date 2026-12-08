import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendJournalEvent, parseJournalFile, replayJournal } from "./journal.ts";
import { buildRunReportFromState, formatRunReportMarkdown } from "./report.ts";
import { noContractKeyOut, withPipelineScenario } from "./test_helpers/pipeline_scenario.ts";

let tmpDir = "";
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "harness-parallel-"));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

const contractKeyOut = {
  status: "contract",
  oracle_command: null,
  rules: ["R-01"],
  reason: "Deterministic output contract.",
  grade_mode: "oracle-grade",
  entry_point: {
    kind: "function",
    name: "answer",
    signature: "answer(k: int) -> int",
    input_schema: "JSON object with integer k",
    output_schema: "integer 42",
  },
  base_runner: null,
  public_fixtures: [{ layer: "core", rule: "R-01", input_json: '{"k": 3}' }],
};

const harnessOut = {
  harness: "provided",
  command: "sh \"$HARNESS_DIR/h.sh\"",
  // Reads stdin first: the harness must get EOF on stdin, as it did under spawnSync, not hang until the run timeout.
  files: [{ path: "h.sh", content: "cat >/dev/null\nprintf '{\"seed\":1,\"step\":0,\"op\":\"read\",\"obs\":{\"v\":\"%s\"}}\\n' \"$(cat app.ts)\"\n" }],
  allowed: [],
  reason: "Reads the answer export.",
};

test("the harness lane runs beside the key lane, is drained before a key-lane stop, and is not redone on resume", async () => {
  await withPipelineScenario(tmpDir, "harness-parallel", { fakeT3: { waitDelayMs: 150 } }, async (s) => {
    let keyWritersDisagree = true;
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      if (msg.includes("## Review a differential harness's allowed-change list")) return { allowed: [], reason: "Agreed." };
      const title = String(args.title ?? "");
      if (title.includes("key-arbiter")) {
        return { ruling: "ambiguous", grade_mode: null, entry_point: null, rules: [], public_fixtures: [], base_runner: null, reason: "Unclear." };
      }
      return keyWritersDisagree && title.includes("key-writer-a") ? contractKeyOut : noContractKeyOut();
    });
    const init = s.initRun({ requestBytes: Buffer.from("Return 42 from app.ts answer export.\n", "utf8") });
    const journalPath = init.runPaths.journalPath;
    const isHarnessCid = (cid: string) => cid.includes(":key:harness:");
    const harnessLaunches = () => s.fake.launchedThreads.filter((t) => t.title.includes("-harness-")).length;

    const stopped = await s.run({ differentialHarness: true });
    expect(stopped.runStopped?.stopReason).toBe("key_spec_ambiguous");

    // Overlap: the harness writer started before either key writer finished.
    const entries = parseJournalFile(journalPath).entries;
    const cidOf = (e: (typeof entries)[number]) => String((e.payload as { clientRequestId?: unknown }).clientRequestId ?? e.transitionId);
    const harnessStart = entries.find((e) => e.type === "checker_started" && isHarnessCid(cidOf(e)));
    const firstKeyDone = entries.find((e) => e.type === "checker_completed" && !isHarnessCid(cidOf(e)) && cidOf(e).includes(":key:"));
    expect(harnessStart).toBeDefined();
    expect(firstKeyDone).toBeDefined();
    expect(harnessStart!.seq).toBeLessThan(firstKeyDone!.seq);

    // Drained: the harness lane decided before the stop, and none of its checkers is left running.
    const stopSeq = stopped.runStopped!.stoppedSeq;
    expect(parseJournalFile(journalPath).entries.find((e) => e.seq === stopSeq)!.payload).not.toHaveProperty("pendingHarnessCheckers");
    expect(entries.find((e) => e.type === "harness_decided")!.seq).toBeLessThan(stopSeq);
    const harnessCheckers = Object.values(stopped.checkers).filter((c) => isHarnessCid(c.clientRequestId));
    expect(harnessCheckers.map((c) => c.status).sort()).toEqual(["completed", "completed"]);
    const launchedBeforeResume = harnessLaunches();
    expect(launchedBeforeResume).toBe(2);

    // Resume: harness_decided now precedes the new key_stage_decided, and no harness checker is launched again.
    appendJournalEvent(journalPath, {
      runId: init.runId,
      type: "stop_resumed",
      stage: "key",
      transitionId: `${init.runId}:stop-resumed:${stopSeq}`,
      payload: { stopSeq, stopReason: "key_spec_ambiguous", answer: "No contract: docs-level change." },
    });
    keyWritersDisagree = false;
    await expect(
      s.run({ differentialHarness: true, onCheckpoint: (cp) => { if (cp === "after_stage:key") throw new Error("halt after key"); } }),
    ).rejects.toThrow("halt after key");
    const resumed = replayJournal(journalPath);
    expect(resumed.state.completedStages).toContain("key");
    const after = resumed.entries;
    const lastHarnessDecided = after.filter((e) => e.type === "harness_decided");
    const lastKeyDecided = after.filter((e) => e.type === "key_stage_decided").at(-1)!;
    expect(lastHarnessDecided).toHaveLength(1);
    expect(lastHarnessDecided[0]!.seq).toBeLessThan(lastKeyDecided.seq);
    expect(harnessLaunches()).toBe(launchedBeforeResume);
  });

  // Thrown key error while harness checker is also stalled on approval: pendingHarnessCheckers must be
  // collected, preserved through journal replay, and surfaced in the stop report.
  await withPipelineScenario(tmpDir, "harness-parallel-thrown-stop", {}, async (s) => {
    s.fake.setOutputHandler((args) => {
      const msg = String(args.message ?? "");
      if (msg.includes("## Differential harness (hidden from the builder)")) return harnessOut;
      return noContractKeyOut();
    });
    s.fake.injectFault("t3_thread_wait", {
      kind: "stalled_on_approval",
      pendingRequestCount: 1,
      remaining: 10,
      match: (_args, thread) =>
        Boolean(
          thread?.clientRequestId?.includes(":key:key_writer_a:") ||
            thread?.clientRequestId?.includes(":key:harness:write:"),
        ),
    });
    const init = s.initRun({ requestBytes: Buffer.from("Simultaneous key + harness approval stall.\n", "utf8") });
    const stopped = await s.run({ differentialHarness: true });
    const expectedHarnessCid = `fullsend:${init.runId}:key:harness:write:${s.baseSha}`;
    expect(stopped.status).toBe("stopped");
    expect(stopped.runStopped?.stage).toBe("key");
    expect(stopped.runStopped?.stopReason).toBe("stalled_on_approval");
    expect(stopped.runStopped?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    const replayed = replayJournal(init.runPaths.journalPath).state;
    expect(replayed.runStopped?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    const report = buildRunReportFromState(replayed);
    expect(report.stop?.pendingHarnessCheckers).toEqual([expectedHarnessCid]);
    expect(formatRunReportMarkdown(report)).toContain(`- **Pending Harness Checkers:** \`${expectedHarnessCid}\``);
  });
}, 60_000);
