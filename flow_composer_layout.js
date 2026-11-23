function inspectLayout(close=false, checkClosed=false){
 const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
 const candidates=[...document.querySelectorAll('button[aria-label="Close"]')].filter(visible).filter(button=>{
  const agentPanel=button.closest('flow-agent-panel');
  if(agentPanel && visible(agentPanel) && button.closest('.agent-panel-header'))return true;
  if(!button.classList.contains('header-action'))return false;
  for(let p=button.parentElement,depth=0;p&&depth<7;p=p.parentElement,depth++){
   const r=p.getBoundingClientRect(),text=p.innerText||p.textContent||'';
   if(r.width>200&&r.width<650&&r.height>300&&/Untitled session|What would you like to create|Brainstorm with me|Build a visual moodboard/i.test(text))return true;
  }
  return false;
 });
 if(checkClosed)return candidates.length===0;
 if(candidates.length===1){if(close)candidates[0].click();return 'side-session';}
 return candidates.length?'ambiguous':'normal';
}
async function normalize(page,log=()=>{}, {waitForPanelClose=false}={}){
 const state=await page.evaluate(inspectLayout,true);
 if(state==='ambiguous')throw Error('Multiple session panels found; cannot choose Close safely.');
 if(state==='side-session'){
  if(waitForPanelClose){
   log('Closing side session panel before inspecting the project grid.');
   await page.waitForFunction(inspectLayout,{timeout:15000},false,true);
  }else{
   log('Closing side session panel to restore the standard project composer.');
   await page.waitForFunction(()=>[...document.querySelectorAll('.ProseMirror,[contenteditable="true"],textarea')].some(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&r.top>innerHeight/2;}),{timeout:15000});
  }
 }
 return state;
}
module.exports={normalize,inspectLayout};
