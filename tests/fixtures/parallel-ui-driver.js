addEventListener('error',event=>{document.documentElement.dataset.parallelUiError=event.message||'script error';});
addEventListener('unhandledrejection',event=>{document.documentElement.dataset.parallelUiError=String(event.reason);});
addEventListener('load',()=>{
  const check=(ok,message)=>{if(!ok)throw Error(message);};
  const wait=async (fn,label)=>{for(let n=0;n<200;n++){const value=fn();if(value)return value;await fetch('/__parallel-tick',{cache:'no-store'});await new Promise(r=>setTimeout(r,50));}throw Error('timeout '+label+' locks='+typeof navigator.locks+' '+(document.documentElement.dataset.parallelUiError??'')+' '+(document.getElementById('wf-feedback')?.textContent??'')+' '+(document.getElementById('wf-content')?.textContent??''));};
  (async()=>{try {
    const phase=new URLSearchParams(location.search).get('phase')??'1';
    const form=await wait(()=>document.getElementById('wf-final-parallel'),'form');
    const lang=code=>document.querySelector('[data-language="'+code+'"]');
    if(phase==='1') {
      check(document.documentElement.lang==='th','Thai default');
      check(document.querySelector('.workspace-nav').getAttribute('aria-label')==='ระบบงาน','Thai navigation accessible name');
      check(form.elements.lanes && form.querySelector('[data-parallel-role="plot"]').hidden,'unselected roles hidden');
      form.elements.title.value='Synthetic ชื่องาน  ';form.elements.brief.value='Synthetic brief  ';
      form.elements.starts_on.value='2026-12-03';form.elements.delivery_on.value='2026-12-20';
      form.elements.lanes.value='both';form.elements.lanes.dispatchEvent(new Event('input',{bubbles:true}));
      for(const [i,key] of ['plot','graphic','filming','editing','reviewer'].entries())form.elements[key].value='00000000-0000-4000-8000-'+String(i+11).padStart(12,'0');
      check(!form.querySelector('[data-parallel-role="plot"]').hidden&&!form.querySelector('[data-parallel-role="graphic"]').hidden,'both roles visible');
      check(lang('en').type==='button','language control does not submit');lang('en').click();
      check(document.documentElement.lang==='en'&&form.elements.title.value==='Synthetic ชื่องาน  ','English preserves input');
      check(form.querySelector('h2').textContent==='Start a Plot / Graphic project','English heading');
      check(document.querySelector('.workspace-nav').getAttribute('aria-label')==='Work navigation','English navigation accessible name');
      check(document.querySelector('.workspace-nav a').textContent==='My Tasks','English navigation label');
      check(document.getElementById('wf-dialog-save').textContent==='Confirm','English dialog action');
      if(new URLSearchParams(location.search).get('scenario')==='mixed') {
        await fetch('/__switch-fake-session',{method:'POST'});form.requestSubmit();
        await wait(()=>document.getElementById('wf-feedback').textContent.includes('cannot perform'),'mixed account denial');
        check(localStorage.getItem('wf-final-parallel:00000000-0000-4000-8000-000000000001'),'original actor marker retained');
        document.documentElement.dataset.parallelUiTest='PASS';return;
      }
      form.requestSubmit();
      await wait(()=>document.getElementById('wf-feedback').textContent.includes('Check the information'),'validation rollback');
      const restored=document.getElementById('wf-final-parallel');
      check(restored.elements.title.value==='Synthetic ชื่องาน  '&&restored.elements.brief.value==='Synthetic brief  ','validation preserves editable draft');
      restored.requestSubmit();
      await wait(()=>document.querySelector('[data-wf="parallel-resolve"]'),'recovery');
      check(document.getElementById('wf-feedback').textContent.includes('cannot be confirmed'),'localized ambiguity');
      location.replace('/__parallel-ui-test?launch=1&phase=2');return;
    }
    check(document.documentElement.lang==='en','English restored after reload');
    check(document.querySelector('.workspace-nav').getAttribute('aria-label')==='Work navigation','English accessible name restored');
    if(phase==='2') {
      check(form.querySelector('button[type="submit"]'),'same-tab retry available');
      sessionStorage.clear();location.replace('/__parallel-ui-test?launch=1&phase=3');return;
    }
    check(!form.querySelector('button[type="submit"]'),'reopened tab cannot submit a guessed payload');
    check(form.querySelector('[data-wf="parallel-resolve"]'),'original project check available');
    lang('th').click();check(document.documentElement.lang==='th','Thai switch');
    document.documentElement.dataset.parallelUiTest='PASS';
  } catch(error){document.documentElement.dataset.parallelUiTest='FAIL: '+error.message;}})();
});
