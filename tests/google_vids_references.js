'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {plan, anchorPrompt, matchesIngredientResult, filesFor} = require('../google_vids_references');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vids-reference-tests-'));
try {
    const file = path.join(folder, 'story.json');
    const story = {
        preset_id: 'reference-micro-drama',
        scenes: Array.from({length:9}, (_, index) => ({
            seconds:index ? 10 : 15,
            start_state:'Both actors face each other.',
            prompt:index ? 'EXTEND the previous shot. 00.0-10.0 Claire looks up.' : 'Opening prompt.',
        })),
    };
    assert.equal(plan(file, story), null);
    const refs = path.join(folder, 'reference_images');
    fs.mkdirSync(refs);
    assert.throws(() => plan(file, story), /VIDS_REFERENCE_ACTION_REQUIRED/);
    const image = path.join(refs, 'Claire.png');
    fs.writeFileSync(image, 'fixture');
    const first = plan(file, story);
    assert.deepEqual(first.anchors, [1,4,8]);
    assert.deepEqual(plan(file, story, {afterClip:8}).anchors, [9]);
    assert.deepEqual(plan(file, story, {afterClip:9}).anchors, []);
    assert.deepEqual(first.files, [image]);
    assert.equal(anchorPrompt(story, 1), 'Opening prompt.');
    assert(matchesIngredientResult('Generated video: Image1Image2First.Second., 1080p', 'First.\nSecond.', 2));
    assert(matchesIngredientResult('Generated video: First.Second.Image1Image2, 1080p', 'First.\nSecond.', 2));
    assert(!matchesIngredientResult('Generated video: First.Second.Image1, 1080p', 'First.\nSecond.', 2));
    const prompt = anchorPrompt(story, 4);
    assert.match(prompt, /^CREATE/);
    assert.match(prompt, /00\.0-10\.0 Claire looks up/);
    assert.doesNotMatch(prompt, /EXTEND the previous shot/);
    fs.writeFileSync(image, 'new fixture');
    assert.notEqual(plan(file, story).fingerprint, first.fingerprint);
    assert.equal(plan(file, {...story,preset_id:'reference-funny-dogs'}), null);
    const changed = {...story, scenes:story.scenes.map((scene,index) =>
        index === 0 ? {...scene,reference_images:['Claire.png']} :
        index === 1 ? {...scene,reference_images:['Room.png','Claire.png']} : scene)};
    assert.throws(() => plan(file, changed), /Room\.png/);
    fs.writeFileSync(path.join(refs,'Room.png'), 'room fixture');
    const scoped = plan(file,changed);
    assert.deepEqual(scoped.anchors,[1,2]);
    assert.deepEqual(filesFor(scoped,1),[image]);
    assert.deepEqual(filesFor(scoped,2),[path.join(refs,'Room.png'),image]);
    assert.match(anchorPrompt(changed,2),/Image1 shows Room/);
    assert.deepEqual(plan(file,changed,{afterClip:1}).anchors,[2]);
    changed.scenes[1].reference_images.reverse();
    assert.notEqual(plan(file,changed).fingerprint,scoped.fingerprint);
    story.scenes[7].prompt = 'No timed action.';
    assert.throws(() => anchorPrompt(story, 8), /Clip 8 needs timed action/);
} finally {
    fs.rmSync(folder, {recursive:true,force:true});
}
console.log('PASS: reference re-anchor cadence, exact timed action and retry fingerprint.');
