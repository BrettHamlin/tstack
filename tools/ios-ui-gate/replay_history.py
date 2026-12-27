#!/usr/bin/env python3
"""Historical MR / Commit Replay Harness for the Swift Cross-File Context Packer.

Replays `pack_context.py` across a list of historical commits (or `--count N`
recent Swift commits) in a real iOS git repository (e.g. `fub-ios`) and emits
a structured replay summary with changed Swift files, resolved cross-file
definitions, reverse callers, token usage, elapsed time, and any packer errors.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

TOOLS_ROOT = Path(__file__).resolve().parent.parent


def _load_pack_context() -> Any:
    path = TOOLS_ROOT / "swift-context-packer" / "pack_context.py"
    parent = str(path.parent)
    if parent not in sys.path:
        sys.path.insert(0, parent)
    spec = importlib.util.spec_from_file_location("swift_context_packer", str(path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Could not load pack_context from {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["swift_context_packer"] = mod
    spec.loader.exec_module(mod)
    return mod


_pack_context_mod = _load_pack_context()


def find_recent_swift_commits(repo: Path, count: int) -> list[str]:
    """Return up to `count` recent commit SHAs that touch at least one .swift file."""
    cmd = [
        "git",
        "-C",
        str(repo),
        "log",
        "--no-merges",
        f"-n",
        str(count),
        "--format=%H",
        "--",
        "*.swift",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def _commit_subject(repo: Path, sha: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo), "show", "-s", "--format=%s", sha],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.stdout.strip() if proc.returncode == 0 else ""


def replay_commits(
    repo: Path,
    commits: list[str],
    token_budget: int = 12000,
) -> dict[str, Any]:
    """Run `pack_context` across each commit SHA and return aggregate metrics."""
    repo = repo.resolve()
    results: list[dict[str, Any]] = []
    errors_count = 0
    total_changed_files = 0
    total_resolved_defs = 0
    total_reverse_refs = 0
    total_tokens = 0
    t_start = time.monotonic()

    for sha in commits:
        c_start = time.monotonic()
        subject = _commit_subject(repo, sha)
        try:
            bundle = _pack_context_mod.pack_context(
                repo=repo,
                diff_spec=sha,
                token_budget=token_budget,
            )
            elapsed_ms = round((time.monotonic() - c_start) * 1000.0, 1)
            changed_n = len(bundle.changed_files)
            defs_n = len(bundle.resolved_definitions)
            callers_n = len(bundle.reverse_references)
            tokens_n = bundle.estimated_tokens

            total_changed_files += changed_n
            total_resolved_defs += defs_n
            total_reverse_refs += callers_n
            total_tokens += tokens_n

            results.append(
                {
                    "commit": sha,
                    "short_sha": sha[:10],
                    "subject": subject,
                    "ok": True,
                    "changed_swift_files": changed_n,
                    "resolved_definitions": defs_n,
                    "reverse_references": callers_n,
                    "unresolved_symbols": len(bundle.unresolved_symbols),
                    "estimated_tokens": tokens_n,
                    "truncated": bundle.truncated,
                    "elapsed_ms": elapsed_ms,
                    "error": None,
                }
            )
        except Exception as exc:
            elapsed_ms = round((time.monotonic() - c_start) * 1000.0, 1)
            errors_count += 1
            results.append(
                {
                    "commit": sha,
                    "short_sha": sha[:10],
                    "subject": subject,
                    "ok": False,
                    "changed_swift_files": 0,
                    "resolved_definitions": 0,
                    "reverse_references": 0,
                    "unresolved_symbols": 0,
                    "estimated_tokens": 0,
                    "truncated": False,
                    "elapsed_ms": elapsed_ms,
                    "error": str(exc),
                }
            )

    total_elapsed_ms = round((time.monotonic() - t_start) * 1000.0, 1)
    return {
        "repo": str(repo),
        "token_budget": token_budget,
        "commits_replayed": len(commits),
        "errors": errors_count,
        "total_changed_swift_files": total_changed_files,
        "total_resolved_definitions": total_resolved_defs,
        "total_reverse_references": total_reverse_refs,
        "total_estimated_tokens": total_tokens,
        "total_elapsed_ms": total_elapsed_ms,
        "results": results,
    }


def render_markdown(summary: dict[str, Any]) -> str:
    lines = [
        "# Historical MR Replay Summary",
        "",
        f"- **Repo:** `{summary['repo']}`",
        f"- **Commits Replayed:** `{summary['commits_replayed']}`",
        f"- **Packer Errors:** `{summary['errors']}`",
        f"- **Total Changed Swift Files:** `{summary['total_changed_swift_files']}`",
        f"- **Total Resolved Definitions:** `{summary['total_resolved_definitions']}`",
        f"- **Total Reverse Callers:** `{summary['total_reverse_references']}`",
        f"- **Total Estimated Tokens:** `{summary['total_estimated_tokens']}`",
        f"- **Total Elapsed:** `{summary['total_elapsed_ms']} ms`",
        "",
        "| Commit | Swift Files | Resolved Defs | Reverse Callers | Tokens | Time (ms) | Status | Subject |",
        "| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |",
    ]
    for r in summary["results"]:
        status = "OK" if r["ok"] else f"ERR: {r['error']}"
        subj = (r["subject"] or "").replace("|", "\\|")[:60]
        lines.append(
            f"| `{r['short_sha']}` | {r['changed_swift_files']} | {r['resolved_definitions']} "
            f"| {r['reverse_references']} | {r['estimated_tokens']} | {r['elapsed_ms']} | {status} | {subj} |"
        )
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Replay Swift context packer across historical commits."
    )
    parser.add_argument("--repo", type=Path, required=True, help="Path to git repository.")
    parser.add_argument(
        "--commits",
        nargs="+",
        default=None,
        help="Explicit list of commit SHAs to replay.",
    )
    parser.add_argument(
        "--count",
        type=int,
        default=10,
        help="Number of recent Swift commits to replay when --commits is not given.",
    )
    parser.add_argument("--token-budget", type=int, default=12000)
    parser.add_argument(
        "--format",
        choices=["json", "markdown"],
        default="json",
        help="Output format.",
    )
    parser.add_argument("--out", type=Path, default=None, help="Optional output file path.")

    args = parser.parse_args(argv)
    commits = args.commits if args.commits else find_recent_swift_commits(args.repo, args.count)
    summary = replay_commits(args.repo, commits, token_budget=args.token_budget)

    rendered = (
        render_markdown(summary)
        if args.format == "markdown"
        else json.dumps(summary, indent=2) + "\n"
    )
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered, encoding="utf-8")
    else:
        print(rendered, end="")

    return 0 if summary["errors"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
