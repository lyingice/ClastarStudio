#!/usr/bin/env python3
"""Build a normal resource-pack folder/ZIP from one or more mod jars.

Nested jars (NeoForge META-INF/jarjar and similar layouts) are scanned too.
The output keeps assets/<namespace>/... and is importable by 像素工坊的素材库
“导入 ZIP / JAR” or “导入文件夹”。

Usage:
    python tools/build_mod_resource_pack.py <jar-or-folder> [...]
        --name Avaritia-1.21.1
        --out local/模组素材
        [--format 34]
"""
from pathlib import Path, PurePosixPath
import argparse
import io
import json
import re
import shutil
import sys
import zipfile


def archive_files(path):
    p = Path(path)
    if p.is_dir():
        return sorted(
            [x for x in p.rglob('*') if x.is_file() and x.suffix.lower() in ('.jar', '.zip')],
            key=lambda x: str(x).lower(),
        )
    return [p] if p.is_file() else []


def safe_asset_name(name):
    name = str(name or '').replace('\\', '/').lstrip('/')
    if not name.startswith('assets/'):
        return None
    parts = PurePosixPath(name).parts
    if not parts or parts[0] != 'assets' or any(part in ('', '.', '..') for part in parts):
        return None
    return '/'.join(parts)


def read_archive(z, seen, depth=0):
    """Yield (asset-path, bytes, source-label) from a jar, including nested jars."""
    if depth > 4:
        return
    for info in z.infolist():
        if info.is_dir():
            continue
        name = info.filename.replace('\\', '/')
        if name.endswith('/'):
            continue
        # Normal mod assets.
        asset = safe_asset_name(name)
        if asset:
            if asset not in seen:
                seen.add(asset)
                yield asset, z.read(info), name
            continue
        # Bundled resource packs inside a mod jar.
        marker = '/assets/'
        if name.startswith('resourcepacks/') and marker in name:
            asset = safe_asset_name(name[name.index(marker) + 1:])
            if asset and asset not in seen:
                seen.add(asset)
                yield asset, z.read(info), name
            continue
        # NeoForge jar-in-jar.
        if name.lower().endswith(('.jar', '.zip')):
            try:
                data = z.read(info)
                with zipfile.ZipFile(io.BytesIO(data)) as nested:
                    yield from read_archive(nested, seen, depth + 1)
            except Exception as exc:
                print('  ! 跳过嵌套包 %s：%s' % (name, exc))


def find_pack_image(root_archives):
    for path in root_archives:
        try:
            with zipfile.ZipFile(path) as z:
                names = [n for n in z.namelist() if n.replace('\\', '/').endswith('/pack.png') or n == 'pack.png']
                if names:
                    return z.read(names[0])
        except Exception:
            pass
    return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('inputs', nargs='+', help='jar / zip / 包含 jar 的文件夹')
    parser.add_argument('--name', default='模组素材包', help='输出文件夹和 ZIP 名称')
    parser.add_argument('--out', default='local/模组素材', help='输出父目录')
    parser.add_argument('--format', type=int, default=34, help='pack.mcmeta pack_format')
    args = parser.parse_args()

    roots = []
    for item in args.inputs:
        roots.extend(archive_files(item))
    roots = list(dict.fromkeys(roots))
    if not roots:
        print('没有找到 jar / zip。')
        return 1

    name = re.sub(r'[\\/:*?"<>|]+', '-', args.name).strip(' .-') or '模组素材包'
    out_root = Path(args.out).resolve() / name
    if out_root.exists():
        shutil.rmtree(out_root)
    assets_root = out_root / 'assets'
    assets_root.mkdir(parents=True)

    seen = set()
    written = 0
    for path in roots:
        print('读取：' + path.name)
        try:
            with zipfile.ZipFile(path) as z:
                for asset, data, source in read_archive(z, seen):
                    target = out_root / asset
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
                    written += 1
        except Exception as exc:
            print('跳过 %s：%s' % (path.name, exc))

    if not written:
        print('没有在输入包里找到 assets/ 资源。')
        return 1

    pack_meta = {
        'pack': {
            'pack_format': args.format,
            'description': name + ' · 像素工坊本地素材包',
        }
    }
    (out_root / 'pack.mcmeta').write_text(json.dumps(pack_meta, ensure_ascii=False, indent=2), encoding='utf-8')
    icon = find_pack_image(roots)
    if icon:
        (out_root / 'pack.png').write_bytes(icon)

    readme = [
        name,
        '由像素工坊本地素材脚本生成。',
        '',
        '输入：',
        *['  - ' + p.name for p in roots],
        '',
        '包含 %d 个 assets 文件。' % written,
        '可直接在素材库点“导入 ZIP / JAR”选择同目录的 .zip，',
        '或点“导入文件夹”选择这个文件夹。',
    ]
    (out_root / 'README.txt').write_text('\n'.join(readme), encoding='utf-8')

    zip_path = out_root.parent / (out_root.name + '.zip')
    if zip_path.exists():
        zip_path.unlink()
    with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zout:
        for path in sorted(out_root.rglob('*')):
            if path.is_file():
                zout.write(path, path.relative_to(out_root).as_posix())

    print('完成：%s' % out_root)
    print('资源包：%s（%d 个文件，%.1f MB）' % (zip_path, written, zip_path.stat().st_size / 1024 / 1024))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
