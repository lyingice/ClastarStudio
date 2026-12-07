// Copy policy shared by the DSH asset tools.
//
// Authorization comes only from the host/launcher configuration:
//   - CLASTAR_EXPORT_DIR (preferred, unified with tools/clastar_mcp.py)
//   - config.exportDir (optional DSH host config, read at plugin startup)
// A tool argument such as target_dir can never grant a new export root.
//
// Once a root is configured, copies may only land inside that root (or one of
// its subdirectories). Existing files are never overwritten, including when the
// legacy `overwrite` flag is passed. Source paths are re-derived from snapshot
// relative paths and checked against links / reparse points.

import fs from "node:fs"
import path from "node:path"

export const EXPORT_ROOT_ENV = "CLASTAR_EXPORT_DIR"

const MOD_RESOURCE_SEQUENCES = [
  ["src", "main", "resources"],
  ["src", "main", "java"],
  ["src", "client", "resources"],
  ["src", "client", "java"],
  ["src", "test", "resources"],
]

export class ExportPolicyError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "ExportPolicyError"
    this.code = code
  }
}

export function looksLikeModResourceRoot(rawPath) {
  const parts = String(rawPath || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((part) => part.toLowerCase())
  for (const seq of MOD_RESOURCE_SEQUENCES) {
    for (let i = 0; i + seq.length <= parts.length; i += 1) {
      let hit = true
      for (let j = 0; j < seq.length; j += 1) {
        if (parts[i + j] !== seq[j]) {
          hit = false
          break
        }
      }
      if (hit) return true
    }
  }
  return false
}

function isInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath)
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))
}

function samePath(a, b) {
  const na = path.normalize(a)
  const nb = path.normalize(b)
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath)
  } catch (err) {
    if (err?.code === "ENOENT") return null
    throw err
  }
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath)
  } catch (err) {
    if (err?.code === "ENOENT") return null
    throw err
  }
}

function lexists(targetPath) {
  return safeLstat(targetPath) !== null
}

function checkPathNoLinks(rootDir, targetPath, code) {
  const rel = path.relative(rootDir, targetPath)
  if (rel === "") {
    const rootStat = safeLstat(rootDir)
    if (rootStat) {
      if (rootStat.isSymbolicLink()) {
        throw new ExportPolicyError(code, "拒绝符号链接/重解析点: " + rootDir)
      }
      const rootReal = safeRealpath(rootDir)
      if (rootReal && !samePath(rootReal, rootDir)) {
        throw new ExportPolicyError(code, "拒绝重解析路径: " + rootDir)
      }
    }
    return
  }
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new ExportPolicyError(code, "路径跳出允许的根目录。")
  }
  let cur = rootDir
  for (const part of rel.split(path.sep)) {
    if (!part || part === ".") continue
    cur = path.join(cur, part)
    const st = safeLstat(cur)
    if (!st) return
    if (st.isSymbolicLink()) {
      throw new ExportPolicyError(code, "拒绝符号链接/重解析点: " + cur)
    }
    const real = safeRealpath(cur)
    if (!real || !isInsideDir(rootDir, real)) {
      throw new ExportPolicyError(code, "路径经链接跳出允许目录: " + cur)
    }
    if (!samePath(real, cur)) {
      throw new ExportPolicyError(code, "拒绝重解析路径: " + cur)
    }
    if (cur !== targetPath && !st.isDirectory()) {
      throw new ExportPolicyError(code, "路径父级不是目录: " + cur)
    }
  }
}

