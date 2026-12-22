const fs = require('node:fs');
const path = require('node:path');
const {safeTitle, local: localThumbnail, valid: validThumbnail} = require('./story_thumbnail');
const {spawn, execFileSync} = require('node:child_process');
const {connectAutomationBrowser} = require('./automation_browser');
const accountManager = require('./account_manager');
const standalone = process.argv.includes('--standalone-vids');
const {promptForScene} = require('./single_scene_prompts');
const homeUrl = 'https://docs.google.com/videos/u/0/';
const editor = '[contenteditable="true"][role="textbox"][aria-label^="Describe your video"]';

const extendEditor = '[contenteditable="true"][role="textbox"][aria-label^="Add your video, then describe what happens next"]';
const {isPolicyRefusal, authorVidsRevision} = require('./ingredients_revision_author');
const actionLabels = {extend:'Extend', insert:'Insert', download:'Download as MP4'};

const projectUrl = /^https:\/\/docs\.google\.com\/videos\/(?:u\/\d+\/)?d\//;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function isNavigationError(error) {
    return /execution context was destroyed|cannot find context with specified id|execution context is not available|inspected target navigated/i.test(error.message);
}

async function readStable(read, timeout = 10000) {
    const deadline = Date.now() + timeout;
    for (;;) {
        try { return await read(); }
        catch (error) {
            if (!isNavigationError(error) || Date.now() >= deadline) throw error;
            await pause(350);
        }
    }
}

async function clickTransition(control) {
    try { await control.click(); }
    catch (error) {
        if (!isNavigationError(error)) throw error;
        console.log('Google Vids navigated during the click. Checking the destination.');
    }
}

async function insertPrompt(page, text) {
    const session = await page.createCDPSession();
    try {
        await session.send('Input.insertText', {text});
    } finally {
        await session.detach().catch(() => {});
    }
}

async function fillOpeningPrompt(tab, prompt, rejected = []) {
    const existing = await readStable(async () => {
        if (!projectUrl.test(tab.url()) || tab.isClosed()) return null;
        const box = await tab.$(editor);
        if (!box || !await box.isVisible()) return null;
        return box.evaluate(el => el.innerText.trim());
    });
    if (existing === null) return false;
    const normalized = value => value.replace(/\s+/g, ' ').trim();
    if (normalized(existing) === normalized(prompt)) return true;
    if (existing && !rejected.some(entry => normalized(entry.group).startsWith(normalized(existing)))) {
        throw Error('The prompt box already contains different text.');
    }
    await tab.bringToFront();
    try {
        await tab.click(editor);
        await readStable(() => tab.evaluate(selector => {
            const box = [...document.querySelectorAll(selector)].find(el => el.getClientRects().length);
            if (!box) throw Error('The Google Vids editor is no longer visible.');
            box.focus();
            if (document.activeElement !== box) throw Error('The Google Vids editor did not accept focus.');
            const range = document.createRange();
            range.selectNodeContents(box);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
        }, editor));
        await insertPrompt(tab, prompt);
    } catch (error) {
        if (!isNavigationError(error)) throw error;
    }
    const written = await readStable(() => tab.$eval(editor, el => el.innerText || el.textContent));
    if (normalized(written) !== normalized(prompt)) {
        throw Error('The project changed while filling the prompt. Review the open Vids editor before continuing.');
    }
    return true;
}

async function singleControl(page, selector, label, latest = false) {
    const candidates = await page.$$(selector);
    const matching = [];
    for (const candidate of candidates) {
        if (await candidate.isVisible() && await candidate.evaluate((el, text) =>
            (!text || el.textContent.trim() === text) &&
            !el.closest('[disabled],[aria-disabled="true"]'), label)) matching.push(candidate);
    }
    if (latest && matching.length) return matching.at(-1);
    if (matching.length !== 1) throw Error(`Expected one visible ${label || selector} control. Keep the intended clip or menu open.`);
    return matching[0];
}

function continuation(story, index) {
    const previous = story.scenes[index - 1];
    const scene = story.scenes[index];
    const seconds = Math.min(10, Number(story.scene_seconds) || 8);
    const originalSeconds = Number(story.scene_seconds) || 8;
    const scaled = value => Number((value * seconds / originalSeconds).toFixed(2));
    return [
        `Add ${seconds} seconds of new action after the selected source's actual last frame. Begin from its exact visible positions and movement direction. Keep the camera, framing, lighting, location, faces, outfits, and props continuous.`,
        previous.end_state ? `Prior planned ending: ${previous.end_state}. Use the actual source ending if it differs.` : '',
        ...(scene.shots || []).map(shot => `${scaled(shot.start_seconds)}â€“${scaled(shot.end_seconds)}s: ${shot.visual}`),
        !scene.shots?.length ? scene.narrative_context || '' : '',
        scene.script_line ? `Narration: ${scene.script_line}` : '',
        ...(scene.dialogue || []).map(turn => `${turn.speaker}: ${turn.line}`),
        scene.sound_context || scene.sound || '',
        scene.end_state ? `Final frame: ${scene.end_state}` : '',
    ].filter(Boolean).join('\n');
}

async function progressSnapshot(page) {
    return readStable(() => page.evaluate(() => {
        const visible = element => !!element.getClientRects().length && !element.closest('[aria-hidden="true"]');
        const progress = [...document.querySelectorAll('[id^="progress-percentage-"]')].find(visible);
        const active = !!progress || [...document.querySelectorAll('button,[role="button"]')].some(element =>
            visible(element) && /^cancel all$/i.test((element.getAttribute('aria-label') || element.textContent).trim()));
        const ready = Math.max(
            [...document.querySelectorAll('[aria-label^="Generated video:"]')].filter(visible).length,
            [...document.querySelectorAll('.javascriptMaterialdesignGm3WizButtonFilled-button__label')]
                .filter(element => visible(element) && element.textContent.trim() === 'Insert').length
        );
        const text = document.body.innerText;
        const progressValue = progress?.getAttribute('aria-valuenow');
        const percent = active && progressValue != null ? Number(progressValue) : active ? [...text.matchAll(/^\s*(\d{1,3})%\s*$/gm)].map(match => Number(match[1]))
            .find(value => value >= 0 && value <= 100) : undefined;
        const badge = document.querySelector('#vids-progress-indicator-badge');
        const failures = [...document.querySelectorAll('[class$="FailedvideogenerationthumbnailErrorMessage"]')]
            .filter(visible).map(element => {
                const group = element.closest('[class~="appsDocsAiGenerativeaiVideoUiSidebarWizVideogenerationthumbnailsGroup"]');
                return {message:element.textContent.trim(), group:group?.innerText || ''};
            });
        return {active, ready, percent, exportStatus: badge?.getAttribute('aria-label') || '',
            failures, failure: failures.at(-1)?.message || text.split('\n').findLast(line => /^(?:Couldn't generate|Failed to generate|You've reached your .*limit|Video generation failed|That request looks like it goes against our terms|(?:Your |This )?(?:request|prompt) violates? (?:our |the )?(?:content )?polic(?:y|ies))[.! ]/i.test(line.trim())) || ''};
    }));
}

