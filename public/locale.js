import { catalog } from './locale-catalog.js';
const storageKey='hamhang.production.locale';
export function createLocale(storage) {
  let language='th';
  try {const saved=storage?.getItem(storageKey); if(saved==='en'||saved==='th') language=saved;} catch {}
  const listeners=new Set();
  return { language:()=>language, text:key=>catalog[key]?.[language==='en'?1:0]??key,
    setLanguage(value){if(!['th','en'].includes(value)) return; language=value;
      try {storage?.setItem(storageKey,value);} catch {} for(const listener of listeners) listener();},
    subscribe(listener){listeners.add(listener); return ()=>listeners.delete(listener);} };
}
let storage; try {storage=globalThis.localStorage;} catch {}
export const locale=createLocale(storage);
export const t=key=>locale.text(key);
if(typeof window!=='undefined') {window.HamhangLocale=locale;window.dispatchEvent?.(new Event('hamhang:locale-ready'));}
const textBindings=new WeakMap();
export function unbindText(node) {
  const binding=textBindings.get(node);
  if(binding) {binding.unsubscribe();textBindings.delete(node);}
}
export function bindText(node,key,suffix='') {
  unbindText(node);
  node.textContent=t(key)+suffix;
  // Only weak references may escape the editor: detached drafts and file inputs
  // must be collectible even when their locale listener has not yet run.
  if(!node.firstChild || typeof node.firstChild!=='object') return node;
  const target=new WeakRef(node), text=new WeakRef(node.firstChild);
  let unsubscribe;
  unsubscribe=locale.subscribe(()=>{
    const current=target.deref(), textNode=text.deref();
    if(!current || !textNode) {unsubscribe();return;}
    if(current.isConnected && current.firstChild===textNode) textNode.nodeValue=t(key)+suffix;
  });
  textBindings.set(node,{unsubscribe});
  return node;
}
locale.bindText=bindText;
locale.unbindText=unbindText;
export function installLanguage(doc=document) {
  const update=()=>{doc.documentElement.lang=locale.language();
    for(const node of doc.querySelectorAll('[data-i18n]')) {const key=doc.documentElement.dataset?.appEnv==='PROD'&&node.dataset.i18nProd?node.dataset.i18nProd:node.dataset.i18n;if(node.textContent!==t(key)) node.textContent=t(key);}
    for(const node of doc.querySelectorAll('[data-i18n-aria]')) node.setAttribute('aria-label',t(node.dataset.i18nAria));
    for(const node of doc.querySelectorAll('time[data-locale-time]')) {
      const value=node.getAttribute('datetime');
      if(Number.isFinite(Date.parse(value))) {
        const text=new Intl.DateTimeFormat(locale.language()==='en'?'en-GB':'th-TH',
          {dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Bangkok'}).format(new Date(value));
        if(node.textContent!==text) node.textContent=text;
      }
    }
    for(const node of doc.querySelectorAll('time[data-locale-date]')) {
      const value=node.getAttribute('datetime');
      if(/^\d{4}-\d{2}-\d{2}$/.test(value??'')) {
        const text=new Intl.DateTimeFormat(locale.language()==='en'?'en-GB':'th-TH',
          {dateStyle:'medium',timeZone:'Asia/Bangkok'}).format(new Date(value+'T00:00:00+07:00'));
        if(node.textContent!==text) node.textContent=text;
      }
    }
    for(const button of doc.querySelectorAll('[data-language]')) button.setAttribute('aria-pressed',String(button.dataset.language===locale.language()));};
  const addSwitch=(parent,id)=>{
    if(!parent || doc.getElementById(id)) return;
    const group=doc.createElement('div'); group.id=id; group.setAttribute('role','group'); group.setAttribute('aria-label','ภาษา / Language');
    for(const [code,label] of [['th','ไทย'],['en','English']]) {const button=doc.createElement('button'); button.type='button'; button.dataset.language=code;button.textContent=label;button.addEventListener('click',()=>locale.setLanguage(code));group.append(button);}
    parent.append(group);
  };
  addSwitch(doc.querySelector('.workspace-top'),'language-switch');
  // A modal makes the header inert; provide the same controls inside it.
  addSwitch(doc.querySelector('#wf-dialog'),'dialog-language-switch');
  locale.subscribe(update); update();
  if(typeof MutationObserver!=='undefined') new MutationObserver(update).observe(doc.body,{childList:true,subtree:true});
}
if(typeof document!=='undefined') {
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',()=>installLanguage());
  else installLanguage();
}
