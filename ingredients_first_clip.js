const media=require('./single_clip_omni_media');
const unusualActivity=reason=>/^(?:we(?:'ve| have)? (?:noticed|detected) (?:some )?)?unusual\s+activity\b/i.test(reason||'');
function newlyCompleted(tiles,before=[],sceneNumber=1,{reconcileReload=false}={}){
 const previousIds=new Set(before.map(t=>t.assetId).filter(Boolean));
 const previousKeys=new Set(before.map(t=>t.key).filter(Boolean));
 const isPreviouslyVisible=tile=>previousIds.has(tile.assetId)||previousKeys.has(tile.key)
  ||(reconcileReload&&tile.assetTitle&&before.some(old=>old.assetTitle===tile.assetTitle));
 const fresh=tiles.filter(t=>!isPreviouslyVisible(t));
 const existingFailures=new Map();
 const failureKey=tile=>[tile.assetTitle||'',tile.failureReason||''].join('\n');
 for(const tile of before.filter(t=>t.failed)){
  const key=failureKey(tile);
  existingFailures.set(key,(existingFailures.get(key)||0)+1);
 }
 const failures=[];
 for(const tile of tiles.filter(t=>t.failed)){
  const key=failureKey(tile);
  const oldCount=existingFailures.get(key)||0;
  if(oldCount)existingFailures.set(key,oldCount-1);
  else if(!isPreviouslyVisible(tile))failures.push(tile);
 }
 if(failures.length){
  const failure=failures[0];
  const reason=failure.failureReason || failure.text?.match(/^This prompt might violate[^.]*\./i)?.[0];
  if(unusualActivity(reason))throw Error('FLOW_UNUSUAL_ACTIVITY: '+reason);
  const error=Error(`RECOVERY_REVIEW_REQUIRED: Flow reported a failed request for scene ${sceneNumber}. ${reason||'Check its existing tile before retrying.'}`);
  if(failures.length===1&&!fresh.some(t=>t.ready||t.busy))error.failedTile=failure;
  throw error;
 }
 const ready=fresh.filter(t=>t.assetId&&t.ready&&!t.busy);
 if(ready.length>1)throw Error(`RECOVERY_REVIEW_REQUIRED: Multiple new completed videos appeared for scene ${sceneNumber}. No arbitrary clip selected.`);
 return ready[0]||null;
}
function clickTile(target){
 const tiles=[...document.querySelectorAll('flow-video-tile')];
 const hits=tiles.filter(t=>window.__singleOmniTileKeys?.keys.get(t)===target.key||target.assetId&&[...t.querySelectorAll('img,video,source')].some(e=>(e.currentSrc||e.getAttribute('src')||'').includes('/'+target.assetId)));
 if(hits.length!==1)return false;
 hits[0].click();return true;
}
async function openCompleted(engine,tile,{log=()=>{},wait=ms=>new Promise(r=>setTimeout(r,ms)),timeout=25000}={}){
 if(!tile?.ready||tile.busy||tile.failed)throw Error('RECOVERY_REVIEW_REQUIRED: Clip is not confirmed completed; editor was not opened.');
 if(!await engine.page.evaluate(clickTile,tile))throw Error('RECOVERY_REVIEW_REQUIRED: Completed clip could not be selected by its actual asset ID. No new video submitted.');
 const deadline=Date.now()+timeout;
 while(Date.now()<deadline){
  const pages=await engine.browser.pages();
  const editor=pages.find(p=>engine.isEditorUrl(p.url())&&(!engine.projectUrl||p.url().startsWith(engine.projectUrl+'/')));
  if(editor){engine.page=editor;await engine.waitForEditorReady();await engine.clickNewestClip();engine._editorSeen=true;log('First clip completed; its editor is ready. Continuing with Extend.');return;}
  await wait(500);
 }
 throw Error('RECOVERY_REVIEW_REQUIRED: First clip is already generated, but its editor did not open. Retry will reuse the existing clip, not generate it again.');
}
module.exports={newlyCompleted,clickTile,openCompleted,snapshot:media.snapshot,unusualActivity};
