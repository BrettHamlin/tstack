#!/usr/bin/env python3
"""Universal Swift Cross-File Context Packer.

Extracts changed Swift files from a git diff/range, identifies referenced types,
ViewModels (@StateObject/@ObservedObject/@EnvironmentObject/@State/@Bindable/
@Environment(Model.self)), child views, coordinators, protocols, repositories,
and extensions, resolves their definitions and reverse callers across the
repository, and emits a deterministic JSON or Markdown context bundle within a
configurable token budget.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path

# Common Swift standard library, Foundation, SwiftUI, and UIKit symbols to ignore
BUILTIN_TYPES: frozenset[str] = frozenset(
    {
        "Any",
        "AnyHashable",
        "AnyObject",
        "AnyView",
        "Array",
        "Bindable",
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
        "Observable",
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
    r"(class|struct|enum|protocol|actor|typealias|extension)\s+([A-Za-z_][A-Za-z0-9_.]*)\b"
)

PROPERTY_WRAPPER_PATTERN = re.compile(
    r"@(StateObject|ObservedObject|EnvironmentObject|State|Bindable|Environment)\b[^\n]*?(?:var|let)\s+\w+\s*:\s*([^\n={]+)"
)

PROPERTY_WRAPPER_INIT_PATTERN = re.compile(
    r"@(StateObject|ObservedObject|EnvironmentObject|State|Bindable)\b[^\n]*?=\s*([A-Z][A-Za-z0-9_.]*)\s*\("
)

ENVIRONMENT_TYPE_PATTERN = re.compile(
    r"@Environment\(\s*([A-Z][A-Za-z0-9_.]*)\.self\s*\)"
)

TYPE_ANNOTATION_PATTERN = re.compile(
    r":\s*(?:any\s+|some\s+|weak\s+|unowned\s+)?([^\n={,;)]+)"
)

CONFORMANCE_PATTERN = re.compile(
    r"\b(?:class|struct|enum|protocol|actor|extension)\s+[A-Za-z_][A-Za-z0-9_.]*(?:<[^>]+>)?\s*:\s*([^{]+)"
)

INIT_CALL_PATTERN = re.compile(r"\b([A-Z][A-Za-z0-9_.]*)\s*\(")

GENERIC_TYPE_TOKEN_PATTERN = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\b")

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
class ReverseReference:
    symbol: str
    caller_path: str
    line: int
    snippet: str
    estimated_tokens: int = 0


@dataclass
class ChangedFileSummary:
    path: str
    declared_symbols: list[str] = field(default_factory=list)
    extended_symbols: list[str] = field(default_factory=list)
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
    reverse_references: list[ReverseReference]
    unresolved_symbols: list[str]


def estimate_tokens(text: str) -> int:
    """Fast deterministic token estimator (~4 chars per token)."""
    if not text:
        return 0
    return max(1, (len(text) + 3) // 4)


def classify_role(symbol_name: str, kind: str = "", wrapper: str | None = None) -> str:
    if wrapper in {"StateObject", "ObservedObject", "EnvironmentObject", "Bindable", "Environment"}:
        return "view_model"
    if kind == "protocol":
        return "protocol"
    if kind == "extension":
        return "extension"
    for suffix, role in ROLE_SUFFIXES:
        if symbol_name.endswith(suffix):
            return role
    return kind or "type"


def strip_comments_and_strings(source: str) -> str:
    """Single-pass Swift lexer that blanks comments and string literals while preserving newlines.

    Handles:
    - Line comments: // ...
    - Nested block comments: /* ... /* ... */ ... */
    - Standard strings: "..." with backslash escapes
    - Multi-line strings: \"\"\"...\"\"\"
    - Raw strings: #"..."#, ##\"\"\"...\"\"\"##, etc.
    """
    out: list[str] = []
    n = len(source)
    i = 0

    while i < n:
        ch = source[i]

        # Line comment
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            i += 2
            while i < n and source[i] != "\n":
                i += 1
            continue

        # Nested block comment
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if source[i] == "/" and i + 1 < n and source[i + 1] == "*":
                    depth += 1
                    i += 2
                elif source[i] == "*" and i + 1 < n and source[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    if source[i] == "\n":
                        out.append("\n")
                    i += 1
            out.append(" ")
            continue

        # Raw string delimiter: one or more '#' immediately followed by '"'
        if ch == "#":
            j = i
            while j < n and source[j] == "#":
                j += 1
            hashes = j - i
            if j < n and source[j] == '"':
                is_multiline = source[j : j + 3] == '"""'
                quote = '"""' if is_multiline else '"'
                close_seq = quote + ("#" * hashes)
                i = j + len(quote)
                out.append('""')
                while i < n:
                    if source.startswith(close_seq, i):
                        i += len(close_seq)
                        break
                    if source[i] == "\n":
                        out.append("\n")
                    i += 1
                continue

        # Standard or multiline string literal
        if ch == '"':
            if source[i : i + 3] == '"""':
                i += 3
                out.append('""')
                while i < n:
                    if source[i] == "\\" and i + 1 < n:
                        if source[i + 1] == "\n":
                            out.append("\n")
                        i += 2
                        continue
                    if source[i : i + 3] == '"""':
                        i += 3
                        break
                    if source[i] == "\n":
                        out.append("\n")
                    i += 1
                continue
            else:
                i += 1
                out.append('""')
                while i < n:
                    if source[i] == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if source[i] == '"':
                        i += 1
                        break
                    if source[i] == "\n":
                        out.append("\n")
                        i += 1
                        break
                    i += 1
                continue

        out.append(ch)
        i += 1

    return "".join(out)


