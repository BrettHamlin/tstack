#!/usr/bin/env python3
"""Unit tests for Swift Cross-File Context Packer."""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from pack_context import extract_file_symbols, pack_context, render_markdown


class TestSwiftContextPacker(unittest.TestCase):
    def test_extract_file_symbols_detects_wrappers_views_and_protocols(self) -> None:
        source = """
        import SwiftUI

        struct InboxScreen: View, TrackableScreen {
            @StateObject private var viewModel: InboxViewModel
            @ObservedObject var filterStore: FilterStore
            @EnvironmentObject var coordinator: AppCoordinator

            var body: some View {
                VStack {
                    InboxRowView(item: viewModel.firstItem)
                }
            }
        }
        """
        declared, referenced, wrappers = extract_file_symbols(source)
        self.assertEqual(declared, ["InboxScreen"])
        self.assertIn("InboxViewModel", referenced)
        self.assertIn("FilterStore", referenced)
        self.assertIn("AppCoordinator", referenced)
        self.assertIn("InboxRowView", referenced)
        self.assertIn("TrackableScreen", referenced)
        self.assertNotIn("View", referenced)
        self.assertNotIn("VStack", referenced)
        self.assertEqual(wrappers["StateObject"], ["InboxViewModel"])
        self.assertEqual(wrappers["ObservedObject"], ["FilterStore"])
        self.assertEqual(wrappers["EnvironmentObject"], ["AppCoordinator"])

    def test_pack_context_resolves_cross_file_definitions_and_respects_budget(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)

            (repo / "Sources").mkdir()
            (repo / "Sources" / "InboxViewModel.swift").write_text(
                "final class InboxViewModel: ObservableObject {\n    let repo: InboxRepository\n}\n",
                encoding="utf-8",
            )
            (repo / "Sources" / "InboxRepository.swift").write_text(
                "protocol InboxRepository {\n    func fetch() async throws -> [String]\n}\n",
                encoding="utf-8",
            )
            (repo / "Sources" / "InboxRowView.swift").write_text(
                "struct InboxRowView: View {\n    var body: some View { Text(\"Row\") }\n}\n",
                encoding="utf-8",
            )
            (repo / "Sources" / "InboxView.swift").write_text(
                "struct InboxView: View {\n"
                "    @StateObject var vm: InboxViewModel\n"
                "    var body: some View { InboxRowView() }\n"
                "}\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "initial"], cwd=repo, check=True)

            # Modify InboxView.swift in a second commit
            (repo / "Sources" / "InboxView.swift").write_text(
                "struct InboxView: View {\n"
                "    @StateObject var vm: InboxViewModel\n"
                "    let repo: InboxRepository\n"
                "    var body: some View { InboxRowView() }\n"
                "}\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "add", "Sources/InboxView.swift"], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-q", "-m", "update view"], cwd=repo, check=True)

            bundle = pack_context(repo, "HEAD~1..HEAD", token_budget=5000)
            self.assertEqual([f.path for f in bundle.changed_files], ["Sources/InboxView.swift"])
            names = [d.name for d in bundle.resolved_definitions]
            self.assertEqual(names, ["InboxViewModel", "InboxRepository", "InboxRowView"])
            self.assertEqual(bundle.resolved_definitions[0].role, "view_model")
            self.assertFalse(bundle.truncated)

            md = render_markdown(bundle)
            self.assertIn("InboxViewModel", md)
            self.assertIn("Sources/InboxRepository.swift", md)

            # Tight token budget forces truncation
            tight = pack_context(repo, "HEAD~1..HEAD", token_budget=25)
            self.assertTrue(tight.truncated)
            self.assertLessEqual(tight.estimated_tokens, 25)


if __name__ == "__main__":
    unittest.main()
