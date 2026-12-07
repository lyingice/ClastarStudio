import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {
  copyEntryToExport,
  looksLikeModResourceRoot,
  resolveExportRoot,
} from "../copy-policy.js"

const ASSET_REL = "assets/demo/textures/block/ruby.png"

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clastar-copy-test-")))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeBridge(t, files = { [ASSET_REL]: "PNGDATA" }) {
  const base = tempDir(t)
  const bridge = path.join(base, "bridge")
  fs.mkdirSync(path.join(bridge, "files"), { recursive: true })
  for (const [rel, data] of Object.entries(files)) {
    const target = path.join(bridge, "files", ...rel.split("/"))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data)
  }
  fs.writeFileSync(path.join(bridge, "index.json"), JSON.stringify({ assets: [], models: [] }))
  return { base, bridge }
}

function makeEntry(rel = ASSET_REL, extra = {}) {
  return {
    ref: "clastar:block:demo:ruby",
    resolvedFiles: [{ relPath: rel, absPath: "/untrusted/absolute/path.png", ...extra }],
  }
}

test("missing export root denies copy", () => {
  const state = resolveExportRoot({}, {})
  assert.equal(state.ok, false)
  assert.equal(state.code, "EXPORT_ROOT_NOT_CONFIGURED")

  const direct = copyEntryToExport({
    bridgeDir: "/nonexistent-bridge",
    entry: makeEntry(),
    exportRoot: "",
    targetDir: "/tmp/anything",
  })
  assert.equal(direct.ok, false)
  assert.equal(direct.code, "EXPORT_ROOT_INVALID")
})

test("relative export root is rejected", () => {
  const state = resolveExportRoot({}, { CLASTAR_EXPORT_DIR: "relative/exports" })
  assert.equal(state.ok, false)
  assert.equal(state.code, "EXPORT_ROOT_INVALID")
})

test("env export root wins and existing absolute directory is accepted", (t) => {
  const base = tempDir(t)
  const fromConfig = path.join(base, "config-root")
  const fromEnv = path.join(base, "env-root")
  fs.mkdirSync(fromConfig)
  fs.mkdirSync(fromEnv)
  const state = resolveExportRoot({ exportDir: fromConfig }, { CLASTAR_EXPORT_DIR: fromEnv })
  assert.equal(state.ok, true)
  assert.equal(state.root, fs.realpathSync(fromEnv))
})

test("legal copy creates nested directories and copies snapshot data", (t) => {
  const { base, bridge } = makeBridge(t)
  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const target = path.join(exportRoot, "modA")
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: target,
  })
  assert.equal(result.ok, true)
  assert.equal(result.overwriteIgnored, false)
  assert.equal(result.copied.length, 1)
  assert.equal(result.copied[0].skipped, false)
  assert.equal(fs.readFileSync(path.join(target, ASSET_REL), "utf8"), "PNGDATA")
})

test("target equal to export root is allowed", (t) => {
  const { base, bridge } = makeBridge(t)
  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: exportRoot,
  })
  assert.equal(result.ok, true)
  assert.equal(fs.readFileSync(path.join(exportRoot, ASSET_REL), "utf8"), "PNGDATA")
})

test("existing files are preserved even when overwrite is true", (t) => {
  const { base, bridge } = makeBridge(t)
  const exportRoot = path.join(base, "export")
  const target = path.join(exportRoot, "modA")
  const dest = path.join(target, ASSET_REL)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, "KEEP")
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: target,
    overwrite: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.overwriteIgnored, true)
  assert.equal(fs.readFileSync(dest, "utf8"), "KEEP")
  assert.equal(result.copied[0].skipped, true)
  assert.equal(result.copied[0].reason, "exists")
})

test("target outside the export root is rejected", (t) => {
  const { base, bridge } = makeBridge(t)
  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const outside = path.join(base, "outside")
  fs.mkdirSync(outside)
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: outside,
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "TARGET_OUTSIDE_EXPORT_ROOT")
  assert.equal(fs.existsSync(path.join(outside, ASSET_REL)), false)
})

test("target containing .. cannot escape the export root", (t) => {
  const { base, bridge } = makeBridge(t)
  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: path.join(exportRoot, "..", "outside"),
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "TARGET_OUTSIDE_EXPORT_ROOT")
})

test("relative target is rejected", (t) => {
  const { base, bridge } = makeBridge(t)
  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: "modA",
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "TARGET_NOT_ABSOLUTE")
})

