import json
from pathlib import Path

_NAMES = json.loads(Path(__file__).with_suffix('.json').read_text(encoding='utf-8'))


def folder_name(preset):
    clean = preset
    for prefix in ('reference-', 'reference_', 'genai-', 'genai_'):
        if preset.startswith(prefix):
            clean = preset[len(prefix):]
            break
    return _NAMES.get(preset, clean)


def reference_path(base, preset, configured=None):
    base = Path(base)
    legacy = base / preset
    if configured and Path(configured).resolve() != legacy.resolve():
        return Path(configured)
    return base / folder_name(preset)


def asset_names(base, preset, suffix, extensions):
    base = Path(base)
    folder = folder_name(preset)
    groups = [(folder, folder)]
    if folder != preset:
        groups.extend([(folder, preset), (preset, preset)])
    for directory, stem in groups:
        for extension in extensions:
            yield base / directory / (stem + suffix + extension)
