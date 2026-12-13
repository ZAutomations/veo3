"""VEO3 adapter for the ported VideoAuotmation editing engines."""
from pathlib import Path
import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
PORT = ROOT / 'video_editing_port'
SETTINGS = ROOT / 'video_editing_settings.json'

FRAMELOOM_PRESETS = {
    'frameloom_bold_pop':dict(label='Frameloom · Bold Pop',font_family='Luckiest Guy',font_size=72,animation='highlight',highlight_color='#2BFF5A'),
    'frameloom_karaoke':dict(label='Frameloom · Karaoke Fill',font_family='Lilita One',font_size=72,animation='karaoke',highlight_color='#2BFF5A'),
    'frameloom_one_word':dict(label='Frameloom · One Word Punch',font_family='Anton',font_size=72,animation='one_word',highlight_color='#2BFF5A'),
    'frameloom_highlighter':dict(label='Frameloom · Highlighter Box',font_family='Titan One',font_size=72,animation='highlight',highlight_color='#2BFF5A'),
    'frameloom_smooth_rise':dict(label='Frameloom · Smooth Rise',font_family='Arial',font_size=72,animation='none',highlight_color='#2BFF5A'),
}



def log(message):
    print(f'[{time.strftime("%H:%M:%S")}] {message}', flush=True)


CAPCUT_TRANSITIONS = [('wavy_change','Wavy Change'),('glare_ii','Glare II'),('fuzzy_love_wipe','Fuzzy Love Wipe'),('wave_swirl','Wave Swirl'),('line_spiral','Line Spiral'),('heart_shot','Heart Shot'),('uneven_spread','Uneven Spread'),('ring_wipe','Ring Wipe'),('vibration_amped','Vibration Amped'),('click_to_expand','Click To Expand'),('gel_hole','Gel Hole')]

def schema():
    rows=json.loads((PORT / 'settings_schema.json').read_text(encoding='utf-8'))
    for row in rows:
        if row['key']=='clipper_caption_preset':
            row['choices'] += list(FRAMELOOM_PRESETS)
            if isinstance(row.get('choice_labels'),dict):row['choice_labels'].update({k:v['label'] for k,v in FRAMELOOM_PRESETS.items()})
        elif row['key']=='transition_sfx_enabled':
            row['label']='Transition sound effects'
        elif row['key']=='transition_sfx_volume':
            row['label']='Transition sound volume'
    # Camera pan/swipe is the requested default inter-clip transition. Dissolve
    # remains an independent, opt-in effect.
    rows.append(dict(key='editing_camera_enabled',label='Camera transitions',default=True,page='finishing',group='Camera transitions'))
    for effect,label in CAPCUT_TRANSITIONS:
        rows.append(dict(key='camera_effect_'+effect,label=label+' (local)',default=False,page='finishing',group='Transition selection'))
    rows.append(dict(key='camera_effect_duration',label='Selected transition duration (seconds)',default=1.0,min=.1,max=1.5,step=.05,page='finishing',group='Transition selection'))
    rows.append(dict(key='cleanup_after_edit',label='Clean work files after a verified final export',default=False,page='finishing',group='Storage cleanup'))
    rows.append(dict(key='preset_cta_enabled',label='Append preset CTA video when present',default=True,page='finishing',group='Preset CTA'))
    rows.append(dict(key='full_voiceover_trim_tail',label='Full Voiceover First: trim up to 2 seconds of overflowing speech',default=False,page='finishing',group='Voiceover'))
    rows.append(dict(key='full_voiceover_keep_source_audio',label='Full Voiceover First: keep Veo audio (only for speech-free clips)',default=False,page='finishing',group='Voiceover'))
    rows.append(dict(key='voiceover_background_volume',label='Original SFX / BGM volume (%)',default=52,min=0,max=100,step=5,page='finishing',group='Voiceover'))
    rows.append(dict(key='voiceover_background_floor',label='Background retained during narration (%)',default=75,min=0,max=100,step=5,page='finishing',group='Voiceover'))
    rows.append(dict(key='audio_first_trim_gaps',label='Audio First: trim narration gaps (shortens video)',default=False,page='finishing',group='Voiceover'))
    rows.extend([
        dict(key='custom_bgm_enabled',label='Enable Custom BGM',default=True,page='finishing',group='Custom BGM'),
        dict(key='custom_bgm_source',label='Music source',default='preset',choices=['preset','manual'],page='finishing',group='Custom BGM'),
        dict(key='custom_bgm_file',label='Custom BGM WAV / MP3 / M4A',default='',page='finishing',group='Custom BGM'),
        dict(key='custom_bgm_volume',label='Music volume (%)',default=18,min=0,max=100,step=1,page='finishing',group='Custom BGM'),
        dict(key='custom_bgm_ducking',label='Lower music under foreground audio',default=True,page='finishing',group='Custom BGM'),
    ])
    rows.append(dict(key='editing_speed',label='Final video speed (×)',default=1.0,min=.15,max=2.0,step=.05,page='finishing',group='Final speed'))
    for key,label,default,choices in [
        ('voiceover_mode','Audio source','native',['native','api','local']),
        ('voiceover_provider','API provider','elevenlabs',['elevenlabs','heygen','ai33pro','google']),
        ('voiceover_voice','Voice ID','',None),('voiceover_file','Local voiceover WAV/MP3','',None),
        ('voiceover_timing','Local timing JSON (optional)','',None)]:
        rows.append(dict(key=key,label=label,default=default,choices=choices,page='finishing',group='Voiceover'))
    return rows


def defaults():
    result = {s['key']: s.get('default') for s in schema()}
    result.update(editing_auto_apply=True, editing_transitions_enabled=False,
                  silence_removal_enabled=False, clipper_captions_enabled=False,
                  editing_whisper_model='base', editing_preview_text='A little kindness can change everything.',
                  editing_transition_duration=.3, voiceover_saved_voices={})
    return result


def settings(values=None):
    result = defaults()
    if values is None and SETTINGS.is_file():
        values = json.loads(SETTINGS.read_text(encoding='utf-8-sig'))
    if not isinstance(values or {}, dict):
        raise ValueError('Invalid video editing settings.')
    result.update({k:v for k,v in (values or {}).items() if k in result})
    saved=result['voiceover_saved_voices']
    if not isinstance(saved,dict) or any(k not in ('heygen','elevenlabs','ai33pro','google') or not isinstance(v,str) for k,v in saved.items()):
        raise ValueError('Invalid saved provider voice selections.')
    for spec in schema():
        key, value = spec['key'], result[spec['key']]
        default = spec.get('default')
        if isinstance(default, bool):
            if not isinstance(value, bool): raise ValueError(f'{key} must be enabled or disabled.')
        elif isinstance(default, (int,float)):
            if isinstance(value,bool): raise ValueError(f'Invalid {key}.')
            try: value=float(value)
            except (TypeError,ValueError): raise ValueError(f'Invalid {key}.')
            if not math.isfinite(value) or value < spec.get('min',-1e9) or value > spec.get('max',1e9):
                raise ValueError(f'{key} is outside the supported range.')
            result[key]=value
        elif spec.get('choices') and value not in spec['choices']:
            if key.startswith('transition_sfx_') and value in SFX_CHOICES: continue
            if key == 'clipper_override_font_family' and isinstance(value,str) and len(value)<150: continue
            raise ValueError(f'Choose a supported {spec.get("label",key)}.')
        if key.endswith('_color') and isinstance(value,str) and value and not re.fullmatch(r'#[a-fA-F0-9]{6}',value):
            if key != 'light_leak_color': raise ValueError(f'Invalid colour for {key}.')
    if result['editing_whisper_model'] not in ('tiny','base','small','medium','large-v3'):
        raise ValueError('Choose a supported caption transcription model.')
    if not .1 <= float(result['editing_transition_duration']) <= 1:
        raise ValueError('Transition duration must be between 0.1 and 1 second.')
    return result


