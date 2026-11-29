# -*- coding: utf-8 -*-
"""把 blockmodels.json base64 内嵌进 plugins/block-library/plugin.html。

这样插件是自包含的单文件，不依赖 local/vanilla 或外挂 json。
用法：py tools/inline_models.py
"""
import base64
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
PLUGIN = ROOT / 'plugins' / 'block-library' / 'plugin.html'
SRC = ROOT / 'local' / 'vanilla' / 'blockmodels.json'
ALT = ROOT / 'plugins' / 'block-library' / 'models' / '1.20.1.json'

START = '/*__MC_MODELS_B64_START__*/'
END = '/*__MC_MODELS_B64_END__*/'


def main():
    data_path = SRC if SRC.exists() else ALT
    if not data_path.exists():
        print('缺少模型数据：先跑 build_blockmodels.py')
        return 1
    raw = data_path.read_bytes()
    b64 = base64.b64encode(raw).decode('ascii')
    html = PLUGIN.read_text(encoding='utf-8')
    if START not in html or END not in html:
        print('plugin.html 里找不到占位标记')
        return 1
    html = re.sub(
        re.escape(START) + r'.*?' + re.escape(END),
        START + b64 + END,
        html,
        flags=re.S,
    )
    PLUGIN.write_text(html, encoding='utf-8')
    print('inlined %.2f MB json -> %.2f MB b64, plugin now %.2f MB' % (
        len(raw) / 1048576.0, len(b64) / 1048576.0, len(html) / 1048576.0))
    return 0


if __name__ == '__main__':
    sys.exit(main())
