"""End-to-end tests for PC Agent collaboration MCP tools against a live local Collab HTTP server."""

import hashlib
import importlib.util
import json
import os
import pathlib
import shutil
import sys
import tempfile
import threading
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from services.collab.app.http_app import CollabRouter, build_service, make_stdlib_server

MCP_PATH = ROOT / "tools" / "clastar_mcp.py"
SPEC = importlib.util.spec_from_file_location("clastar_mcp_collab_test", MCP_PATH)
MCP = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MCP)

CLIENT_PATH = ROOT / "tools" / "clastar_collab_client.py"
CSPEC = importlib.util.spec_from_file_location("clastar_collab_client_test", CLIENT_PATH)
CLIENT = importlib.util.module_from_spec(CSPEC)
CSPEC.loader.exec_module(CLIENT)

FIXTURES = ROOT / "contracts" / "collab" / "fixtures"


def load_fixture(name: str):
    fdir = FIXTURES / name
    manifest = json.loads((fdir / "manifest.json").read_text(encoding="utf-8"))
    files = {
        "source": (fdir / "source.pwtex.json").read_bytes(),
        "texture": (fdir / "texture.png").read_bytes(),
    }
    meta = fdir / "texture.png.mcmeta"
    if meta.is_file():
        files["animationMeta"] = meta.read_bytes()
    return manifest, files


class CollabMcpEndToEndTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="clastar-mcp-collab-e2e-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.stage_dir = self.tmp / "stage"
        self.stage_dir.mkdir()
        self.cfg_path = self.tmp / "collab-instances.json"
        self.cred_path = self.tmp / "collab-credentials.json"

        self.service = build_service(
            db_dsn=f"sqlite:///{self.tmp / 'collab.db'}",
            blob_dir=str(self.tmp / "blobs"),
            allow_dev_auth=True,
            secure_cookies=False,
            allowed_origins={"http://127.0.0.1"},
        )
        self.addCleanup(self.service.db.close)
        self.router = CollabRouter(self.service)
        self.server = make_stdlib_server(self.router, host="127.0.0.1", port=0)
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)

        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "CLASTAR_COLLAB_STAGE_DIR": str(self.stage_dir),
                "CLASTAR_COLLAB_CONFIG": str(self.cfg_path),
                "CLASTAR_COLLAB_CRED_FILE": str(self.cred_path),
                "COLLAB_SILENT_LOGS": "1",
            },
            clear=False,
        )
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)

        # Seed workspace, users, and published animated sea_singularity v1 + v2
        self.owner = self.service.auth.dev_login("lead@example.com", "Lead")["user"]
        self.artist = self.service.auth.dev_login("artist@example.com", "Artist")["user"]
        self.ws_id = self.service.create_workspace(self.owner, "Mod Assets")["workspace"]["id"]
        inv_id = self.service.create_invitation(self.owner, self.ws_id, "artist@example.com", "editor")["invitation"]["id"]
        self.service.accept_invitation(self.artist, inv_id)

        self.m1, self.f1 = load_fixture("animated_sea_singularity")
        self.m2, self.f2 = load_fixture("conflict_variant")
        _, card_res = self.service.create_card(self.artist, self.ws_id, "海蓝奇点")
        self.card_id = card_res["card"]["id"]

        self.rev1_id = self._commit_and_publish(self.artist, None, self.m1, self.f1, None)
        self.ref1 = f"clastar://asset/{self.service.db.get_instance_id()}/{self.ws_id}/{self.card_id}/{self.rev1_id}"

        grant_res = self.service.create_agent_grant(self.owner, "workspace", workspace_id=self.ws_id, label="E2E MCP")
        self.grant_id = grant_res["grant"]["id"]
        CLIENT.configure_instance(
            self.service.db.get_instance_id(),
            self.base_url,
            grant_res["token"],
            allow_insecure_loopback=True,
        )

    def _stop_server(self):
        self.server.shutdown()
        self.server.server_close()

    def _commit_and_publish(self, author, base_rev_id, manifest, files, expected_rel_id):
        uploads = {}
        for kind, data in files.items():
            sha = hashlib.sha256(data).hexdigest()
            up = self.service.create_upload(author, self.ws_id, kind, sha, len(data))["upload"]
            if up["status"] != "validated":
                self.service.put_upload_content(author, self.ws_id, up["id"], data)
            uploads[kind] = up["id"]
        _, rev_res = self.service.create_revision(author, self.ws_id, self.card_id, base_rev_id, manifest, uploads)
        rev_id = rev_res["revision"]["id"]
        self.service.submit_review(self.owner, self.ws_id, self.card_id, rev_id, "approve")
        self.service.publish_release(self.owner, self.ws_id, self.card_id, rev_id, expected_released_revision_id=expected_rel_id)
        return rev_id

    def _call_mcp(self, name, args):
        resp = MCP.handle_message({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": args},
        })
        result = resp["result"]
        return json.loads(result["content"][0]["text"]), bool(result.get("isError"))

    def test_closed_browser_search_get_stage_pinned_ref_and_withdrawal(self):
        # Verify tools are advertised via tools/list
        listed = MCP.handle_message({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"]
        names = {t["name"] for t in listed}
        self.assertTrue({"clastar_search_shared_assets", "clastar_get_shared_asset", "clastar_stage_shared_asset"}.issubset(names))

        # Search published assets without any browser tab open
        search_res, is_err = self._call_mcp("clastar_search_shared_assets", {"query": "海蓝奇点"})
        self.assertFalse(is_err, search_res)
        self.assertEqual(len(search_res["assets"]), 1)
        self.assertEqual(search_res["assets"][0]["assetRef"], self.ref1)

        # Get pinned asset metadata
        get_res, is_err = self._call_mcp("clastar_get_shared_asset", {"assetRef": self.ref1})
        self.assertFalse(is_err, get_res)
        self.assertEqual(get_res["asset"]["suggestedPaths"]["texturePath"], "assets/examplemod/textures/item/sea_singularity.png")
        self.assertEqual(get_res["asset"]["suggestedPaths"]["animationMetaPath"], "assets/examplemod/textures/item/sea_singularity.png.mcmeta")
        self.assertNotIn("source", get_res["asset"]["artifacts"])

        # Stage pinned v1 -> verifies SHA-256 of PNG and .mcmeta
        st1, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": self.ref1})
        self.assertFalse(is_err, st1)
        self.assertFalse(st1["reused"])
        staged_png = self.stage_dir / st1["receipt"]["files"]["texture"]["relativePath"]
        staged_meta = self.stage_dir / st1["receipt"]["files"]["animationMeta"]["relativePath"]
        self.assertEqual(staged_png.read_bytes(), self.f1["texture"])
        self.assertEqual(staged_meta.read_bytes(), self.f1["animationMeta"])

        # Publish v2 -> staging old pinned ref1 AGAIN still returns exact v1 bytes & reuses verified receipt
        rev2_id = self._commit_and_publish(self.artist, self.rev1_id, self.m2, self.f2, self.rev1_id)
        ref2 = f"clastar://asset/{self.service.db.get_instance_id()}/{self.ws_id}/{self.card_id}/{rev2_id}"
        st1_again, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": self.ref1})
        self.assertFalse(is_err, st1_again)
        self.assertTrue(st1_again["reused"])
        self.assertEqual(staged_png.read_bytes(), self.f1["texture"])

        # Withdraw v1 -> old ref1 returns RELEASE_WITHDRAWN, new ref2 works cleanly
        self.service.withdraw_release(self.owner, self.ws_id, self.card_id, self.rev1_id)
        gone_res, is_err = self._call_mcp("clastar_get_shared_asset", {"assetRef": self.ref1})
        self.assertTrue(is_err)
        self.assertEqual(gone_res["code"], "RELEASE_WITHDRAWN")

        st2, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": ref2})
        self.assertFalse(is_err, st2)
        staged_png2 = self.stage_dir / st2["receipt"]["files"]["texture"]["relativePath"]
        self.assertEqual(staged_png2.read_bytes(), self.f2["texture"])

        # Revoke agent grant -> subsequent call rejected with UNAUTHORIZED
        self.service.revoke_agent_grant(self.owner, self.grant_id)
        revoked_res, is_err = self._call_mcp("clastar_get_shared_asset", {"assetRef": ref2})
        self.assertTrue(is_err)
        self.assertEqual(revoked_res["code"], "UNAUTHORIZED")

    def test_digest_mismatch_preserves_diagnostic_state_and_retry_succeeds(self):
        # Corrupt the PNG blob in server storage to trigger SHA-256 mismatch during download
        png_sha = self.m1["artifacts"]["texture"]["sha256"]
        blob_path = self.tmp / "blobs" / self.ws_id / png_sha[:2] / png_sha
        original_bytes = blob_path.read_bytes()
        blob_path.write_bytes(b"CORRUPTED_BYTES" + original_bytes[15:])

        bad_res, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": self.ref1})
        self.assertTrue(is_err)
        self.assertEqual(bad_res["code"], "ARTIFACT_DIGEST_MISMATCH")
        target_dir = self.stage_dir / "staged" / self.ws_id / self.card_id / self.rev1_id
        self.assertFalse((target_dir / "receipt.json").exists())
        self.assertTrue((target_dir / "stage_error.json").is_file())

        # Restore valid bytes and retry -> clean success, diagnostic error file removed
        blob_path.write_bytes(original_bytes)
        ok_res, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": self.ref1})
        self.assertFalse(is_err, ok_res)
        self.assertTrue((target_dir / "receipt.json").is_file())
        self.assertFalse((target_dir / "stage_error.json").exists())

    def test_staging_boundary_rejects_mod_root_and_invalid_stage_dirs(self):
        # Reject unset CLASTAR_COLLAB_STAGE_DIR
        os.environ.pop("CLASTAR_COLLAB_STAGE_DIR", None)
        res, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": self.ref1})
        self.assertTrue(is_err)
        self.assertEqual(res["code"], "STAGE_ROOT_NOT_CONFIGURED")

        # Reject relative stage dir
        os.environ["CLASTAR_COLLAB_STAGE_DIR"] = "relative/stage"
        res, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": self.ref1})
        self.assertTrue(is_err)
        self.assertEqual(res["code"], "STAGE_ROOT_INVALID")

        # Reject real Minecraft mod resource root
        mod_res_root = self.tmp / "my-mod" / "src" / "main" / "resources"
        mod_res_root.mkdir(parents=True)
        os.environ["CLASTAR_COLLAB_STAGE_DIR"] = str(mod_res_root)
        res, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": self.ref1})
        self.assertTrue(is_err)
        self.assertEqual(res["code"], "STAGE_ROOT_IS_MOD_RESOURCE_ROOT")

        # Reject pack directory containing pack.mcmeta
        pack_dir = self.tmp / "resourcepack"
        pack_dir.mkdir()
        (pack_dir / "pack.mcmeta").write_text('{"pack":{"pack_format":34,"description":"demo"}}', encoding="utf-8")
        os.environ["CLASTAR_COLLAB_STAGE_DIR"] = str(pack_dir)
        res, is_err = self._call_mcp("clastar_stage_shared_asset", {"assetRef": self.ref1})
        self.assertTrue(is_err)
        self.assertEqual(res["code"], "STAGE_ROOT_IS_MOD_RESOURCE_ROOT")


if __name__ == "__main__":
    unittest.main()
