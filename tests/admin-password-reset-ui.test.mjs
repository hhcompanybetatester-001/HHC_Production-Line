import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import adminDocument from '../admin-document.mjs';

const source = await readFile(new URL('../public/admin.js', import.meta.url), 'utf8');
const html = adminDocument;
const staff = { user_id: 'staff', username: 'staff', full_name: 'Synthetic staff', active: true,
  system_role: 'user', planner_role: 'team', planner_tabs: ['k'] };
const primary = { ...staff, user_id: 'primary', username: 'primary', full_name: 'Synthetic primary',
  system_role: 'admin', planner_role: 'admin' };
const coAdmin = { ...staff, user_id: 'co-admin', username: 'co-admin', full_name: 'Synthetic co-admin',
  system_role: 'co_admin', planner_role: 'admin' };

function nodes(item) {
  return [item, ...item.children.flatMap(nodes)];
}

function element(tag, text) {
  return {
    tag, textContent: text ?? '', value: '', dataset: {}, attributes: {}, disabled: false,
    hidden: false, children: [], listeners: {}, classList: { add() {}, toggle() {} },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, handler) { this.listeners[name] = handler; },
    focus() {},
    querySelector(selector) {
      const value = /^\[value="([^"]+)"\]$/.exec(selector)?.[1];
      return this.children.find(child => child.value === value);
    },
    querySelectorAll(selector) {
      assert.equal(selector, '.bulk-account-checkbox');
      return nodes(this).filter(child => child.className === 'bulk-account-checkbox');
    },
  };
}

async function render({ accessManaged, canReset, actor = primary }) {
  const elements = new Map();
  for (const [, tag, beforeId, id, afterId, text] of html.matchAll(/<(\w+)([^<>]*?)\bid="([^"]+)"([^<>]*)>([^<]*)/g)) {
    const item = element(tag, text.trim());
    const attributes = beforeId + afterId;
    item.hidden = /\bhidden\b/.test(attributes);
    item.disabled = /\bdisabled\b/.test(attributes);
    elements.set(id, item);
  }
  const document = {
    createElement: element,
    createTextNode: text => element('text', text),
    getElementById: id => elements.get(id),
  };
  const byId = document.getElementById;
  const bulkOptions = /id="bulk-access-action">([\s\S]*?)<\/select>/.exec(html)[1];
  for (const [, value] of bulkOptions.matchAll(/<option value="([^"]+)"/g)) {
    byId('bulk-access-action').append({ ...element('option'), value });
  }
  byId('bulk-access-action').value = 'grant_tabs';
  byId('user-form').elements = { username: element('input') };
  const groupName = element('input');
  byId('team-group-form').elements = { namedItem: name => name === 'name' ? groupName : null };
  const calls = [];
  const responses = new Map([
    ['/me', { ...actor, access_managed: accessManaged, can_reset_password: canReset }],
    ['/admin/users', [primary, coAdmin, staff]],
    ['/admin/people', [{ id: 'planner-staff', name: 'Synthetic Planner staff' }]],
    ['/admin/team-groups', [{ id: 'editing', name: 'Synthetic group', member_ids: ['staff'] }]],
  ]);
  runInNewContext(source, {
    document,
    window: { addEventListener() {} },
    Option: function(text, value) { return { ...element('option', text), value }; },
    async uatRequest(path) {
      calls.push(path);
      assert(responses.has(path), path);
      return responses.get(path);
    },
  });
  await setImmediate();
  assert.equal(byId('admin-message').textContent, '', 'Admin initialization succeeded');
  return { byId, calls, groupName };
}

