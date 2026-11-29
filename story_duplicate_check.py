"""Read-only, preset-scoped duplicate warnings for Studio writing/import."""
import json
import re
import unicodedata
from collections import Counter
from functools import lru_cache


def normalized(value):
    return ''.join(c for c in unicodedata.normalize('NFKC', str(value)).casefold() if c.isalnum())


@lru_cache(maxsize=4096)
def story_identity(file, modified, size):
    data = json.loads(file.read_text(encoding='utf-8-sig'))
    return normalized(data.get('title', '')), data.get('preset_id', data.get('preset', ''))


def check(root, action, payload):
    if action not in ('write', 'import_script') or payload.get('duplicateOverride'):
        return []
    preset = payload.get('preset', '')
    if action == 'import_script':
        blocks = re.split(r'(?im)(?=^Story\s+\d+\s*$)', str(payload.get('readyScript', '')))
        requested = []
        for block in blocks:
            title = re.search(r'(?im)^Title:\s*(.+)$', block)
            style = re.search(r'(?im)^Preset:\s*(.+)$', block)
            if title:
                requested.append((title[1].strip(), style[1].strip() if style else preset))
    elif payload.get('source') == 'links':
        return []
    else:
        from story_ideas import parse_ideas
        requested = [(x.get('title', ''), x.get('preset') or preset) for x in parse_ideas(payload.get('ideas', ''))]
    index = {}
    folder = root / 'stories'
    if requested and folder.is_dir():
        from story_inventory import scan
        files, _ = scan(folder)
        for file in files:
            try:
                signature = file.stat()
                key = story_identity(file, signature.st_mtime_ns, signature.st_size)
            except (OSError, ValueError):
                continue
            index.setdefault(key, []).append(str(file))
    counts = Counter((normalized(title), style) for title, style in requested)
    warnings = []
    seen = set()
    for title, style in requested:
        key = (normalized(title), style)
        if key in seen:
            continue
        seen.add(key)
        paths = index.get(key, [])
        if paths or counts[key] > 1:
            warnings.append(dict(title=title, preset=style, existing=paths, occurrences=counts[key]))
    return warnings
