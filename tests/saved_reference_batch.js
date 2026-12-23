const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { uploadSavedReferenceBatch } = require('../upload_saved_reference');

async function run() {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-reference-test-'));
    try {
        const refs = ['Owen', 'Graham'].map(name => {
            const localFile = path.join(folder, name + '.png');
            fs.writeFileSync(localFile, name);
            return { name, localFile };
        });
        const tiles = [];
        let submissions = 0;
        const page = {
            url: () => 'https://flow.google.com/project/test',
            evaluate: async (fn, value) => fn.name === 'uploadedTileIndex'
                ? tiles.indexOf(value) : tiles.includes(value),
            waitForFunction: async () => ({ dispose: async () => {} }),
        };
        const deps = {
            stateFolder: folder,
            setAgent: async () => ({ ok: true }),
            openChooser: async () => ({
                isMultiple: () => true,
                accept: async files => {
                    submissions++;
                    assert.deepEqual(files, refs.map(ref => ref.localFile));
                    tiles.push(...files.map(file => path.basename(file)).reverse());
                },
            }),
            rename: async (page, name, index) => {
                assert.equal(tiles[index], name + '.png');
                tiles[index] = name;
                return { ok: true };
            },
        };
        assert.equal((await uploadSavedReferenceBatch(page, refs, undefined, deps)).size, 2);
        assert.equal((await uploadSavedReferenceBatch(page, refs, undefined, deps)).size, 2);
        assert.equal(submissions, 1);
        assert.deepEqual(tiles, ['Graham', 'Owen']);
        page.url = () => 'https://flow.google.com/project/single';
        tiles.length = 0;
        let cancelled = false;
        deps.openChooser = async () => ({
            isMultiple: () => false,
            cancel: async () => { cancelled = true; },
        });
        assert.equal((await uploadSavedReferenceBatch(page, refs, undefined, deps)).size, 0);
        assert.equal(cancelled, true);
        console.log('PASS: saved reference batch, filename matching, retry reuse and single-file fallback.');
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
