const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const atomicJson = (file, value) => {
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2));
    fs.renameSync(file + '.tmp', file);
};

function hasVerifiedDownloadSources(storyFile, project, stateFile, state, seconds) {
    try {
        const report = JSON.parse(fs.readFileSync(stateFile + '.duration.json', 'utf8'));
        const receiptFile = require('./agent_source_receipts').fileFor(storyFile, project);
        const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
        if (report.ok !== true || report.sourceVerified !== true || report.project !== project
            || report.storyFile !== path.resolve(storyFile) || report.expectedSeconds !== seconds
            || report.from !== 1 || report.to !== state.total || report.rows?.length !== state.total
            || receipt.project !== state.project || receipt.storyHash !== state.fingerprint
            || receipt.rows?.length !== state.total) return false;
        const assets = new Set(report.rows.map(row => row.assetId));
        return assets.size === state.total && report.rows.every((row, index) =>
            row.scene === index + 1 && typeof row.assetId === 'string' && row.assetId.length > 0
            && Number.isFinite(row.duration) && Math.abs(row.duration - seconds) <= 0.35
            && receipt.rows.some(saved => saved.scene === row.scene && saved.assetId === row.assetId
                && saved.duration === row.duration));
    } catch (_) { return false; }
}

// Build the complete local queue before any request is sent to Flow.
async function prepareAgentBatches(a, storyJson, state, run, log = () => {}) {
    const dir = path.dirname(storyJson);
    const folder = path.join(dir, `agent_batches_${state.project}`);
    fs.mkdirSync(folder, { recursive: true });
    const manifestFile = path.join(folder, 'batches.json');
    let old;
    try { old = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch (_) {}
    const generator = digest(['story_to_agent_prompt.js', 'simple_dialogue_prompt.js',
        'dialogue_shot_plan.js', 'dialogue_speakers.js', 'location_style.js',
        'agent_scene_ids.js', 'audio_first_prompt.js', 'silent_scene_identity.js',
        'narration_delivery.js', 'narration_tones.json', 'geography_scene_direction.js',
        'geography_overlay_contract.js', 'geography_visual_contract.js', 'geography_map_theme.js', 'fast_camera_rhythm.js',
        'external_visual_contract.js', 'map_country_reveal.js', 'map_animation_new_palette.js', 'map_animation_new_scene.js', 'geoglobal_direction.js', 'geotok_camera.js', 'geotok_miniature_direction.js', 'reference_video_preset.js', 'geography_background_prompt.js', 'styles.json', 'genai_styles.json', 'zack_badge_contract.js', 'fern_topic_visuals.js', 'fern_feature_timeline.js']
        .map(name => fs.readFileSync(path.join(__dirname, name), 'utf8')).join('\n'));
    const context = { fingerprint: state.fingerprint, aspect: state.aspect,
        flow_characters: !!a.flow_characters, generator };
    const cacheMatches = old && JSON.stringify(old.context) === JSON.stringify(context);
    const ranges = [];
    // Preserve an interrupted range even when the requested batch size changes.
    for (let from = 1; from <= state.completed; from += state.size) {
        ranges.push({ from, to: Math.min(state.completed, from + state.size - 1) });
    }
    if (state.pending) ranges.push({ ...state.pending });
    let next = state.pending ? state.pending.to + 1 : state.completed + 1;
    // Verify one real render before spending credits on a fresh ten-second
    // batch. Flow Agent acknowledgement is not proof of actual tool duration.
    // An already-submitted pending range is preserved, never split or replayed.
    if(next===1 && !state.pending && Number(a.scene_seconds||a.seconds||JSON.parse(fs.readFileSync(storyJson,'utf8')).scene_seconds||8)===10){
        ranges.push({from:1,to:1});next=2;
    }
    for (let from = next;
        from <= state.total; from += state.size) {
        ranges.push({ from, to: Math.min(state.total, from + state.size - 1) });
    }
    const batches = [];
    log(`Preparing all ${ranges.length} numbered Agent batch files before generation...`);
    for (const [index, range] of ranges.entries()) {
        const { from, to } = range;
        const pending = state.pending && from === state.pending.from && to === state.pending.to;
        const prior = old && old.context && old.context.fingerprint === state.fingerprint
            && Array.isArray(old.batches) && old.batches.find(b => b.from === from && b.to === to);
        const intact = prior && fs.existsSync(prior.prompt)
            && digest(fs.readFileSync(prior.prompt)) === prior.sha256;
        const file = path.join(folder, `batch_${String(index + 1).padStart(3, '0')}_scenes_${String(from).padStart(3, '0')}_${String(to).padStart(3, '0')}.txt`);
        // A pending submission must retain exactly the text originally sent.
        const legacy = pending && (state.pending.prompt || path.join(dir, `agent_batch_${from}_${to}.txt`));
        if (pending && intact) {
            if (prior.prompt !== file) fs.copyFileSync(prior.prompt, file);
        } else if (legacy && fs.existsSync(legacy)) {
            fs.copyFileSync(legacy, file);
        } else if (cacheMatches && intact) {
            if (prior.prompt !== file) fs.copyFileSync(prior.prompt, file);
        } else {
            const temp = file + '.tmp';
            const build = await run('story_to_agent_prompt.js', [storyJson, '--scene-from', String(from),
                '--scene-to', String(to), '--aspect', state.aspect, '--out', temp,
                ...(a.flow_characters ? ['--flow-characters'] : [])], { timeoutMs: 120000 });
            if (build.code !== 0) throw new Error(`Cannot prepare batch ${from}-${to}: ${build.out || ''}${build.err || ''}`);
            if (!fs.existsSync(temp) || !fs.readFileSync(temp, 'utf8').trim()) {
                throw new Error(`Batch ${from}-${to} produced no prompt text.`);
            }
            fs.renameSync(temp, file);
        }
        batches.push({ number: index + 1, from, to, prompt: file,
            sha256: digest(fs.readFileSync(file)) });
    }
    atomicJson(manifestFile, { context, total: state.total, batch_size: state.size, batches });
    log(`All ${batches.length} batch files ready: ${folder}`);
    return batches;
}

// Persist intent BEFORE launching Flow. An interrupted/uncertain submission is
// retried through failed-media controls only, never by replaying its prompt.
async function runAgentBatches(a, storyJson, run, log, reopenBrowser) {
    const requestedSize = a.clip_batch_size === undefined ? 5 : Number(a.clip_batch_size);
    if (!Number.isSafeInteger(requestedSize) || requestedSize < 1) return {ok:false,text:'Prompts per batch must be a positive whole number.'};
    const source = fs.readFileSync(storyJson, 'utf8');
    const story = JSON.parse(source);
    const total = (story.scenes || []).length;
    if (Number(story.total_scenes) > 0 && Number(story.total_scenes) !== total) return { ok: false, text: `Story declares ${story.total_scenes} clips but contains ${total} scenes. Stopped before generation/download/join; repair the incomplete story first.` };
    const aspect = String(a.aspect || story.aspect_ratio || 'Flow').trim();
    const project = String(a.project_url || '').match(/\/project\/([^/?#]+)/);
    if (!project) return { ok: false, text: 'Clip batching requires the Flow project URL. Supply project_url or enable Create new project.' };
    const fingerprint = crypto.createHash('sha256').update(source).digest('hex');
    const dir = path.dirname(storyJson);
    const stateFile = path.join(dir, `agent_batches_${project[1]}.json`);
    let state;
    if (fs.existsSync(stateFile)) {
        try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
        catch (e) { return { ok: false, text: 'Batch checkpoint is unreadable. Stopped to prevent duplicate submissions.' }; }
        if (state.fingerprint !== fingerprint || state.project !== project[1]) {
            return { ok: false, text: 'RECOVERY_REVIEW_REQUIRED: Story changed since this Flow project began. Start a fresh generation with Create new project enabled and the old project URL cleared. The previous project and checkpoint are preserved.' };
        }
    } else {
        state = { project: project[1], project_url: a.project_url, fingerprint, total,
            size: requestedSize, completed: 0, pending: null, aspect };
    }
    // Keep an interrupted batch intact; subsequent batches use the new size.
    state.size = Number(a.scene_seconds||a.seconds||story.scene_seconds||8)===10 ? Math.max(1,total) : requestedSize;
    log(`Agent prompts per batch: ${state.size}.`);
    if(state.pending)log(`Preserving pending scenes ${state.pending.from}-${state.pending.to}; subsequent batches use ${state.size}.`);
    const save = () => {
        fs.writeFileSync(stateFile + '.tmp', JSON.stringify(state, null, 2));
        fs.renameSync(stateFile + '.tmp', stateFile);
    };
    const output = [];
    const verifyDuration = async (from,to) => {
        const seconds = Number(a.scene_seconds||a.seconds||story.scene_seconds||8);
        log(`Checking actual Flow clip durations for scenes ${from}-${to} before advancing the checkpoint...`);
        const auditArgs=['--story',storyJson,'--project',a.project_url,
            '--from',String(from),'--to',String(to),'--seconds',String(a.scene_seconds||a.seconds||story.scene_seconds||8),
            '--cdp',String(a.cdp||9222),'--out',stateFile+'.duration.json'];
        let audit=await run('agent_duration_check.js',auditArgs,{timeoutMs:240000});
        let detail=audit.err||audit.out||'No verified duration result.';
        if (audit.code !== 0 && reopenBrowser && /Failed to fetch browser webSocket URL|ECONNREFUSED/i.test(detail)) {
            log('Flow browser disconnected during duration verification. Reconnecting and retrying the audit only; no clip prompts are replayed.');
            try {
                if (await reopenBrowser()) {
                    audit = await run('agent_duration_check.js', auditArgs, {timeoutMs:240000});
                    detail = audit.err || audit.out || 'No verified duration result.';
                }
            } catch (error) {
                detail = 'Could not reopen the assigned Flow browser: ' + error.message;
            }
        }
        // Missing preview metadata is transient, never proof of a short clip.
        // Reopen a fresh audit page once; do not replay generation or relax identity.
        if(audit.code!==0 && /CLIP_DURATION_UNVERIFIED:/.test(detail)
            && !/CLIP_DURATION_MISMATCH|SCENE_NAMING_FAILED|SCENE_ASSET_AMBIGUITY/.test(detail)){
            log('Preview metadata was unavailable. Rechecking only durations once in a fresh audit tab; completed clips are preserved and no generation is submitted.');
            audit=await run('agent_duration_check.js',auditArgs,{timeoutMs:240000});
            detail=audit.err||audit.out||'No verified duration result.';
        }
        // A grid that failed to mount gives no new duration evidence. Only a
        // completed download continuation may reuse the last full verified audit.
        if (a._resume_download && audit.code === 2 && /^Waiting for selector `flow-video-tile` failed\.?$/i.test(detail.trim())
            && from === 1 && to === total && state.total === total && state.completed === total
            && !state.pending && state.durationVerifiedThrough === total && state.durationExpectedSeconds === seconds
            && hasVerifiedDownloadSources(storyJson, a.project_url, stateFile, state, seconds)) {
            log('Flow grid did not mount for the repeated audit. Reusing verified durations and source receipts for the completed batch; download checks still apply.');
            return null;
        }
        state.durationReviewRequired=audit.code!==0;
        state.durationExpectedSeconds=seconds;
        if(audit.code===0)state.durationVerifiedThrough=to;
        save();
        const phase=/SCENE_NAMING_FAILED/.test(detail)?'Scene title verification failed; completed clips were not regenerated.':'Actual clip duration verification failed.';
        return audit.code===0?null:`RECOVERY_REVIEW_REQUIRED: ${phase} ${detail}`;
    };
    if (!total) return { ok: false, text: 'Story has no scenes.' };
    // A completed Agent worker and a verified duration are separate checkpoints.
    // Resume the read-only audit if the previous run stopped between them.
    if (state.pending?.auditThrough !== undefined) {
        const {from, to, auditThrough} = state.pending;
        if (!Number.isInteger(auditThrough) || from !== state.completed + 1
                || auditThrough < to || auditThrough > total) {
            return {ok:false, storyJson, text:'RECOVERY_REVIEW_REQUIRED: Invalid pending duration checkpoint.'};
        }
        log(`Resuming duration audit for scenes ${from}-${auditThrough} without restarting the Agent worker.`);
        const error = await verifyDuration(from, auditThrough);
        if (error) return {ok:false, storyJson, text:error};
        state.completed = auditThrough;
        state.pending = null;
        save();
    } else if(state.completed>0){
        const error=await verifyDuration(1,Math.min(state.completed,total));
        if(error)return {ok:false,storyJson,text:error};
    }
    // Do not rebuild a finished project's queue or submit any prompts again.
    if (state.completed >= total) return { ok: true, storyJson, text: `All ${total} clips were previously completed in this project; nothing resubmitted.` };
    if(story.audio_first&&story.multilingual?.enabled){
        log('Multilingual audio preflight: every selected voice must fit before any new Flow submission.');
        const checked=await run('multilingual_preflight.js',[storyJson],{timeoutMs:1800000});
        if(checked.code!==0)return {ok:false,storyJson,text:checked.out||checked.err||'Multilingual audio preflight failed; no new video submitted.'};
    }
    state.aspect = aspect;
    let batches;
    try { batches = await prepareAgentBatches(a, storyJson, state, run, log); }
    catch (e) { return { ok: false, storyJson, text: `Batch preparation failed before generation: ${e.message}` }; }
    while (state.completed < total) {
        const submissionFile = stateFile + '.submission.json';
        let previousSubmission;
        try { previousSubmission = JSON.parse(fs.readFileSync(submissionFile, 'utf8')); } catch (_) {}
        const pendingNeverSubmitted = state.pending && previousSubmission
            && previousSubmission.fingerprint === fingerprint
            && previousSubmission.from === state.pending.from && previousSubmission.to === state.pending.to
            && previousSubmission.status === 'preparing';
        const recovering = !!state.pending && !pendingNeverSubmitted;
        const from = state.pending ? state.pending.from : state.completed + 1;
        const batch = batches.find(b => b.from === from && (!state.pending || b.to===state.pending.to));
        const to = batch?.to ?? (state.pending ? state.pending.to : Math.min(total, state.completed + state.size));
        if (!batch || !fs.existsSync(batch.prompt) || digest(fs.readFileSync(batch.prompt)) !== batch.sha256) {
            return { ok: false, storyJson, text: `Saved batch ${from}-${to} is missing or changed. Stopped before submitting it; rerun to prepare the queue again.` };
        }
        const prompt = batch.prompt;
        if(from===1 && to===1 && total>1 && Number(a.scene_seconds||a.seconds||story.scene_seconds||8)===10){
            log('10-second duration preflight: generating scene 1 only. Remaining scenes wait for actual output-duration verification; a text promise is not completion.');
        }
        if (!recovering) {
            state.pending = { from, to, prompt };
            save();
        }
        log(`Agent clip batch ${from}-${to}/${total}: ${recovering ? 'checking/retrying failed tiles only' : 'submitting this batch only'}`);
        const prepareSubmission = () => {
            fs.writeFileSync(submissionFile + '.tmp', JSON.stringify({ fingerprint, from, to, status: 'preparing' }));
            fs.renameSync(submissionFile + '.tmp', submissionFile);
        };
        if (!recovering) prepareSubmission();
        const singleArgs = { ...a, _submission_file: submissionFile, _single_batch: true, _prompt_file: prompt,
            aspect,
            watch: Math.max(900, Number(a.watch) || 0),
            _duration_verified: state.durationVerifiedThrough >= 1 && !state.durationReviewRequired,
            _expected: to, _required_ready: state.completed, _retry_only: recovering,
            no_upload_refs: a.no_upload_refs || state.completed > 0 };
        let result = await run(singleArgs);
        if (recovering && result.retrySubmission === true) {
            if(result.deletedDurationPreflight){
                if(from!==1||to!==1||state.completed!==0||!state.durationReviewRequired)throw Error('RECOVERY_REVIEW_REQUIRED: Deleted duration-test retry range changed. Nothing resubmitted.');
                require('./agent_deleted_preflight').archiveAttempts(submissionFile);
                log('Deleted first duration-test clip confirmed absent. Generating Scene 1 only again in this same project; the remaining scenes stay blocked until its actual duration passes.');
            }else log(`Batch ${from}-${to}: Flow rejected the Agent request before creating media. Resending only this batch.`);
            prepareSubmission();
            result = await run({ ...singleArgs, _retry_only: false });
        }
        output.push(result.text);
        if (!result.ok) {
            output.push(`Batch ${from}-${to} paused. No later scenes submitted. Checkpoint: ${stateFile}\nResume using this SAME project URL and story. Conversation-level Try again repeats the batch; use failed-clip retry only. If no individual retry exists, automatic recovery stops safely.`);
            return { ok: false, storyJson, text: output.join('\n\n') };
        }
        const reconciled = Number(result.reconciledTo);
        const completedThrough=Number.isInteger(reconciled) && reconciled >= to && reconciled <= total ? reconciled : to;
        // Scene 1 keeps its existing deleted-preflight recovery path.
        if (!(from === 1 && to === 1)) {
            state.pending.auditThrough = completedThrough;
            save();
        }
        const durationError=await verifyDuration(from,completedThrough);
        if(durationError)return {ok:false,storyJson,text:durationError};
        state.completed = completedThrough;
        if (state.completed > to) log(`Checkpoint synchronized with verified Flow batches: scenes 1-${state.completed} complete. No prompts replayed.`);
        state.pending = null;
        save();
        if (state.completed < total) log(`Batch ${from}-${to} completed. Automatically sending scenes ${state.completed + 1}-${Math.min(total, state.completed + state.size)} next.`);
    }
    return { ok: true, storyJson, text: output.join('\n\n') || `All ${total} clips were previously completed in this project; nothing resubmitted.` };
}

module.exports = { runAgentBatches, prepareAgentBatches };
