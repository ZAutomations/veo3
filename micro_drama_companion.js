'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {slugify} = require('./write_story');
const {validate} = require('./google_vids_writer');
const {ImportValidationError} = require('./ready_script_parser');

const PRESET = 'reference-micro-drama';
const COMPANION = 'Combined_Google_Vids_Scripts.json';
const normalize = value => String(value).replace(/\s+/g, ' ').trim();
const containsName = (text, name) => String(text || '').toLowerCase().includes(String(name || '').toLowerCase());
const filenameFor = (name, kind) => kind === 'character'
    ? slugify(name).replace(/-/g, '_') + '.jpg'
    : String(name).replace(/[^A-Za-z0-9_-]+/g, '_') + '.jpg';

function auditDialogueCoverage(source) {
    for (const clip of source.clips) {
        if (/^\s*action[- ]led\b/i.test(clip.action || '')) continue;
        const turns = clip.dialogue || [];
        const words = turns.map(turn => turn.line).join(' ').match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu)?.length || 0;
        if (turns.length < 3 || turns.length > 5 || words < 16 || words > 24) {
            throw new ImportValidationError(
                `Micro Drama dialogue density is out of range (${turns.length} spoken turns, ${words} words). Use 3–5 connected turns and 16–24 natural words, or label the clip Action-led and stage a full changing action sequence.`,
                {storyNumber:source.storyNumber,title:source.title,section:'Clips',clipNumber:clip.number,
                    field:'Dialogue',line:clip._source?.line}
            );
        }
    }
}

function referenceNames(source, clip, definitions) {
    const text = [clip.start_state, clip.end_state, clip.action,
        ...(clip.shots || []).map(shot => shot.visual), ...(clip.dialogue || []).map(turn => turn.speaker)].join(' ');
    const speakers = new Set((clip.dialogue || []).map(turn => normalize(turn.speaker).toLowerCase()));
    const cast = definitions.filter(ref => ref.kind === 'character' &&
        (speakers.has(normalize(ref.name).toLowerCase()) || containsName(text, ref.name)));
    const places = definitions.filter(ref => ref.kind === 'place');
    const place = places.find(ref => containsName(text, ref.name)) || places[0];
    const selected = cast.slice(0, 3).map(ref => ref.file);
    if (place && selected.length < 3) selected.push(place.file);
    return selected;
}

