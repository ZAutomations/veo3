'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function isDuplicateError(stderr) {
    return /REFUSING TO JOIN: [^\r\n]+ contains the same downloaded video as /i.test(stderr || '');
}

function receiptAssets(storyFile, project) {
    if (!storyFile) return new Map();
    const source = fs.readFileSync(storyFile);
    const story = JSON.parse(source);
    const file = require('./agent_source_receipts').fileFor(storyFile, project);
    if (!fs.existsSync(file)) return new Map();
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    const projectId = new URL(project).pathname.split('/').filter(Boolean).at(-1);
    if (receipt.project !== projectId || receipt.storyHash !== crypto.createHash('sha256').update(source).digest('hex')
        || !Array.isArray(receipt.rows) || receipt.rows.length !== story.scenes.length) return new Map();
    const assets = new Map();
    const seen = new Set();
    const {sceneId} = require('./agent_scene_ids');
    for (const row of receipt.rows) {
        if (!Number.isInteger(row.scene) || row.scene < 1 || row.scene > story.scenes.length
            || row.sceneId !== sceneId(story, row.scene) || !row.assetId || seen.has(row.assetId)
            || assets.has(row.sceneId) || !Number.isFinite(row.duration) || row.duration <= 0) return new Map();
        assets.set(row.sceneId, row.assetId);
        seen.add(row.assetId);
    }
    return assets;
}

function quarantine(dir, project, normalizeProject, storyFile) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (!manifest.projectUrl || normalizeProject(manifest.projectUrl) !== normalizeProject(project)
        || !/^(Source-matched Upscaled|Omni (?:Original|Upscaled))/.test(manifest.route || '')) {
        throw Error('Duplicate recovery needs the matching source download manifest and original Flow project.');
    }
    const groups = new Map();
    const files = new Set();
    for (const row of manifest.clips) {
        if (!row.got || !row.file || path.basename(row.file) !== row.file
            || !/\.mp4$/i.test(row.file) || files.has(row.file)) continue;
        const file = path.join(dir, row.file);
        if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) continue;
        files.add(row.file);
        const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        if (!groups.has(hash)) groups.set(hash, []);
        groups.get(hash).push(row);
    }
    const affected = [...groups.values()].filter(rows => rows.length > 1).flat();
    if (!affected.length) throw Error('The duplicate files changed since Join checked them. Run Join again to verify.');
    // A local recovery row can carry a verified scene label but lack a Flow asset ID.
    const receipts = affected.some(row => !row.assetId) ? receiptAssets(storyFile, normalizeProject(project)) : new Map();
    const ids = new Set(affected.map(row => row.assetId || receipts.get(row.sceneId)));
    if (ids.size !== affected.length || ids.has(undefined) || ids.has(null) || ids.has(''))
        throw Error('Duplicate clips do not have distinct saved Flow asset IDs. Verify their sources before retrying.');

    const backup = fs.mkdtempSync(path.join(dir, 'duplicate-download-backup-'));
    const moved = [];
    try {
        for (const {file} of affected) {
            fs.renameSync(path.join(dir, file), path.join(backup, file));
            moved.push(file);
        }
    } catch (error) {
        for (const file of moved.reverse()) {
            fs.renameSync(path.join(backup, file), path.join(dir, file));
        }
        throw error;
    }
    return moved;
}

module.exports = { isDuplicateError, quarantine, receiptAssets };
