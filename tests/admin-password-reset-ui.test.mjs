import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/admin.js', import.meta.url), 'utf8');
const user = { user_id: 'staff', username: 'staff', full_name: 'Synthetic staff', active: true,
  system_role: 'user', planner_role: 'none', planner_tabs: [] };

function render(canReset) {
  function node(tag, text) {
    return { tag, textContent: text ?? '', value: '', dataset: {}, attributes: {}, disabled: false,
      children: [], listeners: {}, classList: { add() {}, toggle() {} },
      append(...children) { this.children.push(...children); },
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener(name, handler) { this.listeners[name] = handler; },
    };
  }
  const document = { createElement: node, createTextNode: text => node('text', text), getElementById: () => node('div') };
  const program = source.replace('void init();', 'return { userDetails, useProfile(profile) { currentUser = profile; } };');
  const ui = runInNewContext(program, { document, window: { addEventListener() {} }, Intl,
    Option: function(text, value) { return { text, value }; } });
  ui.useProfile({ user_id: 'planner-admin', system_role: 'admin', ...(canReset === undefined ? {} : { can_reset_password: canReset }) });
  const traverse = item => [item, ...(item.children ?? []).flatMap(traverse)];
  return traverse(ui.userDetails(user));
}

test('Admin displays an unavailable reset without registering a destructive action unless activation is configured', () => {
  for (const capability of [false, undefined, true]) {
    const nodes = render(capability);
    const button = nodes.find(item => item.attributes?.['aria-label'] === 'รีเซ็ตรหัสผ่าน staff');
    assert(button);
    assert.equal(button.disabled, capability !== true);
    assert.equal(typeof button.listeners.click === 'function', capability === true);
  }
});
