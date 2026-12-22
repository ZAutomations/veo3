'use strict';
const DIRECTION='FAST DETAIL-REVEAL CAMERA RHYTHM: For moving-camera explanatory/story beats, use a short 0.20–0.40-second snap zoom/dolly-in to the named detail, settle and hold it clearly while that phrase is explained, then a 0.20–0.40-second rapid pull-back or motivated 0.30–0.50-second whip-pan to the next specified subject. Allocate travel INSIDE the existing shot window; do not drift slowly through the whole beat. Keep targets and paths concrete, preserve readable labels, accurate geography, anatomy and physical processes, and allow enough destination hold to understand the explanation. For maps, retain regional context, route progress and visible place labels; no arbitrary globe spins. For Fern, preserve documentary restraint and factual clarity; no frantic shaking or irrelevant dramatic moves. Move the camera quickly, not the subject process or narration. Override older gentle/slow CAMERA travel wording only when the preset allows active reframing; preserve actual scene actions, order, timings, natural slow processes, full clip duration and audio pace. No hard internal cuts, morphing, teleportation or constant zoom oscillation. Omit a redundant zoom-out if it would obscure the explanation. An explicitly locked/static camera, calm/sleep/lofi atmosphere or portrait/dialogue framing contract takes priority: do not force these moves into it. These are within-clip moves, independent of post-join transition switches.';
function forPreset(p={}){
 const camera=String(p.camera||'');
 if(p.single_speaker_advice||p.narration_scope==='dialogue'||/lofi|fall-asleep/.test(p.id||'')||/locked|static camera|fixed camera|peaceful framing|relaxed framing|no (?:further )?(?:zoom|pan)/i.test(camera))return '';
 return DIRECTION;
}
const DETAIL_PRESETS=new Set(['fern-documentary','3d-zack-style','intimacy-health-3d','cats-behavior-3d','dogs-behavior-3d','geography-map','map-animation-new']);
const MAP_CAMERA='TIMED MAP CAMERA:';
function mapShot(shot,index,total){
 const start=Number(shot.start_seconds),end=Number(shot.end_seconds);
 const original=String(shot.visual||'').split(MAP_CAMERA)[0].trim();
 const visual=original.replace(/^Start in an oblique regional relief view and push toward the feature\.\s*/i,'')
  .replace(/^Pan continuously from the previous feature toward the next relief detail\.\s*/i,'');
 if(!Number.isFinite(start)||!Number.isFinite(end)||end-start<1.25||
    /\b(?:same target|same framing|same composition|locked (?:camera|shot))\b/i.test(visual))return visual;
 const at=n=>Number(n.toFixed(2))+'s';
 const arrival=start+.15,land=arrival+(index===0?.30:.20);
 const pullback=index<total-1;
 const holdEnd=pullback?end-.20:end;
 const approach=index===0?'start far above the region, with the named target occupying only about 10–15% of frame width':'visible horizontal RIGHT SWIPE across the same terrain, with the next scene entering from the right edge and the current scene exiting left; land on a distinct composition at the next map anchor';
 return visual+' '+MAP_CAMERA+' '+at(start)+'–'+at(arrival)+' '+approach+
  '; '+at(arrival)+'–'+at(land)+' deep SNAP IN onto the physical feature'+
  (index===0?' with a fast descent into low-oblique atlas framing; make that feature fill roughly 55–70% of frame width':' until the new physical detail is large and clear')+
  ' with an eased stop and one recognizable geographic anchor; '+at(land)+'–'+at(holdEnd)+' HOLD scale on the actual narrated action and its result; place any badge off the action'+
  (pullback?'; '+at(holdEnd)+'–'+at(end)+' SNAP OUT slightly to a medium map view before the separate horizontal swipe.':'. Finish on the visible consequence.')+
  (index===0?' Keep one continuous terrain surface through the descent, pullback and swipe.':'')+
  ' OPTIONAL ANGLE REVEAL: If the named terrain, structure or miniature action needs depth or an obscured side revealed, use either a subtle 8–12° tilt or a short 10–20° partial orbit around the same anchor after landing. Fit it into the early hold at constant scale, then settle before the visible result. Keep flat maps and labels steady. Use the separate horizontal swipe for a new scene.';
}
function detailBeat(story){
 if(!DETAIL_PRESETS.has(story.preset_id))return '';
 if(story.preset_id==='geography-map')return 'FEATURE REVEAL — SNAP IN / HOLD / SNAP OUT: Follow the explicit timed Shot directions. Start high above the region and descend rapidly into a deep physical close-up. Hold through the narrated action, pull back slightly, and reveal each distinct next target from the right edge with a horizontal RIGHT SWIPE. Each swipe lands on a different composition before its own snap-in. Keep the same framing only when the supplied action continues on the same target. Preserve orientation, labels and clip timing. Use smooth easing at each landing.';
 const readableHold=['geography-map','fern-documentary'].includes(story.preset_id);
 const hold=readableHold?'2.0–2.8s, with the same target large and centred throughout; no early zoom-out, pan, orbit or scale drift':'0.7–1.2s';
 return `FEATURE REVEAL — SNAP IN / HOLD / SNAP OUT: Pick the clearest named detail that this clip explains. Start with enough wider context to recognize the subject. At the supplied detail beat, take 0.20–0.35s to snap in so the exact feature appears roughly twice as large, then stop camera travel and hold the readable close-up for about ${hold} while the action continues. As the explanation beat ends, snap back out in 0.20–0.35s to reveal the surrounding subject. If the next shot changes subject, pull back first and continue directly into its in-camera pan or occlusion. Fit all three phases inside the existing timed shots; ${readableHold?'never shorten the required readable hold to fit a tight beat':'the hold may be shorter in a tight beat'}. Use this once on the main feature reveal when present. This instruction takes priority over generic slow pushes and boundary pans for the same feature. Preserve supplied targets, action, aspect and runtime; no shake, hard cut, freeze frame or extra shot.${readableHold?' Select a supplied shot with at least 2.8s for the complete cycle. If none fits, keep a readable view instead of shortening the hold into a blink.':''}`;
}
module.exports={DIRECTION,forPreset,detailBeat,mapShot};
