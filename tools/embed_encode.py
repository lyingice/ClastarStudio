# -*- coding: utf-8 -*-
"""把 tools/.decoded/<名字>.html 编码回 src/embedded/<名字>.js（base64 内嵌）。

用法：
    py tools/embed_encode.py ctex      # 写回一个
    py tools/embed_encode.py --all     # 写回全部已解码的

会先校验内联 <script> 语法（node --check），不通过就不写。
"""
import base64
import pathlib
import re
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / 'src' / 'embedded'
DEC = ROOT / 'tools' / '.decoded'
PAYLOAD = re.compile(r'=\s*"([A-Za-z0-9+/=\s]+)"', re.S)


def check_scripts(html):
    scripts = re.findall(r'<script[^>]*>(.*?)</script>', html, re.S)
    for idx, body in enumerate(scripts):
        with tempfile.NamedTemporaryFile('w', suffix='.js', encoding='utf-8', delete=False) as tf:
            tf.write(body)
            tmp = tf.name
        try:
            r = subprocess.run(['node', '--check', tmp], capture_output=True, text=True)
            if r.returncode != 0:
                raise SystemExit('内联脚本 #%d 语法错误：\n%s' % (idx, r.stderr))
        finally:
            pathlib.Path(tmp).unlink(missing_ok=True)
    return len(scripts)


def encode(name):
    dec = DEC / (name + '.html')
    js = SRC / (name + '.js')
    if not dec.exists():
        print('缺少 %s（先跑 embed_decode.py）' % dec)
        return False
    if not js.exists():
        print('缺少 %s' % js)
        return False
    html = dec.read_text(encoding='utf-8')
    n = check_scripts(html)
    raw = js.read_text(encoding='utf-8')
    m = PAYLOAD.search(raw)
    if not m:
        print('%s: 找不到 base64 负载' % name)
        return False
    prefix, suffix = raw[:m.start(1)], raw[m.end(1):]
    b64 = base64.b64encode(html.encode('utf-8')).decode('ascii')
    js.write_text(prefix + b64 + suffix, encoding='utf-8')
    print('%-8s %d 字符 -> %s（%d 个内联脚本校验通过）' % (name, len(html), js.name, n))
    return True


def main():
    args = sys.argv[1:]
    if not args or args[0] == '--all':
        names = [p.stem for p in sorted(DEC.glob('*.html')) if p.stem != 'wrap']
    else:
        names = args
    ok = True
    for n in names:
        ok = encode(n) and ok
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()
