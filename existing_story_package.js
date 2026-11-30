'use strict';

const fs = require('fs');
const path = require('path');

function identity(title) {
    return String(title || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function findExisting(root, presetFolder, title, presetId) {
    const titleKey = identity(title);
    const matches = new Map();
    for (const parent of [path.join(root, presetFolder), root]) {
        if (!fs.existsSync(parent)) continue;
        for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const folder = path.join(parent, entry.name);
            const file = path.join(folder, entry.name + '_story.json');
            try {
                const story = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
                if ((story.preset_id || story.preset) !== presetId || identity(story.title) !== titleKey) continue;
                const names = fs.readdirSync(folder);
                const clips = path.join(folder, 'clips');
                const hasMedia = names.some(name => /\.mp4$/i.test(name)) ||
                    (names.includes('clips') && fs.readdirSync(clips).some(name => /\.mp4$/i.test(name)));
                const resumable = names.some(name => /^(incomplete project|manual_job_queue)/i.test(name));
                matches.set(fs.realpathSync(folder), {folder, hasMedia, resumable, created:fs.statSync(folder).birthtimeMs});
            } catch (error) {
                if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
            }
        }
    }
    return [...matches.values()].sort((a,b) => Number(b.hasMedia)-Number(a.hasMedia) ||
        Number(b.resumable)-Number(a.resumable) || a.created-b.created || a.folder.localeCompare(b.folder))[0]?.folder;
}

module.exports = { findExisting };
