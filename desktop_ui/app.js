'use strict';
const surfaceParams = new URLSearchParams(window.location.search);
const dubbingOnly = surfaceParams.get('dubbing')==='1';
const writerOnly = !dubbingOnly&&surfaceParams.get('writer')==='1';
const vidsOnly = !dubbingOnly&&!writerOnly&&surfaceParams.get('vids')==='1';
const studioSurface = dubbingOnly?'dubbing':writerOnly?'writer':vidsOnly?'vids':'studio';
const token = document.querySelector('meta[name="app-session"]').content;
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const paths = {home:'M3 10l9-7 9 7v10H3z M9 20v-7h6v7',writer:'M4 4h12v16H4z M8 8h4 M8 12h4 M18 5l3 3-7 7-3 1 1-3z',agent:'M6 6h12v12H6z M9 10h.1 M15 10h.1 M9 14h6 M12 2v4 M2 9h4 M18 9h4',ingredients:'M8 3h8v6h5v6h-5v6H8v-6H3V9h5z',omni:'M4 4h16v16H4z M10 8l6 4-6 4z',library:'M3 5h7l2 3h9v12H3z',accounts:'M16 21v-3a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v3 M9 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M18 8a3 3 0 0 1 0 6 M19 17a3 3 0 0 1 3 3',settings:'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 2v3 M12 19v3 M2 12h3 M19 12h3 M5 5l2 2 M17 17l2 2 M5 19l2-2 M17 7l2-2',mcp:'M4 5h6v6H4z M14 13h6v6h-6z M10 8h4v8 M8 11v4h6'};
const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name] || paths.omni}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const names = {home:'Overview',writer:'Story Writer',agent:'Agent Mode',ingredients:'Ingredients',omni:'Single Clip Omni',manual:'Manual Jobs',library:'Story Library',vids:'Google Vids',editing:'Video Editing',audio:'Audio Settings',prompts:'Prompts',reverse:'Video Reverse Engineering',mcp:'MCP Integration',accounts:'Accounts',settings:'Settings'};
let bootstrap, library=[], accounts={accounts:[]}, preferences={}, current='home', selectedJob='', cursor=0, logLines=[], knownJobs=[], promptData=[], toastTimer;
const forms = {};
const logView=StudioLogView.create($('log'));let logPaused=false;
async function api(path, data){
 const response=await fetch('/api/'+path,{method:data===undefined?'GET':'POST',headers:{'X-Session-Token':token,'X-Studio-Surface':studioSurface,...(data===undefined?{}:{'Content-Type':'application/json'})},body:data===undefined?undefined:JSON.stringify(data)});
 const result=await response.json().catch(()=>null);
 if(!response.ok)throw Error(result?.detail||`Studio request failed (HTTP ${response.status}).`);
 if(result===null)throw Error('Studio returned an invalid response.');
 return result;
}
function applyTheme(value,save=false){const theme=['crimson','ember','matte','lime'].includes(value)?value:'crimson';document.documentElement.dataset.theme=theme;$('theme-picker').value=theme;preferences.theme=theme;if(save)api('preferences',{...preferences,forms,current}).catch(e=>toast(e.message,true));}
$('theme-picker').onchange=()=>applyTheme($('theme-picker').value,true);
$('studio-update').onclick=async()=>{
 const button=$('studio-update');
 button.disabled=true;
 button.textContent='Updating…';
 try {
  const result=await api('studio/update',{});
  if(result.restart_required && window.pywebview?.api){
   toast('Update downloaded. Restarting Studio…');
   await nativeBridge('restart_after_update');
  } else {
   toast(result.restart_required?'Update downloaded. Restart Studio to load it.':result.message);
  }
 } catch(e) {
  toast(e.message,true);
 } finally {
  button.textContent='Update';
  button.disabled=false;
 }
};
function toast(message,error=false){$('toast').textContent=message;$('toast').className=error?'error':'';$('toast').style.display='block';clearTimeout(toastTimer);toastTimer=setTimeout(()=>{$('toast').style.display='none';},6500);}
function confirmAction(title,text){return new Promise(resolve=>{const dialog=$('confirm-dialog');$('confirm-title').textContent=title;$('confirm-text').textContent=text;$('confirm-yes').onclick=()=>{dialog.close();resolve(true);};$('confirm-no').onclick=()=>{dialog.close();resolve(false);};dialog.oncancel=()=>resolve(false);dialog.showModal();});}
function field(label,id,value,options={}){
 let control=options.items?`<select id="${id}">${options.items.map(x=>{const [v,n]=typeof x==='string'?[x,x]:[x.id,x.name];return `<option value="${esc(v)}" ${String(v)===String(value)?'selected':''}>${esc(n)}</option>`;}).join('')}</select>`:options.textarea?`<textarea id="${id}" placeholder="${esc(options.placeholder||'')}">${esc(value)}</textarea>`:`<input id="${id}" type="${options.type||'text'}" value="${esc(value)}" ${options.min!==undefined?`min="${options.min}"`:''} placeholder="${esc(options.placeholder||'')}">`;
 if(options.browse)control=`<div class="input-row">${control}<button class="button" data-browse="${id}" data-kind="${options.browse}">Browse</button></div>`;
 return `<div class="field ${options.full?'full':''}"><label for="${id}">${label}</label>${control}${options.hint?`<small>${options.hint}</small>`:''}</div>`;
}
function favoritePresets(){return new Set(bootstrap.favoritePresets||[]);}
function presetPicker(label,id){
 return field(label,id,'',{items:[]})+field('Show presets','presetListFilter','all',{items:[{id:'all',name:'All presets'},{id:'favorites',name:'Favorites only'}]})+
  field('Sort presets','presetListSort','default',{items:[{id:'default',name:'Default order'},{id:'az',name:'Name A–Z'},{id:'za',name:'Name Z–A'},{id:'recent',name:'Last generated · newest first'},{id:'oldest',name:'Last generated · oldest first'}]})+
  '<div class="field"><button type="button" class="button" id="toggle-preset-favorite">Add to favorites</button></div>';
}
function bindPresetPicker(){
 const id=current==='writer'?'preset':current==='prompts'?'masterPreset':'queuePreset';
 const select=$(id),button=$('toggle-preset-favorite');
 if(!select||!button)return;
 const filter=$('presetListFilter'),sort=$('presetListSort'),queue=id==='queuePreset';
 const presets=[...bootstrap.presets];
 const known=new Set(presets.map(p=>p.id));
 const dates=new Map();
 for(const story of library){
  const key=queueStoryPreset(story);
  dates.set(key,Math.max(dates.get(key)||0,story.generatedAt||0));
  if(queue&&!known.has(key)){presets.push({id:key,name:story.preset||key});known.add(key);}
 }
 if(id==='masterPreset')presets.push({id:'video-reverse-engineering',name:'Video Reverse Engineering (AI Studio)'});
 const syncButton=()=>{
  const starred=favoritePresets().has(select.value);
  button.disabled=!bootstrap.presets.some(p=>p.id===select.value);
  if(id==='preset')$('write-stories').disabled=!select.value;
  button.textContent=starred?'Remove from favorites':'Add to favorites';
  button.setAttribute('aria-pressed',String(starred));
 };
 const refresh=(preferred=select.value)=>{
  const favorites=favoritePresets();
  const options=presets.filter(p=>filter.value!=='favorites'||favorites.has(p.id));
  if(sort.value==='az'||sort.value==='za')options.sort((a,b)=>(sort.value==='az'?1:-1)*a.name.localeCompare(b.name));
  if(sort.value==='recent'||sort.value==='oldest')options.sort((a,b)=>{
   const first=dates.get(a.id)||0,second=dates.get(b.id)||0;
   return Number(!first)-Number(!second)||((sort.value==='recent'?second-first:first-second))||a.name.localeCompare(b.name);
  });
  select.innerHTML=(queue?`<option value="">${filter.value==='favorites'?'All favorite presets':'All presets'}</option>`:options.length?'':'<option value="">No favorite presets</option>')+
    options.map(p=>`<option value="${esc(p.id)}">${favorites.has(p.id)?'★ ':''}${esc(p.name)}</option>`).join('');
  if([...select.options].some(o=>o.value===preferred))select.value=preferred;
  syncButton();
 };
 refresh(forms[current]?.[id]??(id==='preset'?bootstrap.defaults.preset:''));
 const onChange=select.onchange;
 select.onchange=()=>{syncButton();onChange?.();};
 const update=()=>{refresh();select.onchange();remember();};
 filter.onchange=sort.onchange=update;
 button.onclick=async()=>{
  const preset=select.value;
  if(!preset)return;
  button.disabled=true;
  try{bootstrap.favoritePresets=await api('preset-favorites',{preset,selected:!favoritePresets().has(preset)});if(button.isConnected)update();}
  catch(e){toast(e.message,true);}
  finally{if(button.isConnected)syncButton();}
 };
}
function toggle(id,label,value,hint=''){return `<label class="toggle-row" for="${id}"><input id="${id}" type="checkbox" ${value?'checked':''}><span>${label}${hint?`<small>${hint}</small>`:''}</span></label>`;}
function heading(title,subtitle,eyebrow='CREATE WITH INTENTION',right=''){return `<div class="page-heading"><div><span class="eyebrow">${eyebrow}</span><h1>${title}</h1><p>${subtitle}</p></div>${right}</div>`;}
function panel(title,subtitle,step,body){return `<section class="panel"><div class="panel-title"><span class="step">${step}</span><div><h2>${title}</h2><small>${subtitle}</small></div></div>${body}</section>`;}
function renderNav(){ $('navigation').innerHTML=Object.keys(names).filter(key=>!['ingredients','omni'].includes(key)&&(!writerOnly||['writer','prompts'].includes(key))&&(!dubbingOnly||key==='audio')&&(!vidsOnly||['vids','accounts'].includes(key))).map(key=>`<button class="nav-item ${key===current||(key==='agent'&&current==='ingredients')?'active':''}" data-view="${key}">${icon(key)}<span>${dubbingOnly?'Dubbing':key==='agent'?'Generation':names[key]}</span>${key==='omni'?'<span class="nav-count">5×</span>':''}</button>`).join('');}
function remember(){
 const form=$('view-form');if(form){const data={};form.querySelectorAll('input,textarea,select').forEach(el=>{if(!['apiKeys','heygen-key'].includes(el.id)&&el.type!=='password'&&el.type!=='file'&&!el.hasAttribute('data-queue-story')&&!el.hasAttribute('data-mcp-story'))data[el.id]=el.type==='checkbox'?el.checked:el.value;});data.queue=[...form.querySelectorAll('[data-queue-story]:checked')].map(el=>el.value);data.mcpStories=[...form.querySelectorAll('[data-mcp-story]:checked')].map(el=>el.value);forms[current]=data;}
 preferences={...preferences,forms,current};api('preferences',preferences).catch(()=>{});
}
function restore(){const values=forms[current]||{};for(const [id,value] of Object.entries(values)){const el=$(id);if(!el)continue;if(id.startsWith('mode-toggle-')||id==='edit-cleanup_after_edit')continue;if(current==='settings'&&id.startsWith('global'))continue;if(['agent','ingredients','omni'].includes(current)&&['model','aspect','resolution','downloadVersion','seconds','cdp','manualBatchSize'].includes(id))continue;if(el.type==='checkbox')el.checked=value;else if(el.id==='seconds'&&el.tagName==='SELECT'&&!Array.from(el.options).some(o=>o.value===String(value)))el.value='8';else el.value=value;}if(current==='mcp'){const selected=new Set(values.mcpStories||[]);document.querySelectorAll('[data-mcp-story]').forEach(el=>el.checked=selected.has(el.value));} if(current==='writer')setSource($('source').value);}
function navigate(view){if(vidsOnly&&!['vids','accounts'].includes(view))view='vids';if(dubbingOnly)view='audio';if(view==='omni')view='agent';if(writerOnly&&!['writer','prompts'].includes(view))view='writer';remember();current=view in names?view:'home';render();preferences.current=current;api('preferences',{...preferences,forms,current}).catch(()=>{});window.scrollTo(0,0);}
function render(){if(current==='omni')current='agent';$('main').classList.toggle('audio-settings-view',current==='audio');renderNav();$('breadcrumb').textContent=dubbingOnly?'Dubbing':names[current];if(current==='home')renderHome();else if(current==='writer')renderWriter();else if(['agent','omni','ingredients'].includes(current))renderGeneration();else if(current==='manual')renderManualJobs();else if(current==='library')renderLibrary();else if(current==='vids')renderGoogleVids();else if(current==='editing')renderVideoEditing();else if(current==='audio')renderAudioSettings();else if(current==='prompts')renderPrompts();else if(current==='reverse')renderReverse();else if(current==='mcp')renderMcp();else if(current==='accounts')renderAccounts();else renderSettings();restore();bindView();bindPresetPicker();if($('masterPreset'))loadMasterPrompt();if($('queueFilter'))filterStoryQueue($('queueFilter').value);setupCardVisibility();setupGenerationTopControls();}
function setupGenerationTopControls(){
 const host=$('generation-top-controls');if(!host)return;
 host.replaceChildren();
 const visible=['agent','ingredients','omni'].includes(current);
 host.classList.toggle('hidden',!visible);host.closest('header')?.classList.toggle('generation-header',visible);
 if(!visible)return;
 for(const button of $('main').querySelectorAll('button[data-action="generate_queue"],button[data-action="generate"],button[data-action="retry"],button[data-stop-lane="flow"]'))host.append(button);
}
function setupCardVisibility(){StudioCompactLayout.apply($('main'),current);preferences.cardVisibility=preferences.cardVisibility||{};StudioCardVisibility.install($('main'),{view:current,states:preferences.cardVisibility,onChange:()=>api('preferences',{...preferences,forms,current}).catch(()=>{})});}
function table(rows,compact=false){return `<div class="table-wrap"><table class="story-table"><thead><tr><th>STORY</th><th>CLIPS</th><th>DOWNLOADED</th><th></th></tr></thead><tbody>${rows.map(s=>`<tr><td><strong>${esc(s.title)}</strong><small>${esc(s.preset||'Story package')} · ${s.provider==='google_vids'?'Google Vids':'Veo 3'} · ${s.duration}s</small></td><td>${s.scenes}</td><td><span class="tag">${s.downloaded} / ${s.scenes}</span></td><td><button class="button small" data-story="${esc(s.path)}">${compact?'Open story':'View prompts'}</button></td></tr>`).join('')}</tbody></table>${rows.length?'':'<div class="empty">Your finalized stories will appear here.</div>'}</div>`;}
function renderHome(){
 const total=library.reduce((n,s)=>n+s.scenes,0);
 $('main').innerHTML=heading('A little idea. A whole new story.','Write, generate and finish your videos in one creative workspace.','WELCOME TO YOUR STUDIO')+
 `<section class="hero"><div><span class="eyebrow">FROM IDEA TO FINAL CUT</span><h2>Make something worth watching.</h2><p>Give your story a voice. Choose your characters, build each scene, and bring everything together.</p><button class="button primary" data-view="writer">＋ Write a new story</button></div><div class="hero-art" aria-hidden="true"><span class="spark">✧</span><div class="art-card"><div class="art-screen">✦</div><div class="art-line"></div><div class="art-line short"></div></div><div class="art-card front"><div class="art-screen">▷</div><div class="art-line"></div><div class="art-line short"></div></div></div></section>`+
 `<div class="stats">${[[library.length,'Stories in your library','library'],[total,'Scenes ready to create','omni'],[accounts.accounts.length,'Connected account profiles','accounts']].map(([n,label,i])=>`<div class="stat"><div class="stat-icon">${icon(i)}</div><div><strong>${n}</strong><small>${label}</small></div></div>`).join('')}</div>`+
 `<div class="section-head"><h2>Choose your creative flow</h2><span class="caption">Your existing engines, a fresh workspace</span></div><div class="workflow-cards">${[['agent','Let the agent build','Generate your story in saved batches with Flow Agent.'],['ingredients','Build with continuity','Start with your references, then extend the conversation.'],['omni','One scene at a time','Five standalone clips per group. Upscaled downloads.']].map(([v,title,body])=>`<button class="workflow-card" data-view="${v}"><span class="go">↗</span><div class="stat-icon">${icon(v)}</div><h3>${title}</h3><p>${body}</p></button>`).join('')}</div>`+
 `<div class="section-head"><h2>Recently written</h2><button data-view="library">View all stories →</button></div>`+table(library.slice(0,4),true);
}
function writerNumber(label,id,value,choices,min){
 const items=[...choices.map(String),{id:'custom',name:'Custom'}];
 return field(label,id+'Choice',String(value),{items})+field('Custom '+label.toLowerCase(),id,value,{type:'number',min});
}
function bindWriterNumbers(){
 for(const [id,max] of [['clips',500],['seconds',15]]){
  const input=$(id),select=$(id+'Choice');
  input.max=String(max);
  const sync=()=>input.closest('.field').classList.toggle('hidden',select.value!=='custom'||select.disabled);
  select.value=[...select.options].some(option=>option.value===input.value)?input.value:'custom';
  select.onchange=()=>{
   if(select.value!=='custom')input.value=select.value;
   sync();updateWriterDuration();remember();
   if(select.value==='custom'){input.focus();input.select();}
  };
  input.oninput=updateWriterDuration;
  const fixed=id==='seconds'&&$('writerProvider').value==='google_vids';
  select.disabled=fixed||(id==='clips'&&$('source').value==='script');
  select.closest('.field').classList.toggle('hidden',fixed||select.disabled);
  sync();
 }
}
function renderWriter(){
 const d=bootstrap.defaults;
 $('main').innerHTML=heading('Every video starts with a story.','Write from an idea or a reference video. Keep creating while your clips generate.','STORY WRITER',writerOnly?'':'<button type="button" class="button" data-open-writer>Open separate Story Writer ↗</button>')+
 `<form id="view-form">${field('Write for','writerProvider','veo3',{items:[{id:'veo3',name:'Veo 3'},{id:'google_vids',name:'Google Vids'}]})}<input id="source" type="hidden" value="ideas"><div class="segmented"><button type="button" data-source="ideas" class="selected">Title & details</button><button type="button" data-source="links">Video links</button><button type="button" data-source="script">Import ready script</button></div>`+
 panel('Your starting point','One idea, or a batch of stories', '01',
 `<div id="ideas-field">${field('Title on the first line, then your details','ideas','',{textarea:true,placeholder:'STORY 1\nA peaceful home begins with trust\nA gentle conversation about small promises and mutual respect.\n\nSTORY 2\nAnother title\nDetails for the second story…',hint:'Batch format: STORY 1 on its own line, title on the next line, then details. Repeat with STORY 2, STORY 3… Click Write stories once. The selected preset and clip count apply to EACH story.'})}</div><div id="links-field" class="hidden">${field('Reference video links','links','',{textarea:true,placeholder:'https://www.youtube.com/shorts/…\nOne link per line',hint:'The requested source link is sent with each writing job.'})}<div class="options-grid">${toggle('matchSource','Match each source video duration',true,'Manual clip count applies when this is off.')}</div></div>`)+
 `<div id="script-field" class="hidden">${panel('Import ready script','Create story files locally without Gemini or API writing','01',`<div class="buttons"><button type="button" class="button" id="attach-ready-txt">Attach TXT file</button><button type="button" class="button" data-action="preflight_script">Validate / Preview import</button><input type="file" id="ready-txt-file" accept=".txt,.json,text/plain,application/json" hidden><span id="ready-txt-name" class="caption" role="status">Or paste your scripts below.</span></div>`+field('Thumbnail source folder (optional — matching story-title images)','readyThumbnailFolder','',{browse:'folder',full:true})+field('Paste one or more complete scripts','readyScript','',{textarea:true,placeholder:'Story 1\nTitle: Who Stole My Blanket?\nClip seconds: 8\nSetting: A cozy living room with two dog beds.\n\nClip 1:\nAction: Sarah tilts her head toward SAM.\nSarah: "You stole my blanket again."\nSAM: "I was keeping it warm for you."',hint:'Dialogue: Title:, Setting:, Clip N:, Action:, Sarah:/SAM:. Fern: Title:, Story brief:, Sources:, Narration:, timed Shot N:, Sound:; variable number of clips; choose 3–15 whole seconds each and cover the full duration with timed shots. Zack D / Intimacy Health 3D: Title:, Preset:, Production profile: zetomate-flex, Clip seconds:, Estimated duration:, Characters:, Locations:, Continuity:, then Clip N:, Narration:, one to four timed Shot N: fields covering the full clip, Effect:, Sound:. The script controls clip count and duration. Supports Sarah/SAM dialogue, Zack D timed shots, 3D Motivational Red vs Green, and Heartwarming Cat. Heartwarming Cat: Clip seconds: [4, 6, 8 or 10], Start state:, timed Shot N:, End state:, Audio: per clip, no Narration or dialogue; next Start state exactly repeats previous End state. Motivational: any positive clip count with 3–15 whole seconds per clip; Left label:, Right label:, Footer start:, Footer end:, then Narration:, Start state:, Action:, End state:, Sound: per clip. Use 16:9 for the recommended wide layout. No AI writing or generation credits.'}))}</div>`+
 panel('Make it yours','Style, pacing and writing method','02',`<div id="writer-production-controls" class="form-grid writer-production-grid">${presetPicker('Style preset','preset')}${field('Writing method','transport',d.transport,{items:[{id:'web',name:'AI Studio browser'},{id:'api',name:'Gemini API'},{id:'auto',name:'API → browser fallback'}]})}${field('Format','aspect',d.aspect,{items:['9:16','16:9','1:1','Flow']})}${writerNumber('Number of clips','clips',8,[1,3,5,6,7,8,10],1)}${writerNumber('Seconds per clip','seconds',8,[4,6,8,10,15],3)}${field('Manual batch resolution','manualResolution','360p',{items:['360p','720p','1080p']})}${field('Gemini model (optional)','geminiModel',d.geminiModel,{placeholder:'Use the saved model'})}</div><div class="hint"><b id="duration-summary">8 clips × 8 seconds = 64 seconds.</b> Manual batch resolution is saved with each story and applies only to its copy/paste prompts. Browser writing produces up to 20 prompts per call. Interrupted writing restores completed calls from disk.</div>`)+
 `<div class="action-bar"><div class="buttons"><button type="button" class="button primary" data-action="write" id="write-stories">✦ Write stories</button><button type="button" class="button primary hidden" id="import-script" data-action="import_script">Import script → story files</button><button type="button" class="button" data-action="retry">Retry / Continue</button><button type="button" class="button" data-action="aistudio">Open AI Studio</button><button type="button" class="button danger" data-stop-lane="writer">Stop writing</button></div><span class="caption">Writing uses a separate job queue</span></div>`+
 `<details><summary>Finalize a saved analysis</summary><div class="panel"><div class="form-grid">${field('Saved content-map JSON','analysis','',{browse:'analysis',full:true})}</div><button type="button" class="button" data-action="finalize">Finalize story package</button></div></details></form>`;
}
function updateWriterDuration(){if(!$('duration-summary'))return;
 if($('writerProvider').value==='google_vids'){
  const count=Number($('clips').value)||1;
  $('duration-summary').textContent=$('source').value==='script'?'Google Vids JSON · 15s opening + 10s per continuation.':`15s opening + ${count-1} × 10s Extend = ${15+(count-1)*10}s.`;
  return;
 }$('duration-summary').textContent=$('source').value==='script'?StudioScriptPreview.preview($('readyScript').value,Number($('seconds').value)||8):$('source').value==='links'&&$('matchSource').checked?'Duration and clip count will follow each source video.':`${Number($('clips').value)||0} clips \u00d7 ${Number($('seconds').value)||0} seconds = ${(Number($('clips').value)||0)*(Number($('seconds').value)||0)} seconds.`;}
