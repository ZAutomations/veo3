const fs=require('fs'),path=require('path'),{execFileSync}=require('child_process');
function editingPython(){
 const candidates=[];
 if(process.env.VEO_PYTHON)candidates.push(process.env.VEO_PYTHON);
 if(process.platform==='win32'){
  try{
   const output=execFileSync('py',['-0p'],{encoding:'utf8',timeout:10000,windowsHide:true});
   for(const line of output.split(/\r?\n/)){
    const match=line.match(/([A-Za-z]:\\.*?pythonw?\.exe)\s*$/i);
    if(match&&!candidates.includes(match[1]))candidates.push(match[1]);
   }
  }catch{}
  const roots=[process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'Programs','Python'),
   process.env.USERPROFILE&&path.join(process.env.USERPROFILE,'AppData','Local','Programs','Python')].filter(Boolean);
  for(const root of roots){
   try{for(const name of fs.readdirSync(root)){
    const candidate=path.join(root,name,'python.exe');
    if(/^Python\d+$/i.test(name)&&fs.existsSync(candidate)&&!candidates.includes(candidate))candidates.push(candidate);
   }}catch{}
  }
 }
 if(!candidates.includes('python'))candidates.push('python');
 const probe='import numpy, PIL, moviepy, scipy, whisper';
 for(const candidate of candidates){
  try{execFileSync(candidate,['-c',probe],{stdio:'ignore',timeout:20000,windowsHide:true});return candidate;}catch{}
 }
 throw Error('Video Editing needs Python with NumPy, Pillow, MoviePy, SciPy and Whisper installed.');
}
function videoPreset(video){
 const folder=path.dirname(path.resolve(video));
 const stories=fs.readdirSync(folder).filter(f=>/_story\.json$/i.test(f));
 if(stories.length!==1)return false;
 const story=JSON.parse(fs.readFileSync(path.join(folder,stories[0]),'utf8').replace(/^\uFEFF/,''));
 return story.preset_id||story.preset;
}
function hasPresetAsset(preset,suffix,extensions){
 if(!/^[a-z0-9][a-z0-9-]*$/.test(preset||''))return false;
 const folder=require('./preset_reference_library').folderName(preset);
 const names=folder===preset?[[preset,preset]]:[[folder,folder],[folder,preset],[preset,preset]];
 return names.some(([dir,stem])=>extensions.some(ext=>fs.statSync(path.join(
  __dirname,'Preset References',dir,stem+suffix+ext),{throwIfNoEntry:false})?.isFile()));
}
function hasPresetCTA(video,cfg){
 return cfg.preset_cta_enabled!==false&&hasPresetAsset(videoPreset(video),'CTA',['.mp4','.mov','.mkv','.webm']);
}
function hasCustomBGM(preset,cfg){
 if(cfg.custom_bgm_enabled===false)return false;
 if(cfg.custom_bgm_source==='manual')return Boolean(cfg.custom_bgm_file);
 return hasPresetAsset(preset,'BGM',['.wav','.mp3']);
}
function runAfterJoin(video,report,preparedStory=null){
 const file=path.join(__dirname,'video_editing_settings.json');
 let cfg;
 try {cfg=process.env.VEO_EDITING_SETTINGS?JSON.parse(process.env.VEO_EDITING_SETTINGS):fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{editing_auto_apply:true,editing_camera_enabled:true};}
 catch(e){throw Error('Cannot read Video Editing settings: '+e.message);}
 if(cfg) console.log(`Post-join camera transition request: ${cfg.editing_camera_enabled?'ON':'OFF'}; auto-apply: ${cfg.editing_auto_apply===false?'OFF':'ON'}.`);
 if(!cfg||cfg.editing_auto_apply===false)return;
 const effects=['silence_removal_enabled','editing_transitions_enabled','clipper_captions_enabled','editing_camera_enabled'].some(k=>cfg[k])||Object.keys(cfg).some(k=>k.startsWith('camera_effect_')&&k!=='camera_effect_duration'&&cfg[k]===true)||Math.abs(Number(cfg.editing_speed??1)-1)>1e-8||cfg.voiceover_mode&&cfg.voiceover_mode!=='native';
 const preset=videoPreset(video);
 const mapCamera=preset==='map-animation-new';
 if(!preparedStory&&!effects&&!hasCustomBGM(preset,cfg)&&!mapCamera&&!hasPresetCTA(video,cfg))return;
 console.log('Applying saved Video Editing settings to the completed combined video...');
 const python=editingPython();
 console.log('Video Editing Python: '+python);
 execFileSync(python,[path.join(__dirname,'video_editing.py'),video,'--auto','--order-report',report,...(preparedStory?['--story-json',preparedStory]:[])],
  {cwd:__dirname,env:process.env,stdio:'inherit',windowsHide:true,timeout:7200000});
 const folder=path.dirname(path.resolve(video)),stories=fs.readdirSync(folder).filter(f=>/_story\.json$/i.test(f));
 if(preparedStory||stories.length===1){
  const storyFile=preparedStory||path.join(folder,stories[0]),story=JSON.parse(fs.readFileSync(storyFile,'utf8').replace(/^\uFEFF/,''));
  if(story.audio_first&&story.multilingual?.enabled){
   const request=path.join(folder,'multilingual_render_request.json');
   fs.writeFileSync(request,JSON.stringify({story:storyFile,editingSettings:cfg}));
   execFileSync(python,[path.join(__dirname,'multilingual.py'),request],{cwd:__dirname,env:process.env,stdio:'inherit',windowsHide:true,timeout:7200000});
  }
 }
}
module.exports={runAfterJoin,editingPython,hasPresetCTA};
