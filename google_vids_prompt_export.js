'use strict';

const fs = require('node:fs');
const path = require('node:path');

function writeGoogleVidsPrompts(folder, story) {
    const scenes = Array.isArray(story?.scenes) ? story.scenes : [];
    if (!scenes.length) throw new Error('Google Vids prompt export needs at least one scene.');
    const promptFolder = path.join(folder, 'clip_prompts');
    fs.mkdirSync(promptFolder, {recursive:true});
    const index = [];
    const combined = [
        'GOOGLE VIDS — INDIVIDUAL CLIP PROMPTS — ' + (story.title || 'Untitled'),
        'Each clip file is a complete prompt for one Google Vids generation. Copy one clip prompt at a time.',
        `Format: ${story.aspect_ratio || 'use the project setting'}. First clip: ${scenes[0].seconds || 15}s; following clips use their listed duration.`,
        'Reference images are identity and set guides. Preserve the preceding actual final frame’s framing, camera distance, camera height, angle, subject scale and screen positions at every continuation.',
        ''
    ];
    for (let i = 0; i < scenes.length; i++) {
        const scene = scenes[i];
        const number = String(i + 1).padStart(3, '0');
        const filename = `clip_${number}.txt`;
        let prompt = String(scene.prompt || '').trim();
        if (!prompt) throw new Error(`Google Vids scene ${i + 1} has no prompt.`);
        const firstBreak = prompt.indexOf('\n');
        const performanceLock = `DIALOGUE AND ACTION PACE: Begin the first spoken word within 0.5 seconds. Keep meaningful dialogue or purposeful visible action active for at least ${scene.seconds === 15 ? '12 seconds of this 15-second opening' : '7–8 seconds of this 10-second clip'}. Do not leave an empty lead-in, silent gap over 0.5 seconds, or dead tail. Use brief pauses only for a specific emotional beat, with a visible reaction or prop action carrying the moment. Speak naturally to the other actor with varied pitch, stress, pace and volume; sound emotionally present, never slowly read or recite. Do not stretch a short line over several seconds. Preserve exact scripted words.`;
        const framingLock = i > 0 ? 'OPENING-FRAME CONTINUITY: Begin on the exact visual composition of the preceding clip’s actual final frame: same camera distance, height, angle, perspective, subject scale, screen positions, eyelines and prop positions. Use attached reference images only for identity, wardrobe and set appearance; do not copy their portrait framing or reset to a wider establishing view. After the matching first frame, follow the shot changes described below.' : 'REFERENCE-FRAME RULE: Use attached portraits and set images for identity, wardrobe and set appearance. Follow the prompt’s specified camera framing; do not let a portrait reference cause an unintended close or wide composition.';
        const rules = [
            i > 0 && !prompt.includes('OPENING-FRAME CONTINUITY:') ? framingLock : '',
            !prompt.includes('DIALOGUE AND ACTION PACE:') ? performanceLock : '',
        ].filter(Boolean).join('\n');
        if (rules) prompt = firstBreak < 0 ? `${prompt}\n${rules}` : `${prompt.slice(0, firstBreak + 1)}${rules}\n${prompt.slice(firstBreak + 1)}`;
        fs.writeFileSync(path.join(promptFolder, filename), prompt + '\n', 'utf8');
        index.push(`${number} | ${scene.seconds || ''}s | ${(scene.reference_images || []).join(', ') || '(no reference images)'} | ${filename}`);
        combined.push(`================ BEGIN CLIP ${number} (${scene.seconds || '?'}s) ================`, prompt, `================ END CLIP ${number} ==================`, '');
    }
    fs.writeFileSync(path.join(promptFolder, 'INDEX.txt'), index.join('\n') + '\n', 'utf8');
    const all = path.join(folder, 'ALL_CLIP_PROMPTS.txt');
    fs.writeFileSync(all, combined.join('\n'), 'utf8');
    return {folder:promptFolder, all, count:scenes.length};
}

module.exports = {writeGoogleVidsPrompts};
