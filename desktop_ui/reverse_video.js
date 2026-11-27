'use strict';
let reverseLoaded=null,reverseLoadVersion=0;
function reverseVideos(){return ($('reverseVideos')?.value||'').split('\n').map(s=>s.trim()).filter(Boolean);}
function showReverseVideos(){const rows=reverseVideos();$('reverse-video-list').innerHTML=rows.length?rows.map((v,i)=>`<div class="reverse-video-row"><span><b>Reference ${i+1}</b><small>${esc(v)}</small></span><button type="button" class="button small" data-remove-reference="${i}">Remove</button></div>`).join(''):'<div class="empty">Attach one to three local videos. Originals stay unchanged.</div>';}
function renderReverse(){
 $('main').innerHTML=heading('Video Reverse Engineering','Turn reference videos into a reviewed style bible, ChatGPT master prompt and reusable preset.','REFERENCE LAB')+
 `<div class="action-bar"><div class="buttons"><button type="button" class="button" data-action="retry">Retry / Continue</button></div><p class="footer-note">Resumes the saved analysis with its original inputs after API access is restored.</p></div><form id="view-form">${panel('Reference videos','Detailed audiovisual analysis, an independent audit, cross-reference synthesis and quality review.','01',
 `<textarea id="reverseVideos" hidden></textarea><div class="buttons"><button type="button" class="button primary" id="reverse-add">＋ Attach video</button><span class="caption">1–3 files · up to 400 MB each</span></div><div id="reverse-video-list"></div><label>YouTube reference links (one per line)</label><textarea id="reverseYoutube" placeholder="https://www.youtube.com/watch?v=…"></textarea><p class="hint">Up to 3 references total, files and links combined. Public accessible videos only. YouTube sources are downloaded with yt-dlp for measured analysis.</p><p class="hint">Analyze sends the selected videos to Google Gemini using your saved API keys and consumes API quota. This does not generate Flow clips. Sampled video analysis can miss very brief events; inferred and unknown details stay labelled.</p>`)}
 ${panel('YouTube channel','Analyze one format at a time; choose channel analysis OR the direct references above.','02',`<div class="form-grid three">${field('Channel URL','reverseChannelUrl','',{placeholder:'https://www.youtube.com/@channel'})}${field('Video format','reverseChannelFormat','shorts',{items:[{id:'shorts',name:'Shorts only'},{id:'videos',name:'Long videos only'}]})}${field('References to analyze','reverseChannelCount',5,{type:'number',min:1,max:10})}${field('Selection','reverseChannelSelection','auto',{items:[{id:'auto',name:'Auto-select popular + recent'},{id:'manual',name:'Choose videos manually'}]})}</div><input id="reverseChannelInventory" type="hidden"><div class="buttons"><button type="button" class="button" id="reverse-channel-discover">Discover / preview videos</button><button type="button" class="button" id="reverse-channel-clear">Clear channel</button></div><p class="hint" id="reverse-channel-status">Default: 5 references, roughly 3 popular and 2 recent. Popularity is ranked within up to 50 discovered candidates, not the entire channel. Discovery uses yt-dlp; Gemini quota is used only when Analyze runs.</p><div id="reverse-channel-list"></div>`)}
 ${panel('Build your preset','Reference length is measured separately. Choose output clip count and duration; defaults to eight clips of eight seconds.','02',`<div class="form-grid three">${field('Preset name','reverseName','',{placeholder:'My emotional 3D series'})}${field('Output clips','reverseClips',8,{type:'number',min:1})}${field('Seconds per clip','reverseSeconds',8,{items:['4','6','8','10']})}${field('Output aspect','reverseAspect','9:16',{items:['9:16','16:9','1:1']})}${field('Speech mode','reverseMode','auto',{items:[{id:'auto',name:'Infer from references'},{id:'silent_visual',name:'Silent visual / nonverbal'},{id:'narrated_visual',name:'Offscreen narration'},{id:'dialogue',name:'Character dialogue'}]})}${field('Analysis sampling','reverseFps','4',{items:[{id:'2',name:'2 fps — slower editing'},{id:'4',name:'4 fps — detailed (default)'},{id:'8',name:'8 fps — fast action / cuts'}]})}${field('Gemini model (optional)','reverseModel',bootstrap.defaults.geminiModel||'',{placeholder:'Use configured model chain'})}</div>${field('What to retain or change','reverseNotes','',{textarea:true,placeholder:'Retain animation and audio style; use original stories. Keep the recurring cast, but choose locations to suit each topic.'})}<div class="action-bar"><button type="button" id="reverse-analyze" class="button primary">Analyze videos →</button><button type="button" class="button danger" data-stop-lane="writer">Stop analysis</button></div><p class="hint">Each reference receives two media passes, followed by synthesis and quality review. Completed stages resume by file content and settings. Output: measured metadata, timestamped shots, characters, locations, acting, camera, rendering, color, lighting, graphics, editing, audio, BGM, hooks, retention, continuity, uncertainties and reference-image prompts.</p>`)}
 ${panel('Saved analyses & results','Refresh after the analysis finishes. Review the evidence before saving the preset.','03',`<div class="buttons"><select id="reverse-runs" aria-label="Saved analyses"></select><button type="button" class="button" id="reverse-refresh">Refresh results</button></div><div class="form-grid">${field('Report / artifact','reverse-artifact','',{items:[]})}<div class="buttons"><button type="button" class="button" id="reverse-copy-report">Copy artifact</button><button type="button" class="button" id="reverse-export-report">Save artifact</button></div></div><p class="caption" id="reverse-status" role="status">No analysis selected.</p><textarea id="reverse-report" readonly spellcheck="false" aria-label="Analysis report"></textarea><details><summary>Review and save preset</summary><p class="hint">Edit the JSON and master prompt below. Saving adds a new preset to the dropdowns and Prompts tab. Existing preset IDs cannot be overwritten; use a new reference- ID for a revision. These presets support Import ready script with native clip audio.</p>${field('Preset JSON','reverse-preset','',{textarea:true})}${field('ChatGPT master prompt','reverse-master','',{textarea:true})}<div class="buttons"><button type="button" class="button" id="reverse-copy-master">Copy master prompt</button><button type="button" class="button primary" id="reverse-save" disabled>Save preset + master prompt</button></div></details>`)}</form>`;
}
async function loadReverseRun(){
 const id=$('reverse-runs')?.value,version=++reverseLoadVersion;if(!id)return;
 $('reverse-save').disabled=true;
 try{const result=await api('reverse-run?id='+encodeURIComponent(id));if(current!=='reverse'||version!==reverseLoadVersion)return;reverseLoaded=result;const files=Object.keys(result.files);$('reverse-artifact').innerHTML=files.map(f=>`<option value="${esc(f)}">${esc(f)}</option>`).join('');$('reverse-report').value=result.files[files[0]]||'No completed report yet. Stop/retry retains completed analysis stages.';$('reverse-preset').value=result.files['preset.json']||'';$('reverse-master').value=result.files['MASTER_PROMPT.txt']||'';$('reverse-save').disabled=!result.complete;$('reverse-status').textContent=(result.complete?'Complete · ':'Partial · ')+result.folder;
 }catch(e){toast(e.message,true);}
}
async function refreshReverseRuns(){try{const runs=await api('reverse-runs');if(current!=='reverse')return;const selected=$('reverse-runs').value;$('reverse-runs').innerHTML=runs.map(r=>`<option value="${r.id}">${esc(r.name)} · ${r.complete?'complete':'in progress / paused'}</option>`).join('');if(runs.some(r=>r.id===selected))$('reverse-runs').value=selected;await loadReverseRun();}catch(e){toast(e.message,true);}}
async function copyReverse(id){const input=$(id);try{await navigator.clipboard.writeText(input.value);toast('Copied.');}catch(_){input.focus();input.select();toast('Press Ctrl+C to copy.');}}
function bindReverse(){
 showReverseVideos();showReverseChannel();refreshReverseRuns();
 $('reverse-add').onclick=async()=>{try{const rows=reverseVideos();if(rows.length>=3)throw Error('Maximum three reference videos. Remove one first.');const file=await nativeBridge('choose_file','video');if(file&&!rows.includes(file)){$('reverseVideos').value=[...rows,file].join('\n');showReverseVideos();remember();}}catch(e){toast(e.message,true);}};
 $('reverse-video-list').onclick=e=>{const b=e.target.closest('[data-remove-reference]');if(!b)return;const rows=reverseVideos();rows.splice(Number(b.dataset.removeReference),1);$('reverseVideos').value=rows.join('\n');showReverseVideos();remember();};
 $('reverse-analyze').onclick=async()=>{
  const direct=[...reverseVideos(),...($('reverseYoutube')?.value||'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean)];
  const channel=$('reverseChannelUrl').value.trim();let inventory=reverseChannelInventory();
  if(channel&&direct.length)return toast('Use a channel OR direct video references. Clear the unused source first.',true);
  if(channel){
   if($('reverseChannelSelection').value==='manual'&&!inventory)return toast('Discover the channel and select videos first.',true);
   if(!inventory){
    const button=$('reverse-analyze');button.disabled=true;
    try{inventory=await api('reverse-channel',{reverseChannelUrl:channel,reverseChannelFormat:$('reverseChannelFormat').value,reverseChannelCount:$('reverseChannelCount').value});if(current!=='reverse')return;$('reverseChannelInventory').value=JSON.stringify(inventory);showReverseChannel();remember();}
    catch(e){toast(e.message,true);return;}finally{if(current==='reverse')button.disabled=false;}
   }
   const ids=inventory?.selectedIds||[];
   if(inventory&&(!ids.length||ids.length>10))return toast('Select 1–10 channel videos.',true);
   return runAction('reverse_video',{...payload(),videos:[],...(inventory?{reverseChannelId:inventory.id,reverseChannelSelectedIds:ids}:{})});
  }
  runAction('reverse_video',{...payload(),videos:direct});
 };
 $('reverse-channel-discover').onclick=async()=>{
  const button=$('reverse-channel-discover');button.disabled=true;$('reverse-channel-status').textContent='Discovering public channel videos…';
  try{const result=await api('reverse-channel',{reverseChannelUrl:$('reverseChannelUrl').value.trim(),reverseChannelFormat:$('reverseChannelFormat').value,reverseChannelCount:$('reverseChannelCount').value});
   if(current!=='reverse')return;$('reverseChannelInventory').value=JSON.stringify({...result,autoSelectedIds:result.selectedIds});showReverseChannel();remember();
  }catch(e){if(current==='reverse')$('reverse-channel-status').textContent=e.message;toast(e.message,true);}finally{if(current==='reverse')button.disabled=false;}
 };
 const clearChannel=()=>{$('reverseChannelInventory').value='';showReverseChannel();remember();};
 for(const id of ['reverseChannelUrl','reverseChannelFormat','reverseChannelCount'])$(id).addEventListener('change',clearChannel);
 $('reverse-channel-clear').onclick=()=>{$('reverseChannelUrl').value='';clearChannel();};
 $('reverse-channel-list').onchange=e=>{
  const box=e.target.closest('[data-channel-video]'),data=reverseChannelInventory();if(!box||!data)return;
  const selected=new Set(data.selectedIds);if(box.checked)selected.add(box.dataset.channelVideo);else selected.delete(box.dataset.channelVideo);
  if(selected.size>10){box.checked=false;return toast('Maximum 10 references.',true);}
  data.selectedIds=data.videos.filter(v=>selected.has(v.id)).map(v=>v.id);$('reverseChannelInventory').value=JSON.stringify(data);$('reverseChannelSelection').value='manual';showReverseChannel();remember();
 };
 $('reverse-refresh').onclick=refreshReverseRuns;$('reverse-runs').onchange=loadReverseRun;
 $('reverse-artifact').onchange=()=>{$('reverse-report').value=reverseLoaded?.files[$('reverse-artifact').value]||'';};
 $('reverse-copy-report').onclick=()=>copyReverse('reverse-report');$('reverse-copy-master').onclick=()=>copyReverse('reverse-master');
 $('reverse-export-report').onclick=()=>{const text=$('reverse-report').value;if(!text)return;const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'})),a=document.createElement('a');a.href=url;a.download=$('reverse-artifact').value||'analysis.txt';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
 $('reverse-save').onclick=async()=>{try{const result=await api('reverse-save',{id:reverseLoaded.id,preset:JSON.parse($('reverse-preset').value),master:$('reverse-master').value});bootstrap.presets=(await api('bootstrap')).presets;toast('Saved '+result.name+'. Available in preset selectors and Prompts.');}catch(e){toast(e.message,true);}};
}

function reverseChannelInventory(){try{return JSON.parse($('reverseChannelInventory')?.value||'null');}catch{return null;}}
function showReverseChannel(){
 const data=reverseChannelInventory(), list=$('reverse-channel-list');
 if(!list)return;
 const browseOpen=list.querySelector('details')?.open;
 if(!data){list.replaceChildren();$('reverse-channel-status').textContent='Choose a public channel and format, then discover candidates.';return;}
 const byId=new Map(data.videos.map(video=>[video.id,video]));
 const selected=new Set(data.selectedIds);
 const initial=data.autoSelectedIds||data.selectedIds;
 const popularLimit=Math.min(data.videos.filter(v=>v.views!=null).length,Math.ceil((data.requestedCount||initial.length)*0.6));
 const card=v=>{
  const position=initial.indexOf(v.id);
  const reason=selected.has(v.id)?($('reverseChannelSelection').value==='manual'?'Selected':position>=0&&position<popularLimit?'Popular pick':'Recent pick'):'';
  const thumbnail=/^[A-Za-z0-9_-]{11}$/.test(v.id)?`<img src="https://i.ytimg.com/vi/${v.id}/mqdefault.jpg" loading="lazy" alt="">`:'';
  const views=v.views==null?'Views unavailable':Number(v.views).toLocaleString()+' views';
  const duration=v.duration==null?'Duration unavailable':Math.round(v.duration)+'s';
  return `<article class="reverse-video-row"><input type="checkbox" aria-label="Select ${esc(v.title)}" data-channel-video="${esc(v.id)}" ${selected.has(v.id)?'checked':''}><a class="reverse-video-thumbnail" href="${esc(v.url)}" target="_blank" rel="noopener noreferrer" aria-label="Watch ${esc(v.title)}">${thumbnail}</a><div class="reverse-video-info"><b>${esc(v.title)}</b><small>${views} · ${duration}${reason?' · '+reason:''}</small><a href="${esc(v.url)}" target="_blank" rel="noopener noreferrer">Watch on YouTube</a></div></article>`;
 };
 const picks=data.selectedIds.map(id=>byId.get(id)).filter(Boolean);
 const others=data.videos.filter(v=>!selected.has(v.id));
 list.innerHTML=`<h3>Selected for analysis (${picks.length})</h3><div class="reverse-video-cards">${picks.map(card).join('')||'<p>No videos selected.</p>'}</div>${others.length?`<details ${browseOpen||$('reverseChannelSelection').value==='manual'?'open':''}><summary>Browse other candidates (${others.length})</summary><div class="reverse-video-cards">${others.map(card).join('')}</div></details>`:''}`;
 $('reverse-channel-status').textContent=data?data.channelName+' · '+data.selectedIds.length+' selected / '+data.videos.length+' candidates · '+data.selectionNote:'Choose a public channel and format. Auto selects popular/recent candidates; manual selection requires discovery first.';
}
