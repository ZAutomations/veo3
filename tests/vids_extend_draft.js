const assert = require('node:assert/strict');
const {projectAction} = require('../google_vids_prepare');

async function checkDraftConflict() {
    const page = {
        bringToFront: async () => {},
        $: async selector => ({isVisible: async () => selector.includes('contenteditable')}),
        evaluate: async () => ({active:false, failures:[]}),
        $eval: async (_, read) => read({innerText:'Unidentified draft'}),
        $$eval: async (_, match, draft) => match([
            {getAttribute: () => 'Generated video: Previous scene, 10 seconds'},
        ], draft),
    };
    let submitted = false;
    await assert.rejects(
        projectAction(page, 'extend', 'Next scene', {}, true, () => {submitted = true;}, 2),
        {needsReview:true, message:/Clip 3.*different draft/}
    );
    assert.equal(submitted, false);
}

checkDraftConflict().catch(error => {console.error(error); process.exitCode = 1;});
