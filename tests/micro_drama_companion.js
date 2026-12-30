'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const importer = require('../import_ready_script');
const {loadStoryRefs} = require('../refs_for_scene');
const {plan} = require('../google_vids_references');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'micro-drama-dual-'));
try {
    const text = [
        'Story 1', 'Title: Test Envelope', 'Preset: reference-micro-drama', 'Clip seconds: 8',
        'Estimated duration: 16 seconds', 'Characters:', 'Amira: Fictional adult wearing a cream shirt.',
        'Mark: Fictional adult wearing a burgundy jacket.', 'Locations:',
        'Office: A quiet office with an amber lamp.',
        'Clip 1:', 'Amira: "Who opened the envelope?"', 'Mark: "I thought you did."',
        'Amira: "Then why is the seal still wet today?"',
        'Shot 1: 0-8 seconds - Amira raises the envelope toward Mark, watches his face, then taps the damp seal.',
        'Clip 2:', 'Mark: "I had the key that night."', 'Amira: "Then you were inside the office."',
        'Mark: "I never touched that envelope."',
        'Shot 1: 0-8 seconds - Mark sets down the key while Amira points to the envelope and waits for his answer.',
    ].join('\n');
    const companion = {
        title:'Test Envelope', provider:'google_vids', preset_id:'reference-micro-drama', aspect_ratio:'16:9',
        scenes:[
            {seconds:10,start_state:'Amira holds the envelope.',end_state:'Mark looks at her.',
                prompt:'00.0-5.0 Amira says "Who opened the envelope?" Mark answers "I thought you did." Amira asks "Then why is the seal still wet today?"'},
            {seconds:10,start_state:'Mark looks at her.',end_state:'Mark puts the key down.',
                prompt:'00.0-10.0 Mark says "I had the key that night." Amira says "Then you were inside the office." Mark says "I never touched that envelope."'},
        ],
    };
    const source = path.join(root,'source');
    const images = path.join(source,'test_envelope','character_refs');
    fs.mkdirSync(images,{recursive:true});
    for(const name of ['amira','mark','Office']) fs.writeFileSync(path.join(images,name+'.png'),name);
    const [autoFile] = importer.run({text,sourceFolder:source,out:path.join(root,'auto'),aspect:'16:9',quiet:true});
    const autoFolder = path.dirname(autoFile);
    const autoVidsFile = path.join(autoFolder, 'google_vids', 'google_vids_story.json');
    const autoVids = JSON.parse(fs.readFileSync(autoVidsFile));
    assert.deepEqual(autoVids.scenes.map(scene=>scene.seconds), [10,10]);
    assert.match(autoVids.scenes[0].prompt, /0\.00-10\.00s/);
    assert.match(autoVids.scenes[1].prompt, /0\.00-10\.00s/);
    assert.match(autoVids.scenes[0].prompt, /"Who opened the envelope\?"/);
    assert.equal(autoVids.scenes[0].end_state, autoVids.scenes[1].start_state);
    assert.equal((plan(autoVidsFile,autoVids).files || plan(autoVidsFile,autoVids).byClip[1]).length,3);
    assert(fs.existsSync(path.join(autoFolder,'google_vids','REFERENCE_IMAGE_PROMPTS.txt')));
    fs.writeFileSync(path.join(source,'Combined_Google_Vids_Scripts.json'),JSON.stringify([companion]));
    const [file] = importer.run({text,sourceFolder:source,out:path.join(root,'stories'),aspect:'16:9',quiet:true});
    const folder = path.dirname(file);
    const vidsFile = path.join(folder,'google_vids','google_vids_story.json');
    const vidsStory = JSON.parse(fs.readFileSync(vidsFile));
    const flowStory = JSON.parse(fs.readFileSync(file));
    assert.equal(flowStory.scene_seconds,8);
    assert.equal(vidsStory.duration,20);
    const flowRefs = loadStoryRefs(file,flowStory).refs.map(ref=>ref.localFile).sort();
    const vidsPlan = plan(vidsFile,vidsStory);
    const vidsRefs = (vidsPlan.files || vidsPlan.byClip[1]).sort();
    assert.equal(flowRefs.length,3);
    assert.deepEqual(flowRefs.map(file=>fs.readFileSync(file,'utf8')).sort(),vidsRefs.map(file=>fs.readFileSync(file,'utf8')).sort());
    assert(vidsRefs.every(file=>file.startsWith(path.join(folder,'google_vids','reference_images')+path.sep)));
    fs.writeFileSync(path.join(source,'Combined_Google_Vids_Scripts.json'),JSON.stringify([
        {...companion,scenes:[{...companion.scenes[0],prompt:'Changed dialogue.'},companion.scenes[1]]},
    ]));
    assert.throws(()=>importer.run({text,sourceFolder:source,out:path.join(root,'stories'),aspect:'16:9',quiet:true}),/preserve Veo dialogue/);
} finally {
    fs.rmSync(root,{recursive:true,force:true});
}
console.log('PASS: separate provider timing, exact dialogue, and matching reference image content.');
