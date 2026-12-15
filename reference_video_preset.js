'use strict';
const applies=p=>p?.derived_video_preset===true;
const engineering=p=>p.id==='reference-youbuildit-3d-animation';
const satellite=p=>['reference-geoglobal-tales','reference-made-in-country-map'].includes(p.id);
const paceFor=(p,seconds)=>satellite(p)&&seconds===8?{min:22,max:24,hard:24}:engineering(p)&&seconds===10?{min:28,max:30,hard:30}:require('./narration_pace').targets(seconds);
function validate(source,p){
 if(![4,6,8,10].includes(source.seconds))throw Error('Reference-derived presets support 4, 6, 8 or 10 seconds per clip.');
 const funny=p.id==='reference-funny-dogs';
 if(funny&&source.seconds!==10)throw Error('Funny Dogs requires exactly 10 seconds per clip.');
 const names=new Set(p.reference_cast.map(c=>c.name));
 if(funny)for(const name of ['Vet','Guest'])names.add(name);
 const dialogueByClip=new Map();
 for(const c of source.clips){
  if(funny)for(const turn of c.dialogue){
   const key=turn.line.toLowerCase().replace(/[’']/g,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
   const first=dialogueByClip.get(key);
   if(key&&first!==undefined&&first!==c.number)throw Error(`Clip ${c.number}: dialogue repeats Clip ${first}: "${turn.line}". Give each Funny Dogs clip its own lines.`);
   if(key)dialogueByClip.set(key,c.number);
  }
  if(funny&&(c.dialogue.length<2||c.dialogue.length>3||c.dialogue.some(t=>t.speaker==='Dog')))throw Error(`Clip ${c.number}: Funny Dogs requires 2 or 3 human dialogue turns. Dog reacts without speaking.`);
  if(p.ready_script_mode==='dialogue'){if(!c.dialogue.length||c.narration)throw Error(`Clip ${c.number}: use labelled character dialogue only.`);for(const t of c.dialogue)if(!names.has(t.speaker))throw Error(`Unknown speaker ${t.speaker}.`);}
  else if(c.dialogue.length||p.ready_script_mode==='narrated_visual'&&!c.narration||p.ready_script_mode==='silent_visual'&&c.narration)throw Error(`Clip ${c.number}: speech fields do not match this preset.`);
  if(engineering(p)&&(c.shots.length<2||c.shots.length>3))throw Error(`Clip ${c.number}: You Build It requires two or three timed shots.`);
  if(source.seconds===10&&c.narration){const pace=paceFor(p,10),count=require('./narration_pace').countWords(c.narration);if(count<pace.min||count>pace.max)throw Error(`Clip ${c.number}: a 10-second narrated clip must contain ${pace.min}–${pace.max} words inclusive; got ${count}.`);}
  if(!c.sound||!c.start_state||!c.end_state)throw Error(`Clip ${c.number}: supply Audio:, Start state: and End state:.`);
  if(!c.shots.length||c.shots.length>4)throw Error(`Clip ${c.number}: supply one to four timed shots.`);
  let end=0;for(const s of c.shots){if(s.start_seconds!==end||s.end_seconds<=end||s.end_seconds>source.seconds)throw Error(`Clip ${c.number}: shot timings must cover 0–${source.seconds} without gaps or overlaps.`);end=s.end_seconds;}if(end!==source.seconds)throw Error(`Clip ${c.number}: shots must end at ${source.seconds} seconds.`);
 }
}
function scene(story,index,options={}){
 const seconds=Number(options.seconds||story.scene_seconds||8);
 const source=story.scenes[index],p=story.reference_preset;
 const s=p.id==='reference-geotok-3d-map-animation'?{...source,...source.geotok_visual_plan}:source;
 if(p.id==='reference-geotok-3d-map-animation'){
  return [
   `One standalone ${seconds}s GEOTOK satellite-terrain animation, ${options.aspect||story.aspect_ratio}.`,
   'Full-bleed vivid satellite relief with deep electric cobalt seas, bright turquoise coastal shallows, rich emerald and jade vegetation, warm amber and ochre dry terrain, and crisp ivory snow with cool blue shadows. Maintain recognizable real geography and readable relief. Keep this terrain palette consistent across wide views, rapid zooms, local holds and pullbacks, even away from highlighted targets. Use the terrain reference for relief and geography; apply this palette even when the reference is muted. Animate the camera independently.',
   index===0?"Start the opening zoom from much farther away and zoom in faster toward the featured area.":'Move between geographic scales on a change of focus. During a camera hold, animate the visible change in the supplied shot.',
   require('./geotok_camera'),
   require('./geography_background_prompt').cameraPlan(s,seconds)?.text||'',
   require('./geotok_miniature_direction'),
   'On a zoom, all terrain and landmarks expand together. A floating magnifier or enlarging graphic cannot perform this camera move.',
   'START: '+s.start_state,
   ...s.shots.map((shot,i)=>`SHOT ${i+1} (${shot.start_seconds}-${shot.end_seconds}s): ${shot.visual}`),
   'GRAPHICS: '+(s.effect||'Follow the timed shot actions.'),
   'END: '+s.end_state,
   'Offscreen narration, read exactly once: '+JSON.stringify(s.script_line),
   'SOUND: '+(s.sound_context||p.sound_style),
   story.place?.name?'Terrain reference: @'+story.place.name:''
  ].filter(Boolean).join('\n');
 }
 if(satellite(p)){
  return [
   `Generate one ${seconds}-second ${options.aspect||story.aspect_ratio} satellite map video for scene ${index+1} only.`,
   'SPEAK THIS ONCE, FROM THE START: '+JSON.stringify(s.script_line),
   'Use the selected native voice for timbre only. Never speak any instruction, demo, greeting, or other scene narration.',
   'LOOK: Dimensional satellite terrain, accurate geography, crisp readable map. Use the named location reference for terrain continuity, not for a fixed camera framing.',
   require('./geoglobal_direction').visual,
   require('./geography_background_prompt').cameraPlan(s,seconds)?.text||'',
   require('./geoglobal_direction').effects,
   'CAMERA: Execute the scale changes below. A snap is a fast, clearly visible change of framing, then a complete stop. Cut to the described new scale when specified. During the hold, animate the named map layer instead of drifting.',
   ...s.shots.map(h=>`${h.start_seconds}–${h.end_seconds}s: ${h.visual}`),
   s.effect?'GRAPHICS: '+s.effect:'',
   "NEON HIGHLIGHT RULE: When a border, contour or circle highlights a map region, object, person or detail, animate one moderately bold neon stroke around that subject. Trace the stroke quickly, then keep cyan, magenta and gold highlights continuously circulating along its fixed path until it clears. Choose a contrasting color and keep faces, labels and key features readable. Use dashed strokes for disputed borders.",
   "COUNTRY FLAG FILL LOCK: At the first focal country highlight or circle, mask the country’s accurate full flag design inside its true geographic outline. The flag colors replace the green satellite colors inside the mask; retain only faint terrain texture beneath them. Keep the flag upright, identifiable, and clipped to that territory. Maintain the fill through each zoom and hold while the country is the focus. Leave neighboring terrain natural. Switzerland: deep red with centered white cross. Canada: red side panels, white center and red maple leaf. Keep animated neon trim separate from the fill; never recolor the flag itself. Do not fill disputed territory as uncontested.",
   'On the full-country reveal, trace the moderately bold continuously circulating multicolor neon outer line and anchor the correct flag at the country label. Use dashed lines for disputed or uncertain borders. Keep the coast and key comparison readable.',
   "GRAPHIC AUDIO SYNC: Each icon, sign, flag or badge gets one clearly audible dry pop exactly on its first visible frame, beneath the narration. Any authored numeric or date callout starts blank and types left to right one character at a time, with an audible key tick for each character. Hold the completed text briefly for reading, then clear it. Never pop in a fully written title. Leave steady map labels alone once they have typed in.",
   'SFX: '+s.sound_context,
   'FINAL FRAME: '+s.end_state
  ].filter(Boolean).join('\n\n')+'\n';
 }

 const wolfConversation=story.preset_id==='reference-wolf-dark-secrets-fable-dialogue';
 const babyGhostConversation=story.preset_id==='reference-babyandghost-relationship';
 const phase=wolfConversation?(story.scenes.length>=8?(index<4?'OPENING CONVERSATION (clips 1–4): Companion shares the problem; Wolf listens and asks/reflects briefly.':index<6?'COUNSEL (clips 5–6): Wolf gives Companion focused, practical advice.':'AUDIENCE ADVICE (final 2 clips): Wolf looks into camera and tells viewers how to avoid this situation and what to do if already facing it.'):(index>=story.scenes.length-2?'AUDIENCE ADVICE (final 2 clips): Wolf looks into camera and gives practical prevention and recovery advice.':index<Math.max(1,story.scenes.length-4)?'OPENING CONVERSATION: Companion shares the problem; Wolf listens and reflects.':'COUNSEL: Wolf gives Companion practical advice.')):'';
 const topicRule=wolfConversation
  ? `TOPIC: ${story.title}. ${phase} Keep this scene in the same calm setting. Show no literal event, clue, prop, task, confrontation or physical reenactment of the topic.`
  : babyGhostConversation
   ? `TOPIC: ${story.title}. This preset tells the story only through a quiet Child-and-Guardian conversation. The Child asks or reflects; the Guardian answers gently and helps the Child understand. No plot action, tasks, symbolic props, physical reenactment, travel, or environmental event. The spoken lines carry the meaning.`
  : `TOPIC: ${story.title}. Every shot must depict this topic's concrete event, objects and context.`;
 const continuityRule=wolfConversation
  ? 'Maintain the two character identities, wardrobe and one calm setting. For the final two clips, Wolf faces the camera for direct audience advice; otherwise use natural conversation framing. Do not add topic-related props or physical tasks. References are design guides, not visible sheets. No subtitles, logos, watermark or text.'
  : babyGhostConversation
   ? 'CONVERSATION-ONLY LOCK: Child and Guardian remain seated on the same bench, in the same positions and location. No props, object handling, gestures, physical activity, walking, touching, plot business, or changing weather/light. Use only restrained listening expressions and mouth movement for the named speaker. Cut between a steady two-shot and static speaker/listener close-ups; no camera travel or decorative particles. Keep identities, wardrobe and spatial direction unchanged. No narration, subtitles, logos or watermark.'
  : 'Maintain reference identities, wardrobe, props and spatial direction. References are design guides, not visible sheets. No added subtitles, logos, watermark or text unless explicitly required.';
 const wolfVoices={Wolf:'low adult male baritone; dark warm chest resonance, smooth clear edges, rounded vowels, deliberate measured cadence',Companion:'adult male mid-tenor in a noticeably higher register; lighter forward resonance, gentle breath texture, softer rounded vowels, slightly quicker tentative cadence'};
 const babyGhostVoices={Child:'soft, gentle youthful higher-register voice, calm curious delivery',Guardian:'calm low adult masculine voice, warm steady delivery, reassuring measured cadence'};
 const speech=p.ready_script_mode==='dialogue'?(wolfConversation
  ? 'VOICE IDENTITY LOCK: Wolf always uses only his low baritone voice signature. Companion always uses only his higher mid-tenor voice signature. Keep the two voices clearly distinct and stable. Do not use one averaged voice for both. Only the named speaker speaks; the other character stays silent with mouth closed. Leave a brief natural gap between turns.\n'+s.dialogue.map(t=>`${t.speaker} (${wolfVoices[t.speaker]||'own distinct stable character voice'}): "${t.line}"`).join('\n')
  : babyGhostConversation
   ? 'VOICE IDENTITY LOCK: Child always uses a soft youthful higher-register voice. Guardian always uses a calm, warm low adult voice. Keep each character on the same voice in every clip; never exchange, blend, or reassign them. Only the named speaker speaks; the listener keeps their mouth closed. No narrator or additional speech.\n'+s.dialogue.map(t=>`${t.speaker} (${babyGhostVoices[t.speaker]||'consistent assigned character voice'}): "${t.line}"`).join('\n')
  : 'Only the named speaker delivers each complete turn. Other mouths remain closed. Leave a brief natural gap between speakers.\n'+s.dialogue.map(t=>t.speaker+': "'+t.line+'"').join('\n')):p.ready_script_mode==='narrated_visual'?'Offscreen narration, read exactly: "'+s.script_line+'". Onscreen characters are silent; no lip-sync.':'No spoken words, narrator, dialogue, singing or lip-sync. Natural nonverbal vocalizations only when specified.';
 return [`Generate ONE standalone ${seconds}-second clip, scene ${index+1}. Internal shots are not extra clips. Aspect ${options.aspect||story.aspect_ratio}.`,
 topicRule,
 ...(engineering(p)?['VISUAL LOCK: Render a stylized mechanical 3D cutaway in a fixed orthographic side elevation. Use crisp section planes, matte materials and restrained shading, with depth sufficient to read the working parts. Avoid glossy cinematic lighting and preserve assembly orientation. Place authored signs, badges and callouts on the matching component and sync them to narration.',require('./you_build_it_direction').visual,require('./you_build_it_direction').audio]:[]),
 ...(satellite(p)?['VISUAL LOCK: Original dimensional satellite terrain and accurate cartographic boundaries at the region scale. No flat vector world map, default flag mascots, parchment or engineering cutaway. Begin with recognizable geography, move quickly to the named feature, hold while the anchored graphic is readable, then cut or pull back only when needed.']:[]),
 'STYLE: '+p.style,'DIRECTION: '+p.direction,'CAMERA: '+p.camera,'STYLE DNA: '+JSON.stringify(Object.fromEntries(Object.entries(p.analysis_dna||{}).filter(([key])=>key!=='delivery_rules'))),
 ...(p.analysis_dna?.delivery_rules||[]).map(rule=>'When '+rule.when+': '+rule.instruction),
 ...(p.id==='reference-funny-dogs'?["COMPILATION VARIETY LOCK: Share only the umbrella topic. Treat each clip as a standalone sketch. Give every clip its own location, situation, dog breed or silhouette, adult owner identity and voice, trigger or key prop, three original dialogue cues, three distinct dog reactions in order, and a different visible punchline. Before writing, plan all clips side by side using those fields. Then compare every pair across the full story, including nonadjacent clips. If two clips still tell the same joke after removing the breed, prop names and dialogue wording, replace the setup, reaction sequence and payoff with a different comic mechanism. For a bath-time compilation, a toy substitute, a towel roll, a splash, and hiding in plain sight are distinct mechanisms. Use each mechanism at most once. Use the clip-local owner voice for all of its lines and its laugh. Do not attach a shared owner or dog identity image. During generation, use only the current scene's setup, dialogue, reaction order and payoff. DOG REACTION AND PAYOFF LOCK: Before writing dialogue, plan each clip around a different visible dog-driven reversal. Write the normal outcome the human expects, the ordinary cue that the dog can see or hear, the dog's first readable response, the one physical choice that overturns that expectation, and the resulting visual gag. Each dog's response must be physically plausible for that animal and situation; the dog does not understand medical explanations or perform like an actor. A glance, sitting down, leaning, an isolated bark, or simply walking away is a setup beat unless it produces a specific surprising change the camera can show. Use this silent-view test in planning: with dialogue, graphics and laughter removed, the physical setup and unexpected outcome are still recognizable. Give the dog space and time to complete its reaction. Establish hands, props, feet and exit path before the action. Let a human line finish before its responding action starts, and let the action land before a reply to it. Hold on the visible result, then let the owner laugh naturally. A circle or arrow can point to the funniest beat after it becomes readable; the graphic and laugh must never supply the joke. Audit every pair of clips before delivery. If their expected outcome, dog move, or resulting payoff is essentially the same, rewrite the whole clip. Reject interchangeable cue-and-bark scripts, bait-and-retreat loops, repeated prop swaps, filler reactions and weak gags that rely on dialogue to explain what is funny. Revise weak clips internally before exporting the ready script. Keep the approved duration and parser fields. ACTION CONTINUITY LOCK: Each 10-second clip has exactly three short human dialogue cues and three visibly different dog reactions. Each reaction starts after the final word of its own cue. Keep the dog, relevant body parts, and payoff prop readable in the same shot through any critical handoff or change. Assign each prop a fixed starting place and holder. Show the grasp, movement, release and resulting position in order wherever they matter to the joke. For pose changes specify which limbs touch the floor before and after, using screen position if needed. Establish new props in frame before they are used. Three reactions must advance one comic setup toward a visible reversal. Land the payoff early enough for an active final beat. A brief natural laugh may overlap the final action after the payoff is visible. Audit the cue, physical state change, and consequence for each beat before delivery."]:[]),
 'IDENTITY REFERENCES: '+p.reference_cast.filter(c=>p.id!=='reference-funny-dogs'||c.name!=='Owner').map(c=>'@'+c.name+': '+c.description).join('\n'),
 'LOCATION REFERENCES: '+'@'+story.place.name+': '+story.place.description+'. This is a design reference for matching shots only. Additional story locations: '+story.reference_locations.slice(1).map(l=>l.name+': '+l.description).join('; ')+'. Use the location required by this scene, never put every location in one frame.',
 ...(p.id==='reference-funny-dogs'?['PERFORMANCE CUES: Each numbered shot is an exact audio/action sequence. Perform each quoted line once, at its stated cue. If a line responds to a reaction, wait until the visible action has landed. If an action responds to speech, wait for the last word. Do not infer an extra line or bark from the topic. A wide shot must show the full physical reaction before any optional motivated close-up. Hold the payoff long enough for the owner’s natural laugh. NATIVE OWNER LAUGH: After each featured funny dog reaction has visibly landed, let the owner give one brief, spontaneous, proportionate laugh or chuckle in their own voice. Time it just after the reaction becomes readable. If a reply is due, leave it clear and fit the laugh into a natural gap. Make the candid laugh clearly audible above room tone, usually around one second for a strong payoff, in the same room acoustics. No canned laugh track, repeated giggle, forced cackle or laughter before the reaction. Treat it as nonverbal native audio, separate from the three spoken turns. Leave enough space for it inside the ten seconds.']:[]),
 'START STATE: '+(babyGhostConversation?'Child and Guardian sit still on the same bench in fixed positions, facing one another; empty hands, no props.':s.start_state),
 ...s.shots.map((v,i)=>`SHOT ${i+1} ${v.start_seconds}–${v.end_seconds}s: ${babyGhostConversation?(i===0?'Locked medium two-shot. The named speaker talks calmly; the listener remains seated and attentive. No gestures, object, or other action.':'Static cut to the named speaker’s close-up, then a still listener reaction if needed. No camera movement or physical action.') :v.visual}`),
 ...(p.id==='reference-funny-dogs'?['REACTION GRAPHIC: '+(s.effect && s.effect.trim().toLowerCase()!=='none'?s.effect:'On the strongest readable dog reaction, draw one thin yellow circle around the face for an expression or around the full body for a physical move. Point one small arrow at that same region from outside the circle.')+' Apply only to Dog’s visible reaction. Circle the face for an expression or the full body for a physical move. The arrow points at that same region, never at a person or prop. Once the reaction is readable, keep the graphic continuously visible for 2 to 3 seconds before removing it. This duration overrides shorter holds in older scene directions. Keep the reaction unobstructed. Use only the exact title and icons explicitly authored in this clip Effect field. Copy title characters exactly; no extra labels, captions or text.']:[]),
 ...(p.analysis_dna?.delivery_rules?.length&&s.effect&&!/^none$/i.test(s.effect.trim())&&!engineering(p)&&!satellite(p)&&p.id!=='reference-funny-dogs'?['TIMED SCENE EFFECT: '+s.effect]:[]),
 ...(engineering(p)&&s.effect&&!/^none$/i.test(s.effect.trim())?['MECHANISM GRAPHICS: '+s.effect]:[]),
 ...(satellite(p)&&s.effect&&!/^none$/i.test(s.effect.trim())?['CARTOGRAPHIC GRAPHICS: '+s.effect]:[]),
 'END STATE: '+(babyGhostConversation?'Child and Guardian remain seated in the same positions on the empty bench; only the spoken turn has changed.':s.end_state),speech,
 'Audio: Native generated audio. '+p.sound_style+'. '+(wolfConversation?'Use precisely the same BGM bed in every clip, unchanged in melody, instruments, tempo, mood, texture and mix level. Clip-specific audio may add only consistent ambience and clear dialogue, never a new or changed music cue. ':babyGhostConversation?'Keep the same quiet piano-and-strings bed at a low level in every clip; no sound effects, wind, environmental events, or vocalizations beyond dialogue. Dialogue stays clear and natural. ':'')+'Specific clip sounds: '+(babyGhostConversation?'No sound effects; steady quiet piano and strings under dialogue.':s.sound_context),
 continuityRule].join('\n\n')+'\n';
}
function build(p,cast,meta,scenes,{title,aspect,seconds}){
 if(p.id==='reference-funny-dogs')cast=cast.filter(c=>c.name!=='Owner');
 const locations=meta.locations?.length?meta.locations:[{name:meta.place_name||'Location',description:meta.place_description||'Story-relevant environment'}];
 const story={title,description:meta.description||title,preset_id:p.id,niche:p.name,derived_video_preset:true,reference_preset:p,style:p.style,aspect_ratio:aspect,scene_seconds:seconds,total_scenes:scenes.length,duration:`${scenes.length*seconds} seconds`,narrated:p.ready_script_mode==='narrated_visual',narration_scope:p.narration_scope,silent_cast:p.ready_script_mode!=='dialogue',sound_style:p.sound_style,
 character_descriptions:Object.fromEntries(cast.map(c=>[c.name.toLowerCase(),c.description])),character_references:Object.fromEntries(cast.map(c=>[c.name.toLowerCase(),'./character_refs/'+c.name.toLowerCase()+'.jpg'])),reference_locations:locations,
 place:{name:locations[0].name,description:locations[0].description,prompt:p.style+'. Empty location, no characters or text: '+locations[0].description},
 scenes:scenes.map((c,i)=>({_scene_number:i+1,_scene_title:c.scene_title||`Clip ${i+1}`,scene_builder_action:'text_to_video',extend_from_last_frame:false,script_line:c.narration||c.script_line||'',dialogue:c.dialogue||[],characters:cast.map(c=>c.name),start_state:c.start_state,end_state:c.end_state,shots:c.shots||[],effect:c.effect||'',sound_context:c.sound||c.sound_context||'',narrative_context:c.action||c.narrative_context||(c.shots||[]).map(s=>s.visual).join(' ')}))};
 story.scenes.forEach((s,i)=>s.veo3_prompt=scene(story,i,{seconds}));return story;
}
function prepare(W,p,source,aspect){
 if(p.id==='reference-emotional-fantasy-drama'){
  const reference_cast=source.characters.slice(0,2).map(character=>{
   const known=p.reference_cast.find(entry=>entry.name.toLowerCase()===character.name.toLowerCase());
   const leadDescription=character.description.split(/[,.]/,1)[0];
   const identity=character.name+' '+leadDescription;
   const type=/\b(stone guardian|golem|statue)\b/i.test(identity)?'object'
    : /\b(dragon|animal|wolf|bear|bird|fox|horse|whale)\b/i.test(identity)?'animal':'human';
   return {name:character.name,description:character.description,
    type:known?.type||type,gender:known?.gender||'unspecified'};
  });
  p={...p,reference_cast};
 }
 p=require('./reverse_video_contract').validatePreset(p);validate(source,p);const cast=p.reference_cast.map(c=>({...c,sheet_prompt:`${p.style}. Character reference turnaround, consistent identity, neutral background, no labels: ${c.description}`}));
 const locations=(source.locations.length?source.locations:[{name:'Location',description:source.setting}]).map(l=>({...l,name:l.name.replace(/[^A-Za-z0-9_]/g,'')}));
 if(locations.some(l=>!l.name||cast.some(c=>c.name.toLowerCase()===l.name.toLowerCase()))||new Set(locations.map(l=>l.name.toLowerCase())).size!==locations.length)throw Error('Location reference names must be unique and different from character names.');
 const story=build(p,cast,{locations,description:source.title},source.clips.map(c=>({...c,scene_title:c.title})),{title:source.title,aspect,seconds:source.seconds});story.script_import=true;const pace=paceFor(p,source.seconds);return {W,p,cast,story,warnings:source.clips.filter(c=>c.narration).flatMap(c=>{const count=require('./narration_pace').countWords(c.narration);return count<pace.min||count>pace.max?[`Clip ${c.number}: ${count} narration words for ${source.seconds}s; reference-matched target ${pace.min}-${pace.max}, hard ceiling ${pace.hard}.`]:[];})};
}
function writeRefs(dir,p,story,cast){const fs=require('fs'),path=require('path');const refs=[...cast.filter(c=>p.id!=='reference-funny-dogs'||c.name!=='Owner').map(c=>({name:c.name,file:c.name.toLowerCase()+'.jpg',kind:'character',prompt:c.sheet_prompt})),...story.reference_locations.slice(0,1).map(l=>({name:l.name,file:l.name+'.jpg',kind:'place',prompt:p.style+'. Empty actual story location, no characters, no text: '+l.description}))];fs.mkdirSync(path.join(dir,'character_refs'),{recursive:true});fs.writeFileSync(path.join(dir,'refs.json'),JSON.stringify({refs},null,2)+'\n');fs.writeFileSync(path.join(dir,'character_sheets.txt'),refs.map(r=>r.name+'\n'+r.prompt).join('\n\n'));}
function agent(story,options={}){if(!applies(story))return null;const from=options.from||1,to=options.to||story.scenes.length,seconds=options.seconds||story.scene_seconds||8;return `Generate exactly ${to-from+1} separate clips, scenes ${from}–${to}, ${seconds} seconds each.\n\n`+story.scenes.slice(from-1,to).map((_,i)=>`Scene ${from+i}\n`+scene(story,from+i-1,{...options,seconds})).join('\n\n');}
function castPrompt(p,meta){
 const wolfConversation=p.id==='reference-wolf-dark-secrets-fable-dialogue';
 const formula=wolfConversation
  ? 'FIXED 8-CLIP ARC: clips 1–4 are Companion describing the relationship issue while Wolf listens; clips 5–6 are Wolf counseling Companion with practical steps; clips 7–8 are Wolf looking into camera and giving the audience advice on prevention and what to do if this is already happening. For other durations preserve these phases and reserve the final two clips for audience advice. No enacted plot, topic props, clues, confrontations, tasks, travel or extra characters. Keep one calm setting. Assign distinct stable native voices: Wolf calm lower-mid; Companion warm and slightly lighter. Never swap, mix, overlap, merge or double voices. Repeat this exact music bed in every clip: soft acoustic guitar and gentle piano, same restrained motif, instruments, tempo, mood and mix; no variation or restart.'
  : '';
 return `Plan ${meta.count} clips at the selected supported duration (${meta.seconds||8} seconds each). Title: ${meta.title}. Creator details: ${meta.detail}.\n${formula}\n${require('./reverse_video_contract').masterPrompt(p,{interactive:false})}\nReturn JSON only: {characters:${JSON.stringify(p.reference_cast)},description:"...",moral:"...",place_name:"Location",place_description:"${wolfConversation?'one calm, uncluttered place for a conversation; no topic-related props':'actual topic-specific setting'}",place_prompt:"empty actual location reference",locations:[{name:"Location",description:"${wolfConversation?'quiet conversational setting without story props':'actual setting'}"}],outline:[{scene_title:"...",beat:"${wolfConversation?'one emotional conversation beat; no physical plot action':'concrete action, progression and outcome'}"}]}. Exactly ${meta.count} outline entries. No prose outside JSON.`;
}
function scenesPrompt(p,meta,from,to){
 const wolfConversation=p.id==='reference-wolf-dark-secrets-fable-dialogue';
 const rule=wolfConversation
  ? 'Follow the fixed story phases: clips 1–4 issue conversation, clips 5–6 Wolf counsels Companion, final 2 clips Wolf addresses viewers directly with prevention and recovery advice. Keep one calm setting and no enacted topic events, props, clues, confrontations, travel or extra characters. Label every turn Companion: or Wolf:; final two clips use Wolf only. Keep two distinct stable native voices; never swap, blend, overlap or mix dialogue. Every Audio field must repeat the same BGM: soft acoustic guitar and gentle piano, same restrained motif, instruments, tempo, mood and mix level, unchanged across all clips.'
  : '';
 const seconds=p.id==='reference-funny-dogs'?10:(meta.seconds||p.scene_seconds||8);
 const beat=wolfConversation?'required arc phase for this scene; no physical plot event':'topic-specific event';
 return `${require('./reverse_video_contract').masterPrompt(p,{interactive:false})}\n${rule}\nWrite scenes ${from+1} to ${to} only as JSON {scenes:[{scene_title:"...",script_line:"${p.ready_script_mode==='narrated_visual'?'exact narration':''}",dialogue:[],characters:${JSON.stringify(p.reference_cast.map(c=>c.name))},start_state:"...",end_state:"...",shots:[{start_seconds:0,end_seconds:${seconds},visual:"..."}],effect:"timed reaction graphic or None",sound_context:"specific native audio",narrative_context:"${beat}"}]}. For dialogue mode fill dialogue with {speaker,line} and keep script_line empty. For silent mode both speech fields empty. ${engineering(p)?'Two or three distinct':'One to four'} timed shots cover exactly 0–${seconds}. Context: ${JSON.stringify(meta)}`;
}module.exports={applies,validate,scene,build,prepare,writeRefs,agent,castPrompt,scenesPrompt};
