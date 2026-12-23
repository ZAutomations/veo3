const assert = require('assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Veo3FlowNewUI } = require('../veo3_flow_new_ui');
const { playableVideo } = require('../download_media_validation');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'veo3-combined-split-'));
try {
    const makeVideo = (name, seconds) => {
        const file = path.join(scratch, name);
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=10',
            '-t', String(seconds), '-c:v', 'libx264', file]);
        return file;
    };
    const outputDir = path.join(scratch, 'output');
    fs.mkdirSync(outputDir);
    const existing = path.join(outputDir, 'scene-04.mp4');
    fs.writeFileSync(existing, 'existing output');
    const split = (file, okScenes) => Veo3FlowNewUI.prototype.splitIntoScenes.call(
        { outputDir, okScenes, sceneSeconds: 8 }, file);

    assert.throws(() => split(makeVideo('short.mp4', 22), [1, 2, 3, 4]),
        /RECOVERY_REVIEW_REQUIRED:.*22\.00s.*32s.*Scene 4.*24s/);
    assert.deepEqual(fs.readdirSync(outputDir), ['scene-04.mp4']);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'existing output');

    const parts = split(makeVideo('complete.mp4', 32), [4, 5, 6, 7]);
    assert.deepEqual(parts.map(file => path.basename(file)), [
        'scene-04.mp4', 'scene-05.mp4', 'scene-06.mp4', 'scene-07.mp4',
    ]);
    for (const part of parts) assert.deepEqual(playableVideo(part), { ok: true, duration: 8 });
    assert.equal(fs.readdirSync(outputDir).length, 4);
    console.log('PASS: short combined export preserves output, complete export splits at project-relative offsets.');
} finally {
    fs.rmSync(scratch, { recursive: true, force: true });
}
