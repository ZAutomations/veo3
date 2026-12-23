const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const first = require('./ingredients_first_clip');

const stop = message => { throw Error('RECOVERY_REVIEW_REQUIRED: ' + message); };

async function saveMedia(engine, dest, frame, log) {
    const handle = await engine.page.waitForFunction(() => {
        const videos = [...document.querySelectorAll('video')].filter(v => v.offsetWidth && v.readyState >= 1);
        return videos.length === 1 && /^https:\/\//.test(videos[0].currentSrc)
            ? { url: videos[0].currentSrc, seconds: videos[0].duration } : null;
    }, { timeout: 45000 });
    const media = await handle.jsonValue();
    await handle.dispose();
    if (!Number.isFinite(media.seconds) || Math.abs(media.seconds - engine.sceneSeconds) > 0.5) {
        stop(`The selected video duration (${media.seconds}s) did not match the requested scene duration (${engine.sceneSeconds}s).`);
    }
    const temp = dest + '.' + process.pid + '.part';
    const { playableVideo } = require('./download_media_validation');
    const validate = (file = temp) => {
        const result = playableVideo(file);
        if (!result.ok || Math.abs(result.duration - engine.sceneSeconds) > 0.5) {
            throw Error('Downloaded clip is incomplete or has the wrong duration.');
        }
    };
    try {
        await downloadOriginalInBrowser(engine, temp, validate);
    } catch {
        log('Flow’s browser download did not validate. Downloading the same editor source with resumable transfer.');
        const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
        const raw = temp + '.http';
        let complete = false;
        for (let attempt = 0; attempt < 3 && !complete; attempt++) {
            try {
                execFileSync(curl, ['--fail', '--silent', '--show-error', '--location', '--proto', '=https',
                    '--proto-redir', '=https', '--connect-timeout', '10', '--max-time', '35',
                    '--continue-at', '-', '--output', raw, '--', media.url],
                { timeout: 40000, stdio: 'pipe', windowsHide: true });
            } catch (error) {
                if (error.status === 33 && fs.existsSync(raw)) fs.unlinkSync(raw);
            }
            try {
                validate(raw);
                fs.renameSync(raw, temp);
                complete = true;
            } catch {
                if (attempt < 2) log('Transfer is incomplete; resuming the existing partial download.');
            }
        }
        if (!complete) throw Error('FLOW_DOWNLOAD_RETRY: The generated clip is saved in Flow, but its media transfer did not validate. Retry will only download this clip.');
    }
    fs.renameSync(temp, dest);
    extractFrame(dest, frame);
}

async function downloadOriginalInBrowser(engine, temp, validate) {
    const directory = fs.mkdtempSync(path.join(require('os').tmpdir(), 'veo-original-'));
    const browserSession = await engine.browser.target().createCDPSession();
    const { menuItems, chooseOriginal } = require('./single_clip_omni_upscaled');
    const page = engine.page;
    let guid, status;
    browserSession.on('Browser.downloadWillBegin', event => {
        if (guid && guid !== event.guid) status = 'ambiguous';
        else guid = event.guid;
    });
    browserSession.on('Browser.downloadProgress', event => {
        if (event.guid === guid && status !== 'ambiguous') status = event.state;
    });
    try {
        await browserSession.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: directory, eventsEnabled: true });
        await page.bringToFront();
        if (!(await page.evaluate(menuItems)).some(item => /original size/i.test(item.text))) {
            await page.click('button[aria-label="Download media"]');
        }
        await page.waitForFunction(() => [...document.querySelectorAll('.cdk-overlay-container button,.cdk-overlay-container [role="menuitem"]')]
            .some(button => /original size/i.test(button.innerText)), { timeout: 10000 });
        const option = chooseOriginal(await page.evaluate(menuItems), 360);
        await require('./download_menu_click').clickDownloadOption(page, option.text);
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline && status !== 'ambiguous') {
            if (guid && (status === 'completed' || status === 'canceled')) {
                const candidate = path.join(directory, guid + (status === 'canceled' ? '.crdownload' : ''));
                if (fs.existsSync(candidate)) {
                    fs.copyFileSync(candidate, temp);
                    validate();
                    return;
                }
                if (status === 'canceled') break;
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        throw Error('Flow original download did not finish.');
    } finally {
        await browserSession.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false }).catch(() => {});
        await browserSession.detach().catch(() => {});
        // Remove only artifacts written into this uniquely created transfer folder.
        for (const name of fs.readdirSync(directory)) {
            try { fs.unlinkSync(path.join(directory, name)); } catch {}
        }
        try { fs.rmdirSync(directory); } catch {}
    }
}

function extractFrame(video, frame) {
    const temp = frame + '.part.png';
    // Decode through the final displayed frame, including variable frame rate clips.
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-sseof', '-1', '-i', video, '-an',
        '-vf', 'reverse', '-frames:v', '1', temp], { timeout: 30000, stdio: 'pipe' });
    fs.renameSync(temp, frame);
}

