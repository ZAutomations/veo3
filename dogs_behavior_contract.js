'use strict';

function forScene(story, scene) {
 if(story.preset_id!=='dogs-behavior-3d')return '';
 const opening=scene===story.scenes[0];
 const realistic=opening&&(scene.shots||[]).some(shot=>/^REALISTIC OPENING:/i.test(shot.visual||''));
 const direction='DOGS BEHAVIOR CAMERA PRIORITY: At 8 or 10 seconds use three to four distinct narration-matched framing beats per clip (four at 10s by default). At 4 or 6 seconds use two to three readable beats. Specify the departure, visible camera path, arrival angle and new action for every transition. Move quickly with a controlled pan, directional swipe, short orbit or optical drill-in, settle on the relevant detail and hold it long enough to read. Keep one continuous in-camera take with no hard cuts, dissolves or object morphs. For flashbacks or changes of location, pan to an inset or reflection and travel back along the same visual anchor. Keep the dog, environment and narration pace consistent. DOGS BEHAVIOR: Match authentic canine posture and movement to the authored behavior. Keep the featured dog consistent within the episode. Use Zack-style 3D action, explanatory clue, and visible result. Use a localized cutaway only for a supported internal mechanism. Dogs never speak or lip-sync.';
 if(!opening)return direction;
 return direction+' '+(realistic
  ?'OPENING ONLY: The explicitly timed REALISTIC OPENING shot overrides the 3D render and reference-style restrictions for that shot only. Preserve the same breed, markings, pose, prop and eye line, then use a continuous foreground wipe into the authored 3D continuation. Keep narrator continuity across the cut.'
  :'OPENING: Keep the same stylized 3D rendering throughout. Use candid phone-style framing to make the first dog reaction instantly readable. Keep the trigger and response together before revealing the explanation.');
}
module.exports={forScene};
