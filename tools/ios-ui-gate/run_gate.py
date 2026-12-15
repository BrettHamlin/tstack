#!/usr/bin/env python3
"""Zero-HITL iOS UI Ticket Gate Runner.

Runs deterministic local gates for any iOS ticket (new or existing feature)
and emits a structured JSON receipt (`gate-receipt.json`) plus Markdown summary:

- Stage 1 (Contract): validates `feature-contract.json` via `validate_contract.py`
  (required in `--mode new-feature`, optional in `--mode existing-feature`).
- Stage 2 (Cross-File Context): runs `pack_context.py` on `--repo` + `--diff`
  to produce the packed Swift context bundle for Council review (`opus-5-5` + `sol-6.1`).
- Stage 3 (Visual & Layout): runs `visual_judge.py` on before/after snapshot PNG pairs
  (`--snapshots-dir`) and layout hierarchy JSON dumps (`--layout-json`).
- Stage 4 (Gate Verdict): computes a deterministic `PASS` / `BLOCK` receipt with
  exact failure reasons (ready for `fullsend` merge-gate receipts).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

TOOLS_ROOT = Path(__file__).resolve().parent.parent


def _load_module(name: str, path: Path) -> Any:
    parent = str(path.parent)
    if parent not in sys.path:
        sys.path.insert(0, parent)
    spec = importlib.util.spec_from_file_location(name, str(path))
    if spec is None or spec.loader is None:
        raise ImportError(f"Could not load module {name} from {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_validate_contract_mod = _load_module(
    "feature_contract_validator",
    TOOLS_ROOT / "feature-contract" / "validate_contract.py",
)
_pack_context_mod = _load_module(
    "swift_context_packer",
    TOOLS_ROOT / "swift-context-packer" / "pack_context.py",
)
_visual_judge_mod = _load_module(
    "ios_visual_judge",
    TOOLS_ROOT / "ios-visual-judge" / "visual_judge.py",
)


def _discover_snapshot_pairs(
    snapshots_dir: Path,
) -> tuple[list[tuple[str, Path, Path]], list[str]]:
    """Discover (name, baseline_png, candidate_png) pairs and any unpaired PNGs.

    Supports two conventions:
    1. Subdirectories: `before/<name>.png` and `after/<name>.png`
    2. Sibling suffixes: `<name>.before.png` / `<name>.after.png`
       or `<name>_before.png` / `<name>_after.png`
    """
    pairs: list[tuple[str, Path, Path]] = []
    unpaired: list[str] = []
    if not snapshots_dir.is_dir():
        return pairs, unpaired

    before_dir = snapshots_dir / "before"
    after_dir = snapshots_dir / "after"
    if before_dir.is_dir() or after_dir.is_dir():
        before_files = {p.name: p for p in sorted(before_dir.glob("*.png"))} if before_dir.is_dir() else {}
        after_files = {p.name: p for p in sorted(after_dir.glob("*.png"))} if after_dir.is_dir() else {}
        for name in sorted(set(before_files) & set(after_files)):
            pairs.append((Path(name).stem, before_files[name], after_files[name]))
        for name in sorted(set(before_files) - set(after_files)):
            unpaired.append(f"before/{name} (missing matching after/{name})")
        for name in sorted(set(after_files) - set(before_files)):
            unpaired.append(f"after/{name} (missing matching before/{name})")

    seen = {p[0] for p in pairs}
    for png in sorted(snapshots_dir.glob("*.png")):
        fname = png.name
        for sep in (".before.png", "_before.png"):
            if fname.endswith(sep):
                stem = fname[: -len(sep)]
                after_name = stem + sep.replace("before", "after")
                after_path = snapshots_dir / after_name
                if after_path.is_file():
                    if stem not in seen:
                        pairs.append((stem, png, after_path))
                        seen.add(stem)
                else:
                    unpaired.append(f"{fname} (missing matching {after_name})")
        for sep in (".after.png", "_after.png"):
            if fname.endswith(sep):
                stem = fname[: -len(sep)]
                before_name = stem + sep.replace("after", "before")
                before_path = snapshots_dir / before_name
                if not before_path.is_file():
                    unpaired.append(f"{fname} (missing matching {before_name})")

    return pairs, unpaired


def run_stage_contract(
    *,
    mode: str,
    contract_path: Path | None,
    allow_open_questions: bool = False,
    min_confidence: float = 0.0,
) -> tuple[dict[str, Any], list[str]]:
    """Stage 1: Validate feature-contract.json."""
    reasons: list[str] = []
    if contract_path is None:
        if mode == "new-feature":
            reasons.append("contract: missing feature-contract.json (required for new-feature mode)")
            return (
                {
                    "status": "BLOCK",
                    "required": True,
                    "path": None,
                    "errors": ["feature-contract.json is required for --mode new-feature"],
                },
                reasons,
            )
        return (
            {
                "status": "SKIP",
                "required": False,
                "path": None,
                "errors": [],
            },
            reasons,
        )

    if not contract_path.is_file():
        msg = f"contract: file not found at {contract_path}"
        reasons.append(msg)
        return (
            {
                "status": "BLOCK",
                "required": mode == "new-feature",
                "path": str(contract_path),
                "errors": [msg],
            },
            reasons,
        )

    try:
        data = json.loads(contract_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        msg = f"contract: failed to parse JSON: {exc}"
        reasons.append(msg)
        return (
            {
                "status": "BLOCK",
                "required": mode == "new-feature",
                "path": str(contract_path),
                "errors": [msg],
            },
            reasons,
        )

    errors = _validate_contract_mod.validate_contract(
        data,
        allow_open_questions=allow_open_questions,
        min_confidence=min_confidence,
    )
    if errors:
        for err in errors:
            reasons.append(f"contract: {err}")
        return (
            {
                "status": "BLOCK",
                "required": mode == "new-feature",
                "path": str(contract_path),
                "featureId": data.get("featureId") if isinstance(data, dict) else None,
                "errors": errors,
            },
            reasons,
        )

    return (
        {
            "status": "PASS",
            "required": mode == "new-feature",
            "path": str(contract_path),
            "featureId": data.get("featureId"),
            "confidence": data.get("confidence"),
            "errors": [],
        },
        reasons,
    )


def run_stage_context(
    *,
    repo: Path | None,
    diff_spec: str,
    token_budget: int,
    out_dir: Path | None,
) -> tuple[dict[str, Any], list[str]]:
    """Stage 2: Pack cross-file Swift context for Council review."""
    reasons: list[str] = []
    if repo is None:
        return (
            {
                "status": "SKIP",
                "repo": None,
                "diff_spec": diff_spec,
                "changed_swift_files": 0,
                "resolved_definitions": 0,
                "reverse_references": 0,
                "estimated_tokens": 0,
                "truncated": False,
                "bundle_path": None,
            },
            reasons,
        )

    try:
        bundle = _pack_context_mod.pack_context(
            repo=repo,
            diff_spec=diff_spec,
            token_budget=token_budget,
        )
    except Exception as exc:
        msg = f"context: pack_context failed: {exc}"
        reasons.append(msg)
        return (
            {
                "status": "BLOCK",
                "repo": str(repo),
                "diff_spec": diff_spec,
                "error": str(exc),
            },
            reasons,
        )

    bundle_path: str | None = None
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        bp = out_dir / "swift-context-bundle.md"
        bp.write_text(_pack_context_mod.render_markdown(bundle), encoding="utf-8")
        bundle_path = str(bp)

    return (
        {
            "status": "PASS",
            "repo": bundle.repo,
            "diff_spec": bundle.diff_spec,
            "council_reviewers": ["opus-5-5", "sol-6.1"],
            "changed_swift_files": len(bundle.changed_files),
            "resolved_definitions": len(bundle.resolved_definitions),
            "reverse_references": len(bundle.reverse_references),
            "unresolved_symbols": len(bundle.unresolved_symbols),
            "estimated_tokens": bundle.estimated_tokens,
            "token_budget": bundle.token_budget,
            "truncated": bundle.truncated,
            "bundle_path": bundle_path,
        },
        reasons,
    )


def run_stage_visual(
    *,
    snapshots_dir: Path | None,
    layout_json: Path | None,
    max_changed_ratio: float,
    pixel_threshold: int,
    perceptual_threshold: float,
    out_dir: Path | None,
) -> tuple[dict[str, Any], list[str]]:
    """Stage 3: Run visual diff on snapshot pairs and deterministic layout audit."""
    reasons: list[str] = []
    snapshot_results: list[dict[str, Any]] = []
    layout_result: dict[str, Any] | None = None

    ran_any = False

    if snapshots_dir is not None:
        ran_any = True
        if not snapshots_dir.is_dir():
            reasons.append(f"visual: snapshots directory does not exist: {snapshots_dir}")
        else:
            pairs, unpaired = _discover_snapshot_pairs(snapshots_dir)
            for item in unpaired:
                reasons.append(f"visual: unpaired snapshot: {item}")
            if not pairs:
                reasons.append(f"visual: no snapshot pairs found in {snapshots_dir}")

            diff_dir = (out_dir / "diffs") if out_dir is not None else None
            if diff_dir is not None and pairs:
                diff_dir.mkdir(parents=True, exist_ok=True)

            for name, before_path, after_path in pairs:
                try:
                    b_img = _visual_judge_mod.load_png(before_path)
                    c_img = _visual_judge_mod.load_png(after_path)
                    diff_out = (diff_dir / f"{name}.diff.png") if diff_dir is not None else None
                    diff_res = _visual_judge_mod.compare_images(
                        b_img,
                        c_img,
                        baseline_path=str(before_path),
                        candidate_path=str(after_path),
                        pixel_threshold=pixel_threshold,
                        perceptual_threshold=perceptual_threshold,
                        max_changed_ratio=max_changed_ratio,
                        diff_out_path=diff_out,
                    )
                except (OSError, ValueError) as exc:
                    msg = f"visual: failed to decode/compare snapshot '{name}': {exc}"
                    reasons.append(msg)
                    snapshot_results.append(
                        {
                            "name": name,
                            "error": str(exc),
                            "diff": None,
                            "vlm_review": None,
                        }
                    )
                    continue

                vlm_payload = _visual_judge_mod.build_vlm_review_payload(
                    baseline_path=str(before_path),
                    candidate_path=str(after_path),
                    mode="before-after",
                    diff_result=diff_res,
                    context=f"Snapshot: {name}",
                )
                snapshot_results.append(
                    {
                        "name": name,
                        "diff": asdict(diff_res),
                        "vlm_review": vlm_payload,
                    }
                )
                if not diff_res.dimensions_match:
                    reasons.append(
                        f"visual: snapshot '{name}' dimension mismatch "
                        f"(baseline={diff_res.baseline_size}, candidate={diff_res.candidate_size})"
                    )
                elif not diff_res.passed:
                    reasons.append(
                        f"visual: snapshot '{name}' failed diff "
                        f"(perceptual_changed_ratio={diff_res.perceptual_changed_ratio:.4f} > {max_changed_ratio:.4f})"
                    )

    if layout_json is not None:
        ran_any = True
        if not layout_json.is_file():
            msg = f"layout: file not found at {layout_json}"
            reasons.append(msg)
            layout_result = {"passed": False, "error": msg}
        else:
            try:
                raw = json.loads(layout_json.read_text(encoding="utf-8"))
                if not isinstance(raw, dict):
                    raise ValueError("layout JSON root must be an object")
                layout_result = _visual_judge_mod.audit_layout_tree(raw)
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                msg = f"layout: failed to read/parse layout JSON at {layout_json}: {exc}"
                reasons.append(msg)
                layout_result = {"passed": False, "error": msg}
            else:
                if not layout_result["passed"]:
                    for issue in layout_result["issues"]:
                        reasons.append(
                            f"layout: [{issue['severity']}] {issue['rule']} on '{issue['node_id']}': {issue['message']}"
                        )

    if not ran_any:
        status = "SKIP"
    elif reasons:
        status = "BLOCK"
    else:
        status = "PASS"

    return (
        {
            "status": status,
            "snapshots_checked": len(snapshot_results),
            "snapshots": snapshot_results,
            "layout_audit": layout_result,
        },
        reasons,
    )


def run_gate(
    *,
    mode: str = "existing-feature",
    contract_path: Path | None = None,
    allow_open_questions: bool = False,
    min_confidence: float = 0.0,
    repo: Path | None = None,
    diff_spec: str = "HEAD~1..HEAD",
    token_budget: int = 12000,
    snapshots_dir: Path | None = None,
    layout_json: Path | None = None,
    max_changed_ratio: float = 0.01,
    pixel_threshold: int = 2,
    perceptual_threshold: float = 0.05,
    out_dir: Path | None = None,
) -> dict[str, Any]:
    """Run all 4 stages and return the structured gate receipt."""
    failure_reasons: list[str] = []

    stage1, r1 = run_stage_contract(
        mode=mode,
        contract_path=contract_path,
        allow_open_questions=allow_open_questions,
        min_confidence=min_confidence,
    )
    failure_reasons.extend(r1)

    stage2, r2 = run_stage_context(
        repo=repo,
        diff_spec=diff_spec,
        token_budget=token_budget,
        out_dir=out_dir,
    )
    failure_reasons.extend(r2)

    stage3, r3 = run_stage_visual(
        snapshots_dir=snapshots_dir,
        layout_json=layout_json,
        max_changed_ratio=max_changed_ratio,
        pixel_threshold=pixel_threshold,
        perceptual_threshold=perceptual_threshold,
        out_dir=out_dir,
    )
    failure_reasons.extend(r3)

    if all(s["status"] == "SKIP" for s in (stage1, stage2, stage3)):
        failure_reasons.append(
            "gate: no_verification_stages_ran (at least one of --contract, --repo, --snapshots-dir, or --layout-json is required)"
        )

    verdict = "PASS" if not failure_reasons else "BLOCK"

    receipt: dict[str, Any] = {
        "schemaVersion": "1.0.0",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "mode": mode,
        "verdict": verdict,
        "failureReasons": failure_reasons,
        "stages": {
            "contract": stage1,
            "context": stage2,
            "visual": stage3,
        },
    }

    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "gate-receipt.json").write_text(
            json.dumps(receipt, indent=2) + "\n", encoding="utf-8"
        )
        (out_dir / "gate-receipt.md").write_text(
            render_markdown(receipt), encoding="utf-8"
        )

    return receipt


def render_markdown(receipt: dict[str, Any]) -> str:
    stages = receipt["stages"]
    lines = [
        f"# iOS UI Gate Receipt — `{receipt['verdict']}`",
        "",
        f"- **Mode:** `{receipt['mode']}`",
        f"- **Verdict:** `{receipt['verdict']}`",
        f"- **Generated:** `{receipt['generatedAt']}`",
        "",
        "## Stage Summary",
        "",
        "| Stage | Status | Details |",
        "| --- | --- | --- |",
    ]

    c = stages["contract"]
    lines.append(
        f"| 1. Contract | `{c['status']}` | errors={len(c.get('errors', []))} |"
    )

    ctx = stages["context"]
    lines.append(
        f"| 2. Cross-File Context | `{ctx['status']}` | "
        f"files={ctx.get('changed_swift_files', 0)}, "
        f"defs={ctx.get('resolved_definitions', 0)}, "
        f"callers={ctx.get('reverse_references', 0)}, "
        f"tokens={ctx.get('estimated_tokens', 0)} |"
    )

    vis = stages["visual"]
    layout_issues = (
        vis["layout_audit"].get("issue_count", 0)
        if isinstance(vis.get("layout_audit"), dict)
        else 0
    )
    lines.append(
        f"| 3. Visual & Layout | `{vis['status']}` | "
        f"snapshots={vis.get('snapshots_checked', 0)}, "
        f"layout_issues={layout_issues} |"
    )

    if receipt["failureReasons"]:
        lines.extend(["", "## Failure Reasons", ""])
        for reason in receipt["failureReasons"]:
            lines.append(f"- {reason}")

    return "\n".join(lines).rstrip() + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run deterministic local iOS UI gates and emit gate-receipt.json."
    )
    parser.add_argument(
        "--mode",
        choices=["new-feature", "existing-feature"],
        default="existing-feature",
        help="Ticket mode. 'new-feature' requires --contract.",
    )
    parser.add_argument("--contract", type=Path, default=None, help="Path to feature-contract.json.")
    parser.add_argument("--allow-open-questions", action="store_true")
    parser.add_argument("--min-confidence", type=float, default=0.0)
    parser.add_argument("--repo", type=Path, default=None, help="Path to iOS git repository.")
    parser.add_argument("--diff", default="HEAD~1..HEAD", help="Git diff spec for context packer.")
    parser.add_argument("--token-budget", type=int, default=12000)
    parser.add_argument(
        "--snapshots-dir",
        type=Path,
        default=None,
        help="Directory with before/after PNG snapshot pairs.",
    )
    parser.add_argument(
        "--layout-json",
        type=Path,
        default=None,
        help="Path to SwiftUI/UIKit layout hierarchy JSON dump.",
    )
    parser.add_argument("--max-changed-ratio", type=float, default=0.01)
    parser.add_argument("--pixel-threshold", type=int, default=2)
    parser.add_argument("--perceptual-threshold", type=float, default=0.05)
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=None,
        help="Directory to write gate-receipt.json, gate-receipt.md, and artifacts.",
    )
    parser.add_argument(
        "--format",
        choices=["json", "markdown"],
        default="json",
        help="Stdout output format.",
    )

    args = parser.parse_args(argv)
    receipt = run_gate(
        mode=args.mode,
        contract_path=args.contract,
        allow_open_questions=args.allow_open_questions,
        min_confidence=args.min_confidence,
        repo=args.repo,
        diff_spec=args.diff,
        token_budget=args.token_budget,
        snapshots_dir=args.snapshots_dir,
        layout_json=args.layout_json,
        max_changed_ratio=args.max_changed_ratio,
        pixel_threshold=args.pixel_threshold,
        perceptual_threshold=args.perceptual_threshold,
        out_dir=args.out_dir,
    )

    if args.format == "markdown":
        print(render_markdown(receipt), end="")
    else:
        print(json.dumps(receipt, indent=2))

    return 0 if receipt["verdict"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
