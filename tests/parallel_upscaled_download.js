const assert=require('node:assert/strict');
const {UpscaledDownloader}=require('../single_clip_omni_upscaled');

async function fixture(failSetup=false,duplicate=false,noTransfer=false,canceled=false,undersized=false,missingVersion=false){
 const tabs=[],seen=[],serial=[];
 const jobs=[1,2,3,4,5].map(number=>({number}));
 const title=number=>'V3_012345abcdef_S00'+number;
 const preview=number=>'current-'+String(number).repeat(64);
 const receipts=Object.fromEntries(jobs.map(({number})=>[number,{assetId:'original-'+String(number).repeat(64),sceneId:title(number)}]));
 const inventory=jobs.map(({number})=>({assetTitle:title(number),assetId:preview(number),ready:true}));
 if(duplicate)inventory.push({assetTitle:title(4),assetId:preview(6),ready:true});
 let active=0,peak=0;
 const d={
  total:jobs.length,downloadVersion:'upscaled',orderMode:'scene',project:'https://flow.google.com/project/test',
  downloadFrames:new Map(),log:()=>{},open:async()=>{},
  engine:{page:{bringToFront:async()=>{}},browser:{newPage:async()=>{
   const number=tabs.length+1;
   const page={evaluate:async()=>inventory,keyboard:{press:async()=>{}},closed:false,close:async()=>{page.closed=true;},goto:async()=>{},
    waitForSelector:async()=>{if(failSetup&&number===2)throw Error('no grid');},
    target:()=>({createCDPSession:async()=>({
     send:async()=>({frameTree:{frame:{id:'frame-'+number}}}),detach:async()=>{},
    })})};
   tabs.push(page);return page;
  }}},
  targets:new Map(),checkGeneration:async()=>{},
  async download(job){
   if(job.number<=3)throw Object.assign(Error('Available: 270p Animated GIF; 360p Original size'),{code:'DOWNLOAD_VERSION_UNAVAILABLE'});
   seen.push(job.number);
  },
  async group(jobs,receipts){
   if(missingVersion)return UpscaledDownloader.prototype.group.call(this,jobs,receipts);
   if(!this.parallelWorker){
    assert(tabs.every(page=>page.closed));
    assert.equal(this.downloadFrames.size,0);
    serial.push(...jobs.map(j=>j.number));return;
   }
   const number=jobs[0].number;
   assert.equal(this.parallelAssets.get(title(number)),duplicate?undefined:preview(number));
   if(duplicate&&number===4){const e=Error('source unavailable in worker');e.code='PARALLEL_ASSET_UNAVAILABLE';throw e;}
   if(canceled&&number===2){const e=Error('browser canceled');e.code='DOWNLOAD_CANCELED';throw e;}
   active++;peak=Math.max(peak,active);seen.push(jobs[0].number);
   await new Promise(resolve=>setTimeout(resolve,20));active--;
   if(undersized&&number===3)throw Object.assign(Error('360x640 instead of 720p'),{code:'DOWNLOAD_UNDERSIZED'});
   if(noTransfer&&number===4){
    const error=Error('no browser transfer started');error.code='DOWNLOAD_NOT_STARTED';throw error;
   }
  },
 };
 const transfers=UpscaledDownloader.prototype.parallelGroup.call(d,jobs,receipts);
 if(missingVersion){
  await assert.rejects(transfers,error=>{
   assert.equal(error.code,'DOWNLOAD_VERSION_UNAVAILABLE');
   assert.match(error.message,/^RECOVERY_REVIEW_REQUIRED: 3 clip\(s\) have no selected Upscaled version \(Scene [123], Scene [123], Scene [123]\)/);
   assert.equal((error.message.match(/RECOVERY_REVIEW_REQUIRED:/g)||[]).length,1);
   for(const scene of [1,2,3])assert(error.message.includes(`Scene ${scene}: Available: 270p Animated GIF; 360p Original size`));
   return true;
  });
  assert.deepEqual(seen.sort(),[4,5]);
  assert(tabs.every(page=>page.closed));
  return;
 }
 await transfers;
 assert(tabs.length===(failSetup?2:3)&&tabs.every(page=>page.closed));
 assert.equal(d.downloadFrames.size,0);
 if(failSetup){
  assert.deepEqual(seen,[]);
  assert.deepEqual(serial,[1,2,3,4,5]);
 }else{
  assert.equal(peak,3);
  assert.deepEqual(seen,duplicate?[1,2,3,5]:canceled?[1,3,4,5]:[1,2,3,4,5]);
  assert.deepEqual(serial,undersized?[4,3]:duplicate||noTransfer?[4]:canceled?[2]:[]);
 }
}

(async()=>{await fixture(false,false,true,false,true);await fixture();await fixture(true);await fixture(false,true);await fixture(false,false,true);await fixture(false,false,false,true);await fixture(false,false,false,false,false,true);console.log('PASS: Agent upscale bounds parallel work, preserves serial recovery, and reports all unavailable scenes together.');})()
.catch(error=>{console.error(error);process.exitCode=1;});
