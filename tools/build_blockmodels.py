# -*- coding: utf-8 -*-
"""把原版 models/block + models/item 展平成一份精简的 blockmodels.json。

输出结构：
{
  "block": { "stone": {"els": [ {from,to,rot?,inflate?,faces:{north:{uv?,tex,rot?}}} ], "tex": {"all":"minecraft:block/stone"}} },
  "states": { "stone": "minecraft:block/stone" }        # blockstates 里 variants 的第一个模型
}

用法：
    py tools/build_blockmodels.py <repo>/1.20.1/assets/minecraft <输出路径>
"""
import json
import pathlib
import sys

ROOT = pathlib.Path(sys.argv[1]).resolve()
OUT = pathlib.Path(sys.argv[2]).resolve()
MODELS = ROOT / 'models'
STATES = ROOT / 'blockstates'

_cache = {}


def load(rel):
    """rel 形如 'block/stone' 或 'minecraft:block/stone'。"""
    key = rel.split(':')[-1]
    if key in _cache:
        return _cache[key]
    for d in (MODELS / (key + '.json'), MODELS / 'block' / (key + '.json')):
        if d.exists():
            try:
                data = json.loads(d.read_text(encoding='utf-8'))
                _cache[key] = data
                return data
            except Exception:
                return {}
    _cache[key] = {}
    return {}


def flatten(rel, depth=0, seen=None):
    """沿 parent 链合并，返回 (elements, textures)。"""
    seen = seen or set()
    key = rel.split(':')[-1]
    if depth > 12 or key in seen:
        return None, {}
    seen = seen | {key}
    d = load(key)
    if not d:
        return None, {}

    els = d.get('elements')
    tex = dict(d.get('textures') or {})
    parent = d.get('parent')
    if parent:
        p_els, p_tex = flatten(parent, depth + 1, seen)
        if els is None:
            els = p_els
        for k, v in p_tex.items():
            tex.setdefault(k, v)
    return els, tex


def resolve_tex(v, tex, depth=0):
    """把 '#all' 之类的引用解到最终值。"""
    while isinstance(v, str) and v.startswith('#') and depth < 8:
        v = tex.get(v[1:])
        depth += 1
    return v


def slim_elements(els, tex):
    out = []
    for el in els or []:
        f = el.get('from') or [0, 0, 0]
        t = el.get('to') or [16, 16, 16]
        item = {'from': [round(x, 3) for x in f], 'to': [round(x, 3) for x in t]}
        if el.get('rotation'):
            r = el['rotation']
            item['rot'] = {'origin': [round(x, 3) for x in r.get('origin', [8, 8, 8])],
                           'axis': r.get('axis', 'y'), 'angle': round(float(r.get('angle', 0)), 2),
                           'rescale': bool(r.get('rescale', False))}
        if el.get('inflate'):
            item['inflate'] = round(float(el['inflate']), 3)
        if el.get('shade') is False:
            item['noshade'] = 1
        faces = {}
        for dirn, fc in (el.get('faces') or {}).items():
            texv = resolve_tex(fc.get('texture'), tex)
            f2 = {'tex': texv}
            if fc.get('uv'):
                f2['uv'] = [round(float(x), 2) for x in fc['uv']]
            if fc.get('rotation'):
                f2['rot'] = int(fc['rotation']) % 360
            faces[dirn] = f2
        if faces:
            item['faces'] = faces
            out.append(item)
    return out


def main():
    blocks = {}
    for p in sorted((MODELS / 'block').glob('*.json')):
        name = p.stem
        els, tex = flatten('block/' + name)
        els2 = slim_elements(els, tex)
        if not els2:
            continue
        clean_tex = {}
        for k, v in tex.items():
            rv = resolve_tex(v, tex)
            if isinstance(rv, str) and not rv.startswith('#'):
                clean_tex[k] = rv
        blocks[name] = {'els': els2, 'tex': clean_tex}
    for p in sorted((MODELS / 'item').glob('*.json')):
        name = p.stem
        if name in blocks:
            continue
        els, tex = flatten('item/' + name)
        els2 = slim_elements(els, tex)
        if not els2:
            continue
        clean_tex = {}
        for k, v in tex.items():
            rv = resolve_tex(v, tex)
            if isinstance(rv, str) and not rv.startswith('#'):
                clean_tex[k] = rv
        blocks[name] = {'els': els2, 'tex': clean_tex, 'item': 1}

    states = {}
    for p in sorted(STATES.glob('*.json')):
        name = p.stem
        try:
            d = json.loads(p.read_text(encoding='utf-8'))
        except Exception:
            continue
        m = None
        if 'variants' in d:
            for _, v in d['variants'].items():
                if isinstance(v, list):
                    v = v[0] if v else None
                if isinstance(v, dict) and v.get('model'):
                    m = v['model']
                    break
        if not m and 'multipart' in d:
            for part in d['multipart']:
                ap = part.get('apply')
                if isinstance(ap, list):
                    ap = ap[0] if ap else None
                if isinstance(ap, dict) and ap.get('model'):
                    m = ap['model']
                    break
        if m:
            states[name] = m

    OUT.parent.mkdir(parents=True, exist_ok=True)
    payload = {'version': '1.20.1', 'block': blocks, 'states': states}
    OUT.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print('models %d (item %d), states %d -> %s (%.1f MB)' % (
        len(blocks), sum(1 for b in blocks.values() if b.get('item')),
        len(states), OUT.name, OUT.stat().st_size / 1048576.0))


if __name__ == '__main__':
    main()
