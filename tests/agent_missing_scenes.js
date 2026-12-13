const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),crypto=require('crypto');
const r=require('../agent_missing_scenes');
(async()=>{
 const story={scenes:Array.from({length:5},(_,i)=>({script_line:`This is a sufficiently distinct narration for story scene number ${i+1} with unique content ${i+1}.`}))};
 const intent={from:1,to:5};
 const tiles=[0,3].map(i=>({text:story.scenes[i].script_line,ready:true,assetId:'asset'+i}));
 const result={exhaustive:true,generatingSeen:false,unidentifiedSources:false,tiles};
 assert.deepEqual(r.planMissing(story,intent,result),{completed:[1,4],missing:[2,3,5]});
 const identity=require('../agent_scene_ids'),media=require('../single_clip_omni_media');
 const idTiles=story.scenes.map((scene,i)=>({assetId:'id-'+i,text:'SCENE ASSET ID: '+identity.sceneId(story,i+1)+' Revised compliant visual with different spoken wording.',ready:true}));
 assert.deepEqual(r.planMissing(story,intent,{...result,tiles:idTiles}),{completed:[1,2,3,4,5],missing:[]});
 const job={number:1,scene:story.scenes[0],sceneId:identity.sceneId(story,1)};
 assert(!media.promptMatches({text:identity.sceneId(story,2)+' '+story.scenes[0].script_line},job),'wrong explicit ID cannot be overridden by narration');
 assert(!media.promptMatches({text:identity.sceneId(story,1)+' '+identity.sceneId(story,2)+' '+story.scenes[0].script_line},job),'shared batch IDs cannot prove a scene');
 const complete={exhaustive:false,targetsVerified:true,generatingSeen:false,unidentifiedSources:false,tiles:story.scenes.map((scene,i)=>({text:scene.script_line,ready:true,assetId:`complete-${i}`}))};
 assert.deepEqual(r.planMissing(story,intent,complete),{completed:[1,2,3,4,5],missing:[]},'verified target scenes need not scan unrelated older assets to prove no retry is needed');
 for(const bad of [{exhaustive:false},{generatingSeen:true},{unidentifiedSources:true},{tiles:[{...tiles[0],text:'unknown'}]},{tiles:[{...tiles[0],ready:false}]}])assert.throws(()=>r.planMissing(story,intent,{...result,...bad}));
 const withRetryCopy={...result,tiles:[...tiles,{...tiles[0],assetId:'retry-copy'}]};assert.deepEqual(r.planMissing(story,intent,withRetryCopy),{completed:[1,4],missing:[2,3,5]},'a retry copy of an already-complete scene does not change missing-scene selection');
 const failedOnly={...result,tiles:[...tiles,{text:story.scenes[1].script_line,ready:false,failed:true,assetId:'failed-scene-2'}]};assert.deepEqual(r.planMissing(story,intent,failedOnly),{completed:[1,4],missing:[2,3,5]},'failed attempt remains missing unless a ready copy exists');
 const refusedNoAsset={...result,tiles:[...tiles,{text:story.scenes[1].script_line,ready:false,failed:true,assetId:''}]};
 assert.deepEqual(r.planMissing(story,intent,refusedNoAsset),{completed:[1,4],missing:[2,3,5]},'identified failed tiles need no playable asset ID');
 assert.throws(()=>r.planMissing(story,intent,{...result,tiles:[...tiles,{text:'unknown refusal',failed:true,assetId:''}]}),/does not map uniquely/);
 const text='Create exactly 5 separate clips for scenes 1-5, one clip per scene.\nSettings and @Environment\n'+story.scenes.map((s,i)=>`Scene ${i+1} \u2014 Clip ${i+1}\n${s.script_line}\n`).join('\n');
 const prompt=r.missingPrompt(text,[2,3,5]);
 assert(!prompt.includes('Create exactly 5'));assert(!prompt.includes('Scene 1 '));assert(!prompt.includes('Scene 4 '));
 for(const n of [2,3,5])assert(prompt.includes(`Scene ${n} `));assert(prompt.includes('@Environment'));
 for(const heading of [n=>'Scene '+n,n=>'Scene '+n+':']){
 const fern='Create exactly 5 separate clips for scenes 1-5; preserve supplied narration and chronology.\n'+story.scenes.map((v,i)=>heading(i+1)+'\nSCENE ASSET ID: TEST_S00'+(i+1)+'\n'+v.script_line).join('\n\n');
 const selected=r.missingPrompt(fern,[2,5]);assert(selected.includes('TEST_S002'));assert(selected.includes('TEST_S005'));assert(!selected.includes('TEST_S001'));assert(!selected.includes('Create exactly 5'));
}
assert.throws(()=>r.missingPrompt('Scene 1\nA\nScene 1\nB',[1]),/Duplicate/);
const recovery=require('../single_clip_omni_recovery');
const inventoryStory={scenes:Array.from({length:6},()=>({}))};
const inventoryJobs=r.sourceJobs(inventoryStory,6);
const inventoryTiles=inventoryJobs.map(({number,sceneId})=>({
 key:`tile-${number}`,assetId:number===6?'':`asset-${number}`,
 text:sceneId,ready:number!==6,failed:number===6,
}));
const inventoryPage={bringToFront:async()=>{},waitForSelector:async()=>{},evaluate:async fn=>{
 if(fn.name==='metrics')return {top:0,client:600,scroll:600,visible:true};
 if(fn.name==='tileSnapshot')return inventoryTiles.map(tile=>({...tile}));
}};
const inventory=await recovery.inspectProject({page:inventoryPage},inventoryJobs,{},{
 page:inventoryPage,sleep:async()=>{},requireReadyTargets:true,
});
assert(inventory.exhaustive,'five ready clips and an identified failure still require a complete inventory');
assert.deepEqual(r.planMissing(inventoryStory,{from:1,to:6},inventory),{completed:[1,2,3,4,5],missing:[6]});
assert.throws(()=>r.planMissing(inventoryStory,{from:1,to:5},inventory),/failed clip belongs to a later batch/);
assert(recovery.atMediaEnd({top:0,client:730,scroll:832,mediaCovered:true,mediaEnd:600}));
assert(!recovery.atMediaEnd({top:0,client:730,scroll:2000,mediaCovered:false,mediaEnd:600}));
const driver=fs.readFileSync(require.resolve('../agent_mode'),'utf8');assert(driver.includes('MANDATORY RETRY PREFLIGHT'));assert(driver.includes('Generate only the exact missing or failed scene numbers'));
 const recoveryFn=driver.slice(driver.indexOf('async function reviewFailedBatch'),driver.indexOf('async function retryFailedMediaOnly'));
 assert(recoveryFn.includes('const browser=page.browser()'),'module-scoped retry review must obtain its browser from the attached page');
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'agent-missing-'));
 try{
  const storyFile=path.join(folder,'story.json'),submissionFile=path.join(folder,'submission.json');
  const source=JSON.stringify(story);fs.writeFileSync(storyFile,source);fs.writeFileSync(submissionFile,JSON.stringify({...intent,fingerprint:crypto.createHash('sha256').update(source).digest('hex')}));
  let reads=0;const opts={storyFile,submissionFile,text,engine:{},wait:async()=>{},inspect:async()=>{reads++;return result;}};
  const plan=await r.prepare(opts);assert.equal(reads,2);r.markSubmitting(plan);
  await assert.rejects(r.prepare(opts),/unconfirmed/);
  const baseline={conversationRows:[{role:'agent',text:'Old result'}],mediaTiles:{ready_video_tile:2,failed_video_tile:0,flow_video_tile:2,generating_video_tile:0}};
  r.markSubmitting(plan,{snapshot:baseline});
  assert(r.pendingSubmission(submissionFile,baseline),'unchanged state must remain protected');
  const acknowledged={...baseline,conversationRows:[...baseline.conversationRows,{role:'user',text:'RECOVERY ONLY: Generate ONLY scenes 2, 3, 5 below'},{role:'agent',text:'I have submitted the missing scenes; they are queued.'}]};
  assert.equal(r.pendingSubmission(submissionFile,acknowledged),null);
  assert.equal(JSON.parse(fs.readFileSync(plan.receiptFile)).status,'confirmed');
  assert.deepEqual((await r.prepare(opts)).missing,[2,3,5],'confirmed response permits a fresh exact missing-scene audit');
  r.markSubmitting(plan,{snapshot:baseline});
  assert.equal(r.pendingSubmission(submissionFile,{...baseline,mediaTiles:{...baseline.mediaTiles,generating_video_tile:1,flow_video_tile:3}}),null,'new generation confirms delivery');
  const legacy={status:'submitting',numbers:[2,3,5],priorAgentCount:1,priorAgentText:'Old result',priorFailedVideos:0};
  fs.writeFileSync(plan.receiptFile,JSON.stringify(legacy));
  assert(r.pendingSubmission(submissionFile,baseline),'legacy receipt must not mistake existing clips for new activity');
  const changed={...result,tiles:[...tiles,{text:story.scenes[1].script_line,ready:true,assetId:'new'}]};let n=0;
  await assert.rejects(r.prepare({...opts,inspect:async()=>++n===1?result:changed}),/changed/);
  const firstScene={from:1,to:1};
  fs.writeFileSync(submissionFile,JSON.stringify({...firstScene,fingerprint:crypto.createHash('sha256').update(source).digest('hex')}));
  const ahead={...result,exhaustive:false,targetsVerified:true,tiles:[...idTiles].reverse()};
  assert.deepEqual(r.planMissing(story,firstScene,ahead),{completed:[1],missing:[]});
  assert.equal(await r.prepare({...opts,inspect:async(_,jobs)=>{
   assert.deepEqual(jobs.map(job=>job.number),[1,2,3,4,5]);
   return ahead;
  }}),null,'verified later scenes must not trigger resubmission or advance the pending batch');
  assert.throws(()=>r.planMissing(story,firstScene,{...ahead,tiles:[...ahead.tiles,{ready:true,assetId:'foreign'}]}),/does not map uniquely/);
  assert.throws(()=>r.planMissing(story,firstScene,{...ahead,tiles:[...ahead.tiles,{...idTiles[1],ready:false,failed:true}]}),/failed clip belongs to a later batch/);
  assert.throws(()=>r.planMissing(story,firstScene,{...ahead,exhaustive:true,tiles:idTiles.slice(1)}),/Nothing resubmitted/);
  assert.throws(()=>r.planMissing(story,firstScene,{...ahead,tiles:[]}),/Nothing resubmitted/);
  const silent={narrated:false,audio_first:true,scenes:[{shots:[
   {visual:'Follow the blue marker as it crosses the river and stops beside the northern bridge.'},
   {visual:'Pan to the foothills while the amber marker traces the road to the mountain pass.'},
  ]}]};
  const silentSource=JSON.stringify(silent);
  fs.writeFileSync(storyFile,silentSource);
  fs.writeFileSync(submissionFile,JSON.stringify({from:1,to:1,fingerprint:crypto.createHash('sha256').update(silentSource).digest('hex')}));
  const visual=silent.scenes[0].shots.map(shot=>shot.visual).join('\n');
  const silentTile={assetId:'background-1',ready:true,sourcePrompt:visual,text:'Map animation\n'+visual};
  let silentReads=0;
  assert.equal(await r.prepare({...opts,inspect:async(_,jobs)=>{
   silentReads++;
   assert.equal(media.locateJob([silentTile],jobs[0]),silentTile);
   return {...result,tiles:[silentTile]};
  }}),null,'verified silent clip completes preflight without resubmission');
  assert.equal(silentReads,1);
  for(const tile of [
   {...silentTile,text:'Map animation',sourcePrompt:''},
   {...silentTile,assetTitle:identity.sceneId(silent,2)},
   {...silentTile,text:silentTile.text+' '+identity.sceneId(silent,1)+' '+identity.sceneId(silent,2)},
  ])assert.throws(()=>r.planMissing(silent,{from:1,to:1},{...result,tiles:[tile]}),/does not map uniquely/);
 }finally{fs.rmSync(folder,{recursive:true,force:true});}
 console.log('PASS: preserves two successes, selects only three missing scenes; refuses partial scans, ambiguity, active jobs and uncertain duplicate submissions; confirms inventory twice.');
})().catch(e=>{console.error(e);process.exitCode=1;});