function setSource(source){
 const vids=$('writerProvider').value==='google_vids';
 if(vids&&source==='links')source='ideas';
 document.querySelector('[data-source="links"]').classList.toggle('hidden',vids);
 document.querySelector('[data-action="preflight_script"]').classList.toggle('hidden',vids);
 $('readyScript').placeholder=vids?'Paste the Google Vids JSON, or enter its JSON file or package folder path.':'Paste a Veo 3 ready script.';
 $('source').value=source;$('ideas-field').classList.toggle('hidden',source!=='ideas');$('links-field').classList.toggle('hidden',source!=='links');$('script-field').classList.toggle('hidden',source!=='script');$('write-stories').classList.toggle('hidden',source==='script');$('import-script').classList.toggle('hidden',source!=='script');for(const id of ['clipsChoice','transport','geminiModel']){$(id).disabled=source==='script';$(id).closest('.field').classList.toggle('hidden',source==='script');}document.querySelectorAll('[data-source]').forEach(b=>b.classList.toggle('selected',b.dataset.source===source));bindWriterNumbers();updateReadyProfileVisibility();updateWriterDuration();}
function updateReadyProfileVisibility(){} // Zack imports now follow the selected script duration and clip count.
function renderGenerationModeColumns(){
 const form=$('view-form');
 const active=[...form.querySelectorAll(':scope > .panel')].find(p=>p.querySelector('h2')?.textContent==='Story & project');
 if(!active)return;
 const wrap=document.createElement('div');wrap.className='generation-mode-columns';form.insertBefore(wrap,active);
 for(const mode of ['agent','ingredients']){
  const enabled=current===mode,saved=forms[mode]||bootstrap.workflowDefaults[mode]||{};
  const column=document.createElement('section');column.className='generation-mode-column'+(enabled?' active':' inactive');
  column.innerHTML=`<div class="generation-mode-heading"><h2>${mode==='agent'?'Agent Mode':'Ingredients Mode'}</h2><label class="generation-mode-switch"><input type="checkbox" id="mode-toggle-${mode}" data-generation-mode="${mode}" ${enabled?'checked':''}><span>${enabled?'ON':'OFF'}</span></label></div>`;
  if(enabled)column.append(active);
  else column.insertAdjacentHTML('beforeend',panel('Story & project','Enable this mode to select its story and project. Its saved inputs stay separate.','01',`<fieldset disabled class="inactive-story-fields"><div class="form-grid">${field('Story package','inactive-'+mode+'-story',saved.story||'',{full:true})}${field('Flow project URL','inactive-'+mode+'-project',saved.project||'',{full:true})}${field('From scene','inactive-'+mode+'-from',saved.from||1,{type:'number'})}${field('To scene (blank = last)','inactive-'+mode+'-to',saved.to||'',{type:'number'})}</div></fieldset>`));
  wrap.append(column);
 }
}