test('managed Admin and Co-Admin retain the roster, recovery and groups inside a read-only access UI', async () => {
  for (const actor of [primary, coAdmin]) {
    const { byId, calls, groupName } = await render({ accessManaged: true, canReset: true, actor });
    assert.equal(byId('access-managed-notice')?.hidden, false, 'managed notice is visible');
    assert.match(byId('access-managed-notice').textContent, /Hamhang Hub Admin Console เท่านั้น/);
    for (const id of ['open-user-form', 'user-form', 'bulk-access-tools', 'bulk-access-form']) {
      assert.equal(byId(id)?.hidden, true, id);
    }
    for (const id of ['account-list', 'password-history', 'team-groups', 'user-group-filter-field']) {
      assert.equal(byId(id).hidden, false, id);
    }
    assert.deepEqual(calls, ['/me', '/admin/users', '/admin/team-groups']);
    const roster = nodes(byId('users'));
    for (const text of ['ผู้ดูแลหลัก', 'Co-Admin', 'ใช้งาน']) {
      assert(roster.some(item => item.textContent === text), text);
    }
    assert(!roster.some(item => ['form', 'select', 'input'].includes(item.tag)));
    assert(!roster.some(item => ['ระงับบัญชี', 'เปิดใช้งาน', 'ลบบัญชี'].includes(item.textContent)));
    const reset = roster.find(item => item.attributes['aria-label'] === 'รีเซ็ตรหัสผ่าน staff');
    assert.equal(reset?.disabled, false);
    assert.equal(typeof reset.listeners.click, 'function');

    const createGroup = byId('new-team-group');
    assert.equal(createGroup.disabled, false);
    createGroup.listeners.click();
    assert.equal(byId('team-group-form').hidden, false);
    assert.equal(byId('delete-team-group').hidden, true);
    const editGroup = nodes(byId('team-group-list')).find(item => item.attributes['aria-label'] === 'แก้ไขกลุ่ม Synthetic group');
    editGroup.listeners.click();
    assert.equal(groupName.value, 'Synthetic group');
    assert.equal(byId('delete-team-group').hidden, false);
    const filter = byId('user-group-filter');
    filter.value = 'editing';
    filter.listeners.change();
    assert.deepEqual(nodes(byId('users')).filter(item => item.tag === 'details').map(item => item.dataset.userId), ['staff']);
  }
});

test('unmanaged Admin keeps the create, bulk and per-account legacy access controls', async () => {
  const { byId, calls } = await render({ accessManaged: false, canReset: true });
  assert.equal(byId('access-managed-notice')?.hidden, true);
  assert.equal(byId('open-user-form').hidden, false);
  byId('open-user-form').listeners.click();
  assert.equal(byId('user-form').hidden, false);
  assert.equal(byId('bulk-access-tools').hidden, false);
  const roster = nodes(byId('users'));
  for (const name of ['system_role', 'planner_role', 'planner_person_id']) {
    assert(roster.some(item => item.name === name), name);
  }
  for (const text of ['บันทึกสิทธิ์', 'ระงับบัญชี', 'ลบบัญชี', 'มอบหมายงานทั่วไปให้ผู้อื่น']) {
    assert(roster.some(item => item.textContent === text), text);
  }
  assert(roster.some(item => item.className === 'planner-tab-fields'));
  const selectStaff = roster.find(item => item.attributes['aria-label'] === 'เลือกบัญชี staff');
  selectStaff.checked = true;
  selectStaff.listeners.change();
  assert.equal(byId('bulk-access-form').hidden, false);
  assert.deepEqual(calls, ['/me', '/admin/people', '/admin/users', '/admin/team-groups']);
});

test('Admin hides legacy password controls unless activation is configured', async () => {
  for (const accessManaged of [true, false]) {
    for (const canReset of [false, undefined, true]) {
      const { byId } = await render({ accessManaged, canReset });
      const reset = nodes(byId('users')).find(item => item.attributes['aria-label'] === 'รีเซ็ตรหัสผ่าน staff');
      assert.equal(byId('password-history').hidden, canReset !== true);
      if (canReset === true) {
        assert(reset);
        assert.equal(reset.disabled, false);
        assert.equal(typeof reset.listeners.click, 'function');
      } else {
        assert.equal(reset, undefined);
      }
    }
  }
});
