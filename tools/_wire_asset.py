# -*- coding: utf-8 -*-
"""把一个新的 shell 脚本登记进三处共享文件：static_manifest.json / sw.js / index.html。
用法：py tools/_wire_asset.py src/shell/structure-nbt.js
"""
import json
import pathlib
import re
import sys

if len(sys.argv) < 2:
    print('usage: py tools/_wire_asset.py <relative path, e.g. src/shell/x.js>')
    sys.exit(1)

rel = sys.argv[1].replace('\\', '/')
root = pathlib.Path('.')
if not (root / rel).exists():
    print('MISSING file:', rel)
    sys.exit(1)

# 1) static_manifest.json
mfp = root / 'tools' / 'static_manifest.json'
data = json.loads(mfp.read_text(encoding='utf-8'))
entry = './' + rel
changed = []
if entry not in data.get('sw_assets', []):
    data.setdefault('sw_assets', []).append(entry)
    mfp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    changed.append('static_manifest.json')

# 2) sw.js ASSETS
swp = root / 'sw.js'
sw = swp.read_text(encoding='utf-8')
if entry not in sw:
    sw = sw.replace("const ASSETS = [\n", "const ASSETS = [\n  '" + entry + "',\n", 1)
    swp.write_text(sw, encoding='utf-8')
    changed.append('sw.js')

# 3) index.html
hp = root / 'index.html'
html = hp.read_text(encoding='utf-8')
tag = '<script src="' + rel + '"></script>'
if tag not in html:
    anchor = '<script src="src/shell/init.js"></script>'
    if anchor in html:
        html = html.replace(anchor, tag + '\n' + anchor, 1)
    else:
        html = html.replace('</body>', tag + '\n</body>', 1)
    hp.write_text(html, encoding='utf-8')
    changed.append('index.html')

print('wired:', rel, '->', changed if changed else 'already present')
