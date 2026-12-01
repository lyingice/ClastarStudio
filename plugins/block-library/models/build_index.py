import argparse
import json
from pathlib import Path
import re
from zipfile import ZipFile


def index_assets(names, read, prefix):
    states, models = {}, {}
    for name in sorted(names):
        if not name.startswith(prefix) or not name.endswith('.json'):
            continue
        relative = name[len(prefix):-5]
        if relative.startswith('blockstates/'):
            target, key = states, relative[len('blockstates/'):]
        elif relative.startswith('models/block/'):
            target, key = models, relative[len('models/'):]
        else:
            continue
        target['minecraft:' + key] = json.loads(read(name))
    if not states or not models:
        raise ValueError('Expected Minecraft blockstates and models/block assets')
    return states, models


def main():
    parser = argparse.ArgumentParser(description='Index vanilla blockstate and model JSON from a local client JAR or extracted assets/minecraft directory.')
    parser.add_argument('source', type=Path)
    parser.add_argument('version')
    args = parser.parse_args()
    if not re.fullmatch(r'1\.\d+(?:\.\d+)?', args.version):
        parser.error('version must be a Java Edition release number')
    if args.source.is_dir():
        names = (path.relative_to(args.source).as_posix() for path in args.source.rglob('*.json'))
        states, models = index_assets(names, lambda name: (args.source / name).read_bytes(), '')
    else:
        with ZipFile(args.source) as archive:
            states, models = index_assets(archive.namelist(), archive.read, 'assets/minecraft/')
    root = Path(__file__).resolve().parents[3]
    output = root / 'local' / 'vanilla' / f'blockmodels-{args.version}.json'
    output.parent.mkdir(parents=True, exist_ok=True)
    data = {'version': args.version, 'format': 'java-block-assets@1', 'states': states, 'models': models}
    output.write_text(json.dumps(data, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
    print(f'{len(states)} blockstates, {len(models)} models -> {output.name}')


if __name__ == '__main__':
    main()
