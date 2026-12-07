import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

TOOLS_DIR = pathlib.Path(__file__).resolve().parents[1]
MODULE_PATH = TOOLS_DIR / "clastar_mcp.py"
SPEC = importlib.util.spec_from_file_location("clastar_mcp_copy_contract", MODULE_PATH)
MCP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MCP)

ASSET_REL = "assets/demo/textures/block/ruby.png"
ASSET_REF = "clastar:block:demo:ruby"


class CopyContractTests(unittest.TestCase):
    def setUp(self):
        self.base = pathlib.Path(tempfile.mkdtemp(prefix="clastar-mcp-copy-test-")).resolve()
        self.bridge = self.base / "bridge"
        (self.bridge / "files").mkdir(parents=True)
        self.export = self.base / "export"
        self.export.mkdir()
        self.addCleanup(shutil.rmtree, self.base, True)
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "CLASTAR_DSH_BRIDGE_DIR": str(self.bridge),
                "CLASTAR_EXPORT_DIR": str(self.export),
            },
            clear=False,
        )
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        self.write_index([])

    def write_index(self, assets=None, models=None):
        payload = {"assets": assets or [], "models": models or []}
        (self.bridge / "index.json").write_text(
            json.dumps(payload, ensure_ascii=False), encoding="utf-8"
        )

    def write_source(self, rel=ASSET_REL, data=b"PNGDATA"):
        target = self.bridge / "files" / pathlib.PurePosixPath(rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return target

    def asset_entry(self, rel=ASSET_REL, ref=ASSET_REF):
        return {"ref": ref, "id": "asset-1", "name": "Ruby", "paths": [rel]}

    def call(self, args):
        raw = MCP.tool_copy_asset_to_mod_dir(args)
        return json.loads(raw["content"][0]["text"])

    def assert_code(self, payload, code):
        self.assertFalse(payload.get("ok"))
        self.assertEqual(payload.get("code"), code, payload)

    def make_symlink(self, target, link, directory=False):
        try:
            os.symlink(str(target), str(link), target_is_directory=directory)
        except (OSError, NotImplementedError) as exc:
            self.skipTest("symlink creation is not permitted: %s" % exc)

    def test_missing_export_root_denies_copy(self):
        os.environ.pop("CLASTAR_EXPORT_DIR", None)
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": str(self.export / "modA")})
        self.assert_code(payload, "EXPORT_ROOT_NOT_CONFIGURED")
        self.assertFalse((self.export / "modA" / ASSET_REL).exists())

    def test_relative_export_root_is_rejected(self):
        os.environ["CLASTAR_EXPORT_DIR"] = "relative/exports"
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": str(self.export / "modA")})
        self.assert_code(payload, "EXPORT_ROOT_INVALID")

    def test_missing_export_root_directory_is_rejected(self):
        os.environ["CLASTAR_EXPORT_DIR"] = str(self.base / "does-not-exist")
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": str(self.export / "modA")})
        self.assert_code(payload, "EXPORT_ROOT_INVALID")

    def test_export_root_symlink_is_rejected(self):
        real_root = self.base / "real-root"
        real_root.mkdir()
        link_root = self.base / "link-root"
        self.make_symlink(real_root, link_root, directory=True)
        self.addCleanup(lambda: os.unlink(link_root) if os.path.lexists(str(link_root)) else None)
        os.environ["CLASTAR_EXPORT_DIR"] = str(link_root)
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": str(real_root / "modA")})
        self.assert_code(payload, "EXPORT_ROOT_INVALID")

    def test_export_root_with_symlinked_ancestor_is_rejected(self):
        real_dir = self.base / "real-dir"
        (real_dir / "export").mkdir(parents=True)
        link_dir = self.base / "link-dir"
        self.make_symlink(real_dir, link_dir, directory=True)
        self.addCleanup(lambda: os.unlink(link_dir) if os.path.lexists(str(link_dir)) else None)
        os.environ["CLASTAR_EXPORT_DIR"] = str(link_dir / "export")
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call(
            {"ref": ASSET_REF, "target_dir": str(real_dir / "export" / "modA")}
        )
        self.assert_code(payload, "EXPORT_ROOT_INVALID")

    def test_export_root_that_is_mod_resource_root_is_rejected(self):
        mod_root = self.base / "project" / "src" / "main" / "resources"
        mod_root.mkdir(parents=True)
        os.environ["CLASTAR_EXPORT_DIR"] = str(mod_root)
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": str(mod_root / "modA")})
        self.assert_code(payload, "EXPORT_ROOT_IS_MOD_RESOURCE_ROOT")

    def test_legal_target_copies_and_creates_directories(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        target = self.export / "modA"
        payload = self.call({"ref": ASSET_REF, "target_dir": str(target)})
        self.assertTrue(payload.get("ok"), payload)
        self.assertEqual(payload.get("overwriteIgnored"), False)
        self.assertEqual(payload["copied"][0]["skipped"], False)
        self.assertEqual((target / ASSET_REL).read_bytes(), b"PNGDATA")

    def test_export_root_itself_is_allowed_as_target(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": str(self.export)})
        self.assertTrue(payload.get("ok"), payload)
        self.assertEqual((self.export / ASSET_REL).read_bytes(), b"PNGDATA")

    def test_existing_file_is_preserved_even_with_overwrite_true(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        target = self.export / "modA"
        dest = target / ASSET_REL
        dest.parent.mkdir(parents=True)
        dest.write_bytes(b"KEEP")
        payload = self.call({"ref": ASSET_REF, "target_dir": str(target), "overwrite": True})
        self.assertTrue(payload.get("ok"), payload)
        self.assertEqual(payload.get("overwriteIgnored"), True)
        self.assertEqual(dest.read_bytes(), b"KEEP")
        self.assertEqual(payload["copied"][0]["skipped"], True)
        self.assertEqual(payload["copied"][0]["reason"], "exists")

    def test_target_outside_export_root_is_rejected(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        outside = self.base / "outside"
        outside.mkdir()
        payload = self.call({"ref": ASSET_REF, "target_dir": str(outside)})
        self.assert_code(payload, "TARGET_OUTSIDE_EXPORT_ROOT")
        self.assertFalse((outside / ASSET_REL).exists())

    def test_target_traversal_is_rejected(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call(
            {"ref": ASSET_REF, "target_dir": str(self.export / ".." / "outside")}
        )
        self.assert_code(payload, "TARGET_OUTSIDE_EXPORT_ROOT")

    def test_relative_target_is_rejected(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": "modA"})
        self.assert_code(payload, "TARGET_NOT_ABSOLUTE")

    def test_target_symlink_is_rejected(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        outside = self.base / "outside"
        outside.mkdir()
        link = self.export / "linked"
        self.make_symlink(outside, link, directory=True)
        self.addCleanup(lambda: os.unlink(link) if os.path.lexists(str(link)) else None)
        payload = self.call({"ref": ASSET_REF, "target_dir": str(link / "modA")})
        self.assert_code(payload, "TARGET_LINK_REJECTED")
        self.assertFalse((outside / "modA" / ASSET_REL).exists())

    @unittest.skipUnless(os.name == "nt", "Windows junction test")
    def test_target_junction_is_rejected(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        outside = self.base / "outside"
        outside.mkdir()
        junction = self.export / "junction"
        proc = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(junction), str(outside)],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            self.skipTest("mklink /J unavailable: %s" % (proc.stderr or proc.stdout))
        self.addCleanup(
            lambda: os.rmdir(junction) if os.path.lexists(str(junction)) else None
        )
        payload = self.call({"ref": ASSET_REF, "target_dir": str(junction / "modA")})
        self.assert_code(payload, "TARGET_LINK_REJECTED")
        self.assertFalse((outside / "modA" / ASSET_REL).exists())

    def test_source_symlink_is_rejected(self):
        outside_file = self.base / "evil.png"
        outside_file.write_bytes(b"EVIL")
        source_link = self.bridge / "files" / pathlib.PurePosixPath(ASSET_REL)
        source_link.parent.mkdir(parents=True)
        self.make_symlink(outside_file, source_link, directory=False)
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": str(self.export / "modA")})
        self.assert_code(payload, "SOURCE_LINK_REJECTED")
        self.assertFalse((self.export / "modA" / ASSET_REL).exists())

    def test_index_path_traversal_is_rejected(self):
        outside_file = self.base / "escaped.png"
        outside_file.write_bytes(b"EVIL")
        self.write_index([self.asset_entry("../escaped.png", "clastar:block:demo:traversal")])
        payload = self.call(
            {"ref": "clastar:block:demo:traversal", "target_dir": str(self.export / "modA")}
        )
        self.assert_code(payload, "ASSET_PATH_REJECTED")
        self.assertFalse((self.export / "modA" / "escaped.png").exists())

    def test_mod_resource_target_is_rejected(self):
        self.write_source()
        self.write_index([self.asset_entry()])
        target = self.export / "project" / "src" / "main" / "resources"
        payload = self.call({"ref": ASSET_REF, "target_dir": str(target)})
        self.assert_code(payload, "TARGET_IS_MOD_RESOURCE_ROOT")

    def test_missing_source_is_skipped(self):
        self.write_index([self.asset_entry()])
        payload = self.call({"ref": ASSET_REF, "target_dir": str(self.export / "modA")})
        self.assertTrue(payload.get("ok"), payload)
        self.assertEqual(payload["copied"][0]["skipped"], True)
        self.assertEqual(payload["copied"][0]["reason"], "source_missing")


if __name__ == "__main__":
    unittest.main(verbosity=2)