async function watchProgress(page, {mode = 'generation', baseline, waitForStart = false, onRenderStarted} = {}) {
    const deadline = Date.now() + 12 * 60000;
    const startDeadline = Date.now() + 90000;
    let started = false, last = '', inactiveSince = 0;
    while (Date.now() < deadline) {
        if (page.isClosed()) throw Error('The Google Vids project tab was closed.');
        const state = await progressSnapshot(page);
        if (mode === 'export') {
            if (/has exported/i.test(state.exportStatus)) {
                console.log('Google Vids reports that MP4 export finished. Check Chrome for the downloaded file.');
                return;
            }
            if (/failed|error/i.test(state.exportStatus)) throw Error(state.exportStatus);
        } else {
            if (!state.active && state.failure && (state.failure !== baseline?.failure ||
                state.failures.length > (baseline?.failures.length || 0))) {
                throw Object.assign(Error(state.failure), {rejectedPrompt:isPolicyRefusal(state.failure)});
            }
            if (state.active) {
                if (!started && onRenderStarted) await onRenderStarted();
                started = true;
                inactiveSince = 0;
            }
            if (!state.active && state.ready > (baseline?.ready || 0)) {
                console.log('Google Vids clip ready.');
                return;
            }
            if (started && !state.active) {
                inactiveSince ||= Date.now();
                if (Date.now() - inactiveSince > 12000) throw Error(state.failure || 'Generation stopped without a new clip. Check the Vids result card.');
            }
        }
        const message = mode === 'export' ? state.exportStatus || 'Waiting for MP4 export status.'
            : state.active ? `Generating${state.percent === undefined ? '' : ` Â· ${state.percent}%`}.`
            : started ? 'Waiting for the generated result to appear.'
            : waitForStart ? 'Waiting for you to press Generate in Google Vids.'
            : 'Waiting for Google Vids to acknowledge generation.';
        if (message !== last) {
            console.log('Google Vids: ' + message);
            last = message;
        }
        if (!started && Date.now() >= startDeadline && mode === 'generation') {
            if (waitForStart) {
                console.log('No new generation detected. Use Watch progress to follow an open Vids project.');
                return;
            }
            throw Error('No new generation detected during the watch window.');
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
    throw Error('Google Vids is still processing. Check the project or start Watch progress again.');
}

async function readVidsQuota(page, {keepOpen = false} = {}) {
    const trigger = '[aria-label^="Generation settings:"]';
    const menu = '[role="dialog"][aria-label="Generation settings"]';
    const open = await page.$(menu).then(dialog => dialog?.isVisible());
    if (!open) await (await singleControl(page, trigger)).click();
    try {
        await page.waitForSelector(menu, {visible:true,timeout:10000});
        const result = await page.waitForFunction(selector => {
            const dialog = document.querySelector(selector);
            const values = new Set();
            for (const element of dialog?.querySelectorAll('button,[aria-label],[role="tooltip"]') || []) {
                const label = element.getAttribute('aria-label') || element.textContent || '';
                const match = label.match(/\byou have\s+([\d,]+)\s*(?:seconds?|s)\s+(?:left|remaining)\b/i)
                    || label.match(/\b([\d,]+)\s*(?:seconds?|s)\s+(?:left|remaining)\b/i);
                if (match) values.add(Number(match[1].replace(/,/g, '')));
            }
            return values.size === 1 ? {seconds:[...values][0]} : false;
        }, {timeout:10000}, menu).catch(() => { throw Error('Google Vids did not expose a remaining-seconds balance. No generation submitted.'); });
        return (await result.jsonValue()).seconds;
    } finally {
        if (!open && !keepOpen) {
            await page.keyboard.press('Escape');
            await page.waitForSelector(menu, {hidden:true,timeout:10000});
        }
    }
}

async function applySettings(page, {seconds, aspect, resolution}) {
    const ratio = aspect === '9:16' ? 'Portrait' : 'Landscape';
    const trigger = '[aria-label^="Generation settings:"]';
    const menu = '[role="dialog"][aria-label="Generation settings"]';
    const button = await singleControl(page, trigger);
    const matches = label => label.includes(resolution) && label.includes(ratio)
        && label.includes(`, ${seconds} seconds`) && label.includes('1 variation');
    if (!matches(await button.evaluate(el => el.getAttribute('aria-label')))) {
        if (!await page.$(menu).then(dialog => dialog?.isVisible())) await button.click();
        await page.waitForSelector(menu, {visible:true,timeout:10000});
        const label = () => page.$eval(trigger, el => el.getAttribute('aria-label'));
        if (!(await label()).includes(ratio)) {
            await (await singleControl(page, `${menu} [aria-label="Aspect ratio"] [role="radio"]`, ratio)).click();
        }
        if (!(await label()).includes(resolution)) {
            const resolutions = `${menu} [role="menu"][aria-label="Resolution"]`;
            const dropdown = await page.waitForSelector(resolutions, {timeout:10000});
            if (!await dropdown.isVisible()) {
                const anchor = await dropdown.evaluateHandle(element =>
                    element.closest('[class*="menu-surface--anchor"]')?.querySelector('button[aria-haspopup]'));
                const control = anchor.asElement();
                if (!control) throw Error('The Google Vids Resolution dropdown button is unavailable.');
                await control.click();
            }
            const option = await page.waitForFunction((selector, quality) =>
                [...document.querySelectorAll(selector + ' [role="menuitemradio"]')].find(element =>
                    element.getClientRects().length && (element.getAttribute('aria-label') || element.innerText).trim() === quality),
            {timeout:10000}, resolutions, resolution);
            await option.asElement().click();
            await page.waitForFunction((selector, quality) =>
                document.querySelector(selector)?.getAttribute('aria-label').includes(quality),
            {timeout:10000}, trigger, resolution);
        }
        if (!(await label()).includes(`, ${seconds} seconds`)) {
            const slider = await singleControl(page, `${menu} [aria-label="Video duration"]`);
            await slider.evaluate((element, target) => {
                if (!(element instanceof HTMLInputElement) || element.type !== 'range' ||
                    target < Number(element.min) || target > Number(element.max)) {
                    throw Error(`Google Vids could not select a ${target}-second duration.`);
                }
                element.value = String(target);
                element.dispatchEvent(new Event('input', {bubbles:true}));
                element.dispatchEvent(new Event('change', {bubbles:true}));
            }, seconds);
        }
        await page.waitForFunction((selector, quality, orientation, duration) => {
            const value = document.querySelector(selector)?.getAttribute('aria-label') || '';
            return value.includes(quality) && value.includes(orientation) &&
                value.includes(`, ${duration} seconds`) && value.includes('1 variation');
        }, {timeout:5000}, trigger, resolution, ratio, seconds);
        if (!matches(await label())) throw Error(`Google Vids settings did not confirm ${seconds}s, ${ratio}, ${resolution}, and one variation.`);
    }
    if (await page.$(menu).then(dialog => dialog?.isVisible())) {
        await page.keyboard.press('Escape');
        await page.waitForSelector(menu, {hidden:true,timeout:10000});
    }
    console.log(`Google Vids settings verified: ${seconds}s, ${aspect}, ${resolution}, one variation.`);
}

async function projectAction(page, mode, prompt, settings, submit = false, beforeSubmit = () => {}, sourceClip, sourceCardIndex = sourceClip === undefined ? -1 : sourceClip - 1, onRenderStarted) {
    if (mode !== 'watch') await page.bringToFront();
    const cardLabel = '.javascriptMaterialdesignGm3WizButtonFilled-button__label';
    if (mode === 'watch') {
        const baseline = await progressSnapshot(page);
        if (!baseline.active && baseline.ready && !baseline.failure) {
            console.log(`Google Vids: ${baseline.ready} generated clip(s) ready to insert.`);
            return;
        }
        await watchProgress(page, {baseline, waitForStart:true});
        return;
    }
    if (mode === 'download') {
        const menu = await singleControl(page, '[aria-label="Quick sharing actions"]');
        if (await menu.evaluate(el => el.getAttribute('aria-expanded') !== 'true')) await menu.click();
        await page.waitForFunction(() => [...document.querySelectorAll('span')].some(el =>
            el.textContent.trim() === 'Download as MP4' && el.getClientRects().length), {timeout:10000});
        const download = await singleControl(page, 'span', actionLabels.download);
        beforeSubmit();
        await clickTransition(download);
        console.log('Google Vids MP4 download requested. Watching export status.');
        await watchProgress(page, {mode:'export'});
        return;
    }
    if (mode === 'insert') {
        const empty = await page.evaluate(() => {
            const selected = document.querySelector('.appsFlixTimelineSceneItemActiveOuterBorder');
            const thumbnail = selected?.closest('[data-slide-page-id]');
            const slide = thumbnail?.querySelector('[id^="filmstrip-slide-"]');
            return !!slide && [...slide.children].every(child =>
                child.tagName === 'path' || child.id === slide.id + '-bg');
        });
        if (!empty) await clickTransition(await singleControl(page, '[aria-label="New scene (Ctrl+M)"]:not(#newSceneButton)'));
        try {
            await clickTransition(await readStable(() => singleControl(page, cardLabel, actionLabels.insert, true)));
        } catch (error) {
            throw Error(`New scene was requested. Check the timeline before retrying: ${error.message}`);
        }
        console.log('Insert clicked. Check placement and trim any repeated footage before exporting the Vids timeline.');
        return;
    }
    const dialogSelector = '[role="dialog"][aria-label="Select a 10-second segment to extend"]';
    if (await page.$(dialogSelector).then(dialog => dialog?.isVisible())) {
        await clickTransition(await singleControl(page, `${dialogSelector} [aria-label="Close dialog"]`));
    }
    if (await page.$(extendEditor).then(box => box?.isVisible())) {
        const state = await progressSnapshot(page);
        const draft = await page.$eval(extendEditor, box => box.innerText.replace(/\s+/g, ' ').trim());
        const completedDraft = draft && await page.$$eval('video[aria-label^="Generated video:"]', (cards, text) =>
            cards.some(card => card.getAttribute('aria-label').replace(/\s+/g, ' ').trim()
                .startsWith('Generated video: ' + text + ',')), draft);
        if (draft && !completedDraft && draft !== prompt.replace(/\s+/g, ' ').trim() && !state.failures.some(entry =>
            entry.group.replace(/\s+/g, ' ').trim().startsWith(draft))) {
            throw Error('The Extend editor contains a different draft. Clear that draft before selecting a fresh source.');
        }
        await clickTransition(await singleControl(page, 'button[aria-label="Create"]'));
        const confirmation = await page.waitForFunction(selector => {
            const editor = document.querySelector(selector);
            if (!editor?.getClientRects().length) return true;
            const dialog = [...document.querySelectorAll('[role="dialog"]')].find(item =>
                item.getClientRects().length && item.innerText.startsWith('Switch to Create?'));
            return [...dialog?.querySelectorAll('button') || []].find(button => button.innerText.trim() === 'Switch');
        }, {timeout:10000}, extendEditor);
        if (confirmation.asElement()) await clickTransition(confirmation.asElement());
        await page.waitForSelector(extendEditor, {hidden:true,timeout:10000});
    }
    const sourceCard = await page.evaluateHandle(({index, labelSelector}) => {
        const videos = [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
            .filter(video => video.getClientRects().length);
        const video = videos.at(index);
        const card = video?.closest('[class*="SuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer"]');
        return [...card?.querySelectorAll(labelSelector) || []]
            .find(label => label.textContent.trim() === 'Extend' && label.getClientRects().length);
    }, {index:sourceCardIndex, labelSelector:cardLabel});
    const target = sourceCard.asElement();
    if (!target) throw Error('The preceding generated clip has no visible Extend control.');
    await target.evaluate(element => element.scrollIntoView({block:'center',inline:'nearest'}));
    const unobstructed = await target.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return !!hit && element.closest('button').contains(hit);
    });
    if (!unobstructed) throw Error('The preceding clip’s Extend button is covered by the sidebar header.');
    await clickTransition(target);
    const selectSegment = await page.waitForFunction(({selector,index}) => {
        const dialog = document.querySelector(selector);
        if (!dialog?.getClientRects().length) return false;
        const videos = [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
            .filter(video => video.getClientRects().length);
        const source = videos.at(index);
        if (!source?.currentSrc || ![...dialog.querySelectorAll('video')].some(video =>
            video.currentSrc === source.currentSrc)) return false;
        return [...dialog.querySelectorAll('button,[role="button"]')].find(el =>
            el.innerText.trim() === 'Select' && el.getClientRects().length);
    }, {timeout:15000}, {selector:dialogSelector,index:sourceCardIndex})
        .catch(() => { throw Error('Could not verify that the Extend preview uses the preceding generated clip.'); });
    if (selectSegment.asElement()) {
        const window = await singleControl(page, '[aria-label="Video segment selection window"]');
        const dragWindow = async direction => {
            const bounds = await window.boundingBox();
            const width = await window.evaluate(el => el.parentElement.getBoundingClientRect().width);
            const x = bounds.x + bounds.width / 2;
            const y = bounds.y + bounds.height / 2;
            await page.mouse.move(x,y);
            await page.mouse.down();
            try { await page.mouse.move(x + direction * (width - bounds.width / 2), y, {steps:14}); }
            finally { await page.mouse.up(); }
        };
        if (await window.evaluate(el => Number(el.getAttribute('aria-valuemax')) > 0)) {
            await dragWindow(-1);
            await dragWindow(1);
        }
        const atEnd = await window.evaluate(el => el.getAttribute('aria-valuenow') === el.getAttribute('aria-valuemax'));
        if (!atEnd) throw Error('Google Vids did not select the final 10 seconds of the source clip.');
        await selectSegment.asElement().click();
        console.log(`Google Vids: verified source ${sourceClip === undefined ? 'on the latest result' : 'clip ' + sourceClip} and selected its final 10 seconds.`);
    }
    const box = await page.waitForSelector(extendEditor, {visible:true,timeout:15000});
    await box.click();
    await box.evaluate((element, text) => {
        element.focus();
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        if (!document.execCommand('insertText', false, text)) throw Error('Google Vids did not accept the continuation text.');
    }, prompt);
    await page.waitForFunction((selector, text) => document.querySelector(selector)?.innerText
        .replace(/\s+/g,' ').trim() === text.replace(/\s+/g,' ').trim(),
    {timeout:5000}, extendEditor, prompt).catch(() => { throw Error('Could not verify the replacement Extend prompt.'); });
    await applySettings(page, settings);
    const baseline = await progressSnapshot(page);
    if (submit) {
        if (baseline.active) throw Error('A Google Vids generation is already active.');
        const generate = await singleControl(page, '[aria-label="Generate"]');
        await generate.scrollIntoView();
        const canClick = await generate.evaluate(button => {
            const rect = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        });
        if (!canClick) throw Error('Google Vids Generate is covered by another control. No submission was recorded.');
        beforeSubmit();
        await clickTransition(generate);
        await watchProgress(page, {baseline,onRenderStarted});
        return;
    }
    console.log('Extend prompt prepared. Verify the source and press Generate in Google Vids.');
    await watchProgress(page, {baseline, waitForStart:true});
}

async function applyProjectSize(page, aspect) {
    const selector = '#aspectRatioSelect';
    const caption = `${selector} [aria-label^="Video size list."]`;
    await page.waitForSelector(caption, {visible:true,timeout:20000});
    const matches = () => page.$eval(caption, (element, ratio) =>
        element.getAttribute('aria-label').includes(ratio + ' selected'), aspect);
    if (!await matches()) {
        await page.keyboard.press('Escape');
        await (await singleControl(page, `${selector} .goog-toolbar-combo-button-dropdown`)).click();
        const label = aspect === '9:16' ? 'Portrait 9:16' : 'Landscape 16:9';
        const choice = await page.waitForFunction(text => [...document.querySelectorAll('[role="menuitemradio"]')]
            .find(element => element.getClientRects().length && element.innerText.trim() === text), {timeout:10000}, label);
        await clickTransition(choice.asElement());
        await page.waitForFunction((target, ratio) => document.querySelector(target)?.getAttribute('aria-label')
            .includes(ratio + ' selected'), {timeout:10000}, caption, aspect);
    }
    console.log(`Google Vids project canvas verified: ${aspect}.`);
}

async function finishStory(page, file, count, python, title, aspect) {
    const folder = path.dirname(path.resolve(file));
    const sizeTag = aspect === '9:16' ? 'Portrait' : 'Landscape';
    const expectedSize = aspect === '9:16' ? '1080,1920' : '1920,1080';
    const videoSize = filename => execFileSync('ffprobe', ['-v','error','-select_streams','v:0',
        '-show_entries','stream=width,height','-of','csv=p=0', filename], {encoding:'utf8',windowsHide:true}).trim();
    const oldSource = path.join(folder, 'Google Vids Timeline.mp4');
    const source = fs.existsSync(oldSource) && videoSize(oldSource) === expectedSize ? oldSource
        : path.join(folder, `Google Vids Timeline ${sizeTag}.mp4`);
    const basename = safeTitle(title);
    const output = path.join(folder, `${/^Google Vids Timeline$/i.test(basename) ? basename + ' Final' : basename}.mp4`);
    const legacyOutput = path.join(folder, 'Google Vids Final.mp4');
    const thumbnail = localThumbnail(folder, title) || ['png','jpg','jpeg','webp']
        .map(ext => path.join(folder, 'thumbnail.' + ext)).find(validThumbnail);
    const stitcher = path.join(__dirname,'google_vids_stitch.py');
    const downloadFolder = path.join(folder, `.google_vids_export_${sizeTag.toLowerCase()}`);
    const requested = path.join(downloadFolder, 'export-requested');
    const call = (command, args) => new Promise((resolve, reject) => {
        const child = spawn(command, args, {stdio:'inherit', windowsHide:true});
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(Error(`Google Vids finishing command exited with code ${code}.`)));
    });
    if (fs.existsSync(output) && videoSize(output) !== expectedSize) {
        const backup = path.join(folder, `${basename} - Previous Export ${Date.now()}.mp4`);
        fs.renameSync(output, backup);
        console.log('Preserved previous export: ' + backup);
    }
    const existingFinal = [output, legacyOutput].find(candidate => fs.existsSync(candidate) && videoSize(candidate) === expectedSize);
    if (existingFinal) {
        await call('ffprobe', ['-v','error','-show_entries','format=duration','-of','csv=p=0',existingFinal]);
        if (existingFinal !== output && thumbnail) await call(python, [stitcher, output, existingFinal, '--thumbnail-end-card', thumbnail]);
        else if (existingFinal !== output) fs.linkSync(existingFinal, output);
        console.log('Google Vids final MP4 already exists: ' + output);
        return;
    }
    const timelineDurations = await page.$$eval('.punch-filmstrip-thumbnail[data-slide-page-id]', scenes =>
        scenes.map(scene => Number(scene.querySelector('.appsFlixTimelineSceneDurationLabelText')?.textContent)));
    const clipDurations = await page.$$eval('video[aria-label^="Generated video:"]', clips =>
        clips.filter(clip => clip.getClientRects().length).map(clip => clip.duration));
    const durations = timelineDurations.map((duration,index) =>
        Math.abs(clipDurations[index] - duration) < .06 ? clipDurations[index] : duration);
    if (durations.length !== count || durations.some(seconds => !Number.isFinite(seconds) || seconds <= 0)) {
        throw Error('Could not measure the full Google Vids timeline before export.');
    }
    if (!fs.existsSync(source)) {
        fs.mkdirSync(downloadFolder, {recursive:true});
        const downloaded = () => fs.readdirSync(downloadFolder).filter(name => /\.mp4$/i.test(name));
        if (!downloaded().length && !fs.existsSync(requested)) {
            const session = await page.createCDPSession();
            try {
                await session.send('Browser.setDownloadBehavior', {behavior:'allow',downloadPath:downloadFolder});
                await projectAction(page, 'download', null, null, false, () => {
                    fs.writeFileSync(requested, page.url(), {flag:'wx'});
                });
                const deadline = Date.now() + 120000;
                while (!downloaded().length && Date.now() < deadline) await pause(1500);
            } finally {
                await session.send('Browser.setDownloadBehavior', {behavior:'default'}).catch(() => {});
                await session.detach().catch(() => {});
            }
        } else {
            const deadline = Date.now() + 120000;
            while (!downloaded().length && Date.now() < deadline) await pause(1500);
        }
        const files = downloaded();
        if (files.length !== 1) throw Error('Google Vids timeline download could not be verified. The saved export request is preserved.');
        const candidate = path.join(downloadFolder, files[0]);
        await call('ffprobe', ['-v','error','-show_entries','format=duration','-of','csv=p=0',candidate]);
        if (videoSize(candidate) !== expectedSize) throw Error(`Google Vids export did not match the requested ${sizeTag} canvas.`);
        fs.renameSync(candidate, source);
    }
    if (videoSize(source) !== expectedSize) throw Error(`Saved Google Vids timeline is not ${expectedSize.replace(',', '×')}.`);
    const work = thumbnail && count > 1 ? fs.mkdtempSync(path.join(folder, '.vids-end-card-')) : null;
    const stitched = work ? path.join(work, 'stitched.mp4') : output;
    try {
        if (count > 1) {
        let cumulative = 0;
        const starts = durations.slice(0,-1).map(duration => (cumulative += duration).toFixed(3)).join(',');
            await call(python, [stitcher, stitched, source,'--scene-starts',starts,'--extend-prefix','10']);
        }
        if (thumbnail) await call(python, [stitcher, output, count === 1 ? source : stitched, '--thumbnail-end-card', thumbnail]);
        else {
            if (count === 1) fs.copyFileSync(source, output, fs.constants.COPYFILE_EXCL);
            console.log('Google Vids: no saved story thumbnail was available for an end card.');
        }
    } finally {
        if (work) {
            if (fs.existsSync(stitched)) fs.unlinkSync(stitched);
            fs.rmdirSync(work);
        }
    }
    console.log('Google Vids final MP4: ' + output);
}

async function trimTimelineScene(page, number, total) {
    if (number < 2) return;
    const border = `.appsFlixTimelineSceneItemBorder[aria-label="Scene ${number} of ${total}"]`;
    const scene = await singleControl(page, border);
    await scene.scrollIntoView();
    const read = () => page.$eval(border, element => {
        const thumbnail = element.closest('[data-slide-page-id]');
        const seconds = Number(thumbnail.querySelector('.appsFlixTimelineSceneDurationLabelText')?.textContent);
        const handle = thumbnail.querySelector('.appsFlixTimelineSceneHandleBackground');
        const rect = handle?.getBoundingClientRect();
        return {seconds, id:thumbnail.getAttribute('data-slide-page-id'),
            x:rect?.x + rect?.width / 2, top:rect?.y, height:rect?.height,
            width:element.getBoundingClientRect().width};
    });
    let before = await read();
    if (before.seconds === 10) return;
    for (let step = 0; before.width / before.seconds < 24 && step < 24; step++) {
        await (await singleControl(page, 'button[aria-label="Zoom in"]')).click();
        await pause(100);
        await (await singleControl(page, border)).scrollIntoView();
        before = await read();
    }
    if (!(before.seconds > 10 && before.seconds <= 21 && before.width >= 30)) {
        throw Error(`Scene ${number} has unexpected duration ${before.seconds}s or its trim handle is too small.`);
    }
    const destination = before.x + before.width * (before.seconds - 10) / before.seconds;
    const y = await page.evaluate(({x,top,height}, selector, end) => {
        const target = document.querySelector(selector);
        if (!(end < innerWidth && end > 0)) return null;
        return [.8, .5, .2].map(fraction => top + height * fraction)
            .find(at => document.elementFromPoint(x,at) === target) ?? null;
    }, before, border, destination);
    if (y === null) throw Error(`Scene ${number} left trim handle is covered or unavailable.`);
    await page.mouse.move(before.x, y);
    const ready = await page.evaluate((x,y) => {
        const hit = document.elementFromPoint(x,y);
        return !!hit && /resize/.test(getComputedStyle(hit).cursor);
    }, before.x, y);
    if (!ready) throw Error(`Scene ${number} left trim cursor is unavailable.`);
    let exact = false;
    await page.mouse.down();
    try {
        await page.mouse.move(destination, y, {steps:20});
        for (const offset of [-1, 1, -2, 2, -3, 3]) {
            if ((await read()).seconds === 10) break;
            await page.mouse.move(destination + offset, y);
        }
        exact = (await read()).seconds === 10;
    } finally {
        await page.mouse.up();
    }
    const saved = await read();
    if (saved.id !== before.id) throw Error(`Scene ${number} changed during trim.`);
    if (!exact || saved.seconds !== 10) {
        if (saved.seconds !== before.seconds) {
            const undo = await singleControl(page, '[aria-label^="Undo (Ctrl+Z)"]');
            await undo.click();
            const restored = await read();
            if (restored.id !== before.id || restored.seconds !== before.seconds) {
                throw Error(`Scene ${number} trim failed and its previous duration could not be verified after Undo.`);
            }
        }
        throw Error(`Scene ${number} could not reach an exact 10.0s trim. Previous duration preserved.`);
    }
    console.log(`Google Vids: scene ${number} left-trimmed from ${before.seconds}s to 10.0s.`);
}

async function resumeStory(page, story, end, settings, pendingSubmissions, verifiedScenes, saveRevision, saveVerifiedScene, confirmedScene) {
    await page.bringToFront();
    await page.waitForSelector('.appsFlixTimelineSceneItemBorder[aria-label]', {timeout:20000});
    await applyProjectSize(page, settings.aspect);
    const timeline = () => page.evaluate(() =>
        [...document.querySelectorAll('.punch-filmstrip-thumbnail[data-slide-page-id]')].map(thumbnail => {
            const slide = thumbnail.querySelector('[id^="filmstrip-slide-"]');
            const duration = Number(thumbnail.querySelector('.appsFlixTimelineSceneDurationLabelText')?.textContent);
            // Offscreen thumbnails can omit their video object until selected.
            // Treat non-default durations as occupied candidates; verifyMedia checks their actual source.
            if (Number.isFinite(duration) && duration > 0 && duration !== 5) return true;
            return slide ? [...slide.children].some(child => child.tagName !== 'path' && child.id !== slide.id + '-bg') : null;
        }));
    const cards = () => page.evaluate(() => [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
        .filter(video => video.getClientRects().length).map(video => video.getAttribute('aria-label')));
    const moveEmptySceneToEnd = async scenes => {
        const empty = scenes.indexOf(false);
        if (empty < 0 || empty === scenes.length - 1 || scenes.filter(value => value === false).length !== 1) return false;
        const selector = number => `.appsFlixTimelineSceneItemBorder[aria-label="Scene ${number} of ${scenes.length}"]`;
        const fit = await singleControl(page, 'button[aria-label="Zoom to fit timeline"]');
        await fit.click();
        const from = await (await singleControl(page, selector(empty + 1))).boundingBox();
        const to = await (await singleControl(page, selector(scenes.length))).boundingBox();
        if (!from || !to || from.width < 8 || to.width < 8) throw Error('Could not locate the empty timeline scene for recovery.');
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
        await page.mouse.down();
        try {
            await page.mouse.move(to.x + to.width - 2, to.y + to.height / 2, {steps:20});
        } finally {
            await page.mouse.up();
        }
        const updated = await timeline();
        if (updated.length !== scenes.length || updated.at(-1) !== false || updated.slice(0,-1).some(value => value !== true)) {
            throw Error('Could not move the unused timeline scene to the end.');
        }
        console.log('Google Vids: moved the unused scene to the end for the next clip.');
        return true;
    };
    const matches = (label, scene) => {
        const normalize = value => value.replace(/\s+/g, ' ').trim();
        return [scene.prompt, scene.alternate_prompt, scene.saved_result_prompt].filter(Boolean)
            .some(prompt => normalize(label).startsWith('Generated video: ' + normalize(prompt) + ','));
    };
    const selectScene = async (number, total) => {
        const label = `Scene ${number} of ${total}`;
        const scene = await singleControl(page, `[aria-label="${label}"]`);
        await scene.scrollIntoView();
        const point = await scene.evaluate(element => {
            const rect = element.getBoundingClientRect();
            for (const horizontal of [.5, .35, .65]) {
                for (const vertical of [.8, .5, .2]) {
                    const x = rect.x + rect.width * horizontal;
                    const y = rect.y + rect.height * vertical;
                    if (document.elementFromPoint(x,y) === element) return {x,y};
                }
            }
            return null;
        });
        if (!point) throw Error(`Timeline scene ${number} is covered by another control.`);
        await page.mouse.click(point.x, point.y);
        await page.waitForSelector(`.appsFlixTimelineSceneItemActiveOuterBorder[aria-label="${label}"]`, {timeout:10000});
    };
    const sceneMediaObject = (number, total) => page.$eval('[aria-label="Scene ' + number + ' of ' + total + '"]', element => {
        const thumbnail = element.closest('[data-slide-page-id]');
        const slide = thumbnail?.querySelector('[id^="filmstrip-slide-"]');
        const ids = [...slide?.children || []].map(item => item.id).filter(id => id && id !== slide.id + '-bg');
        return ids.length === 1 ? ids[0].replace(/^filmstrip-slide-\d+-/, '') : '';
    });
    const verifyMedia = (number, total, cardIndex, timeout = 10000) => page.waitForFunction((expected, count, index) => {
        const active = document.querySelector(`.appsFlixTimelineSceneItemBorder[aria-label="Scene ${expected} of ${count}"]`);
        if (!active) return false;
        const cards = [...document.querySelectorAll('video[aria-label^="Generated video:"]')].filter(video => video.getClientRects().length);
        const source = cards[index]?.currentSrc;
        const thumbnail = active.closest('[data-slide-page-id]');
        const timelineMedia = [...thumbnail?.querySelectorAll('[id^="filmstrip-slide-"]') || []].flatMap(object => {
            const id = object.id.replace(/^filmstrip-slide-\d+-/, '');
            return [...document.querySelectorAll(`[id="${CSS.escape('zindexedVideo-' + id)}"] video`)];
        });
        const loadedSources = new Set(timelineMedia.map(video => video.currentSrc).filter(Boolean));
        return !!source && loadedSources.size === 1 && loadedSources.has(source);
    }, {timeout}, number, total, cardIndex);
    const fitTimeline = async () => {
        const fit = await singleControl(page, 'button[aria-label="Zoom to fit timeline"]');
        await fit.click();
    };
    let verified = 0;
    await fitTimeline();
    for (;;) {
        const state = await progressSnapshot(page);
        if (state.active) {
            await watchProgress(page, {baseline:state});
            continue;
        }
        const scenes = await timeline();
        const results = await cards();
        const inserted = scenes.filter(Boolean).length;
        if (inserted && !results.length) {
            const panel = await singleControl(page, '[aria-label="Generate an AI video clip"]');
            if (await panel.evaluate(element => element.getAttribute('aria-pressed') !== 'true')) await panel.click();
            await page.waitForSelector('video[aria-label^="Generated video:"]', {visible:true,timeout:20000})
                .catch(() => { throw Error('Google Vids reopened the generation panel but did not restore its result cards. The timeline is preserved.'); });
            continue;
        }
        const resultNumbers = results.map(label => story.scenes.findIndex(scene => matches(label, scene)) + 1);
        if (resultNumbers.includes(0) || new Set(resultNumbers).size !== resultNumbers.length ||
            resultNumbers.some((number, i) => i > 0 && number !== resultNumbers[i - 1] + 1)) {
            throw Error('The visible Google Vids result cards do not form a unique consecutive sequence for this story.');
        }
        const firstResult = resultNumbers[0];
        const lastResult = resultNumbers.at(-1);
        if (!scenes.length || scenes.includes(null) || scenes.length > inserted + 1 ||
            (results.length && (firstResult > inserted + 1 || lastResult < inserted || lastResult > inserted + 1 ||
                (firstResult > 1 && firstResult > inserted)))) {
            throw Error(`Google Vids shows ${scenes.length} timeline scenes, ${inserted} occupied, and ${results.length} generated clips. The timeline could not be reconciled safely.`);
        }
        if (await moveEmptySceneToEnd(scenes)) continue;
        while (verified < inserted) {
            const clip = verified + 1;
            const cardIndex = resultNumbers.indexOf(clip);
            if (cardIndex < 0 && clip < firstResult) {
                if (clip === 1) console.log(`Google Vids: preserving ${firstResult - 1} occupied timeline scenes from before the refresh. Their result cards are unavailable.`);
                verified = clip;
                continue;
            }
            const sceneObject = await sceneMediaObject(clip, scenes.length);
            if (sceneObject && verifiedScenes.get(clip) === sceneObject) {
                verified = clip;
                continue;
            }
            if (cardIndex >= 0 && pendingSubmissions.has(clip) && sceneObject &&
                confirmedScene === clip + ':' + sceneObject) {
                saveVerifiedScene(clip, sceneObject);
                console.log('Google Vids: using the operator-confirmed timeline object for saved clip ' + clip + '.');
                verified = clip;
                continue;
            }
            const alreadyLoaded = await verifyMedia(clip, scenes.length, cardIndex, 800)
                .then(() => true, error => { if (error.name !== 'TimeoutError') throw error; return false; });
            if (!alreadyLoaded) await selectScene(clip, scenes.length);
            if (!alreadyLoaded) await verifyMedia(clip, scenes.length, cardIndex, 30000).catch(async error => {
                if (error.name !== 'TimeoutError') throw error;
                const loading = await page.evaluate(() => {
                    const active = document.querySelector('.appsFlixTimelineSceneItemActiveOuterBorder');
                    const slide = active?.closest('[data-slide-page-id]')?.querySelector('[id^="filmstrip-slide-"]');
                    return [...slide?.children || []].some(object => {
                        if (!object.id || object.id === slide.id + '-bg') return false;
                        const id = object.id.replace(/^filmstrip-slide-\d+-/, '');
                        return [...document.getElementById('editor-' + id)?.querySelectorAll('image') || []]
                            .some(image => /loading_animation\.gif/.test(image.getAttribute('href') || ''));
                    });
                });
                if (loading) {
                    throw Error(`Scene ${clip} is still loading its saved media. Recheck in the same tab to preserve Google Vids generation history.`);
                }
                throw Error(`Timeline scene ${clip} does not contain the matching generated clip. Existing footage remains available in Google Vids.`);
            });
            if (sceneObject) saveVerifiedScene(clip, sceneObject);
            verified = clip;
        }
        if (inserted >= end) {
            await trimTimelineScene(page, inserted, scenes.length);
            console.log(`Google Vids: ${inserted} clips present in the timeline.`);
            return;
        }
        if (lastResult === inserted + 1) {
            await trimTimelineScene(page, inserted, scenes.length);
            const number = inserted + 1;
            const sceneLabel = `Scene ${number} of ${number}`;
            let updated = await timeline();
            if (await moveEmptySceneToEnd(updated)) continue;
            if (updated.length === inserted && updated.every(value => value === true)) {
                await selectScene(inserted, inserted);
                const addScene = await singleControl(page, '#newSceneButton[aria-label="New scene (Ctrl+M)"]');
                await clickTransition(addScene);
                console.log(`Google Vids: waiting for the new empty scene for saved clip ${number}.`);
                await page.waitForSelector(`.appsFlixTimelineSceneItemBorder[aria-label="${sceneLabel}"]`, {timeout:15000});
                await fitTimeline();
            }
            // The scene label can appear before the filmstrip thumbnail hydrates.
            // Recheck the same timeline before allowing another insert or retry.
            const deadline = Date.now() + 15000;
            do {
                updated = await timeline();
                if (await moveEmptySceneToEnd(updated)) break;
                if (updated.length === number && updated.at(-1) === false &&
                    updated.slice(0, -1).every(value => value === true)) break;
                await pause(500);
            } while (Date.now() < deadline);
            if (updated.length === number && updated.at(-1) === true) {
                // The timeline changed while we waited. Reconcile its media from the top.
                continue;
            }
            updated = await timeline();
            if (updated.length !== number || updated.at(-1) !== false || updated.slice(0,-1).some(value => value !== true)) {
                throw Error(`Google Vids did not confirm an empty scene after clip ${inserted}. Clip ${number} remains saved for retry.`);
            }
            await selectScene(number, number);
            const insert = (await page.evaluateHandle(label => {
                const videos = [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
                    .filter(v => v.getClientRects().length && v.getAttribute('aria-label') === label);
                if (videos.length !== 1) return null;
                const card = videos[0].closest('[class*="SuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer"]');
                return [...card?.querySelectorAll('button') || []].find(b =>
                    b.innerText.trim() === 'Insert' && !b.disabled && b.getClientRects().length);
            }, results[resultNumbers.indexOf(number)])).asElement();
            if (!insert || !await page.$(`.appsFlixTimelineSceneItemActiveOuterBorder[aria-label="${sceneLabel}"]`)) {
                throw Error(`Google Vids changed the selected scene before inserting clip ${number}.`);
            }
            await clickTransition(insert);
            console.log(`Google Vids: waiting for scene ${number} to load the inserted clip.`);
            const insertDeadline = Date.now() + 30000;
            let insertedObject = '';
            while (Date.now() < insertDeadline) {
                const live = await timeline();
                if (live.length === number && live.every(value => value === true) &&
                    await page.$(`.appsFlixTimelineSceneItemActiveOuterBorder[aria-label="${sceneLabel}"]`)) {
                    insertedObject = await sceneMediaObject(number, number);
                    if (insertedObject) break;
                }
                await pause(500);
            }
            if (!insertedObject) throw Error(`Clip ${number} insert is still unverified in scene ${number}. The generated clip is saved.`);
            saveVerifiedScene(number, insertedObject);
            verified = number;
            console.log(`Google Vids: verified clip ${number} in timeline scene ${number}.`);
            continue;
        }
        if (lastResult !== inserted || inserted === 0) throw Error('Generate the opening clip before continuing this Vids project.');
        const scene = story.scenes[inserted];
        const rejectionFor = prompt => state.failures.find(entry =>
            entry.group.replace(/\s+/g, ' ').trim().startsWith(prompt.replace(/\s+/g, ' ').trim()));
        const rejected = rejectionFor(scene.prompt);
        const next = inserted + 1;
        if (rejected && isPolicyRefusal(rejected.message) && !scene.alternate_prompt && !pendingSubmissions.has(`${next}:alternate`)) {
            try {
                scene.alternate_prompt = await authorVidsRevision({
                    story, sceneNumber:next, aspect:settings.aspect, refusal:rejected.message,
                });
                if (scene.alternate_prompt) {
                    saveRevision(next, scene.alternate_prompt);
                    console.log(`Google Vids: MCP authored a replacement for the confirmed refusal on clip ${next}.`);
                    continue; // Re-read live result cards, render status and refusal before submitting.
                }
            } catch {
                throw Object.assign(Error(`MCP could not save a usable revision for Google Vids clip ${next}.`), {needsReview:true});
            }
        }
        const alternate = rejected && isPolicyRefusal(rejected.message)
            && scene.alternate_prompt?.trim() && scene.alternate_prompt.trim() !== scene.prompt.trim();
        const prompt = alternate ? scene.alternate_prompt : scene.prompt;
        const previousRejection = rejectionFor(prompt);
        if (previousRejection || (state.failure && !state.failures.length)) {
            console.log(`Google Vids: clip ${inserted + 1} still has a saved rejection. No new generation submitted on this retry.`);
            throw Object.assign(Error(previousRejection?.message || state.failure), {rejectedPrompt:true});
        }
        const submission = alternate ? `${next}:alternate` : next;
        if (pendingSubmissions.has(submission)) {
            throw Object.assign(Error(`Clip ${next} has a saved submission attempt, but Google Vids shows no render, result, or rejection. The timeline is preserved. Check the prepared draft in Google Vids before submitting it again.`), {needsReview:true});
        }
        if (alternate) console.log(`Google Vids: submitting the saved alternate shot for clip ${next} once.`);
        try {
            await projectAction(page, 'extend', prompt, {...settings, seconds:10}, true, () => pendingSubmissions.add(submission), inserted, resultNumbers.indexOf(inserted), async () => {
                try {
                    await trimTimelineScene(page, inserted, scenes.length);
                } catch (error) {
                    console.log(`Google Vids: trim deferred until this render finishes. ${error.message}`);
                }
            });
        } catch (error) {
            if (error.rejectedPrompt && !alternate) continue;
            throw error;
        }
    }
}

async function main(checkedAccounts = new Set()) {
    let [file, number, port, mode = 'prepare', project = '', ratio = '', resolution = '720p', duration = '', python = 'python'] = process.argv.slice(2);
    if (file) console.log('Google Vids story: ' + path.resolve(file));
    const index = Number(number) - 1;
    let prompt, settings, resumePackage;
    const runId = process.argv.slice(11).find(arg => arg.startsWith('--run-id='))?.slice('--run-id='.length);
    const checkpoint = file && path.join(path.dirname(file), standalone ? 'google_vids_standalone_project.json' : 'google_vids_project.json');
    const readProject = () => checkpoint && fs.existsSync(checkpoint)
        ? JSON.parse(fs.readFileSync(checkpoint, 'utf8')) : {};
    const saveProject = (url, submitted, revisions, verifiedMedia) => {
        if (!checkpoint) return;
        const previous = readProject();
        const sameProject = previous.url?.split(/[?#]/)[0] === url.split(/[?#]/)[0];
        const temporary = checkpoint + '.' + process.pid + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify({
            ...(sameProject ? previous : {}), url,
            ...(runId ? {runId} : {}),
            ...(standalone ? {standaloneProfile} : {}),
            account:standalone ? undefined : accountManager.load().browser || (sameProject ? previous.account : undefined),
            submitted:submitted ?? (sameProject ? previous.submitted : []),
            ...(revisions ? {revisions} : {}),
            ...(verifiedMedia ? {verifiedMedia} : {}),
        }) + '\n', 'utf8');
        fs.renameSync(temporary, checkpoint);
    };
    if (mode === 'resume') {
        resumePackage = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        if (!resumePackage.scenes?.[index]) throw Error('Choose a valid last clip to continue through.');
        settings = {aspect:ratio || resumePackage.aspect_ratio || '9:16', resolution};
        if (process.argv.includes('--skip-final') && index + 1 === resumePackage.scenes.length) {
            const basename = safeTitle(resumePackage.title);
            const final = path.join(path.dirname(path.resolve(file)),
                `${/^Google Vids Timeline$/i.test(basename) ? basename + ' Final' : basename}.mp4`);
            if (fs.existsSync(final)) {
                const size = execFileSync('ffprobe', ['-v','error','-select_streams','v:0',
                    '-show_entries','stream=width,height','-of','csv=p=0',final],
                {encoding:'utf8',windowsHide:true}).trim();
                if (size === (settings.aspect === '9:16' ? '1080,1920' : '1920,1080')) {
                    console.log('Google Vids batch: existing final MP4 verified, skipping ' + final);
                    return;
                }
            }
        }
        const savedProject = readProject();
        const belongsToRun = !runId || savedProject.runId === runId;
        if (!project && belongsToRun) project = savedProject.url || '';
        const owner = project && belongsToRun && savedProject.account;
        if (owner && accountManager.load().browser !== owner) {
            const account = accountManager.findAccount(accountManager.load(), owner);
            if (!account || account.paused || account.restricted || account.blocked ||
                !await accountManager.switchBrowser(owner, Number(port), true)) {
                throw Error('The saved Google Vids project account is unavailable.');
            }
        }
    }
    if (mode === 'prepare' || mode === 'extend') {
        const story = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        if (!story.scenes?.[index] || (mode === 'extend' && index < 1)) throw Error('Select a valid next clip.');
        if (story.provider === 'google_vids') {
            if ((index === 0) !== (mode === 'prepare')) throw Error('Use Create for clip 1 and Extend for later clips.');
            prompt = story.scenes[index].prompt;
        } else prompt = mode === 'extend' ? continuation(story,index)
            : promptForScene(story,index,{seconds:story.scene_seconds,aspect:story.aspect_ratio});
        settings = {seconds:Number(duration || (mode === 'extend' ? 10 : 15)),
            aspect:ratio || story.aspect_ratio || '9:16',resolution};
        if (![15,10].includes(settings.seconds) || !['9:16','16:9'].includes(settings.aspect)
            || !['720p','1080p'].includes(resolution) || settings.seconds !== (mode === 'extend' ? 10 : 15)) {
            throw Error('Google Vids stories require 15 seconds for Create and 10 seconds for Extend.');
        }
        if (!String(prompt || '').trim()) throw Error('The scene has no prompt.');
    }
    const savedStandalone = standalone ? readProject() : {};
    const sameStandaloneProject = project && savedStandalone.url &&
        project.split(/[?#]/)[0] === savedStandalone.url.split(/[?#]/)[0];
    const selectedStandalone = standalone ? accountManager.currentAccount() : null;
    const standaloneProfile = sameStandaloneProject
        ? savedStandalone.standaloneProfile || ''
        : selectedStandalone?.profile || '';
    const browser = standalone
        ? await require('./google_vids_standalone_browser').open(port, standaloneProfile)
        : await connectAutomationBrowser({browserURL:'http://127.0.0.1:' + port});
    let resumeLock;
    try {
        const autoOpening = mode === 'resume' && !project;
        if ((mode !== 'prepare' && !autoOpening) || project) {
            const projectKey = url => url.match(/^https:\/\/docs\.google\.com\/videos\/(?:u\/\d+\/)?d\/([^/?#]+)/)?.[1];
            const key = projectKey(project);
            if (project && !key) throw Error('Enter a valid Google Vids project URL.');
            const projects = (await browser.pages()).filter(page =>
                projectUrl.test(page.url()) && (!key || projectKey(page.url()) === key));
            if (!key && projects.length !== 1) throw Error('Multiple or no Vids projects are open in the automation browser. Enter the existing project URL in Studio.');
            const tab = projects[0] || await browser.newPage();
            if (!projects.length) {
                await tab.goto(`https://docs.google.com/videos/d/${key}/edit`, {waitUntil:'domcontentloaded'});
                if (projectKey(tab.url()) !== key) throw Error('The automation account could not open the saved Google Vids project.');
                console.log('Reopened the existing Google Vids project.');
            }
            if (mode === 'resume') {
                const lockPath = path.join(path.dirname(file), 'google_vids_project.json.running');
                try {
                    fs.writeFileSync(lockPath, String(process.pid), {flag:'wx'});
                } catch (error) {
                    if (error.code !== 'EEXIST') throw error;
                    const owner = Number(fs.readFileSync(lockPath, 'utf8'));
                    if (!Number.isInteger(owner) || owner < 1) throw Error('The Google Vids run lock is unreadable.');
                    try {
                        process.kill(owner, 0);
                        throw Error('This story already has a Google Vids run in progress.');
                    } catch (probe) {
                        if (probe.code !== 'ESRCH') throw probe;
                    }
                    fs.unlinkSync(lockPath);
                    fs.writeFileSync(lockPath, String(process.pid), {flag:'wx'});
                }
                resumeLock = lockPath;
                saveProject(tab.url());
                const saved = readProject();
                const pending = new Set(saved.submitted || []);
                const revisions = saved.revisions || {};
                for (const [number, prompt] of Object.entries(revisions)) {
                    const scene = resumePackage.scenes[Number(number)-1];
                    if (scene && typeof prompt === 'string') scene.alternate_prompt = prompt;
                }
                const saveRevision = (number, prompt) => {
                    revisions[number] = prompt;
                    saveProject(tab.url(), [...pending], revisions);
                };
                const verifiedScenes = new Map(Object.entries(saved.verifiedMedia || {}).map(([n, id]) => [Number(n), id]));
                const saveVerifiedScene = (number, id) => {
                    verifiedScenes.set(number, id);
                    saveProject(tab.url(), [...pending], revisions, Object.fromEntries(verifiedScenes));
                };
                const confirmedScene = process.argv.slice(11).find(arg => arg.startsWith('--confirm-scene='))?.slice(16);
                const pendingSubmissions = {
                    has: clip => pending.has(clip),
                    add: clip => {
                        pending.add(clip);
                        saveProject(tab.url(), [...pending]);
                    },
                };
                for (let retry = 0; ; retry++) {
                    try {
                        const state = await progressSnapshot(tab);
                        const hasTimelineMedia = await tab.evaluate(() =>
                            !!document.querySelector('.punch-filmstrip-thumbnail image'));
                        const openingScene = resumePackage.scenes[0];
                        const normalize = value => value.replace(/\s+/g, ' ').trim();
                        const rejectionFor = prompt => state.failures.find(entry =>
                            normalize(entry.group).startsWith(normalize(prompt)));
                        const rejectedOpening = rejectionFor(openingScene.prompt);
                        let openingPrompt = openingScene.prompt;
                        let submission = 1;
                        if (!state.active && !state.ready && !hasTimelineMedia && rejectedOpening) {
                            if (isPolicyRefusal(rejectedOpening.message) && !openingScene.alternate_prompt &&
                                !pendingSubmissions.has('1:alternate')) {
                                openingScene.alternate_prompt = await authorVidsRevision({
                                    story:resumePackage, sceneNumber:1, aspect:settings.aspect, refusal:rejectedOpening.message,
                                });
                                if (openingScene.alternate_prompt) {
                                    saveRevision(1, openingScene.alternate_prompt);
                                    continue;
                                }
                            }
                            const alternative = openingScene.alternate_prompt;
                            if (!isPolicyRefusal(rejectedOpening.message) || !alternative ||
                                normalize(alternative) === normalize(openingScene.prompt) ||
                                rejectionFor(alternative) || pendingSubmissions.has('1:alternate')) {
                                throw Object.assign(Error(`Opening clip needs review: ${rejectionFor(alternative || openingScene.prompt)?.message || rejectedOpening.message}`), {rejectedPrompt:true});
                            }
                            openingPrompt = alternative;
                            submission = '1:alternate';
                        }
                        if (!state.active && !state.ready && (!state.failure || state.failures.length) && !hasTimelineMedia && !pendingSubmissions.has(submission)) {
                            if (!await tab.$(editor).then(box => box?.isVisible())) {
                                const panel = await singleControl(tab, '[aria-label="Generate an AI video clip"]');
                                if (await panel.evaluate(element => element.getAttribute('aria-pressed') !== 'true')) await panel.click();
                                await tab.waitForSelector(editor, {visible:true,timeout:15000});
                            }
                            if (!await fillOpeningPrompt(tab, openingPrompt, state.failures)) throw Error('The opening prompt editor is unavailable in the saved project.');
                            const required = resumePackage.scenes.reduce((sum, scene) => sum + Number(scene.seconds), 0);
                            await tab.bringToFront();
                            const remaining = await readVidsQuota(tab, {keepOpen:true});
                            console.log(`Google Vids quota: ${remaining}s available, ${required}s required for the full story.`);
                            if (!Number.isFinite(required) || remaining < required) {
                                throw Object.assign(Error('The account linked to this saved project cannot cover the full story.'), {needsReview:true});
                            }
                            await applySettings(tab, {...settings,seconds:15});
                            const baseline = await progressSnapshot(tab);
                            const generate = await singleControl(tab, '[aria-label="Generate"]');
                            pendingSubmissions.add(submission);
                            await clickTransition(generate);
                            try {
                                await watchProgress(tab, {baseline});
                            } catch (error) {
                                if (error.rejectedPrompt && submission === 1) continue;
                                throw error;
                            }
                        }
                        await resumeStory(tab, resumePackage, index + 1, settings, pendingSubmissions, verifiedScenes, saveRevision, saveVerifiedScene, confirmedScene);
                        break;
                    } catch (error) {
                        if (error.rejectedPrompt || error.needsReview || retry === 3) throw error;
                        console.log(`Google Vids auto retry ${retry + 1}/3: ${error.message} Rechecking the existing project in 5 seconds.`);
                        await pause(5000);
                    }
                }
                if (index + 1 === resumePackage.scenes.length) await finishStory(tab, file, index + 1, python, resumePackage.title, settings.aspect);
                return;
            }
            saveProject(tab.url());
            if (mode === 'prepare') {
                if (!await fillOpeningPrompt(tab, prompt)) throw Error('Open the Create prompt editor in the selected Vids project.');
                await applySettings(tab, settings);
                const baseline = await progressSnapshot(tab);
                console.log('Prompt prepared in the existing project. Review settings and press Generate.');
                await watchProgress(tab, {baseline, waitForStart:true});
            } else await projectAction(tab, mode, prompt, settings, process.argv.includes('--submit'));
            return;
        }
        const existing = await browser.pages();
        const home = existing.find(page => page.url() === homeUrl);
        const page = home || await browser.newPage();
        if (!home) await page.goto(homeUrl, {waitUntil:'domcontentloaded'});
        await page.bringToFront();
        if (standalone && /accounts\.google\.com/.test(page.url())) {
            throw Error('Sign in to Google in the standalone Chrome window' +
                (standaloneProfile && selectedStandalone?.profile === standaloneProfile ? ' using the selected account (' + selectedStandalone.label + ')' : '') + ', then retry.');
        }
        const entry = await page.waitForFunction(() => [...document.querySelectorAll(
            '.appsDocsGettingStartedEntryPointSelectionViewLabel'
        )].find(el => el.textContent.trim() === 'Create AI videos' && el.getClientRects().length),
        {timeout:20000});
        console.log('Opening Google Vids Create AI videos.');
        await clickTransition(entry.asElement());
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            for (const tab of await browser.pages()) {
                if (!projectUrl.test(tab.url()) || (tab !== page && existing.includes(tab))) continue;
                if (!await fillOpeningPrompt(tab, resumePackage?.scenes[0].prompt || prompt)) continue;
                if (autoOpening) {
                    const required = resumePackage.scenes.reduce((sum, scene) => sum + Number(scene.seconds), 0);
                    if (!Number.isFinite(required) || required <= 0) throw Error('The full story duration could not be calculated.');
                    const remaining = await readVidsQuota(tab);
                    const accounts = accountManager.load();
                    const current = standalone ? (accountManager.findAccount(accounts, standaloneProfile)?.label || 'Standalone') : accounts.browser || accounts.accounts[accounts.current]?.label;
                    console.log(`Google Vids quota (${current || 'current browser'}): ${remaining}s available, ${required}s required for the full story.`);
                    if (remaining < required) {
                        if (standalone) throw Error('The standalone Google account does not have enough seconds. Switch accounts in the standalone Chrome window.');
                        if (!current) throw Error('The active browser account is unknown. Cannot select the next account safely.');
                        checkedAccounts.add(current);
                        const position = accounts.accounts.findIndex(account => account.label === current);
                        const ordered = [...accounts.accounts.slice(position + 1), ...accounts.accounts.slice(0, position + 1)];
                        const next = ordered.find(account => !account.paused && !account.restricted && !account.blocked &&
                            !checkedAccounts.has(account.label));
                        if (!next) throw Error('No configured Google Vids account has enough verified seconds for this story.');
                        console.log(`Google Vids: switching to ${next.label} before submitting any clips.`);
                        await browser.disconnect();
                        if (!await accountManager.switchBrowser(next.label, Number(port), true)) {
                            throw Error(`Could not open the configured browser profile for ${next.label}.`);
                        }
                        await main(checkedAccounts);
                        return;
                    }
                    saveProject(tab.url());
                    const url = tab.url();
                    await browser.disconnect();
                    process.argv[6] = url;
                    await main(checkedAccounts);
                    return;
                }
                saveProject(tab.url());
                await applySettings(tab, settings);
                const baseline = await progressSnapshot(tab);
                console.log('Prompt prepared. Review video settings and press Generate in Google Vids.');
                await watchProgress(tab, {baseline, waitForStart:true});
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 350));
        }
        throw Error('The Google Vids prompt editor did not appear. Check the selected account and page.');
    } finally {
        if (resumeLock) fs.unlinkSync(resumeLock);
        await browser.disconnect();
    }
}
module.exports = {trimTimelineScene, watchProgress, readStable, clickTransition, applySettings, readVidsQuota};
if (require.main === module) main().catch(error => {
    console.error('RECOVERY_REVIEW_REQUIRED: ' + error.message);
    process.exitCode = 2;
});