def _extract_type_names(expr: str) -> list[str]:
    """Extract all non-builtin PascalCase type identifiers from a type expression (generics, qualified names)."""
    results: list[str] = []
    for token in GENERIC_TYPE_TOKEN_PATTERN.findall(expr):
        if token not in BUILTIN_TYPES and token not in results:
            results.append(token)
    return results


def extract_file_symbols(
    source: str,
) -> tuple[list[str], list[str], set[str], dict[str, list[str]]]:
    """Extract declared symbols, extended symbols, referenced types, and property-wrapper refs."""
    cleaned = strip_comments_and_strings(source)
    declared: list[str] = []
    extended: list[str] = []
    referenced: set[str] = set()
    wrappers: dict[str, list[str]] = {}

    for line in cleaned.splitlines():
        m = DECL_PATTERN.match(line)
        if m:
            kind, raw_name = m.group(1), m.group(2)
            base_name = raw_name.split(".")[-1]
            if kind == "extension":
                if base_name not in BUILTIN_TYPES:
                    extended.append(base_name)
                    referenced.add(base_name)
            else:
                declared.append(base_name)

    for wrapper, type_expr in PROPERTY_WRAPPER_PATTERN.findall(cleaned):
        for sym in _extract_type_names(type_expr):
            referenced.add(sym)
            wrappers.setdefault(wrapper, [])
            if sym not in wrappers[wrapper]:
                wrappers[wrapper].append(sym)

    for wrapper, raw_sym in PROPERTY_WRAPPER_INIT_PATTERN.findall(cleaned):
        for sym in _extract_type_names(raw_sym):
            referenced.add(sym)
            wrappers.setdefault(wrapper, [])
            if sym not in wrappers[wrapper]:
                wrappers[wrapper].append(sym)

    for raw_sym in ENVIRONMENT_TYPE_PATTERN.findall(cleaned):
        for sym in _extract_type_names(raw_sym):
            referenced.add(sym)
            wrappers.setdefault("Environment", [])
            if sym not in wrappers["Environment"]:
                wrappers["Environment"].append(sym)

    for type_expr in TYPE_ANNOTATION_PATTERN.findall(cleaned):
        for sym in _extract_type_names(type_expr):
            referenced.add(sym)

    for conf_list in CONFORMANCE_PATTERN.findall(cleaned):
        for sym in _extract_type_names(conf_list):
            referenced.add(sym)

    for raw_sym in INIT_CALL_PATTERN.findall(cleaned):
        for sym in _extract_type_names(raw_sym):
            referenced.add(sym)

    # Remove self-declared symbols from external references (keep extended types so their base decl is resolved)
    declared_set = set(declared)
    referenced -= declared_set

    return sorted(declared_set), sorted(set(extended)), referenced, wrappers


