# -*- coding: utf-8 -*-
"""从 CDN 拉取指定方块名对应的 blockstates + models（含 parent 链）。

用法：
    py tools/fetch_vanilla_models.py
"""
import json
import pathlib
import re
import sys
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'tools' / '.mcmodels' / 'assets' / 'minecraft'
CATALOG = ROOT / 'local' / 'vanilla' / 'catalog.json'
BASES = [
    'https://cdn.jsdelivr.net/gh/InventivetalentDev/minecraft-assets@1.20.1/assets/minecraft/',
]
TIMEOUT = 15
WORKERS = 8
RETRIES = 3

lock = threading.Lock()
stats = {'ok': 0, 'fail': 0, 'skip': 0}
failed = []


def target(rel):
    return OUT / rel


def fetch(rel):
    p = target(rel)
    if p.exists() and p.stat().st_size > 2:
        with lock:
            stats['skip'] += 1
        return True
    import time
    for attempt in range(RETRIES):
        for base in BASES:
            try:
                req = urllib.request.Request(base + rel, headers={'User-Agent': 'clastar-build/1.0'})
                with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                    data = r.read()
                if len(data) > 2:
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_bytes(data)
                    with lock:
                        stats['ok'] += 1
                    return True
            except Exception:
                continue
        time.sleep(0.6 * (attempt + 1))
    with lock:
        stats['fail'] += 1
        failed.append(rel)
    return False


def main():
    cat = json.loads(CATALOG.read_text(encoding='utf-8'))
    # 纹理名会带 _top/_side/_bottom 等后缀，真正的方块 ID 是去掉后缀的 base，
    # 所以两边都试，避免像 bell 这种「方块名在 item 分类、但承载纹理在 block 分类」的漏网
    SUFFIX = re.compile(r'_(top|bottom|side|front|back|end|on|lit|outer|inner|inside|particle|stage\d+|top_on|bottom_on|side_on|side_overlay)$')
    names = set()
    for i in cat.get('items', []):
        n = i.get('name')
        if not n:
            continue
        if i.get('category') == 'block':
            names.add(n)
            m = SUFFIX.search(n)
            if m:
                base = n[:m.start()]
                if base:
                    names.add(base)
    names = sorted(names)
    print('block names:', len(names))
    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        list(ex.map(lambda n: fetch('blockstates/%s.json' % n), names))

    models = set()
    for n in names:
        p = target('blockstates/%s.json' % n)
        if not p.exists():
            continue
        try:
            d = json.loads(p.read_text(encoding='utf-8'))
        except Exception:
            continue
        cand = []
        for _, v in (d.get('variants') or {}).items():
            if isinstance(v, list):
                v = v[0] if v else None
            if isinstance(v, dict) and v.get('model'):
                cand.append(v['model'])
        for part in (d.get('multipart') or []):
            ap = part.get('apply')
            if isinstance(ap, list):
                ap = ap[0] if ap else None
            if isinstance(ap, dict) and ap.get('model'):
                cand.append(ap['model'])
        for m in cand:
            models.add(m.split(':')[-1])

    print('initial models:', len(models))
    frontier = list(models)
    rounds = 0
    while frontier and rounds < 6:
        rounds += 1
        with ThreadPoolExecutor(max_workers=WORKERS) as ex:
            list(ex.map(lambda m: fetch('models/%s.json' % m), frontier))
        nxt = set()
        for m in frontier:
            p = target('models/%s.json' % m)
            if not p.exists():
                continue
            try:
                d = json.loads(p.read_text(encoding='utf-8'))
            except Exception:
                continue
            par = d.get('parent')
            if par:
                par = par.split(':')[-1]
                if par not in models:
                    models.add(par)
                    nxt.add(par)
        frontier = list(nxt)
        print('round %d: +%d parents (total %d)' % (rounds, len(nxt), len(models)))

    print('fetch ok=%d skip=%d fail=%d' % (stats['ok'], stats['skip'], stats['fail']))
    if failed:
        print('failed sample:', failed[:10])
    print('states:', len(list((OUT / 'blockstates').glob('*.json'))),
          'models:', len(list((OUT / 'models').rglob('*.json'))))


if __name__ == '__main__':
    main()
