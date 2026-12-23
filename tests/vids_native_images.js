'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {prepareMissing} = require('../google_vids_native_images');

async function run() {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vids-image-create-'));
    try {
        const file = path.join(folder, 'Graham.png');
        const receipt = file + '.vids-image-pending.json';
        const prompt = 'Graham reference fixture';
        const project = 'https://docs.google.com/videos/d/test/edit';
        const stop = Error('Stop after simulated click');
        let value = '';
        let clicks = 0;
        const page = {
            url: () => project,
            keyboard: {
                down: async () => {},
                up: async () => {},
                press: async key => { if (key === 'Backspace') value = ''; },
                type: async text => { value = text; },
            },
            waitForSelector: async selector => {
                if (!selector.includes('button.image-synthesis-creation-button')) return;
                assert.equal(fs.existsSync(receipt), false);
                assert.equal(value, prompt);
                return {click: async () => {
                    clicks++;
                    assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')),
                        {project, prompt, baseline:[]});
                    throw stop;
                }};
            },
            $$eval: async () => [],
        };
        const singleControl = async (tab, selector) => {
            if (selector.includes('Generate an image')) return {evaluate: async () => false};
            assert(selector.includes('textarea'));
            return {click: async () => {}, evaluate: async fn => fn({value})};
        };
        await assert.rejects(prepareMissing(page, [{file, prompt}], singleControl), error => error === stop);
        assert.equal(clicks, 1);
    } finally {
        fs.rmSync(folder, {recursive:true, force:true});
    }
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
