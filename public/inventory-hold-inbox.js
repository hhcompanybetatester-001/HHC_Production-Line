(() => {
  if (document.documentElement.dataset.appEnv === 'PROD' || !['127.0.0.1','localhost'].includes(location.hostname) || location.port !== '8787') return;
  const panel=document.getElementById('inventory-hold-tasks');
  if (!panel) return;
  const status=document.getElementById('inventory-hold-state');
  const list=document.getElementById('inventory-hold-items');
  const identity=document.getElementById('inventory-hold-profile-id');
  let revision=0, timer, account;
  async function refresh() {
    const current=++revision;
    if(!account) return;
    try {
      const res=await fetch('/api/local-inventory-holds', { cache:'no-store' });
      if(current!==revision||!account) return;
      if (res.status===404 || res.status===401 || res.status===403) { panel.hidden=true; list.replaceChildren(); return; }
      if (!res.ok) throw new Error('ไม่สามารถตรวจสอบคำขอจาก Inventory');
      const data=await res.json();
      if(current!==revision||!account) return;
      panel.hidden=false;
      status.textContent=data.tasks.length?'รอคุณพิจารณา '+data.tasks.length+' รายการ':'ไม่มีคำขอ Hold ที่มอบหมายให้บัญชีนี้';
      list.replaceChildren(...data.tasks.map(task=>{
        const li=document.createElement('li'),a=document.createElement('a');
        a.href=task.destination;
        a.target='_blank'; a.rel='noopener noreferrer';
        a.textContent=task.id+' · '+task.warehouse+' · เปิดอนุมัติใน Inventory';
        li.append(a);return li;
      }));
    } catch {
      if(current!==revision||!account)return;
      panel.hidden=false; list.replaceChildren();
      status.textContent='Inventory ไม่พร้อมหรือยังไม่ได้ตั้งค่า ตรวจสอบ Local UAT';
    }
  }
  window.showInventoryHoldInbox = profile => {
    if(timer)clearInterval(timer);
    account=profile?.user_id||null; revision++;
    panel.hidden=true; list.replaceChildren(); identity.textContent=account||'';
    if(account){refresh();timer=setInterval(()=>{if(!document.hidden)refresh();},15000);}
  };
  document.getElementById('inventory-hold-refresh')?.addEventListener('click',refresh);
  window.addEventListener('focus',()=>{if(account)refresh();});
})();
