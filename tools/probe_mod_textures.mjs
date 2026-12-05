#!/usr/bin/env node
// 只读扫描 Minecraft 模组纹理。
//
// 用法：node tools/probe_mod_textures.mjs <模组根目录> [相对资源根]
//
// 资源根默认为 src/main/resources，只扫描指定的一个资源根。
// 不推断 Gradle 源集，不自动扫描 generated/build，不解码 PNG 或写文件。
// 遍历资源树时跳过符号链接和目录联接。

import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_RESOURCE_ROOT = 'src/main/resources';
const USAGE =
  'Usage: node tools/probe_mod_textures.mjs <mod-root> [resource-root-relative-to-mod-root]';
const NAMESPACE_PATTERN = /^[a-z0-9_.-]+$/;
const TEXTURE_PATH_PATTERN = /^[a-z0-9/._-]+$/;

class ProbeError extends Error {}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function toPosixPath(filePath) {
  return filePath.split(path.sep).join('/');
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`))
  );
}

async function lstatIfExists(filePath) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

function invalidTextureIdReason(namespace, texturePath) {
  if (!NAMESPACE_PATTERN.test(namespace)) {
    return 'namespace must match [a-z0-9_.-]+';
  }
  if (texturePath.length === 0) {
    return 'texture path must not be empty';
  }
  if (!TEXTURE_PATH_PATTERN.test(texturePath)) {
    return 'texture path must match [a-z0-9/._-]+';
  }
  return null;
}

async function main(args) {
  if (args.length < 1 || args.length > 2) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  if (args[0].length === 0) {
    throw new ProbeError('mod root must not be empty');
  }

  const resourceRootArg = args[1] ?? DEFAULT_RESOURCE_ROOT;
  if (resourceRootArg.length === 0) {
    throw new ProbeError('resource root must not be empty');
  }
  if (path.isAbsolute(resourceRootArg) || /^[A-Za-z]:/.test(resourceRootArg)) {
    throw new ProbeError('resource root must be a relative path');
  }

  const modRootInput = path.resolve(args[0]);
  let modRootStat;
  try {
    modRootStat = await stat(modRootInput);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new ProbeError(`mod root does not exist: ${toPosixPath(modRootInput)}`);
    }
    throw error;
  }
  if (!modRootStat.isDirectory()) {
    throw new ProbeError(`mod root is not a directory: ${toPosixPath(modRootInput)}`);
  }

  const modRoot = await realpath(modRootInput);
  const resourceRootCandidate = path.resolve(modRoot, resourceRootArg);
  if (!isWithin(modRoot, resourceRootCandidate)) {
    throw new ProbeError('resource root resolves outside the mod root');
  }

  const resourceRootStat = await lstatIfExists(resourceRootCandidate);
  if (resourceRootStat === null) {
    throw new ProbeError(
      `resource root does not exist: ${toPosixPath(resourceRootCandidate)}`,
    );
  }
  if (resourceRootStat.isSymbolicLink()) {
    throw new ProbeError('resource root must not be a symbolic link or junction');
  }
  if (!resourceRootStat.isDirectory()) {
    throw new ProbeError('resource root is not a directory');
  }

  const resourceRoot = await realpath(resourceRootCandidate);
  if (!isWithin(modRoot, resourceRoot)) {
    throw new ProbeError('resource root real path is outside the mod root');
  }

  const textures = [];
  const invalidTextureIds = [];
  const warnings = new Set();

  const relativeToModRoot = (absolutePath) => {
    const relative = path.relative(modRoot, absolutePath);
    return toPosixPath(relative === '' ? '.' : relative);
  };

  const inspectDirectory = async (directoryPath) => {
    const info = await lstatIfExists(directoryPath);
    if (info === null) {
      return { kind: 'missing' };
    }
    if (info.isSymbolicLink()) {
      return { kind: 'link' };
    }
    if (!info.isDirectory()) {
      return { kind: 'not-directory' };
    }
    const realDirectory = await realpath(directoryPath);
    if (!isWithin(resourceRoot, realDirectory)) {
      return { kind: 'outside' };
    }
    return { kind: 'directory', path: realDirectory };
  };

  const addSkippedWarning = (kind, absolutePath) => {
    warnings.add(
      `Skipped ${kind === 'link' ? 'symbolic link/junction' : 'outside directory'}: ` +
        relativeToModRoot(absolutePath),
    );
  };

  const walkTextures = async (directoryPath, namespace, texturesRoot) => {
    const names = (await readdir(directoryPath)).sort(compareText);
    for (const name of names) {
      const entryPath = path.join(directoryPath, name);
      const info = await lstatIfExists(entryPath);
      if (info === null) {
        continue;
      }

      if (info.isSymbolicLink()) {
        warnings.add(`Skipped symbolic link: ${relativeToModRoot(entryPath)}`);
        continue;
      }

      if (info.isDirectory()) {
        const realDirectory = await realpath(entryPath);
        if (!isWithin(resourceRoot, realDirectory)) {
          addSkippedWarning('outside', entryPath);
          continue;
        }
        await walkTextures(realDirectory, namespace, texturesRoot);
        continue;
      }

      if (!info.isFile() || !name.endsWith('.png')) {
        continue;
      }

      const texturePath = toPosixPath(
        path.relative(texturesRoot, entryPath),
      ).slice(0, -'.png'.length);
      const reason = invalidTextureIdReason(namespace, texturePath);
      if (reason !== null) {
        invalidTextureIds.push({
          pngPath: relativeToModRoot(entryPath),
          reason,
        });
        continue;
      }

      const sidecarPath = `${entryPath}.mcmeta`;
      const sidecarInfo = await lstatIfExists(sidecarPath);
      let mcmetaPath = null;
      if (sidecarInfo !== null && sidecarInfo.isFile()) {
        mcmetaPath = relativeToModRoot(sidecarPath);
      } else if (sidecarInfo !== null && sidecarInfo.isSymbolicLink()) {
        warnings.add(
          `Skipped symbolic link/junction: ${relativeToModRoot(sidecarPath)}`,
        );
      }

      textures.push({
        textureId: `${namespace}:${texturePath}`,
        pngPath: relativeToModRoot(entryPath),
        mcmetaPath,
      });
    }
  };

  let message = null;
  const assetsPath = path.join(resourceRoot, 'assets');
  const assetsState = await inspectDirectory(assetsPath);

  if (assetsState.kind === 'missing') {
    message = `No assets directory found at ${toPosixPath(assetsPath)}.`;
  } else if (assetsState.kind !== 'directory') {
    if (assetsState.kind === 'link' || assetsState.kind === 'outside') {
      addSkippedWarning(assetsState.kind, assetsPath);
    }
    message =
      'No textures were scanned because the assets path is not a regular ' +
      'directory.';
  } else {
    const namespaces = (await readdir(assetsState.path)).sort(compareText);
    for (const namespace of namespaces) {
      const namespacePath = path.join(assetsState.path, namespace);
      const namespaceState = await inspectDirectory(namespacePath);
      if (namespaceState.kind === 'missing') {
        continue;
      }
      if (namespaceState.kind !== 'directory') {
        if (
          namespaceState.kind === 'link' ||
          namespaceState.kind === 'outside'
        ) {
          addSkippedWarning(namespaceState.kind, namespacePath);
        }
        continue;
      }

      const texturesPath = path.join(namespaceState.path, 'textures');
      const texturesState = await inspectDirectory(texturesPath);
      if (texturesState.kind === 'missing') {
        continue;
      }
      if (texturesState.kind !== 'directory') {
        if (
          texturesState.kind === 'link' ||
          texturesState.kind === 'outside'
        ) {
          addSkippedWarning(texturesState.kind, texturesPath);
        }
        continue;
      }

      await walkTextures(texturesState.path, namespace, texturesState.path);
    }
  }

  textures.sort(
    (left, right) =>
      compareText(left.textureId, right.textureId) ||
      compareText(left.pngPath, right.pngPath),
  );
  invalidTextureIds.sort((left, right) =>
    compareText(left.pngPath, right.pngPath),
  );

  if (message === null && textures.length === 0) {
    if (invalidTextureIds.length > 0) {
      message =
        `No valid textures found; ${invalidTextureIds.length} invalid ` +
        'texture ID path(s) were skipped.';
    } else {
      message = 'No .png textures found under assets/*/textures.';
    }
  }

  const report = {
    modRoot: toPosixPath(modRoot),
    resourceRoot: toPosixPath(resourceRoot),
    resourceRootRelative:
      toPosixPath(path.relative(modRoot, resourceRoot)) || '.',
    count: textures.length,
    textures,
    invalidTextureIds,
    warnings: [...warnings].sort(compareText),
    message,
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`probe_mod_textures: ${message}\n`);
  process.exitCode = 1;
}
