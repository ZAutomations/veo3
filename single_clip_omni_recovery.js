const media=require('./single_clip_omni_media');
const {installGridScroller,wheelGrid}=require('./flow_grid_scroll');
const bg=require('./single_clip_omni_background');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const failedSourcesByPage = new WeakMap();
function reuseForInspection({key,assetId}){
 const store=window.__singleOmniTileKeys;
 const tile=[...document.querySelectorAll('flow-video-tile')].find(t=>store?.keys.get(t)===key||assetId&&[...t.querySelectorAll('img,video,source')].some(e=>(e.currentSrc||e.getAttribute('src')||'').includes('/'+assetId)));
 if(!tile)return null;
 let scope=tile;
 for(let p=tile.parentElement,n=0;p&&n<12;p=p.parentElement,n++){
  if(p.matches?.('body,html,main,mat-sidenav-content,mat-sidenav-container,cdk-virtual-scroll-viewport,.virtual-scroll-container,.cdk-virtual-scroll-content-wrapper,.page-container,.grid-area-wrapper')
     ||p.querySelector('[contenteditable="true"],.messages-list,flow-base-prompt-box')||p.querySelectorAll('flow-video-tile').length>1)break;
  scope=p;if(p.matches?.('flow-grid-tile-container'))break;
 }
 const button=[...scope.querySelectorAll('button')].find(b=>!b.disabled&&/^reuse(?: prompt)?$/i.test((b.getAttribute('aria-label')||b.innerText||b.textContent||'').trim()));
 if(!button)return null;
 const previous=document.querySelector('.ProseMirror')?.innerText||'';
 button.click();return {previous};
}
async function inspectProjectOnce(engine,jobs,receipts={},options={}){
 const log=options.log||(()=>{}),wait=options.sleep||sleep;
 const ownsPage=!options.page;
 const page=options.page||await engine.browser.newPage();let retained=false;
 const sourceCache=options.sourceCache||new Map();
 let failedSources = failedSourcesByPage.get(page);
 if (!failedSources || failedSources.project !== engine.projectUrl) {
  failedSources = {project: engine.projectUrl, prompts: new Map()};
  failedSourcesByPage.set(page, failedSources);
 }
 try{
  if(ownsPage)await page.goto(engine.projectUrl,{waitUntil:'domcontentloaded',timeout:120000});
  await page.bringToFront();
  const gridSelector=options.allowImageOnlyGrid?'flow-video-tile,flow-image-tile':'flow-video-tile';
  await page.waitForSelector(gridSelector,{timeout:30000});
  await page.evaluate(installGridScroller);
  const start=await page.evaluate(bg.metrics);if(start.top>10)await page.evaluate(bg.scrollToPosition,0);
  const records=new Map(), unreadableSources=new Set();let exhaustive=false,quiet=0,targetsVerified=false;
  const findSources=()=>{
   if(options.inventoryOnly)return {};
   const tiles=[...records.values()];
   // Failed attempts remain in the inventory for the Agent audit. Only
   // completed clips are candidates when verifying a ready source.
   const candidates=options.requireReadyTargets?tiles.filter(tile=>tile.ready&&!tile.failed&&!tile.busy):tiles;
   return Object.fromEntries(jobs.map(job=>{
    const receipt=receipts[job.number];
    // DOM keys belong to the originating tab and cannot identify inventory rows.
    return [job.number,media.locateJob(candidates,job,receipt?{assetId:receipt.assetId,key:'',excluded:(receipt.excluded||[]).filter(v=>!String(v).startsWith('omni-'))}:null)];
   }));
  };
  for(let round=0;round<100;round++){
   for(const tile of await media.snapshot(page)){
    const id=tile.assetId||tile.key,old=records.get(id)||sourceCache.get(id)
     || (tile.failed && !tile.assetId && tile.key ? failedSources.prompts.get(tile.key) : null);
    if(old?.sourcePrompt)tile.text+='\n'+old.sourcePrompt;
    else if(!unreadableSources.has(id)&&!jobs.some(job=>media.promptMatches(tile,job))){
     // Completed cards may expose only a generated caption. Reuse copies the
     // original prompt into THIS inspection tab; never press Generate here.
     const copied=await page.evaluate(reuseForInspection,tile);
     if(copied){
      try {
       await page.waitForFunction(previous=>{const text=document.querySelector('.ProseMirror')?.innerText||'';return text.trim()&&text!==previous;},{timeout:10000},copied.previous);
       tile.sourcePrompt=await page.evaluate(()=>document.querySelector('.ProseMirror')?.innerText||'');
       tile.text+='\n'+tile.sourcePrompt;
      } catch(error) {
       if(error.name!=='TimeoutError')throw error;
       unreadableSources.add(id);
       log('Resume inspection: Flow did not expose this tile’s original prompt. Continuing inventory; unresolved sources cannot authorize a retry.');
      }
     }
    }
    if(old?.sourcePrompt)tile.sourcePrompt=old.sourcePrompt;
    records.set(id,tile);
    if(tile.assetId&&tile.sourcePrompt)sourceCache.set(id,{sourcePrompt:tile.sourcePrompt});
    if(tile.failed&&!tile.assetId&&tile.key&&tile.sourcePrompt)
     failedSources.prompts.set(tile.key,{sourcePrompt:tile.sourcePrompt});
   }
   // Finding every requested source proves its existence without requiring a
   // full-project scan. This never authorizes clearing a missing checkpoint.
   // Agent recovery needs the full inventory if any target may require a retry.
   if(!options.inventoryOnly&&jobs.length&&Object.values(findSources()).every(Boolean)){targetsVerified=true;break;}
   const frame=await page.evaluate(bg.metrics);
   if(round%5===0)log(`Resume inspection: ${records.size} rows, position ${Math.round(frame.top)}/${Math.max(0,frame.scroll-frame.client)}.`);
   if(atMediaEnd(frame)){
    // Mounted rows can cover the current extent before Flow loads older media.
    if(options.wheelAtMediaEnd)await wheelGrid(page,Math.max(120,Math.floor(frame.client*0.75)));
    await wait(1000);
    const before=records.size;
    for(const tile of await media.snapshot(page)){
     const id=tile.assetId||tile.key,old=records.get(id);
     // A status refresh must not erase source evidence obtained via Reuse.
     if(old?.sourcePrompt){tile.sourcePrompt=old.sourcePrompt;tile.text+='\n'+old.sourcePrompt;}
     records.set(id,tile);
    }
    const next=await page.evaluate(bg.metrics);
    if(atMediaEnd(next)&&next.visible&&records.size===before
     &&(!options.wheelAtMediaEnd||(next.top===frame.top&&next.scroll===frame.scroll&&next.mediaEnd===frame.mediaEnd))){
     if(++quiet>=2){exhaustive=true;break;}
    }
    else quiet=0;
   }else{
    quiet=0;await page.evaluate(bg.scrollToPosition,frame.top+Math.floor(frame.client*0.75));await wait(1000);
    let after=await page.evaluate(bg.metrics);
    if(after.top<=frame.top+2&&!atMediaEnd(after)){
     await wheelGrid(page,Math.max(120,Math.floor(frame.client*0.75)));await wait(1000);
     after=await page.evaluate(bg.metrics);
     if(after.top<=frame.top+2&&!atMediaEnd(after))throw Error('Background project scroll did not advance. No checkpoint cleared.');
    }
   }
  }
  const tiles=[...records.values()],found=findSources();
  log(`Resume source check: ${tiles.length} video rows inspected; full project=${exhaustive}; active generations=${tiles.filter(t=>t.busy).length}.`);
  const result={found,exhaustive,targetsVerified,unidentifiedSources:tiles.some(t=>!t.sourcePrompt&&!jobs.some(j=>media.promptMatches(t,j))),generatingSeen:tiles.some(t=>t.busy),tiles};
  if(options.keepOpen){retained=true;result.page=page;}
  return result;
 }finally{if(ownsPage&&!retained){
  // A closed generation tab must not mask inspection results or prevent the
  // temporary inspection tab from being cleaned up.
  try{if(!engine.page.isClosed?.())await engine.page.bringToFront();}catch{}
  try{if(!page.isClosed?.())await page.close();}catch{}
 }}
}
async function inspectProject(engine,jobs,receipts={},options={}){
 for(let attempt=0;attempt<3;attempt++){
  try{return await inspectProjectOnce(engine,jobs,receipts,options);}
  catch(error){
   if(options.page||attempt===2||!/Execution context was destroyed|Cannot find context with specified id|frame was detached/i.test(error.message))throw error;
   (options.log||(()=>{}))('Flow navigated during read-only inspection; opening a fresh inspection tab. No generation submitted.');
  }
 }
}
function reconcilePending(state,pending,result){
 if(!result.exhaustive&&!(pending.length&&pending.every(n=>result.found[n])))throw Error('Resume project check was incomplete. No scene resubmitted.');
 const completed=[],missing=[],waiting=[];
 for(const number of pending){
  const tile=result.found[number];
  if(tile?.failed)throw Error(`Scene ${number} has a failed tile; it is not resubmitted automatically.`);
  if(tile?.ready)completed.push(number);
  else if(tile)waiting.push(number);
  else if(!result.generatingSeen&&!result.unidentifiedSources)missing.push(number);
  else throw Error(`Scene ${number} has no matching source while another generation is active; stopped without guessing.`);
 }
 return {completed,missing,waiting};
}
async function confirmSubmission(page,job,receipt,{timeout=60000,sleep:wait=sleep,approve=async()=>false}={}){
 const deadline=Date.now()+timeout;
 while(Date.now()<deadline){
  await approve();
  const tile=media.locateJob(await media.snapshot(page),job,receipt);
  if(tile){
   if(tile.failed)throw Error(`Scene ${job.number}: Flow created a failed generation tile.`);
   return {...receipt,key:tile.key,assetId:tile.assetId,confirmedAt:new Date().toISOString()};
  }
  const rejection=await page.evaluate(()=>{
   const alerts=[...document.querySelectorAll('[role="alert"],.mat-mdc-snack-bar-label,.mdc-snackbar__label')];
   return alerts.map(e=>(e.innerText||e.textContent||'').trim()).find(t=>/unusual activity|cannot generate|can.t generate|unable to generate|generation failed|not enough credits|out of credits|quota|not supported/i.test(t))||'';
  });
  if(rejection){const error=Error(`Scene ${job.number}: Flow rejected the submission: ${rejection}`);error.code='FLOW_REJECTED';throw error;}
  await wait(1000);
 }
 throw Error(`Scene ${job.number}: no new matching clip tile appeared after Generate. Submission is unconfirmed; no later prompt submitted.`);
}
async function readSourcePrompt(page,tile){
 const copied=await page.evaluate(reuseForInspection,tile);
 if(!copied)return '';
 await page.waitForFunction(previous=>{const text=document.querySelector('.ProseMirror')?.innerText||'';return text.trim()&&text!==previous;},{timeout:10000},copied.previous);
 return page.evaluate(()=>document.querySelector('.ProseMirror')?.innerText||'');
}
function atMediaEnd(frame){
 return frame.top>=frame.scroll-frame.client-2 || (frame.mediaCovered===true&&Number.isFinite(frame.mediaEnd)&&frame.top+frame.client>=frame.mediaEnd-4);
}
module.exports={inspectProject,reconcilePending,confirmSubmission,readSourcePrompt,atMediaEnd};
