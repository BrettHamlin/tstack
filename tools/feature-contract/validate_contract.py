#!/usr/bin/env python3
"""Deterministic CLI validator for Universal UI Feature Contracts.

Validates a contract JSON file against the Universal UI Feature Contract rules:
- Schema version, required top-level fields, and enum values
- All required states (happy, loading, empty, errorRetry, offline)
- Dark mode, dynamic type, and permissions
- Grounding: every state, capability, and permission must cite existing source IDs
- Blocking open questions check (fails by default if any open blocking question remains)
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

REQUIRED_TOP_LEVEL = (
    "schemaVersion",
    "featureId",
    "title",
    "platform",
    "sources",
    "confidence",
    "blockingOpenQuestions",
    "states",
    "appearance",
    "accessibility",
    "permissions",
)

REQUIRED_STATES = ("happy", "loading", "empty", "errorRetry", "offline")
VALID_PLATFORMS = {"ios", "android", "web", "desktop", "cross-platform"}
VALID_SOURCE_KINDS = {"ticket", "figma", "doc", "code", "pr", "slack", "spec", "other"}
VALID_CONFIDENCE_LEVELS = {"high", "medium", "low"}
VALID_STATE_STATUSES = {"required", "not_applicable"}
VALID_QUESTION_STATUSES = {"open", "resolved", "waived"}


def _non_empty_str(value: Any) -> bool:
    return isinstance(value, str) and len(value.strip()) > 0


def _validate_source_ids(
    source_ids: Any, known_ids: set[str], path: str, errors: list[str]
) -> None:
    if not isinstance(source_ids, list) or len(source_ids) == 0:
        errors.append(f"{path}.sourceIds must be a non-empty list of source IDs")
        return
    for sid in source_ids:
        if not _non_empty_str(sid):
            errors.append(f"{path}.sourceIds contains an empty or non-string ID")
        elif sid not in known_ids:
            errors.append(f"{path}.sourceIds references unknown source ID '{sid}'")


def _validate_state_spec(spec: Any, known_ids: set[str], path: str, errors: list[str]) -> None:
    if not isinstance(spec, dict):
        errors.append(f"{path} must be an object")
        return
    status = spec.get("status")
    if status not in VALID_STATE_STATUSES:
        errors.append(f"{path}.status must be one of {sorted(VALID_STATE_STATUSES)}")
    if status == "not_applicable" and not _non_empty_str(spec.get("notApplicableReason")):
        errors.append(f"{path}.notApplicableReason is required when status is 'not_applicable'")
    if not _non_empty_str(spec.get("expectedBehavior")):
        errors.append(f"{path}.expectedBehavior must be a non-empty string")
    verification = spec.get("verification")
    if not isinstance(verification, list) or len(verification) == 0 or not all(
        _non_empty_str(v) for v in verification
    ):
        errors.append(f"{path}.verification must be a non-empty list of strings")
    _validate_source_ids(spec.get("sourceIds"), known_ids, path, errors)


def _validate_capability_spec(
    spec: Any, known_ids: set[str], path: str, errors: list[str]
) -> None:
    if not isinstance(spec, dict):
        errors.append(f"{path} must be an object")
        return
    status = spec.get("status")
    if status not in VALID_STATE_STATUSES:
        errors.append(f"{path}.status must be one of {sorted(VALID_STATE_STATUSES)}")
    if status == "not_applicable" and not _non_empty_str(spec.get("notApplicableReason")):
        errors.append(f"{path}.notApplicableReason is required when status is 'not_applicable'")
    if not _non_empty_str(spec.get("requirements")):
        errors.append(f"{path}.requirements must be a non-empty string")
    verification = spec.get("verification")
    if not isinstance(verification, list) or len(verification) == 0 or not all(
        _non_empty_str(v) for v in verification
    ):
        errors.append(f"{path}.verification must be a non-empty list of strings")
    _validate_source_ids(spec.get("sourceIds"), known_ids, path, errors)


def validate_contract(
    contract: Any,
    *,
    allow_open_questions: bool = False,
    min_confidence: float = 0.0,
) -> list[str]:
    """Return a list of validation error messages. Empty list means valid."""
    errors: list[str] = []
    if not isinstance(contract, dict):
        return ["Contract root must be a JSON object"]

    for field in REQUIRED_TOP_LEVEL:
        if field not in contract:
            errors.append(f"Missing required top-level field '{field}'")

    if contract.get("schemaVersion") != "1.0.0":
        errors.append("schemaVersion must be '1.0.0'")
    if not _non_empty_str(contract.get("featureId")):
        errors.append("featureId must be a non-empty string")
    if not _non_empty_str(contract.get("title")):
        errors.append("title must be a non-empty string")
    if contract.get("platform") not in VALID_PLATFORMS:
        errors.append(f"platform must be one of {sorted(VALID_PLATFORMS)}")

    # Sources
    known_source_ids: set[str] = set()
    sources = contract.get("sources")
    if not isinstance(sources, list) or len(sources) == 0:
        errors.append("sources must be a non-empty list")
    else:
        for idx, src in enumerate(sources):
            p = f"sources[{idx}]"
            if not isinstance(src, dict):
                errors.append(f"{p} must be an object")
                continue
            sid = src.get("id")
            if not _non_empty_str(sid):
                errors.append(f"{p}.id must be a non-empty string")
            elif sid in known_source_ids:
                errors.append(f"{p}.id '{sid}' is duplicated")
            else:
                known_source_ids.add(sid)
            if src.get("kind") not in VALID_SOURCE_KINDS:
                errors.append(f"{p}.kind must be one of {sorted(VALID_SOURCE_KINDS)}")
            if not _non_empty_str(src.get("ref")):
                errors.append(f"{p}.ref must be a non-empty string")

    # Confidence
    confidence = contract.get("confidence")
    if not isinstance(confidence, dict):
        errors.append("confidence must be an object")
    else:
        score = confidence.get("score")
        if not isinstance(score, (int, float)) or isinstance(score, bool) or not (0 <= score <= 1):
            errors.append("confidence.score must be a number between 0 and 1")
        elif score < min_confidence:
            errors.append(f"confidence.score {score} is below minimum threshold {min_confidence}")
        if confidence.get("level") not in VALID_CONFIDENCE_LEVELS:
            errors.append(f"confidence.level must be one of {sorted(VALID_CONFIDENCE_LEVELS)}")
        if not _non_empty_str(confidence.get("rationale")):
            errors.append("confidence.rationale must be a non-empty string")

    # Blocking open questions
    questions = contract.get("blockingOpenQuestions")
    if not isinstance(questions, list):
        errors.append("blockingOpenQuestions must be a list")
    else:
        for idx, q in enumerate(questions):
            p = f"blockingOpenQuestions[{idx}]"
            if not isinstance(q, dict):
                errors.append(f"{p} must be an object")
                continue
            for k in ("id", "question", "impact"):
                if not _non_empty_str(q.get(k)):
                    errors.append(f"{p}.{k} must be a non-empty string")
            qstatus = q.get("status")
            if qstatus not in VALID_QUESTION_STATUSES:
                errors.append(f"{p}.status must be one of {sorted(VALID_QUESTION_STATUSES)}")
            elif qstatus == "open" and not allow_open_questions:
                errors.append(
                    f"{p} ('{q.get('id', '?')}') is still open and blocks autonomous execution"
                )

    # States
    states = contract.get("states")
    if not isinstance(states, dict):
        errors.append("states must be an object")
    else:
        for state_name in REQUIRED_STATES:
            if state_name not in states:
                errors.append(f"states.{state_name} is required")
            else:
                _validate_state_spec(states[state_name], known_source_ids, f"states.{state_name}", errors)
        custom = states.get("custom")
        if custom is not None:
            if not isinstance(custom, list):
                errors.append("states.custom must be a list")
            else:
                for idx, item in enumerate(custom):
                    if not isinstance(item, dict) or not _non_empty_str(item.get("name")):
                        errors.append(f"states.custom[{idx}].name must be a non-empty string")
                    _validate_state_spec(item, known_source_ids, f"states.custom[{idx}]", errors)

    # Appearance (dark mode)
    appearance = contract.get("appearance")
    if not isinstance(appearance, dict) or "darkMode" not in appearance:
        errors.append("appearance.darkMode is required")
    else:
        _validate_capability_spec(
            appearance["darkMode"], known_source_ids, "appearance.darkMode", errors
        )

    # Accessibility (dynamic type)
    accessibility = contract.get("accessibility")
    if not isinstance(accessibility, dict) or "dynamicType" not in accessibility:
        errors.append("accessibility.dynamicType is required")
    else:
        _validate_capability_spec(
            accessibility["dynamicType"], known_source_ids, "accessibility.dynamicType", errors
        )
        if "voiceOver" in accessibility:
            _validate_capability_spec(
                accessibility["voiceOver"], known_source_ids, "accessibility.voiceOver", errors
            )

    # Permissions
    permissions = contract.get("permissions")
    if not isinstance(permissions, list):
        errors.append("permissions must be a list")
    else:
        for idx, perm in enumerate(permissions):
            p = f"permissions[{idx}]"
            if not isinstance(perm, dict):
                errors.append(f"{p} must be an object")
                continue
            if not _non_empty_str(perm.get("name")):
                errors.append(f"{p}.name must be a non-empty string")
            if not isinstance(perm.get("required"), bool):
                errors.append(f"{p}.required must be a boolean")
            if not _non_empty_str(perm.get("deniedBehavior")):
                errors.append(f"{p}.deniedBehavior must be a non-empty string")
            _validate_source_ids(perm.get("sourceIds"), known_source_ids, p, errors)

    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate a Universal UI Feature Contract JSON.")
    parser.add_argument("contract", help="Path to contract JSON file.")
    parser.add_argument(
        "--allow-open-questions",
        action="store_true",
        help="Allow open blockingOpenQuestions without failing validation.",
    )
    parser.add_argument(
        "--min-confidence",
        type=float,
        default=0.0,
        help="Minimum confidence.score required (0.0 to 1.0).",
    )
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON result.")
    args = parser.parse_args(argv)

    path = Path(args.contract)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        err = [f"Failed to read/parse JSON: {exc}"]
        if args.as_json:
            print(json.dumps({"valid": False, "errors": err}, indent=2))
        else:
            print(f"INVALID: {err[0]}", file=sys.stderr)
        return 1

    errors = validate_contract(
        data,
        allow_open_questions=args.allow_open_questions,
        min_confidence=args.min_confidence,
    )
    valid = len(errors) == 0

    if args.as_json:
        print(json.dumps({"valid": valid, "errors": errors}, indent=2))
    elif valid:
        print(f"VALID: {path}")
    else:
        print(f"INVALID: {path} ({len(errors)} error(s))", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)

    return 0 if valid else 1


if __name__ == "__main__":
    raise SystemExit(main())
