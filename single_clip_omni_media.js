// Read current Omni job tiles without scrolling, reloading, or scanning the project.
function tileSnapshot(){
 const store=window.__singleOmniTileKeys||(window.__singleOmniTileKeys={keys:new WeakMap(),next:0,session:typeof crypto?.randomUUID==='function'?crypto.randomUUID():`${Date.now()}-${Math.random()}`});
 return [...document.querySelectorAll('flow-video-tile')].map(tile=>{
  if(!store.keys.has(tile))store.keys.set(tile,`omni-${store.session}-${++store.next}`);
  // Flow's list layout places prompt and metadata beside the preview rather
  // than inside flow-video-tile. Walk only within a ONE-video row; never let a
  // neighbour's prompt/status identify this asset.
  let scope=tile;
  for(let node=tile.parentElement,depth=0;node&&depth<12;node=node.parentElement,depth++){
   // One video in a project does not make the entire page its asset row.
   // Stop before grid shells/composer/chat; policy instructions in the Agent
   // conversation must never become this completed video's failure status.
   if(node.matches?.('body,html,main,mat-sidenav-content,mat-sidenav-container,cdk-virtual-scroll-viewport,.virtual-scroll-container,.cdk-virtual-scroll-content-wrapper,.page-container,.grid-area-wrapper')
      ||node.querySelector('[contenteditable="true"],.messages-list,flow-base-prompt-box'))break;
   const count=node.querySelectorAll('flow-video-tile').length;
   if(count>1)break;
   if(count===1)scope=node;
   if(node.matches?.('flow-grid-tile-container'))break;
  }
  const text=scope.textContent||'';
  // Inventory uses raw src; browser currentSrc can select another responsive
  // preview URL. Retain both identities instead of discarding the raw one.
  const sources=[...tile.querySelectorAll('video,source,img')].flatMap(e=>[e.currentSrc||'',e.getAttribute('src')||'',e.getAttribute('poster')||'']).filter(Boolean);
  const assetId=(sources.join(' ').match(/\/video\/([^=?/#\s]+)/)||sources.join(' ').match(/\/(?:image|asb)\/([^=?/#\s]+)/)||[])[1]||'';
  const statusLines=(scope.innerText||tile.innerText||'').split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&line.length<=350);
  // Flow shows the full source prompt in some rows while a clip renders.
  // Only status-shaped UI lines count; policy wording in that prompt is content.
  const failureReason=statusLines.find(line=>/^(?:we(?:'ve| have)? (?:noticed|detected) (?:some )?)?unusual\s+activity\b/i.test(line))
   ||statusLines.find(line=>/^(?:sorry,.*failed to generate|(?:audio |video )?generation failed|(?:audio |video )?failed to generate|this prompt might violate|your prompt (?:might |may )?violate|you have not been charged|I (?:can't|cannot) generate (?:the|this) video.*third.party content providers)/i.test(line))
   ||statusLines.find(line=>/^failed$/i.test(line));
  const failed=!!failureReason||!!scope.querySelector('[class*="generation-error"]');
  const videoSources=[...tile.querySelectorAll('video')].some(e=>!!(e.currentSrc||e.getAttribute('src')));
  const completedPreview=/play_circle|play_arrow/i.test(tile.textContent||'')
   ||!!tile.querySelector('img[aria-label="Generated video thumbnail"], [aria-label="Generated video thumbnail"]')
   ||videoSources;
  const explicitBusy=statusLines.some(line=>/^(?:generating|generation in progress|queued|processing|creating|\d{1,3}%)(?:\.{0,3})$/i.test(line));
  // A video player can show a buffering spinner after generation completed.
  // That is not a generation queue; an explicit queue/progress message still wins.
  const busy=!failed&&(explicitBusy||(!completedPreview&&!!scope.querySelector('mat-progress-spinner,[role="progressbar"],[class*="spinner"]')));
  const ready=!failed&&!busy&&(completedPreview
   ||sources.some(s=>/^https?:/i.test(s)&&! /placeholder|loading|\.svg(?:[?#]|$)/i.test(s)));
  const r=tile.getBoundingClientRect();
  const assetIds=[...new Set(sources.map(s=>(s.match(/\/(?:video|image|asb)\/([^=?/#\s]+)/)||[])[1]).filter(Boolean))];
  // A one-video row may also contain reference images. Prefer metadata owned
  // by this video before considering a list-layout ancestor's sibling fields.
  const titleOf=node=>{
   const own=e=>!e.closest('flow-image-tile')&&(!e.closest('flow-video-tile')||e.closest('flow-video-tile')===tile);
   return [...node.querySelectorAll('.asset-title,.footer-title,[data-asset-title]')].find(own)?.textContent?.trim()
    ||[...node.querySelectorAll('flow-tile-hover-footer .footer-left[aria-label]')].find(own)?.getAttribute('aria-label')||'';
  };
  const assetTitle=titleOf(tile)||titleOf(scope);
  return {key:store.keys.get(tile),assetId,assetIds,assetTitle,text,failureReason,failed,busy,ready,x:r.x,y:r.y,width:r.width,height:r.height};
 });
}
const norm=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
function promptMatches(tile,job){
 if(job.sceneId){
  const identity=require('./agent_scene_ids');
  const own=identity.tileId(tile);
  if(own)return own===job.sceneId;
  // A shared batch source containing several IDs cannot identify one asset.
  if(identity.ids([tile.text,tile.sourcePrompt].filter(Boolean).join('\n')).length)return false;
 }
 if(job.silentVisual)return require('./silent_scene_identity').matches(tile.text,job.scene);
 const text=norm(tile.text),prompt=norm(job.prompt);
 if(prompt&&(text===prompt||(prompt.length>=50&&text.includes(prompt))))return true;
 // Source prompts may omit the leading generation instruction; the exact spoken
 // lines still distinguish the scene. Short generic lines alone are insufficient.
 const lines=(job.scene?.dialogue||[]).map(d=>norm(d.line)).filter(t=>t.length>=18);
 const narration=norm(job.scene?.script_line);
 if(narration.length>=30&&text.includes(narration))return true;
 return lines.length>0&&lines.every(line=>text.includes(line));
}
function locateJob(tiles,job,receipt=null){
 if(receipt){
  const direct=tiles.find(t=>(receipt.assetId&&(t.assetId===receipt.assetId||t.assetIds?.includes(receipt.assetId)))
   ||(receipt.key&&t.key===receipt.key&&promptMatches(t,job)));
  if(direct)return direct;
 }
 const excluded=new Set(receipt?.excluded||[]);
 const matches=tiles.filter(t=>promptMatches(t,job)&&!excluded.has(t.key)&&!(t.assetId&&excluded.has(t.assetId)));
 if(matches.length>1)throw Error(`RECOVERY_REVIEW_REQUIRED: SCENE_ASSET_AMBIGUITY: Scene ${job.number}: multiple matching video tiles (${matches.length}); refusing to guess. Completed versions are preserved; repeating generation/retry cannot select the intended version.`);
 return matches[0]||null;
}
function stateFor(tiles,jobs,receipts={}){
 return jobs.map(job=>({number:job.number,tile:locateJob(tiles,job,receipts[job.number])}));
}
async function snapshot(page){return page.evaluate(tileSnapshot);}
module.exports={tileSnapshot,snapshot,promptMatches,locateJob,stateFor,norm};
