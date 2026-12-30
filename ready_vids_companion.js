'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {validate} = require('./google_vids_writer');
const {writeGoogleVidsPrompts} = require('./google_vids_prompt_export');

function unpack(text) {
    const start = /^BEGIN GOOGLE VIDS JSON\s*$/m.exec(text);
    if (!start) return {script:text, companions:new Map()};
    const tail = text.slice(start.index + start[0].length);
    const block = /^\s*([\s\S]*?)\r?\nEND GOOGLE VIDS JSON\s*$/.exec(tail);
    if (!block) throw Error('Finish the Google Vids block with END GOOGLE VIDS JSON on its own line.');
    const batch = JSON.parse(block[1]);
    if (!Array.isArray(batch) || !batch.length) throw Error('The Google Vids block must contain a nonempty JSON array.');
    const companions = new Map();
    for (const story of batch) {
        validate(story, undefined, 10);
        if (companions.has(story.title)) throw Error('Duplicate Google Vids title: ' + story.title);
        if (!['9:16', '16:9'].includes(story.aspect_ratio)) throw Error('Google Vids requires 9:16 or 16:9 for ' + story.title);
        const prompts = story.reference_image_prompts;
        for (const [index, scene] of story.scenes.entries()) {
            if (!Object.hasOwn(scene, 'reference_images')) continue;
            const names = scene.reference_images;
            if (!Array.isArray(names) || !names.length || names.length > 3 ||
                names.some(name => typeof name !== 'string' || !/^[^<>:"/\\|?*\r\n]+\.(png|jpe?g|webp)$/i.test(name) ||
                    typeof prompts?.[name] !== 'string' || !prompts[name].trim()) ||
                new Set(names.map(name => name.toLowerCase())).size !== names.length) {
                throw Error(`${story.title}, Vids clip ${index + 1}: supply up to three unique reference filenames with matching image prompts.`);
            }
        }
        companions.set(story.title, story);
    }
    return {script:text.slice(0, start.index), companions};
}

function save(dir, source, aspect, authored) {
    const canineNarrative = source.preset === 'canine-3d-narrative';
    if (!authored && !canineNarrative && source.preset !== 'reference-funny-dog-qa') return;
    const folder = path.join(dir, 'google_vids');
    const file = path.join(folder, 'google_vids_story.json');
    if (authored && !fs.existsSync(file)) {
        fs.mkdirSync(folder, {recursive:true});
        const {reference_image_prompts:prompts, ...story} = authored;
        if (prompts && story.scenes.some(scene => scene.reference_images)) {
            const names = new Set(story.scenes.flatMap(scene => scene.reference_images || []));
            const guide = Array.from(names, name => name + '\n' + prompts[name].replace(/\s+/g, ' ').trim()).join('\n\n');
            fs.writeFileSync(path.join(folder, 'REFERENCE_IMAGE_PROMPTS.txt'), guide + '\n');
        }
        fs.writeFileSync(file, JSON.stringify({
            ...story, preset_id:source.preset, niche:require('./write_story').loadPreset(source.preset).name,
            scene_seconds:10, duration:story.scenes.length * 10,
        }, null, 2) + '\n', {flag:'wx'});
        console.log('Imported Google Vids companion: ' + file);
    } else if (!fs.existsSync(file)) {
        const canineStyle = canineNarrative ? require('./write_story').loadPreset(source.preset).style : '';
        const cast = (source.characters || []).map(({name, description}) => `${name}: ${description}`).join('\n');
        const locations = (source.locations || []).map(({name, description}) => `${name}: ${description}`).join('\n');
        let start = 'Begin with the handler, full dog and supplied props already in view.';
        const scenes = source.clips.map((clip, index) => {
            const seconds = 10;
            const end = clip.end_state || `Hold the final physical position and prop placement reached after: ${clip.action || clip.shots.at(-1)?.visual || clip.title}`;
            const prompt = [
                index === 0 ? `CREATE ${seconds} seconds.` : `EXTEND with ${seconds} seconds of new footage from the exact actual last frame. Preserve framing, poses and props. Do not replay source footage.`,
                canineNarrative
                    ? `Format ${aspect}. ${canineStyle} Use dog-eye-level framing for behavior and motivated cuts at the specified shot boundaries. If the source specifies a new location, match the preceding final frame before the deliberate cut.`
                    : `Format ${aspect}. Candid photoreal phone footage at dog eye level. Keep the dog's full body, paws, handler and relevant props visible.`,
                source.setting, cast, locations, index === 0 ? (clip.start_state || start) : '',
                clip.action,
                ...clip.shots.map(({start_seconds, end_seconds, visual}) =>
                    `${(start_seconds * seconds / source.seconds).toFixed(2)}–${(end_seconds * seconds / source.seconds).toFixed(2)}s: ${visual}`),
                ...clip.dialogue.map(({speaker, line}) => `${speaker}: ${JSON.stringify(line)}`),
                canineNarrative && clip.narration ? `Exact off-screen narration: ${JSON.stringify(clip.narration)}` : '',
                canineNarrative
                    ? 'DIALOGUE AND ACTION PACE: Start the narration promptly and time each phrase to visible action. Keep the narrator identity consistent; visible characters do not speak. Leave a deliberate visual or foley beat where the longer opening allows it. Add any original music at finishing.'
                    : 'DIALOGUE AND ACTION PACE: Start promptly. Deliver the cues naturally. Finish each cue before the dog moves for that cue. Show the complete trick before the next cue. Keep responses voluntary, with supported paws and safe footing. The dog never speaks. Avoid staged laughter and filler holds.',
                clip.effect,
                clip.sound,
                end,
            ].filter(Boolean).join('\n');
            const scene = {seconds, prompt, start_state:index === 0 ? (clip.start_state || start) : start, end_state:end};
            start = end;
            return scene;
        });
        const story = validate({
            title:source.title, provider:'google_vids', preset_id:source.preset,
            niche:canineNarrative ? 'Canine 3D Narrative' : 'Funny Dogs QA',
            aspect_ratio:aspect, scene_seconds:10, duration:scenes.length * 10, scenes,
        }, undefined, 10);
        fs.mkdirSync(folder, {recursive:true});
        fs.writeFileSync(file, JSON.stringify(story, null, 2) + '\n', {flag:'wx'});
        console.log('Imported Google Vids companion: ' + file);
    }
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    writeGoogleVidsPrompts(folder, validate(saved, undefined, saved.scenes[0].seconds));
}

module.exports = {save, unpack};
