"""Tests for the first agent-hands slice, using only invented data."""
from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

from backend.tools import (
    ScreenGrant,
    ScreenGrantRegistry,
    ToolError,
    ToolHarness,
    ToolPermissions,
)


def _permissions(tmp: Path, **overrides: object) -> ToolPermissions:
    values = {
        "tools_enabled": True,
        "file_read": True,
        "file_list": True,
        "code_edit_propose": True,
        "read_roots": [str(tmp)],
        "edit_roots": [str(tmp)],
    }
    values.update(overrides)
    return ToolPermissions(**values)  # type: ignore[arg-type]


class ToolPermissionsTests(unittest.TestCase):
    def test_defaults_are_all_off_with_no_roots(self) -> None:
        permissions = ToolPermissions()
        self.assertFalse(permissions.tools_enabled)
        self.assertFalse(permissions.file_read)
        self.assertFalse(permissions.file_list)
        self.assertFalse(permissions.code_edit_propose)
        self.assertEqual(permissions.read_roots, [])
        self.assertEqual(permissions.edit_roots, [])
        self.assertIsNone(permissions.screen_grant)

    def test_missing_or_invalid_file_means_off(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            self.assertFalse(ToolPermissions.load(Path(tmp) / "tools.json").tools_enabled)
            bad = Path(tmp) / "tools.json"
            bad.write_text('{"version": 99, "tools_enabled": true}')
            os.chmod(bad, 0o600)
            self.assertFalse(ToolPermissions.load(bad).tools_enabled)

    def test_save_and_load_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "nested" / "tools.json"
            permissions = _permissions(Path(tmp))
            permissions.save(path)
            self.assertEqual(oct(path.stat().st_mode & 0o777), "0o600")
            loaded = ToolPermissions.load(path)
            self.assertTrue(loaded.tools_enabled)
            self.assertEqual(loaded.read_roots, [str(Path(tmp))])

    def test_from_dict_rejects_extra_keys_and_bad_types(self) -> None:
        with self.assertRaises(ValueError):
            ToolPermissions.from_dict({"version": 1, "tools_enabled": "yes"})
        with self.assertRaises(ValueError):
            ToolPermissions.from_dict({"version": 1, "tools_enabled": False, "file_read": False, "file_list": False, "code_edit_propose": False, "read_roots": ["relative/path"], "edit_roots": [], "screen_grant": None})


class ToolHarnessTests(unittest.TestCase):
    def test_file_read_inside_a_granted_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "notes.txt").write_text("hello\nworld\n")
            harness = ToolHarness(_permissions(root), root / "tools-history.jsonl")
            result = harness.execute("file_read", {"path": str(root / "notes.txt")})
            self.assertEqual(result["content"], "hello\nworld\n")
            self.assertEqual(result["lines"], 3)

    def test_file_read_outside_a_granted_root_is_denied(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            outside = root.parent / "outside.txt"
            outside.write_text("secret")
            harness = ToolHarness(_permissions(root))
            with self.assertRaises(ToolError):
                harness.execute("file_read", {"path": str(outside)})

    def test_symlink_escaping_a_root_is_denied(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "root"
            root.mkdir()
            target = Path(tmp) / "target.txt"
            target.write_text("outside")
            (root / "escape.txt").symlink_to(target)
            harness = ToolHarness(_permissions(root))
            with self.assertRaises(ToolError):
                harness.execute("file_read", {"path": str(root / "escape.txt")})

    def test_protected_names_are_denied_even_inside_a_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "agent.token").write_text("x" * 48)
            harness = ToolHarness(_permissions(root))
            with self.assertRaises(ToolError):
                harness.execute("file_read", {"path": str(root / "agent.token")})

    def test_everything_off_denies_everything(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "notes.txt").write_text("hello")
            harness = ToolHarness(ToolPermissions(read_roots=[str(root)]))
            with self.assertRaises(ToolError):
                harness.execute("file_read", {"path": str(root / "notes.txt")})

    def test_unknown_tools_are_denied(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            harness = ToolHarness(_permissions(Path(tmp)))
            for name in ("shell", "computer_use", "browse", "send_message"):
                with self.assertRaises(ToolError, msg=name):
                    harness.execute(name, {})

    def test_file_list(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "a.txt").write_text("a")
            (root / "sub").mkdir()
            harness = ToolHarness(_permissions(root))
            result = harness.execute("file_list", {"path": str(root)})
            self.assertEqual([entry["name"] for entry in result["entries"]], ["a.txt", "sub"])

    def test_propose_code_edit_returns_a_diff_and_writes_nothing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "code.py"
            target.write_text("x = 1\ny = 2\n")
            harness = ToolHarness(_permissions(root))
            result = harness.execute("code_edit_propose", {"path": str(target), "old_text": "x = 1\n", "new_text": "x = 42\n"})
            self.assertFalse(result["applied"])
            self.assertIn("-x = 1", result["diff"])
            self.assertIn("+x = 42", result["diff"])
            self.assertEqual(target.read_text(), "x = 1\ny = 2\n")

    def test_propose_code_edit_requires_exactly_one_match(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "code.py"
            target.write_text("x = 1\nx = 1\n")
            harness = ToolHarness(_permissions(root))
            with self.assertRaises(ToolError):
                harness.execute("code_edit_propose", {"path": str(target), "old_text": "x = 1\n", "new_text": "x = 2\n"})

    def test_a_new_file_diff_reads_as_all_additions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            harness = ToolHarness(_permissions(root))
            result = harness.execute("code_edit_propose", {"path": str(root / "new.py"), "new_text": "a = 1\nb = 2\n", "create": True})
            self.assertIn("--- /dev/null", result["diff"])
            self.assertIn("+++ b/new.py", result["diff"])
            self.assertIn("+b = 2", result["diff"])
            self.assertFalse((root / "new.py").exists())

    def test_a_change_the_reviewer_cannot_read_is_refused(self) -> None:
        from backend.tools import _edit_diff
        with self.assertRaises(ToolError):
            _edit_diff("same\n", "same\n", Path("code.py"), create=False)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "code.py"
            target.write_text("x = 1\n")
            harness = ToolHarness(_permissions(root))
            with self.assertRaises(ToolError):
                harness.execute("code_edit_propose", {"path": str(target), "old_text": "x = 1\n", "new_text": "x = 1\n"})

    def test_history_is_appended_and_contains_no_file_contents(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "notes.txt").write_text("hello secret words")
            history = root / "tools-history.jsonl"
            harness = ToolHarness(_permissions(root), history)
            harness.execute("file_read", {"path": str(root / "notes.txt")})
            lines = history.read_text().strip().splitlines()
            self.assertEqual(len(lines), 1)
            record = json.loads(lines[0])
            self.assertEqual(record["tool"], "file_read")
            self.assertTrue(record["ok"])
            self.assertNotIn("hello secret words", history.read_text())


class CommandSandboxTests(unittest.TestCase):
    """Exercise the real macOS sandbox, with an unsandboxed control for every refusal it must make."""

    @classmethod
    def setUpClass(cls) -> None:
        if sys.platform != "darwin" or not os.access("/usr/bin/sandbox-exec", os.X_OK):
            raise unittest.SkipTest("command_run needs /usr/bin/sandbox-exec")

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.base = Path(self.temporary.name)
        self.project = self.base / "project"
        self.project.mkdir()
        self.app_data = self.base / "aidadata"
        self.app_data.mkdir()
        (self.project / "note.txt").write_text("hello\n", encoding="utf-8")
        self.harness = ToolHarness(
            ToolPermissions(tools_enabled=True, file_read=True, file_list=True, code_edit_propose=True,
                            command_run=True, read_roots=[str(self.project)], edit_roots=[str(self.project)],
                            selected_folder=str(self.project)),
            self.app_data / "tool-history.jsonl", require_selected_folder=True)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def run_argv(self, *argv: str, **budget: object) -> dict:
        from backend import tools
        limits = {name: getattr(tools, name) for name in budget}
        for name, value in budget.items():
            setattr(tools, name, value)
        try:
            command = self.harness.prepare_command({"argv": list(argv)})
            return self.harness.run_command(command)
        finally:
            for name, value in limits.items():
                setattr(tools, name, value)

    def test_a_command_runs_in_the_selected_folder(self) -> None:
        result = self.run_argv("python3", "-c",
                               "import os; open('made.txt', 'w').write('ok'); print(os.getcwd())")
        self.assertTrue(result["ok"])
        self.assertEqual(result["exit_code"], 0)
        self.assertEqual(Path(result["cwd"]).resolve(), self.project.resolve())
        self.assertEqual((self.project / "made.txt").read_text(encoding="utf-8"), "ok")
        self.assertFalse(result["timed_out"])
        self.assertFalse(result["cancelled"])

    def test_a_command_writes_only_inside_the_selected_folder(self) -> None:
        outside = self.base / "outside.txt"
        self.assertTrue(outside.parent.exists())
        result = self.run_argv("sh", "-c", f"echo written > {outside} && echo WROTE")
        self.assertNotEqual(result["exit_code"], 0)
        self.assertFalse(outside.exists(), "the sandbox let a command write outside the approved folder")
        control = subprocess.run(["/bin/sh", "-c", f"echo written > {outside}"], check=True)
        self.assertTrue(control.returncode == 0 and outside.exists(), "the control could not write, so the test proves nothing")

    def test_a_command_has_no_network(self) -> None:
        listener = socket.socket()
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", 0))
        listener.listen(4)
        probe = "import socket; s=socket.socket(); print(s.connect_ex(('127.0.0.1', %d)))" % listener.getsockname()[1]
        try:
            reachable = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, check=True)
            self.assertEqual(reachable.stdout.strip(), "0", "the control could not connect, so denial would mean nothing")
        finally:
            listener.close()
        self.assertEqual(self.run_argv("python3", "-c", probe)["stdout"].strip(), "1")

    def test_a_command_cannot_read_the_application_data_directory(self) -> None:
        secret = self.app_data / "vault-key.local"
        secret.write_text("not-a-real-key\n", encoding="utf-8")
        result = self.run_argv("sh", "-c", f"cat {secret}")
        self.assertNotEqual(result["exit_code"], 0)
        self.assertNotIn("not-a-real-key", result["stdout"] + result["stderr"])

    def test_a_command_is_stopped_at_its_deadline(self) -> None:
        started = time.monotonic()
        result = self.run_argv("sleep", "30", COMMAND_SECONDS=1)
        self.assertTrue(result["timed_out"])
        self.assertFalse(result["cancelled"])
        self.assertLess(time.monotonic() - started, 5)

    def test_a_cancelled_command_stops_instead_of_running_on(self) -> None:
        command = self.harness.prepare_command({"argv": ["sleep", "30"]})
        toggled = {"done": False}

        def cancel() -> bool:
            value, toggled["done"] = toggled["done"], True
            return value

        result = self.harness.run_command(command, cancel=cancel)
        self.assertTrue(result["cancelled"])
        self.assertFalse(result["timed_out"])
        self.assertNotEqual(result["exit_code"], 0)

    def test_long_output_keeps_both_ends_within_the_budget(self) -> None:
        result = self.run_argv("python3", "-c", "print(('abcdefgh' * 2000))", MAX_COMMAND_OUTPUT=200)
        self.assertTrue(result["truncated"])
        self.assertLess(len(result["stdout"]), 400)
        self.assertIn("bytes not shown", result["stdout"])
        self.assertTrue(result["stdout"].endswith("h\n"), "the tail of the output was dropped")

    def test_only_a_stable_program_name_is_accepted(self) -> None:
        for argv in (["definitely-not-a-program"], ["../etc/passwd"], ["/bin/cat", "note.txt"],
                     ["sh", "-c", "echo \x00"], ["sh", "-c", "echo " + "y" * 9_000]):
            with self.subTest(argv=argv[0]):
                with self.assertRaises(ToolError):
                    self.harness.prepare_command({"argv": argv})

    def test_a_command_needs_its_own_permission(self) -> None:
        restricted = ToolHarness(ToolPermissions(tools_enabled=True, command_run=False),
                                 self.app_data / "tool-history.jsonl", require_selected_folder=True)
        with self.assertRaises(ToolError):
            restricted.prepare_command({"argv": ["echo", "hi"]})

    def test_approval_does_not_survive_a_change_to_the_folder(self) -> None:
        command = self.harness.prepare_command({"argv": ["echo", "hi"]})
        self.harness.permissions.selected_folder = str(self.base)
        with self.assertRaises(ToolError):
            self.harness.run_command(command)

    def test_history_records_a_run_without_its_output(self) -> None:
        self.run_argv("python3", "-c", "print('secret-build-log')")
        rows = [json.loads(line) for line in (self.app_data / "tool-history.jsonl").read_text().splitlines()]
        self.assertEqual([row["tool"] for row in rows], ["command_run", "command_run"])
        self.assertEqual(rows[-1]["exit_code"], 0)
        self.assertFalse(rows[-1]["timed_out"])
        self.assertNotIn("secret-build-log", (self.app_data / "tool-history.jsonl").read_text(encoding="utf-8"))


class ScreenGrantTests(unittest.TestCase):
    def test_only_one_active_grant_and_it_expires(self) -> None:
        registry = ScreenGrantRegistry()
        first = registry.grant(ScreenGrant(kind="tab", target_id="tab-1", label="Safari tab", app_name="Safari", url="https://example.invalid"))
        self.assertIs(registry.active(), first)
        second = registry.grant(ScreenGrant(kind="window", target_id="win-2", label="Editor window", app_name="Code"))
        self.assertIs(registry.active(), second)
        registry.revoke()
        self.assertIsNone(registry.active())

    def test_list_available_targets_invents_nothing(self) -> None:
        result = ScreenGrantRegistry().list_available_targets()
        self.assertEqual(result["available"], [])
        self.assertIn("ScreenCaptureKit", str(result["reason"]))


if __name__ == "__main__":
    unittest.main()
