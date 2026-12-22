const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(process.argv[2] || require.resolve('../veo3_flow_new_ui.js'), 'utf8');
let time = 0;
const Driver = vm.runInNewContext('(' + source.slice(source.indexOf('class Veo3FlowNewUI'), source.indexOf('    async setDownloadDir')) + '})', {
    Date: { now: () => time }, wait: async ms => { time += ms; },
    CONFIG: { timelinePollMs: 3000, minClipWaitMs: 0, maxGenerationMs: 3000 }, log() {}
});
async function check(resume, arrives) {
    time = 0;
    let saved = {scene:4, previous:3, endState:'ending', baseSeconds:30.037333, url:'editor'};
    const driver = Object.assign(Object.create(Driver.prototype), {
        scenes:[{}, {}, {}, {end_state:'ending'}], sceneSeconds:10, extendModel:'Omni',
        omniContinuationCheckpoint(next) { if (next) saved = next; return saved; },
        evalJs: async () => ({seconds: arrives && time >= 9000 ? 40 : 30.037333, text:'CLOSING FRAME: ending'}),
        readState: async () => ({generating:false}), checkCreditsOut: async () => false,
        getTimelineSeconds: async () => 30, reportProgress() {}, okScenes:[], _countClip() {}
    });
    const run = resume ? driver.doExtendScene(driver.scenes[3],4) : driver.waitForExtendComplete(4,30,3);
    if (arrives) {
        assert.equal(await run,40);
        assert.equal(saved.completed,true);
        if (resume) assert.deepEqual(driver.okScenes,[4]);
    } else {
        await assert.rejects(run,/RECOVERY_REVIEW_REQUIRED/);
        assert.equal(saved.completed,undefined);
        assert.ok(time >= 60000 && time <= 63000);
    }
}
(async () => {
    for (const resume of [false,true]) for (const arrives of [true,false]) await check(resume,arrives);
    console.log('PASS pending Omni timeout and resume');
})();
