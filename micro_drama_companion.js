'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {slugify} = require('./write_story');
const {validate} = require('./google_vids_writer');

const PRESET = 'reference-micro-drama';
const COMPANION = 'Combined_Google_Vids_Scripts.json';
const normalize = value => String(value).replace(/\s+/g, ' ').trim();

function buildCompanion(source, aspect, readyStory) {
    if (!['9:16', '16:9'].includes(aspect) || source.characters.length > 2 || source.locations.length > 1) {
        return null;
    }
    const clips = source.clips;
    const cast = source.characters.map(character => character.name + ': ' + character.description).join(' ');
    const location = readyStory.place?.description || source.locations[0]?.description || source.setting;
    if (!location) return null;
    let previousEnd = '';
    const scenes = clips.map((clip, index) => {
        const seconds = index ? 10 : 15;
        const scale = seconds / source.seconds;
        const timed = clip.shots.map(shot =>
            `${(shot.start_seconds * scale).toFixed(2)}-${(shot.end_seconds * scale).toFixed(2)}s: ${shot.visual}`);
        const start = previousEnd || clip.start_state || 'Establish the actors and props in the opening shot below.';
        const end = clip.end_state || clips[index + 1]?.start_state ||
            'Hold the final pose and prop positions from this clip’s last timed action.';
        previousEnd = end;
        const turns = clip.dialogue.map(turn => turn.speaker + ': ' + JSON.stringify(turn.line));
        return {seconds, start_state:start, end_state:end, prompt:[
            index ? 'EXTEND from the preceding actual last frame. Use the following timed fresh action.'
                : 'CREATE the opening shot with the shared character portraits and empty set reference.',
            `Format ${aspect}. ${readyStory.style || ''}`,
            'Set: ' + location,
            'Cast: ' + cast,
            'Start state: ' + start,
            ...timed,
            'PACE/PERFORMANCE: Begin spoken dialogue by 0.5 seconds; maintain meaningful dialogue or purposeful visible action for at least 7-8 seconds of this 10-second clip. No dead lead-in or tail, no silent gap over 0.5 seconds; use a visible reaction or motivated prop action during brief pauses. Do not stretch a short line. Deliver every line as an immediate, emotionally responsive conversation with natural varied pitch, stress, pace and volume; never slowly read or recite the script. Keep the exact words and make the timed actions fill the clip.',
            'Verbatim spoken turns in order. Apply the vocal dynamics specified in the timed shots.',
            ...turns,
            clip.sound || 'Natural ambience and quiet physical foley.',
            'Generate dialogue and foley only. No background score, captions, invented lines or extra people.',
            'Final state: ' + end,
        ].join('\n')};
    });
    return validate({title:source.title,provider:'google_vids',preset_id:PRESET,aspect_ratio:aspect,scenes});
}

function findCompanion(source, inputFolder, aspect, readyStory) {
    if (source.preset !== PRESET) return null;
    const filename = inputFolder && path.join(inputFolder, COMPANION);
    if (!filename || !fs.existsSync(filename)) {
        const story = buildCompanion(source, aspect, readyStory);
        return story ? {story, inputFolder} : null;
    }
    const data = JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
    const matches = (Array.isArray(data) ? data : [data]).filter(item =>
        typeof item?.title === 'string' && slugify(item.title) === slugify(source.title));
    if (matches.length !== 1) throw Error('Provide one matching Google Vids companion for ' + source.title + '.');
    const story = validate(matches[0]);
    if (story.preset_id !== PRESET || story.aspect_ratio !== aspect) {
        throw Error('The Google Vids companion preset and aspect ratio must match the Veo story.');
    }
    const turns = readyStory.scenes.flatMap(scene => scene.dialogue || []);
    const quoted = story.scenes.flatMap(scene => [...scene.prompt.matchAll(/"([^"\r\n]+)"|\u201c([^\u201d\r\n]+)\u201d/g)]
        .map(match => normalize(match[1] ?? match[2])));
    // Other quoted props or visual text can appear between dialogue lines.
    let cursor = 0;
    for (const turn of turns) {
        const at = quoted.indexOf(normalize(turn.line), cursor);
        if (at < 0) throw Error('Google Vids companion must preserve Veo dialogue in order. Missing line by ' + turn.speaker + '.');
        cursor = at + 1;
    }
    for (const [index, scene] of story.scenes.entries()) {
        if (index && scene.start_state.trim() !== story.scenes[index-1].end_state.trim()) {
            throw Error('Google Vids companion has a mismatched continuity state at clip ' + (index + 1) + '.');
        }
    }
    return {story, inputFolder};
}

