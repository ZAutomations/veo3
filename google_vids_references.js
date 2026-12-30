'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

const referenceAction = message => Object.assign(
    Error('VIDS_REFERENCE_ACTION_REQUIRED: ' + message), {needsReview:true});

function clipPlan(folder, story, afterClip, allowMissing) {
    const byClip = {};
    const missing = new Set();
    const fingerprint = createHash('sha256');
    const fileHashes = new Map();
    let elapsed = 0;
    for (const [index, scene] of story.scenes.entries()) {
        if (!Object.hasOwn(scene, 'reference_images')) {
            if (story.reference_refresh_seconds === 20 && (!index || elapsed + Number(scene.seconds) > 20)) {
                throw referenceAction('Clip ' + (index + 1) + ' must attach the visible cast and set references after the 20-second continuity window.');
            }
            elapsed += Number(scene.seconds);
            continue;
        }
        elapsed = Number(scene.seconds);
        const names = scene.reference_images;
        if (!Array.isArray(names) || !names.length || names.length > 3 || new Set(names.map(name => String(name).toLowerCase())).size !== names.length) {
            throw referenceAction('Clip ' + (index + 1) + ' needs one to three distinct reference images.');
        }
        byClip[index + 1] = names.map(name => {
            if (typeof name !== 'string' || path.basename(name) !== name || !/^[^<>:"/\\|?*]+\.(png|jpe?g|webp)$/i.test(name)) {
                throw referenceAction('Clip ' + (index + 1) + ' has an invalid local reference filename.');
            }
            const file = path.resolve(folder, name);
            if (!fileHashes.has(file)) {
                if (!fs.lstatSync(file, {throwIfNoEntry:false})?.isFile()) missing.add(name);
                else fileHashes.set(file, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
            }
            return file;
        });
        fingerprint.update(JSON.stringify([index + 1, ...names.map((name, i) =>
            [name, fileHashes.get(byClip[index + 1][i])])]));
    }
    let pending = [];
    if (missing.size) {
        const guide = path.join(path.dirname(folder), 'REFERENCE_IMAGE_PROMPTS.txt');
        const blocks = allowMissing && fs.existsSync(guide) ? fs.readFileSync(guide, 'utf8').split(/\r?\n\s*\r?\n/) : [];
        const prompts = new Map(blocks.map(block => {
            const lines = block.trim().split(/\r?\n/);
            return [lines.shift(), lines.join(' ').trim()];
        }));
        const unknown = [...missing].filter(name => !prompts.get(name));
        if (unknown.length) throw referenceAction('Missing approved images or image prompts for: ' + unknown.join(', ') + '.');
        pending = [...missing].map(name => ({file:path.resolve(folder,name),prompt:prompts.get(name)}));
    }
    return {byClip, pending, anchors:Object.keys(byClip).map(Number).filter(number => number > afterClip),
        fingerprint:pending.length ? null : fingerprint.digest('hex')};
}

function filesFor(plan, number) {
    return plan?.byClip ? plan.byClip[number] : plan?.files;
}

function plan(file, story, {afterClip = 0, allowMissing = false} = {}) {
    const folder = path.join(path.dirname(file), 'reference_images');
    if (story.reference_refresh_seconds === 20 || story.scenes.some(scene => Object.hasOwn(scene, 'reference_images'))) return clipPlan(folder, story, afterClip, allowMissing);
    if (story.preset_id !== 'reference-micro-drama') return null;
    let files, pending = [];
    if (story.shared_micro_drama_refs === true && path.basename(path.dirname(file)) === 'google_vids') {
        const parent = path.dirname(path.dirname(file));
        const shared = path.join(parent, 'character_refs');
        const refs = JSON.parse(fs.readFileSync(path.join(parent, 'refs.json'), 'utf8'));
        const {resolveImage} = require('./micro_drama_companion');
        files = refs.refs.map(ref => resolveImage(shared, ref.file));
        const missing = refs.refs.filter((_, index) => !files[index]).map(ref => ref.file);
        if (missing.length) {
            if (!allowMissing) throw referenceAction('Restore the missing shared reference images in ' + shared + ': ' + missing.join(', ') + '.');
            const guide = path.join(parent, 'REFERENCE_IMAGE_PROMPTS.txt');
            const blocks = fs.existsSync(guide) ? fs.readFileSync(guide, 'utf8').split(/\r?\n\s*\r?\n/) : [];
            const prompts = new Map(blocks.map(block => {
                const lines = block.trim().split(/\r?\n/);
                return [lines.shift(), lines.join(' ').trim()];
            }));
            const unknown = missing.filter(name => !prompts.get(name));
            if (unknown.length) throw referenceAction('Missing image prompts for shared references: ' + unknown.join(', ') + '.');
            pending = missing.map(name => ({file:path.join(shared, name), prompt:prompts.get(name)}));
        }
    } else {
        if (!fs.existsSync(folder)) return null;
        files = fs.readdirSync(folder, {withFileTypes:true})
            .filter(entry => entry.isFile() && /\.(png|jpe?g|webp)$/i.test(entry.name))
            .map(entry => path.resolve(folder, entry.name)).sort();
    }
    if (!files.length || files.length > 3) {
        throw referenceAction('Put one to three approved PNG, JPG or WEBP images in ' + folder + '.');
    }
    const anchors = [];
    let elapsed = 0;
    for (const [index, scene] of story.scenes.entries()) {
        if (index < afterClip) continue;
        if (index === afterClip || elapsed >= 35) {
            anchors.push(index + 1);
            elapsed = 0;
        }
        elapsed += scene.seconds;
    }
    const fingerprint = createHash('sha256');
    if (!pending.length) for (const image of files) fingerprint.update(path.basename(image)).update(fs.readFileSync(image));
    return {anchors, files, pending, fingerprint:pending.length ? null : fingerprint.digest('hex')};
}

function anchorPrompt(story, number) {
    const scene = story.scenes[number - 1];
    if (scene.reference_images) {
        const assignments = scene.reference_images.map((name, index) =>
            'Image' + (index + 1) + ' shows ' + path.basename(name, path.extname(name)).replace(/-/g, ' '));
        return 'CREATE one ' + scene.seconds + '-second shot. Use only the attached references as identity and set guides. ' +
            'Begin with a deliberate new shot preserving the story continuity. Keep skin and fabric natural, with clean photographic edges. ' +
            assignments.join('. ') + '.\n' + scene.prompt.replace(/^(?:EXTEND|CREATE)[^\n]*\n/i, '');
    }
    if (number === 1) return scene.prompt;
    const start = /(?:^|\s)(?:00[.:]0+|0(?:\.0+)?)\s*(?:s\s*)?[-\u2013\u2014]/.exec(scene.prompt);
    if (!start) throw referenceAction('Clip ' + number + ' needs timed action starting at zero for its reference re-anchor.');
    return [
        'CREATE a new 10-second shot of the same live-action scene. Use attached portraits for facial identity and wardrobe and the set reference for layout and lighting. Begin on a motivated matching angle cut with the same screen direction. Clean natural skin, fabric and hair with soft photographic edges. No contour lines, etching, halos or artificial sharpening.',
        'Match the preceding scene posture, props and eye lines: ' + scene.start_state,
        scene.prompt.slice(start.index).trim(),
    ].join('\n');
}

async function attach(page, files, singleControl) {
    const draft = '.collapsiblePromptBoxContainerWithTabs';
    const state = () => page.$eval(draft, box => {
        const visible = el => !!el.getClientRects().length;
        const buttons = [...box.querySelectorAll('button')].filter(visible);
        const previews = buttons.filter(button => /^(remove|delete)\b/i.test(button.getAttribute('aria-label') || ''));
        const loaded = [...box.querySelectorAll('img')].filter(img => visible(img) && img.complete && img.naturalWidth > 0);
        const consent = [...document.querySelectorAll('[role="dialog"]')].some(el =>
            visible(el) && /Create content from images in Workspace/i.test(el.innerText));
        const names = previews.map(button => {
            const parent = button.parentElement?.parentElement;
            return [button.getAttribute('aria-label'), ...[...parent?.querySelectorAll('img,[title]') || []]
                .map(el => el.getAttribute('alt') || el.getAttribute('title'))].filter(Boolean);
        });
        return {count:previews.length, loaded:loaded.length, names, consent};
    });
    const matchExisting = current => {
        if (current.loaded < current.count) return null;
        const matched = new Set();
        for (const labels of current.names) {
            const candidates = files.filter(file => labels.some(label => {
                const name = path.basename(file).toLowerCase();
                const value = label.trim().toLowerCase();
                return value === name || value.endsWith(' ' + name) || value.endsWith(': ' + name);
            }));
            if (candidates.length !== 1 || matched.has(candidates[0])) return null;
            matched.add(candidates[0]);
        }
        return matched;
    };
    const consentCheck = current => {
        if (current?.consent) throw referenceAction('Review the Google Vids image-use notice in Chrome, then use Retry / Continue.');
    };
    let attached;
    let lastState;
    const deadline = Date.now() + 30000;
    do {
        const current = await state().catch(() => null);
        consentCheck(current);
        if (current) {
            // Wait for two consistent reads before acting on a restored draft.
            const matched = matchExisting(current);
            if (matched && JSON.stringify(current) === lastState) {
                attached = matched;
                break;
            }
            lastState = JSON.stringify(current);
        }
        await new Promise(resolve => setTimeout(resolve, 750));
    } while (Date.now() < deadline);
    if (!attached) {
        const current = await state().catch(() => null);
        consentCheck(current);
        const imageRemovers = draft + ' button[aria-label^="Remove image " i]';
        if (!current?.count || current.count > files.length || current.loaded < current.count) {
            throw referenceAction('Waited 30 seconds for the Create draft. Its reference previews are still unavailable.');
        }
        const matched = new Set();
        const unmatched = [];
        for (const [index, labels] of current.names.entries()) {
            const match = matchExisting({count:1, loaded:1, names:[labels]});
            const file = match && [...match][0];
            if (file && !matched.has(file)) matched.add(file);
            else unmatched.push(index);
        }
        // Remove only the explicit image controls, never an avatar or a video.
        for (const index of unmatched.reverse()) {
            const handles = await page.$$(imageRemovers);
            const snapshot = await state();
            consentCheck(snapshot);
            if (handles.length !== snapshot.count || !handles[index] ||
                !await handles[index].isVisible()) {
                throw referenceAction('The restored draft contains an ingredient without an identifiable image removal control.');
            }
            await handles[index].click();
            await page.waitForFunction((selector, count) =>
                document.querySelectorAll(selector).length === count - 1,
            {timeout:10000}, imageRemovers, handles.length);
        }
        attached = matchExisting(await state());
        if (!attached) throw referenceAction('Could not verify the remaining images after clearing unnamed previews.');
    }
    let expectedCount = attached.size;
    console.log(`Google Vids: reusing ${expectedCount} verified reference image(s); attaching ${files.length - expectedCount} missing.`);
    try {
        for (const file of files.filter(item => !attached.has(item))) {
            const ingredient = await singleControl(page, 'button[aria-label="Add avatar or ingredients"]');
            await ingredient.click();
            const upload = await singleControl(page, 'button[aria-label="Upload"]');
            const chooserResult = page.waitForFileChooser({timeout:20000}).catch(() => null);
            await upload.click();
            const chooser = await chooserResult;
            if (!chooser) {
                const current = await state();
                if (current.consent) throw referenceAction('Review the Google Vids image-use notice in Chrome, then use Retry / Continue.');
                throw referenceAction('Google Vids did not open its reference image file chooser.');
            }
            await chooser.accept([file]);
            expectedCount++;
            await page.waitForFunction((selector, count) => {
                const box = document.querySelector(selector);
                const visible = el => !!el.getClientRects().length;
                const previews = [...box?.querySelectorAll('button') || []].filter(el =>
                    visible(el) && /^(remove|delete)\b/i.test(el.getAttribute('aria-label') || ''));
                const loaded = [...box?.querySelectorAll('img') || []].filter(el =>
                    visible(el) && el.complete && el.naturalWidth > 0);
                return previews.length === count && loaded.length >= count;
            }, {timeout:45000}, draft, expectedCount);
        }
    } catch (error) {
        if (error.needsReview) throw error;
        const current = await state().catch(() => null);
        console.log('Google Vids reference audit:', JSON.stringify({
            expected: files.map(file => path.basename(file)), current, error: error.message,
        }));
        throw referenceAction('Could not verify the requested reference images in the Create draft. No clip was submitted.');
    }
}

function ingredientPrefix(count) {
    return Array.from({length:count}, (_, index) => 'Image' + (index + 1)).join('');
}

function matchesIngredientResult(label, prompt, count) {
    if (!count || !label.startsWith('Generated video: ')) return false;
    const compact = text => text.replace(/\s+/g, '');
    const chips = ingredientPrefix(count);
    const card = compact(label.slice('Generated video: '.length));
    const expected = compact(prompt);
    return card.startsWith(chips + expected + ',') || card.startsWith(expected + chips + ',');
}

module.exports = {plan, anchorPrompt, attach, referenceAction, matchesIngredientResult, filesFor};
