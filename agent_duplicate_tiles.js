'use strict';

const media = require('./single_clip_omni_media');
const {moveVideoToTrash, confirmTrashDialog} = require('./delete_project_video_clips');
const {scrollToPosition, metrics} = require('./single_clip_omni_background');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const review = message => Error('RECOVERY_REVIEW_REQUIRED: ' + message);

function plan(inventory, jobs) {
    if (!inventory.exhaustive || inventory.generatingSeen || inventory.unidentifiedSources)
        throw review('Duplicate cleanup needs a complete, idle Flow inventory with verified scene sources.');
    const groups = new Map();
    const ids = new Set();
    for (const tile of inventory.tiles) {
        const matches = jobs.filter(job => media.promptMatches(tile, job));
        if (matches.length !== 1 || tile.busy)
            throw review('A Flow tile could not be assigned to exactly one scene. Duplicate cleanup stopped.');
        if (tile.failed) continue;
        if (!tile.ready || !tile.assetId || ids.has(tile.assetId))
            throw review('Ready video identity is missing or repeated in the inventory.');
        ids.add(tile.assetId);
        const number = matches[0].number;
        if (!groups.has(number)) groups.set(number, []);
        groups.get(number).push(tile);
    }
    return [...groups].filter(([,tiles]) => tiles.length > 1).map(([scene, tiles]) => {
        // Both versions match the same scene. Keep one deterministically.
        const ordered = [...tiles].sort((a,b) => a.assetId.localeCompare(b.assetId));
        return {scene, keep: ordered[0].assetId, extras: ordered.slice(1).map(tile => tile.assetId)};
    });
}

async function mount(page, id) {
    await page.evaluate(scrollToPosition, 0);
    for (let step = 0; step < 100; step++) {
        await wait(180);
        const tiles = await media.snapshot(page);
        const matches = tiles.filter(tile => tile.assetId === id || tile.assetIds?.includes(id));
        if (matches.length === 1 && matches[0].ready && !matches[0].busy && !matches[0].failed)
            return matches[0];
        const frame = await page.evaluate(metrics);
        if (frame.top >= frame.scroll - frame.client - 2) break;
        await page.evaluate(scrollToPosition, frame.top + Math.max(120, Math.floor(frame.client * 0.7)));
    }
    throw review('Could not locate the exact duplicate video in Flow.');
}

async function recover(page, jobs, scan, log) {
    const duplicates = plan(await scan(), jobs);
    if (!duplicates.length) return;
    const expected = JSON.stringify(duplicates);
    if (JSON.stringify(plan(await scan(), jobs)) !== expected)
        throw review('Flow inventory changed during duplicate confirmation.');
    for (const {scene, keep, extras} of duplicates) {
        for (const assetId of extras) {
            const tile = await mount(page, assetId);
            await moveVideoToTrash(page, {...tile, assetId, strict:true});
            await wait(350);
            if (await page.evaluate(confirmTrashDialog) === 'unknown')
                throw review('Flow showed an unrecognized Trash dialog.');
            const result = await scan();
            if (!result.exhaustive || result.generatingSeen || !result.tiles.some(t => t.assetId === keep && t.ready)
                || result.tiles.some(t => t.assetId === assetId))
                throw review('Could not verify that only the duplicate was removed and its keeper remained.');
            log(`Scene ${scene}: moved one verified extra version to Flow Trash; kept one ready clip.`);
        }
    }
    if (plan(await scan(), jobs).length) throw review('Duplicate versions are still present after cleanup.');
}

module.exports = {plan, recover};