SFX_CHOICES=['(default)','(none)','whoosh','swoosh','boom','glitch','chime','click','zap','sparkle',
             'hiss','rumble','shimmer','cinematic_whoosh','bass_drop','riser','impact','vinyl_brake',
             'notification','sub_boom','horn_stab']


def selected_transitions(cfg):
    return any(cfg.get('camera_effect_'+effect) for effect,_ in CAPCUT_TRANSITIONS)

def enabled(cfg):
    return selected_transitions(cfg) or cfg.get('voiceover_mode','native')!='native' or any(cfg.get(k) for k in ('silence_removal_enabled','editing_transitions_enabled','editing_camera_enabled','clipper_captions_enabled')) or abs(float(cfg.get('editing_speed',1))-1)>1e-8


def run(command, cwd=None, timeout=3600):
    proc=subprocess.run([str(x) for x in command], cwd=cwd, capture_output=True, text=True,
                        encoding='utf-8', errors='replace', timeout=timeout,
                        creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    if proc.returncode:
        raise RuntimeError(f'{Path(str(command[0])).name} failed: {proc.stderr[-2500:]}')
    return proc


def probe(path):
    data=json.loads(run(['ffprobe','-v','error','-show_streams','-show_format','-of','json',path],timeout=45).stdout)
    video=next((s for s in data.get('streams',[]) if s.get('codec_type')=='video'),None)
    if not video: raise ValueError('The selected file has no video stream.')
    duration=float(data['format'].get('duration') or video.get('duration') or 0)
    num,den=(video.get('avg_frame_rate') or '25/1').split('/')
    return dict(width=int(video['width']),height=int(video['height']),duration=duration,
                fps=float(num)/max(1,float(den)),audio=any(s.get('codec_type')=='audio' for s in data['streams']))


def media_path(value):
    source=Path(str(value)).expanduser().resolve()
    if not source.is_file() or source.suffix.lower() not in ('.mp4','.mov','.mkv','.webm','.m4v','.avi'):
        raise ValueError('Choose an existing video file.')
    return source


def keep_intervals(duration, silence_starts, silence_ends, padding):
    """Adapted source silence-removal segment planner; handles trailing silence."""
    silence=[]
    ends=iter(silence_ends)
    for start in silence_starts:
        end=next(ends,duration)
        silence.append((max(0,float(start)),min(duration,float(end))))
    cursor=0.;segments=[]
    for start,end in silence:
        keep_end=min(duration,start+padding) if start>.01 else 0.
        if keep_end>cursor+.05: segments.append((cursor,keep_end))
        cursor=duration if end>=duration-.01 else max(cursor,min(duration,end-padding))
    if cursor<duration-.05: segments.append((cursor,duration))
    merged=[]
    for start,end in segments:
        if merged and start-merged[-1][1]<.1: merged[-1]=(merged[-1][0],max(merged[-1][1],end))
        else: merged.append((start,end))
    return merged


def map_time(value, segments):
    return sum(max(0,min(float(value),end)-start) for start,end in segments if value>start)


def original_boundaries(source, report=None):
    report=Path(report) if report else source.parent/'JOINED_CLIP_ORDER.txt'
    if not report.is_file(): return []
    text=report.read_text(encoding='utf-8-sig')
    from story_output import join_report_matches
    if not join_report_matches(source, report, text): return []
    return sorted(set(float(x) for x in re.findall(r'^\d+\s*\|\s*([\d.]+)s\s*\|',text,re.M) if float(x)>0))


def original_end_card_start(source, report=None):
    """Return the source-timeline start of the appended thumbnail, if recorded."""
    report=Path(report) if report else source.parent/'JOINED_CLIP_ORDER.txt'
    if not report.is_file(): return None
    text=report.read_text(encoding='utf-8-sig')
    from story_output import join_report_matches
    if not join_report_matches(source, report, text): return None
    card=re.search(r'^\s*\d+\s*\|\s*([\d.]+)s\s*\|.*\(thumbnail end card\)\s*$',text,re.M|re.I)
    return float(card.group(1)) if card else None


def remove_silence(source, output, cfg, info, protect_from=None, detect_source=None):
    if not info['audio']:
        log('Silence removal skipped: video has no audio stream.')
        shutil.copy2(source,output);return [(0,info['duration'])]
    log(f"Detecting silence: {cfg['silence_threshold']} dB, minimum {cfg['silence_min_duration']}s, padding {cfg['silence_padding']}s.")
    result=run(['ffmpeg','-hide_banner','-i',detect_source or source,'-af',
        f"silencedetect=noise={cfg['silence_threshold']}dB:d={cfg['silence_min_duration']}",'-f','null','-'],timeout=600)
    starts=[float(s) for s in re.findall(r'silence_start:\s+([\d.]+)',result.stderr)]
    ends=[float(s) for s in re.findall(r'silence_end:\s+([\d.]+)',result.stderr)]
    if protect_from is not None and 0 < protect_from < info['duration']:
        # The thumbnail end card has a deliberately silent audio bed. Do not
        # let silence removal interpret that designed ending as dead air.
        clipped=[]; end_index=0
        for start in starts:
            while end_index < len(ends) and ends[end_index] < start: end_index+=1
            if start >= protect_from: continue
            end=ends[end_index] if end_index < len(ends) else info['duration']
            if end_index < len(ends): end_index+=1
            clipped.append((start,min(end,protect_from)))
        starts=[start for start,_ in clipped]
        ends=[end for _,end in clipped]
        log(f"Preserving appended thumbnail end card from {protect_from:.2f}s to the end of the video.")
    if not starts:
        log('No qualifying silence; preserving video.');shutil.copy2(source,output)
        return [(0,info['duration'])]
    segments=keep_intervals(info['duration'],starts,ends,float(cfg['silence_padding']))
    if not segments: raise ValueError('The whole video is below the silence threshold. Adjust the threshold; source was preserved.')
    # Use a shared frame-grid cut plan for audio and video. Time-only trim
    # rounding otherwise accumulates a partial frame at every retained region.
    fps=max(1,info['fps']);aligned=[]
    for start,end in segments:
        start=math.floor(start*fps)/fps;end=min(info['duration'],math.ceil(end*fps)/fps)
        if aligned and start<=aligned[-1][1]:aligned[-1]=(aligned[-1][0],end)
        else:aligned.append((start,end))
    segments=aligned
    from video_editing_port.source_effects import _ffmpeg_cut_concat
    if not _ffmpeg_cut_concat(source,output,segments,'ffmpeg',False,fps=fps):
        raise RuntimeError('The ported silence cut/concat engine could not render the video.')
    log(f"Removed {info['duration']-sum(e-s for s,e in segments):.2f}s; preserved {len(segments)} speech region(s).")
    return segments


# Source TransitionEffects methods, with the original duration and option keys.
TRANSITIONS={
 'transition_fade_in':('apply_fade_transition','in','transition_fade_in_duration','fade_in_duration',{}),
 'transition_fade_out':('apply_fade_transition','out','transition_fade_out_duration','fade_out_duration',{}),
 'transition_zoom_in':('create_zoom_transition','in','transition_zoom_in_duration','duration',{'zoom_in':True}),
 'transition_zoom_out':('create_zoom_transition','out','transition_zoom_out_duration','duration',{'zoom_in':False}),
 'transition_blur_in':('create_blur_transition','in','transition_blur_duration','duration',{'blur_in':True}),
 'transition_blur_out':('create_blur_transition','out','transition_blur_duration','duration',{'blur_in':False}),
 'transition_slide_in':('create_slide_transition','in','transition_slide_duration','duration',{'in_transition':True,'direction':'@transition_slide_direction'}),
 'transition_slide_out':('create_slide_transition','out','transition_slide_duration','duration',{'in_transition':False,'direction':'@transition_slide_direction'}),
 'transition_wipe_in':('create_wipe_transition','in','transition_wipe_duration','duration',{'in_transition':True,'direction':'@transition_wipe_direction'}),
 'transition_wipe_out':('create_wipe_transition','out','transition_wipe_duration','duration',{'in_transition':False,'direction':'@transition_wipe_direction'}),
 'transition_glitch_start':('create_glitch_transition','in','transition_glitch_duration','duration',{'glitch_start':True}),
 'transition_glitch_end':('create_glitch_transition','out','transition_glitch_duration','duration',{'glitch_start':False}),
 'transition_bounce':('create_bounce_transition','in','transition_bounce_duration','duration',{'bounce_start':True}),
 'transition_bounce_mask':('create_bounce_mask_transition','in','transition_bounce_mask_duration','duration',{}),
 'transition_mask':('create_mask_reveal','in','transition_mask_duration','duration',{}),
 'transition_cinematic_bars':('create_cinematic_bars','in','transition_bars_duration','duration',{}),
 'transition_radial_wipe':('create_radial_wipe','in','transition_radial_wipe_duration','duration',{}),
 'transition_color_dissolve':('create_color_dissolve','in','transition_color_dissolve_duration','duration',{}),
 'transition_split_wipe':('create_split_wipe','in','transition_split_wipe_duration','duration',{}),
 'transition_luma_wipe':('create_luma_wipe','in','transition_luma_wipe_duration','duration',{}),
}


def render_transitions(source,output,boundaries,cfg,silence_boundaries=()):
    if not any(cfg.get(key) for key in TRANSITIONS):
        log('Camera transitions enabled but no effect selected: skipping transitions; continuing remaining editing.')
        shutil.copy2(source,output)
        return
    from moviepy import VideoFileClip, concatenate_videoclips, CompositeAudioClip
    from video_editing_port.source_effects import TransitionEffects, _make_sfx_clip, _resolve_sfx_for_transition
    resources=[]
    try:
        clip=VideoFileClip(str(source));resources.append(clip)
        points=[0]+[x for x in boundaries if .05<x<clip.duration-.05]+[clip.duration]
        effects=[k for k in TRANSITIONS if cfg.get(k)]
        if len(points)<3:
            log('No verified clip boundaries: transitions skipped; standalone files need a matching JOINED_CLIP_ORDER.txt.')
            shutil.copy2(source,output);return
        pieces=[];sfx=[]
        for i,(start,end) in enumerate(zip(points,points[1:])):
            part=clip.subclipped(start,end)
            resources.append(part)
            for name in effects:
                method,direction,dur_key,dur_arg,kwargs=TRANSITIONS[name]
                if direction=='in' and i==0 or direction=='out' and i==len(points)-2: continue
                duration=min(float(cfg.get(dur_key,.3)),(end-start)/2)
                boundary=start if direction=='in' else end
                if cfg.get('silence_transition_enabled') and any(abs(boundary-cut)<.02 for cut in silence_boundaries):
                    duration=min(duration,float(cfg['silence_transition_duration']))
                args={k:cfg.get(v[1:]) if isinstance(v,str) and v.startswith('@') else v for k,v in kwargs.items()}
                args[dur_arg]=duration
                if method=='create_zoom_transition':args['zoom_scale']=cfg['transition_zoom_scale']
                if method=='create_blur_transition':args['max_blur']=cfg['transition_blur_amount']
                if method in ('create_mask_reveal','create_bounce_mask_transition'):
                    args.update(shape=cfg['transition_mask_shape'],bg_color=cfg['transition_mask_color'])
                if method=='create_glitch_transition':args['intensity']=cfg['transition_glitch_intensity']
                if method=='create_bounce_transition':args['height']=cfg['transition_bounce_height']
                if method=='create_cinematic_bars':args['bar_height_percent']=cfg['transition_bars_height']
                if method in ('create_radial_wipe','create_color_dissolve','create_split_wipe','create_luma_wipe'):
                    suffix=method.replace('create_','')
                    args['direction']=cfg.get('transition_'+suffix+'_direction','in')
                # Use the original visual method; no overlapping timelines or cut dialogue.
                part=getattr(TransitionEffects,method)(part,**args)
                if cfg.get('transition_sfx_enabled') and float(cfg['transition_sfx_volume'])>0:
                    override=cfg.get('transition_sfx_'+name.removeprefix('transition_'),'(default)')
                    if override=='(none)':continue
                    sname,custom,volume=_resolve_sfx_for_transition(cfg,name,name.removeprefix('transition_'))
                    audio=_make_sfx_clip(sname or 'swoosh',min(.6,duration),start if direction=='in' else max(start,end-duration),44100,float(cfg['transition_sfx_volume']),custom,volume)
                    if audio is None: raise RuntimeError('The selected transition sound could not be rendered.')
                    sfx.append(audio);resources.append(audio)
            pieces.append(part);resources.append(part)
        result=concatenate_videoclips(pieces,method='chain');resources.append(result)
        if sfx:
            mix=CompositeAudioClip(([clip.audio] if clip.audio else [])+sfx).with_duration(clip.duration)
            resources.append(mix);result=result.with_audio(mix);resources.append(result)
        log(f'Applying source camera effects and {len(sfx)} swoosh/SFX event(s) at {len(points)-2} verified boundary/boundaries.')
        result.write_videofile(str(output),codec='libx264',audio_codec='aac',fps=clip.fps,
                               preset='veryfast',threads=2,logger=None)
    finally:
        for item in reversed(resources):
            try:item.close()
            except Exception:pass


def render_camera_transitions(source,output,boundaries,cfg,duration=.65):
    """Apply a directional whip-pan and its matching whoosh/click at each join.

    The former implementation was only a hard-edged horizontal wipe and never
    mixed transition SFX, which made the Camera Transitions card look like a
    basic swipe and sound silent. This keeps the original timeline while
    feathering the moving seam and adding a short camera-shutter-style click.
    """
    import numpy as np
    from moviepy import VideoFileClip, CompositeAudioClip
    from video_editing_port.source_effects import _make_sfx_clip, _resolve_sfx_for_transition
    clip=VideoFileClip(str(source));result=None
    resources=[clip];sfx=[]
    try:
        cuts=sorted(set(float(t) for t in boundaries if .05<float(t)<clip.duration-.05))
        if not cuts:
            log('Camera transitions ON but no verified clip joins: skipped.')
            shutil.copy2(source,output);return
        selected=[key for key,label in CAPCUT_TRANSITIONS if cfg.get('camera_effect_'+key)]
        if selected: duration=float(cfg.get('camera_effect_duration',1))
        spans=[]
        for i,cut in enumerate(cuts):
            previous=cuts[i-1] if i else 0
            following=cuts[i+1] if i+1<len(cuts) else clip.duration
            spans.append((cut,min(duration,(cut-previous)/2,(following-cut)/2),i))
        # Incoming playback is sequential; use a separate decoder for the
        # earlier frames so blending does not seek both ways on every frame.
        outgoing_clip=VideoFileClip(str(source),audio=False)
        resources.append(outgoing_clip)
        def whip_pan(get_frame,t):
            incoming=get_frame(t)
            for cut,length,index in spans:
                if cut<=t<cut+length:
                    linear=(t-cut)/length
                    # Ease-in/ease-out with a faster central camera move.
                    progress=linear*linear*(3-2*linear)
                    width=incoming.shape[1]
                    shift=max(0,min(width,round(width*progress)))
                    outgoing=outgoing_clip.get_frame(max(0,cut-length+(t-cut)))
                    if selected:
                        from local_camera_transitions import transition_frame
                        return transition_frame(outgoing,incoming,progress,selected[index%len(selected)])
                    if not shift:return outgoing
                    if shift>=width:return incoming
                    if index%2:
                        frame=np.concatenate((incoming[:,-shift:],outgoing[:,:width-shift]),axis=1)
                    else:
                        frame=np.concatenate((outgoing[:,shift:],incoming[:,:shift]),axis=1)
                    # Feather a moving band around the seam to suggest a fast
                    # camera pan instead of a crisp, static wipe edge.
                    seam=shift if index%2 else width-shift
                    band=max(2,int(width*.035))
                    left=max(0,min(width-1,seam-band))
                    right=max(left+1,min(width,seam+band))
                    alpha=np.linspace(0,1,right-left,dtype=np.float32)[None,:,None]
                    if index%2:alpha=1-alpha
                    old_strip=outgoing[:,left:right].astype(np.float32)
                    new_strip=incoming[:,left:right].astype(np.float32)
                    strip_width=min(frame.shape[1]-left,old_strip.shape[1],new_strip.shape[1])
                    if strip_width:
                        x0=left;x1=x0+strip_width
                        mix=old_strip[:,:strip_width]*(1-alpha[:,:strip_width])+new_strip[:,:strip_width]*alpha[:,:strip_width]
                        frame[:,x0:x1]=np.clip(mix,0,255).astype(frame.dtype)
                    # Short directional smear at peak pan speed gives the move
                    # camera momentum; it fades away at both ends of the join.
                    smear=round(width*.018*4*linear*(1-linear))
                    if smear>1:
                        left_copy=np.concatenate((frame[:,smear:],np.repeat(frame[:,-1:],smear,axis=1)),axis=1)
                        right_copy=np.concatenate((np.repeat(frame[:,:1],smear,axis=1),frame[:,:-smear]),axis=1)
                        frame=np.clip(frame.astype(np.float32)*.58+left_copy.astype(np.float32)*.23+right_copy.astype(np.float32)*.19,0,255).astype(frame.dtype)
                    return frame
            return incoming
        result=clip.transform(whip_pan)
        if cfg.get('transition_sfx_enabled',True) and float(cfg.get('transition_sfx_volume',.6))>0:
            volume=float(cfg.get('transition_sfx_volume',.6))
            # Every selected local effect shares the established camera SFX pair.
            whoosh_name,custom_file,custom_volume=_resolve_sfx_for_transition(cfg,'transition_slide_in','slide')
            for cut,length,_ in spans:
                whoosh_duration=min(.55,length)
                whoosh=_make_sfx_clip(whoosh_name or 'whoosh',whoosh_duration,
                    max(0,cut-whoosh_duration/2),44100,volume*.8,custom_file,custom_volume)
                click_duration=min(.16,max(.08,length*.24))
                click=_make_sfx_clip('click',click_duration,max(0,cut-click_duration/2),44100,volume*.62)
                if whoosh is None or click is None:
                    raise RuntimeError('Transition swoosh/click audio could not be created; refusing a silently incomplete effect.')
                sfx.extend([whoosh,click]);resources.extend([whoosh,click])
        if sfx:
            tracks=([clip.audio] if clip.audio is not None else [])+sfx
            mixed=CompositeAudioClip(tracks).with_duration(clip.duration)
            resources.append(mixed);result=result.with_audio(mixed);resources.append(result)
        if selected:log('Local transition sequence: '+' -> '.join(selected)+'; repeats across verified joins.')
        log(f'Applying camera transitions at {len(spans)} verified clip join(s); transition SFX: {len(sfx)} event(s) (swoosh + click, two per join when enabled); audio timeline preserved.')
        result.write_videofile(str(output),codec='libx264',audio_codec='aac',fps=clip.fps,preset='veryfast',threads=2,logger=None,
                               temp_audiofile_path=str(Path(output).parent))
    finally:
        for item in reversed(resources):
            try:item.close()
            except Exception:pass


def render_dissolve(source,output,boundaries,duration=.3):
    """Blend the outgoing tail into the incoming clip, keeping the audio clock."""
    import numpy as np
    from moviepy import VideoFileClip
    clip=VideoFileClip(str(source));result=None
    try:
        cuts=sorted(set(float(t) for t in boundaries if .05<float(t)<clip.duration-.05))
        if not cuts:
            log('No verified clip joins: dissolve skipped.')
            shutil.copy2(source,output);return
        spans=[]
        for i,cut in enumerate(cuts):
            previous=cuts[i-1] if i else 0
            following=cuts[i+1] if i+1<len(cuts) else clip.duration
            length=min(duration,(cut-previous)/2,(following-cut)/2)
            spans.append((cut,length))
        def blend(get_frame,t):
            frame=get_frame(t)
            for cut,length in spans:
                if cut<=t<cut+length:
                    weight=(t-cut)/length
                    outgoing=get_frame(max(0,cut-length+(t-cut)))
                    return np.clip(outgoing.astype(float)*(1-weight)+frame.astype(float)*weight,0,255).astype('uint8')
            return frame
        result=clip.transform(blend)
        log(f'Applying dissolve at {len(spans)} verified clip join(s); audio and duration unchanged.')
        result.write_videofile(str(output),codec='libx264',audio_codec='aac',fps=clip.fps,preset='veryfast',threads=2,logger=None)
    finally:
        if result is not None:result.close()
        clip.close()


def crossfade_silence_segments(source,output,segments,cfg):
    """Port of the standalone card's CrossFadeIn/Out + click composition."""
    from moviepy import VideoFileClip,CompositeVideoClip,CompositeAudioClip,vfx
    from video_editing_port.source_effects import _make_sfx_clip
    resources=[]
    try:
        source_clip=VideoFileClip(str(source));resources.append(source_clip)
        lengths=[end-start for start,end in segments]
        overlap=min(float(cfg['silence_crossfade_duration']),min(lengths)/2)
        pieces=[];sounds=[];cursor=0.
        for i,duration in enumerate(lengths):
            part=source_clip.subclipped(cursor,min(source_clip.duration,cursor+duration));cursor+=duration
            resources.append(part)
            effects=[]
            if i:effects.append(vfx.CrossFadeIn(overlap))
            if i<len(lengths)-1:effects.append(vfx.CrossFadeOut(overlap))
            part=part.with_effects(effects).with_start(sum(lengths[:i])-overlap*i)
            resources.append(part);pieces.append(part)
            if i and cfg['transition_sfx_enabled']:
                sound=_make_sfx_clip('click',min(overlap,.3),part.start+overlap/2,44100,float(cfg['transition_sfx_volume']))
                if sound is None:raise RuntimeError('Crossfade click sound could not be generated.')
                resources.append(sound);sounds.append(sound)
        result=CompositeVideoClip(pieces).with_duration(sum(lengths)-overlap*(len(lengths)-1));resources.append(result)
        if sounds:
            mix=CompositeAudioClip(([result.audio] if result.audio else [])+sounds).with_duration(result.duration)
            resources.append(mix);result=result.with_audio(mix);resources.append(result)
        result.write_videofile(str(output),codec='libx264',audio_codec='aac',fps=source_clip.fps,preset='veryfast',threads=2,logger=None)
        log(f'Applied source crossfade + click: {len(lengths)-1} cuts, {overlap:.2f}s overlap.')
        return overlap
    finally:
        for resource in reversed(resources):
            try:resource.close()
            except Exception:pass


def whisper_python():
    """Pick the app environment for caption transcription, including live previews."""
    candidates=[ROOT/'.venv'/'Scripts'/'python.exe',Path(sys.executable)]
    if os.name=='nt':
        try:
            found=subprocess.run(['py','-0p'],capture_output=True,text=True,timeout=10)
            for line in found.stdout.splitlines():
                match=re.search(r'([A-Za-z]:\\.*?python(?:w)?\.exe)\s*$',line,re.I)
                if match:candidates.append(Path(match.group(1)))
        except (OSError,subprocess.SubprocessError):pass
    seen=set()
    for candidate in candidates:
        key=str(candidate).lower()
        if key in seen or not candidate.is_file():continue
        seen.add(key)
        try:
            check=subprocess.run([str(candidate),'-c','import whisper'],capture_output=True,timeout=20)
            if check.returncode==0:return candidate
        except (OSError,subprocess.SubprocessError):continue
    raise RuntimeError('Speech caption preview needs openai-whisper in the Studio Python environment. Run Setup\\INSTALL.bat once, then restart Studio.')


def transcribe(source,folder,cfg,*,cached_only=False):
    fingerprint=hashlib.sha256((str(source.resolve())+str(source.stat().st_size)+str(source.stat().st_mtime_ns)+cfg['editing_whisper_model']+str(cfg['caption_language'])).encode()).hexdigest()[:16]
    target=folder/f'words_{fingerprint}.json'
    if not target.is_file():
        if cached_only:return []
        log('Transcribing final edited speech locally for word-level caption timing...')
        command=[whisper_python(),PORT/'_whisper_word_timestamps.py',source,'--output',target,'--model',cfg['editing_whisper_model']]
        lang={'english':'en','russian':'ru','arabic':'ar','urdu':'ur','japanese':'ja','chinese':'zh','korean':'ko','hindi':'hi','thai':'th','spanish':'es','french':'fr','german':'de'}.get(cfg['caption_language'])
        if lang:command+=['--language',lang]
        run(command,timeout=3600)
    rows=json.loads(target.read_text(encoding='utf-8'))
    words=[]
    for row in rows:
        start=float(row.get('start',row.get('offset',0)))
        end=float(row.get('end',start+float(row.get('duration',0))))
        text=str(row.get('word',row.get('text',''))).strip()
        if end>start and text:words.append(dict(word=text,start=start,end=end))
    return words


def prepared_caption_words(package,work,cfg,segments,overlap,final_info):
    if not package.get('full_voiceover_first') or cfg['voiceover_mode']!='prepared':
        return []
    if not segments or segments[0][0]!=0 or overlap or not final_info.get('audio'):
        return []
    from full_voiceover import timed_sections
    from multilingual import LANGUAGES
    code=package.get('full_voiceover_language','en')
    language='english' if code=='en' else LANGUAGES.get(code,'').lower()
    if not language or cfg['caption_language'] not in ('auto',language):
        return []
    try:
        [mix]=json.loads((work/'voiceover_sync.json').read_text(encoding='utf-8'))
        source=Path(package['full_voiceover_file']).resolve()
        duration=float(package['full_voiceover_seconds'])
        if (Path(mix['audio']).resolve()!=source or mix['audio_start']!=0 or mix['video_start']!=0
                or abs(mix['audio_end']-duration)>.02 or mix['audio_end']>mix['video_end']
                or duration>min(segments[0][1],final_info['duration'])+.02):
            return []
        track=package.get('full_voiceover_tracks',{}).get(code)
        if track and hashlib.sha256(source.read_bytes()).hexdigest()!=track.get('sha256'):
            return []
        lines=(track or {}).get('lines')
        if not lines:
            if code!='en':return []
            original=json.loads(Path(package['original_story']).read_text(encoding='utf-8-sig'))
            lines=[str(scene.get('script_line') or '').strip() for scene in original['scenes']]
        model=cfg['editing_whisper_model']
        models=(model,'small') if model in ('tiny','base') else (model,)
        saved=package['full_voiceover_sections']
        for model in models:
            words=transcribe(source,source.parent,dict(cfg,caption_language=language,editing_whisper_model=model),cached_only=True)
            if not words or any(not 0<=w['start']<w['end']<=duration+.05 for w in words):
                continue
            try:measured=timed_sections(lines,words,duration,language=code)
            except ValueError:continue
            # The cached transcript must reproduce the beat timing accepted at preparation.
            if len(measured)==len(saved) and all(abs(a-x)<=.02 and abs(b-y)<=.02 for (a,b),(x,y) in zip(measured,saved)):
                return words
    except (OSError,ValueError,TypeError,KeyError,AttributeError):
        pass
    return []


def build_captions(words,path,info,cfg):
    from video_editing_port.clipper_captions import get_preset,build_ass_from_settings
    from video_editing_port import caption_fonts
    arabic_text=any(re.search(r'[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff]',str(w['word'])) for w in words)
    if cfg['clipper_caption_preset'] in FRAMELOOM_PRESETS:
        from video_editing_port import frameloom_captions as fc
        name=cfg['clipper_caption_preset'].removeprefix('frameloom_')
        timed=[]
        for word in words:
            start=max(0,float(word['start'])+float(cfg['caption_sync_offset']))
            end=min(info['duration'],float(word['end'])+float(cfg['caption_sync_offset']))
            text=str(word['word'])
            if cfg['caption_text_case']=='Title Case':text=text.title()
            if end>start:timed.append(dict(word=text,start=start,end=end))
        overrides=dict(primary_color=cfg.get('clipper_override_primary_color') or '',
            highlight_color=cfg.get('clipper_override_highlight_color') or '#2BFF5A',
            size_scale=float(cfg['caption_font_size'])/72,words_per_phrase=int(cfg['caption_words_per_line']),
            font_family=cfg.get('clipper_override_font_family') or fc.STYLES[name][1],
            uppercase=cfg['caption_text_case']=='ALL CAPS',y_offset=cfg['caption_y_offset'])
        if arabic_text:overrides['font_family']='Noto Sans Arabic'
        text=fc.build_ass(None,info['width'],info['height'],dict(enabled=True,style=name,color='green',
            position='middle' if cfg['caption_position']=='center' else cfg['caption_position'],size='medium'),
            word_items=timed,overrides=overrides)
        path.write_text(text,encoding='utf-8-sig')
        fonts=path.parent/'fonts';fonts.mkdir(exist_ok=True)
        font=caption_fonts.resolve_font_path(overrides['font_family'])
        if not font:raise ValueError('Caption font unavailable: '+overrides['font_family'])
        shutil.copy2(font,fonts/Path(font).name)
        return timed
    preset=get_preset(cfg['clipper_caption_preset'])
    overrides={'position':cfg['caption_position'],'max_words':int(cfg['caption_words_per_line']),
               'max_lines':{'1-line':1,'2-line':2,'multi-line':3}.get(cfg['caption_layout'],2),
               'font_scale':float(cfg['caption_font_size'])/preset['font_size'],
               'uppercase':cfg['caption_text_case']=='ALL CAPS',
               'karaoke':cfg['clipper_caption_animation']=='karaoke',
               'background_enabled':bool(cfg['clipper_override_bg_enabled'])}
    for source,dest in [('highlight_color','highlight_color'),('primary_color','primary_color'),('stroke_color','outline_color'),('font_family','font_family'),('stroke','outline'),('bold','bold')]:
        value=cfg.get('clipper_override_'+source)
        if value:overrides[dest]=value
    if cfg['clipper_override_bg_enabled']:
        overrides.update(background_enabled=True,background_color=cfg['clipper_override_bg_color'] or '#000000',background_opacity=cfg['clipper_override_bg_opacity'])
    if arabic_text:overrides.update(font_family='Noto Sans Arabic',tracking=0)
    yoff=float(cfg['caption_y_offset'])
    if yoff:overrides.update(pos_x=50,pos_y={'top':8,'center':50,'bottom':92}[cfg['caption_position']]+yoff/info['height']*100)
    timed=[]
    for word in words:
        start=max(0,float(word['start'])+float(cfg['caption_sync_offset']))
        end=min(info['duration'],float(word['end'])+float(cfg['caption_sync_offset']))
        text=word['word'].title() if cfg['caption_text_case']=='Title Case' else word['word']
        if end>start:timed.append(dict(word=text,start=start,end=end))
    build_ass_from_settings(timed,cfg['clipper_caption_preset'],info['width'],info['height'],path,
                            overrides=overrides,animation=cfg['clipper_caption_animation'])
    fonts=path.parent/'fonts';fonts.mkdir(exist_ok=True)
    family=overrides.get('font_family',preset['font_family'])
    font=caption_fonts.resolve_font_path(family)
    if not font:raise ValueError(f'Caption font {family} is unavailable. Select a bundled or installed font.')
    shutil.copy2(font,fonts/Path(font).name)
    return timed


def tempo_filters(speed):
    # Each atempo stage stays within 0.5–2 for pitch-preserving slow motion.
    factors=[];remaining=float(speed)
    while remaining<.5:
        factors.append(.5);remaining/=.5
    factors.append(remaining)
    return ','.join(f'atempo={factor:.10g}' for factor in factors)


def apply_speed(source,output,speed):
    speed=float(speed)
    if not math.isfinite(speed) or not .15<=speed<=2:raise ValueError('Speed must be between 0.15× and 2.00×.')
    info=probe(source);duration=info['duration']/speed
    log(f'Final speed: {speed:.2f}× after all effects; pitch-preserving audio.')
    vf=f'setpts=(PTS-STARTPTS)/{speed:.10g},fps={info["fps"]:.10g},tpad=stop_mode=clone:stop_duration=1,trim=duration={duration:.10g}'
    args=['ffmpeg','-v','error','-y','-i',source,'-map','0:v:0','-vf',vf]
    if info['audio']:
        args+=['-map','0:a:0','-af',f'asetpts=PTS-STARTPTS,{tempo_filters(speed)},apad,atrim=duration={duration:.10g}','-c:a','aac']
    else:args+=['-an']
    args+=['-t',str(duration),'-c:v','libx264','-preset','veryfast','-crf','19','-movflags','+faststart',output]
    run(args)
    result=probe(output)
    if abs(result['duration']-duration)>max(.2,2/max(1,info['fps'])):raise RuntimeError('Speed output duration failed validation.')
    if info['audio'] and not result['audio']:raise RuntimeError('Speed output lost its audio.')


def sync_video_thumbnail(source, final):
    """Ensure the preset image exists, then name its copy exactly as the video."""
    folder=source.parent
    stories=list(folder.glob('*_story.json'))
    local_only=any(json.loads(f.read_text(encoding='utf-8-sig')).get('local_dubbing') for f in stories)
    base=re.sub(r'(?i)\s+raw$','',source.stem)
    if stories and not local_only and not any((folder/(name+ext)).is_file() for name in (base,base+' English','thumbnail_downloaded') for ext in ('.png','.jpg','.jpeg','.webp')):
        subprocess.run(['node',str(ROOT/'ensure_story_thumbnail.js'),str(folder)],check=True,
                       timeout=240,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    candidates=[folder/(final.stem+ext) for ext in ('.png','.jpg','.jpeg','.webp')] if final.stem.startswith(base+' ') else []
    candidates.extend(folder/(base+suffix+ext) for suffix in ('',' English') for ext in ('.png','.jpg','.jpeg','.webp'))
    candidates += [folder/('thumbnail_downloaded'+ext) for ext in ('.png','.jpg','.jpeg','.webp')]
    base=re.sub(r'(?i)\s+raw$','',source.stem)
    candidates += [folder/(base+ext) for ext in ('.png','.jpg','.jpeg','.webp')]
    image=next((p for p in candidates if p.is_file() and p.stat().st_size>2048),None)
    if image:
        named=final.with_suffix(image.suffix.lower())
        if image.resolve()!=named.resolve():shutil.copy2(image,named)
        log(f'Thumbnail: {named}')
        return named
    return None


def publish_story_exports(source,final):
    """Expose Audio First English/localized exports in the normal story folder."""
    from story_output import publish_audio_first_exports
    candidates=list(source.parent.glob('*_story.json'))
    if len(candidates)!=1:return
    files=[final]
    if candidates[0].name!='localized_story.json' and re.search(r'(?i)\s+raw$',source.stem):files.append(source)
    files.extend(final.with_suffix(ext) for ext in ('.jpg','.jpeg','.png','.webp'))
    for file in publish_audio_first_exports(candidates[0],files):log(f'STORY_EXPORT: {file}')


def render_map_camera(source, target, info, boundaries, story_end, scene_count):
    cuts = [0.] + [t for t in boundaries if 0 < t < story_end - .05] + [story_end]
    if len(cuts) - 1 != scene_count:
        raise ValueError('Map Animation New camera pass requires verified scene boundaries matching the story.')
    zooms, offsets = [], []
    for index, (start, end) in enumerate(zip(cuts, cuts[1:])):
        begin = start + min(.8, (end-start)*.15)
        arrive = begin + min(.25, (end-start)*.12)
        leave = min(arrive+1.2, end-.45)
        finish = leave+.4
        if leave <= arrive:
            continue
        zooms.append(f'if(between(it,{begin},{arrive}),0.45*(it-{begin})/({arrive-begin}),'
                     f'if(between(it,{arrive},{leave}),0.45,'
                     f'if(between(it,{leave},{finish}),0.45*({finish}-it)/0.4,0)))')
        direction = 1 if index % 2 == 0 else -1
        offsets.append(f'if(between(it,{leave},{finish}),{direction*.28}*(it-{leave})/0.4,0)')
    if not zooms:
        raise ValueError('Map Animation New scenes are too short for the camera pass.')
    fps = info['fps']
    graph = (f"fps={fps},scale=iw*2:ih*2,zoompan=z='1+{'+'.join(zooms)}':"
             f"x='(iw-iw/zoom)*(0.5+{'+'.join(offsets)})':y='(ih-ih/zoom)*0.5':"
             f"d=1:s={info['width']}x{info['height']}:fps={fps}")
    run(['ffmpeg','-v','error','-y','-filter_threads','1','-i',source,'-vf',graph,
         '-map','0:v:0','-map','0:a?','-c:v','libx264','-preset','veryfast','-crf','19',
         '-c:a','copy',target])
    log(f'Map Animation New: applied local snap-in, hold and directional pullback across {scene_count} scenes.')


def mix_custom_bgm(source, target, music, cfg, duration, story_end, has_audio):
    if story_end <= 0:
        return source
    fade = min(.35, story_end / 2)
    music_filter = (
        f'[1:a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=duration={story_end},'
        f'volume={cfg["custom_bgm_volume"]/100},afade=t=out:st={story_end-fade}:d={fade}'
    )
    if has_audio:
        foreground = '[0:a:0]aresample=48000,aformat=channel_layouts=stereo,apad'
        if cfg['custom_bgm_ducking']:
            filters = (foreground + ',asplit[main][control];' + music_filter + ',asplit[steady][dynamic];'
                       '[steady]volume=0.7[floor];'
                       '[dynamic][control]sidechaincompress=threshold=0.028:ratio=3:attack=20:release=350,volume=0.3[ducked];'
                       '[main][floor][ducked]amix=inputs=3:duration=first:normalize=0')
        else:
            filters = foreground + '[main];' + music_filter + '[bed];[main][bed]amix=inputs=2:duration=first:normalize=0'
    else:
        filters = music_filter + ',apad'
    filters += ',alimiter=limit=0.97:level=0:latency=1[out]'
    run(['ffmpeg','-v','error','-y','-i',source,'-stream_loop','-1','-i',music,
         '-filter_complex',filters,'-map','0:v:0','-map','[out]','-c:v','copy','-c:a','aac',
         '-t',str(duration),'-movflags','+faststart',target])
    log('Custom BGM mixed with foreground audio.' if has_audio else 'Custom BGM added.')
    return target


def resolve_custom_bgm(cfg, preset, root):
    if not cfg['custom_bgm_enabled']:
        return None
    if cfg['custom_bgm_source'] == 'manual':
        value = cfg['custom_bgm_file']
        if not value:
            return None
        file = Path(value).expanduser().resolve()
        if not file.is_file() or file.suffix.lower() not in ('.wav', '.mp3', '.m4a'):
            raise ValueError('Choose an existing WAV, MP3 or M4A for Custom BGM.')
        return file

    if not re.fullmatch(r'[a-z0-9][a-z0-9-]*', preset or ''):
        return None
    from preset_reference_folders import asset_names
    library = (Path(root) / 'Preset References').resolve()
    for candidate in asset_names(library, preset, 'BGM', ('.wav', '.mp3', '.m4a')):
        folder, file = candidate.parent.resolve(), candidate.resolve()
        if not folder.is_relative_to(library) or not file.is_relative_to(folder):
            raise ValueError('Preset BGM path is outside its reference folder.')
        if file.is_file():
            return file
    return None


def edit(source,values=None,report=None,output=None,story_file=None):
    source=media_path(source);cfg=settings(values);info=probe(source)
    package={}
    from story_output import prepared_story_for_media
    binding=Path(story_file).resolve() if story_file else prepared_story_for_media(source)
    candidates=[binding] if binding else list(source.parent.glob('*_story.json'))
    if not candidates and not binding:
        root=next((parent.parent for parent in source.parents if parent.name=='last_frame_ingredients'),None)
        if root:
            candidates=list(root.glob('*_story.json'))
    if len(candidates)==1:
        package=json.loads(candidates[0].read_text(encoding='utf-8-sig'))
        if package.get('audio_first'):
            cfg['voiceover_mode']='prepared'
            cfg['_audio_first_story']=str(candidates[0])
            if package.get('local_dubbing',{}).get('keep_background_gain'):cfg['_background_gain']=1.0
            if package.get('full_voiceover_first'):
                cfg['audio_first_trim_gaps']=False
                cfg['silence_crossfade_enabled']=False
                cfg['editing_speed']=1.0
                log('Full Voiceover First: continuous narration at 1.00x; speech gaps and narration pace preserved.')
    import preset_cta
    cta=preset_cta.find(source,ROOT) if cfg['preset_cta_enabled'] else None
    map_camera = package.get('preset_id') == 'map-animation-new'
    preset_id = package.get('preset_id') or package.get('preset')
    fantasy_score = preset_id == 'reference-emotional-fantasy-drama'
    if fantasy_score:
        cfg["_fantasy_clip_sfx_gain"] = 0.5
        cfg["custom_bgm_ducking"] = False
        cfg.update(voiceover_mode='native', clipper_captions_enabled=False,
                   silence_removal_enabled=False)
        cfg.pop('_audio_first_story', None)
        music = resolve_custom_bgm(
            {**cfg, 'custom_bgm_enabled': True, 'custom_bgm_source': 'preset'}, preset_id, ROOT
        ) or ROOT / 'assets' / 'emotional_fantasy_score.mp3'
    else:
        music = resolve_custom_bgm(cfg, preset_id, ROOT)
    if music:
        log(f'Custom BGM selected: {music.name}')
    elif cfg['custom_bgm_enabled'] and cfg['custom_bgm_source'] == 'preset':
        log('No matching preset BGM found; continuing without added music.')
    if not map_camera and not enabled(cfg) and not cta and not music:log('All editing features are disabled; original video retained.');return source
    if cfg['clipper_captions_enabled'] and not info['audio'] and cfg['voiceover_mode']=='native':raise ValueError('Captions require an audio stream; disable captions for this silent video.')
    if output:
        final=Path(output).resolve()
    else:
        if re.search(r'(?i)\s+raw$',source.stem):
            base=re.sub(r'(?i)\s+raw$','',source.stem).rstrip()
            final=source.with_name(base+'.mp4')
        else:
            base=re.sub(r'(?i)(?:_final|_joined|_concat|_partial)$','',source.stem)
            final=source.with_name(base+'_edited.mp4')
    if final==source:raise ValueError('Edited output must be a different file from the original.')
    folder=source.parent/'video_editing';folder.mkdir(exist_ok=True)
    import voiceover
    music_stamp = (str(music),music.stat().st_size,music.stat().st_mtime_ns) if music else None
    signature=hashlib.sha256(('preset_cta_finishing_v1'+('map_camera_v1' if map_camera else '')+('arabic_shaping_v1' if cfg.get('clipper_captions_enabled') else '')+str(source)+str(source.stat().st_size)+str(source.stat().st_mtime_ns)+json.dumps(cfg,sort_keys=True)+json.dumps(voiceover.signature(cfg,source,report))+json.dumps(preset_cta.signature(cta))+json.dumps(music_stamp)+('custom_bgm_floor_v1' if music else '')).encode()).hexdigest()
    receipt=folder/'last_edit.json'
    if receipt.is_file():
        saved=json.loads(receipt.read_text(encoding='utf-8'))
        if cfg.get('silence_skip_done',True) and saved.get('signature')==signature and saved.get('output')==str(final) and final.is_file():
            probe(final);sync_video_thumbnail(source,final);publish_story_exports(source,final);log(f'Existing edited output already matches these settings: {final}');return final
    work=folder/signature[:16];work.mkdir(exist_ok=True)
    current=source;segments=[(0,info['duration'])]
    boundaries=original_boundaries(source,report)
    report_path=Path(report) if report else source.parent/'JOINED_CLIP_ORDER.txt'
    if cfg['editing_camera_enabled'] or selected_transitions(cfg):
        if report_path.is_file():
            report_text=report_path.read_text(encoding='utf-8-sig')
            reported_rows=len(re.findall(r'^\d+\s*\|\s*[\d.]+s\s*\|',report_text,re.M))
            expected_boundaries=max(0,reported_rows-1)
            if reported_rows>1 and len(boundaries)!=expected_boundaries:
                raise ValueError(f'Camera transitions are enabled, but only {len(boundaries)} of {expected_boundaries} joined boundaries were verified. The edited output was not produced; check that the report belongs to this combined video.')
            log(f'Camera transition audit: {len(boundaries)} verified boundary/boundaries from {reported_rows} joined item(s).')
        else:
            log('Camera transition audit: no JOINED_CLIP_ORDER.txt found; standalone video has no verified clip joins.')
    end_card_start=original_end_card_start(source,report)
    aligned_speech_end=None
    if package.get('full_voiceover_visual_sections'):
        from full_voiceover import retime_visuals
        current=work/'aligned_visuals.mp4'
        boundaries,end_card_start=retime_visuals(source,current,info,boundaries,end_card_start,package)
        info=probe(current)
        aligned_speech_end=end_card_start if end_card_start is not None else info['duration']
        segments=[(0,info['duration'])]
    if map_camera:
        target = work/'map_camera.mp4'
        render_map_camera(current,target,info,boundaries,end_card_start or info['duration'],len(package.get('scenes', [])))
        current = target
    if cfg['voiceover_mode']!='native':
        current=voiceover.replace_audio(current,work/'voiceover.mp4',cfg,work,report,aligned_speech_end=aligned_speech_end)
        log('External narration applied; any enabled silence cuts will move video and audio together.')
    if cfg.get('_audio_first_story'):
        prepared=json.loads(Path(cfg['_audio_first_story']).read_text(encoding='utf-8-sig'))
        if prepared.get('full_voiceover_first') and aligned_speech_end is None:
            speech_end=float(prepared['full_voiceover_seconds'])+.30
            visual_end=end_card_start if end_card_start is not None else info['duration']
            if speech_end<visual_end-.05:
                segments=[(0.,speech_end)]
                if end_card_start is not None:segments.append((end_card_start,info['duration']))
                graph=[]
                for i,(a,b) in enumerate(segments):
                    graph.extend([f'[0:v]trim=start={a}:end={b},setpts=PTS-STARTPTS[v{i}]',f'[0:a]atrim=start={a}:end={b},asetpts=PTS-STARTPTS[a{i}]'])
                graph.append(''.join(f'[v{i}][a{i}]' for i in range(len(segments)))+f'concat=n={len(segments)}:v=1:a=1[v][a]')
                target=work/'full_voiceover_tail.mp4'
                run(['ffmpeg','-v','error','-y','-i',current,'-filter_complex',';'.join(graph),'-map','[v]','-map','[a]','-c:v','libx264','-preset','veryfast','-crf','19','-c:a','aac',target])
                current=target
                log('Full Voiceover First: excess visual tail removed after speech; thumbnail preserved, narration unchanged.')
    if end_card_start is not None:
        log(f'Thumbnail end card detected at {end_card_start:.2f}s; its full duration is protected during editing.')
    log(f'Dissolve: {"ON" if cfg["editing_transitions_enabled"] else "OFF"}; {len(boundaries)} verified clip join(s).')
    log(f'Camera transitions: {"ON" if cfg["editing_camera_enabled"] else "OFF"}.')
    if selected_transitions(cfg):log('Selected local transition effects: ON (independent of the Camera transitions switch).')
    if cfg['silence_removal_enabled'] and (cfg['voiceover_mode']=='native' or (cfg['voiceover_mode']=='prepared' and cfg['audio_first_trim_gaps'])):
        detection=work/'narration_timeline.wav' if cfg['voiceover_mode']=='prepared' else None
        mixed=current;current=work/'silence_removed.mp4'
        segments=remove_silence(mixed,current,cfg,probe(mixed),protect_from=end_card_start,detect_source=detection)
    elif cfg['silence_removal_enabled'] and cfg['voiceover_mode']=='prepared':
        log('Audio First scene timing preserved: narration gap trimming is OFF; original scene lengths retained.')
    elif cfg['silence_removal_enabled']:
        log('Silence removal skipped for external replacement mode; use Audio First for narration-based synchronized cuts.')
    mapped=sorted(set(map_time(t,segments) for t in boundaries))
    cut_times=[sum(e-s for s,e in segments[:i]) for i in range(1,len(segments))]
    if cfg['silence_transition_enabled']:
        mapped=sorted(set(mapped+cut_times))
    overlap=0.
    if cfg['silence_crossfade_enabled'] and len(segments)>1:
        target=work/'crossfaded.mp4';overlap=crossfade_silence_segments(current,target,segments,cfg);current=target
        mapped=sorted(set(max(0,value-overlap*sum(cut<=value for cut in cut_times)) for value in mapped))
    silence_mapped=[max(0,cut-overlap*(i+1)) for i,cut in enumerate(cut_times)]
    if fantasy_score and probe(current)['audio']:
        reduced=work/'clip_sfx_half.mp4'
        run(['ffmpeg','-v','error','-y','-i',current,'-map','0:v:0','-map','0:a:0',
             '-c:v','copy','-af',f"volume={cfg['_fantasy_clip_sfx_gain']}",'-c:a','aac',reduced])
        current=reduced
        log('Native clip SFX and ambience set to 50% before adding transitions and preset music.')
    if cfg['editing_camera_enabled'] or selected_transitions(cfg):
        target=work/'camera_transitions.mp4';render_camera_transitions(current,target,mapped,cfg);current=target
    if cfg['editing_transitions_enabled']:
        target=work/'transitions.mp4';render_dissolve(current,target,mapped,float(cfg['editing_transition_duration']));current=target
    if cfg['clipper_captions_enabled']:
        final_info=probe(current)
        words=prepared_caption_words(package,work,cfg,segments,overlap,final_info)
        if words:log('Captions: reusing verified Full Voiceover First word timestamps at the original speech timing.')
        else:words=transcribe(current,work,cfg)
        if not words:raise ValueError('No spoken words detected. Disable captions or choose a different transcription language/model.')
        ass=work/'captions.ass';build_captions(words,ass,final_info,cfg)
        target=work/'captioned.mp4'
        log('Burning captions (ASS) with the selected preset/font/animation engine...')
        run(['ffmpeg','-v','error','-y','-i',current,'-vf','ass=captions.ass:fontsdir=fonts:shaping=complex',
             '-c:v','libx264','-preset','veryfast','-crf','19','-c:a','copy','-movflags','+faststart',target],cwd=work)
        current=target
        shutil.copy2(ass,folder/'captions.ass')
    result=probe(current)
    expected=sum(end-start for start,end in segments)-overlap*(len(segments)-1)
    if abs(result['duration']-expected)>max(.2,2/max(1,info['fps'])):raise RuntimeError('Edited video duration failed validation; original was preserved.')
    if info['audio'] and not result['audio']:raise RuntimeError('Edited output lost its audio stream; original was preserved.')
    if abs(float(cfg['editing_speed'])-1)>1e-8:
        target=work/'speed_adjusted.mp4';apply_speed(current,target,cfg['editing_speed']);current=target
        result=probe(current)
    if music:
        thumbnail_seconds = (info['duration']-end_card_start)/float(cfg['editing_speed']) if end_card_start is not None else 0.
        current = mix_custom_bgm(current,work/'custom_bgm.mp4',music,cfg,
                                 result['duration'],
                                 result['duration'] if fantasy_score else result['duration']-thumbnail_seconds,
                                 result['audio'])
        result = probe(current)
    if cta:
        thumbnail_seconds=(info['duration']-end_card_start)/float(cfg['editing_speed']) if end_card_start is not None else 0.
        target=work/'with_preset_cta.mp4'
        current=preset_cta.append(current,cta,target,work,thumbnail_seconds)
        result=probe(current)
    staging=final.with_name(final.stem+f'.building_{os.getpid()}.mp4');shutil.copy2(current,staging);os.replace(staging,final)
    receipt.write_text(json.dumps(dict(signature=signature,input=str(source),output=str(final),settings=cfg,preset_cta=preset_cta.signature(cta),
        keep_intervals=segments,transition_boundaries=[t/float(cfg['editing_speed']) for t in mapped],speed=cfg['editing_speed'],duration=result['duration']),indent=2),encoding='utf-8')
    sync_video_thumbnail(source,final)
    publish_story_exports(source,final)
    if cfg['cleanup_after_edit'] and automatic_cleanup_enabled():
        from story_artifact_cleanup import clean_after_edit
        try:
            count = clean_after_edit(source, final, ROOT / 'stories')
            if count:
                log(f'Storage cleanup removed {count} work item(s); raw video and dubbing metadata retained.')
        except OSError as error:
            log(f'Storage cleanup incomplete: {error}. Final video saved.')
    log(f'EDITED_VIDEO: {final}')
    return final


def automatic_cleanup_enabled():
    # A job snapshot cannot authorize cleanup after the user switches it off.
    try:
        saved = json.loads(SETTINGS.read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        return False
    return isinstance(saved, dict) and saved.get('cleanup_after_edit') is True


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('video');parser.add_argument('--auto',action='store_true');parser.add_argument('--order-report')
    parser.add_argument('--request');parser.add_argument('--out');parser.add_argument('--story-json')
    args=parser.parse_args()
    if Path(args.video).suffix.lower()=='.json' and not args.request:
        request=json.loads(Path(args.video).read_text(encoding='utf-8'))
        edit(request['video'],request.get('settings'),request.get('order_report'),request.get('out'));return
    values=json.loads(Path(args.request).read_text(encoding='utf-8')) if args.request else json.loads(os.environ['VEO_EDITING_SETTINGS']) if args.auto and os.environ.get('VEO_EDITING_SETTINGS') else None
    cfg=settings(values)
    if args.auto and not cfg['editing_auto_apply']:return
    edit(args.video,cfg,args.order_report,args.out,story_file=args.story_json)


if __name__=='__main__':
    try:main()
    except ValueError as error:
        log(f'RECOVERY_REVIEW_REQUIRED: Video Editing settings/source need attention: {error}');sys.exit(2)
    except Exception as error:
        log(f'VIDEO EDITING FAILED: {error}');sys.exit(1)