function checkAbsolutePathNoLinks(rawPath, code) {
  const absolute = path.resolve(rawPath)
  const anchor = path.parse(absolute).root
  if (!anchor) {
    throw new ExportPolicyError(code, "路径必须是绝对路径。")
  }
  let cur = anchor
  const anchorStat = safeLstat(cur)
  if (anchorStat) {
    if (anchorStat.isSymbolicLink()) {
      throw new ExportPolicyError(code, "拒绝符号链接/重解析点: " + cur)
    }
    const anchorReal = safeRealpath(cur)
    if (anchorReal && !samePath(anchorReal, cur)) {
      throw new ExportPolicyError(code, "拒绝重解析路径: " + cur)
    }
  }
  for (const part of absolute.slice(anchor.length).split(path.sep)) {
    if (!part) continue
    cur = path.join(cur, part)
    const st = safeLstat(cur)
    if (!st) {
      throw new ExportPolicyError(code, "路径不存在或不可访问: " + cur)
    }
    if (st.isSymbolicLink()) {
      throw new ExportPolicyError(code, "拒绝符号链接/重解析点: " + cur)
    }
    const real = safeRealpath(cur)
    if (!real || !samePath(real, cur)) {
      throw new ExportPolicyError(code, "拒绝重解析路径: " + cur)
    }
  }
}

function ensureDirNoLinks(rootDir, directory, code) {
  const rel = path.relative(rootDir, directory)
  if (rel !== "" && (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))) {
    throw new ExportPolicyError(code, "目录跳出允许的根目录。")
  }
  let cur = rootDir
  if (rel !== "") {
    for (const part of rel.split(path.sep)) {
      if (!part || part === ".") continue
      cur = path.join(cur, part)
      let st = safeLstat(cur)
      if (!st) {
        try {
          fs.mkdirSync(cur)
        } catch (err) {
          if (err?.code !== "EEXIST") throw err
        }
        st = fs.lstatSync(cur)
      }
      if (st.isSymbolicLink()) {
        throw new ExportPolicyError(code, "拒绝符号链接/重解析点: " + cur)
      }
      if (!st.isDirectory()) {
        throw new ExportPolicyError(code, "路径不是目录: " + cur)
      }
    }
  }
  checkPathNoLinks(rootDir, directory, code)
}

function safeRelPath(raw) {
  if (typeof raw !== "string") return null
  const norm = raw.replace(/\\/g, "/").trim()
  if (!norm || norm.startsWith("/") || norm.includes(":") || norm.includes("\0")) return null
  const parts = norm.split("/").filter(Boolean)
  if (!parts.length || parts.some((p) => p === "." || p === "..")) return null
  return parts.join("/")
}

export function resolveExportRoot(config = {}, env = process.env) {
  const fromCfg = typeof config?.exportDir === "string" ? config.exportDir.trim() : ""
  const fromEnv = typeof env?.[EXPORT_ROOT_ENV] === "string" ? env[EXPORT_ROOT_ENV].trim() : ""
  const raw = fromEnv || fromCfg
  if (!raw) {
    return {
      ok: false,
      code: "EXPORT_ROOT_NOT_CONFIGURED",
      error: "未配置导出根。请在启动 DSH 前把 CLASTAR_EXPORT_DIR 设为绝对目录；复制已拒绝。",
    }
  }
  if (!path.isAbsolute(raw)) {
    return { ok: false, code: "EXPORT_ROOT_INVALID", error: "CLASTAR_EXPORT_DIR 必须是绝对路径。" }
  }
  try {
    checkAbsolutePathNoLinks(raw, "EXPORT_ROOT_INVALID")
  } catch (err) {
    return {
      ok: false,
      code: err instanceof ExportPolicyError ? err.code : "EXPORT_ROOT_INVALID",
      error: err?.message || "CLASTAR_EXPORT_DIR 路径不可访问。",
    }
  }
  let st
  try {
    st = fs.lstatSync(raw)
  } catch {
    return { ok: false, code: "EXPORT_ROOT_INVALID", error: "CLASTAR_EXPORT_DIR 指向的目录不存在或不可访问。" }
  }
  if (st.isSymbolicLink()) {
    return { ok: false, code: "EXPORT_ROOT_INVALID", error: "CLASTAR_EXPORT_DIR 不能是符号链接/重解析点。" }
  }
  if (!st.isDirectory()) {
    return { ok: false, code: "EXPORT_ROOT_INVALID", error: "CLASTAR_EXPORT_DIR 必须是已存在的目录。" }
  }
  let real
  try {
    real = fs.realpathSync(raw)
  } catch {
    return { ok: false, code: "EXPORT_ROOT_INVALID", error: "CLASTAR_EXPORT_DIR 无法解析为真实路径。" }
  }
  if (path.dirname(real) === real) {
    return { ok: false, code: "EXPORT_ROOT_INVALID", error: "CLASTAR_EXPORT_DIR 不能是文件系统根目录。" }
  }
  if (looksLikeModResourceRoot(real)) {
    return {
      ok: false,
      code: "EXPORT_ROOT_IS_MOD_RESOURCE_ROOT",
      error: "CLASTAR_EXPORT_DIR 命中典型模组资源根路径（如 src/main/resources），已拒绝。",
    }
  }
  return { ok: true, root: real }
}

