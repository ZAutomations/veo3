const assert = require('node:assert/strict');
const {waitForSingleControl} = require('../google_vids_prepare');

function control(visible = true, disabled = false) {
    return {
        isVisible: async () => visible,
        evaluate: async () => !disabled,
    };
}

async function run() {
    let checks = 0;
    const visible = control();
    const domControl = {getClientRects:() => [1], closest:() => null};
    global.document = {querySelectorAll:() => checks < 2 ? [] : [domControl]};
    const page = {
        waitForFunction: async (predicate, options, selector) => {
            assert.equal(options.timeout, 15000);
            assert.equal(selector, '[aria-label="Generate an AI video clip"]');
            // Model the control rail mounting after scene selection.
            while (checks < 2) {
                checks++;
                await new Promise(resolve => setImmediate(resolve));
            }
            assert.equal(await predicate(selector), true);
        },
        $$: async () => [control(false), control(true, true), visible],
    };
    assert.equal(await waitForSingleControl(page, '[aria-label="Generate an AI video clip"]'), visible);
    assert.equal(checks, 2);
    delete global.document;
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
