import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {locale,installLanguage} from '../public/locale.js';

test('signed-out input labels are localizable without replacing the inputs',async()=>{
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const login=html.match(/<form id="login"[\s\S]*?<\/form>/)?.[0]??'';
  const activation=html.match(/<form id="login-activation"[\s\S]*?<\/form>/)?.[0]??'';
  assert.match(login,/<span data-i18n="authIdentifier">[^<]+<\/span><input name="identifier"/);
  assert.match(login,/<span[^>]*data-i18n="authPassword"[^>]*>[^<]+<\/span><input name="password"/);
  assert.match(activation,/<span data-i18n="authActivationCode">[^<]+<\/span><input name="activation_code"/);
});

test('production retains its password-only label in both languages',()=>{
  const node={dataset:{i18n:'authPassword',i18nProd:'authPasswordProd'},textContent:''};
  const doc={documentElement:{lang:'',dataset:{appEnv:'PROD'}},querySelector:()=>null,getElementById:()=>null,
    querySelectorAll:selector=>selector==='[data-i18n]'?[node]:[]};
  locale.setLanguage('th');installLanguage(doc);assert.equal(node.textContent,'รหัสผ่าน');
  locale.setLanguage('en');assert.equal(node.textContent,'Password');locale.setLanguage('th');
});
