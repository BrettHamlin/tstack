#!/usr/bin/env python3
"""Unit tests for tools/ios-visual-judge."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOL_DIR))

from png_codec import RGBAImage, decode_png, encode_png, load_png, save_png
from visual_judge import (
    VLM_REVIEW_SCHEMA,
    audit_layout_tree,
    build_vlm_review_payload,
    compare_images,
)


def _solid_image(width: int, height: int, rgba: tuple[int, int, int, int]) -> RGBAImage:
    return RGBAImage(width=width, height=height, pixels=bytes(rgba) * (width * height))


class PngCodecTests(unittest.TestCase):
    def test_roundtrip_rgba_png(self) -> None:
        img = _solid_image(8, 6, (12, 128, 240, 255))
        encoded = encode_png(img)
        decoded = decode_png(encoded)
        self.assertEqual(decoded.width, 8)
        self.assertEqual(decoded.height, 6)
        self.assertEqual(decoded.pixel_at(3, 4), (12, 128, 240, 255))


class VisualDiffTests(unittest.TestCase):
    def test_identical_images_pass(self) -> None:
        a = _solid_image(10, 10, (255, 255, 255, 255))
        b = _solid_image(10, 10, (255, 255, 255, 255))
        res = compare_images(a, b)
        self.assertTrue(res.passed)
        self.assertTrue(res.dimensions_match)
        self.assertEqual(res.changed_pixels, 0)
        self.assertEqual(res.perceptual_changed_pixels, 0)
        self.assertIsNone(res.psnr_db)

    def test_changed_region_fails_and_writes_diff_png(self) -> None:
        a = _solid_image(10, 10, (255, 255, 255, 255))
        pixels = bytearray(a.pixels)
        # Paint 20 pixels pure red (20% of image)
        for i in range(20):
            pixels[i * 4 : i * 4 + 4] = bytes((255, 0, 0, 255))
        b = RGBAImage(10, 10, bytes(pixels))

        with tempfile.TemporaryDirectory() as tmp:
            diff_path = Path(tmp) / "diff.png"
            res = compare_images(a, b, max_changed_ratio=0.05, diff_out_path=diff_path)
            self.assertFalse(res.passed)
            self.assertEqual(res.changed_pixels, 20)
            self.assertAlmostEqual(res.perceptual_changed_ratio, 0.2, places=4)
            self.assertTrue(diff_path.exists())
            diff_img = load_png(diff_path)
            self.assertEqual((diff_img.width, diff_img.height), (10, 10))
            self.assertEqual(diff_img.pixel_at(0, 0), (255, 48, 48, 255))

    def test_dimension_mismatch_fails(self) -> None:
        a = _solid_image(10, 10, (0, 0, 0, 255))
        b = _solid_image(12, 10, (0, 0, 0, 255))
        res = compare_images(a, b)
        self.assertFalse(res.dimensions_match)
        self.assertFalse(res.passed)
        self.assertEqual(res.changed_pixels, 20)

    def test_vlm_prompt_payload_contains_schema_and_checks(self) -> None:
        a = _solid_image(4, 4, (20, 20, 20, 255))
        res = compare_images(a, a)
        payload = build_vlm_review_payload(
            "figma.png", "rendered.png", mode="figma", diff_result=res, context="Inbox header"
        )
        self.assertEqual(payload["mode"], "figma")
        self.assertEqual(payload["response_schema"], VLM_REVIEW_SCHEMA)
        for check in (
            "clipping",
            "overlap",
            "contrast",
            "dynamic_type_truncation",
            "dark_mode_tokens",
            "figma_fidelity",
        ):
            self.assertIn(check, payload["prompt"])


class LayoutAuditTests(unittest.TestCase):
    def test_clean_hierarchy_passes(self) -> None:
        tree = {
            "id": "screen",
            "role": "window",
            "frame": {"x": 0, "y": 0, "width": 390, "height": 844},
            "children": [
                {
                    "id": "save_btn",
                    "role": "button",
                    "accessibilityLabel": "Save",
                    "frame": {"x": 16, "y": 100, "width": 160, "height": 44},
                },
                {
                    "id": "cancel_btn",
                    "role": "button",
                    "accessibilityLabel": "Cancel",
                    "frame": {"x": 200, "y": 100, "width": 160, "height": 44},
                },
            ],
        }
        report = audit_layout_tree(tree)
        self.assertTrue(report["passed"])
        self.assertEqual(report["issue_count"], 0)

    def test_flags_all_four_layout_rules(self) -> None:
        tree = {
            "id": "screen",
            "role": "window",
            "frame": {"x": 0, "y": 0, "width": 375, "height": 667},
            "children": [
                {
                    "id": "btn_a",
                    "role": "button",
                    "accessibilityLabel": "Primary",
                    "frame": {"x": 16, "y": 100, "width": 180, "height": 44},
                },
                {
                    "id": "btn_b",
                    "role": "button",
                    "accessibilityLabel": "Secondary",
                    "frame": {"x": 150, "y": 110, "width": 180, "height": 44},
                },
                {
                    "id": "zero_btn",
                    "role": "button",
                    "accessibilityLabel": "Hidden Size",
                    "frame": {"x": 16, "y": 200, "width": 0, "height": 44},
                },
                {
                    "id": "unlabeled_clipped_btn",
                    "role": "button",
                    "frame": {"x": 300, "y": 300, "width": 120, "height": 44},
                },
            ],
        }
        report = audit_layout_tree(tree)
        self.assertFalse(report["passed"])
        rules = {issue["rule"] for issue in report["issues"]}
        self.assertEqual(
            rules,
            {
                "overlapping_frames",
                "zero_size_interactive",
                "missing_accessibility_label",
                "out_of_bounds_clipping",
            },
        )


class CliIntegrationTests(unittest.TestCase):
    def test_cli_diff_with_vlm_prompt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p1 = Path(tmp) / "a.png"
            p2 = Path(tmp) / "b.png"
            save_png(_solid_image(6, 6, (40, 80, 120, 255)), p1)
            save_png(_solid_image(6, 6, (40, 80, 120, 255)), p2)
            proc = subprocess.run(
                [
                    sys.executable,
                    str(TOOL_DIR / "visual_judge.py"),
                    "diff",
                    str(p1),
                    str(p2),
                    "--emit-vlm-prompt",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            data = json.loads(proc.stdout)
            self.assertTrue(data["diff"]["passed"])
            self.assertIn("vlm_review", data)


if __name__ == "__main__":
    unittest.main()