def get_changed_swift_files(repo: Path, diff_spec: str) -> list[str]:
    """Return sorted relative paths of changed .swift files for a git diff spec."""
    if diff_spec == "--staged":
        cmd = ["git", "-C", str(repo), "diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]
    elif diff_spec == "--working":
        cmd = ["git", "-C", str(repo), "diff", "--name-only", "-z", "--diff-filter=ACMR"]
    else:
        if diff_spec.startswith("-"):
            raise ValueError(
                f"Invalid diff spec '{diff_spec}': only '--staged' and '--working' may start with '-'."
            )
        if ".." in diff_spec:
            cmd = [
                "git",
                "-C",
                str(repo),
                "diff",
                "--name-only",
                "-z",
                "--diff-filter=ACMR",
                "--end-of-options",
                diff_spec,
            ]
        else:
            cmd = [
                "git",
                "-C",
                str(repo),
                "diff-tree",
                "--root",
                "-m",
                "--no-commit-id",
                "--name-only",
                "-z",
                "-r",
                "--diff-filter=ACMR",
                "--end-of-options",
                diff_spec,
            ]

    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    raw_paths = [p for p in proc.stdout.split("\0") if p]
    files = [
        p
        for p in raw_paths
        if p.endswith(".swift") and (repo / p).is_file()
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


def extract_snippet(
    raw_lines: list[str],
    cleaned_lines: list[str],
    start_index: int,
    kind: str,
    max_lines: int = 45,
) -> str:
    """Extract a balanced declaration snippet using comment/string-stripped lines for brace counting."""
    if kind == "typealias":
        return raw_lines[start_index].rstrip()

    end = min(len(raw_lines), start_index + max_lines)
    snippet_lines: list[str] = []
    brace_depth = 0
    seen_open = False
    for idx in range(start_index, end):
        snippet_lines.append(raw_lines[idx])
        c_line = cleaned_lines[idx] if idx < len(cleaned_lines) else ""
        opens = c_line.count("{")
        closes = c_line.count("}")
        if opens > 0:
            seen_open = True
        brace_depth += opens - closes
        if seen_open and brace_depth <= 0:
            break
    return "\n".join(snippet_lines).rstrip()


def scan_repo(
    repo: Path,
    target_symbols: set[str],
    declared_in_changed: set[str],
    exclude_paths: set[str],
    max_callers_per_symbol: int = 5,
) -> tuple[dict[str, list[SymbolDefinition]], list[ReverseReference]]:
    """Single repo walk to resolve outgoing definitions/extensions and incoming callers."""
    found_defs: dict[str, list[SymbolDefinition]] = {}
    reverse_refs: list[ReverseReference] = []
    caller_counts: dict[str, int] = {}

    if not target_symbols and not declared_in_changed:
        return found_defs, reverse_refs

    caller_patterns = {
        sym: re.compile(rf"\b{re.escape(sym)}\b")
        for sym in sorted(declared_in_changed)
        if sym not in BUILTIN_TYPES
    }

    for path in iter_swift_files(repo):
        rel = path.relative_to(repo).as_posix()
        if rel in exclude_paths:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        needs_def = any(sym in text for sym in target_symbols)
        needs_caller = any(
            sym in text and caller_counts.get(sym, 0) < max_callers_per_symbol
            for sym in caller_patterns
        )
        if not needs_def and not needs_caller:
            continue

        raw_lines = text.splitlines()
        cleaned = strip_comments_and_strings(text)
        cleaned_lines = cleaned.splitlines()

        if needs_def:
            for idx, c_line in enumerate(cleaned_lines):
                m = DECL_PATTERN.match(c_line)
                if not m:
                    continue
                kind, raw_name = m.group(1), m.group(2)
                name = raw_name.split(".")[-1]
                if name not in target_symbols:
                    continue
                snippet = extract_snippet(raw_lines, cleaned_lines, idx, kind=kind)
                defn = SymbolDefinition(
                    name=name,
                    kind=kind,
                    path=rel,
                    line=idx + 1,
                    role=classify_role(name, kind=kind),
                    snippet=snippet,
                    estimated_tokens=estimate_tokens(snippet),
                )
                found_defs.setdefault(name, []).append(defn)

        if needs_caller:
            for sym, pat in caller_patterns.items():
                if caller_counts.get(sym, 0) >= max_callers_per_symbol:
                    continue
                for idx, c_line in enumerate(cleaned_lines):
                    if pat.search(c_line):
                        start = max(0, idx - 1)
                        end = min(len(raw_lines), idx + 3)
                        snippet = "\n".join(raw_lines[start:end]).rstrip()
                        reverse_refs.append(
                            ReverseReference(
                                symbol=sym,
                                caller_path=rel,
                                line=idx + 1,
                                snippet=snippet,
                                estimated_tokens=estimate_tokens(snippet),
                            )
                        )
                        caller_counts[sym] = caller_counts.get(sym, 0) + 1
                        break

    return found_defs, reverse_refs


def pack_context(
    repo: Path,
    diff_spec: str,
    token_budget: int = 12000,
    max_definitions_per_symbol: int = 3,
    max_callers_per_symbol: int = 5,
    changed_files_override: list[str] | None = None,
) -> ContextBundle:
    if token_budget < 0:
        raise ValueError(f"token_budget must be non-negative, got {token_budget}")

    repo = repo.resolve()
    changed_paths = (
        sorted(changed_files_override)
        if changed_files_override is not None
        else get_changed_swift_files(repo, diff_spec)
    )

    changed_summaries: list[ChangedFileSummary] = []
    all_referenced: set[str] = set()
    all_declared: set[str] = set()
    wrapper_roles: dict[str, str] = {}

    for rel in changed_paths:
        full_path = repo / rel
        source = full_path.read_text(encoding="utf-8", errors="ignore")
        declared, extended, referenced, wrappers = extract_file_symbols(source)
        changed_summaries.append(
            ChangedFileSummary(
                path=rel,
                declared_symbols=declared,
                extended_symbols=extended,
                referenced_symbols=sorted(referenced),
                wrapper_references=wrappers,
            )
        )
        all_declared.update(declared)
        all_referenced.update(referenced)
        for wrapper, syms in wrappers.items():
            for sym in syms:
                wrapper_roles[sym] = wrapper

    definitions_map, raw_reverse_refs = scan_repo(
        repo=repo,
        target_symbols=all_referenced,
        declared_in_changed=all_declared,
        exclude_paths=set(changed_paths),
        max_callers_per_symbol=max_callers_per_symbol,
    )

    role_priority = {
        "view_model": 0,
        "coordinator": 1,
        "protocol": 2,
        "repository": 3,
        "child_view": 4,
        "service": 5,
        "store": 5,
        "controller": 6,
        "extension": 7,
    }

    candidates: list[SymbolDefinition] = []
    unresolved: list[str] = []

    for sym in sorted(all_referenced):
        defs = definitions_map.get(sym, [])
        if not defs:
            unresolved.append(sym)
            continue
        # Put primary declarations before extensions for the same symbol
        defs.sort(key=lambda d: (1 if d.kind == "extension" else 0, d.path, d.line))
        for d in defs[:max_definitions_per_symbol]:
            if sym in wrapper_roles and d.kind != "extension":
                d.role = classify_role(sym, kind=d.kind, wrapper=wrapper_roles[sym])
            candidates.append(d)

    candidates.sort(key=lambda d: (role_priority.get(d.role, 10), d.name, d.path, d.line))
    raw_reverse_refs.sort(key=lambda r: (r.symbol, r.caller_path, r.line))

    # Account for base metadata tokens
    base_meta = {
        "repo": str(repo),
        "diff_spec": diff_spec,
        "changed_files": [asdict(cf) for cf in changed_summaries],
        "unresolved_symbols": unresolved,
    }
    used_tokens = estimate_tokens(json.dumps(base_meta))
    truncated = used_tokens > token_budget

    selected_defs: list[SymbolDefinition] = []
    for defn in candidates:
        entry_tokens = defn.estimated_tokens + estimate_tokens(f"{defn.name} {defn.kind} {defn.path}:{defn.line}")
        if used_tokens + entry_tokens > token_budget:
            truncated = True
            continue
        selected_defs.append(defn)
        used_tokens += entry_tokens

    selected_reverse: list[ReverseReference] = []
    for ref in raw_reverse_refs:
        entry_tokens = ref.estimated_tokens + estimate_tokens(f"{ref.symbol} {ref.caller_path}:{ref.line}")
        if used_tokens + entry_tokens > token_budget:
            truncated = True
            continue
        selected_reverse.append(ref)
        used_tokens += entry_tokens

    return ContextBundle(
        repo=str(repo),
        diff_spec=diff_spec,
        parser_mode="deterministic-swift-ast",
        token_budget=token_budget,
        estimated_tokens=used_tokens,
        truncated=truncated,
        changed_files=changed_summaries,
        resolved_definitions=selected_defs,
        reverse_references=selected_reverse,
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
            if cf.extended_symbols:
                lines.append(f"  - Extended: {', '.join(f'`{s}`' for s in cf.extended_symbols)}")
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

    if bundle.reverse_references:
        lines.extend(["## Reverse References (Callers / Parent Views)", ""])
        for r in bundle.reverse_references:
            lines.append(f"### `{r.symbol}` referenced in `{r.caller_path}:{r.line}`")
            lines.append("")
            lines.append("```swift")
            lines.append(r.snippet)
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

    try:
        bundle = pack_context(
            repo=Path(args.repo),
            diff_spec=args.diff,
            token_budget=args.token_budget,
        )
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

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
