"""Local desktop shell for the existing drivers. No generation engine lives here."""
from pathlib import Path
from collections import deque
import json
import base64
import shutil
import hashlib
import os
import signal
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import uuid

from fastapi import FastAPI, HTTPException, Request, Header
from fastapi.responses import HTMLResponse, JSONResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from mcp_client import MCPClient

def editing_python(require_whisper=False):
    """Choose an installed interpreter with the local editing dependencies."""
    app_venv = Path(__file__).resolve().parent / '.venv' / 'Scripts' / 'python.exe'
    candidates = [str(app_venv), sys.executable]
    if os.name == 'nt':
        try:
            found = subprocess.run(['py', '-0p'], capture_output=True, text=True, timeout=10)
            for line in found.stdout.splitlines():
                match = re.search(r'([A-Za-z]:\\.*?python(?:w)?\.exe)\s*$', line, re.I)
                if match and match.group(1) not in candidates:
                    candidates.append(match.group(1))
        except (OSError, subprocess.SubprocessError):
            pass
        roots = [Path(os.environ.get('USERPROFILE', '')) / 'AppData' / 'Local' / 'Programs' / 'Python',
                 Path(os.environ.get('LOCALAPPDATA', '')) / 'Programs' / 'Python']
        for root in roots:
            try:
                for candidate in sorted(root.glob('Python*/python.exe')):
                    if str(candidate) not in candidates:
                        candidates.append(str(candidate))
            except OSError:
                pass
    probe = 'import numpy, PIL, moviepy, scipy, whisper'
    for candidate in candidates:
        try:
            check = subprocess.run([candidate, '-c', probe], capture_output=True, timeout=20)
            if check.returncode == 0:
                return candidate
        except (OSError, subprocess.SubprocessError):
            continue
    if require_whisper:
        raise RuntimeError(
            'Video editing Python dependencies are missing. Run Setup\\INSTALL.bat once '
            'to install the app environment, including openai-whisper, then restart Studio.'
        )
    return sys.executable
ROOT = Path(__file__).resolve().parent
UI = ROOT / 'desktop_ui'
STATE = ROOT / 'desktop_settings.json'
STORY_PICKER_STATE = ROOT / 'desktop_story_picker.json'
STORY_PICKER_STATE = ROOT / 'desktop_story_picker.json'
PRESET_FAVORITES = ROOT / 'desktop_preset_favorites.json'
WRITER_STATE = ROOT / 'desktop_writer_settings.json'
STANDALONE_STATES = {'writer': WRITER_STATE, 'dubbing': ROOT / 'desktop_dubbing_settings.json', 'vids': ROOT / 'desktop_google_vids_settings.json'}
TOKEN = secrets.token_urlsafe(32)
MODELS = ['Omni 1.2 Flash', 'Veo 3.1 - Lite']
lock = threading.RLock()
_json_write_lock = threading.RLock()


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        return {} if default is None else default


def save_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    # Job output and status updates can save the same checkpoint concurrently.
    # Unique staging files also protect separate Studio processes on Windows.
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    with _json_write_lock:
        try:
            temp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding='utf-8')
            for attempt in range(10):
                try:
                    temp.replace(path)
                    break
                except PermissionError:
                    if attempt == 9:
                        raise
                    time.sleep(0.05 * (attempt + 1))
        finally:
            temp.unlink(missing_ok=True)


def story_path(value):
    path = Path(str(value)).expanduser()
    if not path.is_absolute():
        path = ROOT / path
    path = path.resolve()
    if path.suffix.lower() != '.json' or not path.is_file():
        raise ValueError('Choose an existing story JSON.')
    story = read_json(path)
    if not isinstance(story.get('scenes'), list) or not story['scenes']:
        raise ValueError('This JSON does not contain story scenes.')
    return path, story


def project_url(value, required=False):
    value = str(value or '').strip()
    if not value and not required:
        return ''
    match = re.fullmatch(r'https://flow\.google\.com/project/([\w-]+)(?:/scene/[\w-]+)?/?', value)
    if not match:
        raise ValueError('Enter a Flow project URL.')
    return 'https://flow.google.com/project/' + match[1]


def integer(value, low, high, label):
    try:
        result = int(value)
    except (ValueError, TypeError):
        raise ValueError(f'{label} must be a whole number.')
    if not low <= result <= high:
        raise ValueError(f'{label} must be between {low} and {high}.')
    return result


def reference_library_settings(legacy=None):
    legacy = legacy if legacy is not None else read_json(ROOT / 'gui_settings.json')
    for field in ('file', 'description'):
        if 'couple_sam_' + field not in legacy and 'couple_george_' + field in legacy:
            legacy['couple_sam_' + field] = legacy['couple_george_' + field]
    from preset_reference_folders import reference_path
    base = ROOT / 'Preset References'
    base.mkdir(exist_ok=True)
    folders = {}
    for preset in presets():
        folder = reference_path(base, preset['id'])
        folder.mkdir(exist_ok=True)
        configured = legacy.get('preset_reference_library', {}).get(preset['id'], {})
        folders[preset['id']] = str(reference_path(base, preset['id'],
            configured if isinstance(configured, str) else configured.get('folder')))
    if 'preset_reference_library' not in legacy:
        import shutil
        migrated = False
        preset_id = legacy.get('gen_preset', 'relationship-dialogue-real')
        if preset_id not in ('relationship-dialogue', 'relationship-dialogue-real', 'relationship-dialogue-ghibli', 'relationship-dialogue-3d', 'relationship-dialogue-colorful-cartoon'):
            preset_id = 'relationship-dialogue-real'
        for name in ('Sarah', 'SAM'):
            source = Path(str(legacy.get('couple_' + name.lower() + '_file', '')))
            if source.is_file() and source.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp'):
                target = base / preset_id / (name + source.suffix.lower())
                if not target.exists():
                    shutil.copy2(source, target)
                migrated = True
        if migrated:
            legacy['preset_reference_library'] = {preset_id: {'folder': folders[preset_id]}}
            save_json(ROOT / 'gui_settings.json', legacy)
    return dict(root=str(base), folders=folders, modes={mode: legacy.get('preset_reference_modes', {}).get(mode, True)
                for mode in ('agent', 'ingredients', 'omni')})


def presets():
    result = []
    # Reverse-engineered/custom presets are stored in genai_styles.json and
    # should be easiest to reach; their newest entry is inserted at index 0.
    for filename, group in [('genai_styles.json', 'GENAI'), ('styles.json', 'Classic')]:
        data = read_json(ROOT / filename)
        for p in data.get('styles', data.get('presets', [])):
            if p.get('id'):
                result.append(dict(id=p['id'], name=p.get('name', p.get('label', p['id'])), group=group))
    order = read_json(ROOT / 'preset_display_order.json', {})
    featured = {preset_id: index for index, preset_id in enumerate(order.get('featured', []))}
    relationship_pattern = re.compile(order.get('relationship_match', r'relationship|couple|romance|dating'), re.I)
    def rank(item):
        preset_id = item['id'].lower()
        if preset_id in featured:
            return (0, featured[preset_id])
        if relationship_pattern.search(item['id'] + ' ' + item['name']):
            return (1, 0)
        return (2, 0)
    # Python's sort is stable, so relationship and remaining presets retain
    # their existing order within each group.
    return sorted(result, key=rank)


def validate_download_project(story_file, project):
    match = re.search(r'/project/([\w-]+)', project or '')
    if not match:
        return
    selected = Path(story_file).resolve()
    owners = []
    for checkpoint in selected.parent.parent.glob('*/agent_batches_' + match[1] + '.json'):
        state = read_json(checkpoint)
        if state.get('project') != match[1] or not state.get('fingerprint'):
            continue
        for candidate in checkpoint.parent.glob('*_story.json'):
            if hashlib.sha256(candidate.read_bytes()).hexdigest() == state['fingerprint']:
                owners.append(candidate.resolve())
    if selected in owners or len(owners) != 1:
        return
    owner = owners[0]
    data = read_json(owner)
    raise ValueError(f'Story/project mismatch: this project belongs to "{data.get("title", owner.stem)}" ({len(data.get("scenes", []))} clips). Select that story before downloading: {owner}')


def active_account():
    data = read_json(ROOT / 'accounts.json')
    accounts = data.get('accounts', [])
    index = data.get('current', 0)
    return accounts[index].get('label', '') if accounts and 0 <= index < len(accounts) else ''


def active_account_details():
    data = read_json(ROOT / 'accounts.json')
    accounts = data.get('accounts', [])
    index = data.get('current', 0)
    return accounts[index] if accounts and isinstance(index, int) and 0 <= index < len(accounts) else {}


def command(filename, *args):
    return ['node', str(ROOT / filename), *map(str, args)]


GLOBAL_WORKFLOW_DEFAULTS = dict(rotateQueueAccounts=False, videosPerAccount=2, generationOnly=False,
    activityCooldownEnabled=True, activityCooldownSeconds=60, activityMaxAttempts=3,
    videoModel='Omni 1.2 Flash',videoAspect='9:16',videoResolution='360p',
    videoDownloadVersion='upscaled',videoSeconds=8,automationCdp=9222,agentPromptsPerBatch=5)


def global_workflow_settings(values=None):
    supplied = read_json(ROOT / 'gui_settings.json').get('workflow_globals', {}) if values is None else values
    if not isinstance(supplied, dict):raise ValueError('Invalid global workflow settings.')
    cfg = dict(GLOBAL_WORKFLOW_DEFAULTS, **{k:v for k,v in supplied.items() if k in GLOBAL_WORKFLOW_DEFAULTS})
    for key in ('rotateQueueAccounts','activityCooldownEnabled','generationOnly'):
        if not isinstance(cfg[key], bool):raise ValueError(f'{key} must be enabled or disabled.')
    for key,low,high in [('videosPerAccount',1,50),('activityCooldownSeconds',60,3600),('activityMaxAttempts',1,3),('videoSeconds',4,10),('automationCdp',1024,65535),('agentPromptsPerBatch',1,1000000)]:
        value=integer(cfg[key],low,high,key)
        if isinstance(cfg[key],bool) or float(cfg[key])!=value:raise ValueError(f'{key} must be a whole number.')
        cfg[key]=value
    if cfg.get('videoModel') == 'Veo 3.1 - Lite [Lower Priority]':
        cfg['videoModel'] = 'Veo 3.1 - Lite'
    elif cfg['videoModel'] in ('Flow', 'Omni 1.1 Flash', 'Veo 3.1 - Fast', 'Veo 3.1 - Quality'):
        cfg['videoModel'] = GLOBAL_WORKFLOW_DEFAULTS['videoModel']
    for key,choices in [('videoModel',MODELS),('videoAspect',('Flow','9:16','16:9','1:1')),('videoResolution',('Flow','360p','720p')),('videoDownloadVersion',('original','upscaled'))]:
        if cfg[key] not in choices:raise ValueError(f'Invalid global {key}.')
    if cfg['videoSeconds'] not in (4,6,8,10):raise ValueError('Clip seconds must be 4, 6, 8 or 10.')
    return cfg


def global_workflow_payload(payload):
    cfg=global_workflow_settings(payload.get('_globalWorkflow'))
    result=dict(payload, _globalWorkflow=cfg, rotateQueueAccounts=cfg['rotateQueueAccounts'], videosPerAccount=cfg['videosPerAccount'], generationOnly=cfg['generationOnly'])
    if payload.get('view') in ('agent','ingredients','omni'):
        result.update(model=cfg['videoModel'],aspect=cfg['videoAspect'],resolution=cfg['videoResolution'],downloadVersion=cfg['videoDownloadVersion'],seconds=cfg['videoSeconds'],cdp=cfg['automationCdp'],manualBatchSize=cfg['agentPromptsPerBatch'])
    return result


def manual_batch_resolution(p):
    value=str(p.get('manualResolution') or '360p')
    if value not in ('360p','720p','1080p'):raise ValueError('Choose manual batch resolution: 360p, 720p or 1080p.')
    return value


