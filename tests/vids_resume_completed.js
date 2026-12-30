const assert = require('node:assert/strict');
const {resumeStory} = require('../google_vids_prepare');

async function check(objectId, receipts, expectedError) {
    const reads = [{active:false}, [true, true], []];
    const events = [];
    const page = {
        bringToFront: async () => {},
        waitForSelector: async selector => {
            if (selector.includes('Generated video:')) {
                throw Object.assign(Error('Result cards unavailable'), {name:'TimeoutError'});
            }
        },
        waitForFunction: async () => {},
        evaluate: async () => {
            assert.ok(reads.length);
            return reads.shift();
        },
        $eval: async (selector, callback) => {
            if (selector.includes('aspectRatioSelect')) return true;
            if (selector.startsWith('.appsFlixTimelineSceneItemBorder')) {
                events.push('trim check');
                return {seconds:10};
            }
            const id = selector.includes('Scene 1 of 2') ? 'opening' : objectId;
            const slide = {id:'filmstrip-slide-1', children:id ? [{id:'filmstrip-slide-1-' + id}] : []};
            return callback({closest: () => ({querySelector: () => slide})});
        },
        $$: async selector => [{
            isVisible: async () => true,
            evaluate: async () => true,
            click: async () => events.push(selector),
            scrollIntoView: async () => {},
        }],
    };
    const run = resumeStory(page, {scenes:[{prompt:'Opening'}, {prompt:'Extension'}]}, 2,
        {aspect:'16:9'}, null, new Map(receipts));
    if (expectedError) await assert.rejects(run, expectedError);
    else await run;
    assert.deepEqual(events, expectedError
        ? ['button[aria-label="Zoom to fit timeline"]', '[aria-label="Generate an AI video clip"]']
        : ['button[aria-label="Zoom to fit timeline"]', 'trim check']);
}

(async () => {
    const receipts = [[1,'opening'], [2,'extension']];
    await check('extension', receipts);
    await check('different', receipts, /Scene 2 needs its recorded timeline object/);
    await check('', receipts, /Scene 2 needs its recorded timeline object/);
    await checkPendingOpening(false);
    await checkPendingOpening(true);
    await checkSceneTwoRecovery(true);
    await checkSceneTwoRecovery(false);
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});

async function checkSceneTwoRecovery(occupied) {
    const results = ['Generated video: Opening, 15 seconds'];
    if (occupied) results.push('Generated video: Older draft', 'Generated video: Unmatched extension');
    const timeline = occupied ? [true, true] : [true];
    const snapshot = {active:false, ready:results.length, failure:'', failures:[]};
    const reads = [snapshot, timeline, results];
    const clicks = [];
    const page = {
        url: () => 'https://docs.google.com/videos/d/test/edit',
        bringToFront: async () => {},
        waitForSelector: async () => {},
        waitForFunction: async () => {},
        evaluate: async () => {
            assert.ok(reads.length, 'unexpected browser read');
            return reads.shift();
        },
        $eval: async (selector, callback) => {
            if (selector.includes('aspectRatioSelect')) return true;
            const id = selector.includes('Scene 1') ? 'opening' : 'unverified';
            const slide = {id:'filmstrip-slide-1', children:[{id:'filmstrip-slide-1-' + id}]};
            return callback({closest: () => ({querySelector: () => slide})});
        },
        $$: async selector => [{
            isVisible: async () => true,
            evaluate: async () => true,
            click: async () => clicks.push(selector),
        }],
    };
    const pending = {
        has: clip => clip === 2,
        sentThisRun: () => false,
        add: () => assert.fail('saved submission must not be repeated'),
    };
    const now = Date.now;
    let time = now();
    Date.now = () => (time += 16000);
    try {
        await assert.rejects(
            resumeStory(page, {scenes:[{prompt:'Opening'}, {prompt:'Expected extension'}]}, 2,
                {aspect:'16:9'}, pending, new Map([[1,'opening']])),
            occupied ? /Scene 2 is occupied.*no matching verified media receipt/ : /Clip 2 has a saved submission/
        );
    } finally {
        Date.now = now;
    }
    assert.deepEqual(clicks, ['button[aria-label="Zoom to fit timeline"]']);
}

async function checkPendingOpening(resultAppears) {
    const missing = {active:false};
    const reads = [missing, [false], []];
    if (resultAppears) reads.push(missing, [false], ['Generated video: unrelated prompt, 15 seconds']);
    const clicks = [];
    const page = {
        url: () => 'https://docs.google.com/videos/d/test/edit',
        bringToFront: async () => {},
        waitForSelector: async selector => {
            if (!selector.includes('Generated video:')) return;
            if (resultAppears) return;
            throw Object.assign(Error('Result cards unavailable'), {name:'TimeoutError'});
        },
        waitForFunction: async () => {},
        evaluate: async () => {
            assert.ok(reads.length);
            return reads.shift();
        },
        $eval: async () => true,
        $$: async selector => [{
            isVisible: async () => true,
            evaluate: async () => true,
            click: async () => clicks.push(selector),
        }],
    };
    const pending = new Set([1]);
    await assert.rejects(
        resumeStory(page, {scenes:[{prompt:'Expected opening'}]}, 1, {aspect:'16:9'}, pending, new Map()),
        resultAppears ? /do not form a unique consecutive sequence/ : /Clip 1 was submitted.*result card/
    );
    assert.deepEqual(clicks, [
        'button[aria-label="Zoom to fit timeline"]', '[aria-label="Generate an AI video clip"]',
    ]);
    assert.deepEqual([...pending], [1]);
}