function queueStoryPreset(story){const raw=story.presetId||story.preset||'unknown';const normal=String(raw).trim().toLowerCase();return bootstrap.presets.find(p=>p.id.toLowerCase()===normal||p.name.trim().toLowerCase()===normal)?.id||raw;}
function renderGeneration(){
 const flowStories=library.filter(story=>story.provider!=='google_vids');
 const d=bootstrap.defaults, omni=current==='omni', ing=current==='ingredients';
 const video=bootstrap.globalWorkflow;if(!omni)preferences.generationMode=current;
 const storyDefault=preferences.selectedStory||d.story;
 const titles={agent:['Let your agent handle the scenes.','Generate saved batches, recover failed clips, and finish your story.'],omni:['Small batches. Clear control.','Five individual prompts, five-second intervals, and verified downloads in your selected size.'],ingredients:['Keep the conversation flowing.','Prepare your references, create the opening clip, and extend with continuity.']};
 const [title,subtitle]=titles[current];
 $('main').innerHTML=heading(title,subtitle,names[current].toUpperCase())+`<form id="view-form">`+
 panel('Story & project','Choose the story you want to bring to life','01',`<div class="form-grid">${field('Story package','story',storyDefault,{browse:'story',full:true,placeholder:'Choose a story JSON from your library'})}${field('Flow project URL','project',d.project,{full:true,placeholder:'https://flow.google.com/project/…',hint:'Reuse the same project to continue a saved run.'})}${field('From scene','from',1,{type:'number',min:1})}${field('To scene (blank = last)','to','',{type:'number',min:1})}</div><div id="story-info" class="story-meta"></div>`)+
 `<div class="shared-video-summary">Shared video settings: <strong>${esc(video.videoModel)} · ${esc(video.videoAspect)} · ${esc(video.videoResolution)} · ${esc(video.videoDownloadVersion)}</strong><span class="caption">Saved stories use their own clip duration.</span><button type="button" class="button small" data-view="settings">Edit in Settings</button></div>`+
 `${[['model',video.videoModel],['aspect',video.videoAspect],['resolution',video.videoResolution],['downloadVersion',video.videoDownloadVersion],['seconds',video.videoSeconds],['cdp',video.automationCdp],['manualBatchSize',video.agentPromptsPerBatch]].map(([id,value])=>`<input type="hidden" id="${id}" value="${esc(value)}">`).join('')}`+
 panel('References & finishing','Choose how this run should use your project','03',`<div class="options-grid">${current==='agent'?toggle('fullVoiceoverFirstEnabled','Full Voiceover First — new',false,'Record natural narration for English and selected languages before generating shared visuals. Select narrated saved stories, then Generate story batch.')+toggle('audioFirstEnabled','Audio First batch',false,'Prepare external narration before generating the selected story batch. Native remains the default; single-scene preparation is at the end of Settings.')+toggle('deferDubbing','English now, dub later',false,'Audio First batches export the English video first. Supplied translations stay pending in Audio Settings.'):''}${ing?toggle('lastFrameIngredients','Last-frame Ingredients mode',false,'Generate separate clips using the previous clip’s last frame and character references.'):''}${toggle('usePresetRefs','Use selected preset’s saved reference images',bootstrap.referenceLibrary?.modes[current]!==false,'Upload matching names from its folder; generate missing characters and locations.')}${toggle('reuseRefs','Use references already in this project',true,'Skip reference preparation when resuming.')}${toggle('genRefs','Make reference images first',false,'Generate and rename the cast and location.')}${toggle('newProject','Create a new project',false,'Use for a fresh run, not for resuming.')}${toggle('download',omni?'Download clips between groups':'Download clips when finished',true,'Verified existing files are skipped.')}${toggle('join','Join after verified downloads',false,'Uses the resolved story order in the manifest.')}${omni?toggle('simple','Use simple prompts when available',true):toggle('refsOnClip1','Attach references to opening clip',true)}</div><div class="hint">${omni?'<b>Five at a time.</b> Submit individually, wait for the group, and download older completed scenes while the next group generates. References attach to every clip.':ing?'<b>Continuity.</b> Scene 1 uses references. Later clips use Extend; resuming after scene 1 keeps the existing project.':'<b>Safe resume.</b> Completed batches are preserved. Failed-clip recovery does not repeat the whole conversation.'}</div>`)+
 `<div class="action-bar"><div class="buttons"><button type="button" class="button primary" data-action="generate_queue">Generate story batch</button><button type="button" class="button" data-action="retry">Retry / Continue batch</button><button type="button" class="button primary" data-action="generate">▷ Generate clips</button><button type="button" class="button" data-action="retry">Retry / Continue</button><button type="button" class="button" data-action="refs">Prepare references only</button><button type="button" class="button danger" data-stop-lane="flow">Stop generation</button>${current==='agent'?'<button type="button" class="button" data-action="build">Build prompts</button>':''}</div><span class="caption">${video.generationOnly?'Generation only ON — finishing deferred':'Generation spends Flow credits'}</span></div>`+
 `<details open><summary>Generate multiple saved stories</summary><div class="panel">${current==='agent'?'<p class="footer-note">Audio First uses the voiceover options saved in Audio Settings. For batch generation with local recordings, choose the manifest under Audio Settings → Voiceover.</p>':''}<p>Tick the stories you want to generate. They run one at a time, in the order listed. Each gets its own new project and output folder. Model, aspect, resolution and finishing options apply to every story; each saved story keeps its own clip duration.</p><input id="queueFilter" type="hidden" value="available"><div class="saved-story-filters" role="group" aria-label="Saved story filters">${field('Search stories','queueSearch','',{type:'search',placeholder:'Enter words from the title'})}${presetPicker('Filter by preset','queuePreset')}</div><div class="segmented saved-story-status" role="group" aria-label="Story status">${[['available','Available',flowStories.filter(s=>!s.manualJob&&!s.incomplete&&!s.done&&!s.generationOnlyPending).length],['done','Already done',flowStories.filter(s=>!s.manualJob&&!s.incomplete&&s.done&&!s.generationOnlyPending).length],['generation_only','Generation only',flowStories.filter(s=>!s.manualJob&&!s.incomplete&&s.generationOnlyPending).length],['incomplete','Incomplete',flowStories.filter(s=>!s.manualJob&&s.incomplete).length],['manual_job','Manual job',flowStories.filter(s=>s.manualJob).length],['all','All',flowStories.length]].map(([value,label,count])=>`<button type="button" data-queue-filter="${value}">${label} (${count})</button>`).join('')}</div><div class="saved-story-deferred"><button type="button" class="button primary" data-action="resume_generations">Resume only generations</button><small>Choose Generation only below, filter by preset, then tick stories. Uses each saved Gmail/project; no new generation.</small></div><small class="footer-note">Already done: all clips downloaded, or a final video saved. Changing status or preset clears selections hidden by the filter.</small><div class="story-queue">${flowStories.map((s,i)=>`<label class="toggle-row" data-queue-row data-manual-job="${Boolean(s.manualJob)}" data-incomplete="${Boolean(s.incomplete)}" data-title="${esc(s.title)}" data-preset="${esc(queueStoryPreset(s))}" data-done="${s.done?'true':'false'}" data-generation-only="${s.generationOnlyPending?'true':'false'}"><input type="checkbox" id="queue-story-${i}" data-queue-story value="${esc(s.path)}" ${s.incomplete||s.manualJob?'disabled':''} ${!s.manualJob&&!s.incomplete&&(forms[current]?.queue||[]).includes(s.path)?'checked':''}><span>${esc(s.title)}<small>${s.scenes} clips × ${s.clipSeconds||8}s = ${s.duration}s · ${esc(s.preset||'Saved story')} · ${esc(s.manualJob?'Manual job':s.incomplete?'Incomplete':s.completion||'Available')} · Languages: ${esc((s.languages?.length?s.languages:['English']).join(', '))}${s.generationOnlyPending?' · '+esc(s.generationAccount):''}</small></span><button type="button" class="button small" data-story-done="${esc(s.path)}" data-done-value="${s.manuallyDone?'false':'true'}">${s.manuallyDone?'Undo manual done':'Move to already done'}</button>${s.manualJob?`<button type="button" class="button small" data-open-manual-job="${esc(s.path)}">Open in Manual Jobs</button>`:`<button type="button" class="button small" data-move-manual="${esc(s.path)}">Move to manual job</button>`}${!s.incomplete||s.manuallyIncomplete?`<button type="button" class="button small" data-story-incomplete="${esc(s.path)}" data-incomplete-value="${!s.manuallyIncomplete}">${s.manuallyIncomplete?'Undo manual incomplete':'Move to incomplete'}</button>`:''}</label>`).join('')||'<p>No saved stories yet. Write stories first.</p>'}</div><p id="queue-empty" class="hidden">No stories in this tab.</p>${toggle('batchGenRefs','Prepare reference images for each story',true,'Generate the character and location references in each new project. Also runs when Make reference images first above is enabled.')}<p id="queue-count" class="caption"></p></div></details>`+
 `<details open><summary>Downloads & final video</summary><div class="buttons action-bar"><button type="button" class="button" data-action="download">↓ Download clips</button><button type="button" class="button" data-action="order">Resolve clip order</button><button type="button" class="button dark" data-action="join">Join clips</button><button type="button" class="button primary" data-action="fix_join" title="Resolve narration order, then join only when every story scene is verified">Fix order &amp; Join</button><button type="button" class="button" data-action="export_excel">Export Excel</button></div></details>`+
 `${current==='agent'?`<details><summary>Generate a specific batch or selected clips</summary><div class="panel"><div class="form-grid">${field('Selection type','selectionType','batch',{items:[{id:'batch',name:'Batch number'},{id:'clips',name:'Clip numbers / ranges'}]})}<small>Prompts per batch are configured in Settings.</small>${field('Your selection','selection','1',{placeholder:'Batch 4, or clips 2,8,6 / 3-5'})}</div><div class="hint">Batch numbers use your chosen prompts per batch (size 3: batch 2 = clips 4–6). Starts from that batch and continues to the end. Clip-number selection generates the listed clips individually. Manual selection creates new versions even if those clips already exist.</div><div class="action-bar"><button type="button" class="button" data-action="manual">Generate selection</button><button type="button" class="button" data-action="retry_failed">Retry failed tiles only</button></div></div></details>`:''}`+
 `<details><summary>Project cleanup</summary><div class="panel"><p class="settings-note">Move video clips in the selected project to Flow Trash. Images, characters and local files are retained.</p><div class="action-bar"><button type="button" class="button danger" data-action="delete">Delete all video clips</button></div></div></details></form>`;
 const finishing=[...$('view-form').querySelectorAll(':scope > .panel')].find(p=>p.querySelector('h2')?.textContent==='References & finishing');if(finishing)finishing.classList.add('generation-finishing');
 if(!omni)renderGenerationModeColumns();
 updateStoryInfo(storyDefault);
}
async function updateStoryInfo(path){if(!$('story-info'))return;try{const s=await api('story?path='+encodeURIComponent(path));const defaultSeconds=bootstrap.globalWorkflow?.videoSeconds||8;const mismatch=Number(s.clipSeconds)!==Number(defaultSeconds);$('story-info').innerHTML=`<span class="tag">${s.scenes} clips × ${s.clipSeconds}s = ${s.duration}s</span><span class="caption">${esc(s.title)} · Languages: ${esc((s.languages?.length?s.languages:['English']).join(', '))}${mismatch?` · This saved story’s ${s.clipSeconds}s duration will be used (default setting: ${defaultSeconds}s).`:""}</span>`;}catch(_){$('story-info').textContent='Choose a finalized story package.';}}
let masterPromptLoad=0;
function renderManualJobs(){
 const unfinished=library.filter(s=>s.fullyComplete!==true&&s.completion!=='Final video saved'&&!s.internalRender);
 $('main').innerHTML=heading('Manual Jobs','Finish projects you generated manually: upscale, download, join and edit.','EXISTING PROJECTS')+
 `<form id="view-form">`+panel('Add a manual project','Link each project to its Gmail and saved story','01',
 `<div class="form-grid three">${field('Flow project URL','manualProject','',{placeholder:'https://flow.google.com/project/…'})}${field('Google account / Gmail','manualGmail','',{items:[{id:'',name:'Select saved account'},...accounts.accounts.filter(a=>a.email).map(a=>({id:a.email,name:a.email+' · '+a.label}))]})}${field('Saved story','manualStory','',{items:[{id:'',name:'Select matching story'},...unfinished.map(s=>({id:s.path,name:s.title+(s.completion?' · '+s.completion:'')}))]})}</div><p class="footer-note">Only unfinished stories are shown. Completed final videos are hidden; downloaded clips awaiting Join/Edit and pending language versions remain available.</p><button type="button" id="manual-add" class="button">Add to queue</button><p class="footer-note">Use the same saved story whose prompts you pasted manually. Clips need scene IDs in their source prompts, or identifiable narration for verified order. Name your project image <b>Thumbnail</b> for thumbnail download. The saved Gmail profile must have access to the project.</p>`)+
 panel('Finishing queue','Projects run one by one in this order','02',`<textarea id="manualJobs" hidden>${esc(forms.manual?.manualJobs||'[]')}</textarea><div id="manual-list"></div><div class="form-grid">${field('Download version','manualDownloadVersion','upscaled',{items:[{id:'upscaled',name:'Upscaled'},{id:'original',name:'Original'}]})}${toggle('manualApplyEditing','Apply enabled Video Editing settings after Join',true,'Uses the settings saved in Video Editing.')}</div><div class="buttons action-bar"><button type="button" class="button primary" data-action="manual_jobs">Start manual jobs</button><button type="button" class="button" data-action="retry">Retry / Continue</button><button type="button" class="button danger" data-stop-lane="flow">Stop</button></div><p class="footer-note">Uses the automation browser to access the selected accounts. This finishes existing videos; it does not submit generation prompts. Upscaling may use Flow credits. If a job fails, the queue stops and Retry continues the saved step.</p>`)+`</form>`;
}
function focusManualJob(story){
 const queue=JSON.parse($('manualJobs')?.value||'[]');
 const index=queue.findIndex(row=>row.story===story||row.libraryStory===story);
 if(index<0)return;
 const checkbox=document.querySelector(`[data-manual-enable="${index}"]`);
 checkbox?.focus();
 checkbox?.closest('.toggle-row')?.scrollIntoView({block:'nearest'});
}
function bindManualJobs(){
 const rows=()=>{try{return JSON.parse($('manualJobs').value||'[]');}catch{return [];}};
 const paint=()=>{
  const queue=rows().filter(r=>!r.libraryStory);
  for(const story of library.filter(s=>s.manualJob)){
   const saved=story.manualJob;
   if(!queue.some(r=>r.project===saved.project||r.story===saved.story))queue.push({...saved,enabled:rows().find(r=>r.libraryStory===saved.libraryStory)?.enabled});
  }
  $('manualJobs').value=JSON.stringify(queue);
  $('manual-list').innerHTML=queue.length?queue.map((r,i)=>`<div class="toggle-row"><input type="checkbox" aria-label="Enable manual job" data-manual-enable="${i}" ${r.enabled===false?'':'checked'}><span><b>${i+1}. ${esc(library.find(s=>s.path===r.story)?.title||r.story)}</b><small>${esc(r.gmail)} · ${esc(r.project)}</small></span><button type="button" class="button small" data-manual-remove="${i}">Remove</button></div>`).join(''):'<p>No projects added yet.</p>';
  $('manual-list').querySelectorAll('[data-manual-enable]').forEach(box=>box.onchange=()=>{
   const list=rows();list[Number(box.dataset.manualEnable)].enabled=box.checked;$('manualJobs').value=JSON.stringify(list);remember();
  });
  $('manual-list').querySelectorAll('[data-manual-remove]').forEach(b=>b.onclick=async()=>{
   try{
    const list=rows(),index=Number(b.dataset.manualRemove),row=list[index];
    if(row.libraryStory){await api('library/manual-job',{story:row.libraryStory,remove:true});await refreshData();}
    list.splice(index,1);$('manualJobs').value=JSON.stringify(list);paint();remember();
   }catch(e){toast(e.message,true);}
  });
 };
 $('manual-add').onclick=()=>{
  const row={project:$('manualProject').value.trim().replace(/\/$/,''),gmail:$('manualGmail').value,story:$('manualStory').value},list=rows();
  if(!/^https:\/\/flow\.google\.com\/project\/[\w-]+$/.test(row.project)||!row.gmail||!row.story){toast('Select Gmail, matching story and a valid project URL.',true);return;}
  const selected=library.find(s=>s.path===row.story);if(selected?.fullyComplete||selected?.completion==='Final video saved'||selected?.internalRender){toast('This story is already complete. Choose an unfinished story.',true);return;}
  const existing=list.find(r=>r.project===row.project||r.story===row.story);
  if(existing){
   if(existing.project!==row.project||existing.story!==row.story||existing.gmail.toLowerCase()!==row.gmail.toLowerCase()){
    focusManualJob(existing.story);
    toast('This story or project is already queued with different details.',true);
    return;
   }
   existing.enabled=true;
   $('manualJobs').value=JSON.stringify(list);
   paint();remember();focusManualJob(existing.story);
   toast('Existing manual job enabled.');
   return;
  }
  if(list.length>=50){toast('Maximum 50 projects per queue.',true);return;}
  list.push(row);$('manualJobs').value=JSON.stringify(list);$('manualProject').value='';paint();remember();
 };
 paint();
}
function renderPrompts(){
 $('main').innerHTML=heading('Master prompts','Choose a preset and copy its saved master prompt into ChatGPT.','PROMPT LIBRARY')+
 `<form id="view-form">${panel('Select preset','Choose story writing or channel creation for this preset.','01',`<div class="master-preset-fields">${presetPicker('Preset','masterPreset')+field('Master prompt type','masterPurpose',forms.prompts?.masterPurpose||'story',{items:[{id:'story',name:'Story writing'},{id:'channel',name:'Channel creation'}]})}</div>`)}
 ${panel('Master prompt','Copy the selected prompt into ChatGPT. Channel creation starts with name ideas.','02',`<div class="buttons"><button type="button" id="copy-master-prompt" class="button primary" disabled>Copy prompt</button><span id="master-prompt-status" role="status">Loading…</span></div><textarea id="master-prompt-text" readonly aria-label="Preset master prompt" spellcheck="false"></textarea>`)}</form>`;
}
async function loadMasterPrompt(){
 const preset=$('masterPreset')?.value,version=++masterPromptLoad;
 if(!preset){$('copy-master-prompt').disabled=true;$('master-prompt-text').value='';$('master-prompt-status').textContent='Choose a preset.';return;}
 const purpose=$('masterPurpose');
 if(preset==='video-reverse-engineering'&&purpose?.value==='channel'){purpose.value='story';toast('Choose a content preset for channel creation.');}
 const kind=purpose?.value||'story';
 $('copy-master-prompt').textContent=kind==='channel'?'Copy channel creation prompt':'Copy story prompt';
 $('copy-master-prompt').disabled=true;$('master-prompt-text').value='';$('master-prompt-status').textContent='Loading…';
 try{
  const result=await api('master-prompt?preset='+encodeURIComponent(preset)+'&kind='+encodeURIComponent(kind));
  if(current!=='prompts'||version!==masterPromptLoad)return;
  $('master-prompt-text').value=result.text;$('copy-master-prompt').disabled=!result.text;$('master-prompt-status').textContent=result.name+' · '+(kind==='channel'?'Channel creation':'Story writing');
 }catch(e){if(current==='prompts'&&version===masterPromptLoad)$('master-prompt-status').textContent=e.message;}
}
const vidsStoryPreset=story=>story.presetId||story.preset||'uncategorized';
const isEnglishVidsStory=story=>story.provider==='google_vids'&&
 !/\s*\[(?:AR|RU|UR|JA|HI|ES|FR|DE|Arabic|Russian|Urdu|Japanese|Hindi|Spanish|French|German)\]\s*$/i.test(story.title);
