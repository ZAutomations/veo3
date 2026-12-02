"""Remove finishing work files while retaining dubbing and edit metadata."""
from pathlib import Path
import os
import re
import shutil
import stat


def reparse(path):
    info = path.lstat()
    return path.is_symlink() or bool(getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def cleanup_paths(story_dir, stories_root):
    root = Path(stories_root).resolve()
    supplied = Path(story_dir).absolute()
    folder = supplied.resolve()
    if supplied != folder or folder == root or not folder.is_relative_to(root):
        return []
    if not (folder / (folder.name + '_story.json')).is_file():
        return []

    def safe_tree(target):
        if reparse(target):
            return False
        return not target.is_dir() or all(
            not reparse(Path(base) / name)
            for base, dirs, files in os.walk(target, followlinks=False)
            for name in dirs + files
        )

    paths = []
    preserve = {'clips': {'manifest.json'},
                'logs': set(),
                'video_editing': {'last_edit.json', 'full_voiceover_languages'}}
    for name, keep in preserve.items():
        target = folder / name
        if not target.is_dir() or reparse(target):
            continue
        entries = list(target.iterdir())
        if any(entry.name in keep for entry in entries):
            paths.extend(entry for entry in entries if entry.name not in keep and safe_tree(entry))
        elif safe_tree(target):
            paths.append(target)
    return paths


def clean_after_edit(source, final, stories_root):
    source, final = Path(source), Path(final)
    if not source.is_file() or not final.is_file() or final.parent != source.parent:
        return 0
    count = 0
    for item in cleanup_paths(source.parent, stories_root):
        if item == source or item == final or item in source.parents or item in final.parents:
            continue
        if item.is_dir():
            shutil.rmtree(item)
        else:
            item.unlink()
        count += 1
    return count


def completed_media(story, root):
    from story_output import story_video_path

    final = story_video_path(story)
    if final.is_file() and not reparse(final):
        return final, None
    if 'done' not in {part.casefold() for part in story.parent.relative_to(root).parts}:
        return None, None
    raw = final.with_name(final.stem + ' raw.mp4')
    report = story.parent / 'JOINED_CLIP_ORDER.txt'
    if not raw.is_file() or not report.is_file() or reparse(raw) or reparse(report):
        return None, None
    text = report.read_text(encoding='utf-8-sig')
    match = re.search(r'^Completed video:[ \t]*(.+?)[ \t]*$', text, re.M)
    if not match or not re.search(r'^\d+\s*\|\s*[\d.]+s\s*\|', text, re.M):
        return None, None
    previous = Path(match[1])
    if previous.resolve() == raw.resolve():
        return raw, None
    if (previous.is_absolute() and not previous.exists() and
            previous.name.casefold() == raw.name.casefold() and
            previous.parent.name.casefold() == raw.parent.name.casefold()):
        return raw, (report, text[:match.start(1)] + str(raw) + text[match.end(1):])
    return None, None


def clean_completed_stories(stories_root):
    from video_editing import probe

    root = Path(stories_root).resolve()
    summary = {'stories': 0, 'items': 0, 'bytes': 0, 'errors': 0}
    for base, dirs, names in os.walk(root, followlinks=False):
        folder = Path(base)
        dirs[:] = [name for name in dirs
                   if name not in ('clips', 'logs', 'video_editing', 'full_voiceover', 'audio_first')
                   and not reparse(folder / name)]
        story = folder / (folder.name + '_story.json')
        if story.name not in names or reparse(story):
            continue
        if any('.building_' in name or name.casefold().startswith(('manual_job_queue', 'incomplete project'))
               for name in names):
            continue
        final, rebased = completed_media(story, root)
        if not final:
            continue
        targets = cleanup_paths(folder, root)
        if not targets:
            continue
        try:
            info = probe(final)
            if info['duration'] <= 0 or not info.get('width'):
                continue
        except (OSError, RuntimeError, ValueError):
            summary['errors'] += 1
            continue
        if rebased:
            report, text = rebased
            report.write_text(text, encoding='utf-8')
        changed = False
        for item in targets:
            try:
                is_dir = item.is_dir()
                size = (sum(p.stat().st_size for p in item.rglob('*') if p.is_file())
                        if is_dir else item.stat().st_size)
                if is_dir:
                    shutil.rmtree(item)
                else:
                    item.unlink()
                summary['items'] += 1
                summary['bytes'] += size
                changed = True
            except OSError:
                summary['errors'] += 1
        if changed:
            summary['stories'] += 1
    return summary