test("target directory symlink/junction is rejected", (t) => {
  const { base, bridge } = makeBridge(t)
  const exportRoot = path.join(base, "export")
  const outside = path.join(base, "outside")
  fs.mkdirSync(exportRoot)
  fs.mkdirSync(outside)
  const link = path.join(exportRoot, "linked")
  try {
    fs.symlinkSync(outside, link, "junction")
  } catch {
    t.skip("symlink/junction creation is not permitted on this platform")
    return
  }
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: path.join(link, "modA"),
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "TARGET_LINK_REJECTED")
  assert.equal(fs.existsSync(path.join(outside, "modA", ASSET_REL)), false)
})

test("source symlink outside the snapshot is rejected", (t) => {
  const { base, bridge } = makeBridge(t, {})
  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const outsideFile = path.join(base, "evil.png")
  fs.writeFileSync(outsideFile, "EVIL")
  const sourceLink = path.join(bridge, "files", ...ASSET_REL.split("/"))
  fs.mkdirSync(path.dirname(sourceLink), { recursive: true })
  try {
    fs.symlinkSync(outsideFile, sourceLink, "file")
  } catch {
    t.skip("file symlink creation is not permitted on this platform")
    return
  }
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: path.join(exportRoot, "modA"),
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "SOURCE_LINK_REJECTED")
})

test("index path traversal is rejected and writes nothing", (t) => {
  const { base, bridge } = makeBridge(t)
  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const outside = path.join(base, "escaped.png")
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry("../escaped.png"),
    exportRoot,
    targetDir: path.join(exportRoot, "modA"),
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "ASSET_PATH_REJECTED")
  assert.equal(fs.existsSync(outside), false)
})

test("typical mod resource root paths are rejected", (t) => {
  const { base, bridge } = makeBridge(t)
  const modRoot = path.join(base, "project", "src", "main", "resources")
  fs.mkdirSync(modRoot, { recursive: true })
  assert.equal(looksLikeModResourceRoot(modRoot), true)

  const rootState = resolveExportRoot({}, { CLASTAR_EXPORT_DIR: modRoot })
  assert.equal(rootState.ok, false)
  assert.equal(rootState.code, "EXPORT_ROOT_IS_MOD_RESOURCE_ROOT")

  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const targetState = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: path.join(exportRoot, "project", "src", "main", "resources"),
  })
  assert.equal(targetState.ok, false)
  assert.equal(targetState.code, "TARGET_IS_MOD_RESOURCE_ROOT")
})

test("missing source is reported as skipped, not copied", (t) => {
  const { base, bridge } = makeBridge(t, {})
  const exportRoot = path.join(base, "export")
  fs.mkdirSync(exportRoot)
  const result = copyEntryToExport({
    bridgeDir: bridge,
    entry: makeEntry(),
    exportRoot,
    targetDir: path.join(exportRoot, "modA"),
  })
  assert.equal(result.ok, true)
  assert.equal(result.copied[0].skipped, true)
  assert.equal(result.copied[0].reason, "source_missing")
})

test("export root symlink is rejected", (t) => {
  const base = tempDir(t)
  const realRoot = path.join(base, "real-root")
  const linkRoot = path.join(base, "link-root")
  fs.mkdirSync(realRoot)
  try {
    fs.symlinkSync(realRoot, linkRoot, "junction")
  } catch {
    t.skip("symlink/junction creation is not permitted on this platform")
    return
  }
  const state = resolveExportRoot({}, { CLASTAR_EXPORT_DIR: linkRoot })
  assert.equal(state.ok, false)
  assert.equal(state.code, "EXPORT_ROOT_INVALID")
})

test("export root with a symlinked ancestor is rejected", (t) => {
  const base = tempDir(t)
  const realDir = path.join(base, "real-dir")
  const linkDir = path.join(base, "link-dir")
  fs.mkdirSync(path.join(realDir, "export"), { recursive: true })
  try {
    fs.symlinkSync(realDir, linkDir, "junction")
  } catch {
    t.skip("symlink/junction creation is not permitted on this platform")
    return
  }
  const state = resolveExportRoot({}, { CLASTAR_EXPORT_DIR: path.join(linkDir, "export") })
  assert.equal(state.ok, false)
  assert.equal(state.code, "EXPORT_ROOT_INVALID")
})
