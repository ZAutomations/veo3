"""Shared story-title-based filenames for joined and edited exports."""
from pathlib import Path
import json
import re


def safe_story_title(value, fallback='video'):
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', ' ', str(value or ''))
    name = re.sub(r'\s+', ' ', name).strip().rstrip('. ')
    if not name or re.fullmatch(r'(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])', name, re.I):
        name = fallback
    return name[:180].rstrip('. ') or 'video'


def story_title_base(story_path):
    story = Path(story_path)
    fallback = story.parent.name or 'video'
    try:
        data = json.loads(story.read_text(encoding='utf-8-sig'))
        title = data.get('title') if isinstance(data, dict) else None
    except (OSError, ValueError):
        title = None
    return safe_story_title(title, fallback)


def story_video_path(story_path):
    story = Path(story_path)
    return story.parent / f'{story_title_base(story)}.mp4'


def full_voiceover_media_folder(story_path):
    story=Path(story_path).resolve()
    folder=story.parent
    if story.name!='full_voiceover_story.json' or folder.parent.name!='full_voiceover':
        return folder
    data=json.loads(story.read_text(encoding='utf-8-sig'))
    original=Path(data.get('original_story') or '').resolve()
    return original.parent if (data.get('full_voiceover_first') is True
                               and original.is_file() and original.parent==folder.parent.parent) else folder


def prepared_story_for_media(source):
    folder=Path(source).resolve().parent
    manifest=folder/'clips'/'manifest.json'
    try:
        metadata=json.loads(manifest.read_text(encoding='utf-8-sig'))
        if metadata.get('preparedStory'):
            prepared=(folder/metadata['preparedStory']).resolve()
            if prepared.name!='full_voiceover_story.json' or prepared.parent.parent!=folder/'full_voiceover' or full_voiceover_media_folder(prepared)!=folder:
                raise ValueError('Prepared audio source does not match the joined story folder.')
            return prepared
    except FileNotFoundError:
        if manifest.exists():raise ValueError('The joined story folder has a missing prepared audio package.') from None
    return None


def publish_audio_first_exports(story_path, files):
    """Publish finished media beside the original story; keep resumable package files."""
    import os, shutil
    story=Path(story_path).resolve()
    data=json.loads(story.read_text(encoding='utf-8-sig'))
    if not data.get('audio_first') or not data.get('original_story'):return []
    original=Path(data['original_story']).expanduser().resolve()
    if not original.is_file():raise ValueError('Original Audio First story is missing; cannot publish to its normal folder.')
    original_data=json.loads(original.read_text(encoding='utf-8-sig'))
    if original_data.get('audio_first'):raise ValueError('Audio First export must point to an original story.')
    outputs=[]
    for value in files:
        source=Path(value).resolve()
        if not source.is_file() or source.suffix.lower() not in ('.mp4','.jpg','.jpeg','.png','.webp'):continue
        dest=original.parent/source.name
        if source==dest:outputs.append(dest);continue
        # Cached retries do not recopy large, unchanged exports.
        if dest.is_file() and dest.stat().st_size==source.stat().st_size and dest.stat().st_mtime_ns==source.stat().st_mtime_ns:
            outputs.append(dest);continue
        tmp=dest.with_name(dest.name+f'.publishing-{os.getpid()}')
        try:shutil.copy2(source,tmp);os.replace(tmp,dest)
        finally:tmp.unlink(missing_ok=True)
        outputs.append(dest)
    return outputs


def join_report_matches(video, report, text):
    video, report = Path(video), Path(report)
    match = re.search(r'^Completed video:[ \t]*(.+?)[ \t]*$', text, re.M)
    if not match:
        return False
    recorded = Path(match[1])
    if recorded.resolve() == video.resolve():
        return True
    # Only accept a verified report carried along with the same story folder.
    return (video.is_file() and report.parent.resolve() == video.parent.resolve()
            and recorded.is_absolute() and not recorded.exists()
            and recorded.name.casefold() == video.name.casefold()
            and recorded.parent.name.casefold() == video.parent.name.casefold())
