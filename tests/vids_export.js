const assert = require('node:assert/strict');
const {projectAction} = require('../google_vids_prepare');

async function check(duplicate) {
    const events = [];
    let scans = 0;
    const menu = {isVisible: async () => true, evaluate: async () => true,
        click: async () => events.push('menu')};
    const label = {textContent:'Download as MP4', getClientRects: () => [{}],
        closest: () => scans === 1 ? {} : null};
    const item = {isVisible: async () => true, evaluate: async (fn, text) => fn(label, text),
        click: async () => events.push('download')};
    const allScenes = {textContent:'All scenes', closest: () => null, getAttribute: () => 'true'};
    const scope = {isVisible: async () => true, evaluate: async (fn, text) => fn(allScenes, text)};
    const page = {
        bringToFront: async () => {},
        $: async () => ({isVisible: async () => true}),
        waitForSelector: async selector => {
            if (selector.includes('aria-pressed')) events.push('captions');
        },
        waitForFunction: async (fn, options, selector) => {
            global.document = {
                querySelectorAll: () => [selector ? allScenes : label],
                getElementById: () => ({getAttribute: () => 'Document status: Saved to Drive.'}),
                body: {innerText:''},
            };
            try { assert.ok(fn(selector)); } finally { delete global.document; }
        },
        $$: async selector => {
            if (selector.includes('Quick sharing')) return [menu];
            if (selector.includes('[role="radio"]')) return [scope];
            if (selector.includes('Bold cursive white text')) return [scope];
            scans++;
            return duplicate ? [item, {...item}] : [item];
        }
    };
    const run = projectAction(page, 'download', null, {waitForExport:false}, false,
        () => events.push('receipt'));
    if (duplicate) await assert.rejects(run, /Expected one visible Download as MP4/);
    else await run;
    assert.deepEqual(events, duplicate ? ['captions','menu'] : ['captions','menu','receipt','download']);
}
check(false).then(() => check(true));
