(() => {
  const form = document.getElementById('login');
  const message = document.getElementById('login-message');
  const loginButton = form.querySelector('[type="submit"]');
  const activationForm = document.getElementById('login-activation');
  const activationMessage = document.getElementById('login-activation-message');
  const activationButton = activationForm.querySelector('[type="submit"]');
  const openActivation = document.getElementById('open-login-activation');
  const cancelActivation = document.getElementById('cancel-login-activation');
  const setupForm = document.getElementById('login-setup');
  const setupMessage = document.getElementById('login-setup-message');
  const setupButton = setupForm.querySelector('[type="submit"]');
  const cancelSetup = document.getElementById('cancel-login-setup');
  const passwordInput = setupForm.elements.new_password;
  const confirmationInput = setupForm.elements.confirm_password;
  const passwordRules = setupForm.querySelectorAll('[data-password-rule]');
  const passwordChecklist = document.getElementById('login-setup-rules');
  const pinRules = document.getElementById('login-pin-rules');
  const setupHeading = document.getElementById('login-setup-heading');
  const setupLabel = document.getElementById('login-setup-label');
  const setupConfirmLabel = document.getElementById('login-setup-confirm-label');
  const passwordMatch = document.getElementById('login-setup-match');
  const matchMessages = {
    pending: 'กรอกรหัสผ่านยืนยันให้ตรงกัน',
    match: 'รหัสผ่านตรงกัน',
    mismatch: 'รหัสผ่านยังไม่ตรงกัน'
  };
  const workspace = document.getElementById('workspace');
  const navigation = document.getElementById('workspace-navigation');
  const signIn = document.getElementById('sign-in');
  const logout = document.getElementById('logout');
  const hubLaunchCode = new URLSearchParams(location.search).get('hubLaunch');
  const hubLaunchReturn = /^[A-Za-z0-9_-]{43}$/.test(hubLaunchCode ?? '')
    ? '/hub/task/launch/' + encodeURIComponent(hubLaunchCode) : '';
  let setupCredentials = null;
  let setupSubmitting = false;
  const settingPin = () => setupCredentials?.mode === 'pin';
  const credentialName = () => settingPin() ? 'PIN' : 'รหัสผ่าน';
  const setupButtonLabel = () => 'บันทึก' + credentialName() + 'และเข้าสู่ระบบ';

  function configureSetup() {
    const pin = settingPin();
    const name = credentialName();
    setupHeading.textContent = pin ? 'ตั้ง PIN 6 หลัก' : 'ตั้งรหัสผ่านใหม่';
    setupLabel.textContent = name + 'ใหม่';
    setupConfirmLabel.textContent = 'ยืนยัน' + name + 'ใหม่';
    passwordChecklist.hidden = pin;
    pinRules.hidden = !pin;
    setupButton.textContent = setupButtonLabel();
    passwordInput.setAttribute('aria-describedby', pin ? 'login-pin-rules' : 'login-setup-rules');
    for (const input of [passwordInput, confirmationInput]) {
      if (pin) {
        input.setAttribute('inputmode', 'numeric');
        input.setAttribute('maxlength', '6');
        input.setAttribute('pattern', '[0-9]{6}');
      } else {
        for (const attribute of ['inputmode', 'maxlength', 'pattern']) input.removeAttribute(attribute);
      }
    }
  }

  function clearSetup() {
    setupCredentials = null;
    setupForm.reset();
    setupForm.hidden = true;
    setupMessage.textContent = '';
    configureSetup();
    updatePasswordChecks();
  }

  function showLogin(feedback = '') {
    navigation.hidden = true;
    clearSetup();
    activationForm.hidden = true;
    activationForm.elements.activation_code.value = '';
    form.hidden = false;
    signIn.hidden = false;
    message.textContent = feedback;
  }

  function showActivation(identifier, feedback = '') {
    clearSetup();
    form.elements.password.value = '';
    form.hidden = true;
    activationForm.hidden = false;
    activationForm.elements.identifier.value = identifier;
    activationForm.elements.activation_code.value = '';
    activationMessage.textContent = feedback;
    activationForm.elements[identifier ? 'activation_code' : 'identifier'].focus();
  }

  function showCredentialSetup(credentials) {
    setupCredentials = credentials;
    form.elements.identifier.value = credentials.identifier;
    form.hidden = true;
    activationForm.hidden = true;
    setupForm.hidden = false;
    setupMessage.textContent = '';
    configureSetup();
    updatePasswordChecks();
    passwordInput.focus();
  }

  function showProfile(profile) {
    if (hubLaunchReturn) {
      location.replace(hubLaunchReturn);
      return;
    }
    clearSetup();
    form.reset();
    activationForm.reset();
    activationForm.hidden = true;
    signIn.hidden = true;
    workspace.hidden = false;
    navigation.hidden = false;
    document.getElementById('session-username').textContent = profile.username || profile.full_name;
    document.getElementById('session-actions').hidden = false;
    document.getElementById('identity').textContent = [profile.full_name, profile.department].filter(Boolean).join(' · ');
    document.getElementById('planner-module').hidden = profile.planner_role === 'none' || profile.planner_tabs?.length === 0;
    document.getElementById('cash-module').hidden = profile.cash_role === 'none';
    document.getElementById('admin-module').hidden = !['admin', 'co_admin'].includes(profile.system_role);
    showMyTasks(profile);
    window.showWorkflowInbox?.(profile);
    showCalendar();
    window.showGoogleCalendarSync?.();
  }

  function updatePasswordChecks() {
    const password = passwordInput.value;
    const confirmation = confirmationInput.value;
    const checks = {
      length: [...password].length >= 8,
      size: password.length > 0 && new TextEncoder().encode(password).byteLength <= 72,
      uppercase: /[A-Z]/.test(password),
      lowercase: /[a-z]/.test(password),
      digit: /[0-9]/.test(password),
      symbol: /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/.test(password)
    };
    for (const rule of passwordRules) {
      const passed = checks[rule.dataset.passwordRule];
      if (rule.dataset.passed === String(passed)) continue;
      rule.dataset.passed = String(passed);
      rule.querySelector('.password-rule-status').textContent = passed ? 'ผ่าน' : 'ยังไม่ผ่าน';
    }
    const state = !confirmation ? 'pending' : confirmation === password ? 'match' : 'mismatch';
    const matchMessage = settingPin() ? matchMessages[state].replace('รหัสผ่าน', 'PIN') : matchMessages[state];
    if (passwordMatch.dataset.state !== state || passwordMatch.textContent !== matchMessage) {
      passwordMatch.dataset.state = state;
      passwordMatch.textContent = matchMessage;
      confirmationInput.setAttribute('aria-invalid', String(state === 'mismatch'));
    }
    const meetsRequirements = (settingPin() ? /^[0-9]{6}$/.test(password) : Object.values(checks).every(Boolean))
      && state === 'match';
    setupButton.disabled = !setupCredentials || setupSubmitting || !meetsRequirements;
    return meetsRequirements;
  }

  setupForm.addEventListener('input', updatePasswordChecks);
  setupForm.addEventListener('change', updatePasswordChecks);
  setupForm.addEventListener('focusin', updatePasswordChecks);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (signIn.hidden || form.hidden || loginButton.disabled) return;
    const { identifier, password } = Object.fromEntries(new FormData(form));
    form.elements.password.value = '';
    loginButton.disabled = openActivation.disabled = true;
    message.textContent = '';
    try {
      const result = await uatRequest('/login', 'POST', { identifier, password });
      if (['pin', 'password'].includes(result.credential_setup_required)) {
        showCredentialSetup({ identifier: result.username, mode: result.credential_setup_required, transition: true });
      } else {
        showProfile(result);
      }
    } catch (error) {
      message.textContent = error.message;
    } finally {
      loginButton.disabled = openActivation.disabled = false;
    }
  });

  openActivation.addEventListener('click', () => {
    showActivation(form.elements.identifier.value);
  });

  cancelActivation.addEventListener('click', () => {
    form.elements.identifier.value = activationForm.elements.identifier.value;
    showLogin();
    openActivation.focus();
  });

  activationForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (signIn.hidden || activationForm.hidden || activationButton.disabled) return;
    const { identifier, activation_code } = Object.fromEntries(new FormData(activationForm));
    activationForm.elements.activation_code.value = '';
    activationButton.disabled = cancelActivation.disabled = true;
    activationMessage.textContent = '';
    try {
      const result = await uatRequest('/login/activation', 'POST', { identifier, activation_code });
      if (result.setup_required !== true) {
        activationMessage.textContent = 'ตรวจสอบรหัสเริ่มต้นไม่สำเร็จ กรุณาลองใหม่';
        return;
      }
      showCredentialSetup({ identifier: result.username || identifier, mode: result.credential,
        activationCode: activation_code });
    } catch (error) {
      activationMessage.textContent = error.message;
    } finally {
      activationButton.disabled = cancelActivation.disabled = false;
    }
  });

  cancelSetup.addEventListener('click', () => {
    showLogin();
    form.elements.password.focus();
  });

  setupForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!setupCredentials || setupSubmitting || !updatePasswordChecks()) return;
    const newPassword = passwordInput.value;
    setupMessage.textContent = '';
    setupSubmitting = true;
    setupForm.setAttribute('aria-busy', 'true');
    setupButton.disabled = cancelSetup.disabled = true;
    passwordInput.readOnly = confirmationInput.readOnly = true;
    const { identifier, transition, activationCode } = setupCredentials;
    const name = credentialName();
    try {
      const result = transition
        ? await uatRequest('/login/credential', 'POST', { new_password: newPassword })
        : await uatRequest('/login/setup', 'POST', { identifier, activation_code: activationCode, new_password: newPassword });
      if (result.ok !== true) {
        setupMessage.textContent = 'ตั้ง' + name + 'ไม่สำเร็จ กรุณาลองใหม่';
        return;
      }
      setupCredentials = null;
      setupForm.reset();
      updatePasswordChecks();
      setupButton.textContent = 'กำลังเข้าสู่ระบบ…';
      try {
        const profile = await uatRequest('/login', 'POST', { identifier: result.username || identifier, password: newPassword });
        if (profile.credential_setup_required) {
          showCredentialSetup({ identifier: profile.username, mode: profile.credential_setup_required, transition: true });
        } else {
          showProfile(profile);
        }
        return;
      } catch {
        showLogin('กรุณาเข้าสู่ระบบอีกครั้งด้วย' + name + 'ใหม่');
      }
      form.elements.password.focus();
    } catch (error) {
      if (error.code === 'account_invalid_activation') {
        showActivation(identifier, error.message);
      } else if (transition && ['sign_in_required', 'account_credential_changed'].includes(error.code)) {
        showLogin(error.message);
        form.elements.password.focus();
      } else if (error.code === 'account_credential_changed') {
        showActivation(identifier, error.message);
      } else {
        setupMessage.textContent = error.message;
      }
    } finally {
      setupSubmitting = false;
      setupForm.removeAttribute('aria-busy');
      cancelSetup.disabled = false;
      passwordInput.readOnly = confirmationInput.readOnly = false;
      setupButton.textContent = setupButtonLabel();
      updatePasswordChecks();
    }
  });

  logout.addEventListener('click', async () => {
    logout.disabled = true;
    try {
      await uatRequest('/logout', 'POST');
      location.replace('/');
    } catch (error) {
      document.getElementById('session-message').textContent = error.message;
      logout.disabled = false;
    }
  });

  window.addEventListener('uat:sign-in-required', () => {
    if (workspace.hidden) return;
    workspace.hidden = true;
    navigation.hidden = true;
    location.replace('/');
  });

  uatRequest('/me').then(showProfile).catch((error) => {
    showLogin(error.status === 401 ? '' : error.message);
  });

  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
})();

