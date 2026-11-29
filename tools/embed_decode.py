# -*- coding: utf-8 -*-
"""把 src/embedded/*.js 里的 base64 HTML 解到 tools/.decoded/<名字>.html，便于检索与修改。

用法：
    py tools/embed_decode.py            # 全部解码
    py tools/embed_decode.py ctex anim  # 指定几个
"""
import base64
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / 'src' / 'embedded'
OUT = ROOT / 'tools' / '.decoded'

PAYLOAD = re.compile(r'=\s*"([A-Za-z0-9+/=\s]+)"', re.S)


def decode(name):
    path = SRC / (name + '.js')
    if not path.exists():
        print('缺少 %s' % path)
        return None
    raw = path.read_text(encoding='utf-8')
    m = PAYLOAD.search(raw)
    if not m:
        print('%s: 找不到 base64 负载' % name)
        return None
    data = base64.b64decode(re.sub(r'\s+', '', m.group(1))).decode('utf-8')
    OUT.mkdir(parents=True, exist_ok=True)
    out = OUT / (name + '.html')
    out.write_text(data.replace('\r\n', '\n'), encoding='utf-8')
    print('%-10s %6d 字符 -> %s' % (name, len(data), out.relative_to(ROOT)))
    return data


def main():
    names = sys.argv[1:]
    if not names:
        names = [p.stem for p in sorted(SRC.glob('*.js'))]
    for n in names:
        decode(n)


if __name__ == '__main__':
    main()