export function resolveTargetDir(exportRoot, rawTarget) {
  const raw = typeof rawTarget === "string" ? rawTarget.trim() : ""
  if (!raw) throw new ExportPolicyError("TARGET_REQUIRED", "缺少 target_dir 参数。")
  if (!path.isAbsolute(raw)) {
    throw new ExportPolicyError("TARGET_NOT_ABSOLUTE", "target_dir 必须是绝对路径。")
  }
  const lexical = path.resolve(raw)
  if (!isInsideDir(exportRoot, lexical)) {
    throw new ExportPolicyError("TARGET_OUTSIDE_EXPORT_ROOT", "target_dir 必须位于 CLASTAR_EXPORT_DIR 内。")
  }
  if (looksLikeModResourceRoot(lexical)) {
    throw new ExportPolicyError(
      "TARGET_IS_MOD_RESOURCE_ROOT",
      "拒绝写入典型模组资源根路径（如 src/main/resources）。",
    )
  }
  checkPathNoLinks(exportRoot, lexical, "TARGET_LINK_REJECTED")
  const real = safeRealpath(lexical) || lexical
  if (!isInsideDir(exportRoot, real)) {
    throw new ExportPolicyError("TARGET_OUTSIDE_EXPORT_ROOT", "target_dir 的真实路径跳出导出根。")
  }
  if (looksLikeModResourceRoot(real)) {
    throw new ExportPolicyError(
      "TARGET_IS_MOD_RESOURCE_ROOT",
      "拒绝写入典型模组资源根路径（如 src/main/resources）。",
    )
  }
  if (lexists(lexical) && !fs.lstatSync(lexical).isDirectory()) {
    throw new ExportPolicyError("TARGET_NOT_DIRECTORY", "target_dir 已存在但不是目录。")
  }
  return real
}

function bridgeFilesRoot(bridgeDir) {
  let bridgeReal
  try {
    bridgeReal = fs.realpathSync(bridgeDir)
  } catch {
    throw new ExportPolicyError("SOURCE_STORE_MISSING", "DSH 快照目录不存在或不可访问。")
  }
  const lexical = path.join(bridgeReal, "files")
  let st
  try {
    st = fs.lstatSync(lexical)
  } catch {
    throw new ExportPolicyError("SOURCE_STORE_MISSING", "DSH 快照 files 目录不存在。")
  }
  if (st.isSymbolicLink()) {
    throw new ExportPolicyError("SOURCE_LINK_REJECTED", "DSH 快照 files 目录不能是链接/重解析点。")
  }
  if (!st.isDirectory()) {
    throw new ExportPolicyError("SOURCE_STORE_MISSING", "DSH 快照 files 路径不是目录。")
  }
  const real = fs.realpathSync(lexical)
  if (!isInsideDir(bridgeReal, real)) {
    throw new ExportPolicyError("SOURCE_OUTSIDE_BRIDGE", "DSH 快照 files 目录真实路径跳出快照根。")
  }
  return { lexical, real }
}

