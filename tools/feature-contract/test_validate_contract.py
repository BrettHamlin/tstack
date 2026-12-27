#!/usr/bin/env python3
"""Unit tests for Universal UI Feature Contract Validator and schema parity."""

from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path

from validate_contract import main, validate_contract

SCHEMA_PATH = Path(__file__).resolve().parents[3] / "b-stack" / "contracts" / "ui-feature-contract.schema.json"


def make_valid_contract() -> dict:
    return {
        "schemaVersion": "1.0.0",
        "featureId": "FEAT-101",
        "title": "Saved Filters Sheet",
        "platform": "ios",
        "summary": "Allows agents to view and manage saved filters.",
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
                "uiElements": ["SavedFilterRow", "CreateFilterButton"],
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
            "custom": [
                {
                    "name": "partialFailure",
                    "status": "required",
                    "trigger": "Background sync fails while cached filters exist",
                    "expectedBehavior": "Keeps cached list visible and shows subtle sync warning.",
                    "verification": ["Unit test covers partialFailure banner"],
                    "sourceIds": ["src-ticket"],
                }
            ],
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
    def test_valid_contract_with_custom_state_passes(self) -> None:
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

    def test_unhashable_enum_values_do_not_crash(self) -> None:
        c = make_valid_contract()
        c["platform"] = ["ios"]
        c["confidence"]["level"] = {"high": True}
        c["states"]["happy"]["status"] = ["required"]
        errors = validate_contract(c)
        self.assertTrue(any("platform must be one of" in e for e in errors))
        self.assertTrue(any("confidence.level must be one of" in e for e in errors))
        self.assertTrue(any("states.happy.status must be one of" in e for e in errors))

    def test_additional_properties_and_optional_field_types_enforced(self) -> None:
        c = make_valid_contract()
        c["unexpectedTopLevel"] = True
        c["summary"] = 123
        c["states"]["happy"]["uiElements"] = [123]
        c["states"]["happy"]["extraField"] = "nope"
        errors = validate_contract(c)
        self.assertTrue(any("unexpectedTopLevel is not an allowed property" in e for e in errors))
        self.assertTrue(any("summary must be a string" in e for e in errors))
        self.assertTrue(any("states.happy.uiElements must be a list of non-empty strings" in e for e in errors))
        self.assertTrue(any("states.happy.extraField is not an allowed property" in e for e in errors))

    def test_schema_parity_and_custom_state_definition(self) -> None:
        if not SCHEMA_PATH.is_file():
            self.skipTest(f"Schema not found at {SCHEMA_PATH}")
        schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
        # Verify customStateSpec exists and is referenced directly (not allOf with additionalProperties: false)
        self.assertIn("customStateSpec", schema["$defs"])
        self.assertEqual(
            schema["properties"]["states"]["properties"]["custom"]["items"],
            {"$ref": "#/$defs/customStateSpec"},
        )
        # If jsonschema is installed, validate fixture directly against the Draft 2020-12 schema
        try:
            import jsonschema  # type: ignore
        except ImportError:
            return
        jsonschema.validate(instance=make_valid_contract(), schema=schema)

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
