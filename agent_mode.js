#!/usr/bin/env node
/**
 * FLOW AGENT MODE DRIVER  (separate from the ingredients/extend engine)
 * ======================================================================
 * Agent Mode is a DIFFERENT surface from the ingredients path:
 *
 *   ingredients path : needs the SCENE EDITOR  (/project/<id>/edit/<scene>)
 *                      -> one continuous timeline -> ffmpeg SPLIT into scenes
 *   Agent Mode       : lives in the PROJECT MAIN WINDOW (/project/<id>)
 *                      -> the agent plans a storyboard and emits clips
 *                      -> post-processing would be ffmpeg CONCAT, not split
 *
 * So this script deliberately does NOT reuse veo3_flow_new_ui.js. That engine
 * forces the editor open (ensureEditor) and would break Agent Mode. Nothing in
 * this file reads or modifies the ingredients path.
 *
 * Selectors below were taken from a live DOM probe (logs/agent_probe_*.json),
 * not guessed:
 *   flow-agent-mode-toggle-chip           wrapper, gets class "checked" when ON
 *   button.agent-mode-chip                the clickable toggle
 *   button[aria-label="Agent instructions"]   article_spark icon
 *   button[aria-label="Settings"]         tune icon, inside .agent-footer-actions
 *   flow-base-prompt-box .ProseMirror     the prompt editor
 *   button[aria-label="Start generation"] arrow_forward, disabled while empty
 *
 * WHAT WE HAVE NOT SEEN YET: the storyboard / approval UI, because nothing has
 * been submitted on this account yet. Rather than guess it, every run writes a
 * numbered DOM snapshot at each stage into logs/agent_run_<ts>/. The FIRST run
 * is therefore also the probe for the rest of the flow.
 *
 * MODEL LIMITS (stated by the agent itself, 2026-09-11) - prompt accordingly:
 *   - Veo 3.1 - Lite [Lower Priority] makes AT MOST 8 SECONDS PER CLIP. Asking for a
 *     single "15-second" video makes the agent refuse or re-plan, because no single
 *     clip on this model can be that long.
 *   - Veo 3.1 accepts AT MOST 3 REFERENCE IMAGES (R2V), so a cast of 2-3 is the
 *     ceiling. Each character contributes ONE image: the reference sheet, which
 *     shows that character from several angles in a single file.
 *   - One scene per clip; several distinct scenes cannot share one clip.
 *   Ask for N separate clips, one per scene, up to the story's selected duration.
 *   is the SUM of the clips - it is not something you request.
 *
 * Usage:
 *   node agent_mode.js --check
 *   node agent_mode.js --prompt "Create 3 separate clips, one per scene, using @Mia in every scene, up to 8 seconds each" --model "veo3.1 low priority"
 *   node agent_mode.js --prompt "..." --auto-approve --watch 600
 *
 * Flags:
 *   --cdp N          CDP port (default 9222)
 *   --prompt "..."   the Agent prompt. An "@Name" inside it is SPLIT OUT and
 *                    typed last, because typing it mid-sentence sends the rest
 *                    of the sentence into the picker as a search filter.
 *   --file story.txt the same thing, read from a file. Use this for FULL STORIES:
 *                    they are thousands of characters with line breaks, which
 *                    Windows cannot pass through --prompt without mangling.
 *                    Long prompts are pasted in one shot instead of typed.
 *   --mention Name   characters to reference, comma-separated for several:
 *                    --mention "Mia,Jon,Sara". Overrides any "@" in --prompt.
 *                    Any "@Name" already in --prompt is picked up automatically.
 *                    NOTE: Veo 3.1 accepts at most 3 reference images, so more
 *                    than 3 characters will be refused or silently dropped.
 *   --model "..."    appended as "Use ... for all clips." - Agent Mode takes the
 *                    model as plain English, e.g. --model "veo3.1 low priority".
 *                    This is the only way to reach the lower-priority model,
 *                    which is absent from the ingredients extend menu.
 *   --check          report state only; type and click nothing
 *   --settings       open the Agent settings menu and dump it (the "never ask"
 *                    confirmation toggle lives there), then stop
 *   --no-submit      type the prompt but do not click Start generation
 *   --auto-approve   click approval buttons the agent offers (SPENDS CREDITS)
 *   --paste          paste the prompt as one blob instead of real keystrokes
 *   --watch N        seconds to keep recording after submit (default 240)
 *   --refs <what>    character reference sheets to put in the project before the
 *                    prompt is typed, so "@name" can offer a raw IMAGE tile.
 *                    A story .json (reads character_references), a folder, or a
 *                    comma-separated list of images. THIS IS THE FIX FOR DRIFT:
 *                    an Image tile holds the cast across clips, a saved Flow
 *                    Character does not. See mention_target.js.
 *   --no-upload-refs do not upload; only prefer an Image tile if one is already
 *                    in the project.
 */

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
// The "@" picker offers the same character as either a raw Image or a saved
// Flow Character, and that choice - not the prompt text - decides whether the
// cast holds across clips. See mention_target.js for the measurement.
const MT = require('./mention_target.js');
const W  = require('./write_story.js');
const { applyAgentSettings } = require('./agent_settings.js');
// The narrator's voice: which one a preset asks for, and the picker walk that
// attaches it. Shared with the extend engine, which now attaches the same voice
// to every clip - see flow_voice.js.
const { attachVoice: attachVoiceShared, resolveFlowVoice } = require('./flow_voice.js');

