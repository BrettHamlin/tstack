---
name: full-stop
description: Trigger this if the user says 'full stop', even as a closing "Full stop." that reads like emphasis.
---

# Full Stop

Do the same work as `full-send`, but stop with the PR ready for the user to merge.
Never merge it.

Never run `scripts/fullsend start` or `resume`: full-send's driver merges the PR
and has no option to stop before that. Do the work yourself instead:

1. If the change has a contract (you can name its inputs and expected outputs),
   write its answer key with the `answer-key` skill before any code. Then make
   the change and prove it on the final diff.
2. Record the receipts listed under "Merge Gate (`scripts/gate`) & Standalone
   Fallback" in [full-send](../full-send/SKILL.md). Get the review from a model
   in another family than yours, with `sol-loop`. If you are a GPT model and
   `sol-loop` offers only Sol, give a reviewer from another family the same
   brief. If the `e2e` receipt is required, don't make that run, because it
   merges a PR. Hand off as Blocked and name it.
3. File the PR with `file-pr`.
4. Follow `babysit-pr` until the PR is ready, but skip its merge step. Every fix
   is a new commit, so record its receipts again.
5. Run `gate check` (add `--locked` for repositories in full-send's `lockedRepos`),
   then hand off.

An explicit "full stop" request authorizes this work without a separate "full
send" request. It is also the permission for the test methods needed for direct
proof, even when a project file says to ask first, for example before computer
use. Use those methods directly. The limits in full-send's
[Autonomy Grant](../full-send/SKILL.md#autonomy-grant) still apply. Its merge
permission does not.

## No merging

You may commit, push, rebase, fix conflicts, and use `--force-with-lease` on
this task's branch. Never merge, enable auto-merge, enter a merge queue, push
to the default branch, bypass branch protection, or delegate those actions.

Disable existing auto-merge and remove the PR from any merge queue before
work begins; check again before each push. Report these changes. If you
cannot prevent automatic merging, report the blocker before proceeding.

## Stop at the gate

Use full-send's merge gate as the readiness check: `gate check` from
full-send's `scripts/gate`. Never run `gate merge`. Proof and review must cover
the final diff; recheck behavior changes and meaningful conflict fixes before
handoff.

For each rule candidate, run the `correction-loop` skill as its "Called from
another skill" section says, without waiting for a merge.

Fetch the target branch and check the live PR's head, base, checks, reviews,
and mergeability. Check that the PR's title and description were written with
the `file-pr` skill and still match the final diff and proof; if not, run
`file-pr` again. Confirm it is open, not a draft, and not set to merge
without the user. If someone else merged it, report that instead.

- **Ready to merge:** the merge gate passes. Leave the PR open and unmerged.
- **Waiting for required approval:** only human approval remains. Confirm
  that this is the actual blocker.
- **Blocked:** explain what prevents readiness, what you tried, and what is
  needed.

Ask the user only when you cannot prove the change, cannot fix what blocks the
gate, need a step outside this task's permissions (production, deleting data,
another branch or PR except `correction-loop`'s rule PRs), or the goal is
ambiguous in a way that changes the result. Use the harness's question tool,
with the PR link and your recommended option first. Decide everything else yourself and list it in the handoff.

In T3 Code, call `unwatch_pull_request` before the handoff or a question.
Report the PR link, final head, verdict, proof, reviewer outcome, each rule
candidate with the PR `correction-loop` opened for it, and remaining
risks. State whether the PR is still open and unmerged.