function save(dir, companion, readyStory) {
    if (!companion) return;
    const {story, inputFolder} = companion;
    const referencePath = path.join(dir, 'refs.json');
    const refs = JSON.parse(fs.readFileSync(referencePath, 'utf8'));
    if (!Array.isArray(refs.refs) || refs.refs.length < 1 || refs.refs.length > 3
        || refs.refs.filter(ref => ref.kind === 'place').length !== 1) {
        throw Error('Shared Micro Drama references require one location and up to two portraits.');
    }
    const refsFolder = path.join(dir, 'character_refs');
    fs.mkdirSync(refsFolder, {recursive:true});
    const supplied = inputFolder && path.join(inputFolder, slugify(story.title), 'character_refs');
    for (const ref of refs.refs) {
        const existing = resolveImage(refsFolder, ref.file);
        const source = supplied && resolveImage(supplied, ref.file);
        if (!existing && source) fs.copyFileSync(source, path.join(refsFolder, path.basename(source)), fs.constants.COPYFILE_EXCL);
        if (ref.kind === 'character' && !refs.sharedMicroDrama) {
            ref.prompt = `One photorealistic eye-level chest-up portrait of ${ref.name}. ${readyStory.character_descriptions?.[ref.name.toLowerCase()] || ''} Single person, one view, clean skin and fabric texture, soft fill and no text or collage.`;
        }
    }
    if (!refs.sharedMicroDrama) {
        refs.sharedMicroDrama = true;
        fs.writeFileSync(referencePath, JSON.stringify(refs, null, 2) + '\n');
    }
    const guide = path.join(dir, 'REFERENCE_IMAGE_PROMPTS.txt');
    if (!fs.existsSync(guide)) {
        fs.writeFileSync(guide, ['Generate these images once and save them in character_refs. Both providers use these files.',
            ...refs.refs.map(ref => ref.file + '\n' + ref.prompt)].join('\n\n') + '\n', {flag:'wx'});
    }
    const folder = path.join(dir, 'google_vids');
    const target = path.join(folder, 'google_vids_story.json');
    fs.mkdirSync(folder, {recursive:true});
    if (!fs.existsSync(target)) {
        fs.writeFileSync(target, JSON.stringify({
            ...story, niche:'Micro Drama', scene_seconds:15, duration:15 + (story.scenes.length - 1) * 10,
            shared_micro_drama_refs:true,
        }, null, 2) + '\n', {flag:'wx'});
        console.log('Imported Google Vids companion: ' + target);
    } else {
        console.log('Preserved existing Google Vids companion: ' + target);
    }
    const savedStory = JSON.parse(fs.readFileSync(target, 'utf8'));
    const exported = require('./google_vids_prompt_export').writeGoogleVidsPrompts(folder, savedStory);
    console.log(`Google Vids clip prompts: ${exported.count} individual files in ${exported.folder}`);
    console.log(`Google Vids combined prompts: ${exported.all}`);
}

function resolveImage(folder, filename) {
    if (typeof filename !== 'string' || path.basename(filename) !== filename) return '';
    const name = path.basename(filename, path.extname(filename));
    const matches = ['.png','.jpg','.jpeg','.webp'].map(ext => path.join(folder, name + ext))
        .filter(file => fs.lstatSync(file, {throwIfNoEntry:false})?.isFile());
    if (matches.length !== 1) return '';
    return matches[0];
}

module.exports = {findCompanion, save, resolveImage};
