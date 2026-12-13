const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const first = require('./ingredients_first_clip');

const stop = message => { throw Error('RECOVERY_REVIEW_REQUIRED: ' + message); };

async function saveMedia(engine, dest, frame) {
    const handle = await engine.page.waitForFunction(() => {
        const videos = [...document.querySelectorAll('video')].filter(v => v.offsetWidth && v.readyState >= 1);
        return videos.length === 1 && /^https:\/\//.test(videos[0].currentSrc)
            ? { url: videos[0].currentSrc, seconds: videos[0].duration } : null;
    }, { timeout: 15000 });
    const media = await handle.jsonValue();
    await handle.dispose();
    if (Math.abs(media.seconds - engine.sceneSeconds) > 0.5) {
        stop('The selected video duration did not match the requested scene duration.');
    }
    const temp = dest + '.part.mp4';
    try {
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', media.url, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', temp],
            { timeout: 120000, stdio: 'pipe' });
        fs.renameSync(temp, dest);
    } catch {
        stop('The verified Flow clip could not be downloaded from its editor. Its checkpoint was preserved.');
    }
    extractFrame(dest, frame);
}

function extractFrame(video, frame) {
    const temp = frame + '.part.png';
    // Decode through the final displayed frame, including variable frame rate clips.
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-sseof', '-1', '-i', video, '-an',
        '-vf', 'reverse', '-frames:v', '1', temp], { timeout: 30000, stdio: 'pipe' });
    fs.renameSync(temp, frame);
}

async function run(engine, log) {
    if (!/omni/i.test(engine.opts.videoModel || '')) stop('Last-frame Ingredients requires Omni Flash 1.2.');
    if (engine.story.narrated !== false || engine.scenes.some(s => s.dialogue?.length)) {
        stop('Last-frame Ingredients currently supports visual stories with no narration or dialogue.');
    }
    const project = require('./flow_project').normalizeProjectUrl(engine.projectUrl || engine.page.url());
    if (!project) stop('Open an existing Flow project or enable Create a new project.');
    engine.projectUrl = project;
    require('./ingredients_setup').saveResume(engine, 'clips');
    log('project_url: ' + project);
    const projectId = project.split('/').at(-1);
    const folder = path.join(engine.storyDir, 'last_frame_ingredients', projectId);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'checkpoint.json');
    const checkpoint = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const save = () => {
        const temp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(temp, JSON.stringify(checkpoint, null, 2));
        fs.renameSync(temp, file);
    };
    const label = n => 'scene-' + String(n).padStart(2, '0');
    const videoPath = n => path.join(folder, label(n) + '.mp4');
    const framePath = n => path.join(folder, label(n) + '-last-frame.png');
    const prompts = engine.extendPrompts;
    if (engine.scenes.slice(1, engine.toScene).some((_, i) => !prompts[i + 2])) {
        stop('The story lacks continuation prompts for the requested scenes.');
    }
    for (let n = engine.opts.resumeAuto ? 1 : engine.fromScene; n <= engine.toScene; n++) {
        const source = engine.scenes[n - 1];
        const prompt = n === 1 ? source.veo3_prompt
            : 'The last-frame ingredient shows the exact opening composition. Match it before continuing.\n' + prompts[n];
        const hash = require('crypto').createHash('sha256').update(prompt).digest('hex');
        if (checkpoint[n] && checkpoint[n].hash !== hash) stop('The saved scene prompt changed. Start a new Flow project for this revision.');
        if (fs.existsSync(videoPath(n))) {
            if (!checkpoint[n]?.tile) stop('The local clip has no verified Flow identity.');
            if (!fs.existsSync(framePath(n))) extractFrame(videoPath(n), framePath(n));
            log('Reused ' + label(n));
            continue;
        }
        if (n > 1 && !fs.existsSync(framePath(n - 1))) stop('Previous scene’s verified last frame is missing.');
        if (engine.page.url() !== project) await engine.page.goto(project, { waitUntil: 'domcontentloaded' });
        await engine.page.waitForSelector('.ProseMirror,[contenteditable="true"]', { timeout: 30000 });
        if (checkpoint[n]) {
            const receipt = checkpoint[n];
            const deadline = Date.now() + 12 * 60 * 1000;
            let tile;
            while (true) {
                const tiles = await first.snapshot(engine.page);
                tile = receipt.tile
                    ? tiles.find(t => t.assetId === receipt.tile.assetId)
                    : first.newlyCompleted(tiles, receipt.before, n, { reconcileReload: true });
                if (tile?.ready && !tile.busy && tile.assetId) break;
                const pending = receipt.tile ? tile?.busy
                    : tiles.some(t => t.busy && !receipt.before.some(old =>
                        (old.assetId && old.assetId === t.assetId) || (old.assetTitle && old.assetTitle === t.assetTitle)));
                if (!pending) {
                    const saved = Array.from({ length: n - 1 }, (_, index) => videoPath(index + 1)).filter(f => fs.existsSync(f)).length;
                    stop(`Scene ${n} has a saved submission, but Flow shows no matching playable or active video. ${saved} earlier clip(s) are saved. Check the original project for the missing scene.`);
                }
                if (Date.now() >= deadline) stop(`Scene ${n} is still generating in Flow. Retry will check that same request.`);
                await new Promise(resolve => setTimeout(resolve, 2500));
            }
            checkpoint[n].tile = tile;
            save();
            await first.openCompleted(engine, tile, { log });
        } else {
            const originalRefs = engine.refsFor;
            // Two cast references plus one last-frame ingredient fit the composer.
            if (n > 1) engine.refsFor = scene => originalRefs.call(engine, scene).filter(ref => ref.kind !== 'place').slice(0, 2);
            try {
                engine.refsOnClip1 = true;
                const submittedPrompt = n === 1 ? prompt : require('./extend_prompts').immediateContinuation(prompts[n]);
                await engine.prepareScene1({ ...source, veo3_prompt: submittedPrompt }, {
                    sceneNumber: n,
                    frame: n > 1 ? framePath(n - 1) : null,
                    beforeSubmit(before) { checkpoint[n] = { hash, before }; save(); },
                    onCompleted(tile) { checkpoint[n].tile = tile; save(); },
                });
            } finally { engine.refsFor = originalRefs; }
            if (!checkpoint[n]?.tile) stop('The completed clip could not be verified by asset ID.');
        }
        await saveMedia(engine, videoPath(n), framePath(n));
        log('Saved ' + label(n) + ' and its last frame.');
    }
    if (engine.opts.join) {
        const files = Array.from({ length: engine.toScene }, (_, index) => videoPath(index + 1));
        if (!files.every(f => fs.existsSync(f))) stop('The sequence is incomplete. Available clips are preserved.');
        execFileSync(process.execPath, [path.join(__dirname, 'join_clips.js'), folder, '--order',
            files.map(f => path.basename(f)).join(','), '--out', path.join(folder, 'Joined.mp4'),
            '--story-json', engine.jsonFilePath], { stdio: 'inherit' });
    }
    log('Last-frame Ingredients clips: ' + folder);
}

module.exports = { run, extractFrame };