const vidsStoryTitle=story=>Number.isInteger(story.episodeNumber)?'Episode '+story.episodeNumber+' - '+story.title:story.title;
function orderVidsEpisodes(stories){
 const groups=new Map();
 for(const [index,story] of stories.entries()){
  if(!story.episodeCollection||!Number.isInteger(story.episodeNumber))continue;
  const key=JSON.stringify([vidsStoryPreset(story),story.episodeCollection]);
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(index);
 }
 const ordered=[...stories];
 for(const indexes of groups.values()){
  const episodes=indexes.map(index=>stories[index]).sort((a,b)=>a.episodeNumber-b.episodeNumber);
  indexes.forEach((index,position)=>{ordered[index]=episodes[position];});
 }
 return ordered;
}
function renderGoogleVids(){
 const vids=library.filter(isEnglishVidsStory);
 const presets=new Map(vids.map(story=>[vidsStoryPreset(story),story.preset||story.presetId||'Uncategorized']));
 const state=forms.vids||{};
 const preset=presets.has(state.vidsPresetFilter)?state.vidsPresetFilter:'';
 const presetOptions=[{id:'',name:'All presets'},...[...presets]
  .sort((a,b)=>a[1].localeCompare(b[1])).map(([id,name])=>({id,name}))];
 const filtered=preset?vids.filter(story=>vidsStoryPreset(story)===preset):vids;
 const status=state.vidsQueueStatus==='done'?'done':'available';
 const available=orderVidsEpisodes(filtered.filter(story=>!story.done));
 const done=orderVidsEpisodes(filtered.filter(story=>story.done));
 const visible=status==='done'?done:available;
 const stories=[{id:'',name:'Select a saved story'},...available.map(story=>({id:story.path,name:vidsStoryTitle(story)+' · '+story.scenes+' clips · '+story.duration+'s'}))];
 $('main').innerHTML=heading('Google Vids','Prepare a saved clip prompt and assemble downloaded continuations.')+
 '<form id="view-form" class="vids-workspace">'+
 '<section class="panel vids-options" aria-label="Options"><h2>Options</h2><div class="vids-actions" role="group" aria-label="Google Vids actions"><button type="button" class="button primary" data-action="google_vids_resume" title="Start the selected story in a new Google Vids project">Generate Videos</button><button type="button" class="button" data-action="google_vids_batch">Start story batch</button><button type="button" class="button" data-action="retry">Retry / Continue batch</button><button type="button" class="button danger" data-stop-lane="'+(vidsOnly?'vids':'flow')+'">Stop</button></div></section>'+
 panel('Story settings','Select a saved story and its generation settings','01',
 '<div class="vids-story-fields">'+field('Preset filter','vidsPresetFilter',preset,{items:presetOptions})+
 field('Saved story','vidsStory','',{items:stories})+
 field('Video orientation','vidsRatio','',{items:[{id:'',name:'Use saved story ratio'},{id:'9:16',name:'Portrait (9:16)'},{id:'16:9',name:'Landscape (16:9)'}],hint:'Sets the generated clips and final project canvas.'})+
 field('Continue through clip','vidsResumeThrough','',{type:'number',min:1,placeholder:'Entire story'})+
 field('Resolution','vidsResolution','1080p',{items:['720p','1080p']})+
 field('Create duration','vidsCreateSeconds','By story',{items:['By story'],hint:'Veo imports use 10s; direct Vids imports use 15s.'})+
 field('Extend duration','vidsExtendSeconds','10',{items:[{id:'10',name:'10 seconds'}]})+'</div>'+
 '<p class="footer-note">Before starting a new story, Studio checks the full runtime against the remaining Google Vids quota. If needed, it checks the next eligible configured account. Set Continue through clip to stop early.</p><p class="footer-note">For Micro Drama reference re-anchors, put up to three approved images in the story folder\'s <code>reference_images</code> subfolder before starting a new project.</p>')+
 panel('Generate multiple saved stories','Selected stories run one at a time in the order below','02',
 '<p class="footer-note">Each story uses its own saved project or starts a new one. The batch processes every clip and exports the final video. If a story stops, Retry / Continue batch starts from that story.</p>'+
 `<input id="vidsQueueStatus" type="hidden" value="${status}"><div class="segmented saved-story-status" role="group" aria-label="Google Vids story status">${[['available','Available',available.length],['done','Already done',done.length]].map(([id,label,count])=>`<button type="button" data-vids-status="${id}" class="${status===id?'selected':''}" aria-pressed="${status===id}">${label} (${count})</button>`).join('')}</div>`+
 '<div class="story-queue">'+(visible.map((story,i)=>{
  const label=`<span>${esc(vidsStoryTitle(story))}<small>${story.scenes} clips · ${story.duration}s · ${esc(story.completion||'Available')}</small></span>`;
  const statusButton=status==='available'||story.manuallyDone
   ? `<button type="button" class="button small" data-story-done="${esc(story.path)}" data-done-value="${status==='available'}">${status==='available'?'Move to already done':'Undo manual done'}</button>` : '';
  return status==='done'? `<div class="toggle-row">${label}${statusButton}</div>`
   : `<div class="toggle-row" data-queue-row><input type="checkbox" id="vids-queue-story-${i}" data-queue-story value="${esc(story.path)}" ${(forms.vids?.queue||[]).includes(story.path)?'checked':''}><label for="vids-queue-story-${i}">${label}</label>${statusButton}</div>`;
 }).join('')||(preset?'<p>No stories match this preset and status.</p>':status==='done'?'<p>No completed Google Vids stories yet.</p>':'<p>No available Google Vids stories.</p>'))+'</div>'+(status==='available'?'<p id="queue-count" class="caption"></p>':''))+
 '</form>';
}
function renderLibrary(){
 $('main').innerHTML=heading('Your stories, all in one place.','Find a story, inspect a scene, or send it to your generation workflow.','STORY LIBRARY',`<button class="button primary" data-view="writer">＋ New story</button>`)+
 `<div class="section-head"><h2>${library.length} story packages</h2><div class="library-tools"><input id="library-search" class="search" placeholder="Search stories…" aria-label="Search stories"></div></div><div id="library-table">${table(library)}</div><div id="story-detail"></div>`;
}
function showMcpCliGuide(){
 const providers=[
  {name:'Codex (ChatGPT)',install:'npm install -g @openai/codex',verify:'codex --version',login:'codex login',account:'Sign in with ChatGPT in the browser. Run codex login status to confirm.',docs:'https://github.com/openai/codex#readme'},
  {name:'Gemini CLI',install:'npm install -g @google/gemini-cli',verify:'gemini --version',login:'gemini',account:'Choose Login with Google and approve access in the browser.',docs:'https://google-gemini.github.io/gemini-cli/docs/get-started/'},
  {name:'Claude Code',install:'irm https://claude.ai/install.ps1 | iex',verify:'claude --version',login:'claude auth login',account:'Choose your Claude account and complete browser sign-in. Run claude auth status to confirm.',docs:'https://code.claude.com/docs/en/setup'},
  {name:'Antigravity CLI',install:'irm https://antigravity.google/cli/install.ps1 | iex',verify:'agy --version',login:'agy',account:'Complete first-run setup and sign in with Google when prompted.',docs:'https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli'}
 ];
 const dialog=document.createElement('dialog');
 dialog.className='dialog';
 dialog.setAttribute('aria-labelledby','mcp-cli-guide-title');
 dialog.innerHTML=`<h2 id="mcp-cli-guide-title">How to install CLIs</h2>
 <p>Run these commands in Windows PowerShell. For Codex and Gemini, install <a href="https://nodejs.org/en/download" target="_blank" rel="noopener noreferrer">Node.js LTS</a> first if <code>npm --version</code> fails. Already installed? Start with sign-in.</p>
 ${providers.map(provider=>`<details><summary>${esc(provider.name)}</summary>
 <ol><li>Install with <code>${esc(provider.install)}</code>.</li>
 <li>Open a new PowerShell window and run <code>${esc(provider.verify)}</code>.</li>
 <li>Run <code>${esc(provider.login)}</code>. ${esc(provider.account)}</li></ol>
 <p><a href="${esc(provider.docs)}" target="_blank" rel="noopener noreferrer">Official setup guide</a></p></details>`).join('')}
 <p>Restart Veo3 Studio after installing a CLI. In MCP, choose it under Auto Repair and save your settings.</p>
 <p>AgentRouter uses an API key. Enter the endpoint, model ID and key under LLM connections, then click Test connection &amp; save.</p>
 <form method="dialog"><button class="button" autofocus>Close</button></form>`;
 dialog.addEventListener('close',()=>dialog.remove(),{once:true});
 document.body.append(dialog);
 dialog.showModal();
}
function renderMcp(){
 const saved=forms.mcp||{}, selected=new Set(saved.mcpStories||[]);
 const stories=library.map((story,i)=>`<label class="toggle-row mcp-story-row"><input type="checkbox" id="mcp-story-${i}" data-mcp-story value="${esc(story.path)}" ${selected.has(story.path)?'checked':''}><span>${esc(story.title)}<small>${esc(story.preset||'Saved story')} · ${story.scenes} clips · ${esc(story.path)}</small></span></label>`).join('');
 const mcpConfig={mcpServers:{'veo3-flow':{command:'node',args:[String(bootstrap.mcpServer||'').replace(/\\/g,'/')]}}};
 $('main').innerHTML=heading('Connect an assistant to your local tools.','Refresh the live veo3-flow tools, inspect a saved story, and copy a workflow request for an MCP client.','MCP INTEGRATION')+
 `<form id="view-form" class="mcp-grid"><div>${panel('LLM connections','Sign in to a local assistant or verify an API connection for scene revisions.','',`<div id="mcp-cli-providers" class="mcp-provider-grid">Checking local assistants…</div><div class="buttons"><button type="button" class="button" id="mcp-cli-guide">How to install CLIs</button><button type="button" class="button" id="mcp-cli-refresh">Refresh account status</button></div>
<div class="mcp-connection-fields"><div class="field"><label for="mcp-router-endpoint">API endpoint</label><input id="mcp-router-endpoint" type="url" placeholder="https://co.agentrouter.org/v1"></div>
<div class="field"><label for="mcp-router-model">Model ID</label><input id="mcp-router-model" placeholder="Provider model ID"></div>
<div class="field"><label for="mcp-router-api-key">API key</label><input id="mcp-router-api-key" type="password" autocomplete="off" placeholder="Enter API key"></div></div>
<div class="mcp-connection-actions"><label class="toggle-row"><input id="mcp-router-revisions" type="checkbox"><span>Use this connection for Ingredients and Google Vids scene revisions</span></label>
<div class="buttons"><button type="button" class="button primary" id="mcp-router-test">Test &amp; save</button></div></div>
<div id="mcp-router-status" class="hint" role="status">Checking saved connection…</div>`)}</div><div class="mcp-main-cards">${panel('Auto Repair','Run your selected coding agent after a Studio job fails its normal retries, including Agent Mode and Ingredients Mode.','',`${toggle('mcp-auto-repair-enabled','Automatically diagnose and repair failed jobs',bootstrap.autoRepair?.enabled===true,'Sends a local MCP log summary to your selected provider and allows it to repair this repo when Studio is idle.')}<div class="mcp-repair-fields">${field('Provider','mcp-auto-repair-provider',bootstrap.autoRepair?.provider||'codex',{items:[{id:'codex',name:'Codex (ChatGPT)'},{id:'gemini',name:'Gemini CLI'},{id:'claude',name:'Claude Code'},{id:'antigravity',name:'Antigravity CLI'}]})}<div class="field"><label for="mcp-auto-repair-model-choice">Repair model</label><select id="mcp-auto-repair-model-choice"></select><small>Choose a provider model or enter a custom ID. Availability depends on the active account.</small></div><div class="field" id="mcp-custom-model-field" hidden><label for="mcp-auto-repair-model">Custom model ID</label><input id="mcp-auto-repair-model" autocomplete="off"></div></div><div class="buttons"><button type="button" class="button" id="mcp-auto-repair-save">Save Auto Repair settings</button></div><p id="mcp-auto-repair-status" class="caption" role="status"></p>`)}${panel('Local MCP server','The same stdio server used by the desktop workflows. It starts on demand and opens no network port.','01',`<div class="buttons"><button type="button" class="button primary" id="mcp-copy-config">Copy MCP config</button><button type="button" class="button" id="mcp-connect">Test connection / Refresh tools</button></div><div id="mcp-status" class="hint">Not tested in this session.</div><div class="field"><label for="mcp-config">Client configuration</label><textarea id="mcp-config" readonly class="mcp-code">${esc(JSON.stringify(mcpConfig,null,2))}</textarea><small>Use this config in an MCP-compatible client. Restart that client after adding it.</small></div>`)}${panel('Inspect a saved story','Read-only status: prompt, references, clips and final video.','02',`<div class="field"><label for="mcp-inspect-story">Story from library</label><select id="mcp-inspect-story"><option value="">Choose a story…</option>${library.map(s=>`<option value="${esc(s.path)}">${esc(s.title)} · ${esc(s.preset||'Story')}</option>`).join('')}</select></div><div class="action-bar"><button type="button" class="button" id="mcp-inspect">Inspect story status</button><button type="button" class="button" id="mcp-diagnose">Diagnose latest job</button></div><pre class="mcp-output" id="mcp-output">Select a story and inspect it, or test the connection to see available tools.</pre>`)}</div><div class="mcp-reference-cards">${panel('Available MCP tools','For MCP clients and debugging. See the tools Studio exposes and the input each tool accepts.','03',`<select id="mcp-tools" class="mcp-tools" size="16" aria-label="Available MCP tools"><option disabled>Connect to load tools</option></select><pre class="mcp-output mcp-tool-detail" id="mcp-tool-detail">Tool description and input schema will appear here.</pre>`)}${panel('Copy a workflow instruction','Prepare an instruction to paste into a connected assistant. Copying it does not run the workflow.','04',`<div class="mcp-story-list">${stories||'<div class="empty">No saved stories are available yet.</div>'}</div><div class="options-grid">${toggle('mcp-generate','Allow generation (uses Flow credits)',!!saved['mcp-generate'],'Off builds prompt files from the selected stories but does not create a Flow project or submit video clips.')}</div><div class="action-bar"><button type="button" class="button primary" id="mcp-copy-workflow">Copy workflow instruction</button><span class="caption">Uses shared model, ratio, resolution and batch-size settings</span></div><textarea id="mcp-workflow-text" class="mcp-workflow-text" readonly placeholder="The generated batch request appears here."></textarea>`)}</div></form>`;
}
async function showStory(path){
 const data=await api('story?path='+encodeURIComponent(path));promptData=data.prompts;preferences.selectedStory=path;api('preferences',{...preferences,forms}).catch(()=>{});
 if(current!=='library'){current='library';render();}
 $('story-detail').innerHTML=`<div class="section-head"><div><span class="eyebrow">SELECTED STORY</span><h2>${esc(data.title)}</h2></div><div class="buttons"><button class="button small" data-use="agent">Use in Agent</button><button class="button small" data-use="omni">Use in Omni</button><button class="button small" data-use="ingredients">Use in Ingredients</button><button class="button small" id="open-folder">Open folder</button></div></div><div class="prompt-list">${data.prompts.map(s=>`<div class="prompt-row"><div><b><span class="prompt-number">${String(s.number).padStart(2,'0')}</span>${esc(s.title)}</b><p>${esc((s.dialogue||[]).map(d=>d.speaker+': '+d.line).join(' · ').slice(0,140))}</p></div><button class="button small" data-prompt="${s.number}">Full prompt</button></div>`).join('')}</div>`;
 setupCardVisibility();
 $('story-detail').scrollIntoView({behavior:'smooth',block:'start'});
 $('open-folder').onclick=async()=>{try{await nativeBridge('open_story_folder',path);}catch(e){toast(e.message,true);}};
}
function renderAccounts(){
 if(vidsOnly){
  const options=[{id:'',name:'Select a saved Google account'},...accounts.accounts.map(account=>({id:account.label,name:account.label}))];
  $('main').innerHTML=heading('Google Vids Accounts','Chrome port 9323')+'<form id="view-form">'+
   panel('Google account','Open your selected account in the separate Google Vids Chrome session.','',
    field('Account','label',accounts.vidsLabel||'',{items:options})+
    '<p class="caption">Active for Google Vids: '+esc(accounts.vidsLabel||'No account selected')+'</p>'+
    '<button type="button" class="button primary" data-action="google_vids_account_activate">Open Chrome / Make active</button>')+'</form>';
  return;
 }

 $('main').innerHTML=heading('A home for every account.','Actual Flow balance snapshots; activate an account and refresh to check it. Other accounts show their last-known balance.','ACCOUNTS')+
 `<div class="table-wrap"><table class="story-table"><thead><tr><th>ACCOUNT</th><th>FLOW CREDITS LEFT</th><th>MONTHLY RESET DAY</th><th>STATUS</th><th></th></tr></thead><tbody>${accounts.accounts.map((a,i)=>{const active=i===accounts.current;const count=a.clips_month===new Date().toISOString().slice(0,7)?a.clips_used||0:0;const ready=!a.paused&&count<(a.max_clips||100);const activeLabel=ready?'Active · Ready':a.paused?'Active · Paused':'Active · Limit reached';return `<tr><td><strong>${esc(a.label)}</strong><small class="account-email">${esc(a.email||'Google Flow profile')}${active?` <span class="tag account-active">${activeLabel}</span>`:''}</small><button type="button" class="button small" data-email-edit="${i}">Edit email</button><div class="hidden" id="account-email-editor-${i}"><label class="account-email" for="account-email-input-${i}">Full Google email</label><input id="account-email-input-${i}" type="email" required maxlength="254" value="${esc(a.email||'')}" placeholder="name@gmail.com"><div class="buttons"><button type="button" class="button small" data-email-save="${i}" data-label="${esc(a.label)}">Save email</button><button type="button" class="button small" data-email-cancel="${i}">Cancel</button></div></div></td><td><strong>${Number.isInteger(a.flow_credits?.remaining)?a.flow_credits.remaining.toLocaleString():'Unknown'}</strong><small class="account-email">${a.flow_credits?.updated_at?'Checked '+esc(new Date(a.flow_credits.updated_at).toLocaleString()):'Not checked yet'}${a.flow_credits?.status==='stale'?' · Last known balance':''}</small></td><td><label class="account-email" for="credits-reset-${i}">Day of month (1–31)</label><input id="credits-reset-${i}" type="number" min="1" max="31" step="1" value="${a.credits_reset_day??''}" placeholder="Not set" aria-label="Monthly credit reset day for ${esc(a.label)}"><button type="button" class="button small" data-reset-day="${i}" data-label="${esc(a.label)}">Save date</button><small class="account-email">${a.credits_reset_day?'Saved: day '+Number(a.credits_reset_day)+' every month':'Set this account’s monthly reset day'}</small></td><td><span class="tag">${a.paused?'Paused':ready?'Ready':'Limit reached'}</span></td><td><div class="account-actions"><button class="button small" data-account="move_up" data-label="${esc(a.label)}" ${i===0?'disabled':''} title="Move account up">&#8593; Up</button><button class="button small" data-account="move_down" data-label="${esc(a.label)}" ${i===accounts.accounts.length-1?'disabled':''} title="Move account down">&#8595; Down</button><button class="button small" data-account="credits" data-label="${esc(a.label)}" ${active?'':'disabled'} title="Refresh actual Flow balance for the active account">Refresh credits</button><button class="button small" data-account="signin" data-label="${esc(a.label)}">Sign in browser</button><button class="button small ${active?'active-account-button':''}" data-account="activate" data-label="${esc(a.label)}" >${active?'Reconnect active browser':'Make active'}</button><button class="button danger small" data-account="remove" data-label="${esc(a.label)}">Remove</button></div></td></tr>`;}).join('')}</tbody></table>${accounts.accounts.length?'':'<div class="empty">Add your first account profile below.</div>'}</div>`+
 `<form id="view-form"><div class="section-head"><h2>Add an account</h2></div><div class="panel"><div class="form-grid three">${field('Account label','label','',{placeholder:'My Flow account'})}${field('Email (optional)','email','')}${field('Day of month (1–31)','creditsResetDay','',{type:'number',min:1,max:31,step:1,placeholder:'Monthly credit reset day'})}${field('Automation browser port','cdp',bootstrap.defaults.cdp,{type:'number',min:1024})}</div><div class="action-bar"><button type="button" class="button primary" data-action="account_add">Add account</button></div></div></form><p class="footer-note">Sign in browser opens the saved Chrome profile without changing the active automation account. Make active switches the automation browser to that profile. Sign in yourself if Google asks. AI Studio uses its own browser profile.</p>`;
}
function renderSettings(){
 const c=bootstrap.referenceLibrary,g=bootstrap.globalWorkflow;
 $('main').innerHTML=heading('Make this studio yours.','Save character and location images separately for each preset.','SETTINGS')+`<form id="view-form">`+
 panel('Global workflow settings','Shared by Agent, Ingredients and Single Clip Omni. New jobs capture a snapshot; running jobs retain their inputs.','01',`<div class="options-grid">${toggle('globalGenerationOnly','Generation only — finish videos later',g.generationOnly,'Generate every story, save its Gmail/project, then move on. Downloads, Join and Editing are deferred. Resume selected generated stories from the saved-story list.')}${toggle('globalRotateAccounts','Allocate queued videos across saved accounts',g.rotateQueueAccounts,'Normal workload allocation, not error failover. Wraps after the last eligible account.')}</div><div class="form-grid">${field('Videos per account','globalVideosPerAccount',g.videosPerAccount,{type:'number',min:1})}</div><div class="options-grid">${toggle('globalActivityCooldown','Retry unusual-activity errors after cooldown',g.activityCooldownEnabled,'When disabled, stop immediately. Account switching never handles this error.')}</div><div class="form-grid">${field('Cooldown (seconds, minimum 60)','globalActivitySeconds',g.activityCooldownSeconds,{type:'number',min:60})}${field('Maximum attempts (1–3 total)','globalActivityAttempts',g.activityMaxAttempts,{type:'number',min:1})}</div>`)+
 panel('Shared video settings','One saved video configuration for all generation modes. Story/project choices stay in their mode column.','02',`<div class="form-grid">${field('Video model','globalVideoModel',g.videoModel,{items:bootstrap.models})}${field('Aspect ratio','globalVideoAspect',g.videoAspect,{items:['9:16','16:9','1:1','Flow']})}${field('Generation resolution','globalVideoResolution',g.videoResolution,{items:['360p','720p','Flow']})}${field('Download version','globalVideoDownloadVersion',g.videoDownloadVersion,{items:['upscaled','original']})}${field('Default seconds per clip','globalVideoSeconds',g.videoSeconds,{items:['4','6','8','10']})}${field('Browser port','globalAutomationCdp',g.automationCdp,{type:'number',min:1024})}${field('Agent prompts per batch','globalAgentBatchSize',g.agentPromptsPerBatch,{type:'number',min:1})}</div><p class="footer-note">Saved stories use their own Clip seconds value; this setting is the default when no clip duration is saved. 10-second clips require Omni 1.2 Flash in Agent or Ingredients Mode. Veo 3.1 Lite supports up to 8 seconds. Single Clip Omni currently uses 8 seconds.</p>`)+
 panel('Preset reference library','Image filenames must match the character or location names in your story.','01',`<p>Default library: ${esc(c.root)}. For example: Sarah.jpg, SAM.png, Cat.webp or Bedroom.jpg. Matching images upload first; missing references are generated for each story. Only references required by the story are used.</p><div class="form-grid">${bootstrap.presets.map((p,i)=>field(p.name,'ref-folder-'+i,c.folders[p.id],{browse:'folder',full:true})).join('')}</div><div class="options-grid">${['agent','ingredients','omni'].map(mode=>toggle('library-mode-'+mode,'Use preset references by default in '+names[mode],c.modes[mode])).join('')}</div>`)+
 panel('Gemini API keys','Browser writing does not require an API key','02',`<div class="field"><label for="apiKeys">Replace saved key list (one key per line)</label><textarea id="apiKeys" placeholder="Leave empty to keep existing keys"></textarea><small>${bootstrap.hasApiKeys?'Keys are already configured. Their values are not displayed.':'No keys configured. You can still write through AI Studio.'}</small></div>`)+

 panel('Storage cleanup','Clean intermediate files from verified story and dubbing exports across all presets.','STORAGE',
   '<button type="button" class="button danger" id="clean-completed-stories">Clean completed stories</button><p class="footer-note" id="story-cleanup-status" role="status"></p>')+
 `<div class="action-bar"><button type="button" class="button primary" id="save-shared">Save settings</button><span class="caption">Saved locally in the existing tool folder</span></div></form><p class="settings-note">Classic interface remains available for its advanced tools. Both interfaces share story files and existing driver checkpoints. Run only one Flow generation job at a time across both interfaces.</p>`;
}
async function nativeBridge(method,...args){if(!window.pywebview?.api)throw Error('This control is available in the desktop window.');return window.pywebview.api[method](...args);}
function updateStoryQueueCount(){
 const count=$('queue-count');
 if(!count)return;
 const picked=[...document.querySelectorAll('[data-queue-story]:checked')];
 const hidden=picked.filter(input=>input.closest('[data-queue-row]').classList.contains('hidden')).length;
 count.textContent=`${picked.length} stories selected${hidden?` · ${hidden} hidden by search`:''}`;
}
function filterStoryQueue(value,{clearExcluded=false}={}){
 const filter=['available','done','all','generation_only','incomplete','manual_job'].includes(value)?value:'available';
 const matches=(row,mode)=>{
  if(mode==='all')return true;
  if(row.dataset.manualJob==='true')return mode==='manual_job';
  if(mode==='manual_job')return false;
  if(row.dataset.incomplete==='true')return mode==='incomplete';
  if(mode==='incomplete')return false;
  if(row.dataset.generationOnly==='true')return mode==='generation_only';
  return mode==='done'?row.dataset.done==='true':mode==='available'&&row.dataset.done!=='true';
 };
 if(!$('queueFilter'))return;
 $('queueFilter').value=filter;
 const normalize=text=>text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
 const query=normalize($('queueSearch')?.value||'');
 const terms=query.split(' ').filter(Boolean);
 const preset=$('queuePreset')?.value||'';
 const favorites=$('presetListFilter')?.value==='favorites'?favoritePresets():null;
 const presetMatches=row=>(!preset||row.dataset.preset===preset)&&(!favorites||favorites.has(row.dataset.preset));
 const rows=[...document.querySelectorAll('[data-queue-row]')];
 const matching=rows.filter(row=>{
  const title=normalize(row.dataset.title||'');
  row.style.order=query?(title===query?0:title.startsWith(query)?1:title.includes(query)?2:3):'';
  return presetMatches(row)&&terms.every(term=>title.includes(term));
 });
 const visible=new Set(matching.filter(row=>matches(row,filter)));
 for(const row of rows){
  row.classList.toggle('hidden',!visible.has(row));
  if(clearExcluded&&(!presetMatches(row)||!matches(row,filter)))row.querySelector('[data-queue-story]').checked=false;
 }
 document.querySelectorAll('[data-queue-filter]').forEach(button=>{
  const mode=button.dataset.queueFilter;
  button.classList.toggle('selected',mode===filter);
  const count=matching.filter(row=>matches(row,mode)).length;
  button.textContent=({available:'Available',done:'Already done',all:'All',generation_only:'Generation only',incomplete:'Incomplete',manual_job:'Manual job'}[mode])+` (${count})`;
 });
 const empty=$('queue-empty');
 if(empty){
  empty.classList.toggle('hidden',visible.size>0);
  empty.textContent=query?'No stories match this search in the selected filters.':'No stories in this tab.';
 }
 const list=document.querySelector('.story-queue');
 if(list)list.scrollTop=0;
 updateStoryQueueCount();
}
function payload(){const form=$('view-form'),p={view:current,vidsStandalone:vidsOnly};form?.querySelectorAll('input,textarea,select').forEach(el=>{if(el.type!=='password'&&el.type!=='file'&&el.id!=='heygen-key'&&!el.hasAttribute('data-queue-story'))p[el.id]=el.type==='checkbox'?el.checked:el.value;});p.queue=[...(form?.querySelectorAll('[data-queue-story]:checked')||[])].map(el=>el.value);if(typeof p.audioFirstEnabled==='boolean')p.queueAudioMode=p.fullVoiceoverFirstEnabled?'full_voiceover':p.audioFirstEnabled?'audio_first':'native';if(p.to==='')delete p.to;return p;}
async function runAction(action,p=payload()){
 remember();
 if(action==='manual_jobs')p.manualJobs=JSON.parse(p.manualJobs||'[]').filter(r=>r.enabled!==false);
 if(action==='render_multilingual'&&['settings','audio'].includes(current))p={...p,story:p.multilingualStory,view:'dubbing'};
 if(action==='prepare_audio_first'&&['settings','audio'].includes(current))p={...p,story:p.audioFirstStory,from:p.audioFirstFrom,to:p.audioFirstTo,view:'agent'};
 if(action==='preflight_script'){
  try{
   toast('Validating the full batch locally…');
   const result=await api('ready-script/preflight',p);
   $('prompt-title').textContent=`Import preflight · ${result.reports.length} stories`;
   $('prompt-text').value=result.reports.map(r=>[
    `Story ${r.storyNumber||'?'} — ${r.title}`,`Preset: ${r.preset} | ${r.production_profile}`,
    `${r.clips} clips × ${r.clip_seconds}s = ${r.total_seconds}s`,
    `Locations: ${JSON.stringify(r.locations,null,2)}`,`Continuity: ${r.continuity||'(not supplied)'}`,
    ...r.warnings.map(w=>'WARNING: '+w),r.note,
    ...r.scenes.map(scene=>`\nCLIP ${scene.number} · ${scene.word_count} words · source line ${scene.source_line||'?'}\nNarration: ${scene.narration}\n${scene.shots.map((shot,i)=>`Shot ${i+1}: ${shot.start_seconds}–${shot.end_seconds}s — ${shot.visual}`).join('\n')}\nEffect: ${scene.effect}\nSound: ${scene.sound}\n\nEXPORTED PROMPT:\n${scene.prompt}`)
   ].join('\n')).join('\n\n========================================\n\n');
   $('prompt-dialog').showModal();toast('Preflight passed. No generation credits used.');
  }catch(e){$('prompt-title').textContent='Import validation failed';$('prompt-text').value=e.message;$('prompt-dialog').showModal();}return;
 }
 if(action==='retry'){
  const request={view:current==='audio'?'dubbing':current,vidsStandalone:vidsOnly};
  if(current==='ingredients'){request.story=$('story')?.value||'';request.project=$('project')?.value||'';}
  try{const job=await api('retry',request);selectedJob=job.id;cursor=0;logLines=[];logView.reset('Resuming the saved failed step…');$('activity').classList.add('expanded');document.body.classList.add('log-open');toast('Resuming the saved workflow.');await pollJobs();}catch(e){toast(e.message,true);}return;
 }
 if(action==='google_vids_batch'){
  if(!p.queue.length){toast('Select at least one Google Vids story.',true);return;}
  if(!await confirmAction(`Generate ${p.queue.length} Google Vids stories?`,'Stories run one at a time. Generation uses Google Vids quota, and each new story is checked before it starts.'))return;
 }
 if(['generate','generate_queue','refs','manual','retry_failed'].includes(action)){
  if(action==='generate_queue'){
   p.rotateQueueAccounts=bootstrap.globalWorkflow.rotateQueueAccounts;
   p.videosPerAccount=bootstrap.globalWorkflow.videosPerAccount;
   if(['audio_first','full_voiceover'].includes(p.queueAudioMode))p.audioFirstLocalMap=forms.audio?.audioFirstLocalMap||'';
  }
  const text=action==='manual'?'This manual selection generates new versions, even when older clips exist.':action==='retry_failed'?'Retry only individual failed tiles. Completed clips will be retained.':'This request generates media in Flow using the selected settings.';
  if(action==='generate_queue'&&!p.queue.length){toast('Select at least one saved story for the batch.',true);return;}
  if(!await confirmAction(action==='generate_queue'?`Generate ${p.queue.length} stories?`:'Start '+(action==='refs'?'reference generation':'generation')+'?',action==='generate_queue'?`${['audio_first','full_voiceover'].includes(p.queueAudioMode)?'Prepare every selected story’s external narration first (API credits may apply), then generate background-only videos and mix narration. ':''}Generate each selected full story, one at a time, in a separate new project. Uses Flow credits. Account allocation: ${p.rotateQueueAccounts?'ON — '+p.videosPerAccount+' videos per account, looping through the eligible list.':'OFF — all videos use the current account.'}`:text+'\nFlow credits may be spent.'))return;
 }
 if(action==='resume_generations'){
  if(!p.queue.length){toast('Select generation-only stories to finish.',true);return;}
  if(p.queue.some(path=>!library.find(s=>s.path===path)?.generationOnlyPending)){toast('Choose the Generation only filter and select pending stories.',true);return;}
  if(!await confirmAction('Resume '+p.queue.length+' generated stories?', 'Open each saved Gmail/project, download existing clips, Join and apply enabled Video Editing settings. No new project or generation.'))return;
 }
 if(action==='delete'){if(!await confirmAction('Move all video clips to Trash?',p.project+'\nImages, characters and local video files are retained.'))return;p.confirmed=true;}
 if(action==='account_remove'){if(!await confirmAction('Remove account from the pool?',p.label+'\nThis removes the saved account entry.'))return;p.confirmed=true;}
 if(action==='google_vids_account_activate'&&!p.label){toast('Select a Google account.',true);return;}
 if(action==='account_use'||action==='account_activate'){if(!await confirmAction('Make this account active for automation?',p.label+'\nThe current automation browser profile will close and this Google account profile will be opened.'))return;}
 try{
  let job=await api('jobs',{action,payload:p});
  if(job.requiresDuplicateConfirmation){
   const details=job.duplicates.map(x=>`${x.title} (${x.preset}) — ${x.existing.length?'already saved': 'repeated in this batch'}`).join('\n');
   if(!await confirmAction('Story / batch already exists — Ignore and Override?',details+'\n\nContinue to process these stories again? Existing downloaded clips are retained. Cancel to leave them unchanged.'))return;
   job=await api('jobs',{action,payload:{...p,duplicateOverride:true}});
  }
  selectedJob=job.id;cursor=0;logLines=[];logView.reset('Starting…');$('activity').classList.add('expanded');document.body.classList.add('log-open');toast('Job started. Follow its progress below.');await pollJobs();
 }catch(e){toast(e.message,true);}
}
function bindView(){
 const vidsFilter=$('vidsPresetFilter');
 if(vidsFilter){
  if(vidsFilter.selectedIndex<0)vidsFilter.value='';
  vidsFilter.onchange=()=>{
   const preset=vidsFilter.value;
   const matches=new Set(library.filter(story=>isEnglishVidsStory(story)&&!story.done
    &&(!preset||vidsStoryPreset(story)===preset)).map(story=>story.path));
   document.querySelectorAll('[data-queue-story]:checked').forEach(row=>{
    if(!matches.has(row.value))row.checked=false;
   });
   if(!matches.has($('vidsStory').value))$('vidsStory').value='';
   remember();
   render();
   $('vidsPresetFilter').focus({preventScroll:true});
  };
 }
 document.querySelectorAll('[data-vids-status]').forEach(button=>button.onclick=()=>{
  $('vidsQueueStatus').value=button.dataset.vidsStatus;
  remember();
  render();
 });
 if(current==='manual')bindManualJobs();
 if($('local-dub-scan'))$('local-dub-scan').onclick=async()=>{try{if(dubbingOnly)remember();$('local-dub-plan').textContent='Checking scripts and source timelines…';const result=await api('local-dubbing/plan',payload());$('local-dub-plan').textContent=$('localDubPendingOnly')?.checked?(result.jobs.length?result.jobs.map(job=>job.title+' — pending: '+job.pending.map(code=>new Intl.DisplayNames(['en'],{type:'language'}).of(code)).join(', ')+(job.missing_voices.length?' · Choose voices for '+job.missing_voices.map(code=>new Intl.DisplayNames(['en'],{type:'language'}).of(code)).join(', '):'')).join('\n'):'No completed English stories with missing translated exports found.'):JSON.stringify(result,null,2);}catch(e){$('local-dub-plan').textContent=e.message;}};
 if($('heygen-connect'))$('heygen-connect').onclick=async()=>{try{$('heygen-status').textContent='Loading HeyGen voices…';const result=await api('heygen/configure',{key:$('heygen-key').value});$('heygen-key').value='';$('heygen-voice').innerHTML=result.voices.map(v=>`<option value="${esc(v.voice_id)}">${esc(v.name)} · ${esc(v.gender||'')} · ${esc(v.language||'')}</option>`).join('');$('heygen-status').textContent=`${result.voices.length} voices loaded.`;}catch(e){$('heygen-status').textContent=e.message;}};
 if($('heygen-preview'))$('heygen-preview').onclick=async()=>{const button=$('heygen-preview');button.disabled=true;try{$('heygen-status').textContent='Generating narration preview…';const result=await api('heygen/preview',{voice:$('heygen-voice').value,text:$('heygen-text').value});const response=await fetch('/api/heygen/audio/'+result.file,{headers:{'X-Session-Token':token}});if(!response.ok)throw Error('Could not load audio preview.');const player=$('heygen-audio');if(player.dataset.objectUrl)URL.revokeObjectURL(player.dataset.objectUrl);player.src=player.dataset.objectUrl=URL.createObjectURL(await response.blob());player.hidden=false;$('heygen-status').textContent='Preview ready. Listen before selecting this voice for narration.';}catch(e){$('heygen-status').textContent=e.message;}finally{button.disabled=false;}};
 document.querySelectorAll('[data-generation-mode]').forEach(el=>el.onchange=()=>{const mode=el.checked?el.dataset.generationMode:(el.dataset.generationMode==='agent'?'ingredients':'agent');preferences.generationMode=mode;navigate(mode);});
 if(current==='reverse')bindReverse();
 if(current==='mcp'){
  const selectedStories=()=>[...document.querySelectorAll('[data-mcp-story]:checked')].map(el=>el.value);
  const showCatalog=tools=>{
   const box=$('mcp-tools');box.innerHTML=tools.length?tools.map((tool,i)=>`<option value="${i}">${esc(tool.name)}</option>`).join(''):'<option disabled>No tools returned</option>';
   box.onchange=()=>{const tool=tools[Number(box.value)];$('mcp-tool-detail').textContent=tool?JSON.stringify(tool,null,2):'Select a tool.';};
   if(tools.length){box.selectedIndex=0;box.onchange();}
  };
  const runMcpCheck=async (story,diagnose=false)=>{
   $('mcp-status').textContent='Starting the local MCP server and requesting its live tool catalog…';
   try{const result=await api('mcp/connect',{story:story||'',diagnose});showCatalog(result.tools||[]);$('mcp-status').textContent=`Connected. ${result.count} tools available.`;if(result.inspection){$('mcp-output').textContent=result.inspection.text||'(No status text returned.)';if(result.inspection.isError)$('mcp-status').textContent+=' Inspection returned an MCP error.';}return result;}
   catch(error){$('mcp-status').textContent='Connection failed: '+error.message;throw error;}
  };
  $('mcp-connect').onclick=async()=>{try{await runMcpCheck('');toast('MCP connection succeeded; tool list refreshed.');}catch(e){toast(e.message,true);}};
  const repair=bootstrap.autoRepair||{enabled:false,model:''};
  $('mcp-cli-guide').onclick=showMcpCliGuide;
  const routerButton=$('mcp-router-test'), routerStatus=$('mcp-router-status');
  for(const id of ['mcp-router-endpoint','mcp-router-model','mcp-router-revisions']){
   $(id).addEventListener('input',()=>{routerStatus.textContent='Settings changed. Test to verify and save.';});
  }
  routerButton.disabled=true;
  const showRouter=config=>{
   $('mcp-router-endpoint').value=config.endpoint||'';
   $('mcp-router-model').value=config.model||'';
   $('mcp-router-revisions').checked=Boolean(config.useForRevisions);
  };
  function showCliAccounts(result){
   if(!$('mcp-cli-providers')||!routerButton.isConnected)return;
   $('mcp-cli-providers').innerHTML=result.providers.map(provider=>{
    const entry=provider.profiles||{active:'',profiles:[]};
    const id=esc(provider.id);
    const canProfile=['codex','gemini'].includes(provider.id);
    const profileControls=canProfile?`<label>Active account <select data-cli-profile-select="${id}">
     <option value="">Default CLI account</option>${entry.profiles.map(p=>`<option value="${esc(p.id)}" ${p.id===entry.active?'selected':''}>${esc(p.label)}</option>`).join('')}</select></label>
     <input id="mcp-profile-label-${id}" maxlength="80" placeholder="Account label">
     <button type="button" class="button" data-cli-provider="${id}" data-cli-action="add">Add account profile</button>
     ${entry.active?`<button type="button" class="button danger" data-cli-provider="${id}" data-cli-action="remove" data-profile="${esc(entry.active)}">Remove selected profile</button>`:''}`:'';
    const signOut=provider.id==='antigravity'&&provider.authStatus==='signed_in'?`<button type="button" class="button" data-cli-provider="${id}" data-cli-action="logout">Sign out</button>`:'';
    const status=provider.installed?(provider.authStatus==='signed_in'?'Signed in':provider.authStatus==='signed_out'?'Signed out':'CLI installed · Sign-in unverified'):'CLI not found';
    return `<div class="mcp-provider-tile"><div><strong>${esc(provider.name)}</strong><small>${status}</small>${profileControls}</div>
     <div><button type="button" class="button" data-cli-provider="${id}" data-cli-action="${provider.installed?'login':'install'}">${provider.installed?'Open sign-in':'Install CLI'}</button>${signOut}</div></div>`;
   }).join('');
  }
  $('mcp-cli-providers').onchange=async event=>{
   const select=event.target.closest('[data-cli-profile-select]');
   if(!select)return;
   try{
    await api('mcp/profiles',{provider:select.dataset.cliProfileSelect,action:'select',profile:select.value});
    showCliAccounts(await api('mcp/providers'));
   }catch(error){toast(error.message,true);}
  };
  $('mcp-cli-providers').onclick=async event=>{
   const setup=event.target.closest('[data-cli-provider]');
   if(!setup)return;
   const {cliProvider:provider,cliAction:action,profile}=setup.dataset;
   if(action==='remove'&&!window.confirm('Disconnect this profile from Studio? Its local files will be kept in a disconnected folder.'))return;
   setup.disabled=true;
   try{
    if(action==='add'||action==='remove'){
     await api('mcp/profiles',{provider,action,profile,label:$('mcp-profile-label-'+provider)?.value.trim()});
     showCliAccounts(await api('mcp/providers'));
     toast(action==='add'?'Profile added. Open sign-in to connect it.':'Profile removed from Studio.');
    }else{
     const result=await api('mcp/providers/setup',{provider,action});
     toast(result.message);
    }
   }catch(error){toast(error.message,true);}
   finally{setup.disabled=false;}
  };
  $('mcp-cli-refresh').onclick=async event=>{
   const refresh=event.currentTarget;
   refresh.disabled=true;
   try{showCliAccounts(await api('mcp/providers'));}
   catch(error){toast(error.message,true);}
   finally{refresh.disabled=false;}
  };
  api('mcp/providers').then(result=>{
   if(!routerButton.isConnected)return;
   showCliAccounts(result);
   showRouter(result.router);
   routerStatus.textContent=result.router.configured?'Saved connection. Run Test to confirm it still works.':'No API connection saved.';
  }).catch(error=>{routerStatus.textContent=error.message;}).finally(()=>{routerButton.disabled=false;});
  routerButton.onclick=async()=>{
   routerButton.disabled=true;
   routerStatus.textContent='Testing the selected model…';
   const keyField=$('mcp-router-api-key');
   try{
    const result=await api('mcp/router/verify',{endpoint:$('mcp-router-endpoint').value.trim(),model:$('mcp-router-model').value.trim(),apiKey:keyField.value,useForRevisions:$('mcp-router-revisions').checked});
    if(routerButton.isConnected){showRouter(result);routerStatus.textContent=`Connected. ${result.model} responded and the settings were saved.`;}
   }catch(error){routerStatus.textContent=error.message;}
   finally{keyField.value='';routerButton.disabled=false;}
  };
  $('mcp-auto-repair-enabled').checked=repair.enabled;
  $('mcp-auto-repair-provider').value=repair.provider||'codex';
  const repairModels={
   codex:['gpt-6-luna','gpt-6.2-sol','gpt-6.1-terra','gpt-6.3-astra'],
   gemini:['gemini-3-flash-preview','gemini-3-pro-preview','gemini-2.5-flash','gemini-2.5-pro'],
   claude:['sonnet','opus','haiku'],
   antigravity:['gemini-4-hydrogen-medium','gemini-4-hydrogen-low','gemini-4-carbon-medium','gemini-4-neon-medium']
  };
  const repairProvider=$('mcp-auto-repair-provider'),repairChoice=$('mcp-auto-repair-model-choice'),customRepairModel=$('mcp-auto-repair-model');
  const showCustomRepairModel=()=>{
   const custom=repairChoice.value==='__custom__';
   const field=$('mcp-custom-model-field');
   field.hidden=!custom;
   field.style.display=custom?'':'none';
   customRepairModel.disabled=!custom;
  };
  const showRepairModels=model=>{
   const models=repairModels[repairProvider.value]||[];
   repairChoice.replaceChildren(new Option('Provider default',''),...models.map(id=>new Option(id,id)),new Option('Custom model ID…','__custom__'));
   repairChoice.value=model&&!models.includes(model)?'__custom__':model;
   customRepairModel.value=repairChoice.value==='__custom__'?model:'';
   showCustomRepairModel();
  };
  showRepairModels(repair.model||'');
  repairProvider.onchange=()=>showRepairModels(bootstrap.autoRepair?.modelsByProvider?.[repairProvider.value]||'');
  repairChoice.onchange=showCustomRepairModel;
  $('mcp-auto-repair-status').textContent=repair.enabled?'On for future failed jobs.':'Off.';
  $('mcp-auto-repair-save').onclick=async()=>{
   if(repairChoice.value==='__custom__'&&!customRepairModel.value.trim()){toast('Enter a custom model ID.',true);return;}
   const button=$('mcp-auto-repair-save');button.disabled=true;
   try{
    const saved=await api('mcp/auto-repair',{enabled:$('mcp-auto-repair-enabled').checked,provider:$('mcp-auto-repair-provider').value,model:repairChoice.value==='__custom__'?customRepairModel.value.trim():repairChoice.value});
    bootstrap.autoRepair=saved;
    if(current==='mcp')$('mcp-auto-repair-status').textContent=saved.enabled?'On for future failed jobs.':'Off.';
   }catch(error){toast(error.message,true);}finally{button.disabled=false;}
  };
  $('mcp-diagnose').onclick=async()=>{try{await runMcpCheck('',true);}catch(error){toast(error.message,true);}};
  $('mcp-inspect').onclick=async()=>{const story=$('mcp-inspect-story').value;if(!story){toast('Choose a saved story to inspect.',true);return;}try{await runMcpCheck(story);toast('Story status loaded from the MCP pipeline_status tool.');}catch(e){toast(e.message,true);}};
  $('mcp-copy-config').onclick=async()=>{const text=$('mcp-config').value;try{await navigator.clipboard.writeText(text);toast('MCP client configuration copied.');}catch(_){$('prompt-title').textContent='MCP client configuration';$('prompt-text').value=text;$('prompt-dialog').showModal();$('prompt-text').focus();$('prompt-text').select();toast('Press Ctrl+C to copy the selected config.');}};
  $('mcp-copy-workflow').onclick=async()=>{try{const result=await api('mcp/workflow-instruction',{stories:selectedStories(),generate:$('mcp-generate').checked});$('mcp-workflow-text').value=result.instruction;try{await navigator.clipboard.writeText(result.instruction);toast('Workflow instruction copied. Generation '+(result.arguments.generate?'is enabled':'is disabled')+'.');}catch(_){$('mcp-workflow-text').focus();$('mcp-workflow-text').select();toast('Instruction prepared. Press Ctrl+C to copy it.');}}catch(e){toast(e.message,true);}};
  document.querySelectorAll('[data-mcp-story]').forEach(el=>el.onchange=remember);
  $('mcp-generate').onchange=remember;
 }
 if(current==='prompts'){
  $('masterPreset').onchange=()=>{remember();loadMasterPrompt();};
  $('masterPurpose').onchange=()=>{remember();loadMasterPrompt();};
  $('copy-master-prompt').onclick=async()=>{const text=$('master-prompt-text');try{await navigator.clipboard.writeText(text.value);toast('Master prompt copied.');}catch(_){text.focus();text.select();toast('Press Ctrl+C to copy the selected master prompt.');}};
 }

 if($('queueFilter'))filterStoryQueue($('queueFilter').value);
 if($('queuePreset'))$('queuePreset').onchange=()=>{filterStoryQueue($('queueFilter').value,{clearExcluded:true});remember();};
 if($('queueSearch'))$('queueSearch').oninput=()=>filterStoryQueue($('queueFilter').value);
 document.querySelectorAll('[data-queue-story]').forEach(el=>el.onchange=()=>{updateStoryQueueCount();remember();});updateStoryQueueCount();
 $('view-form')?.addEventListener('submit',e=>e.preventDefault());
 if(current==='writer'){
  $('attach-ready-txt').onclick=async()=>{if($('writerProvider')?.value==='google_vids'&&window.pywebview?.api){try{const file=await nativeBridge('choose_file','story');if(file){$('readyScript').value=file;remember();}}catch(e){toast(e.message,true);}return;}if(!window.pywebview?.api){$('ready-txt-file').click();return;}try{const result=await nativeBridge('choose_ready_script');if(!result||!$('readyScript'))return;$('readyScript').value=result.text;$('readyThumbnailFolder').value=result.folder;$('ready-txt-name').textContent=result.name;updateWriterDuration();remember();toast('TXT loaded. Matching thumbnails will copy from its folder during import.');}catch(e){toast(e.message,true);}};
  $('ready-txt-file').onchange=async event=>{
   const file=event.target.files?.[0];if(!file)return;
   try{
    if(!/\.txt$/i.test(file.name))throw Error('Choose a .txt file containing ready scripts.');
    const bytes=new Uint8Array(await file.arrayBuffer());
    const encoding=bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':'utf-8';
    const text=new TextDecoder(encoding,{fatal:true}).decode(bytes).replace(/^\uFEFF/,'');
    if(!text.trim())throw Error('The selected TXT file is empty.');
    if(!$('readyScript'))return;
    $('readyScript').value=text;$('ready-txt-name').textContent=file.name;
    updateWriterDuration();remember();toast('TXT loaded. Review the scripts, then click Import script → story files.');
   }catch(error){toast(error.message,true);}
   finally{if($('ready-txt-file'))$('ready-txt-file').value='';}
  };
  $('writerProvider').onchange=()=>{setSource($('source').value);remember();};
  $('preset').onchange=()=>{updateReadyProfileVisibility();updateWriterDuration();};updateReadyProfileVisibility();$('readyScript').oninput=updateWriterDuration;bindWriterNumbers();$('matchSource').onchange=updateWriterDuration;updateWriterDuration();
 }
 if($('story'))$('story').onchange=()=>updateStoryInfo($('story').value);
 if($('library-search'))$('library-search').oninput=()=>{$('library-table').innerHTML=table(library.filter(s=>s.title.toLowerCase().includes($('library-search').value.toLowerCase())));setupCardVisibility();};
 if($('reuseRefs'))$('reuseRefs').onchange=()=>{if($('reuseRefs').checked){$('genRefs').checked=false;$('newProject').checked=false;}};
 if($('genRefs'))$('genRefs').onchange=()=>{if($('genRefs').checked)$('reuseRefs').checked=false;};
 if($('newProject'))$('newProject').onchange=()=>{if($('newProject').checked)$('reuseRefs').checked=false;};
 if($('multilingualMode')){
  const syncLanguageMode=()=>{const enabled=$('multilingualMode').value==='multiple';$('multilingualEnabled').checked=enabled;document.querySelectorAll('[id^="multiLang_"],[id^="multiProvider_"],[id^="multiVoice_"]').forEach(el=>el.disabled=!enabled);const run=document.querySelector('[data-action="render_multilingual"]');if(run)run.disabled=!enabled;const local=document.querySelector('[data-action="render_local_multilingual"]');if(local)local.disabled=!enabled;};
  $('multilingualMode').onchange=()=>{syncLanguageMode();remember();};syncLanguageMode();
 }
 if($('clean-completed-stories'))$('clean-completed-stories').onclick=async()=>{
  const button=$('clean-completed-stories');
  const status=$('story-cleanup-status');
  if(!await confirmAction('Clean completed stories?','Permanently remove intermediate clips, logs, editing caches and completed local dubbing caches from verified final stories and verified joined videos in Done folders across all presets. Final videos, raw videos, visual prompts and dubbing metadata are retained.'))return;
  button.disabled=true;
  status.textContent='Scanning and cleaning completed stories...';
  try{
   const result=await api('stories/cleanup',{});
   const size=(result.bytes/1024/1024).toFixed(1);
   status.textContent=result.items?`Cleaned ${result.items} items across ${result.stories} stories. Freed ${size} MiB.`:'No eligible work files found.';
   if(result.errors)status.textContent+=` Skipped ${result.errors} unreadable or locked items.`;
  }catch(error){status.textContent=error.message;toast(error.message,true);}
  finally{button.disabled=false;}
 };
 if($('save-shared'))$('save-shared').onclick=async()=>{try{const p=payload();p.referenceFolders=Object.fromEntries(bootstrap.presets.map((preset,i)=>[preset.id,$('ref-folder-'+i).value]));p.globalWorkflow={generationOnly:$('globalGenerationOnly').checked,rotateQueueAccounts:$('globalRotateAccounts').checked,videosPerAccount:Number($('globalVideosPerAccount').value),activityCooldownEnabled:$('globalActivityCooldown').checked,activityCooldownSeconds:Number($('globalActivitySeconds').value),activityMaxAttempts:Number($('globalActivityAttempts').value),videoModel:$('globalVideoModel').value,videoAspect:$('globalVideoAspect').value,videoResolution:$('globalVideoResolution').value,videoDownloadVersion:$('globalVideoDownloadVersion').value,videoSeconds:Number($('globalVideoSeconds').value),automationCdp:Number($('globalAutomationCdp').value),agentPromptsPerBatch:Number($('globalAgentBatchSize').value)};p.preset_reference_modes=Object.fromEntries(['agent','ingredients','omni'].map(mode=>[mode,$('library-mode-'+mode).checked]));await api('settings',p);$('apiKeys').value='';toast('Shared settings saved.');bootstrap=await api('bootstrap');}catch(e){toast(e.message,true);}};
}
document.addEventListener('click',async e=>{
 const b=e.target.closest('button');if(!b)return;
 try{
  if(b.hasAttribute('data-open-writer'))await nativeBridge('open_story_writer');
  if(b.dataset.view)navigate(b.dataset.view==='agent'&&b.classList.contains('nav-item')?(preferences.generationMode||'agent'):b.dataset.view);
  if(b.dataset.source)setSource(b.dataset.source);
  if(b.hasAttribute('data-open-manual-job')){
   e.preventDefault();
   navigate('manual');
   focusManualJob(b.dataset.openManualJob);
   return;
  }
  if(b.hasAttribute('data-move-manual')){
   e.preventDefault();
   const dialog=document.createElement('dialog');
   dialog.innerHTML='<form><h2>Move to manual job</h2><div class="field"><label for="move-manual-gmail">Google account Gmail</label><input id="move-manual-gmail" type="email" required></div><div class="field"><label for="move-manual-url">Flow project URL</label><input id="move-manual-url" type="url" required></div><p role="alert"></p><div class="dialog-actions"><button type="button" class="button">Cancel</button><button type="submit" class="button primary">Save to Manual Jobs</button></div></form>';
   dialog.querySelector('button[type=button]').onclick=()=>dialog.close();
   dialog.addEventListener('close',()=>dialog.remove(),{once:true});
   dialog.querySelector('form').onsubmit=async event=>{
    event.preventDefault();
    const submit=dialog.querySelector('button[type=submit]');
    submit.disabled=true;
    try{
     await api('library/manual-job',{story:b.dataset.moveManual,gmail:dialog.querySelector('#move-manual-gmail').value,project:dialog.querySelector('#move-manual-url').value});
     dialog.close();await refreshData();navigate('manual');focusManualJob(b.dataset.moveManual);
     toast('Moved to Manual Jobs.');
    }catch(error){dialog.querySelector('[role=alert]').textContent=error.message;submit.disabled=false;}
   };
   document.body.append(dialog);dialog.showModal();
   return;
  }
  if(b.hasAttribute('data-story-incomplete')){
   e.preventDefault();
   b.disabled=true;
   try {
    const incomplete=b.dataset.incompleteValue==='true';
    await api('library/status',{story:b.dataset.storyIncomplete,incomplete});
    remember();
    forms[current].queue=(forms[current].queue||[]).filter(path=>path!==b.dataset.storyIncomplete);
    await refreshData();render();
    if(incomplete)filterStoryQueue('incomplete');
    toast(incomplete?'Moved to Incomplete.':'Manual incomplete status removed.');
   } finally {b.disabled=false;}
   return;
  }
  if(b.hasAttribute('data-story-done')){
   e.preventDefault();
   await api('library/status',{story:b.dataset.storyDone,alreadyDone:b.dataset.doneValue==='true'});
   remember();forms[current].queue=(forms[current].queue||[]).filter(path=>path!==b.dataset.storyDone);
   await refreshData();render();toast(b.dataset.doneValue==='true'?'Moved to Already done.':'Manual done status removed.');return;
  }
  if(b.dataset.queueFilter){filterStoryQueue(b.dataset.queueFilter,{clearExcluded:true});remember();}
  if(b.dataset.action)await runAction(b.dataset.action);
  if(b.dataset.stopLane){const result=await api(`jobs/stop-lane/${b.dataset.stopLane}`,{});await pollJobs();if(!result.stopped)toast('No generation or Auto Repair is running in this queue.');}
  if(b.dataset.browse){const file=await nativeBridge('choose_file',b.dataset.kind);if(file){$(b.dataset.browse).value=file;if(b.dataset.browse==='story')updateStoryInfo(file);remember();}}
  if(b.dataset.story)await showStory(b.dataset.story);
  if(b.dataset.use){forms[b.dataset.use]={...forms[b.dataset.use],story:preferences.selectedStory,from:'1',to:''};navigate(b.dataset.use);}
  if(b.dataset.prompt){const p=promptData.find(x=>x.number===Number(b.dataset.prompt));$('prompt-title').textContent=`Scene ${p.number} · ${p.title}`;$('prompt-text').value=p.prompt;$('prompt-dialog').showModal();}
  if(b.hasAttribute('data-email-edit')){const index=b.dataset.emailEdit;$('account-email-editor-'+index).classList.remove('hidden');$('account-email-input-'+index).focus();}
  if(b.hasAttribute('data-email-cancel')){const index=b.dataset.emailCancel;const input=$('account-email-input-'+index);input.value=input.defaultValue;$('account-email-editor-'+index).classList.add('hidden');}
  if(b.hasAttribute('data-email-save')){const input=$('account-email-input-'+b.dataset.emailSave);if(!input.reportValidity())return;b.disabled=true;try{await api('accounts/email',{label:b.dataset.label,email:input.value});accounts=await api('accounts');if(current==='accounts')render();toast('Account email saved.');}finally{b.disabled=false;}}
  if(b.hasAttribute('data-reset-day')){const value=$('credits-reset-'+b.dataset.resetDay).value;await api('accounts/reset-day',{label:b.dataset.label,day:value===''?null:value});accounts=await api('accounts');if(current==='accounts')render();toast('Monthly reset day saved.');}
  if(b.dataset.account)await runAction('account_'+b.dataset.account,{label:b.dataset.label,cdp:bootstrap.globalWorkflow.automationCdp});
 }catch(err){toast(err.message,true);}
});
$('close-prompt').onclick=()=>$('prompt-dialog').close();
$('copy-prompt').onclick=async()=>{try{await navigator.clipboard.writeText($('prompt-text').value);toast('Full scene prompt copied.');}catch(_){$('prompt-text').focus();$('prompt-text').select();toast('Press Ctrl+C to copy the selected prompt.');}};
$('open-dubbing-window').onclick=async()=>{try{await nativeBridge('open_dubbing');}catch(e){toast(e.message,true);}};
$('open-vids-window').onclick=async()=>{try{await nativeBridge('open_google_vids');}catch(e){toast(e.message,true);}};
$('open-writer-window').onclick=async()=>{try{await nativeBridge('open_story_writer');}catch(e){toast(e.message,true);}};
$('legacy').onclick=async()=>{try{await nativeBridge('open_legacy');}catch(e){toast(e.message,true);}};
$('refresh').onclick=async()=>{try{await refreshData();render();toast('Library refreshed.');}catch(e){toast(e.message,true);}};
$('toggle-log').onclick=()=>{const open=$('activity').classList.toggle('expanded');document.body.classList.toggle('log-open',open);};
$('job-picker').onchange=()=>{selectedJob=$('job-picker').value;cursor=0;logLines=[];logView.reset();pollJobs();};
$('pause-log').onclick=()=>{logPaused=logView.pause(!logPaused);$('pause-log').textContent=logPaused?'Resume log':'Pause log';};
$('copy-log').onclick=async()=>{let full=logLines.join('\n');try{if(selectedJob)full=(await api(`jobs/${selectedJob}/log`)).text||full;await navigator.clipboard.writeText(full);toast('Full job log copied.');}catch(_){$('prompt-title').textContent='Full job log';$('prompt-text').value=full;$('prompt-dialog').showModal();$('prompt-text').focus();$('prompt-text').select();toast('Press Ctrl+C to copy the selected log.');}};
$('stop-job').onclick=async()=>{if(selectedJob){await api(`jobs/${selectedJob}/stop`,{});pollJobs();}};
$('mark-incomplete').onclick=async()=>{if(!selectedJob)return;const button=$('mark-incomplete');button.disabled=true;try{const result=await api(`jobs/${selectedJob}/mark-incomplete`,{});toast(`Saved resume checkpoint, account and Flow URL to ${result.file}; job stopped.`);remember();await refreshData();render();await pollJobs();}catch(e){toast(e.message,true);await pollJobs();}};
$('resume-incomplete').onclick=async()=>{
 try {
 const {projects}=await api('incomplete-projects');
 const dialog=$('incomplete-dialog'),search=$('incomplete-search'),preset=$('incomplete-preset');
 search.value='';preset.innerHTML='<option value="">All presets</option>'+[...new Set(projects.map(p=>String(p.preset||'Other')))].sort().map(p=>`<option value="${esc(p)}">${esc(p)}</option>`).join('');
 const draw=()=>{
 const filtered=projects.filter(p=>(!preset.value||String(p.preset||'Other')===preset.value)&&`${p.title} ${p.gmail}`.toLowerCase().includes(search.value.toLowerCase()));
 $('incomplete-list').innerHTML=filtered.map(p=>`<div class="panel"><b>${esc(p.title)}</b><p>${esc(p.gmail||'No saved Gmail')} · ${esc(new Date(p.markedAt*1000).toLocaleString())}</p><small>${esc(p.preset)} · ${esc(p.phase)}</small><p>${esc(p.project)}</p><button class="button primary" data-incomplete-index="${projects.indexOf(p)}" ${!p.resumable||!p.gmail?'disabled':''}>Resume this project</button> <button class="button" data-incomplete-complete="${projects.indexOf(p)}" ${!p.story?'disabled':''}>Completed</button></div>`).join('')||'<p>No matching incomplete projects.</p>';
 $('incomplete-list').querySelectorAll('[data-incomplete-index]').forEach(button=>button.onclick=async()=>{
 button.disabled=true;
 try{const p=projects[Number(button.dataset.incompleteIndex)];const job=await api('incomplete-projects/resume',{story:p.story,project:p.project,view:'agent'});selectedJob=job.id;cursor=0;logLines=[];logView.reset('Restoring saved account and resuming incomplete project…');dialog.close();$('activity').classList.add('expanded');document.body.classList.add('log-open');await pollJobs();}catch(e){toast(e.message,true);button.disabled=false;}
 });
 $('incomplete-list').querySelectorAll('[data-incomplete-complete]').forEach(button=>button.onclick=async()=>{
  const project=projects[Number(button.dataset.incompleteComplete)];
  const buttons=[...button.closest('.panel').querySelectorAll('button:not(:disabled)')];
  buttons.forEach(control=>control.disabled=true);
  try{
   await api('incomplete-projects/complete',{story:project.story,project:project.project});
   const index=projects.indexOf(project);
   if(index!==-1)projects.splice(index,1);
   draw();
   toast('Project marked completed.');
  }catch(e){buttons.forEach(control=>control.disabled=false);toast(e.message,true);}
 });
 };
 search.oninput=draw;preset.onchange=draw;$('close-incomplete').onclick=()=>dialog.close();draw();dialog.showModal();
 }catch(e){toast(e.message,true);}
};
let dataRefresh;
function refreshData(){
 if(!dataRefresh)dataRefresh=Promise.all([api('library'),api('accounts'),vidsOnly?api('google-vids/account'):null])
  .then(([stories,catalog,vidsAccount])=>{library=stories;accounts={...catalog,vidsLabel:vidsAccount?.label};}).finally(()=>{dataRefresh=null;});
 return dataRefresh;
}
let polling=false;
async function pollJobs(){
 if(polling)return;polling=true;
 try{
  const previous=knownJobs;knownJobs=(await api('jobs')).filter(j=>studioSurface==='studio'||j.lane===studioSurface);const active=knownJobs.filter(j=>j.status==='running');$('running-pill').textContent=active.length?`${active.length} active job${active.length===1?'':'s'}`:'No active jobs';$('running-pill').classList.toggle('busy',active.length>0);$('activity').classList.toggle('busy',active.length>0);
  if(!selectedJob&&knownJobs.length)selectedJob=knownJobs[0].id;
  const pickerHTML=knownJobs.length?knownJobs.map(j=>`<option value="${j.id}" ${j.id===selectedJob?'selected':''}>${esc(j.lane+' · '+j.action+' · '+j.status)}</option>`).join(''):'<option>No jobs yet</option>';if($('job-picker').innerHTML!==pickerHTML)$('job-picker').innerHTML=pickerHTML;
  if(selectedJob){const data=await api(`jobs/${selectedJob}?after=${cursor}`);cursor=data.cursor;logLines.push(...data.logs.map(x=>x.text));logView.append(data.logs.map(x=>x.text));$('stop-job').disabled=data.status!=='running'&&!data.repair_pending;$('mark-incomplete').disabled=data.lane!=='flow'||data.status==='completed';$('activity-status').textContent=`${data.lane==='writer'?'Writing':data.lane==='editing'?'Video editing':data.lane==='dubbing'?'Dubbing':'Flow'} · ${data.status}`;}else $('mark-incomplete').disabled=true;
  const finished=knownJobs.some(j=>j.status!=='running'&&previous.find(p=>p.id===j.id)?.status==='running');
  const vidsBatchAdvanced=current==='vids'&&knownJobs.some(j=>j.action==='google_vids_batch'&&j.status==='running'&&j.operation>(previous.find(p=>p.id===j.id)?.operation||1));
  if(finished||vidsBatchAdvanced){await refreshData();if(['home','library','accounts'].includes(current))render();else if(['agent','ingredients','omni','manual','vids'].includes(current)){remember();render();}}
  if(current==='reverse'&&knownJobs.some(j=>j.action==='reverse_video'&&j.status==='completed'&&previous.find(p=>p.id===j.id)?.status!=='completed'))await refreshReverseRuns();
 }catch(e){$('activity-status').textContent='Connection interrupted';}finally{polling=false;}
}
async function init(){try{bootstrap=await api('bootstrap');preferences=bootstrap.preferences;applyTheme(preferences.theme);Object.assign(forms,preferences.forms||{});
const legacyLocalMap=forms.agent?.audioFirstLocalMap;
if(legacyLocalMap&&forms.audio?.audioFirstLocalMap===undefined)forms.audio={...forms.editing,...forms.settings,...forms.audio,audioFirstLocalMap:legacyLocalMap};
for(const mode of ['agent','ingredients','omni']){if(!forms[mode])forms[mode]={...bootstrap.workflowDefaults[mode]};}current=vidsOnly?'vids':dubbingOnly?'audio':writerOnly?(['writer','prompts'].includes(preferences.current)?preferences.current:'writer'):preferences.current in names?preferences.current:'home';if(studioSurface!=='studio')for(const id of ['open-dubbing-window','open-vids-window'])$(id).classList.add('hidden');if(vidsOnly){document.title='VEO3 Google Vids';for(const id of ['legacy','open-writer-window','mark-incomplete','resume-incomplete'])$(id).classList.add('hidden');}if(dubbingOnly){document.title='VEO3 Dubbing';for(const id of ['legacy','open-writer-window','mark-incomplete','resume-incomplete'])$(id).classList.add('hidden');document.querySelector('.brand div').innerHTML='VEO3 <b>DUBBING</b><small>LOCAL VIDEO DUBBING</small>';$('log').textContent='Your dubbing logs will appear here.';}if(writerOnly){document.title='VEO3 Story Writer';$('legacy').classList.add('hidden');$('open-writer-window').classList.add('hidden');document.querySelector('.brand div').innerHTML='VEO3 <b>STORY WRITER</b><small>WRITE WHILE FLOW RUNS</small>';}render();refreshData().then(()=>{render();remember();}).catch(e=>toast(e.message,true));pollJobs();setInterval(pollJobs,1200);}catch(e){$('main').innerHTML=`<div class="panel"><h2>Could not load the studio</h2><p>${esc(e.message)}</p></div>`;}}
let saveTimer;document.addEventListener('input',e=>{if(e.target.closest('#view-form')&&!['apiKeys','heygen-key'].includes(e.target.id)){clearTimeout(saveTimer);saveTimer=setTimeout(remember,600);}});
init();