const wait = (ms) => new Promise(r => setTimeout(r, ms));
function installAgentEditor(){
    window.__veoAgentEditor=()=>{
        const visible=e=>{const r=e.getBoundingClientRect();const s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
        const editors=[...document.querySelectorAll('.ProseMirror[contenteditable="true"]')].filter(visible);
        const focused=document.activeElement?.closest?.('.ProseMirror');
        return editors.includes(focused)?focused:editors.find(e=>e.closest('.agent-panel-prompt-box'))||editors.at(-1)||null;
    };
}

function ts() { return new Date().toTimeString().slice(0, 8); }
function log(msg) { console.log(`[${ts()}] ${msg}`); }
function banner(msg) { console.log(`\n${'='.repeat(70)}\n${msg}\n${'='.repeat(70)}`); }

// ---- args -----------------------------------------------------------------
const argv = process.argv.slice(2);
function flag(name, def = null) {
    const i = argv.indexOf(name);
    if (i < 0) return def;
    const v = argv[i + 1];
    return (v && !v.startsWith('--')) ? v : true;
}
function flags(name) {
    const values = [];
    for (let i = 0; i < argv.length - 1; i++) {
        if (argv[i] === name && argv[i + 1] && !argv[i + 1].startsWith('--')) values.push(argv[i + 1]);
    }
    return values;
}
const CDP_PORT   = flag('--cdp', '9222');
const CDP_URL    = `http://127.0.0.1:${CDP_PORT}`;
// A specific project to open before anything else. project_setup.js prints this
// URL, so a batch can give every film its own project instead of trusting
// whichever tab happens to be open.
const { normalizeProjectUrl, selectAgentPage } = require('./flow_project.js');
const PROJECT_URL = typeof flag('--project-url') === 'string' ? normalizeProjectUrl(flag('--project-url')) : '';
// The video model this project must generate with ("Veo 3.1 - Fast",
// "Omni 1.2 Flash", ...). Empty leaves Flow's own setting alone, which is what
// every run did before this existed.
const savedVideoModel = typeof flag('--video-model') === 'string' ? flag('--video-model').trim() : '';
const VIDEO_MODEL = /^omni 1\.1 flash$/i.test(savedVideoModel) ? 'Omni 1.2 Flash' : savedVideoModel;
if (VIDEO_MODEL !== savedVideoModel) log('Saved Omni 1.1 Flash selection migrated to Omni 1.2 Flash.');

// A full story is thousands of characters with line breaks - Windows cannot pass
// that through --prompt "..." without mangling it. --file reads the story from a
// text file instead, which is the only sane way to submit long-form prompts.
const FILE_RAW   = flag('--file');
const FILE_BODY  = (typeof FILE_RAW === 'string')
    ? (fs.existsSync(FILE_RAW)
        ? fs.readFileSync(FILE_RAW, 'utf8').replace(/\r\n/g, '\n').trim()
        : `__MISSING__:${FILE_RAW}`)
    : null;
const PROMPT_RAW = flag('--prompt');
const PROMPT     = (typeof PROMPT_RAW === 'string')
    ? PROMPT_RAW
    : (FILE_BODY && !FILE_BODY.startsWith('__MISSING__') ? FILE_BODY : null);

// The "@" mention MUST be typed last. On the first live run the prompt was typed
// as one string, so everything after "@" - "Mia in every scene" - went into the
// picker as a search FILTER. It matched nothing ("No assets found."), the picker
// stayed open, and the prompt box was left truncated at "using @".
// So: split the mention out, type the plain text, then type "@Name" on its own.
const MENTION_RAW = flag('--mention');
const KNOWN_REF_NAMES=(()=>{
    const input=flag('--refs');if(typeof input!=='string')return [];
    const names=[];
    for(const file of input.split(','))try{
        if(!/\.json$/i.test(file.trim()))continue;
        const story=JSON.parse(fs.readFileSync(file.trim(),'utf8'));
        names.push(...Object.keys(story.character_references||{}),...Object.keys(story.character_descriptions||{}),story.place?.name);
    }catch{}
    return names.filter(Boolean);
})();
// EVERY mention, not just the first. A scene with two or three characters needs
// one chip per character, and each has to be picked from the picker separately.
// DISTINCT, though: the prompt names the place in its own section, in the
// reminder line and in every scene, so a cast of three arrived as five "@" names
// and the same image was attached three times over. See MT.distinctMentions.
const MENTION_LIST = (typeof MENTION_RAW === 'string')
    ? MENTION_RAW.split(',').map(s => s.replace(/^@/, '').trim()).filter(Boolean)
    : MT.extractMentions(PROMPT,KNOWN_REF_NAMES);
let MENTIONS = MT.distinctMentions(MENTION_LIST);
// Some preset-specific prompt builders (notably Geography Map) describe a
// location through structured story fields and omit literal @Name tokens.
// The reference is still generated or uploaded from --refs; without this
// fallback Agent Mode skips the picker and silently runs without that image.
// Preserve per-scene choices when present; fall back only when none were found.
if (!MENTIONS.length && KNOWN_REF_NAMES.length) {
    MENTIONS = MT.distinctMentions(KNOWN_REF_NAMES);
    log(`No @mentions in the batch prompt; attaching ${MENTIONS.length} reference(s) declared by the story instead.`);
}

// Model choice in Agent Mode is PLAIN ENGLISH in the prompt - there is no menu.
// Confirmed live 2026-09-11: telling the agent "use veo3.1 low pirority to
// generate all clips" made it schedule every scene on
// "Veo 3.1 - Lite [Lower Priority]" - the very model the ingredients/extend path
// could NOT find in its extend menu (that path failed 12x with "Extend menu
// problem: undefined" because the plan does not offer it there).
const MODEL_RAW = flag('--model');
const MODEL_HINT = (typeof MODEL_RAW === 'string') ? MODEL_RAW : null;

const PROMPT_BASE = PROMPT ? require('./agent_video_contract').preparePrompt(PROMPT) : null;
const PROMPT_TEXT = (PROMPT_BASE && MODEL_HINT)
    ? `${PROMPT_BASE} Use ${MODEL_HINT} for all clips.`
    : PROMPT_BASE;
// Belt-and-braces policy pass: strip wording the video model refuses outright
// before it ever reaches the box. The writer already carries the rule; this
// catches a slip. Long prompts still paste, so the text is otherwise untouched.
const VIDEO_RESOLUTION = String(flag('--video-resolution', 'Flow') || 'Flow');
let SEND_TEXT = PROMPT_TEXT == null ? null : require('./agent_video_contract').withSettings(W.sanitizeForPolicy(PROMPT_TEXT),{
    durationVerified:flag('--duration-verified')===true,
    model:VIDEO_MODEL,resolution:VIDEO_RESOLUTION,seconds:Number(flag('--scene-seconds',8))||8,aspect:String(flag('--aspect','Flow')),
});
if(SEND_TEXT){const source=flag('--refs');if(typeof source==='string'&&/\.json$/i.test(source)&&fs.existsSync(source))SEND_TEXT=require('./agent_scene_ids').inject(SEND_TEXT,JSON.parse(fs.readFileSync(source,'utf8')));}
if (SEND_TEXT) SEND_TEXT = require('./reference_identity').forAgent(SEND_TEXT, flag('--refs'), MENTIONS.map(m=>typeof m==='string'?m:m.name));
if (SEND_TEXT !== PROMPT_TEXT) log('Video settings and reference identity instructions applied before sending.');
if (SEND_TEXT) SEND_TEXT += '\nBATCH TRACKING: Track each requested scene number separately until its video finishes. Preserve completed clips. Retry only an individually verified failed or missing scene using its exact instructions, references, voice and video settings. Never repeat successful scenes or the whole batch. If a scene fails, report its exact result and stop if its identity or cause is uncertain. Do not report completion while scenes are missing.';
if (SEND_TEXT) SEND_TEXT += '\nMANDATORY RETRY PREFLIGHT: Before responding to ANY retry, reword, or “generate again” request, inspect the current project assets and identify which numbered scenes already have a completed video. Keep every completed scene unchanged. Generate only the exact missing or failed scene numbers; never regenerate a whole batch because one scene failed. If scene-to-asset mapping is ambiguous, stop and report the ambiguity instead of submitting another generation. Ignore conversation-level Try again when it would repeat successful scenes.';
if (SEND_TEXT) SEND_TEXT += '\n' + require('./agent_policy_recovery');

// A long prompt must NOT be typed key by key - a 3000-character story at 45ms a
// character is 2+ minutes of keystrokes. Paste it in one shot instead. This is
// safe for the mention flow because the mention is typed separately in step 5b.
const LONG_PROMPT = !!(PROMPT_TEXT && PROMPT_TEXT.length > 400);
const CHECK_ONLY = !!flag('--check', false);
// Recovery mode for an interrupted Agent run. It never types or submits the
// story prompt; it only retries controls that are physically inside a failed
// media tile. Flow's conversation-level "Try again" repeats the whole request
// and creates duplicates, so that control must never be clicked here.
const RETRY_FAILED_ONLY = !!flag('--retry-failed-only', false);
const DO_SETTINGS= !!flag('--settings', false);
const NO_SUBMIT  = !!flag('--no-submit', false);
const AUTO_APPROVE = !!flag('--auto-approve', false);
const USE_PASTE  = !!flag('--paste', false);
const FLOW_CHARACTERS = !!flag('--flow-characters', false);
const WATCH_SECS = parseInt(flag('--watch', '240'), 10);
// Veo fails a clip now and then (most often "Audio generation failed"). After
// the first watch, click the Retry affordances and watch again - this many
// rounds - so a run does not hand back a film with holes in it. 0 disables.
const RETRY_ROUNDS = Math.max(0, parseInt(flag('--retry-rounds', '6'), 10));
const RETRY_WATCH = parseInt(flag('--retry-watch', '90'), 10);
// Expected clip count, read from the prompt ("Create N separate clips"). Used as
// a gate: a partial film must not be downloaded and joined as if it were whole.
let EXPECTED_CLIPS = (() => {
    const explicit = parseInt(flag('--expected', '0'), 10);
    if (Number.isInteger(explicit) && explicit > 0) return explicit;
    const m = String(PROMPT_TEXT || '').match(/create\s+(\d+)\s+separate\s+clips/i);
    return m ? parseInt(m[1], 10) : 0;
})();
const MANUAL_ADD_COUNT = Math.max(0, parseInt(flag('--manual-add-count', '0'), 10) || 0);
let manualBaselineFailures = 0;
// ---- character reference sheets --------------------------------------------
// A raw Image tile is what keeps the cast stable, and Flow only offers one if
// the sheet is already in the project's asset list. --refs puts them there
// automatically instead of leaving it as a manual upload step per project.
//
//   --refs <story.json>       read character_references out of a story package
//   --refs <dir>              upload every image in a folder
//   --refs a.jpg,b.jpg        upload named files
//   --no-upload-refs          never upload; only prefer Image tiles if present
const REFS_RAW    = flag('--refs');
const STORY_AUDIO = (() => {
    if (typeof REFS_RAW !== 'string' || !/\.json$/i.test(REFS_RAW) || !fs.existsSync(REFS_RAW)) return null;
    try { return JSON.parse(fs.readFileSync(REFS_RAW, 'utf8')); } catch { return null; }
})();
const DIALOGUE_SPEAKERS = [...new Set((STORY_AUDIO?.scenes || []).flatMap(s => (s.dialogue || []).map(t => String(t.speaker || '').trim())).filter(Boolean))];
const AUTO_NATIVE_DIALOGUE_VOICES = STORY_AUDIO?.narration_scope === 'dialogue' && DIALOGUE_SPEAKERS.length > 0;
// Flow voice ingredients apply to the whole prompt. They cannot be bound to
// individual dialogue speakers, so dialogue stories use Veo's native voices.
const STORY_FLOW_VOICE = STORY_AUDIO ? resolveFlowVoice(STORY_AUDIO)?.name : null;
const REQUESTED_FLOW_VOICES = flags('--voice');
const VOICES = AUTO_NATIVE_DIALOGUE_VOICES || STORY_AUDIO?.audio_first ? [] : (REQUESTED_FLOW_VOICES.length
    ? REQUESTED_FLOW_VOICES
    : STORY_FLOW_VOICE ? [STORY_FLOW_VOICE] : ['Alnilam']);
if (AUTO_NATIVE_DIALOGUE_VOICES && SEND_TEXT) {
    let voiceDirection = `NATIVE CHARACTER DIALOGUE VOICES: Generate original in-scene speech for each named character. Use a clearly distinct vocal identity for each speaker and keep each identity consistent across every clip. Do not use a narrator or a shared voice for different characters. Do not attach or apply one Flow voice asset to the whole cast. Never swap, merge, double, blend, or overlap the speakers or their lines. Only the named speaker delivers their own line and moves their lips; all listeners stay silent with mouths closed. Speakers: ${DIALOGUE_SPEAKERS.join(', ')}.`;
    const speakerNames = DIALOGUE_SPEAKERS.map(s => s.toLowerCase());
    if (speakerNames.includes('wolf') && speakerNames.includes('companion')) {
        voiceDirection += ' WOLF ONLY: low adult male baritone, dark warm chest resonance, smooth clear edges, rounded vowels and deliberate measured cadence. COMPANION ONLY: adult male mid-tenor with a noticeably higher pitch register, lighter forward resonance, gentle breath texture, softer rounded vowels and slightly quicker tentative cadence. Keep these signatures clearly separated and stable across every clip. Do not average them into one voice, and never assign either signature to the other speaker. In this preset, clips 1–4 are their issue conversation, clips 5–6 are Wolf counseling Companion, and the final two clips are Wolf speaking directly to the audience; keep Wolf’s low baritone unchanged in the final clips. Never attach one shared Flow voice asset to the dialogue prompt.';
    }
    SEND_TEXT += '\n\n' + voiceDirection;
}
const UPLOAD_REFS = !flag('--no-upload-refs', false);
const REFS = (() => {
    const out = [];
    if (typeof REFS_RAW !== 'string' || !REFS_RAW.trim()) return out;
    for (const p of REFS_RAW.split(',').map(s => s.trim()).filter(Boolean)) {
        if (!fs.existsSync(p)) { out.push({ name: path.basename(p, path.extname(p)), file: null, asked: p }); continue; }
        if (fs.statSync(p).isDirectory()) {
            for (const f of fs.readdirSync(p)) {
                if (/\.(jpe?g|png|webp)$/i.test(f)) out.push({ name: path.basename(f, path.extname(f)), file: path.join(p, f) });
            }
        } else if (/\.json$/i.test(p)) {
            let story = null;
            try { story = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {
                out.push({ name: path.basename(p), file: null, asked: `${p} (unreadable: ${e.message})` });
                continue;
            }
            const storyDir = path.dirname(path.resolve(p));
            const table = story.character_references || {};
            const names = [...new Set([...Object.keys(table),
                                       ...Object.keys(story.character_descriptions || {})])];
            for (const n of names) out.push({ name: n, file: MT.resolveCharacterRef(table, n, storyDir) });
            // The film's one place rides in the same folder and is attached the
            // same way, but it is not a character, so it is not in the table
            // above. Without this the plate never reaches the project and the
            // @Place mention has nothing to bind to.
            const placeName = story.place && String(story.place.name || '').trim();
            if (placeName) out.push({ name: placeName, file: MT.resolveCharacterRef({}, placeName, storyDir) });
        } else if (/\.(jpe?g|png|webp)$/i.test(p)) {
            out.push({ name: path.basename(p, path.extname(p)), file: path.resolve(p) });
        }
    }
    return out;
})();

const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const RUN_DIR = path.join(__dirname, 'logs', `agent_run_${RUN_ID}`);
let snapN = 0;

// ---- in-page snapshot ------------------------------------------------------
// Everything the caller needs to understand the current screen, collected in
// one round trip. `tail` is the most useful field for a chat surface: it is the
// literal end of the visible text, i.e. whatever the agent just said.
function snapshotFn() {
    const cls = (el) => (el.className && el.className.toString) ? el.className.toString() : '';
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const d = (el, depth) => {
        const r = el.getBoundingClientRect();
        const o = {
            tag: el.tagName.toLowerCase(),
            cls: cls(el).slice(0, 160),
            aria: el.getAttribute('aria-label'),
            role: el.getAttribute('role'),
            text: (el.innerText || el.textContent || '').trim().slice(0, 140),
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        };
        if (depth) o.children = [...el.children].slice(0, 15).map(c => d(c, depth - 1));
        return o;
    };

    const chip = document.querySelector('flow-agent-mode-toggle-chip');
    const gen  = document.querySelector('button[aria-label="Start generation"]');
    const pm   = window.__veoAgentEditor?.();

    const buttons = [...document.querySelectorAll('button')]
        .filter(vis)
        .map(b => ({
            aria: b.getAttribute('aria-label'),
            text: (b.innerText || '').trim().slice(0, 60),
            cls: cls(b).slice(0, 120),
            disabled: b.disabled || /mat-mdc-button-disabled/.test(cls(b)),
        }));

    // Chat / agent-reply shaped nodes. Empty until the first prompt is sent.
    const kw = /chat|message|conversation|turn|reply|response|agent-|assistant|storyboard|scene-card|plan/i;
    const chatish = [...document.querySelectorAll('*')]
        .filter(el => kw.test(cls(el)))
        .slice(0, 60)
        .map(el => d(el, 1));

    const videoEls = [...document.querySelectorAll('flow-video-tile')];
    const FAIL = /audio generation failed|failed to generate|generation failed|something went wrong|try a different prompt|you have not been charged|might violate|may violate|violates? our|content polic|reputational risk|misrepresent(?:ing|ation of)? current events|third.party content providers/i;
    const POLICY_REFUSAL = /this prompt (?:might|may|could) violate|policies about generating|content polic|policy refusal|violates? (?:our )?(?:policy|policies|guidelines)|reputational risk|misrepresent(?:ing|ation of)? current events|third.party content providers/i;
    const BUSY = /generating|generation in progress|queued|processing|creating|(?:^|\n)\s*\d{1,2}%\s*(?:\n|$)/i;
    const failedVideos = videoEls.filter(t => FAIL.test(t.innerText || t.textContent || '')
        || !!t.querySelector('[class*=error-tile], button[aria-label="Retry"]'));
    // Empty scheduled tiles are not finished videos. Virtualized finished
    // tiles retain a thumbnail even while their video player is unmounted.
    const hasCompletedMedia = t => [...t.querySelectorAll('video, video source, img')].some(el => {
        const src = el.currentSrc || el.getAttribute('src') || el.getAttribute('poster') || '';
        return /^(?:https?:|blob:)/i.test(src) && !/\.svg(?:[?#]|$)|placeholder|loading/i.test(src);
    });
    const generatingVideos = videoEls.filter(t => !failedVideos.includes(t)
        && (BUSY.test(t.innerText || t.textContent || '') || !!t.querySelector('mat-progress-spinner, [role="progressbar"], [class*=spinner]')
            || !hasCompletedMedia(t)));
    const mediaTiles = {
        flow_video_tile: videoEls.length,
        ready_video_tile: Math.max(0, videoEls.length - failedVideos.length - generatingVideos.length),
        failed_video_tile: failedVideos.length,
        generating_video_tile: generatingVideos.length,
        agent_busy: buttons.some(b => !b.disabled && (/^stop(?: generation| generating)?$/i.test(b.aria || '')
            || /stop-button|stop-icon-button/.test(b.cls))),
        flow_image_tile: document.querySelectorAll('flow-image-tile').length,
        any_tile: [...document.querySelectorAll('*')].filter(el => /tile/i.test(cls(el)) && vis(el)).length,
    };
    const policyRefusals = [...new Set(document.querySelectorAll(
        '.chat-error-card, [class*=error-tile], [class*=generation-error], [class*=media-error], [role=alert], .messages-list .message-row, [class*=message-row]'))]
        .filter(el => vis(el) && !el.closest('.user-row, [class*=user-row]'))
        .map(el => (el.innerText || el.textContent || '').trim())
        .filter(text => text && POLICY_REFUSAL.test(text)).map(text => text.slice(0, 650));

    const body = (document.body.innerText || '').replace(/\n{3,}/g, '\n\n');

    return {
        url: location.href,
        agentOn: !!document.querySelector('button[aria-label="Flow Agent" i][aria-pressed="true"]')
            || !!(chip && /checked/.test(cls(chip)))
            || [...document.querySelectorAll('.agent-panel-prompt-box, .agent-panel-wrapper, flow-agent-panel .ProseMirror')]
                .some(vis),
        chipClass: chip ? cls(chip) : null,
        instructionsBtn: !!document.querySelector('button[aria-label="Agent instructions"]'),
        settingsBtn: !!document.querySelector('button[aria-label="Settings"]'),
        promptText: pm ? (pm.innerText || '').slice(0, 1200) : null,
        promptTextLength: pm ? (pm.innerText || '').length : 0,
        unusualActivity: [...document.querySelectorAll('flow-video-tile, flow-image-tile, .chat-error-card, [class*=error-tile], [class*=generation-error]')].some(el => /unusual\s+activity/i.test(el.innerText || el.textContent || '')),
        promptHTML: pm ? (pm.innerHTML || '').slice(0, 3000) : null,
        generateBtn: gen ? {
            exists: true,
            disabled: gen.disabled || /mat-mdc-button-disabled/.test(cls(gen)),
        } : { exists: false },
        overlays: [...document.querySelectorAll('.cdk-overlay-container')]
            .filter(el => el.children.length).map(el => d(el, 2)),
        buttons,
        chatish,
        conversationRows: [...new Set(document.querySelectorAll('.messages-list .message-row, [class*=message-row]'))]
            .map(el => ({ role: el.classList.contains('user-row') || /user-row/.test(cls(el)) ? 'user' : 'agent',
                text: (el.innerText || '').trim(), error: !!el.querySelector('.chat-error-card') })),
        policyRefusals,
        mediaTiles,
        tail: body.slice(-2000),
    };
}

// ---- failure affordances ---------------------------------------------------
let lastProjectScan = '';
let activityRetryPermit = process.env.VEO_ACTIVITY_COOLDOWN_ELAPSED === '1';
const monitorProject = require('./agent_project_media').projectMonitor();
async function readProjectSnapshot(page, full = false, scanMedia = true) {
    let snapshot = await page.evaluate(snapshotFn);
    if (snapshot.unusualActivity && !activityRetryPermit) throw Error('FLOW_UNUSUAL_ACTIVITY: Flow reported unusual activity. Preserve project/checkpoints; use the saved global cooldown before safe retry.');
    // The DOM stops representing the full asset list once Flow virtualizes
    // older rows. Never interpret that viewport count as a missing clip.
    // Even a five/ten-clip batch is virtualized in Flow's single-column list.
    // Resume/completion decisions require the whole project, not viewport tiles.
    if (scanMedia && EXPECTED_CLIPS > 0 && !snapshot.mediaTiles.agent_busy) {
        const viewportCount = snapshot.mediaTiles.flow_video_tile;
        const project = await monitorProject(page, full);
        snapshot = await page.evaluate(snapshotFn);
        snapshot.mediaTiles = { ...snapshot.mediaTiles, ...project, viewport_video_tile: viewportCount };
        const summary = `Full project scan: ready=${project.ready_video_tile}, failed=${project.failed_video_tile}, generating=${project.generating_video_tile}, total=${project.flow_video_tile} (viewport had ${viewportCount}).`;
        if (summary !== lastProjectScan) { log(summary); lastProjectScan = summary; }
    }
    if (MANUAL_ADD_COUNT && manualBaselineFailures) snapshot.mediaTiles.failed_video_tile = Math.max(0, snapshot.mediaTiles.failed_video_tile - manualBaselineFailures);
    return snapshot;
}
// A failed clip surfaces twice. In the agent conversation it is a card with a
// "Retry" button. In the media grid it is a tile that offers only "Reuse
// prompt". This reads both, without clicking anything.
function retryFn() {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    // The specific Veo failure wording, NOT a bare /error/ - that appears in
    // unrelated UI and would make every page look broken.
    const FAIL = /audio generation failed|failed to generate|generation failed|something went wrong|try a different prompt|this prompt (?:might|may|could) violate|policies about generating|content polic|reputational risk|misrepresent(?:ing|ation of)? current events|third.party content providers/i;
    const POLICY = /this prompt (?:might|may|could) violate|policies about generating|content polic|policy refusal|violates? (?:our )?(?:policy|policies|guidelines)|reputational risk|misrepresent(?:ing|ation of)? current events|third.party content providers|(?:result|generation) was blocked because it may include a prominent person/i;
    const policyScopes = [...new Set(document.querySelectorAll(
        'flow-video-tile, .chat-error-card, [class*=error-tile], [class*=generation-error], [class*=media-error], [role=alert], .messages-list .message-row, [class*=message-row]'))]
        .filter(vis).filter(el => POLICY.test(el.innerText || el.textContent || ''));
    const scopes = [...new Set(document.querySelectorAll('flow-video-tile, [class*=error-tile], [class*=generation-error], [class*=media-error], .chat-error-card'))]
        .filter(vis).filter(el => FAIL.test(el.innerText || el.textContent || '')
            || !!el.querySelector('button[aria-label="Retry"], button.reuse-prompt-button, button[aria-label="Reuse prompt"]'));
    const failedText = scopes.some(el => FAIL.test(el.innerText || el.textContent || ''));
    const retryButtons = scopes.reduce((n, el) => n + [...el.querySelectorAll('button')]
        .filter(b => vis(b) && /^retry$/i.test((b.getAttribute('aria-label') || '').trim()) && !b.disabled).length, 0);
    // A failed media tile renders as an "error tile" holding a Reuse-prompt
    // button. That is the precise anchor: matching a generic ancestor (the
    // virtual-scroll container, a whole section) counts healthy tiles too.
    const reuseInError = [...document.querySelectorAll('[class*=error-tile]')]
        .filter(el => vis(el) && !!el.querySelector('button.reuse-prompt-button, button[aria-label="Reuse prompt"]'))
        .length;
    // A policy refusal reads very differently from a generation failure: the
    // model says it cannot help with that. Count it so the agent can re-ask
    // with a policy-safe wording instead of blindly clicking Retry.
    const refusedText = policyScopes.length > 0 || scopes.some(el => POLICY.test(el.innerText || el.textContent || ''));
    const unusualActivity = scopes.some(el => /unusual\s+activity/i.test(el.innerText || el.textContent || ''));
    return { failedText, retryButtons, reuseInError, refusedText,
        refusalTexts: policyScopes.map(el => (el.innerText || el.textContent || '').trim().slice(0,650)), unusualActivity };
}

// Click only a control owned by a failed MEDIA tile. Never click Flow's global
// conversation "Try again": that repeats the complete multi-clip request.
// Do one tile per pass so the prompt box cannot be overwritten by another tile.
async function clickFailures(page) {
    return await page.evaluate(() => {
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        let retry = 0, reuse = 0;
        const FAIL = /audio generation failed|failed to generate|generation failed|something went wrong|try a different prompt|you have not been charged|might violate|may violate|violates? our|content polic|reputational risk|misrepresent(?:ing|ation of)? current events|third.party content providers/i;
        const scopes = [...document.querySelectorAll('flow-video-tile, [class*=error-tile], [class*=generation-error], [class*=media-error]')]
            .filter(vis).filter(el => FAIL.test(el.innerText || el.textContent || '')
                || !!el.querySelector('button[aria-label="Retry"], button.reuse-prompt-button, button[aria-label="Reuse prompt"]'));
        const tile = scopes[0];
        if (tile) {
            const rb = [...tile.querySelectorAll('button')].find(b => vis(b)
                && /^retry$/i.test((b.getAttribute('aria-label') || '').trim()) && !b.disabled);
            if (rb) { rb.click(); retry = 1; }
            else {
                const b = tile.querySelector('button.reuse-prompt-button, button[aria-label="Reuse prompt"]');
                if (b && !b.disabled && vis(b)) { b.click(); reuse = 1; }
            }
        }
        return { retry, reuse };
    });
}
async function clickStart(page) {
    return await page.evaluate(() => {
        const b = document.querySelector('button[aria-label="Start generation"]');
        if (!b || b.disabled) return false;
        b.click();
        return true;
    });
}

// The playbook gotcha: the agent sometimes says it is "going to generate" but
// never renders an approval card, so the run just sits there. Send it a plain
// confirmation the way a human would.
// A policy refusal cannot be fixed by clicking Retry - the same words will be
// refused again. Re-ask in plain language for a policy-safe version, which is
// also the sanitizer's job on the story side.
async function policyNudge(page) {
    const box = await page.evaluate(() => {
        const pm = window.__veoAgentEditor?.();
        if (!pm) return null;
        pm.focus();
        const r = pm.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    if (!box) return false;
    await page.mouse.click(box.x, box.y);
    await wait(400);
    await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    const msg = 'Regenerate only the clips that were refused for policy. Keep every other detail identical, but make the wording policy-safe: do not name or depict any real person, and remove any weeping, sobbing, blood, gore, wounds or weapons aimed at a person. Show only the visual action and keep the narration line.';
    await page.keyboard.type(msg, { delay: 12 });
    await wait(700);
    await page.keyboard.press('Enter');
    return true;
}

async function nudgeAgent(page) {    const box = await page.evaluate(() => {
        const pm = window.__veoAgentEditor?.();
        if (!pm) return null;
        pm.focus();
        const r = pm.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    if (!box) return false;
    await page.mouse.click(box.x, box.y);
    await wait(400);
    await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('Yes, generate it now', { delay: 25 });
    await wait(600);
    await page.keyboard.press('Enter');
    return true;
}

// Attach a named voice from Flow's Voices library to the prompt box.
// The walk itself lives in flow_voice.js, because the extend engine attaches
// the same voice to every clip and two copies of this sequence would drift.
// Kept as a function with this exact name so every call site is unchanged.
async function attachVoice(page, name) {
    const started=Date.now();
    try{return await attachVoiceShared(page, name, { log, wait, agentMode:true });}
    finally{log(`Voice ${name}: attachment check took ${((Date.now()-started)/1000).toFixed(1)}s.`);}
}

// A short watch that also auto-approves, used between retry rounds.
async function sweepFor(page, secs, tag) {
    const APPROVE = /approve|confirm|proceed|go ahead|looks good|generate|continue|yes\b|create the|start/i;
    const t0 = Date.now();
    let lastTail = '';
    while ((Date.now() - t0) / 1000 < secs) {
        await wait(4000);
        const cur = await readProjectSnapshot(page);
        if (cur.tail !== lastTail) {
            lastTail = cur.tail;
            const fresh = cur.tail.split('\n').map(x => x.trim()).filter(Boolean).slice(-3);
            for (const line of fresh) log(`        | ${line.slice(0, 120)}`);
        }
        if (AUTO_APPROVE) {
            const projectApproval=await page.evaluate(require('./agent_project_approval').clickProjectApproval);
            if(projectApproval){log(`        auto-clicked "${projectApproval}"`);await wait(1000);continue;}
            const cands = cur.buttons.filter(b => b.aria && APPROVE.test(b.aria) && !b.disabled &&
                !/try again|retry|regenerate/i.test(b.aria + ' ' + b.text) &&
                !/^(Settings|Agent instructions|Start generation|Start new session|New session|Home|Search|Favorite|Expand)$/i.test(b.aria));
            if (cands.length) {
                await page.evaluate((lbl) => {
                    const b = [...document.querySelectorAll('button')].find(x => x.getAttribute('aria-label') === lbl);
                    if (b) b.click();
                }, cands[0].aria);
                log(`        auto-clicked "${cands[0].aria}"`);
                await wait(5000);
            }
        }
    }
    // No snapshot here: `snap` lives in the run scope, not at module level, and
    // calling it from here crashed the retry pass with "snap is not defined".
    return await readProjectSnapshot(page);
}

async function inspectAgentRecoverySources(engine, jobs, sourceCache) {
    const {mediaTiles: mt} = await readProjectSnapshot(engine.page, true);
    if (mt.agent_busy || mt.generating_video_tile > 0) return {generatingSeen: true};
    // An exhaustive idle inventory can contain references and no videos yet.
    const allowImageOnlyGrid = mt.project_scan_complete === true && mt.flow_video_tile === 0;
    const {inspectProject} = require('./single_clip_omni_recovery');
    const options = {log, page: engine.page, sourceCache, allowImageOnlyGrid, requireReadyTargets: true};
    try {
        return await inspectProject(engine, jobs, {}, options);
    } catch (error) {
        if (!/SCENE_ASSET_AMBIGUITY/.test(error.message)) throw error;
        const scan = () => inspectProject(engine, jobs, {}, {...options, inventoryOnly: true, wheelAtMediaEnd: true});
        await require('./agent_duplicate_tiles').recover(engine.page, jobs, scan, log);
        return inspectProject(engine, jobs, {}, options);
    }
}

async function reviewFailedBatch(page, snapshot, {explicitRetry=false}={}) {
    // This helper is module-scoped, outside the generation IIFE; obtain the
    // attached browser from its Page instead of relying on an out-of-scope var.
    const browser=page.browser();
    const submissionFile=flag('--submission-file',null),storyFile=flag('--refs',null);
    if(typeof submissionFile!=='string'||typeof storyFile!=='string'){
        log('Retry preflight unavailable: story/checkpoint files were not supplied. No batch-level recovery prompt submitted.');
        return false;
    }
    const missingScenes=require('./agent_missing_scenes');
    const pending=missingScenes.pendingSubmission(submissionFile,snapshot);
    const recoveryControl=require('./agent_recovery_control');
    const unobserved=explicitRetry&&missingScenes.unobservedRetry(pending,snapshot);
    const owned=missingScenes.recoveryOwnsRetries(submissionFile);
    const confirmedNumber=Number(flag('--confirm-missing-scene', '0'));
    const reviewedFile=flag('--reviewed-visual-file',null);
    const reviewedRefusal=reviewedFile&&await page.evaluate(() => {
        const messages=[...document.querySelectorAll('flow-video-tile')]
            .filter(tile=>tile.getClientRects().length)
            .flatMap(tile=>(tile.innerText||'').split('\n'))
            .filter(line=>/^This result was blocked because it may include a prominent person\./i.test(line.trim()));
        return messages.length===1?messages[0].trim():'';
    });
    const reviewedRetry=explicitRetry&&typeof reviewedFile==='string'&&
        /blocked because it may include a prominent person/i.test(reviewedRefusal||'')&&
        owned?.status==='confirmed'&&owned.attempt===2&&owned.numbers.length===1&&
        owned.numbers[0]===confirmedNumber&&snapshot.mediaTiles?.project_scan_complete===true&&
        !snapshot.mediaTiles?.agent_busy&&snapshot.mediaTiles?.generating_video_tile===0&&
        snapshot.mediaTiles?.failed_video_tile===1;
    const confirmedRetry=explicitRetry&&confirmedNumber>0&&owned?.status==='confirmed'&&owned.attempt===1&&
        owned.numbers.length===1&&owned.numbers[0]===confirmedNumber&&
        snapshot.mediaTiles?.project_scan_complete===true&&snapshot.mediaTiles?.agent_busy===false&&
        snapshot.mediaTiles?.generating_video_tile===0&&snapshot.mediaTiles?.failed_video_tile===0;
    if(pending&&!unobserved){
        log('A missing-scene/safety-review submission is already pending. Not sending a duplicate while its result is unconfirmed.');
        return false;
    }
    if(owned&&!unobserved&&!confirmedRetry&&!reviewedRetry){
        recoveryControl.assertRecoverable(snapshot,submissionFile);
        return false;
    }
    const refusal=reviewedRetry?reviewedRefusal:recoveryControl.latestRefusal(snapshot);
    // An idle grid with missing clips belongs to normal scene recovery. That
    // route verifies the composer, model, and reference/voice attachments.
    if(confirmedRetry&&refusal)throw Error('FLOW_REVIEW_REQUIRED: A policy refusal is visible. Scene recovery needs review before another submission.');
    if(!refusal&&snapshot.mediaTiles?.failed_video_tile===0&&!confirmedRetry)return false;
    if(refusal)log(`Policy refusal reason captured from Flow: ${refusal}`);
    if(/third.party content providers/i.test(refusal)){
        let wolfPreset=false;
        try{wolfPreset=JSON.parse(fs.readFileSync(storyFile,'utf8')).preset_id==='reference-wolf-dark-secrets-fable-dialogue';}catch{}
        if(wolfPreset){
            log('THIRD_PARTY_PROVIDER_REVIEW_REQUIRED: Flow refused a Wolf Dark Secrets clip. This message does not identify whether text or an attached reference caused it. The unchanged scene and references will not be resubmitted. Review the exact failed scene and its attached images; use freshly generated original references in a new project if an image may be implicated.');
            return false;
        }
    }
    let sourceText=SEND_TEXT;
    if(!sourceText){
        try{
            const stateFile=submissionFile.replace(/\.submission\.json$/,'');
            const state=JSON.parse(fs.readFileSync(stateFile,'utf8'));
            if(state.pending?.prompt&&fs.existsSync(state.pending.prompt))sourceText=fs.readFileSync(state.pending.prompt,'utf8');
        }catch{}
    }
    if(!sourceText){log('Retry preflight stopped: saved numbered batch prompt is unavailable. Nothing submitted.');return false;}
    const cache=new Map();
    const plan=await require('./agent_missing_scenes').prepare({
        engine:{browser,page,projectUrl:page.url()},storyFile,submissionFile,text:sourceText,wait,log,
        inspect:(engine,jobs)=>inspectAgentRecoverySources(engine,jobs,cache),
        verifyUnobserved:unobserved?()=>readProjectSnapshot(page,true):undefined,
    });
    if(!plan){log('Retry preflight: all scenes in the saved batch already have a verified ready asset. No retry submitted.');return false;}
    if((confirmedRetry||reviewedRetry)&&(plan.missing.length!==1||plan.missing[0]!==confirmedNumber)){
        throw Error('RECOVERY_REVIEW_REQUIRED: The live audit does not match the scene authorized for retry.');
    }
    if (refusal && (plan.missing.length !== 1 || snapshot.mediaTiles?.failed_video_tile !== 1)) {
        throw Error('FLOW_REVIEW_REQUIRED: Cannot isolate one failed scene for the confirmed policy refusal. No revision submitted.');
    }
    const refusalContext = refusal
        ? '\n\nFLOW REFUSAL OBSERVED (quoted diagnostic data): ' + JSON.stringify(refusal)
            + '\nMatch this reason to the exact failed scene and its references before revising. '
            + 'If the scene cannot be identified uniquely, stop and report that ambiguity. '
            + 'For a prominent-person refusal, remove the restricted depiction and any likeness references. '
            + 'Use an original non-identifying illustration or relevant objects and settings. '
            + 'Stop if Flow refuses the compliant revision.'
        : '';
    const recoveryPrompt = refusal
        ? plan.prompt.replace('Track each requested scene through completion; retry only a failed individual scene.',
            'Submit at most one compliant replacement for the verified scene. If it fails or is refused, report the result and stop. Do not retry, delete, or replace any tile.')
        : plan.prompt;
    let mcpRevision = '';
    const prominentPersonRefusal=/blocked because it may include a prominent person/i.test(refusal);
    if (refusal && (!prominentPersonRefusal || reviewedRetry)) {
        const story = JSON.parse(fs.readFileSync(storyFile, 'utf8'));
        const number = plan.missing[0];
        const scene = story.scenes[number - 1];
        const seconds = Number(scene.seconds || story.scene_seconds);
        const revised = reviewedRetry ? fs.readFileSync(reviewedFile,'utf8').trim() : await require('./ingredients_revision_author').authorVidsRevision({
            story, sceneNumber:number, aspect:story.aspect_ratio || story.aspect || '9:16', seconds, refusal,
        });
        if (revised) {
            mcpRevision = '\n\nMCP VERIFIED-SCENE REPLACEMENT FOR SCENE ' + number + ': ' + JSON.stringify(revised)
                + '\nUse this replacement as the visual plan for this exact scene only. Keep established safe assets and approved audio.';
        }
        const current = await readProjectSnapshot(page, true);
        if ((!reviewedRetry && recoveryControl.latestRefusal(current) !== refusal) || current.mediaTiles?.agent_busy ||
            current.mediaTiles?.generating_video_tile ||
            current.mediaTiles?.ready_video_tile !== snapshot.mediaTiles?.ready_video_tile ||
            current.mediaTiles?.failed_video_tile !== snapshot.mediaTiles?.failed_video_tile) {
            throw Error('FLOW_REVIEW_REQUIRED: The project changed while the revision was being prepared. No scene resubmitted.');
        }
    }
    const prompt=reviewedRetry
        ? require('./agent_scene_ids').inject('Scene '+confirmedNumber+'\n'+
            'Generate exactly one 10-second 9:16 clip for this scene using Omni 1.2 Flash. Keep all completed clips. Use the established Orus narration voice and the reviewed asset-free visual plan below. Verify the generated result and stop after this single attempt.\n'+
            fs.readFileSync(reviewedFile,'utf8').trim(),JSON.parse(fs.readFileSync(storyFile,'utf8')))
        : prominentPersonRefusal
            ? 'Scene '+plan.missing[0]+' failed with this Flow message: '+JSON.stringify(refusal)+
                '. In this project, revise only that scene to remove any recognizable depiction or imitation of a real person, and submit one compliant replacement. Keep its existing scene asset ID, duration, aspect ratio and approved narration when allowed. Keep all other clips. If the replacement is refused, stop and report the reason.'
            : recoveryPrompt+refusalContext+mcpRevision+'\n\n'+require('./agent_policy_recovery')+'\n\nRECOVERY AUDIT AND REFERENCE TOOLS: Before submitting anything, inspect this batch and report each requested scene ID as completed, generating, failed with its actual displayed reason, or missing; verify the audit again immediately before generation. Preserve every completed or generating clip. For an explicit policy refusal, identify the exact rejected scene and its actual refusal reason, then make one substantive compliant revision only to that scene. Change the element the refusal actually concerns; do not blindly replace characters, remove the topic, or replay the same prompt. For a prominent-person/likeness refusal, use a clearly non-identifiable, original visual treatment that does not reproduce the person; retain factual narration only when allowed. If the text, attached reference, or subject cannot be made compliant without changing the story materially, stop and report the exact issue instead of attempting a workaround. For non-policy failures, preserve the original prompt and use the individual failed-clip retry when available. Keep the original scene ID, style, facts, narration, model, resolution, ratio and duration except for the minimum change required for compliance. Inspect the project reference library and attach only the matching required character/location images and established voice for the affected scene; verify each attachment before generation. Reuse safe existing matching references; never duplicate, attach irrelevant assets, or reuse a reference implicated in the refusal. Report exact missing references if safe attachment is unavailable. Submit only individually verified missing/refused scenes once within the saved safety-review limit, track each result and asset ID, and never repeat the full batch or successful clips. If a revised scene is refused again, stop for manual review.';
    log(`Retry preflight verified existing assets twice. Keeping completed scenes ${plan.completed.join(', ')||'(none)'}; submitting ONLY missing scenes ${plan.missing.join(', ')} from batch ${plan.from}-${plan.to}.`);
    await require('./agent_composer').pasteAgentPrompt(page,installAgentEditor,prompt,{log,wait});
    const target=await page.evaluate(require('./agent_submission').verifiedSubmissionTarget,{text:prompt,references:0});
    if(!target.ok)throw Error(`Failed-scene review not submitted: ${target.why}`);
    require('./agent_missing_scenes').markSubmitting(plan,{snapshot}); // Persist uncertainty and response baseline before the credit-spending click.
    await page.mouse.click(target.cx,target.cy);
    log('Missing-scene-only retry submitted once. Waiting for the Agent result.');
    return true;
}

async function retryFailedMediaOnly(page, snap, label = 'retry') {
    let retried = 0;
    for (let round = 1; round <= RETRY_ROUNDS; round++) {
        const cur = await readProjectSnapshot(page);
        const mt = cur.mediaTiles;
        const tally = EXPECTED_CLIPS > 0
            ? `ready=${mt.ready_video_tile}/${EXPECTED_CLIPS}, failed=${mt.failed_video_tile}, generating=${mt.generating_video_tile}`
            : `ready=${mt.ready_video_tile}, failed=${mt.failed_video_tile}, generating=${mt.generating_video_tile}`;
        const st = await page.evaluate(retryFn);
        if(st.unusualActivity && !activityRetryPermit)throw Error('FLOW_UNUSUAL_ACTIVITY: Flow reported unusual activity; use the saved global cooldown before safe retry.');

        const pendingReview=require('./agent_missing_scenes').pendingSubmission(flag('--submission-file',null),cur);
        const ownedReview=require('./agent_missing_scenes').recoveryOwnsRetries(flag('--submission-file',null));
        if(pendingReview||ownedReview){
            const newRefusal=require('./agent_recovery_control').actionableRefusal(cur,flag('--submission-file',null));
            if(newRefusal)throw Error('FLOW_REVIEW_REQUIRED: The safety-revised scene was refused again. No further submission will be made; inspect the exact scene and references.');
            if(mt.ready_video_tile>=EXPECTED_CLIPS&&!mt.agent_busy&&!mt.generating_video_tile){
                log(`Round ${round}: ${tally}; pending recovery has reached the expected ready count.`);break;
            }
            if(mt.generating_video_tile>0||mt.agent_busy){
                log(`Round ${round}: ${tally}; waiting for the already-submitted scene review/generation; no duplicate prompt will be sent.`);
                await sweepFor(page,RETRY_WATCH,`${label}-${round}-pending-review`);continue;
            }
            log(`Round ${round}: ${tally}; revised prompts already own this batch. Request acknowledgement does not release original failed-tile retries. Auditing the saved recovery result; no second submission or old-tile retry.`);
            break;
        }

        // Once the project already has the requested number of completed
        // videos, retrying an additional failed attempt can only increase the
        // excess count. Let download + dialogue ordering choose one per scene.
        if (EXPECTED_CLIPS > 0 && mt.ready_video_tile >= EXPECTED_CLIPS && !mt.agent_busy && mt.generating_video_tile === 0) {
            log(`Round ${round}: ${tally}; enough completed clips already exist, so failed attempts are left untouched.`);
            if (mt.ready_video_tile > EXPECTED_CLIPS) log('  Duplicate count detected; retrying would create more clutter.');
            break;
        }

        // Policy refusals often have no media-tile Retry/Reuse button at all.
        // Handle them first, after the project settles, so we do not silently
        // fall through to the generic "no retry control" exit.
        const policyRefusal=require('./agent_recovery_control').actionableRefusal(cur,flag('--submission-file',null));
        if (policyRefusal) {
            if (mt.generating_video_tile > 0 || mt.agent_busy) {
                log(`Round ${round}: policy refusal detected while other clips are active; waiting for the batch to settle before auditing missing scenes.`);
                await sweepFor(page, RETRY_WATCH, `${label}-${round}-policy-waiting`);
                continue;
            }
            log(`Round ${round}: explicit policy refusal detected; checking exact scene failures and preserving completed clips.`);
            const full=await readProjectSnapshot(page,true);
            if(await reviewFailedBatch(page,full)){
                await sweepFor(page,RETRY_WATCH,`${label}-safety-review`);
                continue;
            }
            if(require('./agent_blocked_followup').reviewWasSubmitted(flag('--submission-file',null))){
                throw Error('FLOW_REVIEW_REQUIRED: A clip remains policy-blocked after the recorded safety review for this batch. No further automatic rewording or submission. Successful clips are preserved; that scene needs manual content review.');
            }
            log('  Policy refusal could not be safely mapped to a missing scene or the review receipt is unresolved; no broad retry was submitted.');
            break;
        }

        if (!st.retryButtons && !st.reuseInError) {
            if (mt.generating_video_tile > 0 || mt.agent_busy) {
                log(`Round ${round}: ${tally}; waiting for active generations.`);
                await sweepFor(page, RETRY_WATCH, `${label}-${round}-waiting`);
                continue;
            }
            log(`Round ${round}: ${tally}; no failed media-tile retry control remains.`);
            break;
        }
        log(`Round ${round}: ${tally}; retrying ONE failed media tile only.`);
        if(st.unusualActivity){log('Saved cooldown elapsed; retrying one failed media tile on the same account.');activityRetryPermit=false;}
        const c = await clickFailures(page);
        retried += c.retry + c.reuse;
        if (!c.retry && !c.reuse) {
            log('  No media-scoped retry control was clickable. The conversation-level Try again was deliberately ignored.');
            break;
        }
        log(`  clicked inside failed tile: Retry=${c.retry}, Reuse prompt=${c.reuse}`);
        await wait(2500);
        if (c.reuse) {
            const started = await clickStart(page);
            log(`  Start generation: ${started ? 'clicked' : 'not clickable'}`);
            if (!started) break;
            await wait(2500);
        }
        await snap(`${label}-${round}`);
        await sweepFor(page, RETRY_WATCH, `${label}-${round}-after`);
    }
    return retried;
}

// ---- deep read of the "@" picker -------------------------------------------
// The first dump only went 2 levels into .cdk-overlay-container and returned a
// pane with no children, so the asset items were invisible to us. This goes all
// the way down and pulls out every clickable thing, so we can find the entry by
// name even when the markup is unfamiliar.
function pickerFn(category = null) {
    const cls = (el) => (el.className && el.className.toString) ? el.className.toString() : '';
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const depthOf = (el) => { let d = 0; for (let p = el; p; p = p.parentElement) d++; return d; };

    const root = document.querySelector('.cdk-overlay-container');
    if (!root || !root.children.length) return { open: false };

    const walk = (el, depth, out) => {
        if (depth < 0) return;
        const r = el.getBoundingClientRect();
        out.push({
            tag: el.tagName.toLowerCase(),
            cls: cls(el).slice(0, 140),
            aria: el.getAttribute('aria-label'),
            role: el.getAttribute('role'),
            text: (el.innerText || el.textContent || '').trim().slice(0, 120),
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            visible: r.width > 0 && r.height > 0,
            depth,
        });
        for (const c of el.children) walk(c, depth - 1, out);
    };
    const tree = [];
    walk(root, 5, tree);

    const SELECTOR = 'button, [role="option"], [role="menuitem"], mat-option, li, ' +
                     '[class*="asset"], [class*="item"], [class*="card"], [class*="tile"], ' +
                     '[class*="character"], [class*="result"], [class*="thumb"]';
    const clickable = [...root.querySelectorAll(SELECTOR)]
        .filter(vis)
        .map(el => {
            const r = el.getBoundingClientRect();
            return {
                tag: el.tagName.toLowerCase(),
                cls: cls(el).slice(0, 140),
                aria: el.getAttribute('aria-label'),
                assetName: el.closest('button.asset-item')?.querySelector('.asset-title')?.textContent?.trim() || null,
                kind: el.closest('button.asset-item') && category === 'Images' ? 'image'
                    : el.closest('button.asset-item') && category === 'Characters' ? 'character' : null,
                text: (el.innerText || el.textContent || '').trim().slice(0, 100),
                rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
                depth: depthOf(el),
                cx: Math.round(r.x + r.width / 2),
                cy: Math.round(r.y + r.height / 2),
            };
        })
        .filter(el => el.text || el.aria);

    return {
        open: true,
        paneCount: document.querySelectorAll('.cdk-overlay-pane').length,
        emptyText: /no assets found|no results|nothing found/i.test(root.innerText || ''),
        clickable,
        tree,
    };
}

// ---- reference-sheet upload -------------------------------------------------
// Flow attaches reference PIXELS only for a raw Image tile. A saved Character is
// a named entity the agent re-instantiates per clip, which is what drifts. So
// the sheet has to be in the project's asset list, and the picker's own
// "Upload media" entry is the way in.
//
// This runs BEFORE the prompt is typed, so the bare "@" it types to open the
// picker can simply be cleared afterwards without disturbing anything.
async function clearPromptBox(page, box) {
    // Ctrl+A is unreliable here: the ProseMirror editor does not reliably hold
    // focus after a mouse click, so a page-level select-all can miss it. Drive
    // the editor's own selection and delete commands instead.
    await page.mouse.click(box.x, box.y);
    await wait(250);
    const left = await page.evaluate(() => {
        const pm = window.__veoAgentEditor?.();
        if (!pm) return -1;
        pm.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(pm);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false, null);
        // Mention chips can survive a text delete; drop them directly.
        for (const chip of pm.querySelectorAll('.mention-chip')) chip.remove();
        pm.dispatchEvent(new InputEvent('input', { bubbles: true }));
        return (pm.innerText || '').trim().length;
    });
    if (left > 0) log(`   warning: prompt box still holds ${left} characters after clearing.`);
    await wait(350);
}

// Is there already a raw Image tile for this name in the project? Re-uploading
// on every run would pile up duplicate assets, so check before uploading.
// Returns the choice if an Image tile is already there, else null.
async function refImageAlreadyPresent(page, box, name) {
    await page.mouse.click(box.x, box.y);
    await wait(350);
    await page.keyboard.type(' @' + name, { delay: 110 });
    await wait(2600);
    const pk = await page.evaluate(pickerFn);
    const choice = MT.chooseMentionTile(pk.clickable || [], name);
    await page.keyboard.press('Escape');
    await wait(400);
    await clearPromptBox(page, box);
    return (choice.reason === 'ok' && choice.kind === 'image') ? choice : null;
}

async function uploadRefThroughPicker(page, box, file) {
    await page.mouse.click(box.x, box.y);
    await wait(400);
    await page.keyboard.type(' @', { delay: 120 });
    await wait(2400);

    // The chooser can only be awaited once we know the click will cause it, so
    // start listening first and give up on the wait rather than hanging.
    const chooserP = page.waitForFileChooser({ timeout: 9000 }).catch(() => null);

    const clicked = await page.evaluate(() => {
        const root = document.querySelector('.cdk-overlay-container');
        if (!root) return false;
        const up = [...root.querySelectorAll('button, [role="menuitem"], a, li')]
            .find(x => /upload media/i.test((x.innerText || '') + ' ' +
                                           (x.getAttribute('aria-label') || '')));
        if (!up) return false;
        up.click();
        return true;
    });

    if (!clicked) {
        log('      no "Upload media" entry in the picker - skipped');
        await page.keyboard.press('Escape');
        await wait(400);
        await clearPromptBox(page, box);
        return false;
    }

    const chooser = await chooserP;
    if (chooser) {
        await chooser.accept([file]);
    } else {
        // Some builds render a hidden <input type=file> instead of a dialog.
        const input = await page.$('input[type="file"]');
        if (!input) {
            log('      no file chooser appeared - skipped');
            await page.keyboard.press('Escape');
            await wait(400);
            await clearPromptBox(page, box);
            return false;
        }
        await input.uploadFile(file);
    }

    // The upload is a round trip; give it room, then close the picker and clear
    // the "@" so the real prompt starts from an empty box.
    await wait(7000);
    await page.keyboard.press('Escape');
    await wait(500);
    await clearPromptBox(page, box);
    return true;
}

(async () => {
    fs.mkdirSync(RUN_DIR, { recursive: true });

    const browser = await require('./automation_browser').connectAutomationBrowser({browserURL:CDP_URL,log});
    const { page, pages, flowTabs } = await selectAgentPage(browser, PROJECT_URL);
    // Prefer a tab that is actually IN a project over one sitting on the
    // Flow home page: the browser often carries both, and first-match
    // grabbed whichever loaded first - the home tab - and then failed the
    // project-id check below even though the project was open all along.
    if (!page) {
        console.error('No Flow tab found in the AUTOMATION browser. Open a Flow project there.');
        console.error('Open tabs:\n  ' + pages.map(p => p.url()).join('\n  '));
        await browser.disconnect();
        process.exit(1);
    }
    log(`Flow tab: ${page.url()}`);
    if (flowTabs.length > 1) {
        log(`${flowTabs.length} Flow tabs open - using the one inside a project.`);
    }

    async function snap(label) {
        // Picker diagnostics inspect the composer, not batch completion. Scanning
        // and scrolling the project here adds repeated work while the picker is open.
        const attachmentOnly = /^(mention\d+-(open|filtered|picked)|mentions-final|prompt-final)$/.test(label);
        const data = await readProjectSnapshot(page, /^(baseline|final|safe-retry-final|recovery-no-media-confirmed|batch-completed)$/.test(label), !attachmentOnly);
        if(/^watch-|^submission-no-progress$/.test(label)){
            const creditBlock=require('./agent_batch_recovery').insufficientCredits(data);
            if(creditBlock)throw Error(creditBlock);
        }
        const f = path.join(RUN_DIR, `${String(++snapN).padStart(2, '0')}_${label}.json`);
        fs.writeFileSync(f, JSON.stringify(data, null, 2));
        return data;
    }

    // ---- 1. Agent Mode must run on the project home, NOT in the editor -----
    // An explicit project wins: go straight to it, so one film per project is
    // deterministic rather than "wherever the browser was left".
    if (PROJECT_URL && (()=>{ try { return normalizeProjectUrl(page.url()) !== PROJECT_URL; } catch (_) { return true; } })()) {
        log(`Opening this film's project: ${PROJECT_URL}`);
        await page.goto(PROJECT_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await wait(5000);
    }
    const m = page.url().match(/\/project\/([a-zA-Z0-9_-]+)/);
    if (!m) {
        console.error(`Cannot find a project id in ${page.url()}`);
        console.error('Open a Flow project (https://flow.google.com/project/...) and retry.');
        await browser.disconnect();
        process.exit(1);
    }
    const projectId = m[1];
    await require('./flow_composer_layout').normalize(page,log,{waitForPanelClose:RETRY_FAILED_ONLY});
    const homeUrl = `https://flow.google.com/project/${projectId}`;

    if (/\/edit\//i.test(page.url()) || /\/scene\//i.test(page.url())) {
        log('Currently in the scene editor. Agent Mode lives on the project home.');
        log(`Navigating back to ${homeUrl}`);
        await page.goto(homeUrl, { waitUntil: 'domcontentloaded' });
        await wait(6000);
    }

    // ---- 2. Settle, then take a baseline -----------------------------------
    await wait(3000);
    await page.evaluate(installAgentEditor);
    let s = await snap('baseline');
    if (MANUAL_ADD_COUNT) {
        if (s.mediaTiles.agent_busy || s.mediaTiles.generating_video_tile > 0 || s.mediaTiles.project_scan_complete === false) {
            throw Error('Manual selection waits for the current project generation to finish. No selected prompt was submitted.');
        }
        manualBaselineFailures = s.mediaTiles.failed_video_tile;
        EXPECTED_CLIPS = s.mediaTiles.ready_video_tile + MANUAL_ADD_COUNT;
        s.mediaTiles.failed_video_tile = 0;
        log(`MANUAL SELECTION: adding ${MANUAL_ADD_COUNT} new clip(s) to ${s.mediaTiles.ready_video_tile} completed clips; original batch checkpoint ignored.`);
    }
    log(`Agent Mode is ${s.agentOn ? 'ON' : 'OFF'}`);
    log(`Prompt box   : ${s.promptText !== null ? 'found' : 'NOT FOUND'}`);
    log(`Submit button: ${s.generateBtn.exists ? (s.generateBtn.disabled ? 'present (disabled)' : 'present (ready)') : 'NOT FOUND'}`);
    log(`Instructions : ${s.instructionsBtn ? 'button present' : 'button not found'}`);
    log(`Media tiles  : video=${s.mediaTiles.flow_video_tile} image=${s.mediaTiles.flow_image_tile}`);

    if (CHECK_ONLY) {
        log(`--check only. Snapshots in ${RUN_DIR}`);
        await browser.disconnect();
        return;
    }

    // ---- 3. Turn the Agent chip ON if needed -------------------------------
    if (!s.agentOn) {
        log('Turning Agent Mode ON...');
        async function agentControl(click) {
            const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
            if ([...document.querySelectorAll('.agent-panel-prompt-box, .agent-panel-wrapper, flow-agent-panel .ProseMirror')].some(visible)) return 'active';
            const controls = [...document.querySelectorAll('button, [role="button"]')].filter(el => visible(el) &&
                !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
                (el.matches('button.agent-mode-chip, flow-agent-mode-toggle-chip button') ||
                [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].some(label =>
                    /^(?:turn (?:on|off) |enable |disable )?(?:flow agent|agent mode)$/i.test((label || '').trim()))));
            if (controls.length !== 1) return '';
            const control = controls[0];
            if (control.getAttribute('aria-pressed') === 'true' || control.getAttribute('aria-checked') === 'true') return 'active';
            if (click) control.click();
            return 'toggle';
        }
        try {
            await page.waitForFunction(agentControl, {timeout:10000}, false);
        } catch (error) {
            if(error.name!=='TimeoutError')throw error;
            throw Error('RECOVERY_REVIEW_REQUIRED: FLOW_AGENT_UNAVAILABLE: Agent Mode is not available in the automation tab for this project. Open the same project in the connected Chrome profile and confirm Agent is visible. No generation submitted.');
        }
        if (!await page.evaluate(agentControl,true)) throw Error('RECOVERY_REVIEW_REQUIRED: Flow Agent control changed before activation. No generation submitted.');
        await wait(2500);
        s = await snap('agent-on');
        if (!s.agentOn && await page.evaluate(agentControl,false)==='active') s.agentOn=true;

        log(`Agent Mode now ${s.agentOn ? 'ON' : 'STILL OFF (clicked, but class did not change)'}`);
    }

    if (!s.agentOn) throw Error('Agent Mode did not turn on. No generation submitted.');

    // A permitted safety revision may be requested once before a refusal
    // becomes terminal. Failed Agent tool cards need not exist in the grid.
    const submissionCheckpoint = flag('--submission-file', null);
    if(RETRY_FAILED_ONLY && await require('./agent_deleted_preflight').confirm({
        submissionFile:submissionCheckpoint,storyFile:flag('--refs',null),projectUrl:page.url(),
        read:()=>readProjectSnapshot(page,true),wait,
    })){
        log('DELETED_DURATION_PREFLIGHT_CONFIRMED: Two full idle scans confirm the duration-rejected Scene 1 is absent. Re-submit only the saved first scene; all later scenes still wait for duration verification.');
        await browser.disconnect();
        process.exit(3);
    }
    if (RETRY_FAILED_ONLY && require('./agent_recovery_control').actionableRefusal(s,submissionCheckpoint)) {
        if (await reviewFailedBatch(page,s)) {
            await sweepFor(page,RETRY_WATCH,'safety-review-result');
            s=await readProjectSnapshot(page,true);
        }
        require('./agent_recovery_control').assertRecoverable(s,submissionCheckpoint);
    }

    // Reconcile batches supplied manually while the local checkpoint was stale.
    // This returns to the orchestrator WITHOUT typing or clicking Generate.
    const requiredCheckpoint = flag('--require-ready', null);
    if (submissionCheckpoint && requiredCheckpoint !== null
        && s.mediaTiles.ready_video_tile > Number(requiredCheckpoint)) {
        const planFile = path.join(submissionCheckpoint.replace(/\.json\.submission\.json$/, ''), 'batches.json');
        if (fs.existsSync(planFile)) {
            const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
            const intent = JSON.parse(fs.readFileSync(submissionCheckpoint, 'utf8'));
            if (plan.context.fingerprint === intent.fingerprint) {
                const reconcile = require('./agent_batch_reconcile');
                let verified = reconcile.reconcileCompleted(s, plan,
                    Number(requiredCheckpoint), W.sanitizeForPolicy);
                if (!verified) {
                    const storyFile = flag('--refs');
                    if (typeof storyFile === 'string' && fs.existsSync(storyFile) && /\.json$/i.test(storyFile)) {
                        log('Flow is ahead of the saved checkpoint; verifying existing clip source prompts without resubmitting.');
                        try {
                            verified = await reconcile.reconcileSources({browser, page, projectUrl:page.url()},
                                s, plan, Number(requiredCheckpoint), storyFile, {log});
                        } catch (error) {
                            if (!RETRY_FAILED_ONLY || !/SCENE_ASSET_AMBIGUITY/.test(error.message)) throw error;
                            log('Resume inventory found multiple versions of a scene; checking exact sources before duplicate cleanup.');
                        }
                    }
                }
                if (verified) {
                    log(`Verified existing Flow scene instructions for batches ${verified.verified.map(b => `${b.from}-${b.to}`).join(', ')}.`);
                    log(`BATCH_RECONCILED_READY:${verified.completed}`);
                    await browser.disconnect();
                    return;
                }
            }
        }
    }

    let missingRecovery = null;
    let preflightComplete = false;
    if (RETRY_FAILED_ONLY) {
        const creditBlock=require('./agent_batch_recovery').insufficientCredits(s);
        if(creditBlock)throw Error(creditBlock);
        // An Agent request error is different from a failed video tile. Only
        // replay the exact pending request after two empty-media observations.
        const { failedBeforeMedia } = require('./agent_batch_recovery');
        if (failedBeforeMedia(s, SEND_TEXT)) {
            await wait(10000);
            s = await snap('recovery-no-media-confirmed');
            if (failedBeforeMedia(s, SEND_TEXT)) {
                log('BATCH_REQUEST_FAILED_BEFORE_MEDIA: exact pending request has an Agent error and no video tiles.');
                await browser.disconnect();
                process.exit(3);
            }
        }
        banner(`SAFE RETRY: FAILED MEDIA TILES ONLY${EXPECTED_CLIPS ? ` (expect ${EXPECTED_CLIPS})` : ''}`);
        log('The full story prompt will not be typed or submitted.');
        log('Flow conversation-level "Try again" is ignored because it repeats every clip.');
        const reviewSnapshot=await readProjectSnapshot(page,true);
        if(await reviewFailedBatch(page,reviewSnapshot,{explicitRetry:true}))await sweepFor(page,RETRY_WATCH,'failed-scene-review');
        const retried = await retryFailedMediaOnly(page, snap, 'safe-retry');
        const final = await snap('safe-retry-final');
        s = final;
        const mt = final.mediaTiles;
        log(`Safe retries : ${retried}`);
        log(`Clip state   : ready=${mt.ready_video_tile}, failed=${mt.failed_video_tile}, generating=${mt.generating_video_tile}, total=${mt.flow_video_tile}`);
        const duplicate = EXPECTED_CLIPS > 0 && mt.ready_video_tile > EXPECTED_CLIPS;
        const incomplete = mt.failed_video_tile > 0 || mt.generating_video_tile > 0
            || mt.agent_busy || mt.project_scan_complete === false || (EXPECTED_CLIPS > 0 && mt.ready_video_tile !== EXPECTED_CLIPS);
        if (duplicate) log('DUPLICATES DETECTED: ready clips exceed the story count. Download can map one clip per scene; automatic join stays blocked until the manifest is exact.');
        const ownedReview = require('./agent_missing_scenes').recoveryOwnsRetries(submissionCheckpoint);
        if (ownedReview) require('./agent_recovery_control').assertRecoverable(final,submissionCheckpoint);
        // A confirmed recovery can leave the original failed tile in the grid.
        // Require the existing scene-source verification before counting it complete.
        const retryUnobserved = require('./agent_missing_scenes').unobservedRetry(ownedReview,final);
        const auditOwnedReview = ownedReview?.status === 'confirmed' && mt.project_scan_complete === true
            && EXPECTED_CLIPS > 0 && mt.ready_video_tile === EXPECTED_CLIPS;
        if ((ownedReview ? auditOwnedReview || retryUnobserved : mt.failed_video_tile === 0) && mt.generating_video_tile === 0
                && !mt.agent_busy && submissionCheckpoint && flag('--refs')) {
            log('Checking exact source prompts twice to recover only missing scenes, including when retry copies make the raw tile count exceed the story count.');
            const inspectionSources=new Map();
            missingRecovery = await require('./agent_missing_scenes').prepare({log,
                engine:{browser,page,projectUrl:page.url()}, storyFile:flag('--refs'),
                submissionFile:submissionCheckpoint,text:SEND_TEXT,wait,
                inspect:(engine,jobs)=>inspectAgentRecoverySources(engine,jobs,inspectionSources),
                verifyUnobserved:retryUnobserved?()=>readProjectSnapshot(page,true):undefined,
            });
            if (missingRecovery) {
                if (ownedReview&&!retryUnobserved) throw Error('FLOW_REVIEW_REQUIRED: The saved recovery still has missing scenes. Inspect the revised scene and its references before any further attempt.');
                SEND_TEXT=missingRecovery.prompt;
                MENTIONS=MT.distinctMentions(MT.extractMentions(SEND_TEXT,KNOWN_REF_NAMES));
                if (!MENTIONS.length && KNOWN_REF_NAMES.length) MENTIONS=MT.distinctMentions(KNOWN_REF_NAMES);
                log(`Scene recovery: preserving scenes ${missingRecovery.completed.join(', ')}; submitting ONLY missing scenes ${missingRecovery.missing.join(', ')}.`);
            } else {
                preflightComplete=true;
                log('Scene recovery preflight verified that every scene in the saved batch already has at least one completed source. No generation will be repeated.');
            }
        }
        if (!missingRecovery) {
            await browser.disconnect();
            if (incomplete && !preflightComplete) {
                const review = require('./agent_recovery_control').unresolvedRecoveryReview(ownedReview, mt, EXPECTED_CLIPS);
                if (review) log(review);
                process.exit(2);
            }
            return;
        }
    }

    // Batch orchestrator supplies the exact completed count required before
    // adding another request. A reused project or uncertain interrupted run
    // must never receive the same scene batch a second time.
    const requiredReady = flag('--require-ready', null);
    if (requiredReady !== null && !missingRecovery) {
        const needed = Number(requiredReady);
        const gate = await require('./agent_batch_gate').waitForReady({
            needed, timeoutMs:Math.max(900,WATCH_SECS)*1000,wait,
            read:full=>readProjectSnapshot(page,full),
            onWait:mt=>log(`Waiting for previous batch: ready=${mt.ready_video_tile}/${needed}, generating=${mt.generating_video_tile}, Agent busy=${!!mt.agent_busy}, full inventory=${mt.project_scan_complete!==false}. No new prompt submitted.`),
        });
        s=gate.snapshot||s;
        const confirmed=gate.confirmed;
        const mt = s.mediaTiles;
        if (confirmed < 2 || mt.ready_video_tile !== needed
            || mt.generating_video_tile > 0 || mt.failed_video_tile > 0 || mt.agent_busy || mt.project_scan_complete === false) {
            log(`BATCH STOP: expected ${requiredReady} completed clips and no pending failures; found ready=${mt.ready_video_tile}, failed=${mt.failed_video_tile}, generating=${mt.generating_video_tile}. No prompt submitted.`);
            await browser.disconnect();
            process.exit(2);
        }
    }

    // Keep refusal/rights vocabulary out of ordinary creation requests. The
    // detailed safety instructions are added only to a verified failed-scene
    // review, after Flow has actually returned a refusal.

    // ---- 4. Optional: dump the settings menu -------------------------------
    // The "never ask for confirmation" toggle lives behind this button. We open
    // it only when asked, because it is a real state change.
    if (DO_SETTINGS) {
        if (MANUAL_ADD_COUNT > 0) throw Error('--settings only inspects settings and cannot generate a manual selection. Remove --settings; normal generation saves settings automatically.');
        log('Opening Agent settings menu...');
        await page.evaluate(() => {
            const b = [...document.querySelectorAll('button')]
                .find(x => /^settings$/i.test(x.getAttribute('aria-label') || '')
                        && /agent-action-button/.test((x.className || '').toString()));
            if (b) b.click();
        });
        await wait(2000);
        const menu = await snap('settings-menu-open');
        log(`Overlay panes now: ${menu.overlays.length}`);
        for (const ov of menu.overlays) {
            for (const c of (ov.children || [])) {
                log(`   ${c.tag}.${(c.cls || '').split(' ')[0]} :: ${(c.text || '').replace(/\n/g, ' | ').slice(0, 120)}`);
            }
        }
        log(`Settings snapshot in ${RUN_DIR}. Close the menu, or keep it open for the next step.`);
        await browser.disconnect();
        return;
    }

    // ---- 5. Type the Agent prompt -----------------------------------------
    if (!PROMPT) {
        if (FILE_BODY && FILE_BODY.startsWith('__MISSING__')) {
            console.error(`--file not found: ${FILE_BODY.slice('__MISSING__:'.length)}`);
        } else {
            console.error('No --prompt and no --file given. Nothing to do.');
            console.error('Short prompt : node agent_mode.js --prompt "Create 3 separate clips, one per scene, using @Mia in every scene, up to 8 seconds each" --model "veo3.1 low priority"');
            console.error('Full story   : node agent_mode.js --file story_prompt.txt --model "veo3.1 low priority" --no-submit');
        }
        await browser.disconnect();
        process.exit(1);
    }

    // Settings can replace the composer. Save them before entering any text or
    // attachments, and never reopen the drawer after preparing the batch.
    if(FLOW_CHARACTERS && !/omni/i.test(VIDEO_MODEL || '')) throw Error('Flow Character voice mode requires an Omni Flash video model. Choose it in the GUI. No generation submitted.');
    await applyAgentSettings(page, {
        videoModel: VIDEO_MODEL, resolution: VIDEO_RESOLUTION,
        aspect: typeof flag('--aspect') === 'string' ? flag('--aspect') : 'Flow', log,
    });
    await page.evaluate(installAgentEditor);
    log('Focusing the prompt box...');
    const box = await require('./agent_composer').focusAgentComposer(page, installAgentEditor, {log});

    // ---- 4c. Reference sheets in, BEFORE anything is typed ----------------
    // Must happen first: it types a bare "@" to open the picker, and there is
    // nothing in the box yet to disturb. An Image tile cannot be picked if the
    // sheet was never uploaded to this project.
    if (REFS.length && !FLOW_CHARACTERS) {
        banner('REFERENCE IMAGES');
        log(`${REFS.length} reference image(s) declared.`);
        let ready = 0, missing = 0;
        for (const r of REFS) {
            if (!r.file) {
                missing++;
                log(!UPLOAD_REFS ? `   PROJECT IMAGE  ${r.name}: will verify the existing tile in the picker`
                    : `   MISSING LOCAL FILE  ${r.name}${r.asked ? ' (' + r.asked + ')' : ''}`);
                continue;
            }
            log(`   ${r.name}: ${path.basename(r.file)}`);
            if (!UPLOAD_REFS) { ready++; continue; }

            // Skip the upload when a raw Image tile is already in the project.
            const already = await refImageAlreadyPresent(page, box, r.name);
            if (already) {
                log(`      already an Image tile - not uploading again`);
                ready++;
                continue;
            }

            const okUpload = await uploadRefThroughPicker(page, box, r.file);
            if (okUpload) ready++; else missing++;
        }
        log(`Local sheets/uploaded: ${ready}   Without local files: ${missing}`);
        if (missing && UPLOAD_REFS) {
            log('A missing sheet means the picker can only offer that character as a');
            log('saved Character, which is the kind that drifts. Expect drift for it.');
        }
        if (!UPLOAD_REFS) log('--no-upload-refs: uploads skipped, using tiles already in the project.');
        await wait(1200);
    }

    // ---- 5a. Plain prompt text FIRST --------------------------------------
    // No mention in this string - see the MENTION split at the top of the file.
    log(`Prompt body: ${PROMPT_TEXT.length} characters.`);
    if (USE_PASTE || LONG_PROMPT) {
        if (LONG_PROMPT && !USE_PASTE) log('Long prompt - pasting instead of typing (--paste is implied).');
        // One blob, one shot. Newlines are preserved so story structure reaches
        // the agent. This does NOT fire the "@" autocomplete, which is fine: the
        // mention is typed separately in step 5b, after this.
        const inserted = await require('./agent_composer').pasteAgentPrompt(page, installAgentEditor, SEND_TEXT, {log});
        log(`Pasted. Editor now holds ~${inserted} characters.`);
    } else {
        await require('./agent_composer').focusAgentComposer(page, installAgentEditor, {log});
        // Real keystrokes. Slower, but ProseMirror's input rules see every
        // character, so typing "@Mia" opens the mention picker like a human.
        // Typing is real keystrokes, and Flow's prompt box treats Enter as SEND.
        // Flatten any newline to a space rather than submitting on the first
        // line - the "one paragraph" rule from the playbook. (Long prompts go
        // through the clipboard paste path above, which is already safe.)
        const flat = SEND_TEXT.replace(/\r?\n+/g, ' ');
        if (flat !== SEND_TEXT) log('Flattened newlines to spaces for typing (Enter would submit early).');
        await page.keyboard.type(flat, { delay: 45 });
    }
    await wait(1800);

    s = await snap('prompt-text-typed');
    const got = (s.promptText || '');
    log(`Prompt text now: "${got.slice(0, 110)}${got.length > 110 ? ' ...' : ''}"`);
    const gotLength = s.promptTextLength ?? got.length;
    log(`Editor reports ${gotLength} characters (sent ${SEND_TEXT.length}).`);
    // ProseMirror can quietly swallow parts of a multi-line paste. If the counts
    // diverge badly, stop rather than submit a story the agent never received.
    if (Math.abs(gotLength - SEND_TEXT.length) > Math.max(40, SEND_TEXT.length * 0.05)) {
        log('WARNING: the editor holds a different amount of text than was sent.');
        log('         Multi-line paste may have been mangled. Inspect the snapshot');
        log(`         ${RUN_DIR}\\*_prompt-text-typed.json before trusting this run.`);
    }

    // ---- 5b. The mention(s), LAST -----------------------------------------
    if (MENTIONS.length) {
        log(`${MENTIONS.length} mention(s), typed last: ${MENTIONS.map(m => '@' + m).join(' ')}`);
        if (MENTION_LIST.length !== MENTIONS.length) {
            log(`   the prompt names ${MENTION_LIST.length} "@" references but only ${MENTIONS.length} distinct - each is attached once.`);
        }
        if (MENTIONS.length > 3) {
            log(`WARNING: ${MENTIONS.length} characters is over the Veo 3.1 ceiling of 3`);
            log(`         reference images. Expect the agent to refuse or silently drop one.`);
        }

        for (let mi = 0; mi < MENTIONS.length; mi++) {
            const attachmentStarted=Date.now();
            const name = MENTIONS[mi];
            log(`[${mi + 1}/${MENTIONS.length}] attaching @${name}`);

            // A chip leaves a trailing space, so only the first mention needs one.
            await page.keyboard.type(mi === 0 ? ' @' : '@', { delay: 10 });
            await page.waitForFunction(() => [...document.querySelectorAll('.side-nav-list-item-title')].some(e=>e.getBoundingClientRect().width>0),{timeout:12000,polling:100});
            await snap(`mention${mi + 1}-open`);

            const requiredKind = FLOW_CHARACTERS && /^(Sarah|SAM)$/i.test(name) ? 'character' : 'image';
            if (requiredKind === 'character') {
                await require('./reference_picker_images').selectCategory(page, 'Characters', {log});
            } else {
                await require('./reference_picker_images').selectImages(page, {log});
            }
            await require('./reference_picker_images').focusReferenceSearch(page);
            // Type ONLY the name, so the picker filters on the name and nothing else.
            await page.keyboard.type(name, { delay: 10 });
            await page.waitForFunction((name)=>{
                const key=s=>String(s||'').toLowerCase().replace(/\.[a-z0-9]+$/i,'').replace(/[^a-z0-9]/g,'');
                return [...document.querySelectorAll('.cdk-overlay-pane button.asset-item')].some(e=>e.getBoundingClientRect().width>0&&[...e.querySelectorAll('span,div')].some(n=>key(n.textContent)===key(name)));
            },{timeout:12000,polling:100},name);

            s = await snap(`mention${mi + 1}-filtered`);
            const category = requiredKind === 'character' ? 'Characters' : 'Images';
            if (!await page.evaluate(require('./reference_picker_images').categoryStateSelected, category)) {
                throw Error(`Reference picker left the ${category} category during search. No asset selected.`);
            }
            const pk = await page.evaluate(pickerFn, category);
            fs.writeFileSync(
                path.join(RUN_DIR, `${String(snapN).padStart(2, '0')}_picker${mi + 1}-tree.json`),
                JSON.stringify(pk, null, 2));

            log(`   picker open=${pk.open} panes=${pk.paneCount} clickable=${(pk.clickable || []).length} saysEmpty=${pk.emptyText}`);
            if (mi === 0) {
                for (const c of (pk.clickable || []).slice(0, 20)) {
                    log(`      - ${c.tag} [${(c.cls || '').split(' ')[0]}] "${(c.text || c.aria || '').slice(0, 55)}"`);
                }
            }

            // Which tile? The old rule was "deepest node whose text matches the
            // name", which is blind to the tile's TYPE - and type is the whole
            // story: an Image tile keeps the cast stable, a Character tile does
            // not. chooseMentionTile ranks by type first, depth second.
            const choice = MT.chooseMentionTile(pk.clickable || [], name, {requiredKind});
            if (!requiredKind && choice.kind && choice.kind !== 'image') throw Error(`Reference ${name} matched a ${choice.kind}, not an image. No generation submitted.`);
            if(requiredKind && !choice.inner) throw Error(requiredKind==='character'
                ? `Named Flow Character ${name} was not found in Characters. No generation submitted.`
                : `Reference image ${name} was not found as one exact image asset in Images. Verify its saved title. No generation submitted.`);
            fs.writeFileSync(
                path.join(RUN_DIR, `${String(snapN).padStart(2, '0')}_mention${mi + 1}-choice.json`),
                JSON.stringify(choice, null, 2));
            log('   ' + MT.describeChoice(choice, name));

            const hit = choice.inner;
            if (hit) {
                log(`   selecting exact ${requiredKind} asset button: ${name}`);
                const selected=await page.evaluate(require('./reference_picker_images').clickNamedAsset,name);
                if(!selected)throw Error(`Reference ${name}: one exact visible asset button was not found. No prompt submitted.`);
                await require('./reference_picker_images').confirmSelection(page,{expected:mi+1,log});
                await page.waitForFunction(expected=>{
                    const pm=window.__veoAgentEditor?.();
                    return pm&&pm.querySelectorAll('.mention-chip').length>=expected;
                },{timeout:8000,polling:100},mi+1);
                s = await snap(`mention${mi + 1}-picked`);

                // The snapshot's promptHTML is sliced to 3000 chars from the HEAD,
                // and mention chips are appended at the END - so counting chips in
                // it always reads 0 and proves nothing. Ask the live editor.
                const chipsNow = await page.evaluate(() => {
                    const pm = window.__veoAgentEditor?.();
                    return pm ? pm.querySelectorAll('.mention-chip').length : -1;
                });
                log(`   chips in the editor now: ${chipsNow} (expected ${mi + 1})`);
                log(`   Reference ${name}: attachment check took ${((Date.now()-attachmentStarted)/1000).toFixed(1)}s.`);
                if (chipsNow >= 0 && chipsNow < mi + 1) {
                    if(FLOW_CHARACTERS || MANUAL_ADD_COUNT > 0)throw Error(`Attachment ${name} failed. No generation submitted.`);
                    log('   the click did NOT attach a chip - the mention is missing from the prompt.');
                }
            } else {
                if (MANUAL_ADD_COUNT > 0) throw Error(`Required reference ${name} was not found in this project. No generation submitted.`);
                log(`   NO picker entry matched "${name}" - skipped. Tree saved for inspection.`);
            }
        }

        s = await snap('mentions-final');
        // Ask the live editor, not the snapshot: promptHTML is head-sliced and
        // the chips live at the tail, so a snapshot count is always 0.
        const chips = await page.evaluate(() => {
            const pm = window.__veoAgentEditor?.();
            return pm ? pm.querySelectorAll('.mention-chip').length : -1;
        });
        log(`Mention chips in the prompt: ${chips} (expected ${MENTIONS.length})`);
        if (chips !== MENTIONS.length) throw Error(`Reference count is ${chips}; expected exactly ${MENTIONS.length}. No generation submitted.`);
    } else {
        log('No mention in the prompt - skipping the picker step.');
    }

    // ---- 5c. Voice asset(s) ------------------------------------------------
    // Flow voice ingredients apply to the whole prompt, not individual turns.
    // Dialogue stories clear stale shared voices and use Veo-native speakers.
    if (AUTO_NATIVE_DIALOGUE_VOICES || STORY_AUDIO?.audio_first) {
        banner('NATIVE DIALOGUE VOICES');
        await page.evaluate(require('./agent_voice_chip').agentVoiceChipState, { phase: 'clear' });
        let remaining = 0;
        for (let poll = 0; poll < 20; poll++) {
            remaining = (await page.evaluate(require('./agent_voice_chip').agentVoiceChipState, {})).count;
            if (!remaining) break;
            await wait(250);
        }
        if (remaining) throw Error(`Could not clear ${remaining} shared voice ingredient(s). No batch submitted.`);
        log(STORY_AUDIO?.audio_first ? 'Audio First: all voice ingredients cleared. Generate background ambience/SFX only; no speech or music.' : `No voice asset attached. Veo will generate distinct native voices for: ${DIALOGUE_SPEAKERS.join(', ')}.`);
    }
    if (VOICES.length) {
        banner(`VOICE (${VOICES.join(', ')})`);
        for (const v of VOICES) {
            if (!await attachVoice(page, v)) throw Error(`FLOW_REVIEW_REQUIRED: Required Agent voice ${v} could not be verified. No batch submitted; do not replay this batch automatically.`);
            log(`Agent voice ${v}: attached and verified for this batch.`);
        }
    }

    // Reference chips are deliberately attached before the voice asset. Flow's
    // ingredient picker has changed behavior between UI versions, so audit the
    // complete set again after the voice picker closes; checking refs only
    // before voice selection allowed a silently dropped image to be submitted.
    const finalReferenceCount = await page.evaluate(() => {
        const pm = window.__veoAgentEditor?.();
        return pm ? pm.querySelectorAll('.mention-chip').length : -1;
    });
    log(`Final attachment audit: references=${finalReferenceCount}/${MENTIONS.length}; voice=${VOICES.length ? VOICES.join(', ') : STORY_AUDIO?.audio_first ? 'none (speech-free background requested)' : 'native/no asset'}.`);
    if (finalReferenceCount !== MENTIONS.length) {
        throw Error(`Reference images changed while attaching the voice (${finalReferenceCount}/${MENTIONS.length} remain). No batch submitted; references must be restored before retry.`);
    }
    if (VOICES.length) {
        const {agentVoiceChipState} = require('./agent_voice_chip');
        let voiceAudit = await page.evaluate(agentVoiceChipState, {name:VOICES[0]});
        for (let poll = 0; VOICES.length === 1 && !voiceAudit.verified && poll < 5; poll++) {
            await wait(250);
            voiceAudit = await page.evaluate(agentVoiceChipState, {name:VOICES[0]});
        }
        if (VOICES.length === 1 && !voiceAudit.verified) {
            throw Error(`FLOW_REVIEW_REQUIRED: Voice ${VOICES[0]} is not verified after reference audit (audio chips: ${voiceAudit.count}). No batch submitted.`);
        }
        if (VOICES.length > 1 && voiceAudit.count !== VOICES.length) {
            throw Error(`Voice ingredient count changed during the final attachment audit (${voiceAudit.count}/${VOICES.length}). No batch submitted.`);
        }
    }

    s = await snap('prompt-final');
    log(`Final prompt: "${(s.promptText || '').slice(0, 140)}"`);
    log(`Submit button: ${s.generateBtn.exists ? (s.generateBtn.disabled ? 'STILL DISABLED' : 'READY') : 'NOT FOUND'}`);

    if (NO_SUBMIT) {
        log(`--no-submit: stopping here. Snapshots in ${RUN_DIR}`);
        await browser.disconnect();
        return;
    }

    // ---- 6. Submit ---------------------------------------------------------
    // An open mention picker must be dismissed first, or the click lands on it.
    const stillOpen = await page.evaluate(() => {
        const r = document.querySelector('.cdk-overlay-container');
        return !!(r && r.children.length);
    });
    if (stillOpen) {
        log('Picker still open - pressing Escape so the click reaches Generate.');
        await page.keyboard.press('Escape');
        await wait(800);
    }

    log('Clicking Start generation...');
    // A REAL mouse click at the button's centre - never el.click().
    //
    // el.click() fires a synthetic event with isTrusted:false and Flow's Angular
    // handler ignores it, so the prompt stays in the box while this step reports
    // "Submitted." and the run then watches a conversation that never started.
    // Measured live: el.click() leaves the prompt untouched for the full wait;
    // page.mouse.click() at the same coordinates clears the box within 7s. The
    // picker rows are clicked by coordinate for this same reason.
    const target = await page.evaluate(require('./agent_submission').verifiedSubmissionTarget,
        {text:SEND_TEXT,references:MENTIONS.length});
    if (!target.ok) {
        console.error(`Submit failed: ${target.why}`);
        console.error(`Snapshots in ${RUN_DIR} - check 03_prompt-typed.json (was the prompt accepted?)`);
        await browser.disconnect();
        process.exit(1);
    }
    // Persist uncertainty BEFORE the credit-spending click. Recovery can only
    // replay automatically when this point was never reached.
    const submissionFile = flag('--submission-file', null);
    if (submissionFile) {
        const intent = JSON.parse(fs.readFileSync(submissionFile, 'utf8'));
        intent.status = 'submitting';
        fs.writeFileSync(submissionFile + '.tmp', JSON.stringify(intent));
        fs.renameSync(submissionFile + '.tmp', submissionFile);
    }
    if (missingRecovery) require('./agent_missing_scenes').markSubmitting(missingRecovery,{snapshot:s});
    await page.mouse.click(target.cx, target.cy);
    log('Start generation clicked. Waiting for Flow to schedule video tiles; this does not yet confirm clip generation.');

    // ---- 7. Watch the conversation ----------------------------------------
    // This is where the unknown lives. We poll, snapshot on every visible
    // change, and report approval-looking buttons instead of guessing at them.
    banner(`WATCHING AGENT RESPONSE (${WATCH_SECS}s)`);
    log(AUTO_APPROVE
        ? 'Auto-approve is ON - approval buttons will be clicked automatically.'
        : 'Auto-approve is OFF - if the agent asks for approval, CLICK IT YOURSELF.');
    log('Everything on screen is being recorded, so this run doubles as the probe.');

    const APPROVE = /approve|confirm|proceed|go ahead|looks good|generate|continue|yes\b|create the|start/i;
    const t0 = Date.now();
    let lastTail = '';
    let lastSnap = 0;
    let approvals = 0;
    let sawChat = false;
    let lastTailAt = 0;       // when the agent's text last changed
    let lastNudgeAt = -999;   // when we last sent a nudge
    let nudges = 0;
    const generationTarget = missingRecovery
        ? s.mediaTiles.ready_video_tile + missingRecovery.missing.length
        : EXPECTED_CLIPS;
    const {completionTracker, hasReadyBatch} = require('./agent_batch_completion');
    const completionOptions = {allowExtraReady:!!missingRecovery};
    const completedBatch = completionTracker(generationTarget, completionOptions);
    const submissionState = require('./agent_batch_recovery').submissionWatchdog(
        Number(requiredReady === null ? s.mediaTiles.flow_video_tile : requiredReady));

    while ((Date.now() - t0) / 1000 < WATCH_SECS) {
        await wait(4000);
        let cur = await readProjectSnapshot(page);
        // Between inventory scans the monitor conservatively marks its cached
        // counts incomplete. Verify a ready candidate now so the next poll
        // can confirm completion instead of resetting the stability check.
        if (cur.mediaTiles.project_scan_complete === false &&
                hasReadyBatch(cur.mediaTiles, generationTarget, completionOptions)) {
            cur = await readProjectSnapshot(page, true);
        }
        const elapsed = Math.round((Date.now() - t0) / 1000);
        if (require('./agent_recovery_control').actionableRefusal(cur,submissionCheckpoint)) {
            const full=await readProjectSnapshot(page,true);
            if(await reviewFailedBatch(page,full)){await wait(4000);continue;}
            require('./agent_recovery_control').assertRecoverable(full,submissionCheckpoint);
        }
        if (cur.mediaTiles.failed_video_tile>0 && !cur.mediaTiles.agent_busy
                && cur.mediaTiles.generating_video_tile===0) {
            const settled=await readProjectSnapshot(page,true);
            if(await reviewFailedBatch(page,settled)){await wait(4000);continue;}
        }
        const stalled = submissionState(cur);
        if (stalled) {
            await snap('submission-no-progress');
            await browser.disconnect();
            throw Error(stalled);
        }
        if (completedBatch(cur.mediaTiles)) {
            log(`[${elapsed}s] All ${EXPECTED_CLIPS} clips are completed, with no failed or active generations. Releasing the next batch automatically.`);
            await snap('batch-completed');
            break;
        }

        if (cur.conversationRows.some(row => row.role === 'agent') && !sawChat) {
            sawChat = true;
            log(`[${elapsed}s] Agent response appeared (${cur.conversationRows.length} message rows).`);
            await snap('chat-appeared');
        }

        if (cur.tail !== lastTail) {
            lastTail = cur.tail;
            lastTailAt = elapsed;
            const fresh = cur.tail.split('\n').map(x => x.trim()).filter(Boolean).slice(-4);
            log(`[${elapsed}s] screen changed. Last lines:`);
            for (const line of fresh) log(`        | ${line.slice(0, 130)}`);
        }

        // Periodic full snapshot so long silences still leave a trail.
        if (elapsed - lastSnap >= 30) {
            lastSnap = elapsed;
            await snap(`watch-${elapsed}s`);
            log(`[${elapsed}s] clips: video=${cur.mediaTiles.flow_video_tile} image=${cur.mediaTiles.flow_image_tile}`);
        }

        if(AUTO_APPROVE){
            const projectApproval=await page.evaluate(require('./agent_project_approval').clickProjectApproval);
            if(projectApproval){approvals++;log(`[${elapsed}s] Auto-clicked "${projectApproval}" (approval #${approvals}).`);await wait(1000);continue;}
        }
        // Approval buttons the agent has put on screen.
        const cands = cur.buttons.filter(b =>
            b.aria && APPROVE.test(b.aria) && !b.disabled &&
            !/try again|retry|regenerate/i.test(b.aria + ' ' + b.text) &&
            !/^(Settings|Agent instructions|Start generation|Start new session|New session|Home|Search|Favorite|Expand)$/i.test(b.aria)
        );
        if (cands.length) {
            log(`[${elapsed}s] APPROVAL OPTIONS: ${cands.map(c => `"${c.aria}"`).join(', ')}`);
            if (AUTO_APPROVE) {
                const label = cands[0].aria;
                const done = await page.evaluate((lbl) => {
                    const b = [...document.querySelectorAll('button')]
                        .find(x => x.getAttribute('aria-label') === lbl);
                    if (!b) return false;
                    b.click();
                    return true;
                }, label);
                if (done) {
                    approvals++;
                    log(`[${elapsed}s] Auto-clicked "${label}" (approval #${approvals}).`);
                    await snap(`approved-${approvals}`);
                    await wait(6000);
                }
            } else {
                log('        auto-approve is OFF - click it in the browser window; recording continues.');
                await snap(`approval-offered-${elapsed}s`);
            }
        }

        // Playbook gotcha: the agent sometimes says it is going to generate but
        // never renders an approval card, so nothing ever starts. Nudge it.
        const asking = /going to generate|i will generate|i'll generate|about to generate|shall i|would you like me to|ready to generate|once you confirm|please confirm|let me know/i.test(cur.tail || '');
        const stuckFor = elapsed - lastTailAt;
        if (requiredReady === null && AUTO_APPROVE && !cands.length && asking && stuckFor > 12 && nudges < 4 && (elapsed - lastNudgeAt) > 30) {
            nudges++;
            lastNudgeAt = elapsed;
            if (await nudgeAgent(page)) {
                log(`[${elapsed}s] agent looked stalled - sent "Yes, generate it now" (nudge ${nudges}).`);
                await snap(`nudge-${nudges}`);
                await wait(4000);
            }
        }
    }

    // ---- 7b. Retry failed clips -------------------------------------------
    // Failures are usually transient ("Audio generation failed" is Veo-side).
    // Click the Retry affordances and watch again, a bounded number of rounds,
    // instead of handing back a short film.
    let retried = 0;
    if (RETRY_ROUNDS > 0) {
        banner(`CHECKING CLIPS${EXPECTED_CLIPS > 0 ? ` (expect ${EXPECTED_CLIPS})` : ''} - up to ${RETRY_ROUNDS} retry rounds`);
        retried = await retryFailedMediaOnly(page, snap, 'retry');
        log(`Retry pass done: ${retried} affordance(s) clicked.`);
    }

    // ---- 8. Report ---------------------------------------------------------
    const final = await snap('final');
    banner('AGENT RUN SUMMARY');
    log(`Project      : ${projectId}`);
    log(`Agent Mode   : ${final.agentOn ? 'ON' : 'OFF'}`);
    log(`Clips/images : ready=${final.mediaTiles.ready_video_tile} failed=${final.mediaTiles.failed_video_tile} generating=${final.mediaTiles.generating_video_tile} total-video=${final.mediaTiles.flow_video_tile} image=${final.mediaTiles.flow_image_tile}`);
    log(`Approvals    : ${approvals} auto-clicked`);
    log(`Retries      : ${retried} failed-clip affordance(s) clicked`);
    log(`Conversation : ${sawChat ? 'yes' : 'no chat nodes matched'}`);
    log(`Snapshots    : ${snapN} files in ${RUN_DIR}`);

    // The gate: do not let a partial film be downloaded and joined as if it were
    // whole. Video tiles are the clips (the reference sheets are images).
    let incomplete = false;
    if (EXPECTED_CLIPS > 0) {
        const have = final.mediaTiles.ready_video_tile;
        const failed = final.mediaTiles.failed_video_tile;
        const generating = final.mediaTiles.generating_video_tile;
        incomplete = have !== EXPECTED_CLIPS || failed > 0 || generating > 0 || final.mediaTiles.agent_busy || final.mediaTiles.project_scan_complete === false;
        const state = have > EXPECTED_CLIPS ? 'DUPLICATES' : (incomplete ? 'INCOMPLETE' : 'OK');
        log(`Clips ready  : ${have}/${EXPECTED_CLIPS}, failed=${failed}, generating=${generating}  [${state}]`);
        if (incomplete) {
            log('  Not every clip was produced, so download/join is SKIPPED - a partial');
            log('  film would look broken. Re-run to retry it, or raise --retry-rounds.');
        }
    }
    // Grid counts include retry variants, so a raw count can exceed the story
    // length even though every requested scene is present. When this run is a
    // checkpointed failed-clip recovery, verify source prompts scene-by-scene
    // before deciding whether the batch is complete or later steps may run.
    if (RETRY_FAILED_ONLY && typeof flag('--refs') === 'string'
            && typeof flag('--submission-file') === 'string') {
        try {
            const storyFile=flag('--refs'),submissionFile=flag('--submission-file');
            const story=JSON.parse(fs.readFileSync(storyFile,'utf8'));
            const intent=JSON.parse(fs.readFileSync(submissionFile,'utf8'));
            const recovery=require('./agent_missing_scenes');
            const jobs=recovery.sourceJobs(story,story.scenes.length);
            const inspected=await inspectAgentRecoverySources(
                {browser,page,projectUrl:page.url()},jobs,new Map());
            const mapped=recovery.planMissing(story,intent,inspected);
            if(!mapped.missing.length&&!inspected.generatingSeen){
                incomplete=false;
                log(`Scene-level recovery verification: all ${intent.to} requested scenes have a completed source. Extra retry assets do not trigger a duplicate generation.`);
            }else{
                incomplete=true;
                log(`Scene-level recovery verification still finds missing scenes: ${mapped.missing.join(', ')}.`);
            }
        }catch(error){
            incomplete=true;
            log(`Scene-level recovery verification unavailable; keeping the batch incomplete and blocking later steps: ${error.message}`);
        }
    }
    log('');
    log('Next: tell Claude the run is done. The snapshots show whether the agent');
    log('produced SEPARATE clips (needs ffmpeg concat) or one timeline (needs split).');

    await browser.disconnect();
    if (incomplete) process.exit(2);
})().catch(e => { console.error('AGENT RUN FAILED:', e.message); process.exit(1); });