function validateStory(engine) {
    if (!/omni/i.test(engine.opts.videoModel || '')) stop('Last-frame Ingredients requires Omni Flash 1.2.');
}

function scenePrompt(engine, n) {
    const scene = engine.scenes[n - 1];
    if (n === 1) return scene.veo3_prompt;
    const spokenStory = engine.story.narration_scope === 'dialogue' ||
        engine.story.narrated !== false || engine.scenes.some(s => s.dialogue?.length);
    // A frame ingredient carries no audio. Use the complete per-scene prompt
    // for spoken stories so dialogue, native narration and sound cues survive.
    const next = spokenStory ? scene.veo3_prompt : engine.extendPrompts?.[n] || scene.veo3_prompt;
    if (!String(next || '').trim()) stop(`Scene ${n} has no prompt for last-frame continuation.`);
    return 'The last-frame ingredient shows the exact opening composition. Match it before continuing.\n' + next;
}

async function run(engine, log) {
    validateStory(engine);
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
    for (let n = engine.opts.resumeAuto ? 1 : engine.fromScene; n <= engine.toScene; n++) {
        const source = engine.scenes[n - 1];
        const prompt = scenePrompt(engine, n);
        const hash = require('crypto').createHash('sha256').update(prompt).digest('hex');
        if (checkpoint[n] && checkpoint[n].hash !== hash) stop('The saved scene prompt changed. Start a new Flow project for this revision.');
        if (fs.existsSync(videoPath(n))) {
            if (!checkpoint[n]?.tile) stop('The local clip has no verified Flow identity.');
            if (!fs.existsSync(framePath(n))) extractFrame(videoPath(n), framePath(n));
            log('Reused ' + label(n));
            continue;
        }
        if (n > 1 && !fs.existsSync(framePath(n - 1))) stop('Previous scene’s verified last frame is missing.');
        const savedEditor = checkpoint[n]?.tile?.ready && checkpoint[n]?.editorUrl;
        const editorPrefix = project + '/';
        if (savedEditor && savedEditor.startsWith(editorPrefix) && engine.isEditorUrl(savedEditor)) {
            if (engine.page.url() !== savedEditor) await engine.page.goto(savedEditor, { waitUntil: 'domcontentloaded' });
            await engine.waitForEditorReady();
            await saveMedia(engine, videoPath(n), framePath(n), log);
            log('Saved ' + label(n) + ' and its last frame from the verified editor checkpoint.');
            continue;
        }
        if (engine.page.url() !== project) await engine.page.goto(project, { waitUntil: 'domcontentloaded' });
        await engine.page.waitForSelector('.ProseMirror,[contenteditable="true"]', { timeout: 30000 });
        const submit = async (submittedPrompt, revisionNumber=0) => {
            const standaloneRevision = revisionNumber > 0;
            const savedRefs = engine.refsFor;
            if (standaloneRevision) engine.refsFor = () => [];
            else if (n > 1) engine.refsFor = scene => savedRefs.call(engine, scene).filter(ref => ref.kind !== 'place').slice(0, 2);
            try {
                engine.refsOnClip1 = true;
                await engine.prepareScene1({ ...source, veo3_prompt: submittedPrompt }, {
                    sceneNumber: n,
                    standaloneRevision,
                    frame: n > 1 && !standaloneRevision ? framePath(n - 1) : null,
                    beforeSubmit(before) {
                        checkpoint[n] = { hash, before, revisionAttempted: standaloneRevision, revisionAttempts: revisionNumber };
                        if (standaloneRevision) checkpoint[n].revisionPrompt = submittedPrompt;
                        save();
                    },
                    onCompleted(tile) { checkpoint[n].tile = tile; save(); },
                });
            } finally { engine.refsFor = savedRefs; }
            if (!checkpoint[n]?.tile) stop('The completed clip could not be verified by asset ID.');
        };
        try {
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
                const opening = n === 1 && engine.story.preset_id === 'reference-emotional-fantasy-drama'
                    && engine.story.narrated === false && !source.dialogue?.length
                    ? [
                        `One ${engine.sceneSeconds}-second ${engine.opts.aspect || engine.story.aspect || '9:16'} original cinematic fantasy scene.`,
                        engine.story.reference_preset?.style || 'Cinematic 3D fantasy with readable character reactions.',
                        engine.story.place?.description,
                        source.start_state,
                        ...(source.shots || []).map(shot => `${shot.start_seconds}–${shot.end_seconds}s: ${shot.visual}`),
                        source.end_state,
                        'Environmental sound: ' + (source.sound_context || 'Natural ambience.'),
                        'Maintain the approved original character designs. No narration, dialogue, singing, music, logos or on-screen text.',
                    ].filter(Boolean).join('\n')
                    : prompt;
                await submit(n === 1 ? opening : prompt);
            }
        } catch (initialError) {
            let error = initialError;
            while (!checkpoint[n]?.tile) {
                const receipt = checkpoint[n];
                if (!receipt || !require('./ingredients_revision_author').isPolicyRefusal(error.failedTile?.failureReason)) throw error;
                const attempts = receipt.revisionAttempts ?? (receipt.revisionAttempted ? 1 : 0);
                if (attempts >= 2) stop(`Scene ${n}: Flow refused both original revisions. Review the scene and its references before continuing.`);
                if (attempts && !receipt.revisionPrompt) throw error;
                const attempt = attempts + 1;
                const revisionsPath = path.join(engine.storyDir, 'ingredients_revisions.json');
                const revisions = fs.existsSync(revisionsPath) ? JSON.parse(fs.readFileSync(revisionsPath, 'utf8')) : {};
                const cachedPath = path.join(folder, label(n) + (attempt === 1 ? '-authored-revision.json' : '-authored-revision-2.json'));
                const cached = fs.existsSync(cachedPath) ? JSON.parse(fs.readFileSync(cachedPath, 'utf8')) : null;
                const valid = entry => entry?.mode === 'original-environment-insert' &&
                    entry.sourceHash === hash && typeof entry.prompt === 'string' && !!entry.prompt.trim();
                let revision = attempt === 1 && valid(revisions[n]) ? revisions[n] : valid(cached) ? cached : null;
                if (!revision) {
                    log(`Scene ${n}: asking the configured revision model to author an original environment insert for the confirmed refusal.`);
                    const author = require('./ingredients_revision_author');
                    const options = {
                        story: engine.story, sceneNumber: n, aspect: engine.opts.aspect || engine.story.aspect || '9:16',
                        seconds: engine.sceneSeconds, sourceHash: hash, refusal: error.failedTile.failureReason,
                        previousRevision: receipt.revisionPrompt,
                    };
                    if (engine.story.narrated === false && !source.dialogue?.length) {
                        revision = await author.authorRevision(options);
                    } else {
                        if (attempt > 1) stop(`Scene ${n}: the narrated or dialogue revision was refused. Review the exact spoken content.`);
                        const replacement = await author.authorVidsRevision(options);
                        if (!replacement) stop(`Scene ${n}: MCP could not preserve the approved audio in a compliant revision.`);
                        revision = {mode:'original-environment-insert', sourceHash:hash, prompt:replacement};
                    }
                    const temp = cachedPath + '.' + process.pid + '.tmp';
                    fs.writeFileSync(temp, JSON.stringify(revision, null, 2));
                    fs.renameSync(temp, cachedPath);
                }
                if (attempt === 2 && !require('./ingredients_revision_author').materiallyDifferent(receipt.revisionPrompt, revision.prompt)) {
                    stop(`Scene ${n}: the proposed second revision is too similar to the previous submission.`);
                }
                const tiles = await first.snapshot(engine.page);
                let existing;
                let refusalConfirmed = false;
                try {
                    existing = first.newlyCompleted(tiles, checkpoint[n].before, n, { reconcileReload: true });
                } catch (latest) {
                    const oldFailure = error.failedTile;
                    const currentFailure = latest.failedTile;
                    if (!currentFailure || currentFailure.failureReason !== oldFailure.failureReason ||
                        (currentFailure.assetTitle || '') !== (oldFailure.assetTitle || '')) throw latest;
                    refusalConfirmed = true;
                }
                if (existing) {
                    checkpoint[n].tile = existing;
                    save();
                    await first.openCompleted(engine, existing, { log });
                } else {
                    if (tiles.some(tile => tile.busy)) stop(`Scene ${n}: Flow has an active generation. No revised prompt was submitted.`);
                    if (!refusalConfirmed) {
                        stop(`Scene ${n}: the verified refusal is no longer visible. No revised prompt was submitted.`);
                    }
                    log(`Scene ${n}: submitting original revision ${attempt}/2 after Flow's confirmed policy refusal.`);
                    try { await submit(revision.prompt, attempt); }
                    catch (nextError) {
                        if (checkpoint[n]?.revisionAttempts !== attempt) throw nextError;
                        error = nextError;
                    }
                }
            }
        }
        if (engine.page.url().startsWith(editorPrefix) && engine.isEditorUrl(engine.page.url())) {
            checkpoint[n].editorUrl = engine.page.url();
            save();
        }
        await saveMedia(engine, videoPath(n), framePath(n), log);
        log('Saved ' + label(n) + ' and its last frame.');
    }
    if (engine.opts.join) {
        const files = Array.from({ length: engine.toScene }, (_, index) => videoPath(index + 1));
        if (!files.every(f => fs.existsSync(f))) stop('The sequence is incomplete. Available clips are preserved.');
        const { storyTitleBase, fullVoiceoverMediaFolder } = require('./story_output_name');
        const output = path.join(fullVoiceoverMediaFolder(engine.jsonFilePath), storyTitleBase(engine.jsonFilePath) + '.mp4');
        execFileSync(process.execPath, [path.join(__dirname, 'join_clips.js'), folder, '--order',
            files.map(f => path.basename(f)).join(','), '--out', output,
            '--story-json', engine.jsonFilePath], { stdio: 'inherit' });
    }
    log('Last-frame Ingredients clips: ' + folder);
}

module.exports = { run, extractFrame, validateStory, scenePrompt };
