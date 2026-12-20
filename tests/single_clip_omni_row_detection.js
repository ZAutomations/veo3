const assert=require('assert');
const {tileSnapshot,locateJob}=require('../single_clip_omni_media');
const original={window:global.window,document:global.document};
const rect=()=>({x:0,y:0,width:200,height:300});
const prompt='Sarah (female voice): "Because you paid my bride price? Because you provide for this family, I don\'t deserve to rest?"';
function fixture({spinner=false,queued=false,video=false,policyText=false,failure=false,providerRefusal=false}={}){
 const thumbnail={currentSrc:'https://flow-content.google/image/scene12-thumbnail',getAttribute:()=>''};
 const player={currentSrc:'blob:https://flow.google.com/completed-video',getAttribute:()=>''};
 const tile={textContent:'',parentElement:null,getBoundingClientRect:rect,
  querySelectorAll:s=>s==='video'?(video?[player]:[]):s==='video,source,img'?(video?[player]:[thumbnail]):[],
  querySelector:s=>s.includes('Generated video thumbnail')&&!video?thumbnail:null};
 const preview={parentElement:null,textContent:'',querySelector:()=>null,querySelectorAll:s=>s==='flow-video-tile'?[tile]:[]};
 const rowText=prompt+(queued?'\nQueued':'')+(policyText?'\nAuthoring policy: Handle reputational risk and content policy during editorial review.':'')+(failure?'\nThis prompt might violate our policies.':'')+(providerRefusal?"\nFailed\nI can't generate the video you requested right now due to interests of third-party content providers. Please edit your prompt and try again.":'');
 const row={parentElement:null,textContent:rowText,innerText:rowText,querySelectorAll:s=>s==='flow-video-tile'?[tile]:[],
  querySelector:s=>s.includes('spinner')&&spinner?{}:null};
 const grid={parentElement:null,textContent:'Some other scene',querySelector:()=>null,querySelectorAll:s=>s==='flow-video-tile'?[tile,{}]:[]};
 tile.parentElement=preview;preview.parentElement=row;row.parentElement=grid;
 global.window={};global.document={querySelectorAll:s=>s==='flow-video-tile'?[tile]:[]};
 return tileSnapshot();
}
try{
 const tiles=fixture();assert.equal(tiles[0].text,prompt);assert(tiles[0].ready);
 assert.equal(locateJob(tiles,{number:12,prompt,scene:{dialogue:[{line:'Because you paid my bride price? Because you provide for this family, I don\'t deserve to rest?'}]}}).key,tiles[0].key);
 assert(!tiles[0].text.includes('Some other scene'));
 const player=fixture({video:true,spinner:true});assert(player[0].ready,'buffering after generation is not a queued generation');
 const queued=fixture({video:true,spinner:true,queued:true});assert(queued[0].busy&&!queued[0].ready,'explicit queue status must block completion');
 assert(fixture({queued:true,policyText:true})[0].busy,'source prompt policy language must not look like a failed tile');
 assert(fixture({failure:true})[0].failed,'visible provider failure must still be recognized');
 const provider=fixture({providerRefusal:true})[0];
 assert(provider.failed&&/third-party content providers/.test(provider.failureReason),'retain the detailed provider refusal, even below a generic Failed heading');
 console.log('PASS: sibling prompt row identifies scene 12; neighbour excluded; completed thumbnail/blob player accepted; actual queued state still blocked.');
}finally{global.window=original.window;global.document=original.document;}
