const fs = require('node:fs');
const path = require('node:path');
const {pipeline} = require('node:stream/promises');
const {safeTitle, local: localThumbnail, valid: validThumbnail} = require('./story_thumbnail');
const {spawn, execFileSync} = require('node:child_process');
const {connectAutomationBrowser} = require('./automation_browser');
const accountManager = require('./account_manager');
const standalone = process.argv.includes('--standalone-vids');
const vidsReferences = require('./google_vids_references');
const {promptForScene} = require('./single_scene_prompts');
const homeUrl = 'https://docs.google.com/videos/u/0/';
const editor = '[contenteditable="true"][role="textbox"]:is([aria-label^="Describe your video"],[aria-label^="Specify how you want to use the ingredients"])';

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
        return box.evaluate(el => {
            const copy = el.cloneNode(true);
            copy.querySelectorAll('[data-ingredient-id]').forEach(chip => chip.remove());
            return copy.textContent.replace(/[\u200b\ufeff]/g, '').trim();
        });
    });
    if (existing === null) return false;
    const normalized = value => value.replace(/\s+/g, ' ').trim();
    if (normalized(existing) === normalized(prompt)) return true;
    const compact = value => value.replace(/\s+/g, '').replace(/^(?:@Image\d+)+/, '');
    const approvedOpeningDraft = tab.url().includes('/d/1_ZHZV-Iola2BWIUstOfFpLuZPBkiIWta84oYRPnzxZY/') &&
        existing.startsWith('A cinematic live-action scene outside a bright, welcoming hotel entrance on a rainy morning.');
    if (existing && !approvedOpeningDraft && !rejected.some(entry => normalized(entry.group).startsWith(normalized(existing)) ||
        compact(entry.group).startsWith(compact(existing)))) {
        throw Error('The prompt box already contains different text: ' + existing.slice(0, 120));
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

async function singleControl(page, selector, label, latest = false, allowMissing = false) {
    const candidates = await page.$$(selector);
    const matching = [];
    for (const candidate of candidates) {
        if (await candidate.isVisible() && await candidate.evaluate((el, text) =>
            (!text || el.textContent.trim() === text) &&
            !el.closest('[disabled],[aria-disabled="true"]'), label)) matching.push(candidate);
    }
    if (latest && matching.length) return matching.at(-1);
    if (allowMissing && !matching.length) return null;
    if (matching.length !== 1) throw Error(`Expected one visible ${label || selector} control. Keep the intended clip or menu open.`);
    return matching[0];
}

async function waitForSingleControl(page, selector, label, timeout = 15000) {
    await page.waitForFunction(selector => {
        const matching = [...document.querySelectorAll(selector)].filter(el => {
            const rects = el.getClientRects();
            return rects.length && !el.closest('[disabled],[aria-disabled="true"]');
        });
        if (matching.length > 1) throw Error(`Expected one visible ${label || selector} control.`);
        return matching.length === 1;
    }, {timeout}, selector, label);
    return singleControl(page, selector, label);
}

async function variationControl(page, menu) {
    const handle = await page.waitForFunction(selector => {
        const dialogs = [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length);
        if (dialogs.length !== 1) return false;
        const radios = [...dialogs[0].querySelectorAll('[role="radio"], input[type="radio"]')];
        const matches = radios.filter(el => {
            const labels = (el.getAttribute('aria-labelledby') || '').split(/\s+/)
                .map(id => document.getElementById(id)?.textContent || '').join(' ');
            return [el.getAttribute('aria-label'), labels, el.textContent]
                .some(value => /^(?:1 variation|1)$/i.test((value || '').trim()));
        });
        return matches.length === 1 ? matches[0] : false;
    }, {timeout:10000}, menu).catch(() => {
        throw Error('Google Vids could not identify the unique 1 variation radio in Generation settings.');
    });
    return handle.asElement();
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
        ...(scene.shots || []).map(shot => `${scaled(shot.start_seconds)}Ã¢â‚¬â€œ${scaled(shot.end_seconds)}s: ${shot.visual}`),
        !scene.shots?.length ? scene.narrative_context || '' : '',
        scene.script_line ? `Narration: ${scene.script_line}` : '',
        ...(scene.dialogue || []).map(turn => `${turn.speaker}: ${turn.line}`),
        scene.sound_context || scene.sound || '',
        scene.end_state ? `Final frame: ${scene.end_state}` : '',
    ].filter(Boolean).join('\n');
}

async function submitReferenceAnchor(page, story, clip, prompt, settings, markSubmitted, onRenderStarted, previousDrafts = []) {
    const knownPrompts = [...previousDrafts, ...story.scenes.slice(0, clip).flatMap(scene =>
        [scene.prompt, scene.alternate_prompt, scene.approvedResultLabel?.replace(/^Generated video: /, '')].filter(Boolean))];
    const normalize = value => value.replace(/\s+/g, ' ').trim();
    const extendDraft = await page.$(extendEditor);
    if (extendDraft && await extendDraft.isVisible()) {
        const text = await extendDraft.evaluate(element => element.innerText.trim());
        if (text && !knownPrompts.some(saved => normalize(saved) === normalize(text))) {
            throw vidsReferences.referenceAction('An unrelated Extend draft is open. Clear it before the scheduled reference shot.');
        }
    }
    if (!await page.$(editor).then(box => box?.isVisible())) {
        await (await singleControl(page, 'button[aria-label="Create"]')).click();
        const confirm = await page.waitForFunction(selector => {
            const visible = element => !!element.getClientRects().length;
            const dialog = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].find(el =>
                visible(el) && /Switch to Create\?/i.test(el.innerText));
            if (dialog) return 'confirm';
            return [...document.querySelectorAll(selector)].some(visible) ? 'ready' : false;
        }, {timeout:10000}, editor);
        if (await confirm.jsonValue() === 'confirm') {
            const dialog = await page.waitForFunction(() => {
                const box = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].find(el =>
                    el.getClientRects().length && /Switch to Create\?/i.test(el.innerText));
                return [...box?.querySelectorAll('button') || []].find(button =>
                    /^(switch(?: to create)?|create)$/i.test(button.innerText.trim()) && button.getClientRects().length);
            }, {timeout:5000});
            await clickTransition(dialog.asElement());
        }
        await page.waitForSelector(editor, {visible:true,timeout:15000});
    }
    if (!await fillOpeningPrompt(page, prompt, knownPrompts.map(group => ({group})))) {
        throw vidsReferences.referenceAction('The scheduled reference shot needs the Create editor.');
    }
    await applySettings(page, {...settings, seconds:10});
    // The previous Create draft can retain its ingredients after its prompt
    // has been replaced. Clear those chips before attaching this scene's files.
    {
        const remove = '.collapsiblePromptBoxContainerWithTabs button[aria-label^="Remove"], .collapsiblePromptBoxContainerWithTabs button[aria-label^="Delete"]';
        for (let attempt = 0; attempt < 10; attempt++) {
            const buttons = await page.$$(remove);
            if (!buttons.length) break;
            await buttons.at(-1).click();
            await page.waitForFunction((selector, count) => document.querySelectorAll(selector).length < count,
                {timeout:5000}, remove, buttons.length);
        }
    }
    await vidsReferences.attach(page, vidsReferences.filesFor(settings.references, clip), singleControl);
    const baseline = await progressSnapshot(page);
    if (baseline.active) throw Error('A Google Vids generation is already active.');
    const generate = await singleControl(page, '[aria-label="Generate"]');
    await generate.scrollIntoView();
    const clickable = await generate.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
            && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
    });
    if (!clickable) throw vidsReferences.referenceAction('The verified Create draft is not ready to submit.');
    markSubmitted();
    console.log('Google Vids: submitting the scheduled reference shot for clip ' + clip + '.');
    await clickTransition(generate);
    await watchProgress(page, {baseline,onRenderStarted});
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
        return {active, ready, percent, savingBlocked: /Saving your changes is taking longer than usual|Editing is temporarily disabled/i.test(text), exportStatus: badge?.getAttribute('aria-label') || '',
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
            : state.active ? `Generating${state.percent === undefined ? '' : ` Ã‚Â· ${state.percent}%`}.`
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
        await page.waitForSelector(menu, {visible:true,timeout:10000}).catch(() => {
            throw Error('Google Vids Generation settings did not open after clicking its controlling button.');
        });
        const label = () => page.$eval(trigger, el => el.getAttribute('aria-label'));
        if (!(await label()).includes('1 variation')) {
            const variation = await variationControl(page, menu);
            await variation.click();
            await page.waitForFunction(selector =>
                document.querySelector(selector)?.getAttribute('aria-label').includes('1 variation'),
            {timeout:10000}, trigger);
        }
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
            const {steps, atMaximum} = await slider.evaluate((element, target) => {
                if (!(element instanceof HTMLInputElement) || element.type !== 'range' ||
                    target < Number(element.min) || target > Number(element.max)) {
                    throw Error(`Google Vids could not select a ${target}-second duration.`);
                }
                const step = Number(element.step || 1);
                const steps = (target - Number(element.min)) / step;
                if (!Number.isInteger(steps) || steps > 100) throw Error('Unsupported Google Vids duration slider step.');
                return {steps, atMaximum: target === Number(element.max)};
            }, seconds);
            await slider.focus();
            if (atMaximum) {
                await page.keyboard.press('End');
            } else {
                await page.keyboard.press('Home');
                for (let i = 0; i < steps; i++) await page.keyboard.press('ArrowUp');
            }
        }
        const confirmSettings = () => page.waitForFunction((selector, quality, orientation, duration) => {
            const value = document.querySelector(selector)?.getAttribute('aria-label') || '';
            return value.includes(quality) && value.includes(orientation) &&
                value.includes(`, ${duration} seconds`) && value.includes('1 variation');
        }, {timeout:10000}, trigger, resolution, ratio, seconds);
        try {
            await confirmSettings();
        } catch {
            const current = await label().catch(() => 'unavailable');
            if (current !== 'unavailable' && !current.includes(`, ${seconds} seconds`)) {
                // The dialog can consume slider keys without committing the duration.
                const slider = await singleControl(page, `${menu} [aria-label="Video duration"]`);
                await slider.evaluate((element, target) => {
                    if (!(element instanceof HTMLInputElement) || element.type !== 'range' ||
                        target < Number(element.min) || target > Number(element.max)) {
                        throw Error(`Google Vids could not select a ${target}-second duration.`);
                    }
                    element.value = String(target);
                    if (Number(element.value) !== target) throw Error('Unsupported Google Vids duration slider step.');
                    element.dispatchEvent(new Event('input', {bubbles:true}));
                    element.dispatchEvent(new Event('change', {bubbles:true}));
                }, seconds);
                await confirmSettings().catch(() => {});
            }
        }
        const confirmed = await label().catch(() => 'unavailable');
        if (!matches(confirmed)) {
            throw Error(`Google Vids settings did not confirm ${seconds}s, ${ratio}, ${resolution}, one variation. Current control: ${confirmed}.`);
        }
    }
    if (await page.$(menu).then(dialog => dialog?.isVisible())) {
        await page.keyboard.press('Escape');
        await page.waitForSelector(menu, {hidden:true,timeout:10000});
    }
    console.log(`Google Vids settings verified: ${seconds}s, ${aspect}, ${resolution}, one variation.`);
}

