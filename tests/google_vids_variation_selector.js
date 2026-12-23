const assert = require('node:assert/strict');
const {variationControl} = require('../google_vids_prepare');

async function main() {
    const menu = '[role="dialog"][aria-label="Generation settings"]';
    const selected = {getAttribute: name => name === 'aria-labelledby' ? 'one' : null};
    const other = {textContent:'2 variations', getAttribute: () => null};
    const dialog = {getClientRects: () => [{}], querySelectorAll: () => [other, selected]};
    global.document = {
        querySelectorAll: selector => { assert.equal(selector, menu); return [dialog]; },
        getElementById: id => id === 'one' ? {textContent:'1 variation'} : null,
    };
    const page = {waitForFunction: async (fn, _, selector) => ({asElement: () => fn(selector)})};
    try {
        assert.equal(await variationControl(page, menu), selected);
    } finally {
        delete global.document;
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
