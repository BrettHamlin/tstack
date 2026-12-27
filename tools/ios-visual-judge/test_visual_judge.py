#!/usr/bin/env python3
"""Unit tests for tools/ios-visual-judge."""

from __future__ import annotations

import json
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

TOOL_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOL_DIR))

from png_codec import (
    PNG_SIGNATURE,
    RGBAImage,
    _png_chunk,
    decode_png,
    encode_png,
    load_png,
    save_png,
)
from visual_judge import (
    VLM_REVIEW_SCHEMA,
    audit_layout_tree,
    build_vlm_review_payload,
    compare_images,
)


def _solid_image(width: int, height: int, rgba: tuple[int, int, int, int]) -> RGBAImage:
    return RGBAImage(width=width, height=height, pixels=bytes(rgba) * (width * height))


def _build_raw_png(
    width: int,
    height: int,
    bit_depth: int,
    color_type: int,
    scanlines: bytes,
    palette: bytes | None = None,
    trns: bytes | None = None,
) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0, 0)
    chunks = [PNG_SIGNATURE, _png_chunk(b"IHDR", ihdr)]
    if palette is not None:
        chunks.append(_png_chunk(b"PLTE", palette))
    if trns is not None:
        chunks.append(_png_chunk(b"tRNS", trns))
    chunks.append(_png_chunk(b"IDAT", zlib.compress(scanlines)))
    chunks.append(_png_chunk(b"IEND", b""))
    return b"".join(chunks)


