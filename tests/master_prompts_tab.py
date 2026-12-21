import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import desktop_app as app
from fastapi import HTTPException
items=app.master_prompt_list()
assert len(items)==len(app.presets())
intake=(app.ROOT/'story_intake_contract.txt').read_text(encoding='utf-8-sig').strip()
for item in items:
    if item['available']:
        text=app.master_prompt(item['id'])['text']
        source = (app.ROOT/'Master prompts'/(item['id']+'.txt')).read_text(encoding='utf-8-sig')
        story_text = source if source.startswith('[BEGIN REQUIRED STORY INTAKE') else intake + '\n\n' + source
        assert story_text in text,item['id']
        if item['id'] != 'video-reverse-engineering':
            assert 'GOOGLE VIDS AUTHORING' in text,item['id']
        if item['id'] == 'reference-emotional-fantasy-drama':
            assert text.count('GOOGLE VIDS AUTHORING —') == 1
            assert 'CLIP REMOVE TEST' in text
        assert text.count('[BEGIN REQUIRED STORY INTAKE')==1,item['id']
assert not app.master_prompt('video-reverse-engineering')['text'].startswith(intake)
for preset in ['3d-zack-style','fern-documentary','3d-motivational-red-green']:
    result=app.master_prompt(preset)
    expected=(app.ROOT/'Master prompts'/(preset+'.txt')).read_text(encoding='utf-8-sig')
    contract=(app.ROOT/'full_voiceover_prompt_contract.txt').read_text(encoding='utf-8')
    assert expected.strip() and expected in result['text'] and contract in result['text']
try:app.master_prompt('../../gui_settings')
except HTTPException as e:assert e.status_code==400
else:raise AssertionError('Unknown paths must be rejected')
with TemporaryDirectory() as tmp,patch.object(app,'ROOT',Path(tmp)),patch.object(app,'presets',return_value=[dict(id='test',name='Test',group='Classic')]):
    assert app.master_prompt_list()[0]['available'] is False
    try:app.master_prompt('test')
    except HTTPException as e:assert e.status_code==404
    else:raise AssertionError('Missing prompt should be explicit')
print('PASS: live saved master prompt content, preset allowlist, traversal rejection and missing-file handling.')