function buildCompanion(source, aspect, readyStory) {
    if (!['9:16', '16:9'].includes(aspect)) return null;
    const clips = source.clips;
    const cast = source.characters.map(character => character.name + ': ' + character.description).join(' ');
    const location = readyStory.place?.description || source.locations[0]?.description || source.setting;
    const locations = source.locations.map(item => item.name + ': ' + item.description).join('\n');
    if (!location) return null;
    const definitions = [
        ...source.characters.map(character => ({name:character.name, file:filenameFor(character.name, 'character'), kind:'character'})),
        ...(source.locations.length ? source.locations : [{name:'Environment', description:source.setting}])
            .map(item => ({name:item.name, file:filenameFor(item.name, 'place'), kind:'place'})),
    ];
    let previousEnd = '';
    let elapsedSinceAnchor = 0;
    const scenes = clips.map((clip, index) => {
        const seconds = 10;
        const scale = seconds / source.seconds;
        const reanchor = index === 0 || elapsedSinceAnchor + seconds > 20;
        if (reanchor) elapsedSinceAnchor = 0;
        const timed = clip.shots.map(shot =>
            `${(shot.start_seconds * scale).toFixed(2)}-${(shot.end_seconds * scale).toFixed(2)}s: ${shot.visual}`);
        const start = previousEnd || clip.start_state || 'Establish the actors and props in the opening shot below.';
        const end = clip.end_state || clips[index + 1]?.start_state ||
            'Hold the final pose and prop positions from this clip’s last timed action.';
        previousEnd = end;
        const turns = clip.dialogue.map(turn => turn.speaker + ': ' + JSON.stringify(turn.line));
        const sceneText = [clip.start_state, clip.end_state, clip.action,
            ...clip.shots.map(shot => shot.visual), ...clip.dialogue.map(turn => turn.speaker)].join(' ');
        const sceneLocation = source.locations.find(item => containsName(sceneText, item.name)) || source.locations[0];
        const scene = {seconds, start_state:start, end_state:end, prompt:[
            reanchor
                ? `CREATE a fresh ${seconds}-second shot with the attached cast and actual set references. Match the preceding end state while preserving the requested camera framing.`
                : 'EXTEND from the preceding actual last frame. Use only the following timed fresh action.',
            `Format ${aspect}. ${readyStory.style || ''}`,
            'Primary set: ' + location,
            locations ? 'Available story locations:\n' + locations : '',
            sceneLocation ? 'Use this location in this clip: ' + sceneLocation.name + '. ' + sceneLocation.description : '',
            'Cast: ' + cast,
            'Start state: ' + start,
            ...timed,
            'PACING/PERFORMANCE HARD RULE: This source clip is dialogue-led unless the source action explicitly begins "Action-led:". Dialogue-led clips need 3–5 connected spoken turns and 16–24 natural words. Each reply must react to what was just said and give the next speaker a clear cue; do not use unrelated one-liners or stop after one question-and-answer exchange. Assign every exact line its own local start/end time and specific audible intention, pace, volume, pitch and stressed word. Begin speech within 0.3 seconds. Keep every gap at 0.5 seconds or less, with a visible listener reaction or meaningful prop action during a short breath while conversational momentum continues. Keep meaningful speech or purposeful, changing visible action active for at least 8 seconds of this 10-second clip. Never use a static stare, long empty pause, slow script reading, or one neutral tone for the whole scene. Keep exact supplied words and let each reply respond emotionally to the preceding line.',
            'Verbatim spoken turns in order. Apply the vocal dynamics specified in the timed shots; make the emotion audible, not just visible.',
            ...turns,
            clip.sound || 'Natural ambience and quiet physical foley.',
            'Generate dialogue and foley only. No background score, captions, invented lines or extra people.',
            'Final state: ' + end,
        ].filter(Boolean).join('\n')};
        if (reanchor) scene.reference_images = referenceNames(source, clip, definitions);
        elapsedSinceAnchor += seconds;
        return scene;
    });
    const story = validate({title:source.title,provider:'google_vids',preset_id:PRESET,aspect_ratio:aspect,scenes}, undefined, 10);
    story.reference_refresh_seconds = 20;
    return story;
}

function findCompanion(source, inputFolder, aspect, readyStory) {
    if (source.preset !== PRESET) return null;
    auditDialogueCoverage(source);
    const filename = inputFolder && path.join(inputFolder, COMPANION);
    if (!filename || !fs.existsSync(filename)) {
        const story = buildCompanion(source, aspect, readyStory);
        return story ? {story, inputFolder, source} : null;
    }
    const data = JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
    const matches = (Array.isArray(data) ? data : [data]).filter(item =>
        typeof item?.title === 'string' && slugify(item.title) === slugify(source.title));
    if (matches.length !== 1) throw Error('Provide one matching Google Vids companion for ' + source.title + '.');
    const story = validate(matches[0], undefined, 10);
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
    return {story, inputFolder, source};
}