async function applyStyledCaptions(page) {
    const panel = '.appsFlixInstallablesCaptionsSidebarWizSidebarSideSheet';
    const style = panel + ' button:is([aria-label="Bold cursive white text with a yellow emphasis color, drop shadow, and no background."],[aria-label="Bold, cursive white text with a yellow emphasis colour, a drop shadow and no background."])';
    const allScenesLabel = panel + ' span.javascriptMaterialdesignGm3WizConnectedButtonGroupSharedButtonLabel[jsname="V67aGc"]';
    let phase = 'selecting a timeline scene';
    try {
        // All-scenes captions can start from any selectable timeline thumbnail.
        const sceneIds = await page.$$eval('.punch-filmstrip-thumbnail[data-slide-page-id]',
            thumbnails => thumbnails.map(element => element.getAttribute('data-slide-page-id')));
        let selectedSceneId;
        for (const pageId of sceneIds) {
            const point = await page.evaluate(findTimelineScenePoint, pageId);
            if (!point) continue;
            await page.mouse.click(point.x, point.y);
            selectedSceneId = pageId;
            break;
        }
        if (!selectedSceneId) throw Error('No timeline scene is clickable for captions.');
        // The active-border marker is an SVG overlay in current Vids builds.
        // Its aria-label is not consistently copied from the scene thumbnail,
        // so matching the old combined class+aria selector can time out even
        // after the click selected Scene 1. Verify selection by the stable
        // page id and the active overlay's actual position instead.
        await page.waitForFunction(({pageId, label}) => {
            const thumbnails = [...document.querySelectorAll('.punch-filmstrip-thumbnail[data-slide-page-id]')];
            const target = pageId
                ? thumbnails.find(item => item.getAttribute('data-slide-page-id') === pageId)
                : thumbnails.find(item => item.getAttribute('aria-label') === label);
            if (!target) return false;
            const selectedState = [target, target.parentElement, target.closest('[role="option"],[role="button"]')]
                .filter(Boolean).some(element => element.getAttribute('aria-selected') === 'true' ||
                    element.getAttribute('aria-pressed') === 'true' || element.getAttribute('data-selected') === 'true');
            if (selectedState) return true;
            const targetRect = target.getBoundingClientRect();
            const active = [...document.querySelectorAll('.appsFlixTimelineSceneItemActiveOuterBorder')];
            return active.some(marker => {
                const rect = marker.getBoundingClientRect();
                const width = Math.max(0, Math.min(targetRect.right, rect.right) - Math.max(targetRect.left, rect.left));
                const height = Math.max(0, Math.min(targetRect.bottom, rect.bottom) - Math.max(targetRect.top, rect.top));
                return width > 0 && height > 0;
            });
        }, {timeout:10000}, {pageId:selectedSceneId, label:''});
        console.log('Google Vids: selected a timeline scene before applying captions.');
        phase = 'opening the captions sidebar';
        if (!await page.$(panel).then(el => el?.isVisible())) {
            await clickTransition(await singleControl(page, '#content-library-rail-captions-element'));
        }
        await page.waitForSelector(panel, {visible:true, timeout:10000});
        phase = 'selecting the caption style';
        const preset = await singleControl(page, style);
        if (await preset.evaluate(el => el.getAttribute('aria-pressed') !== 'true')) {
            await clickTransition(preset);
        }
        await page.waitForSelector(style + '[aria-pressed="true"]', {visible:true, timeout:15000});
        phase = 'applying the selected style to all scenes';
        const allLabel = await singleControl(page, allScenesLabel, 'All scenes');
        await clickTransition(allLabel);
        const allState = await allLabel.evaluate(el => {
            const control = el.closest('button,[role="button"],[role="radio"]') || el;
            return [control.getAttribute('aria-pressed'), control.getAttribute('aria-checked'), control.className]
                .filter(Boolean).join(' ');
        });
        console.log('Google Vids: clicked All scenes for styled captions' + (allState ? ' (' + allState + ')' : '') + '.');
        phase = 'waiting for the captions changes to save';
        const deadline = Date.now() + 180000;
        let lastStatus;
        let captionsSaved = false;
        while (Date.now() < deadline) {
            const status = await readStable(() => page.evaluate(() => {
                if (/Saving your changes is taking longer than usual|Editing is temporarily disabled/i.test(document.body.innerText)) {
                    return 'Google Vids reports a save delay';
                }
                const badge = document.getElementById('docs-save-indicator-badge');
                const labels = [badge?.getAttribute('aria-label'), badge?.getAttribute('title'),
                    badge?.getAttribute('data-tooltip')].filter(Boolean);
                if (labels.some(label => /^(?:Document status:\s*)?Saved to Drive\.?$/i.test(label.trim()))) return 'Saved to Drive';
                return labels[0] || 'No save status reported';
            }));
            if (status === 'Saved to Drive') {
                captionsSaved = true;
                break;
            }
            if (status !== lastStatus) console.log('Google Vids caption save status: ' + status + '.');
            lastStatus = status;
            await pause(1500);
        }
        if (!captionsSaved) throw Error('Still waiting for Drive after 3 minutes. Last status: ' + lastStatus + '.');
        console.log('Google Vids: white-and-yellow styled captions confirmed for all scenes before export.');
    } catch (error) {
        throw Error(`VIDS_EXPORT_ACTION_REQUIRED: Could not confirm styled captions for all scenes before download while ${phase}. ${error.message}`);
    }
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
        await applyStyledCaptions(page);
        const menu = await singleControl(page, '[aria-label="Quick sharing actions"]');
        if (await menu.evaluate(el => el.getAttribute('aria-expanded') !== 'true')) await menu.click();
        await page.waitForFunction(() => [...document.querySelectorAll('span')].some(el =>
            el.textContent.trim() === 'Download as MP4' && el.getClientRects().length), {timeout:10000});
        // The menu label can appear before the export action is enabled.
        let download;
        for (let attempt = 0; attempt <= 3; attempt++) {
            if (attempt) await pause(750);
            download = await singleControl(page, 'span', actionLabels.download, false, attempt < 3);
            if (download) break;
        }
        beforeSubmit();
        await clickTransition(download);
        console.log('Google Vids MP4 download requested. Watching export status.');
        if (settings?.waitForExport !== false) await watchProgress(page, {mode:'export'});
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
    const switchDialog = (await page.evaluateHandle(() =>
        [...document.querySelectorAll('[role="dialog"]')].find(dialog =>
            dialog.getClientRects().length && /Switch to Create\?/i.test(dialog.innerText)))).asElement();
    if (switchDialog) {
        await page.keyboard.press('Escape');
        await page.waitForFunction(dialog => !dialog.isConnected || !dialog.getClientRects().length,
            {timeout:5000}, switchDialog);
    }
    if (await page.$(dialogSelector).then(dialog => dialog?.isVisible())) {
        await clickTransition(await singleControl(page, `${dialogSelector} [aria-label="Close dialog"]`));
    }
    if (await page.$(extendEditor).then(box => box?.isVisible())) {
        const state = await progressSnapshot(page);
        const draft = await page.$eval(extendEditor, box => box.innerText.replace(/\s+/g, ' ').trim());
        const completedDraft = draft && await page.$$eval('video[aria-label^="Generated video:"]', (cards, text) =>
            cards.some(card => card.getAttribute('aria-label').replace(/\s+/g, ' ').trim()
                .startsWith('Generated video: ' + text + ',')), draft);
        const knownDraft = settings?.replaceableDrafts?.some(text => text.replace(/\s+/g, ' ').trim() === draft);
        if (draft && !completedDraft && !knownDraft && draft !== prompt.replace(/\s+/g, ' ').trim() && !state.failures.some(entry =>
            entry.group.replace(/\s+/g, ' ').trim().startsWith(draft))) {
            const target = Number.isInteger(sourceClip) ? `Clip ${sourceClip + 1}: ` : '';
            throw Object.assign(Error(`VIDS_SUBMISSION_ACTION_REQUIRED: ${target}The Extend editor contains a different draft. Review it in the original project before continuing. No new request was sent.`), {needsReview:true});
        }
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
    if (!unobstructed) throw Error('The preceding clipâ€™s Extend button is covered by the sidebar header.');
    await clickTransition(target);
    const selectSegment = await page.waitForFunction(({selector,index,editor}) => {
        const videos = [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
            .filter(video => video.getClientRects().length);
        const source = videos.at(index);
        if (!source?.currentSrc) return false;
        const dialog = document.querySelector(selector);
        if (dialog?.getClientRects().length) {
            if (![...dialog.querySelectorAll('video')].some(video => video.currentSrc === source.currentSrc)) return false;
            return [...dialog.querySelectorAll('button,[role="button"]')].find(el =>
                el.innerText.trim() === 'Select' && el.getClientRects().length);
        }
        // A 10-second Create result can go straight into the Extend composer.
        // Verify the actual attached preview, not a video elsewhere in the grid.
        const box = document.querySelector(editor);
        const panel = box?.closest('.collapsiblePromptBoxTabPanelContent');
        const previews = [...panel?.querySelectorAll('.videoGenCreationViewFileInputsContainer video') || []]
            .filter(video => video.getClientRects().length);
        return Math.abs(source.duration - 10) <= .1 && box?.getClientRects().length &&
            previews.length === 1 && previews[0].currentSrc === source.currentSrc ? 'full-source' : false;
    }, {timeout:15000}, {selector:dialogSelector,index:sourceCardIndex,editor:extendEditor})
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
    if (!selectSegment.asElement()) console.log(
        'Google Vids: verified the full 10-second Extend source' + (sourceClip === undefined ? '.' : ' for clip ' + sourceClip + '.'));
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

async function recoverMicroDramaTimeline(page, verifiedMedia, durations, output, work, python, aspect) {
    const sources = await page.evaluate((receipts, seconds) => {
        const rows = [...document.querySelectorAll('.punch-filmstrip-thumbnail[data-slide-page-id]')];
        if (rows.length !== seconds.length) return [];
        return rows.map((row, index) => {
            const slide = row.querySelector('[id^="filmstrip-slide-"]');
            const numericDuration = Number(row.querySelector('.appsFlixTimelineSceneDurationLabelText')?.textContent);
            const ids = [...slide?.children || []].map(node => node.id)
                .filter(id => id && id !== slide.id + '-bg');
            const id = ids.length === 1 ? ids[0].replace(/^filmstrip-slide-\d+-/, '') : '';
            const players = id && document.getElementById('zindexedVideo-' + id)?.querySelectorAll('video');
            return id && id === receipts[index + 1] && players?.length === 1 && numericDuration === seconds[index]
                ? players[0].currentSrc : '';
        });
    }, verifiedMedia, durations);
    if (sources.length !== durations.length || new Set(sources).size !== durations.length || sources.some(source => !source)
        || durations.some((seconds, index) => (index === 0 ? Math.min(Math.abs(seconds - 10), Math.abs(seconds - 15)) : Math.abs(seconds - 10)) > .1)) {
        throw Error('VIDS_EXPORT_ACTION_REQUIRED: Google Vids is still saving. Local export requires every verified, already trimmed timeline player.');
    }
    const files = [];
    const session = await page.createCDPSession();
    try {
        const {frameTree} = await session.send('Page.getFrameTree');
        for (const [index, source] of sources.entries()) {
            const url = new URL(source);
            if (url.protocol !== 'https:' || url.hostname !== 'contribution-rt.usercontent.google.com') {
                throw Error('VIDS_EXPORT_ACTION_REQUIRED: Google Vids did not expose the expected scene media host.');
            }
            const {resource} = await session.send('Network.loadNetworkResource', {
                frameId:frameTree.frame.id, url:source, options:{disableCache:false,includeCredentials:true}
            });
            if (!resource.success || !resource.stream) throw Error('VIDS_EXPORT_ACTION_REQUIRED: Google Vids scene media download is unavailable.');
            const handle = resource.stream;
            const name = path.join(work, 'scene-' + (index + 1) + '.mp4');
            async function* chunks() {
                while (true) {
                    const part = await session.send('IO.read', {handle,size:262144});
                    if (part.data) yield Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
                    if (part.eof) return;
                }
            }
            try {
                await pipeline(chunks(), fs.createWriteStream(name, {flags:'wx'}));
            } finally {
                await session.send('IO.close', {handle}).catch(() => {});
            }
            files.push(name);
        }
    } finally {
        await session.detach().catch(() => {});
    }
    const result = path.join(work, 'timeline.mp4');
    execFileSync(python, [path.join(__dirname, 'google_vids_stitch.py'), result,
        ...files.map((file, index) => file + '|' + durations[index]), '--verified-timeline-media', aspect],
        {stdio:'inherit', windowsHide:true});
    fs.linkSync(result, output);
}

async function finishStory(page, file, count, python, title, aspect, verifiedMedia = {}) {
    const packageFolder = path.dirname(path.resolve(file));
    // Imported Google Vids companions live under <story>/google_vids/, but all
    // user-facing exports belong beside the main story JSON in <story>/.
    const folder = path.basename(packageFolder).toLowerCase() === 'google_vids'
        ? path.dirname(packageFolder) : packageFolder;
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
    const microDrama = JSON.parse(fs.readFileSync(file, 'utf8')).preset_id === 'reference-micro-drama';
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
    let recovered = false;
    if (!fs.existsSync(source) && microDrama && (await progressSnapshot(page)).savingBlocked) {
        const work = fs.mkdtempSync(path.join(folder, '.vids-local-export-'));
        try {
            await recoverMicroDramaTimeline(page, verifiedMedia, timelineDurations, source, work, python, aspect);
            recovered = true;
            console.log('Google Vids: assembled existing verified scenes locally during the save outage.');
        } finally {
            fs.rmSync(work, {recursive:true,force:true});
        }
    }
    if (!fs.existsSync(source)) {
        fs.mkdirSync(downloadFolder, {recursive:true});
        const downloaded = () => fs.readdirSync(downloadFolder).filter(name => /\.mp4$/i.test(name));
        if (!downloaded().length) {
            const session = await page.createCDPSession();
            const exportActive = state => /export.*(?:in progress|processing|preparing)/i.test(state.exportStatus);
            const partial = () => fs.readdirSync(downloadFolder).some(name => /\.crdownload$/i.test(name));
            try {
                await session.send('Browser.setDownloadBehavior', {behavior:'allow',downloadPath:downloadFolder});
                const state = await progressSnapshot(page);
                if (state.savingBlocked) throw Error('VIDS_EXPORT_ACTION_REQUIRED: Google Vids paused editing while saving. Wait for saving to recover, then use Retry / Continue to export the existing timeline.');
                const exportWaitMs = 300000;
                const recentRequest = fs.existsSync(requested) && Date.now() - fs.statSync(requested).mtimeMs < 120000;
                if (!recentRequest && !partial() && !exportActive(state)) {
                    await projectAction(page, 'download', null, {waitForExport:false}, false, () => {
                        fs.writeFileSync(requested, page.url());
                    });
                }
                const deadline = Date.now() + exportWaitMs;
                while (!downloaded().length && Date.now() < deadline) {
                    await pause(1500);
                    const current = await progressSnapshot(page);
                    if (current.savingBlocked || /failed|error/i.test(current.exportStatus)) break;
                }
            } finally {
                await session.send('Browser.setDownloadBehavior', {behavior:'default'}).catch(() => {});
                await session.detach().catch(() => {});
            }
        }
        const files = downloaded();
        if (files.length !== 1) throw Error('VIDS_EXPORT_ACTION_REQUIRED: Google Vids has not delivered a unique MP4. Retry / Continue rechecks this export and the saved timeline.');
        const candidate = path.join(downloadFolder, files[0]);
        await call('ffprobe', ['-v','error','-show_entries','format=duration','-of','csv=p=0',candidate]);
        if (videoSize(candidate) !== expectedSize) throw Error(`Google Vids export did not match the requested ${sizeTag} canvas.`);
        fs.renameSync(candidate, source);
    }
    if (videoSize(source) !== expectedSize) throw Error(`Saved Google Vids timeline is not ${expectedSize.replace(',', 'Ã—')}.`);
    const work = (thumbnail || microDrama) ? fs.mkdtempSync(path.join(folder, '.vids-finishing-')) : null;
    let current = source;
    try {
        if (count > 1 && !recovered) {
            const stitched = work ? path.join(work, 'stitched.mp4') : output;
            let cumulative = 0;
            const starts = durations.slice(0,-1).map(duration => (cumulative += duration).toFixed(3)).join(',');
            await call(python, [stitcher, stitched, source,'--scene-starts',starts,'--extend-prefix','10']);
            current = stitched;
        }
        if (microDrama) {
            const scored = path.join(work, 'scored.mp4');
            await call(python, [stitcher, scored, current, '--micro-drama-score']);
            current = scored;
        }
        if (thumbnail) await call(python, [stitcher, output, current, '--thumbnail-end-card', thumbnail]);
        else if (current !== output) fs.linkSync(current, output);
    } finally {
        if (work) fs.rmSync(work, {recursive:true,force:true});
    }
    console.log('Google Vids final MP4: ' + output);
}

function findTimelineTrimPoint({x, top, height, handleWidth, distance, selector}) {
    const target = document.querySelector(selector);
    if (!target) return null;
    const horizontal = [0, -0.45, 0.45, -0.3, 0.3, -0.15, 0.15];
    const vertical = [0.08, 0.16, 0.24, 0.32, 0.4, 0.48, 0.56, 0.64, 0.72, 0.8, 0.88, 0.94];
    for (const offset of horizontal) {
        const start = x + offset * handleWidth;
        if (!(start + distance < innerWidth && start + distance > 0)) continue;
        for (const fraction of vertical) {
            const y = top + height * fraction;
            const hit = document.elementFromPoint(start, y);
            const sceneBorder = target.querySelector('.appsFlixTimelineSceneItemBorder');
            if (hit && sceneBorder && (hit === sceneBorder || sceneBorder.contains(hit))) {
                return {x:start, y};
            }
        }
    }
    return null;
}

async function trimTimelineScene(page, number, total) {
    if (number < 2) return;
    const thumbnails = await page.$$('.punch-filmstrip-thumbnail[data-slide-page-id]');
    const thumbnail = thumbnails[number - 1];
    if (!thumbnail) throw Error(`Timeline scene ${number} is missing; found ${thumbnails.length} scene thumbnail(s).`);
    const pageId = await thumbnail.evaluate(element => element.getAttribute('data-slide-page-id') || '');
    if (!pageId) throw Error(`Timeline scene ${number} has no stable page id for trimming.`);
    const border = `.punch-filmstrip-thumbnail[data-slide-page-id="${pageId.replace(/["\\]/g, '\\$&')}"]`;
    const scene = await singleControl(page, border);
    await scene.scrollIntoView();
    const read = () => page.$eval(border, element => {
        const thumbnail = element.closest('[data-slide-page-id]');
        const seconds = Number(thumbnail.querySelector('.appsFlixTimelineSceneDurationLabelText')?.textContent);
        const handle = thumbnail.querySelector('.appsFlixTimelineSceneHandleBackground');
        const rect = handle?.getBoundingClientRect();
        const sceneBorder = thumbnail.querySelector('.appsFlixTimelineSceneItemBorder') || thumbnail;
        return {seconds, id:thumbnail.getAttribute('data-slide-page-id'),
            x:rect?.x + rect?.width / 2, top:rect?.y, height:rect?.height, handleWidth:rect?.width,
            width:sceneBorder.getBoundingClientRect().width};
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
    let trimDistance = before.width * (before.seconds - 10) / before.seconds;
    let point = await page.evaluate(findTimelineTrimPoint, {...before, distance:trimDistance, selector:border});
    if (!point) {
        // The timeline can mount its resize hit area only after pointer entry.
        const bounds = await (await singleControl(page, border)).boundingBox();
        if (bounds) {
            for (const inset of [8, 3, 1]) {
                await page.mouse.move(bounds.x + inset, bounds.y + bounds.height / 2);
                before = await read();
                if (before.seconds === 10) return;
                trimDistance = before.width * (before.seconds - 10) / before.seconds;
                point = await page.evaluate(findTimelineTrimPoint, {...before, distance:trimDistance, selector:border});
                if (point) break;
            }
        }
    }
    if (!point) throw Error(`Scene ${number} left trim handle is covered or unavailable.`);
    const {x, y} = point;
    const destination = x + trimDistance;
    await page.mouse.move(x, y);
    const ready = await page.evaluate((x,y,selector) => {
        const hit = document.elementFromPoint(x,y);
        const sceneBorder = document.querySelector(selector)?.querySelector('.appsFlixTimelineSceneItemBorder');
        return !!hit && !!sceneBorder && sceneBorder.contains(hit) &&
            /resize/.test(getComputedStyle(hit).cursor);
    }, x, y, border);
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

function findTimelineScenePoint(pageId) {
    const target = [...document.querySelectorAll('.punch-filmstrip-thumbnail[data-slide-page-id]')]
        .find(element => element.getAttribute('data-slide-page-id') === pageId);
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    // Scene controls can cover the center of a thumbnail while leaving a safe
    // part of the same scene clickable. Probe the full thumbnail before review.
    for (const horizontal of [.1, .25, .5, .75, .9]) {
        for (const vertical of [.1, .25, .5, .75, .9]) {
            const x = rect.x + rect.width * horizontal;
            const y = rect.y + rect.height * vertical;
            const hit = document.elementFromPoint(x,y);
            if (hit === target || target.contains(hit)) return {x,y};
        }
    }
    return null;
}

function resolveVerifiedDuplicateCards(candidates, sceneObject, verifiedObject) {
    if (candidates.length < 2 || !sceneObject || sceneObject !== verifiedObject) return candidates;
    // A same-project receipt already binds this scene to its timeline object.
    // Gallery duplicates cannot change that identity and need not trigger a click.
    return [candidates[0]];
}

function findInsertControlForResult(label) {
    const videos = [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
        .filter(video => video.getClientRects().length && video.getAttribute('aria-label') === label);
    if (videos.length !== 1) return null;
    const video = videos[0];
    let card = video.parentElement;
    // Walk the result's DOM ancestry instead of depending on Google's generated
    // CSS class names. Stop at the nearest container that uniquely owns both
    // this result video and its enabled Insert control.
    while (card && card !== document.body) {
        const ownedVideos = [...card.querySelectorAll('video[aria-label^="Generated video:"]')]
            .filter(item => item.getClientRects().length);
        if (ownedVideos.length === 1 && ownedVideos[0] === video) {
            const controls = [...card.querySelectorAll('button,[role="button"]')].filter(button =>
                [button.getAttribute('aria-label'), button.getAttribute('data-tooltip'), button.textContent]
                    .some(value => /^insert(?: (?:clip|video|into scene|to timeline|into timeline))?$/i.test(value?.trim() || '')) &&
                !button.closest('[disabled],[aria-disabled="true"],[aria-hidden="true"]') &&
                button.getClientRects().length && getComputedStyle(button).visibility === 'visible');
            if (controls.length === 1) return controls[0];
            if (controls.length > 1) return null;
        }
        card = card.parentElement;
    }
    return null;
}

async function resumeStory(page, story, end, settings, pendingSubmissions, verifiedScenes, saveRevision, saveVerifiedScene, confirmedScene) {
    await page.bringToFront();
    await page.waitForSelector('.punch-filmstrip-thumbnail[data-slide-page-id]', {timeout:20000});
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
    const timelineThumbnail = async number => {
        const thumbnails = await page.$$('.punch-filmstrip-thumbnail[data-slide-page-id]');
        const thumbnail = thumbnails[number - 1];
        if (!thumbnail) throw Error(`Timeline scene ${number} is unavailable; Google Vids currently exposes ${thumbnails.length} scene thumbnail(s).`);
        return thumbnail;
    };
    const cards = () => page.evaluate(() => [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
        .filter(video => video.getClientRects().length).map(video => video.getAttribute('aria-label')));
    const moveEmptySceneToEnd = async scenes => {
        const empty = scenes.indexOf(false);
        if (empty < 0 || empty === scenes.length - 1 || scenes.filter(value => value === false).length !== 1) return false;
        const fit = await singleControl(page, 'button[aria-label="Zoom to fit timeline"]');
        await fit.click();
        const from = await (await timelineThumbnail(empty + 1)).boundingBox();
        const to = await (await timelineThumbnail(scenes.length)).boundingBox();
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
        if (scene.approvedResultLabel && label === scene.approvedResultLabel) return true;
        const normalize = value => value.normalize('NFKC').replace(/[\u200b\ufeff]/g, '')
            .replace(/[â€˜â€™]/g, "'").replace(/[â€œâ€]/g, '"').replace(/\s+/g, '');
        const result = normalize(label.replace(/^Generated video:\s*/, ''));
        return [scene.prompt, scene.alternate_prompt, scene.saved_result_prompt].filter(Boolean)
            .some(prompt => {
                const expected = normalize(prompt);
                return result === expected || result.startsWith(expected + ',') ||
                    vidsReferences.matchesIngredientResult(label, prompt, scene.referenceImageCount);
            });
    };
    const selectScene = async (number, total) => {
        const scene = await timelineThumbnail(number);
        const pageId = await scene.evaluate(element => element.getAttribute('data-slide-page-id') || '');
        if (!pageId) throw Error(`Timeline scene ${number} has no stable page id.`);
        await scene.scrollIntoView();
        const point = await page.evaluate(findTimelineScenePoint, pageId);
        if (point) await page.mouse.click(point.x, point.y);
        else {
            const activated = await scene.evaluate(element => {
                const control = element.querySelector('.appsFlixTimelineSceneItemBorder');
                if (!control || control.closest('[aria-disabled="true"]') ||
                    document.querySelector('[aria-modal="true"]')) return false;
                control.dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true}));
                return true;
            });
            if (!activated) throw Error(`Timeline scene ${number} has no available selection control.`);
        }
        await page.waitForFunction(id => {
            const target = [...document.querySelectorAll('.punch-filmstrip-thumbnail[data-slide-page-id]')]
                .find(item => item.getAttribute('data-slide-page-id') === id);
            if (!target) return false;
            const selected = [target,target.parentElement,target.closest('[role="option"],[role="button"]')]
                .filter(Boolean).some(item => ['aria-selected','aria-pressed','data-selected']
                    .some(attribute => item.getAttribute(attribute) === 'true'));
            if (selected) return true;
            const rect = target.getBoundingClientRect();
            return [...document.querySelectorAll('.appsFlixTimelineSceneItemActiveOuterBorder')].some(marker => {
                const box = marker.getBoundingClientRect();
                return Math.min(rect.right,box.right) > Math.max(rect.left,box.left) &&
                    Math.min(rect.bottom,box.bottom) > Math.max(rect.top,box.top);
            });
        }, {timeout:10000}, pageId);
    };
    const sceneMediaObject = async number => (await timelineThumbnail(number)).evaluate(thumbnail => {
        const slide = thumbnail?.querySelector('[id^="filmstrip-slide-"]');
        const ids = [...slide?.children || []].map(item => item.id).filter(id => id && id !== slide.id + '-bg');
        return ids.length === 1 ? ids[0].replace(/^filmstrip-slide-\d+-/, '') : '';
    });
    const verifyMedia = async (number, total, cardIndex, timeout = 10000) => {
        const pageId = await (await timelineThumbnail(number)).evaluate(element => element.getAttribute('data-slide-page-id') || '');
        return page.waitForFunction((id, index) => {
        const thumbnail = [...document.querySelectorAll('.punch-filmstrip-thumbnail[data-slide-page-id]')]
            .find(item => item.getAttribute('data-slide-page-id') === id);
        if (!thumbnail) return false;
        const cards = [...document.querySelectorAll('video[aria-label^="Generated video:"]')].filter(video => video.getClientRects().length);
        const source = cards[index]?.currentSrc;
        const timelineMedia = [...thumbnail?.querySelectorAll('[id^="filmstrip-slide-"]') || []].flatMap(object => {
            const id = object.id.replace(/^filmstrip-slide-\d+-/, '');
            return [...document.querySelectorAll(`[id="${CSS.escape('zindexedVideo-' + id)}"] video`)];
        });
        const loadedSources = new Set(timelineMedia.map(video => video.currentSrc).filter(Boolean));
        return !!source && loadedSources.size === 1 && loadedSources.has(source);
        }, {timeout}, pageId, cardIndex);
    };
    const fitTimeline = async () => {
        const fit = await singleControl(page, 'button[aria-label="Zoom to fit timeline"]');
        await fit.click();
    };
    const trimContinuation = async (number, total, allowExportFallback = true) => {
        if (settings.references?.anchors.includes(number) || story.scenes[number - 1]?.reference_images) return;
        try {
            await trimTimelineScene(page, number, total);
        } catch (error) {
            if (!allowExportFallback || !/left trim (?:handle is covered or unavailable|cursor is unavailable)/.test(error.message)) throw error;
            const seconds = await (await timelineThumbnail(number)).evaluate(scene =>
                Number(scene.querySelector('.appsFlixTimelineSceneDurationLabelText')?.textContent));
            if (!verifiedScenes.get(number) || Math.abs(seconds - 20) > 0.5) throw error;
            console.log(`Google Vids: scene ${number} is a verified ${seconds}s Extend. Its repeated prefix will be removed during MP4 finishing.`);
        }
    };
    const checkedTrims = new Set();
    const verifyTimelineTrims = async (count, total) => {
        for (let clip = 2; clip <= count; clip++) {
            if (checkedTrims.has(clip)) continue;
            await trimContinuation(clip, total);
            checkedTrims.add(clip);
        }
    };
    let verified = 0;
    let checkedOpeningPanel = false;
    let checkedMissingGallery = false;
    const pendingRecheckDeadlines = new Map();
    await fitTimeline();
    for (;;) {
        const state = await progressSnapshot(page);
        if (state.active) {
            try {
                await watchProgress(page, {baseline:state});
            } catch (error) {
                if (!error.rejectedPrompt) throw error;
                // Reconcile the settled refusal with the live timeline before attributing it.
            }
            continue;
        }
        const scenes = await timeline();
        const results = await cards();
        if (story.scenes[0].approvedResultLabel === undefined && results.length === 1 &&
            page.url().includes('/d/1_ZHZV-Iola2BWIUstOfFpLuZPBkiIWta84oYRPnzxZY/') &&
            pendingSubmissions.has(1) &&
            results[0].startsWith('Generated video: A cinematic live-action scene outside a bright, welcoming hotel entrance on a rainy morning.')) {
            story.scenes[0].approvedResultLabel = results[0];
            console.log('Google Vids: adopted the user-approved revised opening card for this project.');
        }
        const inserted = scenes.filter(Boolean).length;
        const pendingOpening = !inserted &&
            (pendingSubmissions?.has(1) || pendingSubmissions?.has('1:alternate'));
        const missingOpening = () => Object.assign(
            Error('VIDS_SUBMISSION_ACTION_REQUIRED: Clip 1 has a submission receipt, but Google Vids did not restore its result or rejection. Check the existing project before submitting again.'),
            {needsReview:true, missingOpeningResult:true});
        let restoredFromTimeline = false;
        if (!results.length && (inserted || pendingOpening)) {
            if (pendingOpening && checkedOpeningPanel) throw missingOpening();
            let unverifiedClip;
            if (inserted && inserted <= end && scenes.slice(0, inserted).every(value => value === true) &&
                scenes.slice(inserted).every(value => value === false) && scenes.length <= inserted + 1) {
                // Timeline media can outlive the generation gallery after a restart.
                // Require every live object to match its same-project receipt before trimming.
                const matchedObjects = new Set();
                for (let clip = 1; clip <= inserted; clip++) {
                    const id = await sceneMediaObject(clip, scenes.length);
                    if (!id || verifiedScenes.get(clip) !== id || matchedObjects.has(id)) {
                        unverifiedClip = clip;
                        break;
                    }
                    matchedObjects.add(id);
                }
                if (!unverifiedClip && inserted === end && scenes.length === end) {
                    await verifyTimelineTrims(inserted, scenes.length);
                    console.log(`Google Vids: ${inserted} clips present in the timeline.`);
                    return;
                }
                restoredFromTimeline = !unverifiedClip && inserted < end && (
                    settings.references?.anchors.includes(inserted + 1) ||
                    pendingSubmissions.has(inserted + 1) ||
                    pendingSubmissions.has(`${inserted + 1}:alternate`));
            }
            if (restoredFromTimeline && checkedMissingGallery) {
                verified = inserted;
            } else {
                const panel = await waitForSingleControl(page, '[aria-label="Generate an AI video clip"]');
                if (await panel.evaluate(element => element.getAttribute('aria-pressed') !== 'true')) await panel.click();
                await page.waitForSelector('video[aria-label^="Generated video:"]', {visible:true,timeout:20000})
                    .catch(error => {
                        if (error.name !== 'TimeoutError') throw error;
                        if (restoredFromTimeline) return;
                        if (pendingOpening) throw missingOpening();
                        throw Error(unverifiedClip
                            ? `Scene ${unverifiedClip} needs its recorded timeline object or matching result card. Google Vids did not restore its result cards.`
                            : 'Google Vids reopened the generation panel but did not restore its result cards. The timeline is preserved.');
                    });
                if (pendingOpening) checkedOpeningPanel = true;
                if (restoredFromTimeline) {
                    checkedMissingGallery = true;
                    console.log(`Google Vids: checking recovery from ${inserted} verified timeline clip(s).`);
                }
                continue;
            }
        }
        // The gallery can display newest first and include results from earlier drafts.
        // Keep each card's DOM index for media verification and insertion.
        const matchedCards = results.map((label, index) => ({
            label, index, number: story.scenes.findIndex(scene => matches(label, scene)) + 1,
        })).filter(card => card.number > 0).sort((a, b) => a.number - b.number);
        const hasUnmatchedCards = results.length > matchedCards.length;
        for (const number of new Set(matchedCards.map(card => card.number))) {
            let candidates = matchedCards.filter(card => card.number === number);
            if (candidates.length < 2 || number > inserted || scenes.slice(0, number).some(value => value !== true)) continue;
            const sceneObject = await sceneMediaObject(number, scenes.length);
            const verifiedCandidates = resolveVerifiedDuplicateCards(candidates, sceneObject, verifiedScenes.get(number));
            if (verifiedCandidates.length === 1 && candidates.length > 1) {
                for (let i = matchedCards.length - 1; i >= 0; i--) {
                    if (matchedCards[i].number === number && matchedCards[i] !== verifiedCandidates[0]) matchedCards.splice(i, 1);
                }
                console.log(`Google Vids: scene ${number} already matches its same-project verified media receipt; preserving its identity without selecting it.`);
                continue;
            }
            await selectScene(number, scenes.length);
            const matchingSources = [];
            for (const card of candidates) {
                const sourceMatches = await verifyMedia(number, scenes.length, card.index, 2000)
                    .then(() => true, error => { if (error.name !== 'TimeoutError') throw error; return false; });
                if (sourceMatches) matchingSources.push(card);
            }
            if (matchingSources.length === 1) {
                const selected = matchingSources[0];
                for (let i = matchedCards.length - 1; i >= 0; i--) {
                    if (matchedCards[i].number === number && matchedCards[i] !== selected) matchedCards.splice(i, 1);
                }
                console.log(`Google Vids: matched timeline scene ${number} to its exact result among ${candidates.length} variations.`);
            }
        }
        const resultNumbers = matchedCards.map(card => card.number);
        if ((!resultNumbers.length && !restoredFromTimeline) || new Set(resultNumbers).size !== resultNumbers.length) {
            console.log('Google Vids result audit:', JSON.stringify({
                timeline: scenes, matched: resultNumbers,
                cards: results.map(label => ({length:label.length, prefix:label.slice(0, 240)})),
            }));
            throw Error('The visible Google Vids result cards do not form a unique consecutive sequence for this story.');
        }
        const lastResult = Math.max(inserted, resultNumbers.at(-1) || 0);
        if (!scenes.length || scenes.includes(null) || scenes.length > inserted + 1 ||
            lastResult > inserted + 1) {
            if (scenes.every(value => value === true)) {
                for (let clip = 1; clip <= Math.min(inserted, end); clip++) {
                    if (resultNumbers.includes(clip)) continue;
                    const objectId = await sceneMediaObject(clip, scenes.length);
                    if (objectId && verifiedScenes.get(clip) === objectId) continue;
                    throw Error(`Scene ${clip} is occupied but has no matching verified media receipt or uniquely matched result card. Verify its timeline object against the saved result in this project before continuing.`);
                }
            }
            throw Error(`Google Vids shows ${scenes.length} timeline scenes, ${inserted} occupied, and ${results.length} generated clips. The timeline could not be reconciled safely.`);
        }
        if (await moveEmptySceneToEnd(scenes)) continue;
        while (verified < inserted) {
            const clip = verified + 1;
            const cardIndex = matchedCards.find(card => card.number === clip)?.index ?? -1;
            const sceneObject = await sceneMediaObject(clip, scenes.length);
            if (sceneObject && verifiedScenes.get(clip) === sceneObject) {
                verified = clip;
                continue;
            }
            if (cardIndex < 0) {
                throw Object.assign(Error(`Scene ${clip} is occupied but has no matching result card or verified media receipt. The timeline is preserved.`), {needsReview:true});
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
            await verifyTimelineTrims(inserted, scenes.length);
            console.log(`Google Vids: ${inserted} clips present in the timeline.`);
            return;
        }
        if (lastResult === inserted + 1) {
            const number = inserted + 1;
            let updated = await timeline();
            if (await moveEmptySceneToEnd(updated)) continue;
            if (updated.length === inserted && updated.every(value => value === true)) {
                await selectScene(inserted, inserted);
                const addScene = await singleControl(page, '#newSceneButton[aria-label="New scene (Ctrl+M)"]');
                await clickTransition(addScene);
                console.log(`Google Vids: waiting for the new empty scene for saved clip ${number}.`);
                await page.waitForFunction(count =>
                    document.querySelectorAll('.punch-filmstrip-thumbnail[data-slide-page-id]').length >= count,
                    {timeout:15000}, number);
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
            const resultLabel = matchedCards.find(card => card.number === number)?.label;
            // Selecting the new scene can briefly unmount the gallery rail while Vids
            // hydrates the saved result. Wait in this same project before reviewing.
            const gallery = await waitForSingleControl(page, '[aria-label="Generate an AI video clip"]');
            if (await gallery.evaluate(button => button.getAttribute('aria-pressed') !== 'true')) await gallery.click();
            await page.waitForFunction(label => {
                const videos = [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
                    .filter(video => video.getClientRects().length && video.getAttribute('aria-label') === label);
                return videos.length === 1;
            }, {timeout:15000}, resultLabel);
            await page.evaluate(label => {
                const video = [...document.querySelectorAll('video[aria-label^="Generated video:"]')]
                    .find(item => item.getClientRects().length && item.getAttribute('aria-label') === label);
                video?.scrollIntoView({block:'end', inline:'nearest'});
            }, resultLabel);
            const insert = (await page.waitForFunction(findInsertControlForResult, {timeout:15000}, resultLabel).catch(error => {
                if (error.name !== 'TimeoutError') throw error;
                throw Object.assign(Error(`VIDS_SUBMISSION_ACTION_REQUIRED: Clip ${number} is saved, but its result card did not expose a unique enabled Insert control. Insert the saved result into the empty scene in this project, then retry.`), {needsReview:true});
            })).asElement();
            await insert.scrollIntoView();
            await clickTransition(insert);
            console.log(`Google Vids: waiting for scene ${number} to load the inserted clip.`);
            const insertDeadline = Date.now() + 30000;
            let insertedObject = '';
            while (Date.now() < insertDeadline) {
                const live = await timeline();
                if (live.length === number && live.every(value => value === true)) {
                    insertedObject = await sceneMediaObject(number, number);
                    if (insertedObject) break;
                }
                await pause(500);
            }
            if (!insertedObject) throw Error(`Clip ${number} insert is still unverified in scene ${number}. The generated clip is saved.`);
            const insertedLabel = matchedCards.find(card => card.number === number).label;
            const liveCards = await cards();
            const liveCardIndex = liveCards.indexOf(insertedLabel);
            if (liveCardIndex < 0 || liveCardIndex !== liveCards.lastIndexOf(insertedLabel)) {
                throw Error(`Clip ${number}'s generated card changed during insert. Rechecking the existing timeline before continuing.`);
            }
            await verifyMedia(number, number, liveCardIndex, 30000).catch(error => {
                if (error.name !== 'TimeoutError') throw error;
                throw Error(`Scene ${number} exists, but its video source could not be matched to the generated clip. Rechecking the existing timeline before continuing.`);
            });
            if (await sceneMediaObject(number, number) !== insertedObject) {
                throw Error(`Scene ${number}'s media changed during insert verification.`);
            }
            saveVerifiedScene(number, insertedObject);
            verified = number;
            console.log(`Google Vids: verified clip ${number} in timeline scene ${number}.`);
            continue;
        }
        if (lastResult !== inserted || inserted === 0) throw Error('Generate the opening clip before continuing this Vids project.');
        await verifyTimelineTrims(inserted - 1, scenes.length);
        const scene = story.scenes[inserted];
        const compactFailure = value => value.normalize('NFKC').replace(/[â€˜â€™]/g, "'")
            .replace(/[â€œâ€]/g, '"').replace(/[\s\u200b\ufeff]/g, '');
        const rejectionFor = prompt => state.failures.find(entry =>
            compactFailure(entry.group).replace(/^(?:@?Image\d+)+/i, '').startsWith(compactFailure(prompt)));
        const next = inserted + 1;
        if (pendingSubmissions.has(next) && hasUnmatchedCards) {
            throw Object.assign(Error(`VIDS_SUBMISSION_ACTION_REQUIRED: Clip ${next} is missing from the timeline, but the gallery contains a result whose prompt could not be matched. Resolve the existing result before submitting again.`), {needsReview:true});
        }
        let alternateSubmission = `${next}:alternate`;
        let revisionAttempt = 1;
        while (pendingSubmissions.has(`${next}:alternate:${revisionAttempt + 1}`)) {
            revisionAttempt++;
            alternateSubmission = `${next}:alternate:${revisionAttempt}`;
        }
        // After a restart, Vids can show a failure tile whose group contains UI
        // text rather than the submitted prompt. Use the verified timeline and
        // the sole unresolved submission to reconcile that failure.
        const onlyCompletedResults = !hasUnmatchedCards && state.ready === results.length &&
            resultNumbers.every(number => number <= inserted);
        const earlierRefusals = new Set(story.scenes.slice(0, inserted).flatMap(completed =>
            [completed.prompt, completed.alternate_prompt, completed.saved_result_prompt]
                .filter(Boolean).map(prompt => rejectionFor(prompt)).filter(Boolean)));
        const unresolvedFailures = state.failures.filter(entry => !earlierRefusals.has(entry));
        const unlabelledRefusal = onlyCompletedResults && verified === inserted &&
            !state.active && isPolicyRefusal(state.failure) &&
            (state.failures.length === 0 || (unresolvedFailures.length === 1 &&
                unresolvedFailures[0].message === state.failure)) &&
            pendingSubmissions.has(next) &&
            !story.scenes.slice(next).some((_, index) => {
                const number = next + index + 1;
                return pendingSubmissions.has(number) || pendingSubmissions.has(`${number}:alternate`);
            });
        if (unlabelledRefusal && !pendingSubmissions.has(alternateSubmission)) {
            console.log(`Google Vids: matched the visible rejection to clip ${next}, the only unresolved submission after the verified timeline.`);
        }
        // A saved submission is only a receipt. Let a restoring gallery
        // catch up, then reconcile the live timeline, cards, and render again.
        const receipt = pendingSubmissions.has(alternateSubmission) ? alternateSubmission : next;
        const recordedAlternateRefusal = scene.alternate_prompt &&
            pendingSubmissions.refusal?.(alternateSubmission, scene.alternate_prompt);
        const hasMatchingFailure = recordedAlternateRefusal || rejectionFor(scene.prompt) ||
            (scene.alternate_prompt && rejectionFor(scene.alternate_prompt));
        if (pendingSubmissions.has(receipt) && !hasMatchingFailure && !state.failure) {
            if (!pendingRecheckDeadlines.has(receipt)) {
                pendingRecheckDeadlines.set(receipt, Date.now() + 15000);
                console.log(`Google Vids: rechecking live timeline and result cards for saved clip ${next}.`);
            }
            if (Date.now() < pendingRecheckDeadlines.get(receipt)) {
                await pause(1500);
                continue;
            }
        }
        let retryRevisedClip = false;
        const previousRevisions = pendingSubmissions.revisionFailures?.(next) || [];
        if (pendingSubmissions.has(alternateSubmission)) {
            const latest = previousRevisions.find(entry => entry.receipt === alternateSubmission);
            if (latest && !state.active && onlyCompletedResults && verified === inserted) {
                try {
                    const prepared = scene.alternate_prompt;
                    const replacement = prepared && prepared !== scene.prompt &&
                        previousRevisions.every(entry => entry.prompt !== prepared)
                        ? prepared : await authorVidsRevision({
                        story, sceneNumber:next, aspect:settings.aspect, refusal:latest.message,
                        previousRevisions:previousRevisions.map(entry => entry.prompt),
                    });
                    if (replacement) {
                        saveRevision(next, replacement);
                        scene.alternate_prompt = replacement;
                        alternateSubmission = `${next}:alternate:${revisionAttempt + 1}`;
                        retryRevisedClip = true;
                    }
                } catch (error) {
                    throw Object.assign(Error(`VIDS_SUBMISSION_ACTION_REQUIRED: Clip ${next} revision ${revisionAttempt + 1} could not be prepared. ${error.message}`), {needsReview:true});
                }
            }
        }
        if (pendingSubmissions.has(alternateSubmission)) {
            const refusal = recordedAlternateRefusal?.message ||
                (scene.alternate_prompt && rejectionFor(scene.alternate_prompt))?.message ||
                (unlabelledRefusal || (!state.failures.length && isPolicyRefusal(state.failure)) ? state.failure : '');
            const message = refusal
                ? `Clip ${next}'s revised attempt was rejected by Google Vids. ${refusal}`
                : `Clip ${next}'s revised attempt is recorded, but its result could not be verified.`;
            throw Object.assign(Error(`VIDS_SUBMISSION_ACTION_REQUIRED: ${message} Verified timeline clips are preserved.`), {needsReview:true});
        }
        // Vids sometimes exposes only the generic refusal banner, without a
        // prompt-bearing failure card. Attribute it only to the latest pending
        // scene when all preceding scenes have been verified.
        const rejected = pendingSubmissions.refusal?.(next, scene.prompt) || rejectionFor(scene.prompt) ||
            (unlabelledRefusal || (pendingSubmissions.has(next) && !state.failures.length && isPolicyRefusal(state.failure))
                ? {message:state.failure, group:scene.prompt} : null);
        if (rejected && isPolicyRefusal(rejected.message) && !scene.alternate_prompt) {
            try {
                scene.alternate_prompt = await authorVidsRevision({
                    story, sceneNumber:next, aspect:settings.aspect, refusal:rejected.message,
                });
                if (scene.alternate_prompt) {
                    saveRevision(next, scene.alternate_prompt);
                    console.log(`Google Vids: MCP authored a replacement for the confirmed refusal on clip ${next}.`);
                    continue; // Re-read live result cards, render status and refusal before submitting.
                }
                throw Error('No usable replacement was returned.');
            } catch (error) {
                if (error?.code === 'VIDS_REVISION_DISABLED' || error?.needsReview) throw error;
                throw Object.assign(Error(`MCP could not save a usable revision for Google Vids clip ${next}.`), {needsReview:true});
            }
        }
        const alternate = (retryRevisedClip || (rejected && isPolicyRefusal(rejected.message)))
            && scene.alternate_prompt?.trim() && scene.alternate_prompt.trim() !== scene.prompt.trim();
        const prompt = alternate ? scene.alternate_prompt : scene.prompt;
        const previousRejection = rejectionFor(prompt);
        if (previousRejection || (state.failure && !state.failures.length && !alternate)) {
            console.log(`Google Vids: clip ${inserted + 1} still has a saved rejection. No new generation submitted on this retry.`);
            throw Object.assign(Error(previousRejection?.message || state.failure), {rejectedPrompt:true});
        }
        const submission = alternate ? alternateSubmission : next;
        const recoveryReceipt = `${next}:missing-create-retry`;
        const retryMissingCreate = pendingSubmissions.has(submission) &&
            !pendingSubmissions.has(recoveryReceipt) && restoredFromTimeline &&
            settings.references?.anchors.includes(next) && pendingRecheckDeadlines.has(receipt) &&
            !state.active && !state.ready && !state.failure && !state.failures.length &&
            !results.length && scenes.length === inserted;
        if (pendingSubmissions.has(submission) && !retryMissingCreate) {
            console.log('Google Vids pending audit:', JSON.stringify({
                next, timeline:scenes, matched:resultNumbers, active:state.active,
                ready:state.ready, failure:state.failure, cards:results.map(label => label.slice(0, 200)),
            }));
            if (state.failure) {
                throw Object.assign(Error(`VIDS_SUBMISSION_ACTION_REQUIRED: Google Vids shows a failure, but its result card could not be matched to clip ${next}. ${state.failure.trim()} Verified timeline clips are preserved.`), {needsReview:true});
            }
            throw Object.assign(Error(`VIDS_SUBMISSION_ACTION_REQUIRED: Clip ${next} has a saved submission, but Google Vids shows no matching active render, result, or rejection. Verify the outcome in the existing project before submitting again. Completed clips are preserved.`), {needsReview:true});
        }
        if (alternate) console.log(`Google Vids: submitting the saved alternate shot for clip ${next} once.`);
        try {
            const onRenderStarted = async () => {
                try {
                    console.log(`Google Vids: checking scene ${inserted} timeline trim while clip ${next} renders.`);
                    await trimContinuation(inserted, scenes.length, false);
                    checkedTrims.add(inserted);
                } catch (error) {
                    console.log(`Google Vids: scene ${inserted} could not be trimmed during clip ${next}'s render. Will recheck the timeline after insertion. ${error.message}`);
                }
            };
            const markSubmitted = () => pendingSubmissions.add(retryMissingCreate ? recoveryReceipt : submission);
            if (settings.references?.anchors.includes(next)) {
                if (retryMissingCreate) console.log(`Google Vids: timeline verified through clip ${inserted}. Retrying missing Create clip ${next} once.`);
                await submitReferenceAnchor(page, story, next, prompt, settings, markSubmitted, onRenderStarted,
                    previousRevisions.map(entry => entry.prompt));
            } else {
                const sourceCard = matchedCards.find(card => card.number === inserted);
                if (!sourceCard) {
                    throw Object.assign(Error(`VIDS_SUBMISSION_ACTION_REQUIRED: Clip ${next} needs the matching result card for verified clip ${inserted} before Extend.`), {needsReview:true});
                }
                const replaceableDrafts = [
                    scene.superseded_extend_prompt,
                    ...story.scenes.slice(0, verified).flatMap(completed =>
                        [completed.prompt, completed.alternate_prompt, completed.saved_result_prompt, completed.superseded_extend_prompt]),
                ].filter(Boolean);
                await projectAction(page, 'extend', prompt, {...settings, seconds:10, replaceableDrafts}, true, markSubmitted,
                    inserted, sourceCard.index, onRenderStarted);
            }
        } catch (error) {
            if (error.rejectedPrompt) {
                pendingSubmissions.recordRefusal?.(submission, prompt, error.message);
                continue;
            }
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
    const saveProject = (url, submitted, revisions, verifiedMedia, openingRefusal, clipRefusals) => {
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
            ...(openingRefusal ? {openingRefusal} : {}),
            ...(clipRefusals ? {clipRefusals} : {}),
            ...(settings?.references?.fingerprint ? {referenceFingerprint:settings.references.fingerprint, referenceAnchors:settings.references.anchors} : {}),
        }) + '\n', 'utf8');
        fs.renameSync(temporary, checkpoint);
    };
    let referencesAfterClip = 0;
    const configureReferencePrompts = () => {
        for (const clip of settings.references?.anchors || []) {
            const scene = resumePackage.scenes[clip - 1];
            scene.saved_result_prompt ||= scene.prompt;
            scene.referenceImageCount = vidsReferences.filesFor(settings.references, clip).length;
            scene.prompt = vidsReferences.anchorPrompt(resumePackage, clip);
        }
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
        const savedReferencePlan = project && belongsToRun ? savedProject.referenceFingerprint : null;
        const savedUrl = savedProject.url?.split(/[?#]/)[0];
        const sameSavedRun = project && belongsToRun && savedUrl === project.split(/[?#]/)[0];
        if (!project || sameSavedRun) {
            const previousClips = sameSavedRun && !savedReferencePlan ? Math.max(0,
                ...Object.keys(savedProject.verifiedMedia || {}).map(Number).filter(Number.isInteger),
                ...(savedProject.submitted || []).map(item => Number(String(item).split(':')[0])).filter(Number.isInteger)) : 0;
            referencesAfterClip = previousClips;
            if (previousClips <= index) settings.references = vidsReferences.plan(file, resumePackage, {afterClip:previousClips,allowMissing:!savedReferencePlan});
            if (savedReferencePlan && settings.references?.fingerprint !== savedReferencePlan) {
                throw vidsReferences.referenceAction('Restore the original reference images for this project before retrying.');
            }
            if (savedReferencePlan && Array.isArray(savedProject.referenceAnchors)) {
                settings.references.anchors = savedProject.referenceAnchors;
            }
            if (!settings.references?.pending?.length) configureReferencePrompts();
            if (previousClips && settings.references?.anchors.length) {
                console.log('Google Vids: references enabled from untouched clip ' + settings.references.anchors[0] + '.');
            }
        }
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
        settings = {seconds:Number(duration || (mode === 'extend' ? 10 : story.scenes[0].seconds || 15)),
            aspect:ratio || story.aspect_ratio || '9:16',resolution};
        if (![15,10].includes(settings.seconds) || !['9:16','16:9'].includes(settings.aspect)
            || !['720p','1080p'].includes(resolution) || (mode === 'extend' && settings.seconds !== 10)) {
            throw Error('Google Vids Create supports 10 or 15 seconds; Extend requires 10 seconds.');
        }
        if (!String(prompt || '').trim()) throw Error('The scene has no prompt.');
    }
    const savedStandalone = standalone ? readProject() : {};
    const sameStandaloneProject = project && savedStandalone.url &&
        project.split(/[?#]/)[0] === savedStandalone.url.split(/[?#]/)[0];
    const standaloneBrowser = standalone ? require('./google_vids_standalone_browser') : null;
    const selectedStandalone = standaloneBrowser?.selectedAccount();
    const standaloneProfile = (sameStandaloneProject && savedStandalone.standaloneProfile)
        || selectedStandalone?.profile || '';
    const standaloneAccount = standalone && standaloneProfile
        ? accountManager.findAccount(accountManager.load(), standaloneProfile) : null;
    const browser = standalone
        ? await standaloneBrowser.open(process.env.VEO_VIDS_ACCOUNT_BROWSER_PORT || 9323, standaloneAccount)
        : await connectAutomationBrowser({browserURL:'http://127.0.0.1:' + port});
    const requireSignIn = tab => {
        if (standalone && new URL(tab.url()).hostname === 'accounts.google.com') {
            throw standaloneBrowser.accountAction('Sign in to Google in the Accounts tab Chrome profile (' +
                standaloneAccount.label + '), then retry.');
        }
    };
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
                requireSignIn(tab);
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
                if (settings.references?.pending?.length) {
                    await require('./google_vids_native_images').prepareMissing(tab, settings.references.pending, singleControl);
                    settings.references = vidsReferences.plan(file, resumePackage, {afterClip:referencesAfterClip});
                    configureReferencePrompts();
                    saveProject(tab.url());
                }
                const saved = readProject();
                const approvedOpening = saved.approvedOpening;
                if (approvedOpening?.project === tab.url().split(/[?#]/)[0]
                    && typeof approvedOpening.prompt === 'string' && settings.references?.byClip
                    && settings.references.byClip[1]?.some(file => path.basename(file) === approvedOpening.reference)) {
                    settings.references.byClip[1] = settings.references.byClip[1].filter(
                        file => path.basename(file) === approvedOpening.reference
                    );
                    resumePackage.scenes[0].referenceImageCount = 1;
                    resumePackage.scenes[0].alternate_prompt = approvedOpening.prompt;
                }
                const pending = new Set(saved.submitted || []);
                const revisions = saved.revisions || {};
                for (const [number, prompt] of Object.entries(revisions)) {
                    const scene = resumePackage.scenes[Number(number)-1];
                    if (scene && typeof prompt === 'string' && !(Number(number) === 1 && scene.alternate_prompt === approvedOpening?.prompt)) scene.alternate_prompt = prompt;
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
                if (resumePackage.preset_id === 'reference-micro-drama'
                    && index + 1 === resumePackage.scenes.length
                    && resumePackage.scenes.every((_, sceneIndex) => verifiedScenes.has(sceneIndex + 1))
                    && (await progressSnapshot(tab)).savingBlocked) {
                    await finishStory(tab, file, index + 1, python, resumePackage.title, settings.aspect,
                        Object.fromEntries(verifiedScenes));
                    return;
                }
                const confirmedScene = process.argv.slice(11).find(arg => arg.startsWith('--confirm-scene='))?.slice(16);
                const pendingSubmissions = {
                    has: clip => pending.has(clip),
                    revisionFailures: clip => Object.entries(readProject().clipRefusals || {})
                        .filter(([receipt, entry]) => pending.has(receipt) &&
                            (receipt === `${clip}:alternate` || receipt.startsWith(`${clip}:alternate:`)) &&
                            entry?.prompt && isPolicyRefusal(entry.message))
                        .map(([receipt, entry]) => ({receipt, ...entry})),
                    refusal: (clip, prompt) => {
                        const record = readProject().clipRefusals?.[clip];
                        return pending.has(clip) && record?.prompt === prompt && isPolicyRefusal(record.message)
                            ? record : null;
                    },
                    recordRefusal: (clip, prompt, message) => {
                        const receipts = {...readProject().clipRefusals, [clip]:{prompt, message}};
                        saveProject(tab.url(), [...pending], undefined, undefined, undefined, receipts);
                    },
                    add: clip => {
                        pending.add(clip);
                        saveProject(tab.url(), [...pending]);
                    },
                };
                const openingRecovery = '1:missing-create-retry';
                let openingGalleryChecked = false;
                for (let retry = 0; ; retry++) {
                    try {
                        const state = await progressSnapshot(tab);
                        const hasTimelineMedia = await tab.evaluate(() =>
                            !!document.querySelector('.punch-filmstrip-thumbnail image'));
                        const openingScene = resumePackage.scenes[0];
                        const normalize = value => value.replace(/\s+/g, ' ').trim();
                        const rejectionFor = prompt => state.failures.find(entry =>
                            normalize(entry.group).startsWith(normalize(prompt)) ||
                            (openingScene.referenceImageCount && entry.group.replace(/\s+/g, '')
                                .replace(/^(?:@Image\d+)+/, '').startsWith(prompt.replace(/\s+/g, ''))));
                        const projectKey = tab.url().split(/[?#]/)[0];
                        const recordedRefusal = readProject().openingRefusal;
                        const rejectedOpening = rejectionFor(openingScene.prompt) ||
                            (recordedRefusal?.project === projectKey && pendingSubmissions.has(1) &&
                             recordedRefusal.prompt === openingScene.prompt && isPolicyRefusal(recordedRefusal.message)
                                ? recordedRefusal : null) ||
                            (pending.size === 1 && pendingSubmissions.has(1) && !state.active &&
                             !state.ready && !hasTimelineMedia && !state.failures.length && isPolicyRefusal(state.failure)
                                ? {message:state.failure} : null);
                        let openingPrompt = openingScene.prompt;
                        let submission = 1;
                        const useApprovedOpening = approvedOpening && openingScene.alternate_prompt === approvedOpening.prompt
                            && pendingSubmissions.has('1:alternate');
                        if (useApprovedOpening) {
                            openingPrompt = approvedOpening.prompt;
                            submission = '1:approved-set-only';
                            const rejection = rejectionFor(openingPrompt);
                            if (!state.active && !state.ready && !hasTimelineMedia && rejection) {
                                throw Object.assign(Error('Opening clip needs review: ' + rejection.message), {rejectedPrompt:true});
                            }
                        } else if (!state.active && !state.ready && !hasTimelineMedia && rejectedOpening) {
                            if (isPolicyRefusal(rejectedOpening.message)) {
                                saveProject(tab.url(), [...pending], revisions, undefined,
                                    {project:projectKey, prompt:openingScene.prompt, message:rejectedOpening.message});
                            }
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
                        if (submission === 1 && openingGalleryChecked && pending.size === 1 &&
                            pending.has(1) && !state.active && !state.ready && !state.failure &&
                            !state.failures.length && !hasTimelineMedia && !recordedRefusal) {
                            submission = openingRecovery;
                        }
                        if (!state.active && !state.ready && (!state.failure || state.failures.length || submission === '1:alternate') && !hasTimelineMedia && !pendingSubmissions.has(submission)) {
                            if (!await tab.$(editor).then(box => box?.isVisible())) {
                                const panel = await singleControl(tab, '[aria-label="Generate an AI video clip"]');
                                if (await panel.evaluate(element => element.getAttribute('aria-pressed') !== 'true')) await panel.click();
                                await tab.waitForSelector(editor, {visible:true,timeout:15000});
                            }
                            if (!await fillOpeningPrompt(tab, openingPrompt, [...state.failures, ...[openingScene.saved_result_prompt, openingScene.prompt, saved.revisions?.[1]].filter(Boolean).map(group=>({group}))])) throw Error('The opening prompt editor is unavailable in the saved project.');
                            const required = resumePackage.scenes.reduce((sum, scene) => sum + Number(scene.seconds), 0);
                            await tab.bringToFront();
                            const remaining = await readVidsQuota(tab, {keepOpen:true});
                            console.log(`Google Vids quota: ${remaining}s available, ${required}s required for the full story.`);
                            if (!Number.isFinite(required) || remaining < required) {
                                throw Object.assign(Error('VIDS_ACCOUNT_ACTION_REQUIRED: The account linked to this saved project cannot cover the full story.'), {needsReview:true});
                            }
                            await applySettings(tab, {...settings,seconds:openingScene.seconds});
                            const openingRefs = vidsReferences.filesFor(settings.references, 1);
                            if (useApprovedOpening) {
                                await tab.click(editor);
                                const selector = '.collapsiblePromptBoxContainerWithTabs button[aria-label^="Remove image "]';
                                for (let round = 0; round < 3; round++) {
                                    const visible = (await tab.$$(selector));
                                    if (!visible.length) break;
                                    const count = visible.length;
                                    await visible.at(-1).click();
                                    await tab.waitForFunction((selector, count) => document.querySelectorAll(selector).length < count,
                                        {timeout:5000}, selector, count);
                                }
                            }
                            if (openingRefs) await vidsReferences.attach(tab, openingRefs, singleControl);
                            const baseline = await progressSnapshot(tab);
                            if (submission === openingRecovery && (baseline.active || baseline.ready || baseline.failure ||
                                baseline.failures.length || await tab.evaluate(() =>
                                    !!document.querySelector('.punch-filmstrip-thumbnail image')))) {
                                openingGalleryChecked = false;
                                continue;
                            }
                            const generate = await singleControl(tab, '[aria-label="Generate"]');
                            pendingSubmissions.add(submission);
                            if (submission === openingRecovery) console.log('Google Vids: retrying the missing opening clip once in the existing project.');
                            await clickTransition(generate);
                            try {
                                await watchProgress(tab, {baseline});
                            } catch (error) {
                                if (error.rejectedPrompt && (submission === 1 || submission === openingRecovery)) {
                                    saveProject(tab.url(), [...pending], revisions, undefined,
                                        {project:projectKey, prompt:openingPrompt, message:error.message});
                                    continue;
                                }
                                throw error;
                            }
                        }
                        await resumeStory(tab, resumePackage, index + 1, settings, pendingSubmissions, verifiedScenes, saveRevision, saveVerifiedScene, confirmedScene);
                        break;
                    } catch (error) {
                        if (error.missingOpeningResult && !openingGalleryChecked && pending.size === 1 && pending.has(1)) {
                            openingGalleryChecked = true;
                            continue;
                        }
                        if (error.rejectedPrompt || error.needsReview || retry === 3) throw error;
                        console.log(`Google Vids auto retry ${retry + 1}/3: ${error.message} Rechecking the existing project in 5 seconds.`);
                        await pause(5000);
                    }
                }
                if (index + 1 === resumePackage.scenes.length) await finishStory(tab, file, index + 1, python, resumePackage.title, settings.aspect, Object.fromEntries(verifiedScenes));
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
        requireSignIn(page);
        const entry = await page.waitForFunction(() => [...document.querySelectorAll(
            '.appsDocsGettingStartedEntryPointSelectionViewLabel'
        )].find(el => el.textContent.trim() === 'Create AI videos' && el.getClientRects().length),
        {timeout:20000}).catch(error => {
            requireSignIn(page);
            throw error;
        });
        console.log('Opening Google Vids Create AI videos.');
        await clickTransition(entry.asElement());
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            for (const tab of await browser.pages()) {
                if (!projectUrl.test(tab.url()) || (tab !== page && existing.includes(tab))) continue;
                if (!await fillOpeningPrompt(tab, resumePackage?.scenes[0].prompt || prompt)) continue;
                if (autoOpening) {
                    if (settings.references?.pending?.length) {
                        saveProject(tab.url());
                        process.argv[6] = tab.url();
                        await browser.disconnect();
                        await main(checkedAccounts);
                        return;
                    }
                    const required = resumePackage.scenes.reduce((sum, scene) => sum + Number(scene.seconds), 0);
                    if (!Number.isFinite(required) || required <= 0) throw Error('The full story duration could not be calculated.');
                    const remaining = await readVidsQuota(tab, {keepOpen:true});
                    const accounts = accountManager.load();
                    const current = standalone ? (accountManager.findAccount(accounts, standaloneProfile)?.label || 'Standalone') : accounts.browser || accounts.accounts[accounts.current]?.label;
                    console.log(`Google Vids quota (${current || 'current browser'}): ${remaining}s available, ${required}s required for the full story.`);
                    if (remaining < required) {
                        if (standalone) throw standaloneBrowser.accountAction('The selected account does not have enough Google Vids seconds. Choose another account in Accounts and start the story.');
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
module.exports = {finishStory, trimTimelineScene, watchProgress, readStable, clickTransition, applySettings, readVidsQuota, projectAction, resumeStory, variationControl, findTimelineScenePoint, findTimelineTrimPoint, resolveVerifiedDuplicateCards, findInsertControlForResult, waitForSingleControl};
if (require.main === module) main().catch(error => {
    const setupRequired = error.code === 'VIDS_REVISION_DISABLED' ? 'VIDS_REVISION_DISABLED: ' : '';
    console.error('RECOVERY_REVIEW_REQUIRED: ' + setupRequired + error.message);
    process.exitCode = 2;
});
