function hasReadyBatch(media, expected, {allowExtraReady=false}={}) {
    return expected > 0
        && (allowExtraReady ? media.ready_video_tile >= expected : media.ready_video_tile === expected)
        && media.failed_video_tile === 0 && media.generating_video_tile === 0 && !media.agent_busy;
}

// Require two consecutive complete observations, with no active/error tiles.
// One optimistic snapshot must never release the next group of prompts.
function completionTracker(expected, options) {
    let stable = 0;
    return media => {
        const complete = hasReadyBatch(media, expected, options) && media.project_scan_complete === true;
        stable = complete ? stable + 1 : 0;
        return stable >= 2;
    };
}
module.exports = { completionTracker, hasReadyBatch };
