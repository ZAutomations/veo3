const assert=require('assert'),{inspectLayout}=require('../flow_composer_layout');
let clicked=[];const panel={getBoundingClientRect:()=>({width:344,height:512})};
const close={getBoundingClientRect:()=>({width:34,height:34}),classList:{contains:()=>false},closest:s=>s==='flow-agent-panel'?panel:s==='.agent-panel-header'?{}:null,click:()=>clicked.push('agent-close')};
const other={getBoundingClientRect:()=>({width:34,height:34}),classList:{contains:()=>false},closest:()=>null,click:()=>{throw Error('Unrelated Close clicked')}};
global.document={querySelectorAll:s=>{assert.equal(s,'button[aria-label="Close"]');return [other,close]}};
assert.equal(inspectLayout(false),'side-session');assert.deepEqual(clicked,[]);assert.equal(inspectLayout(true),'side-session');assert.deepEqual(clicked,['agent-close']);
console.log('PASS: new Agent panel closes without legacy class; unrelated Close excluded');

const {normalize}=require('../flow_composer_layout');

async function checkFailedTileRetryLayout(){
 let panelOpen=true;
 let pollCount=0;
 close.click=()=>clicked.push('retry-close');
 global.document.querySelectorAll=selector=>selector==='button[aria-label="Close"]'
  ? (panelOpen?[other,close]:[other])
  : [];
 global.innerHeight=900;
 const page={
  evaluate:async(fn,...args)=>fn(...args),
  waitForFunction:async(fn,options,...args)=>{
   pollCount++;
   assert.equal(Boolean(fn(...args)),false,'wait while the panel is open');
   panelOpen=false;
   pollCount++;
   if(!fn(...args))throw Error('Waiting failed: 15000ms exceeded');
  },
 };
 assert.equal(await normalize(page,()=>{}, {waitForPanelClose:true}),'side-session');
 assert.equal(pollCount,2);
 assert.deepEqual(clicked,['agent-close','retry-close']);
 console.log('PASS: failed-tile retry waits for panel closure with no composer');
}
checkFailedTileRetryLayout().catch(error=>{console.error(error);process.exitCode=1;});