function resolveSourceFile(filesRoot, rel) {
  const srcLex = path.resolve(filesRoot.lexical, rel)
  if (!isInsideDir(filesRoot.lexical, srcLex)) {
    throw new ExportPolicyError("ASSET_PATH_REJECTED", "资产源路径跳出快照 files 目录。")
  }
  checkPathNoLinks(filesRoot.lexical, srcLex, "SOURCE_LINK_REJECTED")
  const st = safeLstat(srcLex)
  if (!st) return null
  if (st.isSymbolicLink()) {
    throw new ExportPolicyError("SOURCE_LINK_REJECTED", "资产源不能是链接/重解析点: " + rel)
  }
  if (!st.isFile()) return null
  const real = fs.realpathSync(srcLex)
  if (!isInsideDir(filesRoot.real, real)) {
    throw new ExportPolicyError("SOURCE_OUTSIDE_BRIDGE", "资产源真实路径跳出快照 files 目录。")
  }
  return real
}

export function copyEntryToExport({ bridgeDir, entry, exportRoot, targetDir, overwrite } = {}) {
  const rawRoot = typeof exportRoot === "string" ? exportRoot.trim() : ""
  if (!rawRoot || !path.isAbsolute(rawRoot)) {
    return { ok: false, code: "EXPORT_ROOT_INVALID", error: "导出根无效。" }
  }
  const rootState = resolveExportRoot({ exportDir: rawRoot }, {})
  if (!rootState.ok) {
    return { ok: false, code: rootState.code, error: rootState.error }
  }
  const root = rootState.root
  try {
    const target = resolveTargetDir(root, targetDir)
    const filesRoot = bridgeFilesRoot(bridgeDir)
    const candidates = entry?.resolvedFiles || entry?.resolvedParts || (entry?.relPath || entry?.path ? [entry] : [])
    const plan = []
    const copied = []

    for (const candidate of candidates) {
      const destRel = safeRelPath(candidate?.relPath || candidate?.path || "")
      const sourceRel = safeRelPath(candidate?.sourceRelPath || candidate?.relPath || candidate?.path || "")
      if (!destRel || !sourceRel) {
        throw new ExportPolicyError("ASSET_PATH_REJECTED", "资产索引包含不安全路径，已拒绝整批复制。")
      }
      const src = resolveSourceFile(filesRoot, sourceRel)
      const dest = path.resolve(target, destRel)
      if (!isInsideDir(root, dest) || !isInsideDir(target, dest)) {
        throw new ExportPolicyError("ASSET_PATH_REJECTED", "资产目标路径跳出授权导出目录。")
      }
      if (looksLikeModResourceRoot(dest)) {
        throw new ExportPolicyError("ASSET_PATH_REJECTED", "资产目标路径命中模组资源根黑名单。")
      }
      checkPathNoLinks(target, dest, "TARGET_LINK_REJECTED")
      if (!src) {
        copied.push({ relPath: destRel, destPath: dest, skipped: true, reason: "source_missing" })
        continue
      }
      plan.push({ relPath: destRel, src, dest })
    }

    for (const item of plan) {
      if (lexists(item.dest)) {
        copied.push({ relPath: item.relPath, destPath: item.dest, skipped: true, reason: "exists" })
        continue
      }
      ensureDirNoLinks(root, path.dirname(item.dest), "TARGET_LINK_REJECTED")
      try {
        fs.copyFileSync(item.src, item.dest, fs.constants.COPYFILE_EXCL)
        copied.push({ relPath: item.relPath, destPath: item.dest, skipped: false })
      } catch (err) {
        if (err?.code === "EEXIST") {
          copied.push({ relPath: item.relPath, destPath: item.dest, skipped: true, reason: "exists" })
        } else {
          throw err
        }
      }
    }

    return {
      ok: true,
      ref: entry?.ref,
      exportRoot: root,
      targetDir: target,
      overwriteIgnored: overwrite === true,
      copied,
    }
  } catch (err) {
    if (err instanceof ExportPolicyError) {
      return { ok: false, code: err.code, error: err.message, exportRoot: root }
    }
    return { ok: false, code: "COPY_FAILED", error: "复制失败: " + (err?.message || String(err)), exportRoot: root }
  }
}
