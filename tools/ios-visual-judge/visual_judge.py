#!/usr/bin/env python3
"""Universal iOS Visual Diff & Layout Audit CLI.

Exit codes:
- 0: Gate passed (or prompt emitted successfully)
- 1: Visual diff or layout audit gate failed
- 2: Runtime, I/O, PNG decode, or JSON parse error (emits structured JSON error)
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from png_codec import RGBAImage, load_png, save_png

VLM_REVIEW_SCHEMA: dict[str, Any] = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "title": "IOSVisualDiffReview",
    "type": "object",
    "required": ["verdict", "summary", "checks", "issues"],
    "properties": {
        "verdict": {
            "type": "string",
            "enum": ["pass", "warn", "fail"],
            "description": "Overall visual gate decision.",
        },
        "summary": {
            "type": "string",
            "description": "One-to-three sentence summary of the visual comparison.",
        },
        "checks": {
            "type": "object",
            "required": [
                "clipping",
                "overlap",
                "contrast",
                "dynamic_type_truncation",
                "dark_mode_tokens",
                "figma_fidelity",
            ],
            "properties": {
                "clipping": {"type": "string", "enum": ["pass", "warn", "fail", "na"]},
                "overlap": {"type": "string", "enum": ["pass", "warn", "fail", "na"]},
                "contrast": {"type": "string", "enum": ["pass", "warn", "fail", "na"]},
                "dynamic_type_truncation": {
                    "type": "string",
                    "enum": ["pass", "warn", "fail", "na"],
                },
                "dark_mode_tokens": {
                    "type": "string",
                    "enum": ["pass", "warn", "fail", "na"],
                },
                "figma_fidelity": {
                    "type": "string",
                    "enum": ["pass", "warn", "fail", "na"],
                },
            },
            "additionalProperties": False,
        },
        "issues": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["severity", "category", "description"],
                "properties": {
                    "severity": {"type": "string", "enum": ["blocker", "major", "minor"]},
                    "category": {
                        "type": "string",
                        "enum": [
                            "clipping",
                            "overlap",
                            "contrast",
                            "dynamic_type_truncation",
                            "dark_mode_tokens",
                            "figma_fidelity",
                            "other",
                        ],
                    },
                    "region": {"type": "string"},
                    "description": {"type": "string"},
                    "suggested_fix": {"type": "string"},
                },
                "additionalProperties": False,
            },
        },
    },
    "additionalProperties": False,
}


@dataclass(frozen=True)
class DiffResult:
    baseline_path: str
    candidate_path: str
    baseline_size: tuple[int, int]
    candidate_size: tuple[int, int]
    dimensions_match: bool
    total_pixels: int
    changed_pixels: int
    changed_ratio: float
    perceptual_changed_pixels: int
    perceptual_changed_ratio: float
    mean_abs_error: float
    psnr_db: float | None
    passed: bool
    diff_image_path: str | None


def _yiq_delta(r1: int, g1: int, b1: int, r2: int, g2: int, b2: int) -> float:
    """Compute perceptual color distance in YIQ space (normalized 0..1)."""
    dr = (r1 - r2) / 255.0
    dg = (g1 - g2) / 255.0
    db = (b1 - b2) / 255.0
    y = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223
    i = dr * 0.59597799 - dg * 0.27417610 - db * 0.32180189
    q = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694
    return math.sqrt(0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q)


def compare_images(
    baseline: RGBAImage,
    candidate: RGBAImage,
    baseline_path: str = "baseline.png",
    candidate_path: str = "candidate.png",
    pixel_threshold: int = 2,
    perceptual_threshold: float = 0.05,
    max_changed_ratio: float = 0.01,
    diff_out_path: str | Path | None = None,
) -> DiffResult:
    dims_match = (baseline.width == candidate.width) and (
        baseline.height == candidate.height
    )
    width = min(baseline.width, candidate.width)
    height = min(baseline.height, candidate.height)
    max_width = max(baseline.width, candidate.width)
    max_height = max(baseline.height, candidate.height)
    total_pixels = max_width * max_height

    if total_pixels == 0:
        return DiffResult(
            baseline_path=baseline_path,
            candidate_path=candidate_path,
            baseline_size=(baseline.width, baseline.height),
            candidate_size=(candidate.width, candidate.height),
            dimensions_match=dims_match,
            total_pixels=0,
            changed_pixels=0,
            changed_ratio=0.0,
            perceptual_changed_pixels=0,
            perceptual_changed_ratio=0.0,
            mean_abs_error=0.0,
            psnr_db=None,
            passed=dims_match,
            diff_image_path=None,
        )

    diff_buf = bytearray(max_width * max_height * 4) if diff_out_path else None
    changed = 0
    perceptual_changed = 0
    abs_err_sum = 0.0
    sq_err_sum = 0.0

    outside_pixels = total_pixels - (width * height)
    changed += outside_pixels
    perceptual_changed += outside_pixels

    b_px = baseline.pixels
    c_px = candidate.pixels

    for y in range(height):
        b_row = y * baseline.width * 4
        c_row = y * candidate.width * 4
        d_row = y * max_width * 4
        for x in range(width):
            bi = b_row + x * 4
            ci = c_row + x * 4
            r1, g1, b1, a1 = b_px[bi], b_px[bi + 1], b_px[bi + 2], b_px[bi + 3]
            r2, g2, b2, a2 = c_px[ci], c_px[ci + 1], c_px[ci + 2], c_px[ci + 3]

            dr = abs(r1 - r2)
            dg = abs(g1 - g2)
            db = abs(b1 - b2)
            da = abs(a1 - a2)
            abs_err_sum += (dr + dg + db + da) / 4.0
            sq_err_sum += (dr * dr + dg * dg + db * db) / 3.0

            is_changed = max(dr, dg, db, da) > pixel_threshold
            if is_changed:
                changed += 1

            is_perceptual = (
                _yiq_delta(r1, g1, b1, r2, g2, b2) > perceptual_threshold
                or da > pixel_threshold
            )
            if is_perceptual:
                perceptual_changed += 1

            if diff_buf is not None:
                di = d_row + x * 4
                if is_perceptual:
                    diff_buf[di] = 255
                    diff_buf[di + 1] = 48
                    diff_buf[di + 2] = 48
                    diff_buf[di + 3] = 255
                elif is_changed:
                    diff_buf[di] = 255
                    diff_buf[di + 1] = 196
                    diff_buf[di + 2] = 0
                    diff_buf[di + 3] = 255
                else:
                    gray = int((r2 * 0.299 + g2 * 0.587 + b2 * 0.114) * 0.45)
                    diff_buf[di] = gray
                    diff_buf[di + 1] = gray
                    diff_buf[di + 2] = gray
                    diff_buf[di + 3] = 255

    if diff_buf is not None and not dims_match:
        for y in range(max_height):
            for x in range(max_width):
                if x >= width or y >= height:
                    di = (y * max_width + x) * 4
                    diff_buf[di] = 255
                    diff_buf[di + 1] = 0
                    diff_buf[di + 2] = 255
                    diff_buf[di + 3] = 255

    saved_diff: str | None = None
    if diff_out_path is not None and diff_buf is not None:
        save_png(RGBAImage(max_width, max_height, bytes(diff_buf)), diff_out_path)
        saved_diff = str(diff_out_path)

    overlap_pixels = max(1, width * height)
    mae = abs_err_sum / overlap_pixels
    mse = sq_err_sum / overlap_pixels
    psnr = None if mse == 0 else round(10.0 * math.log10((255.0 * 255.0) / mse), 2)

    changed_ratio = changed / total_pixels
    perceptual_ratio = perceptual_changed / total_pixels
    passed = dims_match and perceptual_ratio <= max_changed_ratio

    return DiffResult(
        baseline_path=baseline_path,
        candidate_path=candidate_path,
        baseline_size=(baseline.width, baseline.height),
        candidate_size=(candidate.width, candidate.height),
        dimensions_match=dims_match,
        total_pixels=total_pixels,
        changed_pixels=changed,
        changed_ratio=round(changed_ratio, 6),
        perceptual_changed_pixels=perceptual_changed,
        perceptual_changed_ratio=round(perceptual_ratio, 6),
        mean_abs_error=round(mae, 4),
        psnr_db=psnr,
        passed=passed,
        diff_image_path=saved_diff,
    )


def build_vlm_review_payload(
    baseline_path: str,
    candidate_path: str,
    mode: str = "before-after",
    diff_result: DiffResult | None = None,
    context: str | None = None,
) -> dict[str, Any]:
    """Build a structured VLM prompt + JSON schema for vision-model judging."""
    comparison_label = (
        "rendered iOS screenshot vs Figma design reference"
        if mode == "figma"
        else "before vs after iOS UI screenshot"
    )
    metrics_block = ""
    if diff_result is not None:
        metrics_block = (
            f"\nDeterministic diff metrics:\n"
            f"- Dimensions match: {diff_result.dimensions_match} "
            f"(baseline={diff_result.baseline_size}, candidate={diff_result.candidate_size})\n"
            f"- Perceptual changed ratio: {diff_result.perceptual_changed_ratio:.4%}\n"
            f"- Pixel changed ratio: {diff_result.changed_ratio:.4%}\n"
            f"- Mean absolute error: {diff_result.mean_abs_error}\n"
            f"- PSNR (dB): {diff_result.psnr_db}\n"
        )

    context_block = f"\nFeature/screen context:\n{context}\n" if context else ""

    prompt = (
        f"You are an iOS UI visual diff judge reviewing a {comparison_label}.\n"
        f"Baseline image: {baseline_path}\n"
        f"Candidate image: {candidate_path}\n"
        f"{metrics_block}"
        f"{context_block}\n"
        "Inspect the candidate image against the baseline and evaluate every check:\n"
        "1. clipping: Is any text, icon, badge, or control clipped by its container or screen edge?\n"
        "2. overlap: Do any text labels, buttons, or sibling views overlap unintentionally?\n"
        "3. contrast: Does text/iconography maintain legible contrast (>= 4.5:1 for body, >= 3:1 for large text/icons)?\n"
        "4. dynamic_type_truncation: Does text truncate unexpectedly or break layout at larger Dynamic Type sizes?\n"
        "5. dark_mode_tokens: Are dark/light semantic surface and text tokens applied consistently (no hardcoded white/black boxes)?\n"
        "6. figma_fidelity: Does spacing, hierarchy, alignment, and typography match the intended design (or 'na' if not a Figma comparison)?\n\n"
        "Return ONLY valid JSON matching the provided JSON schema."
    )

    return {
        "mode": mode,
        "images": {
            "baseline": baseline_path,
            "candidate": candidate_path,
            "diff": diff_result.diff_image_path if diff_result else None,
        },
        "prompt": prompt,
        "response_schema": VLM_REVIEW_SCHEMA,
    }


# ---------------------------------------------------------------------------
# Deterministic Layout Audit Parser
# ---------------------------------------------------------------------------

INTERACTIVE_ROLES = {
    "button",
    "link",
    "textfield",
    "securetextfield",
    "searchfield",
    "switch",
    "toggle",
    "slider",
    "stepper",
    "tab",
    "cell",
    "picker",
    "segmentedcontrol",
    "uibutton",
    "uitextfield",
    "uiswitch",
    "uislider",
}

SCROLL_CONTAINER_ROLES = {
    "scrollview",
    "uiscrollview",
    "table",
    "tableview",
    "uitableview",
    "collectionview",
    "uicollectionview",
    "list",
}

_XCUITEST_FRAME_RE = re.compile(
    r"^\{\s*\{\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*\}\s*,\s*"
    r"\{\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*\}\s*\}$"
)


@dataclass(frozen=True)
class LayoutIssue:
    rule: str
    severity: str
    node_id: str
    message: str
    frame: dict[str, float] | None = None
    other_node_id: str | None = None


def _parse_frame(raw: Any) -> dict[str, float] | None:
    if isinstance(raw, str):
        m = _XCUITEST_FRAME_RE.match(raw.strip())
        if m:
            return {
                "x": float(m.group(1)),
                "y": float(m.group(2)),
                "width": float(m.group(3)),
                "height": float(m.group(4)),
            }
        return None
    if not isinstance(raw, dict):
        return None
    if all(k in raw for k in ("x", "y", "width", "height")):
        return {
            "x": float(raw["x"]),
            "y": float(raw["y"]),
            "width": float(raw["width"]),
            "height": float(raw["height"]),
        }
    if "origin" in raw and "size" in raw:
        origin = raw["origin"]
        size = raw["size"]
        if isinstance(origin, dict) and isinstance(size, dict):
            return {
                "x": float(origin.get("x", 0.0)),
                "y": float(origin.get("y", 0.0)),
                "width": float(size.get("width", 0.0)),
                "height": float(size.get("height", 0.0)),
            }
    return None


def _node_role(node: dict[str, Any]) -> str:
    return str(
        node.get("role") or node.get("type") or node.get("className") or ""
    ).lower()


def _is_hidden(node: dict[str, Any]) -> bool:
    if node.get("hidden") is True or node.get("isHidden") is True:
        return True
    for key in ("alpha", "opacity"):
        val = node.get(key)
        if isinstance(val, (int, float)) and val <= 0.0:
            return True
    return False


def _is_scroll_container(node: dict[str, Any]) -> bool:
    if node.get("isScrollContainer") is True:
        return True
    role = _node_role(node)
    return role in SCROLL_CONTAINER_ROLES or any(
        token in role for token in ("scrollview", "tableview", "collectionview")
    )


def _clips_to_bounds(node: dict[str, Any]) -> bool:
    return node.get("clipsToBounds") is True or node.get("clipped") is True


def _is_interactive(node: dict[str, Any]) -> bool:
    if node.get("isInteractive") is True or node.get("interactive") is True:
        return True
    if _node_role(node) in INTERACTIVE_ROLES:
        return True
    traits = node.get("traits") or node.get("accessibilityTraits") or []
    if isinstance(traits, list):
        lower_traits = {str(t).lower() for t in traits}
        if lower_traits & {"button", "link", "adjustable", "searchfield"}:
            return True
    return False


def _node_id(node: dict[str, Any], path: str) -> str:
    return str(
        node.get("id")
        or node.get("identifier")
        or node.get("accessibilityIdentifier")
        or node.get("label")
        or path
    )


def _frames_overlap(
    a: dict[str, float], b: dict[str, float], min_overlap_px: float = 2.0
) -> bool:
    ax1, ay1 = a["x"], a["y"]
    ax2, ay2 = ax1 + a["width"], ay1 + a["height"]
    bx1, by1 = b["x"], b["y"]
    bx2, by2 = bx1 + b["width"], by1 + b["height"]
    ox = min(ax2, bx2) - max(ax1, bx1)
    oy = min(ay2, by2) - max(ay1, by1)
    return ox > min_overlap_px and oy > min_overlap_px


def _is_outside(
    frame: dict[str, float], bounds: dict[str, float], tolerance: float
) -> bool:
    return (
        frame["x"] < bounds["x"] - tolerance
        or frame["y"] < bounds["y"] - tolerance
        or frame["x"] + frame["width"] > bounds["x"] + bounds["width"] + tolerance
        or frame["y"] + frame["height"] > bounds["y"] + bounds["height"] + tolerance
    )


def _is_ancestor_or_descendant(path_a: str, path_b: str) -> bool:
    return path_a.startswith(path_b + ".") or path_b.startswith(path_a + ".")


def audit_layout_tree(
    root: dict[str, Any],
    viewport: dict[str, float] | None = None,
    clip_tolerance: float = 1.0,
) -> dict[str, Any]:
    """Audit a SwiftUI/UIKit accessibility or view-hierarchy JSON tree."""
    if not isinstance(root, dict):
        raise ValueError("Layout hierarchy root must be a JSON object")

    issues: list[LayoutIssue] = []
    node_count = 0
    frames_parsed = 0
    interactive_count = 0
    visible_interactive: list[tuple[str, str, dict[str, float]]] = []

    root_frame = _parse_frame(root.get("frame") or root.get("bounds"))
    screen_bounds = viewport or root_frame

    def walk(
        node: dict[str, Any],
        path: str,
        in_scroll_container: bool,
        clipping_bounds: dict[str, float] | None,
    ) -> None:
        nonlocal node_count, frames_parsed, interactive_count
        if _is_hidden(node):
            return
        node_count += 1
        nid = _node_id(node, path)
        frame = _parse_frame(node.get("frame") or node.get("bounds"))
        if frame is not None:
            frames_parsed += 1
        interactive = _is_interactive(node)
        if interactive:
            interactive_count += 1

        # 1. Zero-size interactive element
        if interactive and frame is not None:
            if frame["width"] <= 0.0 or frame["height"] <= 0.0:
                issues.append(
                    LayoutIssue(
                        rule="zero_size_interactive",
                        severity="blocker",
                        node_id=nid,
                        message=(
                            f"Interactive element '{nid}' has zero or negative size "
                            f"({frame['width']}x{frame['height']})."
                        ),
                        frame=frame,
                    )
                )
            else:
                visible_interactive.append((path, nid, frame))

        # 2. Missing accessibility label on interactive element
        if interactive:
            label = (
                node.get("accessibilityLabel")
                or node.get("label")
                or node.get("title")
                or node.get("text")
            )
            if not isinstance(label, str) or not label.strip():
                issues.append(
                    LayoutIssue(
                        rule="missing_accessibility_label",
                        severity="major",
                        node_id=nid,
                        message=f"Interactive element '{nid}' is missing an accessibility label.",
                        frame=frame,
                    )
                )

        # 3. Out-of-bounds clipping (skip viewport clipping inside scroll containers;
        #    respect clipsToBounds ancestors when not scrolling).
        if frame is not None and frame["width"] > 0 and frame["height"] > 0:
            if not in_scroll_container:
                if clipping_bounds is not None and _is_outside(
                    frame, clipping_bounds, clip_tolerance
                ):
                    issues.append(
                        LayoutIssue(
                            rule="out_of_bounds_clipping",
                            severity="major",
                            node_id=nid,
                            message=f"Element '{nid}' extends outside its clipping container bounds.",
                            frame=frame,
                        )
                    )
                elif screen_bounds is not None and _is_outside(
                    frame, screen_bounds, clip_tolerance
                ):
                    issues.append(
                        LayoutIssue(
                            rule="out_of_bounds_clipping",
                            severity="major",
                            node_id=nid,
                            message=f"Element '{nid}' extends outside viewport bounds.",
                            frame=frame,
                        )
                    )

        children = node.get("children") or node.get("subviews") or []
        if not isinstance(children, list):
            return

        next_in_scroll = in_scroll_container or _is_scroll_container(node)
        next_clip_bounds = (
            frame
            if (_clips_to_bounds(node) and frame is not None and not _is_scroll_container(node))
            else clipping_bounds
        )

        for idx, child in enumerate(children):
            if not isinstance(child, dict):
                continue
            walk(child, f"{path}.children[{idx}]", next_in_scroll, next_clip_bounds)

    walk(root, "root", False, None)

    # 4. Global interactive overlap across containers (skipping ancestor/descendant pairs)
    for i in range(len(visible_interactive)):
        path_a, id_a, frame_a = visible_interactive[i]
        for j in range(i + 1, len(visible_interactive)):
            path_b, id_b, frame_b = visible_interactive[j]
            if _is_ancestor_or_descendant(path_a, path_b):
                continue
            if _frames_overlap(frame_a, frame_b):
                issues.append(
                    LayoutIssue(
                        rule="overlapping_frames",
                        severity="blocker",
                        node_id=id_a,
                        other_node_id=id_b,
                        message=f"Interactive elements '{id_a}' and '{id_b}' overlap.",
                        frame=frame_a,
                    )
                )

    # 5. Guard against unparseable hierarchies silently passing
    if node_count > 0 and frames_parsed == 0:
        issues.append(
            LayoutIssue(
                rule="unparseable_hierarchy",
                severity="blocker",
                node_id="root",
                message=(
                    f"Parsed {node_count} nodes but 0 valid frames; "
                    "hierarchy dump may use an unsupported frame format."
                ),
            )
        )

    blockers = sum(1 for i in issues if i.severity == "blocker")
    return {
        "passed": len(issues) == 0,
        "node_count": node_count,
        "frames_parsed": frames_parsed,
        "interactive_count": interactive_count,
        "issue_count": len(issues),
        "blocker_count": blockers,
        "issues": [asdict(i) for i in issues],
    }


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------


def _emit_error(exc: Exception) -> int:
    print(
        json.dumps(
            {"error": str(exc), "type": type(exc).__name__},
            indent=2,
        )
    )
    return 2


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="ios-visual-judge",
        description="Universal iOS visual diff, layout audit, and VLM judge prompt CLI.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_diff = sub.add_parser("diff", help="Compare two PNG screenshots deterministically.")
    p_diff.add_argument("baseline", help="Path to baseline or Figma PNG.")
    p_diff.add_argument("candidate", help="Path to candidate rendered PNG.")
    p_diff.add_argument("--diff-out", help="Optional path to write diff-highlight PNG.")
    p_diff.add_argument(
        "--pixel-threshold", type=int, default=2, help="Per-channel delta threshold (0-255)."
    )
    p_diff.add_argument(
        "--perceptual-threshold",
        type=float,
        default=0.05,
        help="YIQ perceptual delta threshold (0.0-1.0).",
    )
    p_diff.add_argument(
        "--max-changed-ratio",
        type=float,
        default=0.01,
        help="Maximum allowed perceptual changed pixel ratio (default: 0.01).",
    )
    p_diff.add_argument(
        "--mode",
        choices=["before-after", "figma"],
        default="before-after",
        help="Comparison mode for VLM prompt generation.",
    )
    p_diff.add_argument(
        "--emit-vlm-prompt",
        action="store_true",
        help="Include structured VLM review prompt + JSON schema in output.",
    )
    p_diff.add_argument("--context", help="Optional feature/screen context for VLM prompt.")

    p_audit = sub.add_parser(
        "audit-layout", help="Audit a SwiftUI/UIKit accessibility/view-hierarchy JSON dump."
    )
    p_audit.add_argument("hierarchy_json", help="Path to view-hierarchy JSON file.")
    p_audit.add_argument("--viewport-width", type=float, default=None)
    p_audit.add_argument("--viewport-height", type=float, default=None)

    p_vlm = sub.add_parser(
        "vlm-prompt", help="Emit structured VLM review prompt + JSON schema."
    )
    p_vlm.add_argument("baseline", help="Path to baseline or Figma PNG.")
    p_vlm.add_argument("candidate", help="Path to candidate PNG.")
    p_vlm.add_argument("--mode", choices=["before-after", "figma"], default="before-after")
    p_vlm.add_argument("--context", help="Optional screen/feature context.")

    args = parser.parse_args(argv)

    try:
        if args.command == "diff":
            b_img = load_png(args.baseline)
            c_img = load_png(args.candidate)
            result = compare_images(
                b_img,
                c_img,
                baseline_path=args.baseline,
                candidate_path=args.candidate,
                pixel_threshold=args.pixel_threshold,
                perceptual_threshold=args.perceptual_threshold,
                max_changed_ratio=args.max_changed_ratio,
                diff_out_path=args.diff_out,
            )
            output: dict[str, Any] = {"diff": asdict(result)}
            if args.emit_vlm_prompt:
                output["vlm_review"] = build_vlm_review_payload(
                    baseline_path=args.baseline,
                    candidate_path=args.candidate,
                    mode=args.mode,
                    diff_result=result,
                    context=args.context,
                )
            print(json.dumps(output, indent=2))
            return 0 if result.passed else 1

        if args.command == "audit-layout":
            raw = json.loads(Path(args.hierarchy_json).read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                raise ValueError("Layout hierarchy JSON root must be an object")
            viewport = None
            if args.viewport_width is not None and args.viewport_height is not None:
                viewport = {
                    "x": 0.0,
                    "y": 0.0,
                    "width": args.viewport_width,
                    "height": args.viewport_height,
                }
            report = audit_layout_tree(raw, viewport=viewport)
            print(json.dumps(report, indent=2))
            return 0 if report["passed"] else 1

        if args.command == "vlm-prompt":
            payload = build_vlm_review_payload(
                baseline_path=args.baseline,
                candidate_path=args.candidate,
                mode=args.mode,
                context=args.context,
            )
            print(json.dumps(payload, indent=2))
            return 0
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        return _emit_error(exc)

    return 2


if __name__ == "__main__":
    sys.exit(main())
