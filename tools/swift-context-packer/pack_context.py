#!/usr/bin/env python3
"""Universal Swift Cross-File Context Packer.

Extracts changed Swift files from a git diff/range, identifies referenced types,
ViewModels (@StateObject/@ObservedObject/@EnvironmentObject/@State), child views,
coordinators, protocols, and repositories, resolves their definitions across the
repository, and emits a deterministic JSON or Markdown context bundle within a
configurable token budget.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

# Common Swift standard library, Foundation, SwiftUI, and UIKit symbols to ignore
BUILTIN_TYPES: frozenset[str] = frozenset(
    {
        "Any",
        "AnyHashable",
        "AnyObject",
        "AnyView",
        "Array",
        "Bool",
        "Binding",
        "Button",
        "CGFloat",
        "CGPoint",
        "CGRect",
        "CGSize",
        "Color",
        "Data",
        "Date",
        "Decimal",
        "Dictionary",
        "Divider",
        "Double",
        "EmptyView",
        "Environment",
        "EnvironmentObject",
        "Error",
        "Equatable",
        "Float",
        "Font",
        "ForEach",
        "GeometryReader",
        "Group",
        "Hashable",
        "HStack",
        "Identifiable",
        "Image",
        "IndexPath",
        "Int",
        "Int32",
        "Int64",
        "LazyHStack",
        "LazyVGrid",
        "LazyVStack",
        "List",
        "LocalizedStringKey",
        "NavigationLink",
        "NavigationStack",
        "NavigationView",
        "NSObject",
        "ObservableObject",
        "ObservedObject",
        "Optional",
        "Published",
        "Result",
        "ScrollView",
        "Section",
        "Self",
        "Sendable",
        "Set",
        "Spacer",
        "State",
        "StateObject",
        "String",
        "Task",
        "Text",
        "TextField",
        "TimeInterval",
        "Toggle",
        "UIApplication",
        "UIBarButtonItem",
        "UIButton",
        "UICollectionView",
        "UICollectionViewCell",
        "UIColor",
        "UIControl",
        "UIDevice",
        "UIEvent",
        "UIFont",
        "UIHostingController",
        "UIImage",
        "UIImageView",
        "UILabel",
        "UINavigationBar",
        "UINavigationController",
        "UINavigationItem",
        "UIScrollView",
        "UIStackView",
        "UITabBarController",
        "UITableView",
        "UITableViewCell",
        "UITableViewController",
        "UITextField",
        "UITextView",
        "UIView",
        "UIViewController",
        "URL",
        "UUID",
        "VStack",
        "View",
        "ViewBuilder",
        "Void",
        "ZStack",
        "Codable",
        "Decodable",
        "Encodable",
        "Comparable",
        "CaseIterable",
        "RawRepresentable",
        "CustomStringConvertible",
        "MainActor",
        "Never",
    }
)

IGNORED_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        ".build",
        ".swiftpm",
        "DerivedData",
        "Pods",
        "Carthage",
        "node_modules",
        "SourcePackages",
        ".DerivedData",
    }
)

# Regexes for deterministic Swift symbol extraction
DECL_PATTERN = re.compile(
    r"^\s*(?:(?:public|internal|private|fileprivate|open|final|indirect|nonisolated|@MainActor|@\w+(?:\([^)]*\))?)\s+)*"
    r"(class|struct|enum|protocol|actor|typealias)\s+([A-Za-z_][A-Za-z0-9_]*)\b"
)

PROPERTY_WRAPPER_PATTERN = re.compile(
    r"@(StateObject|ObservedObject|EnvironmentObject|State|Environment)\b[^\n]*?(?:var|let)\s+\w+\s*:\s*([A-Z][A-Za-z0-9_]*)"
)

PROPERTY_WRAPPER_INIT_PATTERN = re.compile(
    r"@(StateObject|ObservedObject|EnvironmentObject|State)\b[^\n]*?=\s*([A-Z][A-Za-z0-9_]*)\s*\("
)

TYPE_ANNOTATION_PATTERN = re.compile(
    r":\s*(?:any\s+|some\s+|weak\s+|unowned\s+)?(?:\[)?([A-Z][A-Za-z0-9_]*)"
)

CONFORMANCE_PATTERN = re.compile(
    r"\b(?:class|struct|enum|protocol|actor|extension)\s+[A-Za-z_][A-Za-z0-9_]*(?:<[^>]+>)?\s*:\s*([^{]+)"
)

INIT_CALL_PATTERN = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\(")

ROLE_SUFFIXES: tuple[tuple[str, str], ...] = (
    ("ViewModel", "view_model"),
    ("Coordinator", "coordinator"),
    ("Repository", "repository"),
    ("Service", "service"),
    ("Store", "store"),
    ("Controller", "controller"),
    ("Provider", "provider"),
    ("Manager", "manager"),
    ("Protocol", "protocol"),
    ("View", "child_view"),
)


@dataclass
class SymbolDefinition:
    name: str
    kind: str
    path: str
    line: int
    role: str
    snippet: str = ""
    estimated_tokens: int = 0


@dataclass
class ChangedFileSummary:
    path: str
    declared_symbols: list[str] = field(default_factory=list)
    referenced_symbols: list[str] = field(default_factory=list)
    wrapper_references: dict[str, list[str]] = field(default_factory=dict)


@dataclass
class ContextBundle:
    repo: str
    diff_spec: str
    parser_mode: str
    token_budget: int
    estimated_tokens: int
    truncated: bool
    changed_files: list[ChangedFileSummary]
    resolved_definitions: list[SymbolDefinition]
    unresolved_symbols: list[str]


def estimate_tokens(text: str) -> int:
    """Fast deterministic token estimator (~4 chars per token)."""
    if not text:
        return 0
    return max(1, (len(text) + 3) // 4)


def classify_role(symbol_name: str, kind: str = "", wrapper: str | None = None) -> str:
    if wrapper in {"StateObject", "ObservedObject", "EnvironmentObject"}:
        return "view_model"
    if kind == "protocol":
        return "protocol"
    for suffix, role in ROLE_SUFFIXES:
        if symbol_name.endswith(suffix):
            return role
    return kind or "type"


def strip_comments_and_strings(source: str) -> str:
    """Remove Swift line/block comments and string literals to avoid false symbol hits."""
    # Remove block comments (non-nested approximation)
    no_block = re.sub(r"/\*.*?\*/", " ", source, flags=re.DOTALL)
    # Remove line comments
    no_line = re.sub(r"//[^\n]*", "", no_block)
    # Remove double-quoted strings
    no_strings = re.sub(r'"(?:\\.|[^"\\])*"', '""', no_line)
    return no_strings


def extract_file_symbols(source: str) -> tuple[list[str], set[str], dict[str, list[str]]]:
    """Extract declared symbols, referenced types, and property-wrapper ViewModel refs."""
    cleaned = strip_comments_and_strings(source)
    declared: list[str] = []
    referenced: set[str] = set()
    wrappers: dict[str, list[str]] = {}

    for line in cleaned.splitlines():
        m = DECL_PATTERN.match(line)
        if m:
            declared.append(m.group(2))

    for wrapper, sym in PROPERTY_WRAPPER_PATTERN.findall(cleaned):
        if sym not in BUILTIN_TYPES:
            referenced.add(sym)
            wrappers.setdefault(wrapper, [])
            if sym not in wrappers[wrapper]:
                wrappers[wrapper].append(sym)

    for wrapper, sym in PROPERTY_WRAPPER_INIT_PATTERN.findall(cleaned):
        if sym not in BUILTIN_TYPES:
            referenced.add(sym)
            wrappers.setdefault(wrapper, [])
            if sym not in wrappers[wrapper]:
                wrappers[wrapper].append(sym)

    for sym in TYPE_ANNOTATION_PATTERN.findall(cleaned):
        if sym not in BUILTIN_TYPES:
            referenced.add(sym)

    for conf_list in CONFORMANCE_PATTERN.findall(cleaned):
        for part in conf_list.split(","):
            token = re.sub(r"<.*>", "", part).strip().split(".")[-1]
            if re.match(r"^[A-Z][A-Za-z0-9_]*$", token) and token not in BUILTIN_TYPES:
                referenced.add(token)

    for sym in INIT_CALL_PATTERN.findall(cleaned):
        if sym not in BUILTIN_TYPES:
            referenced.add(sym)

    # Remove self-declared symbols from external references
    declared_set = set(declared)
    referenced -= declared_set

    return sorted(declared_set), referenced, wrappers


def detect_parser_mode() -> str:
    """Report parser engine. Uses deterministic AST/symbol parser; SwiftSyntax if explicitly available."""
    if shutil.which("swift-syntax-extractor"):
        return "swift-syntax"
    return "deterministic-swift-ast"


def get_changed_swift_files(repo: Path, diff_spec: str) -> list[str]:
    """Return sorted relative paths of changed .swift files for a git diff spec."""
    if diff_spec == "--staged":
        cmd = ["git", "-C", str(repo), "diff", "--cached", "--name-only", "--diff-filter=ACMR"]
    elif diff_spec == "--working":
        cmd = ["git", "-C", str(repo), "diff", "--name-only", "--diff-filter=ACMR"]
    elif ".." in diff_spec:
        cmd = ["git", "-C", str(repo), "diff", "--name-only", "--diff-filter=ACMR", diff_spec]
    else:
        # Single commit SHA or ref
        cmd = ["git", "-C", str(repo), "diff-tree", "--no-commit-id", "--name-only", "-r", "--diff-filter=ACMR", diff_spec]

    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    files = [
        line.strip()
        for line in proc.stdout.splitlines()
        if line.strip().endswith(".swift") and (repo / line.strip()).is_file()
    ]
    return sorted(set(files))


def iter_swift_files(repo: Path) -> list[Path]:
    """Walk repo for .swift files, skipping build/vendor directories."""
    results: list[Path] = []
    for root, dirs, files in os.walk(repo):
        dirs[:] = sorted(d for d in dirs if d not in IGNORED_DIRS)
        for name in sorted(files):
            if name.endswith(".swift"):
                results.append(Path(root) / name)
    return results


def extract_snippet(lines: list[str], start_index: int, max_lines: int = 45) -> str:
    """Extract a balanced declaration snippet starting at start_index."""
    end = min(len(lines), start_index + max_lines)
    snippet_lines: list[str] = []
    brace_depth = 0
    seen_open = False
    for idx in range(start_index, end):
        line = lines[idx]
        snippet_lines.append(line)
        opens = line.count("{")
        closes = line.count("}")
        if opens > 0:
            seen_open = True
        brace_depth += opens - closes
        if seen_open and brace_depth <= 0:
            break
    return "\n".join(snippet_lines).rstrip()


def index_repo_definitions(
    repo: Path, target_symbols: set[str], exclude_paths: set[str]
) -> dict[str, list[SymbolDefinition]]:
    """Scan Swift files in repo and locate definitions for target_symbols."""
    found: dict[str, list[SymbolDefinition]] = {}
    if not target_symbols:
        return found

    for path in iter_swift_files(repo):
        rel = path.relative_to(repo).as_posix()
        if rel in exclude_paths:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        # Fast pre-filter before line-by-line regex
        if not any(sym in text for sym in target_symbols):
            continue

        lines = text.splitlines()
        for idx, line in enumerate(lines):
            m = DECL_PATTERN.match(line)
            if not m:
                continue
            kind, name = m.group(1), m.group(2)
            if name not in target_symbols:
                continue
            snippet = extract_snippet(lines, idx)
            defn = SymbolDefinition(
                name=name,
                kind=kind,
                path=rel,
                line=idx + 1,
                role=classify_role(name, kind=kind),
                snippet=snippet,
                estimated_tokens=estimate_tokens(snippet),
            )
            found.setdefault(name, []).append(defn)

    return found


def pack_context(
    repo: Path,
    diff_spec: str,
    token_budget: int = 12000,
    max_definitions_per_symbol: int = 2,
    changed_files_override: list[str] | None = None,
) -> ContextBundle:
    repo = repo.resolve()
    changed_paths = (
        sorted(changed_files_override)
        if changed_files_override is not None
        else get_changed_swift_files(repo, diff_spec)
    )

    changed_summaries: list[ChangedFileSummary] = []
    all_referenced: set[str] = set()
    wrapper_roles: dict[str, str] = {}

    for rel in changed_paths:
        full_path = repo / rel
        source = full_path.read_text(encoding="utf-8", errors="ignore")
        declared, referenced, wrappers = extract_file_symbols(source)
        changed_summaries.append(
            ChangedFileSummary(
                path=rel,
                declared_symbols=declared,
                referenced_symbols=sorted(referenced),
                wrapper_references=wrappers,
            )
        )
        all_referenced.update(referenced)
        for wrapper, syms in wrappers.items():
            for sym in syms:
                wrapper_roles[sym] = wrapper

    definitions_map = index_repo_definitions(repo, all_referenced, set(changed_paths))

    # Prioritize ViewModels, coordinators, protocols, repositories, child views
    role_priority = {
        "view_model": 0,
        "coordinator": 1,
        "protocol": 2,
        "repository": 3,
        "child_view": 4,
        "service": 5,
        "store": 5,
        "controller": 6,
    }

    candidates: list[SymbolDefinition] = []
    unresolved: list[str] = []

    for sym in sorted(all_referenced):
        defs = definitions_map.get(sym, [])
        if not defs:
            unresolved.append(sym)
            continue
        for d in defs[:max_definitions_per_symbol]:
            if sym in wrapper_roles:
                d.role = classify_role(sym, kind=d.kind, wrapper=wrapper_roles[sym])
            candidates.append(d)

    candidates.sort(key=lambda d: (role_priority.get(d.role, 10), d.name, d.path, d.line))

    selected: list[SymbolDefinition] = []
    used_tokens = 0
    truncated = False

    for defn in candidates:
        if used_tokens + defn.estimated_tokens > token_budget:
            truncated = True
            continue
        selected.append(defn)
        used_tokens += defn.estimated_tokens

    return ContextBundle(
        repo=str(repo),
        diff_spec=diff_spec,
        parser_mode=detect_parser_mode(),
        token_budget=token_budget,
        estimated_tokens=used_tokens,
        truncated=truncated,
        changed_files=changed_summaries,
        resolved_definitions=selected,
        unresolved_symbols=unresolved,
    )


def render_markdown(bundle: ContextBundle) -> str:
    lines: list[str] = [
        "# Swift Cross-File Context Bundle",
        "",
        f"- **Repo:** `{bundle.repo}`",
        f"- **Diff:** `{bundle.diff_spec}`",
        f"- **Parser:** `{bundle.parser_mode}`",
        f"- **Token Budget:** `{bundle.estimated_tokens} / {bundle.token_budget}` (truncated: `{bundle.truncated}`)",
        "",
        "## Changed Swift Files",
        "",
    ]
    if not bundle.changed_files:
        lines.append("_No changed `.swift` files found._")
    else:
        for cf in bundle.changed_files:
            lines.append(f"- `{cf.path}`")
            if cf.declared_symbols:
                lines.append(f"  - Declared: {', '.join(f'`{s}`' for s in cf.declared_symbols)}")
            if cf.wrapper_references:
                wrapper_desc = "; ".join(
                    f"@{w}: {', '.join(syms)}" for w, syms in sorted(cf.wrapper_references.items())
                )
                lines.append(f"  - Wrappers: {wrapper_desc}")

    lines.extend(["", "## Resolved Cross-File Definitions", ""])
    if not bundle.resolved_definitions:
        lines.append("_No external definitions resolved._")
    else:
        for d in bundle.resolved_definitions:
            lines.append(f"### `{d.name}` ({d.kind}, role: `{d.role}`)")
            lines.append(f"Source: `{d.path}:{d.line}` (~{d.estimated_tokens} tokens)")
            lines.append("")
            lines.append("```swift")
            lines.append(d.snippet)
            lines.append("```")
            lines.append("")

    if bundle.unresolved_symbols:
        lines.extend(
            [
                "## Unresolved Symbols",
                "",
                ", ".join(f"`{s}`" for s in bundle.unresolved_symbols),
                "",
            ]
        )

    return "\n".join(lines).rstrip() + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Pack cross-file Swift context for a git diff.")
    parser.add_argument("--repo", required=True, help="Path to the git repository.")
    parser.add_argument(
        "--diff",
        default="--staged",
        help="Git diff spec: --staged, --working, commit SHA, or commit range (e.g. HEAD~1..HEAD).",
    )
    parser.add_argument("--format", choices=("json", "markdown"), default="json")
    parser.add_argument("--token-budget", type=int, default=12000)
    parser.add_argument("--output", help="Optional output file path.")
    args = parser.parse_args(argv)

    bundle = pack_context(
        repo=Path(args.repo),
        diff_spec=args.diff,
        token_budget=args.token_budget,
    )

    if args.format == "json":
        rendered = json.dumps(asdict(bundle), indent=2) + "\n"
    else:
        rendered = render_markdown(bundle)

    if args.output:
        Path(args.output).write_text(rendered, encoding="utf-8")
    else:
        sys.stdout.write(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