// Keep multilingual Google voice names selectable immediately on provider changes.
document.addEventListener('change',event=>{
 if(['audioFirstEnabled','fullVoiceoverFirstEnabled'].includes(event.target.id)&&event.target.checked){const other=$(event.target.id==='audioFirstEnabled'?'fullVoiceoverFirstEnabled':'audioFirstEnabled');if(other)other.checked=false;remember();}
 const id=event.target.id||'';if(!id.startsWith('multiProvider_'))return;
 const code=id.slice('multiProvider_'.length),previous=$('multiVoice_'+code);if(!previous)return;
 const google=event.target.value==='google',control=document.createElement(google?'select':'input');
 control.id=previous.id;control.className=previous.className;
 if(google){for(const name of 'Achernar Achird Algenib Algieba Alnilam Aoede Autonoe Callirrhoe Charon Despina Enceladus Erinome Fenrir Gacrux Iapetus Kore Laomedeia Leda Orus Puck Pulcherrima Rasalgethi Sadachbia Sadaltager Schedar Sulafat Umbriel Vindemiatrix Zephyr Zubenelgenubi'.split(' ')){const option=document.createElement('option');option.value=option.textContent=name;control.append(option);}control.value=[...control.options].some(o=>o.value===previous.value)?previous.value:'Alnilam';}
 else{control.type='text';control.value='';}
 previous.replaceWith(control);remember();
});
