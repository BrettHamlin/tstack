#!/usr/bin/env python3
"""Unit tests for run_gate.py and replay_history.py."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

GATE_DIR = Path(__file__).resolve().parent
TOOLS_ROOT = GATE_DIR.parent
sys.path.insert(0, str(GATE_DIR))
sys.path.insert(0, str(TOOLS_ROOT / "ios-visual-judge"))

import replay_history  # noqa: E402
import run_gate  # noqa: E402
from png_codec import RGBAImage, save_png  # noqa: E402


def _make_valid_contract() -> dict:
    def state_spec(desc: str) -> dict:
        return {
            "status": "required",
            "expectedBehavior": desc,
            "verification": ["Verify in UI snapshot"],
            "sourceIds": ["src-1"],
        }

    return {
        "schemaVersion": "1.0.0",
        "featureId": "FUB-1234",
        "title": "Contact Card Refresh",
        "platform": "ios",
        "sources": [{"id": "src-1", "kind": "ticket", "ref": "FUB-1234"}],
        "confidence": {"score": 0.95, "level": "high", "rationale": "Full spec provided."},
        "blockingOpenQuestions": [],
        "states": {
            "happy": state_spec("Shows contact details"),
            "loading": state_spec("Shows skeleton"),
            "empty": state_spec("Shows empty state"),
            "errorRetry": state_spec("Shows retry button"),
            "offline": state_spec("Shows offline banner"),
        },
        "appearance": {
            "darkMode": {
                "status": "required",
                "requirements": "Uses semantic tokens",
                "verification": ["Dark mode snapshot"],
                "sourceIds": ["src-1"],
            }
        },
        "accessibility": {
            "dynamicType": {
                "status": "required",
                "requirements": "Supports AX3",
                "verification": ["AX3 snapshot"],
                "sourceIds": ["src-1"],
            }
        },
        "permissions": [],
    }


def _solid_png(path: Path, r: int, g: int, b: int, width: int = 8, height: int = 8) -> None:
    pixels = bytes([r, g, b, 255] * (width * height))
    save_png(RGBAImage(width, height, pixels), path)


def _init_swift_repo(repo: Path) -> str:
    subprocess.run(["git", "init", str(repo)], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "test@example.com"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)

    (repo / "ContactViewModel.swift").write_text(
        "final class ContactViewModel: ObservableObject {\n    var name: String = \"\"\n}\n",
        encoding="utf-8",
    )
    (repo / "ParentView.swift").write_text(
        "struct ParentView: View {\n    var body: some View { ContactCardView() }\n}\n",
        encoding="utf-8",
    )
    (repo / "ContactCardView.swift").write_text(
        "struct ContactCardView: View {\n    @StateObject var vm = ContactViewModel()\n}\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-m", "Add ContactCardView"], check=True, capture_output=True)

    # Second commit modifying ContactCardView
    (repo / "ContactCardView.swift").write_text(
        "struct ContactCardView: View {\n    @StateObject var vm = ContactViewModel()\n    var subtitle: String = \"VIP\"\n}\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "-C", str(repo), "add", "ContactCardView.swift"], check=True)
    subprocess.run(["git", "-C", str(repo), "commit", "-m", "Update ContactCardView"], check=True, capture_output=True)

    proc = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip()


class TestRunGate(unittest.TestCase):
    def test_pass_all_stages(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "repo"
            _init_swift_repo(repo)

            contract_path = root / "feature-contract.json"
            contract_path.write_text(json.dumps(_make_valid_contract()), encoding="utf-8")

            snaps = root / "snapshots"
            (snaps / "before").mkdir(parents=True)
            (snaps / "after").mkdir(parents=True)
            _solid_png(snaps / "before" / "card.png", 20, 40, 60)
            _solid_png(snaps / "after" / "card.png", 20, 40, 60)

            layout_path = root / "layout.json"
            layout_path.write_text(
                json.dumps(
                    {
                        "id": "root",
                        "frame": {"x": 0, "y": 0, "width": 390, "height": 844},
                        "children": [
                            {
                                "id": "save_btn",
                                "role": "button",
                                "label": "Save",
                                "frame": {"x": 16, "y": 20, "width": 100, "height": 44},
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            out_dir = root / "out"
            receipt = run_gate.run_gate(
                mode="new-feature",
                contract_path=contract_path,
                repo=repo,
                diff_spec="HEAD~1..HEAD",
                snapshots_dir=snaps,
                layout_json=layout_path,
                out_dir=out_dir,
            )

            self.assertEqual(receipt["verdict"], "PASS")
            self.assertEqual(receipt["failureReasons"], [])
            self.assertEqual(receipt["stages"]["contract"]["status"], "PASS")
            self.assertEqual(receipt["stages"]["context"]["status"], "PASS")
            self.assertEqual(receipt["stages"]["context"]["changed_swift_files"], 1)
            self.assertGreaterEqual(receipt["stages"]["context"]["resolved_definitions"], 1)
            self.assertEqual(receipt["stages"]["visual"]["status"], "PASS")
            self.assertTrue((out_dir / "gate-receipt.json").is_file())
            self.assertTrue((out_dir / "gate-receipt.md").is_file())
            self.assertTrue((out_dir / "swift-context-bundle.md").is_file())

    def test_contract_block_missing_in_new_feature_mode(self) -> None:
        receipt = run_gate.run_gate(mode="new-feature", contract_path=None)
        self.assertEqual(receipt["verdict"], "BLOCK")
        self.assertEqual(receipt["stages"]["contract"]["status"], "BLOCK")
        self.assertTrue(any("missing feature-contract.json" in r for r in receipt["failureReasons"]))

    def test_contract_block_invalid_contract(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.json"
            bad.write_text(json.dumps({"schemaVersion": "1.0.0"}), encoding="utf-8")
            receipt = run_gate.run_gate(mode="new-feature", contract_path=bad)
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["contract"]["status"], "BLOCK")
            self.assertGreater(len(receipt["failureReasons"]), 0)

    def test_layout_block_overlapping_buttons(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            layout_path = Path(tmp) / "layout.json"
            layout_path.write_text(
                json.dumps(
                    {
                        "id": "root",
                        "frame": {"x": 0, "y": 0, "width": 390, "height": 844},
                        "children": [
                            {
                                "id": "btn_a",
                                "role": "button",
                                "label": "A",
                                "frame": {"x": 10, "y": 10, "width": 100, "height": 44},
                            },
                            {
                                "id": "btn_b",
                                "role": "button",
                                "label": "B",
                                "frame": {"x": 50, "y": 10, "width": 100, "height": 44},
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            receipt = run_gate.run_gate(mode="existing-feature", layout_json=layout_path)
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["visual"]["status"], "BLOCK")
            self.assertTrue(any("overlapping_frames" in r for r in receipt["failureReasons"]))

    def test_visual_diff_block(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            snaps = Path(tmp) / "snaps"
            snaps.mkdir()
            _solid_png(snaps / "home.before.png", 0, 0, 0)
            _solid_png(snaps / "home.after.png", 255, 255, 255)
            receipt = run_gate.run_gate(
                mode="existing-feature",
                snapshots_dir=snaps,
                max_changed_ratio=0.01,
            )
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["visual"]["status"], "BLOCK")
            self.assertTrue(any("failed diff" in r for r in receipt["failureReasons"]))

    def test_missing_snapshots_dir_blocks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "does-not-exist"
            receipt = run_gate.run_gate(mode="existing-feature", snapshots_dir=missing)
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["visual"]["status"], "BLOCK")
            self.assertTrue(any("does not exist" in r for r in receipt["failureReasons"]))

    def test_unpaired_snapshot_blocks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            snaps = Path(tmp) / "snaps"
            (snaps / "before").mkdir(parents=True)
            (snaps / "after").mkdir(parents=True)
            _solid_png(snaps / "before" / "card.png", 10, 20, 30)
            _solid_png(snaps / "after" / "card.png", 10, 20, 30)
            _solid_png(snaps / "before" / "orphan.png", 10, 20, 30)
            receipt = run_gate.run_gate(mode="existing-feature", snapshots_dir=snaps)
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["visual"]["status"], "BLOCK")
            self.assertTrue(any("unpaired snapshot" in r and "orphan.png" in r for r in receipt["failureReasons"]))

    def test_empty_snapshots_dir_blocks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            snaps = Path(tmp) / "empty_snaps"
            snaps.mkdir()
            receipt = run_gate.run_gate(mode="existing-feature", snapshots_dir=snaps)
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["visual"]["status"], "BLOCK")
            self.assertTrue(any("no snapshot pairs found" in r for r in receipt["failureReasons"]))

    def test_dimension_mismatch_has_distinct_message(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            snaps = Path(tmp) / "snaps"
            snaps.mkdir()
            _solid_png(snaps / "home.before.png", 10, 20, 30, width=8, height=8)
            _solid_png(snaps / "home.after.png", 10, 20, 30, width=16, height=8)
            receipt = run_gate.run_gate(mode="existing-feature", snapshots_dir=snaps)
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertTrue(any("dimension mismatch" in r for r in receipt["failureReasons"]))

    def test_zero_stages_ran_blocks(self) -> None:
        receipt = run_gate.run_gate(mode="existing-feature")
        self.assertEqual(receipt["verdict"], "BLOCK")
        self.assertTrue(any("no_verification_stages_ran" in r for r in receipt["failureReasons"]))

    def test_corrupt_png_writes_block_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            snaps = root / "snaps"
            snaps.mkdir()
            (snaps / "broken.before.png").write_bytes(b"not a png")
            (snaps / "broken.after.png").write_bytes(b"not a png either")
            out_dir = root / "out"
            receipt = run_gate.run_gate(
                mode="existing-feature",
                snapshots_dir=snaps,
                out_dir=out_dir,
            )
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["visual"]["status"], "BLOCK")
            self.assertTrue(any("failed to decode/compare" in r for r in receipt["failureReasons"]))
            self.assertTrue((out_dir / "gate-receipt.json").is_file())
            self.assertTrue((out_dir / "gate-receipt.md").is_file())
            saved = json.loads((out_dir / "gate-receipt.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["verdict"], "BLOCK")

    def test_corrupt_layout_json_writes_block_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad_layout = root / "bad-layout.json"
            bad_layout.write_text("{not valid json", encoding="utf-8")
            out_dir = root / "out"
            receipt = run_gate.run_gate(
                mode="existing-feature",
                layout_json=bad_layout,
                out_dir=out_dir,
            )
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["visual"]["status"], "BLOCK")
            self.assertTrue(any("failed to read/parse layout JSON" in r for r in receipt["failureReasons"]))
            self.assertTrue((out_dir / "gate-receipt.json").is_file())
            self.assertTrue((out_dir / "gate-receipt.md").is_file())

    def test_non_object_contract_json_writes_block_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad_contract = root / "feature-contract.json"
            bad_contract.write_text("[]", encoding="utf-8")
            out_dir = root / "out"
            receipt = run_gate.run_gate(
                mode="new-feature",
                contract_path=bad_contract,
                out_dir=out_dir,
            )
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["contract"]["status"], "BLOCK")
            self.assertIsNone(receipt["stages"]["contract"]["featureId"])
            self.assertTrue((out_dir / "gate-receipt.json").is_file())
            self.assertTrue((out_dir / "gate-receipt.md").is_file())

    def test_invalid_utf8_contract_writes_block_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad_contract = root / "feature-contract.json"
            bad_contract.write_bytes(b"\xff\xfe")
            out_dir = root / "out"
            receipt = run_gate.run_gate(
                mode="new-feature",
                contract_path=bad_contract,
                out_dir=out_dir,
            )
            self.assertEqual(receipt["verdict"], "BLOCK")
            self.assertEqual(receipt["stages"]["contract"]["status"], "BLOCK")
            self.assertTrue((out_dir / "gate-receipt.json").is_file())
            self.assertTrue((out_dir / "gate-receipt.md").is_file())


class TestReplayHistory(unittest.TestCase):
    def test_replay_commits(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            head_sha = _init_swift_repo(repo)
            commits = replay_history.find_recent_swift_commits(repo, 2)
            self.assertEqual(len(commits), 2)
            self.assertEqual(commits[0], head_sha)

            summary = replay_history.replay_commits(repo, commits)
            self.assertEqual(summary["errors"], 0)
            self.assertEqual(summary["commits_replayed"], 2)
            self.assertGreaterEqual(summary["total_changed_swift_files"], 2)
            self.assertGreaterEqual(summary["total_resolved_definitions"], 1)
            self.assertGreaterEqual(summary["total_reverse_references"], 1)

            md = replay_history.render_markdown(summary)
            self.assertIn("Historical MR Replay Summary", md)


if __name__ == "__main__":
    unittest.main()