function save(dir, companion, readyStory) {
    if (!companion) return;
    const {story, inputFolder, source} = companion;
    const referencePath = path.join(dir, 'refs.json');
    const refs = JSON.parse(fs.readFileSync(referencePath, 'utf8'));
    if (!Array.isArray(refs.refs) || !refs.refs.length) throw Error('Veo story references are missing.');
    const refsFolder = path.join(dir, 'character_refs');
    fs.mkdirSync(refsFolder, {recursive:true});
    const supplied = inputFolder && path.join(inputFolder, slugify(story.title), 'character_refs');
    const existingByName = new Map(refs.refs.map(ref => [normalize(ref.name).toLowerCase(), ref]));
    const definitions = [
        ...source.characters.map(character => existingByName.get(normalize(character.name).toLowerCase()) || {
            name:character.name, file:filenameFor(character.name, 'character'), kind:'character',
            prompt:'One original fictional character portrait. ' + character.description,
        }),
        ...(source.locations.length ? source.locations : [{name:'Environment', description:source.setting}])
            .map(location => existingByName.get(normalize(location.name).toLowerCase()) || {
                name:location.name, file:filenameFor(location.name, 'place'), kind:'place',
                prompt:`${readyStory.style || 'Photorealistic cinematic micro drama'}. Empty set reference for ${location.name}: ${location.description}. No people, text, logos or collage.`,
            }),
    ];
    const canShare = definitions.filter(ref => ref.kind === 'character').length <= 2 &&
        definitions.filter(ref => ref.kind === 'place').length === 1 && definitions.length <= 3;
    story.reference_refresh_seconds = 20;
    let elapsedSinceAnchor = 0;
    for (const [index, scene] of story.scenes.entries()) {
        const reanchor = index === 0 || elapsedSinceAnchor + Number(scene.seconds) > 20;
        if (reanchor && !scene.reference_images?.length) {
            scene.reference_images = referenceNames(source, source.clips[index], definitions);
        }
        elapsedSinceAnchor = reanchor || scene.reference_images?.length
            ? Number(scene.seconds) : elapsedSinceAnchor + Number(scene.seconds);
    }
    for (const ref of definitions) {
        const existing = resolveImage(refsFolder, ref.file);
        const source = supplied && resolveImage(supplied, ref.file);
        if (!existing && source) fs.copyFileSync(source, path.join(refsFolder, path.basename(source)), fs.constants.COPYFILE_EXCL);
        if (ref.kind === 'character' && !refs.sharedMicroDrama) {
            ref.prompt = `One photorealistic eye-level chest-up portrait of ${ref.name}. ${readyStory.character_descriptions?.[ref.name.toLowerCase()] || ''} Single person, one view, clean skin and fabric texture, soft fill and no text or collage.`;
        }
    }
    if (canShare && !refs.sharedMicroDrama) {
        refs.sharedMicroDrama = true;
        fs.writeFileSync(referencePath, JSON.stringify(refs, null, 2) + '\n');
    }
    const folder = path.join(dir, 'google_vids');
    const target = path.join(folder, 'google_vids_story.json');
    fs.mkdirSync(folder, {recursive:true});
    const referenceFolder = path.join(folder, 'reference_images');
    fs.mkdirSync(referenceFolder, {recursive:true});
    const requestedNames = new Set(story.scenes.flatMap(scene => scene.reference_images || []));
    for (const name of requestedNames) {
        const existing = resolveImage(refsFolder, name);
        const suppliedImage = supplied && resolveImage(supplied, name);
        const sourceImage = existing || suppliedImage;
        const destination = path.join(referenceFolder, path.basename(name));
        if (sourceImage && !fs.existsSync(destination)) {
            fs.copyFileSync(sourceImage, destination, fs.constants.COPYFILE_EXCL);
        }
    }
    const vidsGuide = path.join(folder, 'REFERENCE_IMAGE_PROMPTS.txt');
    if (!fs.existsSync(vidsGuide)) {
        fs.writeFileSync(vidsGuide,
            definitions.filter(ref => requestedNames.has(ref.file))
                .map(ref => ref.file + '\n' + ref.prompt).join('\n\n') + '\n');
    }
    if (canShare && !refs.sharedMicroDrama) {
        const guide = path.join(dir, 'REFERENCE_IMAGE_PROMPTS.txt');
        if (!fs.existsSync(guide)) {
            fs.writeFileSync(guide, ['Generate these images once and save them in character_refs. Both providers use these files.',
                ...definitions.map(ref => ref.file + '\n' + ref.prompt)].join('\n\n') + '\n', {flag:'wx'});
        }
    }
    if (!fs.existsSync(target)) {
        fs.writeFileSync(target, JSON.stringify({
            ...story, niche:'Micro Drama', scene_seconds:10, duration:story.scenes.length * 10,
            ...(canShare ? {shared_micro_drama_refs:true} : {}),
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
