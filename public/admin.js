(() => {
  const list = document.getElementById('users');
  const search = document.getElementById('user-search');
  const stateFilter = document.getElementById('user-state-filter');
  const empty = document.getElementById('user-empty');
  const bulkTools = document.getElementById('bulk-access-tools');
  const bulkSelectVisible = document.getElementById('bulk-select-visible');
  const bulkClear = document.getElementById('bulk-clear');
  const bulkCount = document.getElementById('bulk-count');
  const bulkForm = document.getElementById('bulk-access-form');
  const bulkAction = document.getElementById('bulk-access-action');
  const message = document.getElementById('admin-message');
  const accessManagedNotice = document.getElementById('access-managed-notice');
  const form = document.getElementById('user-form');
  const openForm = document.getElementById('open-user-form');
  const activationDialog = document.getElementById('activation-dialog');
  const activationUsername = document.getElementById('activation-username');
  const activationCode = document.getElementById('activation-code');
  const activationExpiry = document.getElementById('activation-expiry');
  const activationCopyMessage = document.getElementById('activation-copy-message');
  const activationCopy = document.getElementById('copy-activation-code');
  const passwordHistory = document.getElementById('password-history');
  const passwordHistoryList = document.getElementById('password-history-list');
  const passwordHistoryMessage = document.getElementById('password-history-message');
  const reloadPasswordHistory = document.getElementById('reload-password-history');
  const logout = document.getElementById('admin-logout');
  const groupPanel = document.getElementById('team-groups');
  const groupForm = document.getElementById('team-group-form');
  const groupList = document.getElementById('team-group-list');
  const groupMembers = document.getElementById('team-group-members');
  const groupMessage = document.getElementById('team-group-message');
  const groupFilter = document.getElementById('user-group-filter');
  const newGroup = document.getElementById('new-team-group');
  const deleteGroup = document.getElementById('delete-team-group');
  let currentUser;
  let accessManaged = false;
  let roster = [];
  let users = [];
  let groups = [];
  let editingGroup = null;
  let savingGroup = false;
  let busy = false;
  let historyRequest = 0;
  const bulkSelection = new Set();
  const bulkLimit = 100;
  const bangkokTime = new Intl.DateTimeFormat('th-TH', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok'
  });
  const plannerTabs = [
    ['l', 'รายการ'], ['c', 'ปฏิทิน'], ['s', 'สรุปรายเดือน'], ['d', 'เสร็จแล้ว'],
    ['w', 'วางแผนงาน'], ['e', 'แพลนงานตัด'], ['ec', 'แพลนงานตัด (ปฏิทิน)'],
    ['k', 'KPI ทีมงาน'], ['tm', 'ทีมงานทั้งหมด']
  ];

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function updateMessage(text, error = false) {
    message.textContent = text;
    message.classList.toggle('is-error', error);
  }

  function showBangkokTime(node, value) {
    node.dateTime = value;
    node.textContent = bangkokTime.format(new Date(value));
  }

  function showActivation({ username, activation_code, activation_expires_at }) {
    showBangkokTime(activationExpiry, activation_expires_at);
    activationUsername.textContent = username;
    activationCode.textContent = activation_code;
    activationCopy.hidden = !navigator.clipboard?.writeText;
    activationDialog.showModal();
  }

  function clearActivation() {
    activationUsername.textContent = '';
    activationCode.textContent = '';
    activationExpiry.textContent = '';
    activationExpiry.removeAttribute('datetime');
    activationCopyMessage.textContent = '';
  }

  activationDialog.addEventListener('close', clearActivation);
  activationCopy.addEventListener('click', async () => {
    const code = activationCode.textContent;
    if (!activationDialog.open || !code) return;
    let copied = true;
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      copied = false;
    }
    if (activationDialog.open && activationCode.textContent === code) {
      activationCopyMessage.textContent = copied
        ? 'คัดลอกรหัสเริ่มต้นแล้ว'
        : 'คัดลอกอัตโนมัติไม่ได้ กรุณาเลือกข้อความรหัสแล้วคัดลอก';
      activationCopyMessage.classList.toggle('is-error', !copied);
    }
  });

  function showHistoryMessage(text, error = false) {
    passwordHistoryMessage.textContent = text;
    passwordHistoryMessage.classList.toggle('is-error', error);
  }

  async function loadPasswordHistory() {
    const request = ++historyRequest;
    reloadPasswordHistory.disabled = true;
    passwordHistoryList.replaceChildren();
    showHistoryMessage('กำลังโหลดประวัติ…');
    try {
      const entries = await uatRequest('/admin/users/password-history');
      if (request !== historyRequest) return;
      passwordHistoryList.replaceChildren(...entries.map(entry => {
        const row = element('li');
        const time = element('time');
        showBangkokTime(time, entry.reset_at);
        time.append(' น. (เวลาไทย)');
        row.append(element('strong', entry.actor_username), ' รีเซ็ตรหัสผ่านให้ ',
          element('strong', entry.target_username), time);
        return row;
      }));
      showHistoryMessage(entries.length ? '' : 'ยังไม่มีประวัติการรีเซ็ตรหัสผ่าน');
    } catch (error) {
      if (request === historyRequest) showHistoryMessage(error.message, true);
    } finally {
      if (request === historyRequest) reloadPasswordHistory.disabled = false;
    }
  }

  passwordHistory.addEventListener('toggle', () => {
    if (passwordHistory.open && !reloadPasswordHistory.disabled) void loadPasswordHistory();
  });
  reloadPasswordHistory.addEventListener('click', loadPasswordHistory);

  function button(text, type = 'button') {
    const node = element('button', text);
    node.type = type;
    return node;
  }

  function selectField(name, label, options, value) {
    const field = element('label', label);
    const input = element('select');
    input.name = name;
    input.append(...options.map(([key, text]) => new Option(text, key)));
    input.value = value ?? '';
    field.append(input);
    return { field, input };
  }

  function roleName(user) {
    if (user.system_role === 'admin') return 'ผู้ดูแลหลัก';
    if (user.system_role === 'co_admin') return 'Co-Admin';
    return 'ผู้ใช้ทั่วไป';
  }

  function userState(user) {
    if (user.deleted_at) return 'deleted';
    return user.active ? 'active' : 'suspended';
  }

  function plannerTabFields(selected, legend) {
    const group = element('fieldset', undefined, 'planner-tab-fields');
    group.append(element('legend', legend));
    const codes = plannerTabs.map(([key]) => key);
    const saved = codes.filter(key => (selected ?? codes).includes(key));
    const choices = element('div', undefined, 'planner-tab-options');
    const controls = plannerTabs.map(([key, name]) => {
      const label = element('label', undefined, 'check-label');
      const input = element('input');
      input.type = 'checkbox';
      input.value = key;
      input.checked = saved.includes(key);
      label.append(input, document.createTextNode(name));
      choices.append(label);
      return input;
    });
    const actions = element('div', undefined, 'row planner-tab-actions');
    for (const [label, checked] of [['เลือกทุกแท็บ', true], ['ล้างการเลือกแท็บ', false]]) {
      const control = button(label);
      control.addEventListener('click', () => controls.forEach(input => { input.checked = checked; }));
      actions.append(control);
    }
    group.append(choices, actions);
    return { group, saved, selected: () => controls.filter(input => input.checked).map(input => input.value) };
  }

  function userDetails(user) {
    const protectedAccount = user.system_role === 'admin';
    const self = user.user_id === currentUser.user_id;
    const readonly = protectedAccount || Boolean(user.deleted_at);
    const card = element('details', undefined, 'user-card');
    card.dataset.userId = user.user_id;
    const summary = element('summary');
    const identity = element('span', user.full_name + ' (' + user.username + ')', 'user-card-name');
    const state = userState(user);
    const badges = element('span', undefined, 'user-card-status');
    const status = element('span', { active: 'ใช้งาน', suspended: 'ระงับ', deleted: 'ลบแล้ว' }[state], 'account-status');
    status.dataset.state = state;
    badges.append(element('span', roleName(user)), status);
    summary.append(identity, badges);
    const body = element('div', undefined, 'account-body');
    card.append(summary, body);
    const extra = [user.email, user.department].filter(Boolean).join(' · ');
    if (extra) body.append(element('p', extra, 'muted user-contact'));
    if (readonly) {
      body.append(element('p', protectedAccount
        ? 'บัญชีผู้ดูแลหลักได้รับการป้องกันและเข้าถึงได้ทุกแท็บ'
        : 'เก็บบัญชีนี้ไว้ในประวัติงาน', 'muted'));
      return card;
    }

    if (!accessManaged) body.append(accessSettings(user, self));
    if (!self && user.active) {
      const reset = button('รีเซ็ตรหัสผ่าน');
      reset.setAttribute('aria-label', 'รีเซ็ตรหัสผ่าน ' + user.username);
      const credentials = element('div', undefined, 'row actions');
      credentials.append(reset);
      reset.disabled = currentUser.can_reset_password !== true;
      if (reset.disabled) credentials.append(element('span', 'รีเซ็ตไม่ได้ขณะระบบตั้งรหัสผ่านใหม่ยังไม่พร้อม', 'muted'));
      else reset.addEventListener('click', () => void resetPassword(user, reset));
      body.append(credentials);
    }
    return card;
  }

  function accessSettings(user, self) {
    const settings = element('form', undefined, 'edit user-settings');
    const grid = element('div', undefined, 'field-grid');
    const role = selectField('system_role', 'สิทธิ์จัดการบัญชี',
      [['user', 'ผู้ใช้ทั่วไป'], ['co_admin', 'Co-Admin']], user.system_role);
    role.input.disabled = self;
    const planner = selectField('planner_role', 'สิทธิ์ในแพลนลงคลิป',
      [['none', 'ไม่มีสิทธิ์'], ['team', 'ทีมงาน'], ['admin', 'ผู้ดูแลแพลน']], user.planner_role);
    const people = [['', 'ไม่ได้เชื่อมรายชื่อ'], ...roster.map(person => [person.id, person.name])];
    if (user.planner_person_id && !people.some(([id]) => id === user.planner_person_id)) {
      people.push([user.planner_person_id, 'รายชื่อเดิมไม่อยู่ในแพลน']);
    }
    const person = selectField('planner_person_id', 'รายชื่อทีมงานในแพลน', people, user.planner_person_id);
    const tabs = plannerTabFields(user.planner_tabs, 'แท็บแพลนที่เข้าถึงได้');
    const syncPlannerFields = () => {
      person.input.required = planner.input.value === 'team';
      tabs.group.hidden = planner.input.value === 'none';
    };
    planner.input.addEventListener('change', syncPlannerFields);
    syncPlannerFields();
    grid.append(role.field, planner.field, person.field);
    settings.append(grid, tabs.group);

    const permissionLabel = element('label', undefined, 'check-label');
    const canAssign = element('input');
    canAssign.type = 'checkbox';
    canAssign.checked = user.can_assign_tasks;
    permissionLabel.append(canAssign, document.createTextNode('มอบหมายงานทั่วไปให้ผู้อื่น'));
    const showAssignmentPermission = () => { permissionLabel.hidden = role.input.value === 'co_admin'; };
    role.input.addEventListener('change', showAssignmentPermission);
    showAssignmentPermission();
    settings.append(permissionLabel);

    const actions = element('div', undefined, 'row');
    const save = button('บันทึกสิทธิ์', 'submit');
    save.classList.add('primary');
    actions.append(save);
    settings.addEventListener('submit', event => {
      event.preventDefault();
      const edited = {
        system_role: role.input.value,
        planner_role: planner.input.value,
        planner_person_id: person.input.value || null,
        can_assign_tasks: canAssign.checked
      };
      const changes = Object.fromEntries(Object.entries(edited).filter(([key, value]) => value !== user[key]));
      const selectedTabs = tabs.selected();
      if (selectedTabs.join(',') !== tabs.saved.join(',')) changes.planner_tabs = selectedTabs;
      if (!Object.keys(changes).length) return updateMessage('สิทธิ์ยังเหมือนเดิม');
      void updateUser(user, changes, save, 'บันทึกสิทธิ์แล้ว');
    });

    if (!self) {
      const toggle = button(user.active ? 'ระงับบัญชี' : 'เปิดใช้งาน');
      toggle.addEventListener('click', () => updateUser(
        user, { status: user.active ? 'suspended' : 'active' }, toggle,
        user.active ? 'ระงับบัญชีแล้ว' : 'เปิดใช้งานบัญชีแล้ว'
      ));
      const remove = button('ลบบัญชี');
      remove.classList.add('danger');
      remove.addEventListener('click', () => {
        if (!window.confirm('ลบบัญชี ' + user.username + ' ออกจากการใช้งาน? ประวัติงานเดิมจะยังเก็บไว้')) return;
        void updateUser(user, { status: 'deleted' }, remove, 'ลบบัญชีออกจากการใช้งานแล้ว');
      });
      actions.append(toggle, remove);
    }
    settings.append(actions);
    return settings;
  }

  const bulkTabFields = plannerTabFields([], 'แท็บที่จะเปลี่ยนสิทธิ์');
  document.getElementById('bulk-tab-fields').append(bulkTabFields.group);

  function selectable(user) {
    return user.system_role !== 'admin' && !user.deleted_at;
  }

  function accountRow(user, openId) {
    const row = element('div', undefined, 'account-row');
    const canSelect = !accessManaged && selectable(user);
    const choice = element(canSelect ? 'label' : 'div', undefined, 'bulk-account-choice');
    if (canSelect) {
      const input = element('input', undefined, 'bulk-account-checkbox');
      input.type = 'checkbox';
      input.value = user.user_id;
      input.setAttribute('aria-label', 'เลือกบัญชี ' + user.username);
      input.addEventListener('change', () => {
        if (!input.checked) bulkSelection.delete(user.user_id);
        else if (bulkSelection.size < bulkLimit) bulkSelection.add(user.user_id);
        else updateMessage('จัดการได้ครั้งละไม่เกิน ' + bulkLimit + ' บัญชี', true);
        refreshBulkSelection();
      });
      choice.append(input);
    }
    const details = userDetails(user);
    if (user.user_id === openId) details.open = true;
    row.append(choice, details);
    return row;
  }

  function refreshBulkSelection() {
    if (accessManaged) return;
    const visible = [...list.querySelectorAll('.bulk-account-checkbox')];
    visible.forEach(input => { input.checked = bulkSelection.has(input.value); });
    const count = bulkSelection.size;
    const hidden = count - visible.filter(input => input.checked).length;
    bulkCount.textContent = 'เลือก ' + count + ' บัญชี' + (hidden ? ' · นอกตัวกรอง ' + hidden : '');
    bulkSelectVisible.disabled = !visible.some(input => !input.checked);
    bulkClear.disabled = count === 0;
    bulkForm.hidden = count === 0;

    const includesSelf = bulkSelection.has(currentUser?.user_id);
    for (const action of ['suspend', 'reactivate', 'grant_co_admin', 'revoke_co_admin']) {
      bulkAction.querySelector('[value="' + action + '"]').disabled = includesSelf;
    }
    if (includesSelf && !isTabAction(bulkAction.value)) bulkAction.value = 'grant_tabs';
    bulkTabFields.group.hidden = !isTabAction(bulkAction.value);
  }

  function isTabAction(action) {
    return action === 'grant_tabs' || action === 'revoke_tabs';
  }

  function renderUsers(openId) {
    const query = search.value.trim().toLowerCase();
    const state = stateFilter.value;
    const group = groups.find(group => group.id === groupFilter.value);
    const rows = users.filter(user =>
      (!state || userState(user) === state) &&
      (!group || group.member_ids.includes(user.user_id)) &&
      (!query || [user.full_name, user.username, user.email, user.department].some(
        value => String(value ?? '').toLowerCase().includes(query)
      ))
    ).map(user => accountRow(user, openId));
    list.replaceChildren(...rows);
    empty.hidden = rows.length > 0;
    refreshBulkSelection();
  }

  async function loadUsers(openId) {
    users = await uatRequest('/admin/users');
    const eligible = new Set(users.filter(selectable).map(user => user.user_id));
    for (const id of bulkSelection) {
      if (!eligible.has(id)) bulkSelection.delete(id);
    }
    renderUsers(openId);
    document.getElementById('account-list').hidden = false;
  }

  search.addEventListener('input', () => renderUsers());
  stateFilter.addEventListener('change', () => renderUsers());
  groupFilter.addEventListener('change', () => renderUsers());
  bulkAction.addEventListener('change', refreshBulkSelection);
  bulkSelectVisible.addEventListener('click', () => {
    const visible = [...list.querySelectorAll('.bulk-account-checkbox')].map(input => input.value);
    const combined = new Set([...bulkSelection, ...visible]);
    if (combined.size > bulkLimit) return updateMessage('เลือกได้ครั้งละไม่เกิน ' + bulkLimit + ' บัญชี กรุณากรองรายชื่อก่อน', true);
    visible.forEach(id => bulkSelection.add(id));
    refreshBulkSelection();
  });
  bulkClear.addEventListener('click', () => {
    bulkSelection.clear();
    refreshBulkSelection();
  });
  bulkForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (accessManaged || busy || !bulkSelection.size) return;
    const selectedIds = [...bulkSelection];
    const action = bulkAction.value;
    const tabs = isTabAction(action) ? bulkTabFields.selected() : [];
    if (isTabAction(action) && !tabs.length) return updateMessage('เลือกแท็บที่จะเปลี่ยนสิทธิ์', true);
    if (action === 'suspend' && !window.confirm('ระงับบัญชีที่เลือกทั้ง ' + selectedIds.length + ' บัญชี?')) return;
    if (action === 'grant_co_admin' && !window.confirm('แต่งตั้ง Co-Admin ให้ ' + selectedIds.length + ' บัญชี?')) return;
    const control = event.submitter || bulkForm.querySelector('[type="submit"]');
    await submit(control, async () => {
      await uatRequest('/admin/users/bulk', 'PUT', {
        target_ids: selectedIds, action, planner_tabs: tabs
      });
      selectedIds.forEach(id => bulkSelection.delete(id));
      bulkForm.reset();
      refreshBulkSelection();
    }, 'บันทึกการเปลี่ยนแปลง ' + selectedIds.length + ' บัญชีแล้ว');
  });

  async function submit(control, action, text, refresh = loadUsers) {
    if (busy) return;
    busy = true;
    control.disabled = true;
    updateMessage('');
    let saved = false;
    try {
      await action();
      saved = true;
      await refresh();
      updateMessage(text);
    } catch (error) {
      updateMessage(saved ? text + ' แต่โหลดบัญชีล่าสุดไม่ได้' : error.message, true);
    } finally {
      busy = false;
      control.disabled = false;
    }
  }

  function updateUser(user, changes, control, text) {
    return submit(control, () => uatRequest('/admin/users', 'PUT', {
      target_id: user.user_id, changes
    }), text, () => loadUsers(user.user_id));
  }

  async function resetPassword(user, control) {
    if (busy || currentUser.can_reset_password !== true || !window.confirm('รีเซ็ตรหัสผ่านของ ' + user.username +
      '? เจ้าของบัญชีจะต้องใช้รหัสเริ่มต้นใหม่เพื่อตั้งรหัสผ่าน')) return;
    await submit(control, async () => {
      const activation = await uatRequest('/admin/users/password-reset', 'POST', { target_id: user.user_id });
      control.disabled = false;
      control.focus();
      showActivation(activation);
    }, 'รีเซ็ตรหัสผ่านแล้ว', () => {
      if (passwordHistory.open) void loadPasswordHistory();
    });
  }

  function showGroupMessage(text, error = false) {
    groupMessage.textContent = text;
    groupMessage.classList.toggle('is-error', error);
  }

  async function loadGroups() {
    groups = await uatRequest('/admin/team-groups');
    const selected = groupFilter.value;
    groupFilter.replaceChildren(new Option('ทุกกลุ่ม', ''), ...groups.map(group => new Option(group.name, group.id)));
    groupFilter.value = groups.some(group => group.id === selected) ? selected : '';
    document.getElementById('user-group-filter-field').hidden = !groups.length;
    groupList.replaceChildren(...groups.map(group => {
      const row = element('div', undefined, 'team-group-row row');
      const edit = button('แก้ไขกลุ่ม');
      edit.setAttribute('aria-label', 'แก้ไขกลุ่ม ' + group.name);
      edit.addEventListener('click', () => openGroup(group));
      row.append(element('strong', group.name), element('span', group.member_ids.length + ' คน', 'muted'), edit);
      return row;
    }));
    if (!groups.length) groupList.append(element('p', 'ยังไม่มีกลุ่มย่อย', 'muted'));
    newGroup.disabled = false;
    renderUsers();
  }

  function openGroup(group) {
    if (savingGroup) return;
    editingGroup = group;
    showGroupMessage('');
    document.getElementById('team-group-editor-title').textContent = group ? 'แก้ไขกลุ่ม' : 'สร้างกลุ่ม';
    groupForm.elements.namedItem('name').value = group?.name ?? '';
    groupMembers.replaceChildren(...users.filter(selectable).map(user => {
      const label = element('label', undefined, 'check-label');
      const choice = element('input');
      choice.type = 'checkbox';
      choice.name = 'member_ids';
      choice.value = user.user_id;
      choice.checked = group?.member_ids.includes(user.user_id) ?? false;
      const name = user.full_name + ' (' + user.username + ')' + (user.active ? '' : ' · ระงับ');
      label.append(choice, document.createTextNode(name));
      return label;
    }));
    if (!groupMembers.childElementCount) groupMembers.append(element('span', 'ยังไม่มีบัญชีให้เลือก', 'muted'));
    deleteGroup.hidden = !group;
    groupForm.hidden = false;
    groupForm.elements.namedItem('name').focus();
  }

  function closeGroup() {
    editingGroup = null;
    groupForm.hidden = true;
    newGroup.focus();
  }

  async function changeGroup(control, method, payload, success) {
    savingGroup = true;
    control.disabled = true;
    showGroupMessage('');
    let saved = false;
    try {
      await uatRequest('/admin/team-groups', method, payload);
      saved = true;
      closeGroup();
      await loadGroups();
      showGroupMessage(success);
    } catch (error) {
      showGroupMessage(saved ? success + ' แต่โหลดรายชื่อกลุ่มล่าสุดไม่ได้' : error.message, true);
    } finally {
      savingGroup = false;
      control.disabled = false;
    }
  }

  newGroup.addEventListener('click', () => openGroup(null));
  document.getElementById('cancel-team-group').addEventListener('click', () => {
    if (!savingGroup) closeGroup();
  });
  groupForm.addEventListener('submit', event => {
    event.preventDefault();
    if (savingGroup) return;
    const data = new FormData(groupForm);
    const name = data.get('name').trim();
    if (!name) return showGroupMessage('กรุณากรอกชื่อกลุ่ม', true);
    const payload = { name, member_ids: data.getAll('member_ids') };
    if (editingGroup) payload.id = editingGroup.id;
    void changeGroup(event.submitter || groupForm.querySelector('[type="submit"]'),
      editingGroup ? 'PUT' : 'POST', payload, 'บันทึกกลุ่มแล้ว');
  });
  deleteGroup.addEventListener('click', () => {
    if (savingGroup || !editingGroup || !window.confirm('ลบกลุ่ม ' + editingGroup.name + '?')) return;
    void changeGroup(deleteGroup, 'DELETE', { id: editingGroup.id }, 'ลบกลุ่มแล้ว');
  });

  function toggleForm(show) {
    if (accessManaged) return;
    form.hidden = !show;
    openForm.setAttribute('aria-expanded', String(show));
    if (show) form.elements.username.focus();
    else openForm.focus();
  }

  openForm.addEventListener('click', () => toggleForm(form.hidden));
  document.getElementById('close-user-form').addEventListener('click', () => toggleForm(false));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (accessManaged) return;
    const data = Object.fromEntries(new FormData(form));
    const control = event.submitter || form.querySelector('[type="submit"]');
    await submit(control, async () => {
      const activation = await uatRequest('/admin/users', 'POST', data);
      form.reset();
      toggleForm(false);
      showActivation(activation);
    }, 'สร้างบัญชีแล้ว');
  });
  logout.addEventListener('click', async () => {
    logout.disabled = true;
    try {
      await uatRequest('/logout', 'POST');
      location.replace('/');
    } catch (error) {
      updateMessage(error.message, true);
      logout.disabled = false;
    }
  });

  async function init() {
    updateMessage('กำลังโหลดบัญชี…');
    try {
      currentUser = await uatRequest('/me');
      document.getElementById('admin-username').textContent = currentUser.username || currentUser.full_name;
      document.getElementById('admin-planner-link').hidden =
        currentUser.planner_role === 'none' || currentUser.planner_tabs?.length === 0;
      document.getElementById('admin-session').hidden = false;
      if (!['admin', 'co_admin'].includes(currentUser.system_role)) {
        updateMessage('บัญชีนี้ไม่มีสิทธิ์จัดการผู้ใช้', true);
        return;
      }
      accessManaged = currentUser.access_managed === true;
      accessManagedNotice.hidden = !accessManaged;
      passwordHistory.hidden = false;
      if (!accessManaged) roster = await uatRequest('/admin/people');
      await loadUsers();
      openForm.hidden = accessManaged;
      bulkTools.hidden = accessManaged;
      updateMessage('');
      groupPanel.hidden = false;
      await loadGroups().catch(error => showGroupMessage(error.message, true));
    } catch (error) {
      if (error.status === 401) location.replace('/');
      else updateMessage(error.message, true);
    }
  }

  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
  window.addEventListener('pagehide', () => {
    if (activationDialog.open) activationDialog.close();
    clearActivation();
  });
  void init();
})();

