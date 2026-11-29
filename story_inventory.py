"""Find story packages and resume markers in one pass."""
import os
import stat
from pathlib import Path

SKIP = {'backups', 'clips', 'logs', 'video_editing', 'camera_review', 'clip_prompts',
        'manual_agent_batches', 'character_refs', '_reverse_engineering'}
MARKERS = {'incomplete project.txt', 'incomplete project.resume.json'}


def scan(root):
    stories, incomplete = [], set()
    for folder, dirs, files in os.walk(root):
        base = Path(folder)
        dirs[:] = [name for name in dirs if name not in SKIP and not name.startswith('agent_batches_')]
        if base == root:
            for name in dirs[:]:
                if name == 'geography_map' or name.startswith('reference_'):
                    try:
                        tag = getattr((base / name).lstat(), 'st_reparse_tag', 0)
                    except OSError:
                        continue
                    if tag == stat.IO_REPARSE_TAG_MOUNT_POINT:
                        dirs.remove(name)
        if MARKERS.intersection(files):
            incomplete.add(base)
        stories.extend(base / name for name in files if name.endswith('_story.json'))
    return stories, incomplete
