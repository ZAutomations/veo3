'use strict';
const assert = require('node:assert/strict');
const {authorVidsRevision, hasActionablePolicyReason} = require('../ingredients_revision_author');

const generic = 'That request looks like it goes against our terms. Try asking something else.';
const story = {scenes:[{seconds:10, prompt:'Original scene and approved dialogue.'}]};
let authorCalls = 0;

(async () => {
    assert.equal(hasActionablePolicyReason(generic), false);
    assert.equal(hasActionablePolicyReason('That request looks like it goes against our terms.\nTry asking something else.'), false);
    assert.equal(hasActionablePolicyReason('The request depicts a prohibited violent act.'), true);
    await assert.rejects(authorVidsRevision({story, sceneNumber:1, aspect:'9:16', refusal:generic}, async system => {
        authorCalls++;
        assert.match(system, /no specific reason/i); return JSON.stringify({decision:'review'});
    }), error => error.needsReview && /returned review/.test(error.message));
    assert.equal(authorCalls, 1);
    console.log('PASS: generic refusal is reviewed without guessing a policy reason.');
})().catch(error => { console.error(error); process.exitCode = 1; });
