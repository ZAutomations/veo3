'use strict';
const fs = require('node:fs');
const path = require('node:path');
const W = require('./write_story');
const [sharedRules, funnyDogRules] = fs.readFileSync(path.join(__dirname, 'google_vids_authoring.txt'), 'utf8')
    .trim().split(/\r?\n\r?\n(?=FUNNY DOGS — GOOGLE VIDS ONLY)/);

function validate(data, count, openingSeconds = 15) {
    if (![10, 15].includes(openingSeconds)) throw Error('Google Vids opening must be 10 or 15 seconds.');
    if (!data || data.provider !== 'google_vids' || !String(data.title || '').trim()
        || !Array.isArray(data.scenes) || !data.scenes.length || data.scenes.length > 500
        || (count && data.scenes.length !== count)) throw Error('Expected Google Vids JSON with a title and the requested scene count.');
    for (const [i, scene] of data.scenes.entries()) {
        const seconds = i === 0 ? openingSeconds : 10;
        if (scene?.seconds !== seconds || !['prompt','start_state','end_state'].every(key =>
            typeof scene[key] === 'string' && scene[key].trim())) {
            throw Error(`Clip ${i + 1}: expected ${seconds}s, prompt, start_state and end_state.`);
        }
    }
    return data;
}

function readImport(input) {
    const text = String(input || '').trim().replace(/^\uFEFF/, '');
    if (/^(?:[\[{]|```)/.test(text)) return W.parseJson(text);
    let file = text.replace(/^"(.*)"$/, '$1');
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
        const folder = file;
        const candidates = [
            path.join(folder, 'google_vids', 'google_vids_story.json'),
            path.join(folder, 'google_vids', 'Combined_Google_Vids_Scripts.json'),
            path.join(folder, 'google_vids_story.json'),
            path.join(folder, 'Combined_Google_Vids_Scripts.json'),
        ].filter(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
        if (candidates.length !== 1) {
            throw Error(candidates.length
                ? 'The package contains more than one Google Vids JSON. Enter the exact google_vids_story.json path.'
                : 'This package has no Google Vids companion JSON. Import the ready script through Veo 3 Story Writer first, then select its package folder.');
        }
        file = candidates[0];
    } else if (/\.txt$/i.test(file) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const folder = path.dirname(file);
        const candidates = [
            path.join(folder, 'google_vids', 'google_vids_story.json'),
            path.join(folder, 'google_vids_story.json'),
        ].filter(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
        if (candidates.length === 1) file = candidates[0];
    }
    if (!/\.json$/i.test(file) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        throw Error('Paste Google Vids JSON, or enter a Google Vids JSON path or an imported story package folder containing google_vids/google_vids_story.json.');
    }
    const content = fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'');
    return JSON.parse(content);
}

async function write(request, root = path.join(__dirname,'stories')) {
    const preset = W.loadPreset(request.preset);
    if (!preset) throw Error('Select a saved style preset.');
    const rules = request.preset === 'reference-funny-dogs' ? [sharedRules, funnyDogRules].join('\n\n') : sharedRules;
    let stories;
    if (request.text) {
        const parsed = readImport(request.text);
        stories = Array.isArray(parsed) ? parsed : [parsed];
    } else {
        const style = Object.fromEntries(['label','style','direction','camera','sound_style','dialogue_delivery','narration_scope',
            'ready_script_mode','reference_cast','analysis_dna'].map(key => [key,preset[key]]));
        const keys = request.transport === 'web' ? [] : W.apiKeys();
        if (request.transport === 'api' && !keys.length) throw Error('Configure a Gemini API key or select AI Studio browser.');
        const ring = new W.KeyRing(keys);
        stories = [];
        for (const idea of request.ideas) {
            const prompt = [JSON.stringify(style), rules, 'Write now for Google Vids. Skip interactive intake because the Studio settings below are confirmed.',
                JSON.stringify({title:idea.title, idea, aspect:request.aspect, clips:request.clips}),
                'Return one valid JSON object only.'].join('\n\n');
            let answer;
            if (keys.length) {
                try {
                    answer = await W.askApi(ring, W.modelChain(request.model, W.DEFAULT_MODELS), prompt, 32000, {});
                } catch (error) {
                    if (request.transport !== 'auto' || error.blockReason) throw error;
                }
            }
            stories.push(validate(answer || await W.askWebFor(prompt, {}, {newChat:true}), request.clips));
        }
    }
    if (!stories.length) throw Error('Supply at least one Google Vids story.');
    for (const story of stories) validate(story);
    for (const story of stories) {
        const folder = path.join(root,'google_vids',request.preset,W.slugify(story.title) || 'untitled');
        const file = path.join(folder,'google_vids_story.json');
        fs.mkdirSync(folder,{recursive:true});
        const data = {title:story.title,provider:'google_vids',preset_id:request.preset,niche:preset.label || preset.name,
            aspect_ratio:request.aspect,scene_seconds:15,duration:15 + (story.scenes.length - 1) * 10,scenes:story.scenes};
        if (request.preset === 'reference-micro-drama') data.reference_refresh_seconds = 20;
        if (typeof story.thumbnail_prompt === 'string' && story.thumbnail_prompt.trim()) {
            data.thumbnail_prompt = story.thumbnail_prompt.trim();
        }
        fs.writeFileSync(file, JSON.stringify(data,null,2)+'\n',{flag:request.overwrite ? 'w' : 'wx'});
        console.log('Saved Google Vids story: ' + file);
    }
}
if (require.main === module) {
    Promise.resolve().then(() => write(JSON.parse(fs.readFileSync(process.argv[2],'utf8'))))
        .catch(error => { console.error('RECOVERY_REVIEW_REQUIRED: ' + error.message); process.exitCode=2; })
        .finally(() => { if (process.exitCode || process.argv[2]) process.exit(process.exitCode || 0); });
}
module.exports={validate,readImport,write};