def plan_action(action, p):
    if action in ('write', 'import_script') and p.get('writerProvider') == 'google_vids':
        preset = p.get('preset')
        if preset not in {entry['id'] for entry in presets()}:
            raise ValueError('Select a preset.')
        aspect = p.get('aspect', '9:16')
        if aspect not in ('9:16', '16:9'):
            raise ValueError('Google Vids supports portrait 9:16 or landscape 16:9.')
        request = dict(preset=preset, aspect=aspect, overwrite=bool(p.get('duplicateOverride')))
        if action == 'import_script':
            request['text'] = str(p.get('readyScript', '')).strip()
            if not request['text']:
                raise ValueError('Paste a Google Vids story JSON.')
        else:
            from story_ideas import parse_ideas
            request['ideas'] = parse_ideas(p.get('ideas', ''))
            if p.get('source') == 'links':
                raise ValueError('Paste the reference summary under Title & details for Google Vids.')
            if not request['ideas']:
                raise ValueError('Add a title and story details.')
            request.update(clips=integer(p.get('clips', 8), 1, 500, 'Clip count'),
                           transport=p.get('transport', 'web'), model=p.get('geminiModel'))
            if request['transport'] not in ('web','api','auto'):
                raise ValueError('Choose a writing method.')
        return 'writer', [('request', ('google_vids_writer.js', request))]
    if action == 'google_vids_batch':
        queue = p.get('queue')
        if not isinstance(queue, list) or not queue:
            raise ValueError('Select at least one Google Vids story.')
        operations = []
        selected = set()
        for value in queue:
            path, story = story_path(value)
            if story.get('provider') != 'google_vids':
                raise ValueError('Every selected story must be written for Google Vids.')
            if path in selected:
                continue
            selected.add(path)
            _, planned = plan_action('google_vids_resume', dict(p, vidsStory=str(path), vidsResumeThrough=''))
            operations.extend(planned)
        return ('vids' if p.get('vidsStandalone') else 'flow'), operations
    if action == 'google_vids_account_activate':
        if not p.get('vidsStandalone'):
            raise ValueError('Open Google Vids Standalone to select its account.')
        if global_workflow_settings(p.get('_globalWorkflow'))['automationCdp'] == 9323:
            raise ValueError('Port 9323 is reserved for Google Vids Standalone. Set a different Flow port.')
        label = str(p.get('label', '')).strip()
        if not any(account.get('label') == label for account in read_json(ROOT/'accounts.json').get('accounts', [])):
            raise ValueError('Choose a saved Google account.')
        return 'vids', [('cli', command('google_vids_standalone_browser.js', label, 9323))]
    if action in ('google_vids_prepare', 'google_vids_extend', 'google_vids_insert', 'google_vids_download', 'google_vids_watch', 'google_vids_resume'):
        mode = action.removeprefix('google_vids_')
        path, number = '', 0
        if mode in ('prepare', 'extend', 'resume'):
            path, story = story_path(p.get('vidsStory'))
            if story.get('provider') != 'google_vids':
                raise ValueError('Select a story written for Google Vids.')
            requested = (p.get('vidsResumeThrough') or len(story['scenes'])) if mode == 'resume' else p.get('vidsScene', 1)
            number = integer(requested, 1, len(story['scenes']), 'Clip number')
            if mode == 'extend' and number < 2:
                raise ValueError('Select clip 2 or later for an Extend prompt.')
        port = global_workflow_settings(p.get('_globalWorkflow'))['automationCdp']
        isolated = p.get('vidsStandalone') is True
        if isolated:
            if port == 9323:
                raise ValueError('Port 9323 is reserved for Google Vids Standalone. Set a different Flow port.')
            port = 9323
        ratio = str(p.get('vidsRatio') or '')
        resolution = str(p.get('vidsResolution') or '720p')
        duration = (story['scenes'][0].get('seconds', 15) if mode in ('prepare', 'resume') else 10 if mode == 'extend' else 15)
        if ratio not in ('', '9:16', '16:9') or resolution not in ('720p', '1080p'):
            raise ValueError('Choose a supported Google Vids ratio and resolution.')
        project = '' if mode == 'resume' else str(p.get('vidsProject') or '').strip()
        args = command('google_vids_prepare.js', path, number, port, mode,
                       project, ratio, resolution, duration, sys.executable)
        if mode == 'resume':
            args.append(f'--run-id={uuid.uuid4().hex}')
        if isolated:
            args.append('--standalone-vids')
        return ('vids' if isolated else 'flow'), [('cli', args)]
    if action == 'google_vids_stitch':
        entries = [line.strip() for line in str(p.get('vidsClips', '')).splitlines() if line.strip()]
        starts = str(p.get('vidsSceneStarts', '')).strip()
        if starts:
            if len(entries) != 1 or '|' in entries[0]:
                raise ValueError('Enter one timeline MP4 when supplying scene start times.')
        elif not 2 <= len(entries) <= 500:
            raise ValueError('Enter ordered MP4 paths, or one timeline MP4 and its scene starts.')
        paths = [Path(line.partition('|')[0].strip().strip('"')).expanduser().resolve() for line in entries]
        if any(not path.is_file() or path.suffix.lower() != '.mp4' for path in paths):
            raise ValueError('Every clip line must point to an existing MP4.')
        output_text = str(p.get('vidsOutput', '')).strip().strip('"')
        output = Path(output_text).expanduser().resolve() if output_text else paths[0].parent / 'Google Vids Stitched.mp4'
        if output.suffix.lower() != '.mp4' or not output.parent.is_dir() or output.exists():
            raise ValueError('Choose a new MP4 filename in an existing folder.')
        return 'vids', [('cli', [sys.executable, str(ROOT / 'google_vids_stitch.py'), str(output), *entries, *(['--scene-starts', starts] if starts else [])])]
    if action == 'manual_jobs':
        import manual_jobs
        rows=manual_jobs.entries(p.get('manualJobs'),read_json(ROOT/'accounts.json').get('accounts',[]),story_path)
        cfg=global_workflow_settings(p.get('_globalWorkflow'))
        port=cfg['automationCdp']
        operations=[]
        for row in rows:
            inputs=dict(p,story=row['story'],project=row['project'],view='agent',cdp=port,
                        model=cfg['videoModel'],aspect=cfg['videoAspect'],resolution=cfg['videoResolution'],
                        downloadVersion=p.get('manualDownloadVersion','upscaled'),generationOnly=False,
                        newProject=False,genRefs=False,reuseRefs=True,**{'from':1,'to':''})
            operations.append(('cli',command('queue_account.js','--label',row['label'],'--cdp',port,'--resume-only')))
            for step in ('download','join'):
                _,planned=plan_action(step,inputs)
                operations.extend(planned)
        saved_markers = {}
        for marker in sorted((ROOT/'stories').rglob('manual_job_queue.*'), key=lambda path: path.suffix):
            if marker.suffix not in ('.json', '.txt'):
                continue
            saved = read_json(marker)
            saved_markers[tuple(saved.get(key) for key in ('story', 'project', 'gmail'))] = marker
        for row in rows:
            marker = saved_markers.get(tuple(row[key] for key in ('story', 'project', 'gmail')))
            if marker:
                row['queueMarker'] = str(marker)
        p['_manualEntries']=rows
        p['cdp']=port
        return 'flow',operations
    if action == 'resume_generations':
        import generation_only
        selected = p.get('queue', [])
        if not isinstance(selected, list) or not 1 <= len(selected) <= 50:
            raise ValueError('Select one to fifty generation-only stories to resume.')
        operations=[]
        seen=set()
        for value in selected:
            story_file, _ = story_path(value)
            if str(story_file) in seen:raise ValueError('The resume queue contains duplicate stories.')
            seen.add(str(story_file))
            saved=generation_only.load(story_file)
            if not saved or saved.get('status') not in ('generated','finishing'):
                raise ValueError(f'{story_file.name}: no pending generation-only handoff for this story version.')
            account=generation_only.resolve_account(ROOT,saved)
            inputs=dict(p, **saved.get('settings', {}))
            inputs.update(story=str(story_file),project=saved['project'],view=saved['view'],generationOnly=False,
                          newProject=False,genRefs=False,reuseRefs=True,cdp=p.get('cdp',9222), **{'from':1,'to':''})
            operations.append(('cli',command('queue_account.js','--label',account['label'],'--cdp',inputs['cdp'],'--resume-only')))
            for next_action in ('download','join'):
                _, steps=plan_action(next_action,inputs)
                operations.extend(steps)
        return 'flow',operations
    if action == 'generate' and p.get('generationOnly'):
        p=dict(p,download=False,join=False)
        if not p.get('_queueAccount'):
            account=active_account_details()
            if '@' not in str(account.get('email','')):raise ValueError('Save the active account Gmail in Accounts before using Generation only.')
    if action == 'repair_english_voiceover':
        import english_voiceover_repair, video_editing
        body=dict(folder=p.get('repairEnglishFolder',''),provider=p.get('repairEnglishProvider','google'),voice=p.get('repairEnglishVoice','Orus'),editingSettings=video_editing.settings())
        english_voiceover_repair.plan(body)
        return 'dubbing', [('request', ('english_voiceover_repair.py',body))]
    if action == 'render_local_multilingual':
        import multilingual,video_editing,local_dubbing
        multi=multilingual.from_form(p) if 'multilingualEnabled' in p else multilingual.configuration(read_json(ROOT/'gui_settings.json').get('multilingual'))
        body=dict(folder=p.get('localDubFolder',''),multilingual=multi,editingSettings=video_editing.settings(),separation_python=p.get('localDubPython',''),speaker_voices=p.get('localDubSpeakerVoices','{}'),pending_only=p.get('localDubPendingOnly') is True)
        planned=local_dubbing.plan(body)
        if body['pending_only'] and not any(j['profiles'] for j in planned['jobs']):
            raise ValueError('No pending exports have selected voices. Scan for pending stories and select their language voices in Audio Settings.')
        return 'dubbing',[('request',('local_dubbing.py',body))]
    if action == 'render_multilingual':
        import multilingual,video_editing
        path,_=story_path(p.get('story',''))
        multi=multilingual.from_form(p) if 'multilingualEnabled' in p else multilingual.configuration(read_json(ROOT/'gui_settings.json').get('multilingual'))
        if not multi['enabled']:raise ValueError('Enable multilingual versions and select languages/voices first.')
        return 'dubbing',[('request',('multilingual.py',dict(story=str(path),multilingual=multi,editingSettings=video_editing.settings())))]
    if action == 'prepare_audio_first':
        import video_editing
        path, _ = story_path(p.get('story',''))
        return 'writer', [('request', ('audio_first.py',{'story':str(path),'from':p.get('from',1),'to':p.get('to',''),'editingSettings':video_editing.settings(),'multilingual':__import__('multilingual').from_form(p) if 'multilingualEnabled' in p else read_json(ROOT/'gui_settings.json').get('multilingual')}))]
    if action == 'edit_video':
        import video_editing
        source = video_editing.media_path(p.get('video', ''))
        cfg = video_editing.settings(p.get('editingSettings'))
        return 'editing', [('request', ('video_editing.py', dict(video=str(source), settings=cfg)))]
    if action == 'reverse_video':
        from reverse_video_desktop import request_payload
        return 'writer', [('request', ('reverse_video_engine.js', request_payload(ROOT, p)))]
    if action == 'generate_queue':
        p=global_workflow_payload(p)
        if p.get('view') not in ('agent', 'ingredients', 'omni'):
            raise ValueError('Choose a video workflow.')
        selected = p.get('queue', [])
        if not isinstance(selected, list) or not selected or len(selected) > 50:
            raise ValueError('Select one to fifty saved stories for the batch.')
        resolved = [story_path(item) for item in selected]
        audio_mode=p.get('queueAudioMode','native')
        deferred=p.get('deferDubbing') is True
        if deferred:
            if audio_mode=='native':raise ValueError('English now, dub later requires Audio First or Full Voiceover First.')
            if p.get('generationOnly'):raise ValueError('English now, dub later creates the completed English video. Turn off Generation only for this batch.')
            p=dict(p,download=True,join=True)
        if audio_mode not in ('native','audio_first','full_voiceover'): raise ValueError('Choose Native, Audio First or Full Voiceover First batch audio.')
        if audio_mode == 'native':
            # Finished selections must not consume slots in the account rotation.
            resolved = [(source, story) for source, story in resolved if not native_queue_final(source)]
            if not resolved:
                raise ValueError('All selected stories already have final videos. Nothing started.')
        preparation=[];prepared_paths={}
        if audio_mode in ('audio_first','full_voiceover'):
            if p.get('view')!='agent': raise ValueError('Audio First batch generation uses Agent Mode.')
            import audio_first, video_editing
            if audio_mode=='full_voiceover':import full_voiceover
            preparation_worker=full_voiceover if audio_mode=='full_voiceover' else audio_first
            cfg=video_editing.settings(p.get('_editingSettings'))
            local_map={};map_file=None
            if cfg['voiceover_mode']=='local':
                map_file=Path(str(p.get('audioFirstLocalMap') or '')).expanduser().resolve()
                if not map_file.is_file(): raise ValueError('Local Audio First batches need an audio manifest mapping every story to its recording and timing JSON.')
                raw_map=read_json(map_file)
                if not isinstance(raw_map,dict): raise ValueError('The local batch audio manifest must be a JSON object.')
                local_map={str((map_file.parent/str(k)).resolve()):v for k,v in raw_map.items()}
            # Validate every story before starting paid audio calls or creating Flow projects.
            for source,_story in resolved:
                story_cfg=dict(cfg)
                if cfg['voiceover_mode']=='local':
                    item=local_map.get(str(source))
                    if not isinstance(item,dict) or not item.get('audio'): raise ValueError(f'Missing local audio mapping for {source.name}.')
                    story_cfg.update(voiceover_file=str((map_file.parent/item['audio']).resolve()),
                                     voiceover_timing=str((map_file.parent/item['timing']).resolve()) if item.get('timing') else '')
                request=dict(story=str(source),editingSettings=story_cfg,batch=True,multilingual=read_json(ROOT/'gui_settings.json').get('multilingual'),**{'from':1,'to':''})
                if deferred:
                    request['defer_dubbing']=True
                if audio_mode=='full_voiceover':
                    request['english_pace']='source_duration_v1'
                planned=preparation_worker.plan_package(request)
                prepared_paths[str(source)]=str(planned['file'])
                preparation.append(('request',(preparation_worker.__name__+'.py',request)))
        if p.get('view')!='agent' and any(item[1].get('audio_first') for item in resolved):
            raise ValueError('Audio First packages currently generate through Agent Mode only.')
        paths = [str(item[0]) for item in resolved]
        if len(set(paths)) != len(paths):
            raise ValueError('The queue contains duplicate stories.')
        allocations = []
        if p.get('rotateQueueAccounts'):
            quota = integer(p.get('videosPerAccount', 2), 1, 50, 'Videos per account')
            if float(p.get('videosPerAccount', 2)) != quota:raise ValueError('Videos per account must be a whole number.')
            store = read_json(ROOT / 'accounts.json');accounts = store.get('accounts', [])
            start = int(store.get('current', 0)) if accounts else 0
            month = time.strftime('%Y-%m')
            ordered = accounts[start:] + accounts[:start]
            available = [a for a in ordered if not a.get('paused') and not a.get('restricted') and not a.get('blocked')
                and (a.get('clips_used', 0) if a.get('clips_month') == month else 0) < a.get('max_clips', 100)]
            if not available:
                raise ValueError('No eligible saved account is available. Nothing started.')
            allocations = [available[(i//quota)%len(available)]['label'] for i in range(len(paths))]
            if p.get('generationOnly') and any('@' not in str(a.get('email','')) for a in available):
                raise ValueError('Save Gmail addresses for allocated accounts before using Generation only.')
        operations = list(preparation)
        for index, path in enumerate(paths):
            if allocations:
                operations.append(('cli', command('queue_account.js', '--label', allocations[index], '--cdp', p.get('cdp', 9222))))
            # Saved stories own their clip duration. The shared setting is the
            # default for new writing, not a silent override of an imported script.
            try:saved_seconds = int(resolved[index][1].get('scene_seconds', 0))
            except (TypeError, ValueError):saved_seconds = 0
            clip_seconds = saved_seconds or p.get('seconds', 8)
            inputs = dict(p, story=path, seconds=clip_seconds, _queueAccount=allocations[index] if allocations else '', project='', newProject=True, reuseRefs=False,
                          genRefs=bool(p.get('batchGenRefs', True) or p.get('genRefs')), **{'from':1, 'to':''})
            _, steps = plan_action('generate', inputs)
            if audio_mode in ('audio_first','full_voiceover'):
                for kind,spec in steps:
                    if kind!='mcp' or spec[0]!='batch_pipeline': raise ValueError('Audio First batch requires the new-project Agent pipeline.')
                    spec[1]['stories']=[prepared_paths[path]]
            operations.extend(steps)
        return 'flow', operations
    """Validate UI input and create allowlisted operations, never arbitrary commands."""
    if action == 'import_script':
        text = str(p.get('readyScript', '')).strip()
        if not text:
            raise ValueError('Paste a complete ready script with Title:, Preset:, Clip N: and the selected preset’s dialogue or narration/visual fields.')
        if p.get('preset') not in {x['id'] for x in presets()}:
            raise ValueError('Select a preset.')
        aspect = p.get('aspect', '9:16')
        if aspect not in ('Flow', '9:16', '16:9', '1:1'):
            raise ValueError('Invalid aspect ratio.')
        return 'writer', [('request', ('import_ready_script.js', dict(text=text, sourceFolder=str(p.get('readyThumbnailFolder','')).strip(), preset=p['preset'], aspect=aspect,
            videoModel=global_workflow_settings(p.get('_globalWorkflow'))['videoModel'],
            videoResolution=manual_batch_resolution(p),
            overwrite=bool(p.get('duplicateOverride', False)),
            seconds=integer(p.get('seconds', 8), 3, 15, 'Clip duration'),
            strict8x8=bool(p.get('strictZack8x8', False)))))]
    if action in ('write', 'finalize', 'aistudio'):
        if action!='aistudio':manual_batch_resolution(p)
        if action == 'aistudio':
            return 'writer', [('cli', command('ask_web.js', '--status', '--launch'))]
        if action == 'finalize':
            analysis = Path(str(p.get('analysis', ''))).resolve()
            if not analysis.is_file() or analysis.suffix != '.json':
                raise ValueError('Select a saved analysis JSON.')
            return 'writer', [('cli', command('finalize_saved_analysis.js', analysis))]
        preset = str(p.get('preset', ''))
        if preset not in {x['id'] for x in presets()}:
            raise ValueError('Select a preset.')
        seconds = integer(p.get('seconds', 8), 3, 15, 'Clip duration')
        clips = integer(p.get('clips', 8), 1, 500, 'Clip count')
        transport = p.get('transport', 'web')
        if transport not in ('web', 'api', 'auto'):
            raise ValueError('Choose browser or API writing.')
        args = dict(preset=preset, seconds=seconds, duration=clips * seconds, clips=clips,
                    aspect=p.get('aspect', '9:16'), transport=transport,
                    match_ref=bool(p.get('matchSource', True)), reuse=not bool(p.get('duplicateOverride', False)),
                    generate=False, submit=False, download=False, join=False,
                    generate_refs=False, new_project=False)
        if p.get('geminiModel'):
            args['model'] = str(p['geminiModel'])
        if p.get('source') == 'links':
            links = [x.strip() for x in str(p.get('links', '')).splitlines() if x.strip()]
            if not links or any(not re.fullmatch(r'https?://\S+', x) for x in links):
                raise ValueError('Add video links, one per line.')
            args['references'] = links
        else:
            from story_ideas import parse_ideas
            ideas = [dict(item, preset=item.get('preset') or preset, duration=clips * seconds)
                     for item in parse_ideas(p.get('ideas', ''))]
            if not ideas:
                raise ValueError('Add a title and story details.')
            args['ideas'] = ideas
            args['match_ref'] = False
        if args['aspect'] not in ('Flow', '9:16', '16:9', '1:1'):
            raise ValueError('Invalid aspect ratio.')
        return 'writer', [('mcp', ('batch_pipeline', args))]
    if action == 'account_credits':
        label = str(p.get('label', '')).strip()
        if not label or label != active_account():
            raise ValueError('Make this account active before refreshing its credits.')
        return 'flow', [('cli', command('flow_credits.js', '--label', label, '--cdp', integer(p.get('cdp') or global_workflow_settings()['automationCdp'], 1024, 65535, 'Browser port'), '--open-browser'))]
    if action.startswith('account_'):
        operation = action.removeprefix('account_')
        if operation not in ('add', 'use', 'signin', 'activate', 'pause', 'resume', 'reset', 'remove', 'move_up', 'move_down'):
            raise ValueError('Unknown account operation.')
        label = str(p.get('label', '')).strip()
        if not label:
            raise ValueError('Enter an account label.')
        cmd = command('account_manager.js', operation, '--label', label)
        if operation == 'add':
            cmd += ['--email', str(p.get('email', '')), '--max-clips', str(integer(p.get('maxClips', 100), 1, 100000, 'Monthly clip limit'))]
            if p.get('creditsResetDay') not in (None, ''):
                cmd += ['--credits-reset-day', str(integer(p['creditsResetDay'], 1, 31, 'Monthly credit reset day'))]
        if operation in ('use', 'activate'):
            cmd += ['--cdp', str(integer(p.get('cdp', 9222), 1024, 65535, 'Browser port'))]
        if operation == 'remove' and not p.get('confirmed'):
            raise ValueError('Confirm account removal first.')
        return 'flow', [('cli', cmd)]
    path, story = story_path(p.get('story', ''))
    if story.get('provider') == 'google_vids':
        raise ValueError('Open this story in the Google Vids tab.')
    view = p.get('view', 'agent')
    if view not in ('agent', 'ingredients', 'omni'):
        raise ValueError('Invalid workflow.')
    if story.get('audio_first') and view!='agent' and action in ('generate','manual','retry_failed'):
        raise ValueError('Use Agent Mode for Audio First packages.')
    port = integer(p.get('cdp', 9222), 1024, 65535, 'Browser port')
    aspect = p.get('aspect', '9:16')
    if aspect not in ('Flow', '9:16', '16:9', '1:1'):
        raise ValueError('Invalid aspect ratio.')
    model = p.get('model', 'Omni 1.2 Flash')
    if model not in MODELS:
        raise ValueError('Select a supported video model.')
    resolution = p.get('resolution', '360p')
    download_version = p.get('downloadVersion', 'upscaled')
    if download_version not in ('upscaled', 'original'):
        raise ValueError('Choose Upscaled or Original downloads.')
    if resolution not in ('Flow', '360p', '720p'):
        raise ValueError('Invalid resolution.')
    try:saved_seconds = int(story.get('scene_seconds', 0))
    except (TypeError, ValueError):saved_seconds = 0
    seconds = integer(saved_seconds or p.get('seconds', 8), 3, 15, 'Clip duration')
    if seconds not in (4, 6, 8, 10):
        raise ValueError('This automated Flow route supports 4, 6, 8 or 10 seconds. Use the exported story prompts in a provider that supports the saved duration.')
    narrated_story = story.get('narrated') is not False and story.get('narration_scope') not in ('dialogue', 'none')
    has_narration = any(str(scene.get('script_line') or '').strip() for scene in story.get('scenes', []))
    if action in ('generate', 'manual') and narrated_story and has_narration:
        max_words = int(seconds * 3.4)
        long_lines = [(i, len(re.findall(r"\b[\w’'-]+\b", str(scene.get('script_line', '')))))
                      for i, scene in enumerate(story.get('scenes', []), 1)]
        long_lines = [(i, count) for i, count in long_lines if count > max_words]
        if long_lines:
            details = ', '.join(f'clip {i}: {count} words' for i, count in long_lines)
            raise ValueError(f'Narration exceeds the shared pace ceiling at {seconds}s per clip ({details}; hard limit {max_words} words). Shorten the narration or choose a longer clip duration before generating.')
    if action in ('generate', 'manual') and seconds == 10 and view not in ('agent', 'ingredients'):
        raise ValueError('10-second clips require Agent Mode or Ingredients Mode with Omni 1.2 Flash.')
    if action in ('generate', 'manual') and seconds == 10 and not re.search(r'Omni.*Flash', model, re.I):
        raise ValueError('10-second clips require Omni 1.2 Flash. Select it in Shared video settings; Veo 3.1 Lite/Fast/Quality are limited to 8 seconds.')
    total = len(story['scenes'])
    first = integer(p.get('from', 1), 1, total, 'First scene')
    last = integer(p.get('to', total) or total, first, total, 'Last scene')
    if action=='generate' and p.get('generationOnly') and (first!=1 or last!=total):
        raise ValueError('Generation only saves complete stories. Use the full scene range.')
    project = project_url(p.get('project'), required=action in ('manual', 'retry_failed', 'delete', 'download'))
    if action == 'download':
        validate_download_project(path, project)
    if action in ('generate', 'refs') and p.get('usePresetRefs', reference_library_settings()['modes'].get(view, True)):
        p = dict(p, genRefs=True, reuseRefs=False)
    base = ['--cdp', str(port)]
    if project:
        base += ['--project-url', project]
    if action == 'build':
        return 'flow', [('cli', command('story_to_agent_prompt.js', path, '--aspect', aspect, '--seconds', seconds))]
    if action in ('join', 'order', 'fix_join', 'export_excel'):
        if action == 'export_excel':
            return 'flow', [('cli', [sys.executable, str(ROOT / 'story_to_excel.py'), str(path)])]
        if action == 'order':
            return 'flow', [('cli', command('order_clips_by_dialogue.js', path, '--clips', path.parent / 'clips', '--write'))]
        if action == 'fix_join':
            return 'flow', [('cli', command('fix_order_and_join.js', path))]
        from story_output import full_voiceover_media_folder
        return 'flow', [('cli', command('join_clips.js', full_voiceover_media_folder(path) / 'clips'))]
    if action == 'delete':
        if not p.get('confirmed'):
            raise ValueError('Confirm moving all project videos to Trash first.')
        return 'flow', [('request', ('delete_project_video_clips.js', dict(project=project, story=str(path), cdp=port, confirmed=True)))]
    if action == 'retry_failed':
        retry = command('agent_mode.js', '--retry-failed-only', '--expected', total,
                        '--retry-rounds', 8, '--retry-watch', 90, '--refs', path, *base)
        match = re.search(r'/project/([A-Za-z0-9_-]+)', project or '')
        if match:
            submission = path.parent / f'agent_batches_{match.group(1)}.json.submission.json'
            if submission.is_file():
                retry += ['--submission-file', str(submission)]
        return 'flow', [('cli', retry)]
    if action == 'manual':
        selection = str(p.get('selection', '')).strip()
        batch = p.get('selectionType') == 'batch'
        batch_size = integer(p.get('manualBatchSize', 5), 1, 1000000, 'Prompts per batch') if batch else 5
        if batch:
            if isinstance(p.get('manualBatchSize'), bool) or float(p.get('manualBatchSize', 5)) != batch_size:
                raise ValueError('Prompts per batch must be a positive whole number.')
            integer(selection, 1, (total + batch_size - 1) // batch_size, 'Batch number')
        else:
            for part in re.split(r'[\s,]+', selection):
                if not re.fullmatch(r'\d+(?:-\d+)?', part):
                    raise ValueError('Use clip numbers such as 2,8,6 or 3-5.')
                ends = list(map(int, part.split('-')))
                integer(ends[0], 1, total, 'Clip number')
                integer(ends[-1], ends[0], total, 'Clip number')
        preparation = [('cli', command('generate_refs.js', '--story', path, *base))] if p.get('usePresetRefs', True) else []
        return 'flow', preparation + [('cli', command('agent_manual_generation.js', '--story', path,
                '--batch' if batch else '--clips', selection, '--batch-size', batch_size, '--watch', 1800,
                '--aspect', aspect, '--video-model', model, '--video-resolution', resolution,
                '--scene-seconds', seconds, *base))]
    if view == 'omni':
        if seconds != 8:
            raise ValueError('The current Single Clip Omni driver uses 8-second clips.')
        if not re.search(r'Omni.*Flash', model, re.I):
            raise ValueError('Single Clip Omni requires Omni Flash.')
        req = dict(story=str(path), project=project, cdp=port, model=model, aspect=aspect,
                   resolution=resolution, downloadVersion=download_version, **{'from': first, 'to': last},
                   newProject=bool(p.get('newProject')), reuseRefs=bool(p.get('reuseRefs')),
                   genRefs=bool(p.get('genRefs')) and not p.get('reuseRefs'),
                   savedCouple=bool(p.get('savedCouple', read_json(ROOT / 'gui_settings.json').get('omni_saved_couple', False))), simple=bool(p.get('simple', True)),
                   refsOnly=action == 'refs', download=bool(p.get('download', True)), join=bool(p.get('join')))
        if p.get('_queueAccount') or active_account():
            req['account'] = p.get('_queueAccount') or active_account()
        if action == 'download':
            req.update(downloadOnly=True, newProject=False, genRefs=False, reuseRefs=True)
        elif action not in ('generate', 'refs'):
            raise ValueError('Unknown Omni action.')
        if req['resolution'] == 'Flow':
            raise ValueError('Choose 360p or 720p for Omni.')
        return 'flow', [('request', ('single_clip_omni.js', req))]
    if action == 'download':
        from story_output import full_voiceover_media_folder
        cmd = command('agent_download.js', '--out', full_voiceover_media_folder(path) / 'clips', '--story', path,
                      '--expected', total, '--reverse', *base)
        cmd.append('--original' if download_version == 'original' else '--upscaled')
        return 'flow', [('cli', cmd)]
    if view == 'ingredients':
        cmd = command('veo3_flow_new_ui.js', path, '--from', first, '--to', last,
                      '--video-model', model, '--aspect', aspect, *base)
        if p.get('_queueAccount') or active_account():
            cmd += ['--account', p.get('_queueAccount') or active_account()]
        if p.get('lastFrameIngredients'):
            cmd.append('--last-frame-ingredients')
        resume = first > 1 and action != 'refs'
        if resume and not project:
            raise ValueError('Resuming Ingredients requires the existing project URL.')
        for condition, flag in [(action != 'refs', '--auto-start'),
                                (action == 'refs', '--refs-only'),
                                (p.get('newProject') and not resume, '--new-project'),
                                (p.get('reuseRefs'), '--skip-refs'),
                                (p.get('genRefs') and not resume, '--gen-refs'),
                                (p.get('refsOnClip1', True), '--refs-on-clip1'),
                                (p.get('join') and action != 'refs', '--join'),
                                (not p.get('download', True) and not p.get('join'), '--no-download')]:
            if condition:
                cmd.append(flag)
        return 'flow', [('cli', cmd)]
    if action == 'refs':
        return 'flow', [('cli', command('generate_refs.js', '--story', path, *base))]
    if action != 'generate':
        raise ValueError('Unknown action.')
    agent_size = integer(p.get('manualBatchSize', 5), 1, 1000000, 'Prompts per batch')
    if isinstance(p.get('manualBatchSize'), bool) or float(p.get('manualBatchSize', 5)) != agent_size:
        raise ValueError('Prompts per batch must be a positive whole number.')
    if not p.get('newProject'):
        # Use the same explicit-project CLI as the classic Agent tab. The full
        # pipeline's start phase discovers its project instead of taking this URL.
        operations = [('cli', command('story_to_agent_prompt.js', path, '--aspect', aspect, '--seconds', seconds))]
        if p.get('genRefs') and not p.get('reuseRefs'):
            operations.append(('cli', command('generate_refs.js', '--story', path, *base)))
        driver = command('agent_batch_run.js', '--batch-size', agent_size, '--file', path.parent / 'agent_prompt.txt', '--refs', path,
                         '--watch', 1800, '--aspect', aspect, '--video-model', model,
                         '--video-resolution', resolution, '--scene-seconds', seconds, '--auto-approve', *base)
        if p.get('reuseRefs') or p.get('genRefs'):
            driver.append('--no-upload-refs')
        operations.append(('cli', driver))
        if p.get('download', True) or p.get('join'):
            _, download = plan_action('download', dict(p, story=str(path)))
            operations.extend(download)
        if p.get('join'):
            _, order = plan_action('order', dict(p, story=str(path)))
            _, join = plan_action('join', dict(p, story=str(path)))
            operations.extend(order + join)
        return 'flow', operations
    args = dict(stories=[str(path)], start_phase='clips' if p.get('reuseRefs') and project else 'start',
                project_url=project, generate=True, submit=True, auto_approve=True, clip_batch_size=agent_size,
                video_model=model, video_resolution=resolution, download_version=download_version, aspect=aspect, seconds=seconds,
                cdp=port, watch=1800, new_project=bool(p.get('newProject')),
                generate_refs=bool(p.get('genRefs')), no_upload_refs=bool(p.get('reuseRefs')),
                download=bool(p.get('download', True) or p.get('join')), join=bool(p.get('join')))
    return 'flow', [('mcp', ('batch_pipeline', args))]


AUTO_RETRY_SECONDS = 5
AUTO_RETRY_LIMIT = 5


def blocking_review_log(recent):
    """Ignore mapping diagnostics superseded by a verified download path."""
    lines=recent.splitlines()
    verified=max((i for i,line in enumerate(lines) if 'Verified scene IDs map each completed video asset to its story scene.' in line),default=-1)
    asset_inventory=max((i for i,line in enumerate(lines)
        if 'Completed Agent batch checkpoint and full asset inventory verified. Downloading each unique video asset once;' in line),default=-1)
    partial_mapping=re.compile(r'Partial scene-ID recovery could not safely resolve all scenes: '
        r'RECOVERY_REVIEW_REQUIRED: Scene \d+ source prompt did not resolve to one unique completed asset; no scene filenames assigned\.$')
    return '\n'.join(line for i,line in enumerate(lines)
        if not ('Actual duration/source verified.' in line and 'Display title naming is deferred' in line)
        and not (i<verified and 'RECOVERY_REVIEW_REQUIRED: This is a silent story.' in line)
        and not (i<asset_inventory and partial_mapping.search(line)))


def play_review_alarm(status):
    """Alert once on a terminal failure, even when the Studio window is minimized."""
    if status == 'failed':
        play_studio_chime((740, 988, 740), 'MB_ICONEXCLAMATION')


def play_studio_chime(frequencies, fallback):
    if os.name != 'nt':
        return

    def chime():
        import winsound
        try:
            for frequency in frequencies:
                winsound.Beep(frequency, 220)
                time.sleep(0.09)
        except (RuntimeError, OSError):
            try:
                winsound.MessageBeep(getattr(winsound, fallback))
            except (RuntimeError, OSError):
                pass

    threading.Thread(target=chime, daemon=True).start()


def success_chime_wav():
    """Render a soft C–E–G chime with overlapping note tails."""
    import io
    import math
    import struct
    import wave

    rate = 22050
    notes = (523.25, 659.25, 783.99)
    samples = bytearray()
    for index in range(round(rate * 1.0)):
        t = index / rate
        value = 0.0
        for note, frequency in enumerate(notes):
            age = t - note * 0.15
            if 0 <= age < 0.65:
                envelope = min(1.0, age / 0.025, (0.65 - age) / 0.12) * math.exp(-4.5 * age)
                phase = math.tau * frequency * age
                value += envelope * (math.sin(phase) + 0.18 * math.sin(2 * phase))
        samples.extend(struct.pack('<h', round(6000 * value)))
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as track:
        track.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        track.writeframes(samples)
    return buffer.getvalue()


def play_success_chime():
    if os.name != 'nt':
        return

    def chime():
        import winsound
        try:
            winsound.PlaySound(success_chime_wav(), winsound.SND_MEMORY | winsound.SND_NODEFAULT)
        except (RuntimeError, OSError):
            pass

    threading.Thread(target=chime, daemon=True).start()


def automatic_retry_allowed(action, lane):
    # Use the same action allowlist as manual Retry / Continue. Any error in
    # these workflows is eligible; checkpoint planning still prevents replay
    # of destructive actions or an unverified generation submission.
    return lane in {'flow', 'writer', 'vids'} and action in RETRY_ACTIONS


def retry_missing_agent_batch(record, remaining):
    """When Join/Order failed, resume a checkpointed missing Agent batch first.

    A join error is downstream evidence, not a reason to loop the join command
    while the story checkpoint still has an unsubmitted/incomplete batch.
    The Agent driver performs the twice-confirmed source preflight and submits
    only missing scenes; following operations run only after it verifies them.
    """
    if record.get('action') != 'generate' or record.get('payload', {}).get('view') != 'agent' or not remaining:
        return None
    kind, spec = remaining[0]
    if kind != 'cli' or not any(str(arg).endswith(('join_clips.js', 'order_clips_by_dialogue.js')) for arg in spec):
        return None
    payload = record.get('payload', {})
    story = Path(str(payload.get('story', ''))).expanduser()
    project = project_url(payload.get('project'))
    match = re.search(r'/project/([A-Za-z0-9_-]+)$', project)
    if not story.is_file() or not match:
        return None
    story = story.resolve()
    project_id = match.group(1)
    state_file = story.parent / f'agent_batches_{project_id}.json'
    submission = Path(str(state_file) + '.submission.json')
    if not state_file.is_file() or not submission.is_file():
        return None
    try:
        data = read_json(state_file)
        story_data = read_json(story)
        story_hash = hashlib.sha256(story.read_bytes()).hexdigest()
        intent = read_json(submission)
    except OSError:
        return None
    total = len(story_data.get('scenes', []))
    if (data.get('project') != project_id or data.get('fingerprint') != story_hash
            or data.get('total') != total or not isinstance(data.get('pending'), dict)
            or data['pending'].get('from') != intent.get('from')
            or data['pending'].get('to') != intent.get('to')
            or intent.get('fingerprint') != story_hash):
        return None

    port = str(payload.get('cdp', 9222))
    recovery = command('agent_mode.js', '--retry-failed-only', '--expected', total,
                       '--retry-rounds', 0, '--retry-watch', 90, '--watch', 1800,
                       '--refs', story, '--submission-file', submission,
                       '--project-url', project, '--cdp', port,
                       '--aspect', payload.get('aspect', '9:16'),
                       '--video-model', payload.get('model', 'Omni 1.2 Flash'),
                       '--video-resolution', payload.get('resolution', '360p'),
                       '--scene-seconds', payload.get('seconds', 8))
    _, download_ops = plan_action('download', {**payload, 'story': str(story), 'project': project, 'view': 'agent'})
    _, order_ops = plan_action('order', {**payload, 'story': str(story), 'project': project, 'view': 'agent'})
    _, join_ops = plan_action('join', {**payload, 'story': str(story), 'project': project, 'view': 'agent'})
    return [('cli', recovery), *download_ops, *order_ops, *join_ops]


def retry_step_name(recent, phase):
    match = re.findall(r'FAILED at ([a-z_]+)', recent, re.I)
    if match:
        return match[-1]
    if re.search(r'No completed reference image|reference preparation', recent, re.I):
        return 'reference preparation'
    return phase


def operation_finishes_video(kind, spec):
    """Called only AFTER the operation succeeds; partial steps never read credits."""
    if kind == 'mcp':
        return (isinstance(spec, (list, tuple)) and len(spec) == 2
                and spec[0] == 'batch_pipeline' and isinstance(spec[1], dict)
                and bool(spec[1].get('join')))
    if kind == 'request':
        return (isinstance(spec, (list, tuple)) and len(spec) == 2
                and spec[0] == 'single_clip_omni.js' and isinstance(spec[1], dict)
                and bool(spec[1].get('join')) and not spec[1].get('refsOnly'))
    if kind == 'cli' and len(spec) > 1:
        script = Path(spec[1]).name
        return script == 'join_clips.js' or (script == 'veo3_flow_new_ui.js' and '--join' in spec)
    return False


def operation_finishes_generation(kind, spec):
    if kind == 'mcp':
        return spec[0]=='batch_pipeline' and bool(spec[1].get('generate')) and not spec[1].get('download') and not spec[1].get('join')
    if kind == 'request':
        return spec[0]=='single_clip_omni.js' and not spec[1].get('refsOnly') and not spec[1].get('downloadOnly')
    if kind == 'cli' and len(spec)>1:
        return Path(spec[1]).name=='agent_batch_run.js' or (Path(spec[1]).name=='veo3_flow_new_ui.js' and '--auto-start' in spec)
    return False


class Job:
    def __init__(self, action, payload, lane, operations):
        self.id = uuid.uuid4().hex
        self.action, self.payload, self.lane, self.operations = action, dict(payload), lane, operations
        self.payload.setdefault('_globalWorkflow',global_workflow_settings())
        if lane == 'flow' and '_editingSettings' not in self.payload:
            import video_editing
            self.payload['_editingSettings'] = video_editing.settings()
        if action=='resume_generations':
            self.payload['_editingSettings']=dict(self.payload.get('_editingSettings',{}),editing_auto_apply=True)
        if action=='manual_jobs':
            self.payload['_editingSettings']=dict(self.payload.get('_editingSettings',{}),editing_auto_apply=bool(payload.get('manualApplyEditing',True)))
        if action=='generate_queue' and payload.get('deferDubbing') is True:
            self.payload['_editingSettings']=dict(self.payload.get('_editingSettings',{}),editing_auto_apply=True)
        self.status = 'running'
        self.created = time.time()
        self.finished = None
        self.proc = None
        self.client = None
        self.stopped = False
        self._stop_event = threading.Event()
        self.repair_pending = False
        self.repair_proc = None
        self.auto_retry_count = 0
        self.logs = deque(maxlen=4000)
        self.sequence = 0
        self.operation_index = 0
        self.phase = 'starting'
        self.operation_projects = {}
        self.operation_phases = {}
        self.current_story = payload.get('_resumeStory') or payload.get('story') or (payload.get('queue') or [''])[0]
        self.current_project_url = payload.get('project', '')
        self.project_account_email = str(active_account_details().get('email') or '').strip()

    def _story_for_operation(self, index):
        def extract(kind, spec):
            if kind == 'request' and isinstance(spec, (list, tuple)) and len(spec) == 2:
                request = spec[1]
                if isinstance(request, dict):
                    return request.get('story') or next(iter(request.get('stories', [])), '')
            if kind == 'mcp' and isinstance(spec, (list, tuple)) and len(spec) == 2:
                args = spec[1]
                if isinstance(args, dict):
                    return args.get('story') or next(iter(args.get('stories', [])), '')
            if kind == 'cli' and isinstance(spec, (list, tuple)):
                if self.action == 'manual_jobs' and len(spec) == 3 and Path(spec[1]).name == 'join_clips.js':
                    # A join-only retry has no download command with a story argument.
                    from story_output import full_voiceover_media_folder
                    clips = Path(spec[2]).resolve()
                    matches = [row['story'] for row in self.payload.get('_manualEntries', [])
                               if full_voiceover_media_folder(row['story']) / 'clips' == clips]
                    return matches[0] if len(matches) == 1 else ''
                for value in spec:
                    text = str(value)
                    if text.lower().endswith('_story.json'):
                        return text
            return ''

        for offset in range(index, len(self.operations)):
            kind, spec = self.operations[offset]
            if offset > index and kind == 'cli' and any(str(x).endswith('queue_account.js') for x in spec):
                break
            found = extract(kind, spec)
            if found:
                return str(found)
        return ''

    def mark_incomplete_and_stop(self):
        if self.status == 'completed':
            raise ValueError('This job is already completed.')
        story_value = self.current_story or self.payload.get('story')
        if not story_value:
            raise ValueError('Could not identify the story folder for this project.')
        source, _ = story_path(story_value)
        project_url = self._project_url_from_browser(source)
        email = self.project_account_email or str(active_account_details().get('email') or '').strip()
        if not email:
            label = str(active_account_details().get('label') or active_account()).strip()
            raise ValueError('Add the Gmail address for the active Flow account in Settings → Accounts first.' + (f' Active profile: {label}.' if label else ''))
        marker = source.parent / 'incomplete project.txt'
        resume_state = source.parent / 'incomplete project.resume.json'
        temp = marker.with_name(marker.name + '.' + uuid.uuid4().hex + '.tmp')
        try:
            temp.write_text(f'Google account (Gmail): {email}\nFlow project URL: {project_url}\nStory JSON: {source}\nResume state: {resume_state.name}\nSaved phase: {self.phase}\nOperation: {self.operation_index + 1} of {len(self.operations)}\n', encoding='utf-8')
            temp.replace(marker)
        finally:
            temp.unlink(missing_ok=True)
        safe_payload = dict(self.payload)
        for secret_field in ('apiKeys', 'gemini_api_keys', 'api_key', 'apiKey', 'token'):
            safe_payload.pop(secret_field, None)
        save_json(resume_state, dict(version=1, story=str(source), project=project_url,
                                     action=self.action, lane=self.lane, payload=safe_payload,
                                     operations=self.operations, operation_index=self.operation_index,
                                     operation_projects=self.operation_projects, operation_phases=self.operation_phases,
                                     phase=self.phase, status='incomplete', auto_retry_count=self.auto_retry_count,
                                     saved_at=time.time(), account_email=email))
        self.log('INCOMPLETE PROJECT: saved the active Flow account Gmail and Flow project URL in ' + str(marker) + '.')
        if self.status == 'running':
            self.stop()
        return dict(file=str(marker), email=email, project=project_url)

    def _project_url_from_browser(self, source):
        port = self.payload.get('cdp') or self.payload.get('_globalWorkflow', {}).get('automationCdp') or GLOBAL_WORKFLOW_DEFAULTS['automationCdp']
        candidates = set()
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{int(port)}/json/list', timeout=3) as response:
                targets = json.loads(response.read().decode('utf-8', errors='replace'))
            for target in targets:
                if target.get('type') != 'page':
                    continue
                match = re.search(r'https://flow\.google\.com/project/([\w-]+)', str(target.get('url') or ''))
                if match:
                    candidates.add('https://flow.google.com/project/' + match[1])
        except (OSError, ValueError, TypeError):
            pass

        # Prefer the project checkpoint bound to this exact story when more
        # than one Flow project tab is open in the automation browser.
        fingerprint = hashlib.sha256(source.read_bytes()).hexdigest()
        for checkpoint in source.parent.glob('agent_batches_*.json'):
            state = read_json(checkpoint)
            project_id = str(state.get('project') or '')
            if state.get('fingerprint') == fingerprint and project_id:
                matched = 'https://flow.google.com/project/' + project_id
                if not candidates or matched in candidates:
                    return matched
        if self.current_project_url:
            match = re.search(r'https://flow\.google\.com/project/([\w-]+)', self.current_project_url)
            if match:
                known = 'https://flow.google.com/project/' + match[1]
                if not candidates or known in candidates:
                    return known
        if len(candidates) == 1:
            return next(iter(candidates))
        if not candidates:
            raise ValueError(f'No Flow project tab found in the automation browser on port {port}. Open this project in that browser, then press again.')
        raise ValueError('Several Flow project tabs are open and this story has no matching project checkpoint. Leave only the intended project open, then press again.')

    def save_progress(self):
        view = 'dubbing' if self.lane == 'dubbing' else self.payload.get('view', 'writer' if self.lane == 'writer' else '')
        if view == 'vids' and self.payload.get('vidsStandalone'):
            view = 'vids_standalone'
        if view in ('vids_standalone', 'writer', 'agent', 'ingredients', 'omni', 'reverse', 'manual', 'dubbing', 'vids') and self.action in RETRY_ACTIONS:
            save_json(ROOT / 'logs' / 'desktop' / f'last_{view}_job.json',
                      dict(id=self.id, action=self.action, payload=self.payload, lane=self.lane,
                           operations=self.operations, operation_index=self.operation_index,
                           operation_projects=self.operation_projects, operation_phases=self.operation_phases,
                           current_story=self.current_story, current_project_url=self.current_project_url, account_email=self.project_account_email, phase=self.phase, status=self.status, auto_retry_count=self.auto_retry_count))

    def log(self, line):
        # Driver output may contain keys. Never display complete tokens in the UI.
        line = re.sub(r'AIza[\w-]{35}', '[API key hidden]', str(line))
        for key in read_json(ROOT / 'gui_settings.json').get('gemini_api_keys', []):
            if isinstance(key, str) and len(key) > 10:
                line = line.replace(key, '[API key hidden]')
        match = re.search(r'https://flow\.google\.com/project/([\w-]+)', line)
        changed = False
        prepared=re.match(r'^(?:FULL_VOICEOVER_STORY|AUDIO_FIRST_STORY):\s*(.+)$',line)
        if prepared and bind_prepared_output(self.operations,self.operation_index,prepared[1].strip()):
            changed=True
        if re.search(r'generating the reference images|FAILED at generate_refs', line, re.I):
            self.operation_phases[str(self.operation_index)] = 'refs'
            changed = True
        elif re.search(r'reference images done|driving Flow|Agent clip batch|FAILED at run_agent', line, re.I):
            self.operation_phases[str(self.operation_index)] = 'clips'
            changed = True
        if match and ('project_url:' in line.lower() or re.search(r'\bproject\s*(?:->|:)', line, re.I)):
            self.payload['project'] = 'https://flow.google.com/project/' + match[1]
            self.current_project_url = self.payload['project']
            self.project_account_email = str(active_account_details().get('email') or '').strip()
            self.operation_projects[str(self.operation_index)] = self.payload['project']
            changed = True
        if re.search(r'Download >|Downloading|downloads? finished|upscaled download', line, re.I) and self.phase != 'download':
            self.phase = 'download'
            changed = True
        if changed:
            self.save_progress()
        with lock:
            now = time.time()
            stamp = time.strftime('%H:%M:%S', time.localtime(now))
            # MCP results can contain an entire multiline batch summary. Stamp
            # every physical line, including headings, failure and retry lines.
            entries = line.splitlines() or ['']
            folder = ROOT / 'logs' / 'desktop'
            folder.mkdir(parents=True, exist_ok=True)
            with (folder / (self.id + '.log')).open('a', encoding='utf-8') as stream:
                for entry in entries:
                    timestamped = f'[{stamp}] {entry}'
                    self.sequence += 1
                    self.logs.append(dict(id=self.sequence, text=timestamped, time=now))
                    stream.write(timestamped + '\n')

    def summary(self):
        return dict(id=self.id, action=self.action, lane=self.lane, status=self.status,
                    created=self.created, finished=self.finished, phase=self.phase,
                    operation=self.operation_index+1, auto_retry_count=self.auto_retry_count, repair_pending=self.repair_pending, latest=self.logs[-1]['text'] if self.logs else '')

    def stop(self):
        with lock:
            self.stopped = True
            self._stop_event.set()
            proc, client, repair_proc = self.proc, self.client, self.repair_proc
        if repair_proc:
            stop_repair_process(repair_proc)
        if client:
            client.stop()
        if proc and proc.poll() is None:
            if os.name == 'nt':
                subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'], capture_output=True,
                               creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), timeout=15)
            else:
                proc.terminate()
        self.log('Stop requested. Saved checkpoints are retained.')

    def reference_environment(self):
        env = os.environ.copy()
        if self.payload.get('vidsStandalone'):
            if global_workflow_settings(self.payload.get('_globalWorkflow'))['automationCdp'] == 9323:
                raise RuntimeError('VIDS_ACCOUNT_ACTION_REQUIRED: Set a different Flow port. Port 9323 belongs to Google Vids Standalone.')
            env['VEO_VIDS_ACCOUNT_BROWSER_PORT'] = '9323'
        if self.project_account_email:
            env['VEO_RESUME_ACCOUNT_EMAIL'] = self.project_account_email
        else:
            env.pop('VEO_RESUME_ACCOUNT_EMAIL', None)
        if self.lane=='writer' and self.payload.get('manualResolution'):
            env['VEO_MANUAL_RESOLUTION']=manual_batch_resolution(self.payload)
        else:
            env.pop('VEO_MANUAL_RESOLUTION',None)
        mode = self.payload.get('view', 'agent')
        enabled = self.payload.get('usePresetRefs', reference_library_settings()['modes'].get(mode, True))
        env['VEO_PRESET_REFS'] = '1' if enabled else '0'
        env['VEO_PYTHON'] = editing_python()
        policy=self.payload.get('_globalWorkflow',GLOBAL_WORKFLOW_DEFAULTS)
        env['VEO_ACTIVITY_WAIT_SECONDS']=str(policy['activityCooldownSeconds'])
        env['VEO_ACTIVITY_MAX_ATTEMPTS']=str(policy['activityMaxAttempts'])
        env['VEO_ACTIVITY_COOLDOWN_ENABLED']='1' if policy['activityCooldownEnabled'] else '0'
        env['VEO_ACTIVITY_COOLDOWN_ELAPSED'] = '1' if self.payload.get('_unusualActivityFailures') else '0'
        if self.payload.get('_editingSettings') is not None:
            env['VEO_EDITING_SETTINGS'] = json.dumps(self.payload['_editingSettings'])
        return env

    def refresh_flow_credits(self, *, after_merge=False):
        # Automatic balance reads belong only to a successful finished film.
        # Explicit Accounts -> Refresh credits uses its own allowlisted action.
        if not after_merge or self.stopped or self.lane != 'flow':
            return
        try:
            port = integer(self.payload.get('cdp') or self.payload.get('_globalWorkflow', {}).get('automationCdp', 9222), 1024, 65535, 'Browser port')
            checked = subprocess.run(command('flow_credits.js', '--cdp', port), cwd=ROOT, capture_output=True,
                text=True, encoding='utf-8', errors='replace', timeout=65,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            for line in checked.stdout.splitlines():
                self.log(line)
        except Exception:
            self.log('FLOW CREDITS: refresh unavailable; generation/checkpoints are unaffected.')

    def _run_operations(self):
        # On resume, restore only the originally assigned account. Never choose
        # another account in response to an error or platform restriction.
        if self.action in ('generate_queue','resume_generations','manual_jobs') and (self.payload.get('rotateQueueAccounts') or self.action in ('resume_generations','manual_jobs')) and self.operation_index:
            assigned = next((spec for kind,spec in reversed(self.operations[:self.operation_index])
                if kind == 'cli' and len(spec)>1 and str(spec[1]).endswith('queue_account.js')), None)
            if assigned and not self.stopped:
                checked = subprocess.run(assigned,cwd=ROOT,capture_output=True,text=True,encoding='utf-8',errors='replace',
                    timeout=120,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
                for line in (checked.stdout+checked.stderr).splitlines():self.log(line)
                if checked.returncode:raise RuntimeError('FLOW_REVIEW_REQUIRED: Could not restore the assigned queue account. No alternate account selected.')
        skipped_final_stories = set()
        for index in range(self.operation_index, len(self.operations)):
            import audio_first
            self.operations[index]=audio_first.rebind_package_paths(self.operations[index])
            if self.action == 'generate_queue':
                rebind_missing_full_voiceover(self.operations[index], self.operations[:index],
                    self.operation_projects.get(str(index)) or self.operation_phases.get(str(index)))
            kind, spec = self.operations[index]
            check_credits_after_merge = operation_finishes_video(kind, spec)
            finishes_video = check_credits_after_merge or (kind == 'request' and spec[0] == 'video_editing.py')
            generation_handoff = self.payload.get('generationOnly') and self.action in ('generate','generate_queue') and operation_finishes_generation(kind,spec)
            self.operation_index = index
            self.phase = 'running operation ' + str(index + 1)
            self.save_progress()
            if self.action in ('generate_queue','resume_generations','manual_jobs'):
                story = self._story_for_operation(index)
                if not story and index == 0 and self.action != 'manual_jobs':
                    story = self.current_story
                if story and story != self.current_story:
                    self.current_story = story
                    self.current_project_url = ''
                    self.project_account_email = ''
                if self.action == 'generate_queue' and self.payload.get('queueAudioMode', 'native') == 'native':
                    final = native_queue_final(story)
                    if final:
                        if final not in skipped_final_stories:
                            self.log('STORY QUEUE: final video already saved; skipping generation and finishing for ' + final.name)
                            skipped_final_stories.add(final)
                        continue
                self.log('STORY QUEUE: starting ' + str(story))
                if self.action=='manual_jobs':
                    row=next((r for r in self.payload.get('_manualEntries',[]) if r['story']==story),None)
                    if not row:raise RuntimeError('RECOVERY_REVIEW_REQUIRED: Manual project/story binding is missing.')
                    self.current_project_url=row['project']
                    self.project_account_email=row['gmail']
                if self.action=='resume_generations' and self.current_story:
                    import generation_only
                    handoff=generation_only.load(self.current_story)
                    if not handoff:raise RuntimeError('RECOVERY_REVIEW_REQUIRED: Saved generation-only handoff changed or is missing.')
                    self.current_project_url=handoff['project']
                    self.project_account_email=handoff['account_email']
            if self.stopped:
                break
            if kind == 'request':
                filename, request = spec
                requestfile = ROOT / 'logs' / 'desktop' / (self.id + '.json')
                save_json(requestfile, request)
                python = editing_python(require_whisper=True) if filename in ('video_editing.py','multilingual.py','local_dubbing.py','english_voiceover_repair.py') else sys.executable
                kind, spec = 'cli', ([python, str(ROOT / filename), str(requestfile)] if filename.endswith('.py') else command(filename, requestfile))
            if kind == 'cli':
                self.log('Starting ' + Path(spec[1]).name)
                with lock:
                    if self.stopped:
                        break
                    self.proc = subprocess.Popen(spec, cwd=ROOT, stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace',
                        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), env=self.reference_environment())
                for line in self.proc.stdout:
                    self.log(line.rstrip())
                code = self.proc.wait()
                self.proc = None
                if code and not self.stopped:
                    raise RuntimeError(f'Driver exited with code {code}. See the log above.')
            else:
                name, args = spec
                if name=='batch_pipeline' and self.action=='generate_queue':
                    for file in args.get('stories',[]):
                        saved=Path(file)
                        if saved.parent.parent.name in ('audio_first','full_voiceover') and not saved.is_file():
                            raise RuntimeError('Prepared audio story JSON is missing. Retry will restore audio preparation before Flow.')
                with lock:
                    if self.stopped:
                        break
                    self.client = MCPClient(str(ROOT / 'mcp_server.js'), cwd=str(ROOT), log=self.log, env=self.reference_environment())
                self.client.start()
                if self.stopped:
                    self.client.stop()
                    break
                result = self.client.call_tool(name, args)
                self.log(result['text'])
                self.client.stop()
                self.client = None
                if result['isError'] and not self.stopped:
                    raise RuntimeError('The workflow reported an error. See the log above.')
            if not self.stopped and generation_handoff:
                import generation_only
                source=self._story_for_operation(index) or self.current_story
                settings=dict(self.payload)
                settings['seconds']=read_json(Path(source)).get('scene_seconds',settings.get('seconds',8))
                account=active_account_details()
                if self.project_account_email:account=dict(account,email=self.project_account_email)
                try:
                    generation_only.generated(source,self.current_project_url,account,self.payload.get('view','agent'),settings)
                except (ValueError,OSError) as exc:
                    raise RuntimeError('RECOVERY_REVIEW_REQUIRED: Generation completed but its finishing handoff could not be saved. No next story started. '+str(exc)) from exc
                self.log('GENERATION ONLY: verified generation saved with Gmail and project URL. Download, Join and Editing deferred.')
            if not self.stopped and self.action=='resume_generations' and self.current_story:
                import generation_only
                generation_only.progress(self.current_story,self.phase,complete=check_credits_after_merge)
            if not self.stopped and finishes_video:
                play_success_chime()
            if not self.stopped and check_credits_after_merge:
                from incomplete_resume import complete_incomplete
                source = self._story_for_operation(index) or self.current_story or self.payload.get('story')
                if source:
                    try:
                        if complete_incomplete(source, self.current_project_url):
                            self.log('INCOMPLETE PROJECT: finishing succeeded; removed from the incomplete list. Account/checkpoint history retained.')
                    except (ValueError, OSError) as exc:
                        self.log('Could not archive the incomplete marker: ' + str(exc))
                if self.action == 'manual_jobs':
                    row = next((r for r in self.payload.get('_manualEntries', []) if r['story'] == self.current_story), None)
                    if row and row.get('queueMarker'):
                        marker = Path(row['queueMarker'])
                        if read_json(marker).get('project') == row['project']:
                            marker.unlink(missing_ok=True)
                self.refresh_flow_credits(after_merge=True)

    def run(self):
        requires_vids_operator_action = False
        try:
            if self.action == 'generate_queue':
                on = self.payload.get('rotateQueueAccounts', False)
                self.log('ACCOUNT ALLOCATION: ' + (f"ON; {self.payload.get('videosPerAccount', 2)} videos per account; wraps to first eligible account." if on else 'OFF; using the current account. Videos-per-account value is inactive.'))
            while not self.stopped:
                attempt_start = self.sequence
                try:
                    self._run_operations()
                    self.status = 'stopped' if self.stopped else 'completed'
                    break
                except Exception as exc:
                    self.log(str(exc))
                    recent = '\n'.join(row['text'] for row in self.logs if row['id'] > attempt_start)
                    if self.stopped:
                        self.status = 'stopped'
                        break
                    if 'VIDS_REVISION_DISABLED:' in recent:
                        requires_vids_operator_action = True
                        self.log('Auto Repair skipped. Configure the MCP revision provider in Studio Settings, then use Retry / Continue.')
                        self.status = 'failed'
                        break
                    if re.search(r'VIDS_(ACCOUNT|EXPORT|REFERENCE|SUBMISSION)_ACTION_REQUIRED:', recent):
                        requires_vids_operator_action = True
                        self.log('Google Vids needs an action in Chrome. Auto Repair skipped. Use Retry / Continue when ready.')
                        self.status = 'failed'
                        break
                    if self.action == 'import_script' and re.search(r'IMPORT_VALIDATION_FAILED|READY SCRIPT IMPORT FAILED:.*(?:Unrecognised line|Unknown script field|shot timings|declared duration|no clips|requires Narration)', recent, re.I):
                        self.log('Automatic import retry stopped: this script needs correction. The story/clip/line details are shown above. No video generation was started.')
                        self.status = 'failed'
                        break
                    unusual = bool(re.search(r'unusual\s+activity|UNUSUAL_ACTIVITY', recent, re.I))
                    if unusual:
                        context = f'{self.operation_index}:{self.operation_phases.get(str(self.operation_index), "")}'
                        history = self.payload.setdefault('_unusualActivityFailures', {})
                        history[context] = int(history.get(context, 0)) + 1
                        attempts = history[context]
                        policy=self.payload['_globalWorkflow']
                        limit=policy['activityMaxAttempts']
                        self.log(f'FLOW_UNUSUAL_ACTIVITY: failure {attempts}/{limit}; completed work preserved; no account switching.')
                        if not policy['activityCooldownEnabled'] or attempts >= limit or 'UNUSUAL_ACTIVITY_BLOCKED' in recent:
                            self.log('Unusual-activity retry limit reached. Job stopped for Flow review; no new project or account will be used.')
                            self.status = 'failed'
                            break
                    # A successful duration audit can defer optional display naming.
                    # Its diagnostic marker must not veto a later transient failure.
                    review_recent = blocking_review_log(recent)
                    if (not unusual or re.search(r'policy-blocked|content policy|unresolved scene order|multiple completed video assets', review_recent, re.I)) and re.search(r'FLOW_REVIEW_REQUIRED:|RECOVERY_REVIEW_REQUIRED:', review_recent):
                        self.log('Automatic retry stopped: this step needs review, so reopening the same project cannot resolve it. Completed clips and downloads are preserved.')
                        self.status = 'failed'
                        break
                    if not automatic_retry_allowed(self.action, self.lane):
                        self.status = 'failed'
                        break
                    if self.auto_retry_count >= AUTO_RETRY_LIMIT:
                        self.log(f'Automatic Retry / Continue stopped after {AUTO_RETRY_LIMIT} retries. Completed work and the last checkpoint are preserved; review the latest error before retrying manually.')
                        self.status = 'failed'
                        break
                    # Use the same checkpoint planner as both Retry / Continue
                    # controls. Batch identity and later stories stay intact.
                    record = dict(id=self.id, action=self.action, payload=self.payload,
                                  lane=self.lane, operations=self.operations,
                                  operation_index=self.operation_index,
                                  operation_projects=self.operation_projects,
                                  operation_phases=self.operation_phases,
                                  current_story=self.current_story,
                                  phase=self.phase, status='failed')
                    if self.client:
                        self.client.stop()
                        self.client = None
                    remaining = retry_plan(record)
                    self.operations[self.operation_index:] = remaining
                    self.auto_retry_count += 1
                    mode = 'batch' if self.action == 'generate_queue' else 'single video'
                    step = retry_step_name(recent, self.phase)
                    self.phase = 'waiting to retry ' + step
                    retry_delay = self.payload['_globalWorkflow']['activityCooldownSeconds'] if unusual else AUTO_RETRY_SECONDS
                    self.log(f'Automatic Retry / Continue ({mode}) #{self.auto_retry_count}/{AUTO_RETRY_LIMIT}: {step} failed; resuming the saved step in {retry_delay} seconds. Completed clips and downloads are preserved. Press Stop to cancel.')
                    self.save_progress()
                    if self._stop_event.wait(retry_delay):
                        self.status = 'stopped'
                        break
            if self.stopped:
                self.status = 'stopped'
        except Exception as exc:
            self.log(str(exc))
            self.status = 'stopped' if self.stopped else 'failed'
        finally:
            if self.client:
                self.client.stop()
                self.client = None
            self.finished = time.time()
            self.log({'completed': 'Workflow completed successfully.', 'failed': 'Workflow stopped with an error.', 'stopped': 'Workflow stopped by user.'}.get(self.status, self.status))
            save_json(ROOT / 'logs' / 'desktop' / (self.id + '.result.json'), self.summary())
            self.save_progress()
            play_review_alarm(self.status)
            with lock:
                if self.status == 'failed' and not self.stopped and not requires_vids_operator_action and repair_settings()['enabled']:
                    self.repair_pending = True
                    threading.Thread(target=run_workspace_repair, args=(self,), daemon=True).start()


jobs = {}
repair_active = False
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
RETRY_ACTIONS = {'repair_english_voiceover','render_local_multilingual', 'render_multilingual', 'manual_jobs', 'reverse_video', 'write', 'import_script', 'finalize', 'generate', 'generate_queue', 'resume_generations', 'refs', 'download', 'order', 'join', 'fix_join', 'build', 'export_excel', 'retry_failed'}
RETRY_ACTIONS.update(('google_vids_batch', 'google_vids_resume'))


def repair_settings():
    saved = read_json(ROOT / 'logs' / 'desktop' / 'auto_repair_settings.json')
    if not isinstance(saved, dict):
        saved = {}
    return dict(enabled=saved.get('enabled') is True, model=saved.get('model', ''), provider=saved.get('provider', 'codex'),
                modelsByProvider=saved.get('modelsByProvider', {}))


def stop_repair_process(proc):
    if os.name == 'nt':
        if proc.poll() is None:
            subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'], capture_output=True,
                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), timeout=15)
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def workspace_repair_worker(job, settings):
    with lock:
        if job.stopped:
            return
        proc = job.repair_proc = subprocess.Popen(
            [sys.executable, '-u', str(ROOT / 'workspace_auto_repair.py'), job.id,
             settings['provider'], '--model=' + settings['model']],
            cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding='utf-8', errors='replace', start_new_session=os.name != 'nt',
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    outcome = None
    try:
        with proc.stdout:
            for line in proc.stdout:
                if line.startswith('STUDIO_REPAIR_RESULT '):
                    outcome = json.loads(line.removeprefix('STUDIO_REPAIR_RESULT '))
                else:
                    job.log(line.rstrip())
        if proc.wait() == 0 and not job.stopped:
            return outcome
    finally:
        if proc.poll() is None:
            stop_repair_process(proc)
            proc.wait()
        with lock:
            job.repair_proc = None


def run_workspace_repair(job):
    global repair_active
    acquired = False
    try:
        job.log('Auto Repair queued. It will inspect the failed job when Studio is idle.')
        while not job.stopped:
            with lock:
                settings = repair_settings()
                if not settings['enabled']:
                    job.log('Auto Repair cancelled because it was turned off.')
                    return
                if not repair_active and not any(item.status == 'running' for item in jobs.values()):
                    repair_active = acquired = True
                    break
            job._stop_event.wait(1)
        if not acquired or job.stopped:
            return
        runtime_before = Path(__file__).read_bytes()
        outcome = workspace_repair_worker(job, settings)
        with lock:
            repair_active = acquired = False
            if job.stopped or not isinstance(outcome, dict) or outcome.get('outcome') != 'fixed':
                return
            if Path(__file__).read_bytes() != runtime_before:
                job.log('Auto Repair fixed the issue. Restart Studio before Retry / Continue because its running server code changed.')
                return
        retry_workflow({'view': job.payload.get('view'), 'vidsStandalone': job.payload.get('vidsStandalone'),
                        '_repair_job_id': job.id})
        job.log('Auto Repair: automatically resumed the saved failed step after the verified fix.')
    except Exception as exc:
        if not job.stopped:
            job.log('Auto Repair needs attention: ' + str(getattr(exc, 'detail', exc)))
    finally:
        with lock:
            if acquired:
                repair_active = False
            job.repair_pending = False
        if job.stopped:
            job.log('Auto Repair cancelled. Saved checkpoints are retained.')
        save_json(ROOT / 'logs' / 'desktop' / (job.id + '.result.json'), job.summary())


def ensure_no_workspace_repair():
    if repair_active:
        raise HTTPException(409, 'Auto Repair is working on this workspace. See the failed job log for progress.')


def rebind_missing_full_voiceover(operation, previous, checkpoint):
    kind, spec = operation
    if kind != 'mcp' or spec[0] != 'batch_pipeline' or checkpoint:
        return
    args = spec[1]
    stories = args.get('stories', [])
    if len(stories) != 1 or args.get('project_url') or not args.get('new_project'):
        return
    saved = Path(stories[0])
    if (saved.name != 'full_voiceover_story.json' or saved.parent.parent.name != 'full_voiceover'
            or not saved.is_absolute() or saved.is_file()):
        return
    source_folder = saved.parent.parent.parent.resolve()
    requests = []
    for step_kind, step_spec in previous:
        if step_kind == 'request' and step_spec[0] == 'full_voiceover.py':
            request = step_spec[1]
            if Path(request['story']).resolve().parent == source_folder and request not in requests:
                requests.append(request)
    if len(requests) != 1:
        return

    import full_voiceover
    try:
        plan = full_voiceover.plan_package(requests[0])
        candidate = plan['file']
        story = read_json(candidate)
        if (isinstance(story, dict) and story.get('full_voiceover_first') is True
                and story.get('audio_first') is True
                and story.get('original_story') == str(plan['source'])
                and isinstance(story.get('scenes'), list) and story['scenes']
                and isinstance(story.get('full_voiceover_file'), str)
                and Path(story['full_voiceover_file']).is_file()):
            args['stories'] = [str(candidate)]
    except (OSError, ValueError):
        return


def bind_prepared_output(operations,index,reported):
    kind,spec=operations[index]
    if kind!='request' or spec[0] not in ('full_voiceover.py','audio_first.py'):
        return False
    source=Path(spec[1]['story']).resolve()
    output=Path(reported).resolve()
    family='full_voiceover' if spec[0]=='full_voiceover.py' else 'audio_first'
    data=read_json(output)
    if (not output.is_file() or output.parent.parent!=source.parent/family
            or not data.get('audio_first') or Path(data.get('original_story','')).resolve()!=source
            or not data.get('scenes')):
        raise ValueError('Prepared audio worker reported an invalid story output.')
    changed=False
    for later in range(index+1,len(operations)):
        kind,step=operations[later]
        if kind!='mcp' or step[0]!='batch_pipeline':continue
        paths=step[1].get('stories',[])
        for position,path in enumerate(paths):
            previous=Path(path).resolve()
            if previous.parent.parent==source.parent/family and previous.name.endswith('_story.json'):
                paths[position]=str(output);changed=True
    return changed


def restore_missing_queue_audio(record, remaining):
    payload=record.get('payload',{})
    if record.get('action')!='generate_queue' or payload.get('queueAudioMode') not in ('audio_first','full_voiceover'):
        return remaining
    cursor=record.get('operation_index',0)
    if payload.get('queueAudioMode') == 'full_voiceover':
        previous=record.get('operations',[])[:cursor]
        for offset, operation in enumerate(remaining):
            index=str(cursor+offset)
            rebind_missing_full_voiceover(operation, previous,
                record.get('operation_projects',{}).get(index) or record.get('operation_phases',{}).get(index))
    missing={str(Path(file).resolve()) for kind,spec in remaining
             if kind=='mcp' and spec[0]=='batch_pipeline'
             for file in spec[1].get('stories',[])
             if Path(file).parent.parent.name in ('audio_first','full_voiceover') and not Path(file).is_file()}
    if not missing:
        return remaining
    import audio_first, full_voiceover
    workers={'audio_first.py':audio_first,'full_voiceover.py':full_voiceover}
    def preparations(operations):
        found={}
        for kind,spec in operations:
            if kind=='request' and spec[0] in workers:
                package=str(workers[spec[0]].plan_package(spec[1])['file'].resolve())
                found[package]=(kind,spec)
        return found
    pending=preparations(remaining)
    missing-=pending.keys()
    if not missing:
        return remaining
    candidates=preparations(record.get('operations',[]))
    if missing-candidates.keys():
        # A prior Retry may have saved only the downstream Flow operations.
        # Rebuild the original plan solely to recover its audio requests.
        # Exact planned paths must match before any request can be restored.
        _, rebuilt=plan_action('generate_queue',payload)
        candidates.update(preparations(rebuilt))
    if missing-candidates.keys():
        raise ValueError('Prepared audio story is missing and the saved inputs no longer reproduce its path. Start from the original story with its audio settings; no Flow project was opened.')
    restored=[operation for path,operation in candidates.items() if path in missing]
    for key in ('operation_projects','operation_phases'):
        checkpoints=record.get(key)
        if checkpoints:
            shifted={str(int(index)+len(restored)) if index.isdecimal() and int(index)>=cursor else index:value
                     for index,value in checkpoints.items()}
            checkpoints.clear()
            checkpoints.update(shifted)
    return restored+remaining


def ingredients_retry_project(record, spec, saved_project, retry_inputs):
    if saved_project:
        return project_url(saved_project)
    if '--project-url' in spec:
        return project_url(spec[spec.index('--project-url') + 1], required=True)
    source = next((Path(arg) for arg in spec[2:] if str(arg).endswith('_story.json')), None)
    if source is None:
        return ''
    saved = record.get('current_story')
    if saved and Path(saved).resolve() == source.resolve() and record.get('current_project_url'):
        return project_url(record['current_project_url'])
    last_frame = '--last-frame-ingredients' in spec
    receipt = read_json(source.parent / ('last_frame_resume.json' if last_frame else 'ingredients_resume.json')) or {}
    account = spec[spec.index('--account') + 1] if '--account' in spec else ''
    if receipt.get('story') == source.name and receipt.get('project') and receipt.get('account', '') == account:
        return project_url(receipt['project'], required=True)
    uuid = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
    if last_frame:
        projects = {
            folder.name for folder in (source.parent / 'last_frame_ingredients').glob('*')
            if re.fullmatch(uuid, folder.name, re.I) and read_json(folder / 'checkpoint.json')
        }
    else:
        projects = set()
        for checkpoint in source.parent.glob('omni_extend_*.json'):
            project_id = checkpoint.stem.removeprefix('omni_extend_')
            state = read_json(checkpoint) or {}
            if re.fullmatch(uuid, project_id, re.I) and str(state.get('url', '')).startswith(
                'https://flow.google.com/project/' + project_id + '/'
            ):
                projects.add(project_id)
    if len(projects) == 1:
        return 'https://flow.google.com/project/' + next(iter(projects))
    selected = retry_inputs.get('story')
    if selected and Path(selected).resolve() == source.resolve() and retry_inputs.get('project'):
        entered = project_url(retry_inputs['project'], required=True)
        if projects and entered.rsplit('/', 1)[-1] not in projects:
            raise ValueError('The entered project does not match a last-frame checkpoint for this story.')
        return entered
    return ''


def retry_plan(record, retry_inputs=None):
    if record.get('action') not in RETRY_ACTIONS:
        raise ValueError('This operation cannot be repeated safely. Use its dedicated control.')
    if record.get('status') == 'completed':
        raise ValueError('The last workflow already completed; nothing to retry.')
    operations = record.get('operations', [])
    cursor = record.get('operation_index', 0)
    if not isinstance(cursor, int) or cursor < 0 or cursor >= len(operations):
        raise ValueError('Saved workflow step is unavailable.')
    if record.get('action') in ('google_vids_batch', 'google_vids_resume'):
        return operations[cursor:]
    import audio_first
    remaining = audio_first.rebind_package_paths(json.loads(json.dumps(operations[cursor:])))
    # Joining retries must re-audit manually recovered files before consuming a manifest.
    if remaining and remaining[0][0]=='cli' and len(remaining[0][1])>1 and Path(remaining[0][1][1]).name=='join_clips.js':
        source=record.get('current_story') or record.get('payload',{}).get('story')
        project=record.get('payload',{}).get('project')
        if source and project:
            inputs=dict(record.get('payload',{}),story=source,project=project,view='agent')
            _,preflight=plan_action('download',inputs)
            remaining=list(preflight)+remaining
    if record.get('action')=='manual_jobs':
        assigned=next((spec for kind,spec in reversed(operations[:cursor+1]) if kind=='cli' and len(spec)>1 and Path(spec[1]).name=='queue_account.js'),None)
        if not assigned:raise ValueError('Manual job account binding is missing; no account guessed.')
        if not (remaining[0][0]=='cli' and Path(remaining[0][1][1]).name=='queue_account.js'):
            remaining.insert(0,('cli',assigned))
        return remaining
    if record.get('action')=='resume_generations':
        import generation_only
        source=record.get('current_story') or next((str(arg) for kind,spec in reversed(operations[:cursor+1]) if kind=='cli' for arg in spec if str(arg).endswith('_story.json')), '')
        saved=generation_only.load(source) if source else None
        if not saved:raise ValueError('Saved generation-only story is missing or changed; no account/project guessed.')
        account=generation_only.resolve_account(ROOT,saved)
        port=record.get('payload',{}).get('cdp',9222)
        if not (remaining[0][0]=='cli' and Path(remaining[0][1][1]).name=='queue_account.js'):
            remaining.insert(0,('cli',command('queue_account.js','--label',account['label'],'--cdp',port,'--resume-only')))
        record['payload']=dict(record['payload'],_resumeStory=source)
        return remaining
    missing_batch_retry = retry_missing_agent_batch(record, remaining)
    if missing_batch_retry:
        return missing_batch_retry
    for offset, (kind, spec) in enumerate(remaining):
        project = record.get('operation_projects', {}).get(str(cursor+offset), '') if record.get('action') == 'generate_queue' else record.get('payload', {}).get('project', '')
        reference_failed = record.get('operation_phases', {}).get(str(cursor+offset)) == 'refs'
        if offset == 0 and str(cursor+offset) not in record.get('operation_phases', {}) and re.fullmatch(r'[0-9a-f]{32}', record.get('id', '')):
            logfile = ROOT / 'logs' / 'desktop' / (record['id'] + '.log')
            if logfile.is_file():
                current_log = logfile.read_text(encoding='utf-8', errors='replace').rsplit('STORY QUEUE: starting', 1)[-1]
                reference_failed = bool(re.search(r'FAILED at generate_refs', current_log))
        # Repair old queue requests that ignored the enabled general reference switch.
        # Only the original skipped-preparation request needs correction; once refs
        # were requested, normal phase checkpoints govern subsequent retries.
        if (kind == 'mcp' and record.get('action') == 'generate_queue'
                and spec[1].get('generate') and not spec[1].get('generate_refs')
                and spec[1].get('new_project')
                and record.get('payload', {}).get('genRefs')):
            reference_failed = True
            spec[1]['generate_refs'] = True
        if kind == 'mcp' and spec[1].get('generate') and (project or record.get('action') != 'generate_queue'):
            if len(spec[1].get('stories', [])) != 1 or not project:
                raise ValueError('This pipeline needs its saved single-story project to resume safely; no generation repeated.')
            spec[1].update(project_url=project, new_project=False,
                           start_phase='start' if reference_failed else 'clips',
                           generate_refs=reference_failed, no_upload_refs=True)
        if kind == 'request' and project:
            spec[1]['project'] = project
            spec[1]['newProject'] = False
        elif kind == 'cli' and project and '--new-project' in spec:
            spec.remove('--new-project')
            if '--project-url' not in spec:
                spec += ['--project-url', project]
        ingredients = (kind == 'cli' and len(spec) > 1 and Path(spec[1]).name == 'veo3_flow_new_ui.js'
                       and '--refs-only' not in spec and '--export-only' not in spec)
        if ingredients and record.get('action') == 'generate_queue' and offset:
            continue
        if ingredients:
            project = ingredients_retry_project(record, spec, project, retry_inputs or {})
            if not project:
                raise ValueError('Ingredients could not recover a saved project for this run. No scene was submitted.')
            if '--project-url' not in spec:
                spec += ['--project-url', project]
            else:
                spec[spec.index('--project-url') + 1] = project
            for flag in ('--new-project', '--fresh-project', '--gen-refs'):
                if flag in spec:
                    spec.remove(flag)
            if '--resume-auto' not in spec:
                spec.append('--resume-auto')
    return restore_missing_queue_audio(record,remaining)


@app.post('/api/retry')
def retry_workflow(body: dict):
    view = body.get('view')
    if view not in ('writer', 'agent', 'ingredients', 'omni', 'reverse', 'manual', 'dubbing', 'vids'):
        raise HTTPException(400, 'Choose a workflow tab.')
    if view == 'vids' and body.get('vidsStandalone'):
        view = 'vids_standalone'
    record = read_json(ROOT / 'logs' / 'desktop' / f'last_{view}_job.json')
    if not record:
        # Runs made before retry progress existed still have the original inputs.
        if view == 'vids_standalone':
            raise HTTPException(400, 'No saved standalone Google Vids retry yet.')
        request_lane = view if view in STANDALONE_STATES else 'flow'
        old = read_json(ROOT / 'logs' / 'desktop' / f'last_{request_lane}_request.json')
        if old.get('action') not in RETRY_ACTIONS or (view != 'dubbing' and old.get('payload', {}).get('view') != view):
            raise HTTPException(400, 'No saved retry checkpoint for this tab yet. Start a run first.')
        try:
            lane, operations = plan_action(old['action'], old['payload'])
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        record = dict(**old, lane=lane, operations=operations, operation_index=0,
                      phase='saved driver checkpoint', status='stopped')
    try:
        operations = retry_plan(record, body if view == 'ingredients' and not body.get('_repair_job_id') else None)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    with lock:
        ensure_no_workspace_repair()
        if body.get('_repair_job_id'):
            latest = read_json(ROOT / 'logs' / 'desktop' / f'last_{view}_job.json')
            original = jobs.get(body['_repair_job_id'])
            if (original is None or original.stopped or latest.get('id') != original.id
                    or latest.get('status') != 'failed'):
                raise HTTPException(409, 'The saved job changed or was stopped; automatic repair retry was skipped.')
            attempts = int(record.get('payload', {}).get('_repairRetryCount', 0))
            if attempts >= 3:
                raise HTTPException(409, 'Three repair retries reached. Review the job before continuing manually.')
            record['payload'] = dict(record['payload'], _repairRetryCount=attempts + 1)
        else:
            record['payload'].pop('_repairRetryCount', None)
        if any(j.status == 'running' and j.lane == record['lane'] for j in jobs.values()):
            raise HTTPException(409, 'Stop the current job first, then Retry / Continue.')
        job = Job(record['action'], record['payload'], record['lane'], operations)
        jobs[job.id] = job
        job.log(f"Retry / Continue: resuming {record.get('phase', 'failed step')} with the original inputs. Successful earlier operations are skipped; driver checkpoints preserve completed clips and downloads.")
        threading.Thread(target=job.run, daemon=True).start()
        return job.summary()
app.mount('/assets', StaticFiles(directory=UI), name='assets')


@app.middleware('http')
async def local_only(request: Request, call_next):
    host = request.headers.get('host', '').split(':')[0]
    if host not in ('127.0.0.1', 'localhost', 'testserver'):
        return JSONResponse({'detail': 'Local access only.'}, status_code=403)
    if request.url.path.startswith('/api/'):
        if not secrets.compare_digest(request.headers.get('x-session-token', ''), TOKEN):
            return JSONResponse({'detail': 'Invalid app session.'}, status_code=403)
        origin = request.headers.get('origin')
        if origin and origin != f'{request.url.scheme}://{request.headers.get("host")}':
            return JSONResponse({'detail': 'Foreign origin blocked.'}, status_code=403)
    response = await call_next(request)
    response.headers['Cache-Control'] = 'no-store'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'"
    return response


from video_editing_desktop import install as install_video_editing
install_video_editing(app, TOKEN, save_json)


@app.get('/', response_class=HTMLResponse)
def index():
    return UI.joinpath('index.html').read_text(encoding='utf-8').replace('__SESSION_TOKEN__', TOKEN)


@app.get('/api/bootstrap')
def bootstrap(studio_surface: str = Header(default='studio', alias='X-Studio-Surface')):
    legacy = read_json(ROOT / 'gui_settings.json')
    initial = dict(story=legacy.get('agent_story_json', ''), project=legacy.get('agent_project_url', ''),
                   cdp=legacy.get('agent_cdp_port', 9222), model=legacy.get('video_model', 'Omni 1.2 Flash'),
                   resolution=legacy.get('mcp_video_resolution', '360p'), aspect=legacy.get('aspect_ratio', '9:16'),
                   preset=legacy.get('gen_preset', 'relationship-dialogue'), clips=8, seconds=8,
                   transport=legacy.get('story_transport', 'web'), geminiModel=legacy.get('gemini_model', ''))
    workflow_defaults = {}
    for mode, prefix in [('agent', 'agent'), ('omni', 'omni'), ('ingredients', '')]:
        workflow_defaults[mode] = dict(story=legacy.get(f'{prefix}_story_json' if prefix else 'story_json', ''),
            project=legacy.get(f'{prefix}_project_url' if prefix else 'project_url', ''),
            cdp=legacy.get(f'{prefix}_cdp_port' if prefix else 'cdp_port', 9222))
    return dict(root=str(ROOT), models=MODELS, presets=presets(), defaults=initial, workflowDefaults=workflow_defaults,
                preferences=surface_preferences(studio_surface), favoritePresets=preset_favorites(), hasApiKeys=bool(legacy.get('gemini_api_keys') or legacy.get('gemini_api_key')),
                multilingual=legacy.get('multilingual',{'enabled':False,'languages':[]}),
                referenceLibrary=reference_library_settings(legacy), globalWorkflow=global_workflow_settings(),
                mcpServer=str((ROOT / 'mcp_server.js').resolve()), autoRepair=repair_settings(),
                savedCouple={k: legacy.get(k, '') for k in ('couple_sarah_file', 'couple_sam_file', 'couple_sarah_description', 'couple_sam_description', 'agent_saved_couple', 'ing_saved_couple', 'omni_saved_couple')})


@app.post('/api/mcp/auto-repair')
def set_auto_repair(body: dict):
    from workspace_auto_repair import PROVIDERS, provider_command
    enabled, model = body.get('enabled'), body.get('model', '')
    provider = body.get('provider', 'codex')
    if type(enabled) is not bool or not isinstance(model, str) or not re.fullmatch(r'[a-zA-Z0-9._-]{0,80}', model):
        raise HTTPException(400, 'Choose a valid repair setting and optional model name.')
    if not isinstance(provider, str) or provider not in PROVIDERS:
        raise HTTPException(400, 'Choose an available CLI repair provider.')
    if enabled and not provider_command(provider):
        raise HTTPException(400, f'{PROVIDERS[provider]} was not found. Install its CLI and sign in before enabling Auto Repair.')
    with lock:
        previous = repair_settings()
        models = dict(previous['modelsByProvider'])
        models.setdefault(previous['provider'], previous['model'])
        models[provider] = model
        settings = dict(enabled=enabled, model=model, provider=provider, modelsByProvider=models)
        save_json(ROOT / 'logs' / 'desktop' / 'auto_repair_settings.json', settings)
    return settings


def cli_profiles_file():
    return ROOT / 'logs' / 'desktop' / 'mcp_cli_profiles.json'


@app.post('/api/mcp/profiles')
def update_mcp_profile(body: dict):
    from workspace_auto_repair import CLI_PROFILE_HOME, cli_profile_env
    provider, action, profile = (body.get(k) for k in ('provider', 'action', 'profile'))
    if not isinstance(provider, str) or provider not in CLI_PROFILE_HOME or action not in ('add', 'select', 'remove'):
        raise HTTPException(400, 'Choose a supported provider profile action.')
    with lock:
        ensure_no_workspace_repair()
        config = read_json(cli_profiles_file())
        entry = config.setdefault(provider, {'active':'', 'profiles':[]})
        if action == 'add':
            label = str(body.get('label') or '').strip()
            if not label or len(label) > 80 or any(x['label'].casefold() == label.casefold() for x in entry['profiles']):
                raise HTTPException(400, 'Enter a unique profile label from 1 to 80 characters.')
            profile = uuid.uuid4().hex
            cli_profile_env(ROOT, provider, profile)
            entry['profiles'].append({'id':profile, 'label':label})
            entry['active'] = profile
        elif action == 'select':
            if profile != '' and not any(x['id'] == profile for x in entry['profiles']):
                raise HTTPException(404, 'Account profile not found.')
            entry['active'] = profile
        else:
            if not any(x['id'] == profile for x in entry['profiles']):
                raise HTTPException(404, 'Account profile not found.')
            env = cli_profile_env(ROOT, provider, profile)
            # Move the isolated credential directory out of service without touching the default login.
            source = Path(env[CLI_PROFILE_HOME[provider]])
            archived = source.with_name(source.name + '-disconnected')
            if archived.exists():
                raise HTTPException(409, 'This account profile already has a disconnected directory.')
            source.rename(archived)
            entry['profiles'] = [x for x in entry['profiles'] if x['id'] != profile]
            if entry['active'] == profile:
                entry['active'] = ''
        save_json(cli_profiles_file(), config)
    return entry


@app.post('/api/mcp/providers/setup')
def setup_mcp_provider(body: dict):
    from workspace_auto_repair import PROVIDERS, provider_command, cli_profile_env

    provider = body.get('provider')
    action = body.get('action')
    if not isinstance(provider, str) or provider not in PROVIDERS or action not in ('install', 'login', 'logout'):
        raise HTTPException(400, 'Choose a supported CLI and setup action.')
    if sys.platform != 'win32':
        raise HTTPException(400, 'Use How to install CLIs for manual setup on this computer.')

    prefix = provider_command(provider)
    if action in ('login', 'logout'):
        if action == 'logout' and provider != 'antigravity':
            raise HTTPException(400, 'This sign-out control is for Antigravity.')
        if not prefix:
            raise HTTPException(409, 'The CLI is unavailable. Refresh account status before trying again.')
        args = {'codex': ['login'], 'gemini': [], 'claude': ['auth', 'login'], 'antigravity': [action]}
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        command = '& ' + ' '.join(quote(value) for value in [*prefix, *args[provider]])
    else:
        if prefix:
            raise HTTPException(409, 'The CLI is already installed. Refresh account status to open sign-in.')
        if provider in ('codex', 'gemini') and not shutil.which('npm.cmd'):
            raise HTTPException(400, 'Install Node.js LTS first using the link in How to install CLIs, then restart Studio.')
        command = {
            'codex': 'npm.cmd install -g @openai/codex',
            'gemini': 'npm.cmd install -g @google/gemini-cli',
            'claude': 'irm https://claude.ai/install.ps1 | iex',
            'antigravity': 'irm https://antigravity.google/cli/install.ps1 | iex',
        }[provider]

    script = "$ErrorActionPreference = 'Stop'\n" + command
    encoded = base64.b64encode(script.encode('utf-16-le')).decode('ascii')
    powershell = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    try:
        subprocess.Popen([str(powershell), '-NoLogo', '-NoProfile', '-NoExit', '-EncodedCommand', encoded],
                         cwd=Path.home(), env=cli_profile_env(ROOT, provider) if action == 'login' else None,
                         creationflags=subprocess.CREATE_NEW_CONSOLE)
    except OSError:
        raise HTTPException(500, 'Studio could not open PowerShell. Use the commands in How to install CLIs.') from None
    return {'message': 'Installer opened. When it finishes, restart Studio and choose Open sign-in.'
                       if action == 'install' else 'Sign-out opened in PowerShell. Refresh account status when it finishes.' if action == 'logout'
                       else 'Sign-in opened in PowerShell. Follow the prompts and then refresh account status.'}


@app.get('/api/mcp/providers')
def mcp_providers():
    from workspace_auto_repair import PROVIDERS, provider_command, cli_profile_env
    from mcp_router_provider import public_config
    commands = {'codex': 'codex login', 'gemini': 'gemini', 'claude': 'claude auth login',
                'antigravity': 'agy'}
    providers = []
    profiles = read_json(cli_profiles_file())
    for provider, name in PROVIDERS.items():
        prefix = provider_command(provider)
        status = 'not_checked'
        if prefix and provider in ('codex', 'claude', 'antigravity'):
            args = {'codex':['login', 'status'], 'claude':['auth', 'status'], 'antigravity':['login', '--status']}[provider]
            try:
                result = subprocess.run(prefix + args, cwd=ROOT, stdin=subprocess.DEVNULL,
                                        capture_output=True, text=True, errors='replace', timeout=5, env=cli_profile_env(ROOT, provider),
                                        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                if provider == 'codex':
                    output = result.stdout.lower()
                    if result.returncode == 0 and 'logged in' in output:
                        status = 'signed_in'
                    elif 'not logged in' in output:
                        status = 'signed_out'
                elif provider == 'antigravity':
                    status = {0:'signed_in', 1:'signed_out'}.get(result.returncode, 'not_checked')
                else:
                    logged_in = json.loads(result.stdout).get('loggedIn')
                    if isinstance(logged_in, bool):
                        status = 'signed_in' if logged_in else 'signed_out'
            except (OSError, subprocess.TimeoutExpired, ValueError, AttributeError):
                pass
        providers.append(dict(id=provider, name=name, login=commands[provider],
                              installed=bool(prefix), authStatus=status, profiles=profiles.get(provider)))
    return {'providers': providers, 'router': public_config()}


@app.post('/api/mcp/router/verify')
def verify_mcp_router(body: dict):
    from mcp_router_provider import verify_settings
    try:
        return verify_settings(body)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post('/api/mcp/connect')
def mcp_connect(body: dict):
    """Start the local stdio server and optionally inspect a story or saved job."""
    server = ROOT / 'mcp_server.js'
    if not server.is_file():
        raise HTTPException(500, f'Local MCP server was not found: {server}')
    story_arg = str(body.get('story', '') or '').strip()
    story_path_value = ''
    if story_arg:
        try:
            selected, _ = story_path(story_arg)
            stories_root = (ROOT / 'stories').resolve()
            if not selected.is_relative_to(stories_root):
                raise ValueError('Choose a story from this tool’s Story Library.')
            story_path_value = str(selected)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
    client = MCPClient(str(server), cwd=str(ROOT))
    try:
        client.start()
        catalog = client.request('tools/list', {}, timeout=30).get('tools', [])
        inspection = None
        if story_path_value:
            inspection = client.call_tool('pipeline_status', {'story': story_path_value}, timeout=60)
        elif body.get('diagnose') is True:
            inspection = client.call_tool('diagnose_workspace_job', {}, timeout=60)
        return {'connected': True, 'count': len(catalog), 'tools': catalog, 'inspection': inspection}
    except Exception as exc:
        raise HTTPException(502, f'Could not connect to the local MCP server: {exc}')
    finally:
        client.stop()


@app.post('/api/mcp/workflow-instruction')
def mcp_workflow_instruction(body: dict):
    """Build a copyable external-client request from selected library stories and shared settings."""
    selected_paths = body.get('stories', [])
    if not isinstance(selected_paths, list) or not selected_paths:
        raise HTTPException(400, 'Select one or more saved stories first.')
    resolved = []
    stories_root = (ROOT / 'stories').resolve()
    for item in selected_paths:
        try:
            selected, _ = story_path(item)
            if not selected.is_relative_to(stories_root):
                raise ValueError('Choose stories from this tool’s Story Library.')
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        if selected not in resolved:
            resolved.append(selected)
    generate = body.get('generate') is True
    cfg = global_workflow_settings()
    args = {
        'stories': [str(path) for path in resolved],
        'generate': generate,
        'submit': generate,
        'auto_approve': True,
        'download': True,
        'join': True,
        'new_project': True,
        'generate_refs': True,
        'video_model': cfg['videoModel'],
        'video_resolution': cfg['videoResolution'],
        'download_version': cfg['videoDownloadVersion'],
        'aspect': cfg['videoAspect'],
        'seconds': cfg['videoSeconds'],
        'clip_batch_size': cfg['agentPromptsPerBatch'],
        'cdp': cfg['automationCdp'],
        'watch': 1800,
        'verbose': True,
    }
    instruction = ('Using the veo3-flow MCP, call batch_pipeline with these exact arguments:\n'
                   + json.dumps(args, indent=2, ensure_ascii=False)
                   + '\nUse the saved story text exactly as written. Do not rewrite or regenerate stories.')
    return {'arguments': args, 'instruction': instruction}


def native_queue_final(story_file):
    """Return the title-matched final export for a native queue item, if present."""
    if not story_file:
        return None
    path = Path(story_file)
    if not path.is_file():
        return None
    story = read_json(path)
    if not isinstance(story, dict) or not story.get('title') or not story.get('scenes') or story.get('audio_first'):
        return None
    from story_output import story_video_path
    final = story_video_path(path)
    try:
        return final if final.is_file() and final.stat().st_size > 0 else None
    except OSError:
        return None


def story_completion(path, story, manifest):
    """Classify local completed work without opening Flow or scanning the browser."""
    clips = path.parent / 'clips'
    downloaded = {}
    for item in manifest.get('clips', []):
        file = clips / str(item.get('file', ''))
        if item.get('got') is not False and file.suffix.lower() == '.mp4':
            try:
                metadata = file.stat()
            except OSError:
                continue
            if metadata.st_size > 0:
                downloaded[file] = metadata.st_mtime
    total = len(story.get('scenes', []))
    complete_clips = total > 0 and len(downloaded) == total
    from story_output import safe_story_title
    final = path.parent / (safe_story_title(story.get('title'), path.parent.name or 'video') + '.mp4')
    if story.get('provider') == 'google_vids':
        if final.stem.casefold() == 'google vids timeline':
            final = final.with_stem(final.stem + ' Final')
        if not final.is_file() or final.stat().st_size == 0:
            final = path.parent / 'Google Vids Final.mp4'
        complete_clips = False  # A Google Vids timeline or clip collection is still unfinished.
    elif not final.is_file():  # recognize projects joined by older tool versions
        final = path.parent / 'clips_final.mp4'
    completed_final = final.is_file() and final.stat().st_size > 0
    archived_done = path.is_relative_to(ROOT / 'stories') and any(
        part.casefold() == 'done' for part in path.relative_to(ROOT / 'stories').parts[:-1]
    )
    manual_done = archived_done or read_json(path.parent / 'story_library_status.json').get('already_done') is True
    import generation_only
    handoff=generation_only.load(path)
    pending=bool(handoff and handoff.get('status') in ('generated','finishing'))
    language_pending=False
    if completed_final and story.get('audio_first') and story.get('multilingual',{}).get('enabled'):
        from multilingual import LANGUAGES
        for row in story['multilingual'].get('languages',[]):
            language=LANGUAGES.get(row.get('code'))
            translated=final.with_name(final.stem+' '+str(language)+'.mp4')
            if not language or not translated.is_file() or translated.stat().st_size==0 :language_pending=True
    generated_at = max(
        [float((handoff or {}).get('generated_at') or 0)]
        + ([final.stat().st_mtime] if completed_final else [])
        + list(downloaded.values())
    )
    return dict(generatedAt=generated_at, fullyComplete=bool(completed_final and not pending and not language_pending), downloaded=len(downloaded), done=bool(manual_done or complete_clips or completed_final), manuallyDone=manual_done, generationOnlyPending=pending and not manual_done,
                generationAccount=handoff.get('account_email','') if pending else '',
                completion='Already done · manually marked' if manual_done else 'Generation only · finishing pending' if pending else 'English saved · languages pending' if language_pending else 'Final video saved' if completed_final else 'All clips downloaded' if complete_clips else 'Available')


@app.get('/api/reverse-runs')
def reverse_runs():
    from reverse_video_desktop import list_runs
    return list_runs(ROOT)


@app.post('/api/reverse-channel')
def reverse_channel(payload: dict):
    try:
        result = subprocess.run(command('youtube_channel_source.js'), input=json.dumps(payload),
            cwd=ROOT, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=150,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode:
            raise ValueError(result.stderr.strip() or 'Channel discovery failed.')
        return json.loads(result.stdout)
    except (ValueError, OSError, subprocess.TimeoutExpired) as exc:
        raise HTTPException(400, str(exc))


@app.get('/api/reverse-run')
def reverse_run(id: str):
    from reverse_video_desktop import read_run
    try:
        return read_run(ROOT, id)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post('/api/reverse-save')
def reverse_save(body: dict):
    from reverse_video_desktop import register
    try:
        return register(ROOT, body)
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc))


@app.post('/api/ready-script/preflight')
def ready_script_preflight(payload: dict):
    try:
        if payload.get('writerProvider') == 'google_vids':
            raise ValueError('Import the Google Vids story JSON from the Google Vids writer mode.')
        _, operations = plan_action('import_script', payload)
        request = operations[0][1][1]
        result = subprocess.run(command('import_ready_script.js', '--inspect'), input=json.dumps(request),
            cwd=ROOT, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=90,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode:
            raise ValueError(result.stderr.strip() or 'Import preflight failed.')
        reports = json.loads(result.stdout)
        return dict(reports=reports)
    except (ValueError, TypeError, OSError, subprocess.TimeoutExpired) as exc:
        raise HTTPException(400, str(exc))


@app.get('/api/master-prompts')
def master_prompt_list():
    folder = ROOT / 'Master prompts'
    return [dict(**preset, available=(folder / (preset['id'] + '.txt')).is_file()) for preset in presets()]


@app.get('/api/master-prompt')
def master_prompt(preset: str, kind: str = 'story'):
    allowed = {p['id']: p for p in presets()}
    allowed['video-reverse-engineering'] = dict(name='Video Reverse Engineering (AI Studio)')
    if preset not in allowed:
        raise HTTPException(400, 'Select a known preset.')
    if kind not in ('story', 'channel'):
        raise HTTPException(400, 'Select Story writing or Channel creation.')
    if kind == 'channel':
        from channel_creation_prompt import build
        try:
            text = build(ROOT, preset)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        return dict(id=preset, name=allowed[preset]['name'], kind=kind, text=text)
    folder = (ROOT / 'Master prompts').resolve()
    source = (folder / (preset + '.txt')).resolve()
    if source.parent != folder or not source.is_file():
        raise HTTPException(404, 'No saved master prompt is available for this preset.')
    text=source.read_text(encoding='utf-8-sig')
    if preset!='video-reverse-engineering' and not text.startswith('[BEGIN REQUIRED STORY INTAKE'):
        intake=(ROOT/'story_intake_contract.txt').read_text(encoding='utf-8-sig').strip()
        text=intake+'\n\n'+text
    if preset!='video-reverse-engineering' and 'ENGLISH WRITING PACE — RETAIN THE APPROVED RULE' not in text:
        text+='\n\n'+(ROOT/'full_voiceover_prompt_contract.txt').read_text(encoding='utf-8')
    if preset != 'video-reverse-engineering' and 'GOOGLE VIDS AUTHORING —' not in text:
        provider_rules = (ROOT/'google_vids_authoring.txt').read_text(encoding='utf-8-sig').strip()
        if preset != 'reference-funny-dogs':
            provider_rules = provider_rules.split('\n\nFUNNY DOGS — GOOGLE VIDS ONLY', 1)[0]
        text = ('FIRST REPLY — PROVIDER SELECTION\nAsk which provider to write for: Veo 3 or Google Vids. If unanswered, ask only this and wait. Once answered, continue with the existing pillars, topic selection and languages. For Google Vids ask for clip count and ratio, and apply the Google Vids rules below over conflicting duration and output examples. For Veo 3 proceed with the ordinary ready-import template.\n\n'
                + provider_rules + '\n\n' + text)
    return dict(id=preset, name=allowed[preset]['name'], text=text)


def story_script_languages(story):
    """List script languages stored with this story, independent of global voice settings."""
    names={'en':'English','ru':'Russian','ar':'Arabic','hi':'Hindi','ur':'Urdu','es':'Spanish','fr':'French','de':'German','ja':'Japanese'}
    aliases={name.casefold():code for code,name in names.items()}
    found={'en'}
    declared=story.get('narration_languages') or []
    if isinstance(declared,str):declared=declared.split(',')
    for value in declared:
        code=str(value).strip().lower();code=aliases.get(code,code)
        if code in names:found.add(code)
    for scene in story.get('scenes',[]):
        for field in ('narration_translations','dialogue_translations'):
            for code,value in (scene.get(field) or {}).items():
                code=aliases.get(str(code).casefold(),str(code).lower())
                if code in names and value:found.add(code)
    return [name for code,name in names.items() if code in found]


@app.get('/api/library')
def library():
    result = []
    known=presets()
    ids={p['id'] for p in known}
    aliases={p['name'].strip().casefold():p['id'] for p in known}
    ownership={}
    original_imports={}
    title_groups={}
    stories_root=ROOT/'stories'
    from story_inventory import scan
    paths, incomplete_folders = scan(stories_root)
    for path in paths:
        if any(x in path.relative_to(stories_root).parts[:-1] for x in ('backups', 'clips', 'logs', 'video_editing')):
            continue
        if path.name=='localized_story.json' and {'localized','multilingual','full_voiceover_languages'}.intersection(path.relative_to(stories_root).parts[:-1]):
            continue
        try:
            content = path.read_bytes()
            modified = path.stat().st_mtime
            story = json.loads(content.decode('utf-8-sig'))
        except (OSError, ValueError):
            continue
        if not story.get('scenes'):
            continue
        manifest = read_json(path.parent / 'clips' / 'manifest.json')
        narration_hash=hashlib.sha256(json.dumps([sc.get('external_narration') or sc.get('script_line') or sc.get('dialogue') or '' for sc in story['scenes']],ensure_ascii=False).encode()).hexdigest()
        ownership[str(path)]={'original':str(Path(story['original_story']).resolve()) if story.get('audio_first') and story.get('original_story') else '', 'hash':narration_hash,'modified':modified}
        if not story.get('audio_first'):
            from story_duplicate_check import normalized
            title_key = normalized(story.get('title', ''))
            preset_key = story.get('preset_id') or story.get('preset') or ''
            if title_key and preset_key:
                title_groups.setdefault((story.get('provider', 'veo3'), preset_key, title_key), []).append(str(path))
        if not story.get('audio_first') and (path.parent/'READY_IMPORT_COMPLETE.json').is_file():
            digest=hashlib.sha256(content).hexdigest()
            original_imports.setdefault(digest,[]).append(str(path))
        result.append(dict(path=str(path), title=story.get('title', path.stem), languages=story_script_languages(story), scenes=len(story['scenes']),
                          duration=story.get('duration', 15 + (len(story['scenes']) - 1) * 10) if story.get('provider') == 'google_vids' else len(story['scenes']) * story.get('scene_seconds', 8),
                          provider=story.get('provider', 'veo3'),
                          episodeNumber=story.get('episode_number'), episodeCollection=story.get('episode_collection'),
                          clipSeconds=story.get('scene_seconds', 8),
                          preset=story.get('niche', ''), presetId=story.get('preset_id') if story.get('preset_id') in ids else aliases.get(str(story.get('niche','')).strip().casefold(),story.get('preset_id','')), modified=modified,
                          internalRender=False,
                          **story_completion(path, story, manifest)))
    from incomplete_resume import list_incomplete
    incomplete_paths = {Path(item['story']).resolve() for item in list_incomplete(stories_root, incomplete_folders) if item['story']}
    for row in result:
        status = read_json(Path(row['path']).parent / 'story_library_status.json')
        row['manualJob'] = read_json(Path(row['path']).parent / 'manual_job_queue.txt') or read_json(Path(row['path']).parent / 'manual_job_queue.json') or None
        row['manuallyIncomplete'] = status.get('incomplete') is True
        row['incomplete'] = (row['manuallyIncomplete'] or Path(row['path']).resolve() in incomplete_paths) and not row['manuallyDone']
    by_path={str(Path(row['path']).resolve()):row for row in result}
    redundant=set()
    for child in result:
        meta=ownership[child['path']];parent=by_path.get(meta['original'])
        child_path=Path(child['path'])
        if not parent and meta['original'] and child_path.parent.parent.name in ('audio_first','full_voiceover'):
            # Imported projects can be moved between PCs with their original
            # absolute path still recorded inside the prepared package.
            local=child_path.parent.parent.parent/Path(meta['original']).name
            parent=by_path.get(str(local.resolve()))
        if parent and child['incomplete']:
            parent['incomplete'] = not parent['manuallyDone']
            redundant.add(child['path'])
        if parent and parent['done'] and not child['generationOnlyPending'] and child_path.name=='full_voiceover_story.json':
            parent_folder=Path(parent['path']).parent
            binding=read_json(parent_folder/'clips'/'manifest.json').get('preparedStory')
            if binding and (parent_folder/binding).resolve()==child_path.resolve():
                redundant.add(child['path'])
        if parent and not child['done'] and not child['generationOnlyPending'] and not Path(meta['original']).is_file():
            redundant.add(child['path'])
        if parent and child.get('fullyComplete'):
            if parent['completion']=='Final video saved' and child['modified']>=parent['modified']:
                redundant.add(child['path'])
            original_meta=ownership[parent['path']]
            if child['scenes']==parent['scenes'] and meta['hash']==original_meta['hash'] and child['modified']>=parent['modified']:
                parent['fullyComplete']=True
    for paths in original_imports.values():
        if len(paths)<2:continue
        # Keep separate copies that have usable output or a resumable job.
        rows=[by_path[str(Path(path).resolve())] for path in paths]
        active=[row for row in rows if row['done'] or row['generationOnlyPending'] or row['incomplete'] or row['manualJob']]
        if active:
            redundant.update(row['path'] for row in rows if row not in active)
            continue
        def import_preference(row):
            parts=Path(row['path']).relative_to(stories_root).parts
            expected=str(row['presetId'] or '').replace('-','_')
            return (len(parts)>2 and parts[0]==expected,len(parts)==2,row['modified'])
        keep=max(rows,key=import_preference)
        redundant.update(row['path'] for row in rows if row is not keep)
    for paths in title_groups.values():
        candidates = [by_path[str(Path(p).resolve())] for p in paths if p not in redundant]
        if len(candidates) < 2:
            continue
        keep = max(candidates, key=lambda row: (
            bool(row['incomplete'] or row['manualJob'] or row['generationOnlyPending']),
            row['fullyComplete'], bool(row['generatedAt']), row['modified'],
        ))
        redundant.update(row['path'] for row in candidates if row is not keep)
    return sorted((row for row in result if row['path'] not in redundant),key=lambda row:row['modified'],reverse=True)


@app.post('/api/library/manual-job')
def move_story_to_manual_job(body: dict):
    try:
        source, _ = story_path(body.get('story', ''))
        if not source.is_relative_to((ROOT / 'stories').resolve()):
            raise ValueError('Select a story in the stories folder.')
        marker = source.parent / 'manual_job_queue.txt'
        legacy = source.parent / 'manual_job_queue.json'
        if body.get('remove') is True:
            marker.unlink(missing_ok=True)
            legacy.unlink(missing_ok=True)
            return {}
        import manual_jobs
        project = project_url(body.get('project', ''), required=True)
        row = manual_jobs.entries([dict(story=str(source), project=project, gmail=body.get('gmail'))],
                                  read_json(ROOT/'accounts.json').get('accounts', []), story_path)[0]
        validate_download_project(Path(row['story']), row['project'])
        save_json(marker, dict(row, libraryStory=str(source)))
        legacy.unlink(missing_ok=True)
        return row
    except (ValueError, OSError, TypeError) as exc:
        raise HTTPException(400, str(exc))


@app.post('/api/library/status')
def set_story_library_status(body: dict):
    try:
        source, _ = story_path(body.get('story', ''))
        if not source.is_relative_to((ROOT / 'stories').resolve()):
            raise ValueError('Select a story in the stories folder.')
        manual_incomplete = 'incomplete' in body
        value = body.get('incomplete' if manual_incomplete else 'alreadyDone')
        if not isinstance(value, bool):
            raise ValueError('Story status must be true or false.')
        file = source.parent / 'story_library_status.json'
        status = read_json(file)
        status['incomplete' if manual_incomplete else 'already_done'] = value
        if value:
            status['already_done' if manual_incomplete else 'incomplete'] = False
        save_json(file, dict(status, updated_at=time.time()))
        return {'incomplete' if manual_incomplete else 'alreadyDone': value}
    except (ValueError, TypeError, OSError) as exc:
        raise HTTPException(400, str(exc))


@app.get('/api/story')
def inspect_story(path: str):
    try:
        source, story = story_path(path)
        prompts = []
        for i, scene in enumerate(story['scenes'], 1):
            export = source.parent / 'clip_prompts' / f'clip_{i:03d}.txt'
            prompts.append(dict(number=i, title=scene.get('_scene_title', scene.get('title', f'Scene {i}')),
                                dialogue=scene.get('dialogue', []),
                                prompt=export.read_text(encoding='utf-8-sig') if export.is_file() else scene.get('veo3_prompt', '')))
        seconds = int(story.get('scene_seconds', 8) or 8)
        return dict(path=str(source), title=story.get('title', source.stem), languages=story_script_languages(story), scenes=len(prompts),
                    clipSeconds=seconds, duration=len(prompts) * seconds, prompts=prompts)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post('/api/accounts/reset-day')
def save_credit_reset_day(body: dict):
    label = str(body.get('label', '')).strip()
    raw = body.get('day')
    if raw is None or raw == '':
        day = None
    else:
        if isinstance(raw, bool) or not re.fullmatch(r'[0-9]{1,2}', str(raw)) or not 1 <= int(raw) <= 31:
            raise HTTPException(400, 'Monthly reset day must be a whole number from 1 to 31.')
        day = int(raw)
    with lock:
        data = read_json(ROOT / 'accounts.json')
        account = next((a for a in data.get('accounts', []) if str(a.get('label', '')).lower() == label.lower()), None)
        if not account:
            raise HTTPException(404, 'Saved account not found.')
        account['credits_reset_day'] = day
        save_json(ROOT / 'accounts.json', data)
    return dict(ok=True, day=day)


@app.get('/api/accounts')
def account_list():
    data = read_json(ROOT / 'accounts.json')
    return dict(current=data.get('current', 0), accounts=[{k: a.get(k) for k in ('label', 'email', 'max_clips', 'clips_used', 'clips_month', 'paused', 'flow_credits', 'credits_reset_day')} for a in data.get('accounts', [])])


@app.get('/api/google-vids/account')
def google_vids_account():
    selected = read_json(ROOT / 'logs' / 'desktop' / 'vids_account.json').get('profile')
    accounts = read_json(ROOT / 'accounts.json').get('accounts', [])
    return {'label': next((account['label'] for account in accounts
                           if account.get('profile') == selected and selected), '')}


@app.post('/api/accounts/email')
def save_account_email(body: dict):
    label = str(body.get('label', '')).strip()
    email = str(body.get('email', '')).strip().lower()
    if len(email) > 254 or not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', email):
        raise HTTPException(400, 'Enter the full Google email address, such as name@gmail.com.')
    with lock:
        data = read_json(ROOT / 'accounts.json')
        account = next((a for a in data.get('accounts', []) if str(a.get('label', '')).lower() == label.lower()), None)
        if not account:
            raise HTTPException(404, 'Saved account not found.')
        if str(account.get('email', '')).strip().lower() != email:
            account['email'] = email
            # An old snapshot must not be attributed to a newly entered identity.
            account.pop('flow_credits', None)
            save_json(ROOT / 'accounts.json', data)
    return dict(ok=True, email=email)


def surface_preferences(surface):
    base = read_json(STATE)
    if surface not in STANDALONE_STATES:
        return base
    view = {'writer':'writer', 'dubbing':'audio', 'vids':'vids'}[surface]
    saved = read_json(STANDALONE_STATES[surface])
    saved.setdefault('theme', base.get('theme', 'crimson'))
    saved.setdefault('forms', {view: base.get('forms', {}).get(view, {})})
    saved.setdefault('current', view)
    return saved


def preset_favorites():
    return read_json(PRESET_FAVORITES).get('ids', [])


@app.post('/api/preset-favorites')
def set_preset_favorite(data: dict):
    preset = data.get('preset')
    selected = data.get('selected')
    if not isinstance(selected, bool) or preset not in {item['id'] for item in presets()}:
        raise HTTPException(400, 'Choose a valid preset.')
    with lock:
        ids = set(preset_favorites())
        if selected:
            ids.add(preset)
        else:
            ids.discard(preset)
        result = sorted(ids)
        save_json(PRESET_FAVORITES, {'ids': result})
    return result


@app.post('/api/preferences')
def preferences(data: dict, studio_surface: str = Header(default='studio', alias='X-Studio-Surface')):
    with lock:
        save_json(STANDALONE_STATES.get(studio_surface, STATE), data)
    return {'ok': True}


@app.post('/api/heygen/configure')
def configure_heygen(body: dict):
    import heygen_audio
    heygen_audio.configure(body.get('key'))
    try:
        return {'voices': heygen_audio.voices()}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post('/api/local-dubbing/plan')
def local_dubbing_plan(body: dict):
    try:
        import local_dubbing,multilingual
        multi=multilingual.from_form(body) if 'multilingualEnabled' in body else multilingual.configuration(read_json(ROOT/'gui_settings.json').get('multilingual'))
        planned=local_dubbing.plan(dict(folder=body.get('localDubFolder',''),multilingual=multi,speaker_voices=body.get('localDubSpeakerVoices','{}'),pending_only=body.get('localDubPendingOnly') is True))
        return {'count':len(planned['jobs']),'languages':[r['code'] for r in multi['languages']], 'jobs':[{k:j[k] for k in ('title','video','clean_background','timeline','pending','missing_voices') if k in j} for j in planned['jobs']], 'note':'No video or narration generated. Existing burned-in English text stays in the source visuals.'}
    except (ValueError,OSError,KeyError) as exc:raise HTTPException(400,str(exc))


@app.post('/api/voiceover/configure')
def configure_voiceover(body: dict):
    import voiceover
    try:
        provider=str(body.get('provider',''))
        voiceover.configure(provider,body.get('service_account','') if provider=='google' else body.get('key',''))
        return {'voices':voiceover.voices(provider), **({'service_account':__import__('google_tts').service_account()} if provider=='google' else {})}
    except (ValueError,KeyError,OSError) as exc:
        raise HTTPException(400,str(exc))


@app.post('/api/voiceover/calibrate')
def calibrate_voiceover(body: dict):
    import voice_calibration
    try:
        return voice_calibration.calibrate(str(body.get('provider','')),str(body.get('voice','')),int(body.get('seconds',10)))
    except (ValueError,KeyError,OSError) as exc:
        raise HTTPException(400,str(exc))


@app.post('/api/voiceover/preview')
def preview_voiceover(body: dict):
    import voiceover, uuid
    provider=str(body.get('provider','')); voice=str(body.get('voice','')); text=str(body.get('text','')).strip()
    if provider not in ('google','heygen','elevenlabs','ai33pro') or not voice or not 1<=len(text)<=500:
        raise HTTPException(400,'Choose a provider, voice and 1–500 characters of preview text.')
    folder=voiceover.STORE/'previews';folder.mkdir(parents=True,exist_ok=True)
    target=folder/(uuid.uuid4().hex+('.mp3' if provider=='elevenlabs' else '.wav'))
    try:
        voiceover.synthesize(provider,voice,text,target)
        return {'file':target.name}
    except (ValueError,OSError) as exc:raise HTTPException(400,str(exc))


def voiceover_preview_path(filename):
    import voiceover
    if not re.fullmatch(r'[0-9a-f]{32}\.(?:mp3|wav)',filename):raise ValueError('Invalid preview file.')
    file=voiceover.STORE/'previews'/filename
    if not file.is_file():raise ValueError('Preview audio not found.')
    return file


@app.get('/api/voiceover/audio/{filename}')
def voiceover_preview_audio(filename: str):
    try:file=voiceover_preview_path(filename)
    except ValueError as exc:raise HTTPException(404,str(exc))
    return FileResponse(file,media_type='audio/wav' if file.suffix=='.wav' else 'audio/mpeg')


@app.post('/api/heygen/preview')
def preview_heygen(body: dict):
    import heygen_audio
    try:
        return heygen_audio.preview(body.get('voice'), body.get('text'))
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc))


@app.get('/api/heygen/audio/{filename}')
def heygen_preview_audio(filename: str):
    import heygen_audio
    if not re.fullmatch(r'[0-9a-f]{32}\.(?:mp3|wav)', filename):
        raise HTTPException(400, 'Invalid preview file.')
    file = heygen_audio.STORE / filename
    if not file.is_file():
        raise HTTPException(404, 'Preview audio not found.')
    return FileResponse(file, media_type='audio/wav' if file.suffix=='.wav' else 'audio/mpeg')


_studio_restart_pending = False


@app.post('/api/stories/cleanup')
def cleanup_completed_stories():
    from story_artifact_cleanup import clean_completed_stories

    with lock:
        if repair_active or any(job.status == 'running' for job in jobs.values()):
            raise HTTPException(409, 'Wait for active Studio jobs to finish before cleaning stories.')
        return clean_completed_stories(ROOT / 'stories')


@app.post('/api/studio/update')
def update_studio():
    global _studio_restart_pending
    with lock:
        if repair_active or any(job.status == 'running' for job in jobs.values()):
            raise HTTPException(409, 'Wait for active Studio jobs to finish before updating.')
        if not (ROOT / '.git').exists():
            raise HTTPException(409, 'Studio must be installed as a Git checkout to update here.')

        def git(*args):
            return subprocess.run(
                ['git', *args], cwd=ROOT, capture_output=True, text=True,
                encoding='utf-8', errors='replace', timeout=90,
                env={**os.environ, 'GIT_TERMINAL_PROMPT': '0', 'GCM_INTERACTIVE': 'never'},
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )

        try:
            before = git('rev-parse', '--short', 'HEAD')
            if before.returncode:
                raise HTTPException(409, 'Could not read the current Studio commit.')
            pulled = git('pull', '--ff-only')
            if pulled.returncode:
                detail = (pulled.stderr or pulled.stdout).strip()
                raise HTTPException(409, 'Git pull failed. ' + detail)
            after = git('rev-parse', '--short', 'HEAD')
        except FileNotFoundError:
            raise HTTPException(409, 'Git is unavailable. Install Git and restart Studio.')
        except subprocess.TimeoutExpired:
            raise HTTPException(504, 'Git timed out. Check the connection and try Update again.')
        updated = after.returncode != 0 or before.stdout != after.stdout
        _studio_restart_pending = _studio_restart_pending or updated
        return {'restart_required': _studio_restart_pending,
                'message': ('Update downloaded.' if _studio_restart_pending
                            else 'You already have all updates.')}


@app.post('/api/settings')
def settings(data: dict):
    with lock:
        if any(j.status == 'running' for j in jobs.values()):
            raise HTTPException(409, 'Finish or stop jobs before changing shared settings.')
        legacy = read_json(ROOT / 'gui_settings.json')
        if 'globalWorkflow' in data:
            try:legacy['workflow_globals']=global_workflow_settings(data['globalWorkflow'])
            except ValueError as exc:raise HTTPException(400,str(exc))
        if 'multilingualEnabled' in data:
            import multilingual
            try:legacy['multilingual']=multilingual.from_form(data)
            except ValueError as exc:raise HTTPException(400,str(exc))
        allowed = {'couple_sarah_file', 'couple_sam_file', 'couple_sarah_description', 'couple_sam_description',
                   'agent_saved_couple', 'ing_saved_couple', 'omni_saved_couple', 'preset_reference_library', 'preset_reference_modes'}
        for key in allowed:
            if key in data:
                legacy[key] = data[key]
        if 'referenceFolders' in data:
            folders = data['referenceFolders']
            if not isinstance(folders, dict):
                raise HTTPException(400, 'Invalid preset reference folders.')
            from preset_reference_folders import reference_path
            legacy['preset_reference_library'] = {p['id']: {'folder': str(reference_path(
                ROOT / 'Preset References', p['id'], str(folders.get(p['id'], '')).strip()))} for p in presets()}
        if str(data.get('apiKeys', '')).strip():
            legacy['gemini_api_keys'] = [x.strip() for x in data['apiKeys'].splitlines() if x.strip()]
        save_json(ROOT / 'gui_settings.json', legacy)
    return {'ok': True}


@app.post('/api/jobs')
def start_job(body: dict):
    action, payload = str(body.get('action', '')), body.get('payload', {})
    if not isinstance(payload, dict):
        raise HTTPException(400, 'Invalid job inputs.')
    try:
        payload=global_workflow_payload(payload)
        lane, operations = plan_action(action, payload)
        from story_duplicate_check import check as check_story_duplicates
        duplicates = check_story_duplicates(ROOT, action, payload)
        if duplicates and not payload.get('duplicateOverride'):
            return dict(requiresDuplicateConfirmation=True, duplicates=duplicates)
    except (ValueError, TypeError, OSError) as exc:
        raise HTTPException(400, str(exc))
    with lock:
        ensure_no_workspace_repair()
        if any(j.status == 'running' and j.lane == lane for j in jobs.values()):
            raise HTTPException(409, f'A {lane} job is running. Stop it or wait for completion.')
        if lane != 'vids' and action in ('account_use','account_activate','account_signin','resume_generations','manual_jobs','google_vids_batch','google_vids_resume') and any(j.status == 'running' and j.lane == 'writer' for j in jobs.values()):
            # The legacy browser switch matches the flow-profiles prefix, which
            # also matches AI Studio's profile. Do not close a writing session.
            raise HTTPException(409, 'Finish or stop writing before switching the account browser.')
        if len(jobs) >= 100:
            oldest = next((key for key, value in jobs.items() if value.status != 'running'), None)
            if oldest:
                del jobs[oldest]
        job = Job(action, payload, lane, operations)
        jobs[job.id] = job
        save_json(ROOT / 'logs' / 'desktop' / f'last_{lane}_request.json', dict(action=action, payload=payload))
        threading.Thread(target=job.run, daemon=True).start()
        return job.summary()


@app.get('/api/jobs')
def list_jobs():
    with lock:
        return [j.summary() for j in reversed(list(jobs.values()))]


@app.get('/api/jobs/{job_id}')
def job_status(job_id: str, after: int = 0):
    with lock:
        if job_id not in jobs:
            raise HTTPException(404, 'Job not found.')
        job = jobs[job_id]
        return dict(**job.summary(), logs=[x for x in job.logs if x['id'] > after], cursor=job.sequence)


@app.post('/api/jobs/stop-lane/{lane}')
def stop_lane(lane: str):
    with lock:
        targets = [job for job in jobs.values() if job.lane == lane
                   and (job.status == 'running' or job.repair_pending)]
        for job in targets:
            job.stopped = True
            job._stop_event.set()
    for job in targets:
        job.stop()
    return {'ok': True, 'stopped': len(targets)}


@app.post('/api/jobs/{job_id}/stop')
def stop_job(job_id: str):
    if job_id not in jobs:
        raise HTTPException(404, 'Job not found.')
    jobs[job_id].stop()
    return {'ok': True}


@app.post('/api/jobs/{job_id}/mark-incomplete')
def mark_job_incomplete(job_id: str):
    if job_id not in jobs:
        raise HTTPException(404, 'Job not found.')
    try:
        result = jobs[job_id].mark_incomplete_and_stop()
        return dict(ok=True, **result)
    except ValueError as exc:
        raise HTTPException(409, str(exc))


@app.get('/api/incomplete-projects')
def incomplete_projects():
    from incomplete_resume import list_incomplete
    return {'projects': list_incomplete(ROOT / 'stories')}


@app.post('/api/incomplete-projects/complete')
def manually_complete_incomplete_project(body: dict):
    from incomplete_resume import complete_incomplete, list_incomplete
    try:
        story_file, _ = story_path(body.get('story', ''))
        project = str(body.get('project') or '').rstrip('/')
        with lock:
            rows = list_incomplete(ROOT / 'stories', folders=[story_file.parent])
            if not any(row['story'] and Path(row['story']).resolve() == story_file
                       and str(row['project'] or '').rstrip('/') == project for row in rows):
                raise HTTPException(409, 'This incomplete entry has changed or was already completed. Reopen the list.')
            if not complete_incomplete(story_file, project):
                raise HTTPException(409, 'The saved incomplete entry could not be updated.')
        return {'ok': True}
    except (ValueError, TypeError, OSError) as exc:
        raise HTTPException(400, str(exc))


@app.post('/api/incomplete-projects/resume')
def resume_incomplete_project(body: dict):
    try:
        story_file, _story = story_path(body.get('story', ''))
        project = project_url(body.get('project', ''), required=True)
        state_file = story_file.parent / 'incomplete project.resume.json'
        state = read_json(state_file)
        if state and Path(str(state.get('story', ''))).resolve() != story_file:
            raise ValueError('The saved resume state belongs to a different story. Mark this story incomplete again to refresh it.')
        if state and state.get('project') and project_url(state['project'], required=True) != project:
            raise ValueError('The Flow URL does not match this story’s saved incomplete project.')
        from incomplete_resume import saved_owner, download_and_finish
        owner = saved_owner(story_file, state or {}, read_json(ROOT / 'accounts.json').get('accounts', []), project_url, project)
        if state and state.get('operations') and state.get('action') in RETRY_ACTIONS:
            # Downloads get their own resumable ledger and must never resubmit generated prompts.
            if str(state.get('phase', '')).lower() == 'download':
                payload = dict(state.get('payload') or {}, story=str(story_file), project=project, view='agent')
                lane, operations = download_and_finish(plan_action, payload)
                action = 'download'
            else:
                record = dict(state, status='stopped')
                record['payload'] = dict(record.get('payload') or {}, story=str(story_file), project=project, view='agent')
                operations = retry_plan(record)
                action, lane = record['action'], record.get('lane', 'flow')
                payload = record['payload']
        else:
            # Backward compatible with older incomplete project.txt markers.
            payload = dict(body, story=str(story_file), project=project, view='agent')
            lane, operations = download_and_finish(plan_action, payload)
            action = 'download'
        payload['_incompleteResume'] = True
        port = payload.get('cdp') or global_workflow_settings()['automationCdp']
        operations = [('cli', command('queue_account.js', '--label', owner['label'], '--cdp', port, '--resume-only'))] + list(operations)
    except (ValueError, TypeError, OSError) as exc:
        raise HTTPException(400, str(exc))
    with lock:
        ensure_no_workspace_repair()
        if any(j.status == 'running' and j.lane == lane for j in jobs.values()):
            raise HTTPException(409, f'A {lane} job is already running. Stop it or wait for it to finish.')
        job = Job(action, payload, lane, operations)
        job.current_story, job.current_project_url = str(story_file), project
        job.project_account_email = str(owner['email']).strip()
        job.log(f'Restoring incomplete project account: {owner["label"]}.')
        jobs[job.id] = job
        save_json(ROOT / 'logs' / 'desktop' / 'last_agent_job.json', dict(id=job.id, action=action, payload=payload, lane=lane,
                  operations=operations, operation_index=0, operation_projects={}, operation_phases={}, phase='incomplete resume', status='running', auto_retry_count=0))
        job.log(f'Resuming incomplete project from saved phase: {state.get("phase", "download checkpoint" ) if state else "legacy project download"}.')
        threading.Thread(target=job.run, daemon=True).start()
        return job.summary()


@app.get('/api/jobs/{job_id}/log')
def full_job_log(job_id: str):
    if job_id not in jobs:
        raise HTTPException(404, 'Job not found.')
    path = ROOT / 'logs' / 'desktop' / (job_id + '.log')
    return {'text': path.read_text(encoding='utf-8') if path.is_file() else ''}


class DesktopBridge:
    def __init__(self, base_url=None):
        self._base_url = base_url
        self._window = None
        self._standalone_windows = {}

    def save_voice_preview(self, filename, suggested='voice-preview.wav'):
        import webview, shutil
        source=voiceover_preview_path(str(filename))
        suggested=Path(str(suggested)).name
        result=(self._window or webview.windows[0]).create_file_dialog(webview.FileDialog.SAVE,save_filename=suggested,file_types=('Audio (*.wav;*.mp3)',))
        if not result:return ''
        target=Path(result[0] if isinstance(result,(list,tuple)) else result)
        shutil.copy2(source,target)
        return str(target)

    def choose_ready_script(self):
        import webview
        result=(self._window or webview.windows[0]).create_file_dialog(webview.FileDialog.OPEN,file_types=('Ready scripts (*.txt)',))
        if not result:return None
        file=Path(result[0])
        if file.suffix.lower()!='.txt' or file.stat().st_size>10*1024*1024:raise ValueError('Choose a TXT script smaller than 10 MB.')
        raw=file.read_bytes()
        text=raw.decode('utf-16' if raw[:2] in (b'\xff\xfe',b'\xfe\xff') else 'utf-8-sig')
        return {'text':text,'name':file.name,'folder':str(file.parent)}

    def choose_file(self, kind='story'):
        import webview
        is_folder = kind == 'folder'
        remember_folder = kind in ('folder', 'story')
        directory = ROOT / 'stories'
        if remember_folder:
            saved = read_json(STORY_PICKER_STATE).get('directory')
            if isinstance(saved, str) and saved and Path(saved).is_dir():
                directory = Path(saved)
        options = {'directory': str(directory)}
        if not is_folder:
            options['file_types'] = ('Audio (*.wav;*.mp3)',) if kind == 'audio' else ('Videos (*.mp4;*.mov;*.m4v;*.webm;*.mkv;*.avi)',) if kind == 'video' else ('Images (*.png;*.jpg;*.jpeg;*.webp)',) if kind == 'image' else ('JSON files (*.json)',)
        picker = webview.FileDialog.FOLDER if is_folder else webview.FileDialog.OPEN
        result = (self._window or webview.windows[0]).create_file_dialog(picker, **options)
        if not result:
            return ''
        selected = Path(result[0])
        if remember_folder:
            save_json(STORY_PICKER_STATE, {'directory': str(selected if is_folder else selected.parent)})
        return str(result[0])

    def open_story_folder(self, path):
        source, _ = story_path(path)
        os.startfile(str(source.parent))
        return True

    def restart_after_update(self):
        import webview

        global _studio_restart_pending
        with lock:
            if not _studio_restart_pending:
                return False
            if repair_active or any(job.status == 'running' for job in jobs.values()):
                raise RuntimeError('Wait for active Studio jobs to finish, then press Update again.')
            subprocess.Popen([sys.executable, str(ROOT / 'desktop_app.py')], cwd=ROOT,
                             creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            _studio_restart_pending = False

        for window in reversed(list(webview.windows)):
            window.confirm_close = False
            window.destroy()
        return True

    def open_legacy(self):
        subprocess.Popen([sys.executable, str(ROOT / 'veo3_gui.py')], cwd=ROOT,
                         creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        return True

    def open_story_writer(self):
        return self._open_standalone('writer', 'VEO3 Story Writer')

    def open_google_vids(self):
        return self._open_standalone('vids', 'VEO3 Google Vids')

    def open_dubbing(self):
        return self._open_standalone('dubbing', 'VEO3 Dubbing')

    def _open_standalone(self, surface, title):
        import webview
        if not self._base_url:
            raise RuntimeError('The Studio server URL is not available.')
        existing = self._standalone_windows.get(surface)
        if existing is not None:
            existing.show()
            existing.restore()
            return True
        bridge = DesktopBridge(self._base_url)
        theme = surface_preferences(surface).get('theme', 'crimson')
        background = {'crimson': '#09090b', 'ember': '#0b0806', 'matte': '#e6e7eb', 'lime': '#0f1113'}.get(theme, '#09090b')
        window = webview.create_window(title, f'{self._base_url}/?{surface}=1', js_api=bridge,
            width=1120, height=850, min_size=(980, 620), background_color=background, confirm_close=True)
        bridge._window = window
        self._standalone_windows[surface] = window
        window.events.closed += lambda: self._standalone_windows.pop(surface, None)
        return True


def main():
    import uvicorn
    import webview
    sock = socket.socket()
    sock.bind(('127.0.0.1', 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level='warning', access_log=False))
    thread = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
    thread.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(.05)
    if not server.started:
        raise RuntimeError('The local app server did not start.')
    screen = webview.screens[0]
    width, height = min(1380, screen.width - 40), min(920, screen.height - 80)
    theme = read_json(STATE).get('theme', 'crimson')
    background = {'crimson': '#09090b', 'ember': '#0b0806', 'matte': '#e6e7eb', 'lime': '#0f1113'}.get(theme, '#09090b')
    bridge = DesktopBridge(f'http://127.0.0.1:{port}')
    bridge._window = webview.create_window('VEO3 Studio', bridge._base_url, js_api=bridge,
                          width=width, height=height, min_size=(980, 620), background_color=background, confirm_close=True)
    try:
        webview.start(gui='edgechromium',icon=str(UI/'studio.ico'))
    finally:
        for job in list(jobs.values()):
            if job.status == 'running':
                job.stop()
        server.should_exit = True


if __name__ == '__main__':
    main()