class PngCodecTests(unittest.TestCase):
    def test_roundtrip_rgba_png(self) -> None:
        img = _solid_image(8, 6, (12, 128, 240, 255))
        encoded = encode_png(img)
        decoded = decode_png(encoded)
        self.assertEqual(decoded.width, 8)
        self.assertEqual(decoded.height, 6)
        self.assertEqual(decoded.pixel_at(3, 4), (12, 128, 240, 255))

    def test_decode_16bit_rgba_png(self) -> None:
        # 2x1 16-bit RGBA with Sub filter (filter_type=1)
        px0 = struct.pack(">HHHH", 0x1234, 0x5678, 0x9ABC, 0xFFFF)
        px1 = struct.pack(">HHHH", 0x0000, 0x0000, 0x0000, 0x0000)  # delta 0 => same as px0
        scanline = b"\x01" + px0 + px1
        raw_png = _build_raw_png(2, 1, 16, 6, scanline)
        decoded = decode_png(raw_png)
        self.assertEqual(decoded.pixel_at(0, 0), (0x12, 0x56, 0x9A, 0xFF))
        self.assertEqual(decoded.pixel_at(1, 0), (0x12, 0x56, 0x9A, 0xFF))

    def test_decode_sub8bit_grayscale_with_trns(self) -> None:
        # 2x1 4-bit grayscale: pixel 0 = 0 (transparent via tRNS=0), pixel 1 = 15 (white, opaque)
        scanline = b"\x00" + bytes([0x0F])
        trns = struct.pack(">H", 0)
        raw_png = _build_raw_png(2, 1, 4, 0, scanline, trns=trns)
        decoded = decode_png(raw_png)
        self.assertEqual(decoded.pixel_at(0, 0), (0, 0, 0, 0))
        self.assertEqual(decoded.pixel_at(1, 0), (255, 255, 255, 255))

    def test_decode_rgb_with_trns(self) -> None:
        # 2x1 8-bit RGB: pixel 0 matches tRNS key (10, 20, 30) -> alpha 0
        scanline = b"\x00" + bytes([10, 20, 30, 40, 50, 60])
        trns = struct.pack(">HHH", 10, 20, 30)
        raw_png = _build_raw_png(2, 1, 8, 2, scanline, trns=trns)
        decoded = decode_png(raw_png)
        self.assertEqual(decoded.pixel_at(0, 0), (10, 20, 30, 0))
        self.assertEqual(decoded.pixel_at(1, 0), (40, 50, 60, 255))

    def test_decode_sub8bit_palette_and_bounds_guard(self) -> None:
        # 2x1 1-bit palette: idx 0 -> red, idx 1 -> green
        palette = bytes([255, 0, 0, 0, 255, 0])
        scanline = b"\x00" + bytes([0b01000000])
        raw_png = _build_raw_png(2, 1, 1, 3, scanline, palette=palette)
        decoded = decode_png(raw_png)
        self.assertEqual(decoded.pixel_at(0, 0), (255, 0, 0, 255))
        self.assertEqual(decoded.pixel_at(1, 0), (0, 255, 0, 255))

        # Out-of-bounds palette index must raise ValueError
        bad_png = _build_raw_png(1, 1, 8, 3, b"\x00\x05", palette=palette)
        with self.assertRaises(ValueError):
            decode_png(bad_png)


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
    def test_clean_hierarchy_with_xcuitest_frame_strings_passes(self) -> None:
        tree = {
            "id": "screen",
            "role": "window",
            "frame": "{{0, 0}, {390, 844}}",
            "children": [
                {
                    "id": "save_btn",
                    "role": "button",
                    "accessibilityLabel": "Save",
                    "frame": "{{16, 100}, {160, 44}}",
                },
                {
                    "id": "cancel_btn",
                    "role": "button",
                    "accessibilityLabel": "Cancel",
                    "frame": "{{200, 100}, {160, 44}}",
                },
            ],
        }
        report = audit_layout_tree(tree)
        self.assertTrue(report["passed"])
        self.assertEqual(report["frames_parsed"], 3)
        self.assertEqual(report["interactive_count"], 2)

    def test_unparseable_frames_fail_instead_of_silently_passing(self) -> None:
        tree = {
            "id": "screen",
            "role": "window",
            "frame": "not-a-frame",
            "children": [{"id": "btn", "role": "button", "label": "Go"}],
        }
        report = audit_layout_tree(tree)
        self.assertFalse(report["passed"])
        self.assertEqual(report["frames_parsed"], 0)
        rules = {i["rule"] for i in report["issues"]}
        self.assertIn("unparseable_hierarchy", rules)

    def test_scroll_view_content_not_flagged_as_viewport_clipping(self) -> None:
        tree = {
            "id": "screen",
            "role": "window",
            "frame": {"x": 0, "y": 0, "width": 390, "height": 844},
            "children": [
                {
                    "id": "list",
                    "role": "ScrollView",
                    "frame": {"x": 0, "y": 0, "width": 390, "height": 844},
                    "children": [
                        {
                            "id": "offscreen_row",
                            "role": "button",
                            "accessibilityLabel": "Row 20",
                            "frame": {"x": 16, "y": 1200, "width": 358, "height": 44},
                        }
                    ],
                }
            ],
        }
        report = audit_layout_tree(tree)
        self.assertTrue(report["passed"], msg=report["issues"])

    def test_clips_to_bounds_parent_flags_overflowing_child(self) -> None:
        tree = {
            "id": "screen",
            "role": "window",
            "frame": {"x": 0, "y": 0, "width": 390, "height": 844},
            "children": [
                {
                    "id": "card",
                    "role": "view",
                    "clipsToBounds": True,
                    "frame": {"x": 16, "y": 100, "width": 100, "height": 60},
                    "children": [
                        {
                            "id": "overflow_btn",
                            "role": "button",
                            "accessibilityLabel": "Overflow",
                            "frame": {"x": 16, "y": 100, "width": 150, "height": 44},
                        }
                    ],
                }
            ],
        }
        report = audit_layout_tree(tree)
        self.assertFalse(report["passed"])
        self.assertEqual(report["issues"][0]["rule"], "out_of_bounds_clipping")

    def test_global_overlap_across_containers_and_alpha_zero_ignored(self) -> None:
        tree = {
            "id": "screen",
            "role": "window",
            "frame": {"x": 0, "y": 0, "width": 390, "height": 844},
            "children": [
                {
                    "id": "container_a",
                    "role": "view",
                    "frame": {"x": 0, "y": 0, "width": 390, "height": 200},
                    "children": [
                        {
                            "id": "btn_a",
                            "role": "button",
                            "accessibilityLabel": "A",
                            "frame": {"x": 20, "y": 100, "width": 120, "height": 44},
                        }
                    ],
                },
                {
                    "id": "container_b",
                    "role": "view",
                    "frame": {"x": 0, "y": 0, "width": 390, "height": 200},
                    "children": [
                        {
                            "id": "btn_b",
                            "role": "button",
                            "accessibilityLabel": "B",
                            "frame": {"x": 80, "y": 110, "width": 120, "height": 44},
                        }
                    ],
                },
                {
                    "id": "invisible_container",
                    "role": "view",
                    "alpha": 0.0,
                    "frame": {"x": 0, "y": 0, "width": 390, "height": 200},
                    "children": [
                        {
                            "id": "invisible_btn",
                            "role": "button",
                            "frame": {"x": 20, "y": 100, "width": 0, "height": 0},
                        }
                    ],
                },
            ],
        }
        report = audit_layout_tree(tree)
        self.assertFalse(report["passed"])
        # Only btn_a vs btn_b overlap should be reported; invisible_btn must be ignored
        self.assertEqual(len(report["issues"]), 1)
        self.assertEqual(report["issues"][0]["rule"], "overlapping_frames")
        self.assertEqual(report["issues"][0]["node_id"], "btn_a")
        self.assertEqual(report["issues"][0]["other_node_id"], "btn_b")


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

    def test_cli_returns_exit_code_2_with_json_error_on_bad_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad_png = Path(tmp) / "bad.png"
            bad_png.write_bytes(b"not a png")
            proc_png = subprocess.run(
                [
                    sys.executable,
                    str(TOOL_DIR / "visual_judge.py"),
                    "diff",
                    str(bad_png),
                    str(bad_png),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_png.returncode, 2)
            err_png = json.loads(proc_png.stdout)
            self.assertIn("error", err_png)

            bad_json = Path(tmp) / "array.json"
            bad_json.write_text("[1, 2, 3]", encoding="utf-8")
            proc_json = subprocess.run(
                [
                    sys.executable,
                    str(TOOL_DIR / "visual_judge.py"),
                    "audit-layout",
                    str(bad_json),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 2)
            err_json = json.loads(proc_json.stdout)
            self.assertIn("error", err_json)


if __name__ == "__main__":
    unittest.main()
