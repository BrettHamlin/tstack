#!/usr/bin/env python3
"""Unit tests for Swift Cross-File Context Packer."""

from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

from pack_context import (
    extract_file_symbols,
    extract_snippet,
    get_changed_swift_files,
    pack_context,
    render_markdown,
    strip_comments_and_strings,
)


class TestSwiftContextPacker(unittest.TestCase):
    def test_single_pass_lexer_preserves_code_after_url_strings_and_nested_comments(self) -> None:
        source = '''
        struct LinkView: View {
            let url = "https://example.com/path"
            let raw = #"https://raw.example.com /* not a comment */"#
            let multi = """
            // not a comment
            FakeType()
            """
            /* outer /* nested */ comment FakeHiddenType */
            @StateObject var vm: RealLinkViewModel
            var body: some View { RealChildView() }
        }
        '''
        cleaned = strip_comments_and_strings(source)
        self.assertNotIn("FakeType", cleaned)
        self.assertNotIn("FakeHiddenType", cleaned)
        self.assertIn("RealLinkViewModel", cleaned)

        declared, extended, referenced, wrappers = extract_file_symbols(source)
        self.assertEqual(declared, ["LinkView"])
        self.assertEqual(extended, [])
        self.assertIn("RealLinkViewModel", referenced)
        self.assertIn("RealChildView", referenced)
        self.assertNotIn("FakeType", referenced)
        self.assertNotIn("FakeHiddenType", referenced)
        self.assertEqual(wrappers["StateObject"], ["RealLinkViewModel"])

    def test_extracts_generics_qualified_names_and_observation_wrappers(self) -> None:
        source = """
        import SwiftUI

        struct DetailScreen: View, Feature.Trackable {
            @Bindable var model: Feature.DetailModel
            @Environment(SessionStore.self) private var session
            let box: Box<PayloadItem>
            let binding: Binding<FilterState>
        }
        """
        declared, _, referenced, wrappers = extract_file_symbols(source)
        self.assertEqual(declared, ["DetailScreen"])
        for expected in ("Feature", "Trackable", "DetailModel", "SessionStore", "Box", "PayloadItem", "FilterState"):
            self.assertIn(expected, referenced)
        self.assertIn("DetailModel", wrappers["Bindable"])
        self.assertEqual(wrappers["Environment"], ["SessionStore"])

    def test_typealias_snippet_extraction_does_not_bleed_into_next_lines(self) -> None:
        raw = [
            "public typealias ContactID = String",
            "struct NextStruct {",
            "    let x: Int",
            "}",
        ]
        cleaned = strip_comments_and_strings("\n".join(raw)).splitlines()
        snippet = extract_snippet(raw, cleaned, 0, kind="typealias")
        self.assertEqual(snippet, "public typealias ContactID = String")

    def test_rejects_git_option_injection_and_negative_budget(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            with self.assertRaises(ValueError):
                get_changed_swift_files(repo, "--output=/tmp/pwn")
            with self.assertRaises(ValueError):
                pack_context(repo, "HEAD", token_budget=-1)

    def test_pack_context_resolves_definitions_extensions_and_reverse_callers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)

            (repo / "Sources").mkdir()
            (repo / "Sources" / "InboxViewModel.swift").write_text(
                "final class InboxViewModel: ObservableObject {\n    let url = \"https://api.example.com\"\n}\n",
                encoding="utf-8",
            )
            (repo / "Sources" / "InboxViewModel+Actions.swift").write_text(
                "extension InboxViewModel {\n    func reload() {}\n}\n",
                encoding="utf-8",
            )
            (repo / "Sources" / "InboxCoordinator.swift").write_text(
                "final class InboxCoordinator {\n    func makeView() -> InboxView { InboxView(vm: InboxViewModel()) }\n}\n",
                encoding="utf-8",
            )
            (repo / "Sources" / "InboxView.swift").write_text(
                "struct InboxView: View {\n"
                "    @StateObject var vm: InboxViewModel\n"
                "    var body: some View { Text(\"Inbox\") }\n"
                "}\n",
                encoding="utf-8",
            )
            (repo / "Sources" / "InboxView+Sections.swift").write_text(
                "extension InboxView {\n"
                "    var header: some View { Text(\"Header\") }\n"
                "}\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "initial"], cwd=repo, check=True)

            # Modify InboxView.swift and InboxView+Sections.swift
            (repo / "Sources" / "InboxView.swift").write_text(
                "struct InboxView: View {\n"
                "    @StateObject var vm: InboxViewModel\n"
                "    var body: some View { header }\n"
                "}\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "add", "Sources/InboxView.swift"], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "update view"], cwd=repo, check=True)

            bundle = pack_context(repo, "HEAD~1..HEAD", token_budget=5000)
            self.assertEqual(bundle.parser_mode, "deterministic-swift-ast")
            self.assertEqual([f.path for f in bundle.changed_files], ["Sources/InboxView.swift"])

            # Both class InboxViewModel and extension InboxViewModel are resolved
            resolved_pairs = [(d.name, d.kind) for d in bundle.resolved_definitions]
            self.assertIn(("InboxViewModel", "class"), resolved_pairs)
            self.assertIn(("InboxViewModel", "extension"), resolved_pairs)

            # Reverse reference finds InboxCoordinator calling InboxView
            caller_paths = [r.caller_path for r in bundle.reverse_references]
            self.assertIn("Sources/InboxCoordinator.swift", caller_paths)

            md = render_markdown(bundle)
            self.assertIn("Reverse References", md)
            self.assertIn("Sources/InboxCoordinator.swift", md)

            # Tight token budget forces truncation
            tight = pack_context(repo, "HEAD~1..HEAD", token_budget=10)
            self.assertTrue(tight.truncated)


if __name__ == "__main__":
    unittest.main()
