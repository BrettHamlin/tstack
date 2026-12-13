#!/usr/bin/env python3
"""Unit tests for Universal UI Feature Contract Validator."""

from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path

from validate_contract import main, validate_contract


def make_valid_contract() -> dict:
    return {
        "schemaVersion": "1.0.0",
        "featureId": "FEAT-101",
        "title": "Saved Filters Sheet",
        "platform": "ios",
        "sources": [
            {"id": "src-ticket", "kind": "ticket", "ref": "FEAT-101"},
            {"id": "src-figma", "kind": "figma", "ref": "https://figma.com/file/abc"},
        ],
        "confidence": {
            "score": 0.92,
            "level": "high",
            "rationale": "All states grounded in ticket and Figma.",
        },
        "blockingOpenQuestions": [],
        "states": {
            "happy": {
                "status": "required",
                "expectedBehavior": "Displays saved filter rows.",
                "verification": ["Snapshot test renders populated list"],
                "sourceIds": ["src-ticket", "src-figma"],
            },
            "loading": {
                "status": "required",
                "expectedBehavior": "Displays skeleton rows while fetching.",
                "verification": ["Preview/snapshot in loading state"],
                "sourceIds": ["src-figma"],
            },
            "empty": {
                "status": "required",
                "expectedBehavior": "Shows empty illustration and create button.",
                "verification": ["Snapshot test renders empty view"],
                "sourceIds": ["src-figma"],
            },
            "errorRetry": {
                "status": "required",
                "expectedBehavior": "Shows error banner with Retry action.",
                "recoveryAction": "Tap Retry to re-fetch filters.",
                "verification": ["Unit test verifies retry triggers fetch"],
                "sourceIds": ["src-ticket"],
            },
            "offline": {
                "status": "required",
                "expectedBehavior": "Shows cached filters and offline notice.",
                "verification": ["Unit test verifies cached fallback"],
                "sourceIds": ["src-ticket"],
            },
        },
        "appearance": {
            "darkMode": {
                "status": "required",
                "requirements": "Uses semantic surface and label colors.",
                "verification": ["Dark mode snapshot matches tokens"],
                "sourceIds": ["src-figma"],
            }
        },
        "accessibility": {
            "dynamicType": {
                "status": "required",
                "requirements": "No text truncation up to AX3.",
                "verification": ["AX3 snapshot check"],
                "sourceIds": ["src-figma"],
            }
        },
        "permissions": [
            {
                "name": "notifications",
                "required": False,
                "deniedBehavior": "Hides alert badge toggle without blocking sheet.",
                "sourceIds": ["src-ticket"],
            }
        ],
    }


class TestFeatureContractValidator(unittest.TestCase):
    def test_valid_contract_passes(self) -> None:
        errors = validate_contract(make_valid_contract())
        self.assertEqual(errors, [])

    def test_missing_required_state_fails(self) -> None:
        c = make_valid_contract()
        del c["states"]["offline"]
        errors = validate_contract(c)
        self.assertTrue(any("states.offline is required" in e for e in errors))

    def test_ungrounded_source_id_fails(self) -> None:
        c = make_valid_contract()
        c["states"]["empty"]["sourceIds"] = ["src-nonexistent"]
        errors = validate_contract(c)
        self.assertTrue(any("unknown source ID 'src-nonexistent'" in e for e in errors))

    def test_open_blocking_question_fails_by_default_and_passes_with_flag(self) -> None:
        c = make_valid_contract()
        c["blockingOpenQuestions"] = [
            {
                "id": "q-1",
                "question": "Should expired filters auto-delete?",
                "impact": "Changes empty state copy",
                "status": "open",
            }
        ]
        errors = validate_contract(c)
        self.assertTrue(any("still open" in e for e in errors))
        self.assertEqual(validate_contract(c, allow_open_questions=True), [])

    def test_not_applicable_requires_reason(self) -> None:
        c = make_valid_contract()
        c["states"]["offline"]["status"] = "not_applicable"
        errors = validate_contract(c)
        self.assertTrue(any("notApplicableReason is required" in e for e in errors))

        c2 = copy.deepcopy(c)
        c2["states"]["offline"]["notApplicableReason"] = "Feature is local-only."
        self.assertEqual(validate_contract(c2), [])

    def test_cli_exit_codes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            valid_path = Path(tmp) / "valid.json"
            valid_path.write_text(json.dumps(make_valid_contract()), encoding="utf-8")
            self.assertEqual(main([str(valid_path), "--json"]), 0)

            bad = make_valid_contract()
            del bad["appearance"]["darkMode"]
            bad_path = Path(tmp) / "bad.json"
            bad_path.write_text(json.dumps(bad), encoding="utf-8")
            self.assertEqual(main([str(bad_path), "--json"]), 1)


if __name__ == "__main__":
    unittest.main()
