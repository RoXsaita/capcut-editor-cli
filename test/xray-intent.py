#!/usr/bin/env python3
"""The one optional install of the X-ray must start nothing from the folder it is called in."""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import xray_intent  # noqa: E402


class SetupTests(unittest.TestCase):
    def test_a_planted_module_in_the_current_folder_does_not_run(self):
        with tempfile.TemporaryDirectory() as root:
            folder, ran, real = Path(root) / "shared", Path(root) / "ran", subprocess.run
            folder.mkdir()
            for name in ("venv", "pip"):
                (folder / f"{name}.py").write_text(f"open({str(ran)!r}, 'a').write('{name} ')\n")

            def run(args, **kwargs):
                # The real module needs the network: ask for its help instead, from the shared folder.
                at = args.index("-m")
                real([sys.executable, *args[1:at + 2], "--help"], cwd=folder, capture_output=True)
                return subprocess.CompletedProcess(args, 0, "", "")

            python = Path(root) / "data" / "capcutctl" / "jev-venv" / "bin" / "python"
            with patch.dict(os.environ, {"XDG_DATA_HOME": str(Path(root) / "data")}), \
                    patch.object(xray_intent, "jev_python", side_effect=[None, python]), \
                    patch.object(xray_intent.subprocess, "run", side_effect=run) as calls:
                xray_intent.setup_jev()
            self.assertEqual(calls.call_count, 2)
            self.assertFalse(ran.exists(), ran.read_text() if ran.exists() else "")


if __name__ == "__main__":
    unittest.main()
