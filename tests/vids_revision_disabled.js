'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const child = require('node:child_process');
const originalExec = child.execFileSync;
child.execFileSync = () => JSON.stringify({text:null});
const {authorVidsRevision} = require('../ingredients_revision_author');

async function check() {
    const input = {story:{scenes:[{}, {seconds:10, prompt:'Parking lot exchange'}]},
        sceneNumber:2, aspect:'16:9', refusal:'blocked by policy'};
    const {existsSync, readFileSync} = fs;
    try {
        for (const present of [false, true]) {
            fs.existsSync = () => present;
            fs.readFileSync = () => '{"useForRevisions":false}';
            await assert.rejects(authorVidsRevision(input), {
                code:'VIDS_REVISION_DISABLED', needsReview:true, message:/clip 2.*Studio Settings/
            });
        }
        assert.equal(await authorVidsRevision({...input, refusal:'Loading'}), null);
    } finally {
        Object.assign(fs, {existsSync, readFileSync});
        child.execFileSync = originalExec;
    }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
