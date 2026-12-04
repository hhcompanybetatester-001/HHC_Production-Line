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
  const workspace = document.getElementById('workspace');
  const navigation = document.getElementById('workspace-navigation');
  const signIn = document.getElementById('sign-in');
  const hubSessionError = document.getElementById('hub-session-error');
  const logout = document.getElementById('logout');
  const hubLaunchCode = new URLSearchParams(location.search).get('hubLaunch');
  const hubLaunchReturn = /^[A-Za-z0-9_-]{43}$/.test(hubLaunchCode ?? '')
    ? '/hub/task/launch/' + encodeURIComponent(hubLaunchCode) : '';
  const hubReauthKey = 'hamhang.pl.hubReauthAttempted';
  let setupCredentials = null;
  let setupSubmitting = false;
  let signingIn = false;
  const settingPin = () => setupCredentials?.mode === 'pin';
  const text = (key, fallback='') => window.HamhangLocale?.text(key) ?? fallback;
  const setupButtonLabel = () => signingIn ? text('authSigningIn','กำลังเข้าสู่ระบบ…') : settingPin()
    ? text('authSavePin','บันทึก PIN และเข้าสู่ระบบ') : text('authSavePassword','บันทึกรหัสผ่านและเข้าสู่ระบบ');
  const errorKey = error => ({invalid_credentials:'authInvalidCredentials', sign_in_required:'authExpired',
    forbidden:'authDenied', account_invalid_activation:'authInvalidActivation', account_credential_changed:'authCredentialChanged',
    account_password_policy:'authPasswordPolicy', account_pin_policy:'authPinPolicy', try_again_later:'authTryLater',
    invalid_password:'authPasswordPolicy', account_not_found:'authAccountNotFound', account_deleted:'authAccountDeleted',
    account_inactive:'authAccountInactive', account_protected:'authAccountProtected'})[error?.code] ?? 'authUnavailable';
  function feedbackMessage(node,key='') {
    if(!key) {delete node.dataset.i18n;node.textContent='';return;}
    node.dataset.i18n=key;node.textContent=text(key,'ดำเนินการไม่สำเร็จ กรุณาลองใหม่');
  }
  function clearValidation(target) {
    for (const input of target.querySelectorAll('input')) {
      input.setCustomValidity('');
      delete input.dataset.authValidation;
    }
  }

  function configureSetup() {
    const pin = settingPin();
    setupHeading.textContent = pin ? text('authSetPin','ตั้ง PIN 6 หลัก') : text('authSetPassword','ตั้งรหัสผ่านใหม่');
    setupLabel.textContent = pin ? text('authNewPin','PIN ใหม่') : text('authNewPassword','รหัสผ่านใหม่');
    setupConfirmLabel.textContent = pin ? text('authConfirmPin','ยืนยัน PIN ใหม่') : text('authConfirmPassword','ยืนยันรหัสผ่านใหม่');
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
    clearValidation(setupForm);
    setupForm.hidden = true;
    feedbackMessage(setupMessage);
    configureSetup();
    updatePasswordChecks();
  }

  function showLogin(feedback = '') {
    navigation.hidden = true;
    clearSetup();
    clearValidation(form);
    clearValidation(activationForm);
    activationForm.hidden = true;
    activationForm.elements.activation_code.value = '';
    form.hidden = false;
    signIn.hidden = false;
    feedbackMessage(message,feedback);
  }

  function showActivation(identifier, feedback = '') {
    clearSetup();
    clearValidation(form);
    clearValidation(activationForm);
    form.elements.password.value = '';
    form.hidden = true;
    activationForm.hidden = false;
    activationForm.elements.identifier.value = identifier;
    activationForm.elements.activation_code.value = '';
    feedbackMessage(activationMessage,feedback);
    activationForm.elements[identifier ? 'activation_code' : 'identifier'].focus();
  }

  function showCredentialSetup(credentials) {
    setupCredentials = credentials;
    clearValidation(form);
    clearValidation(activationForm);
    clearValidation(setupForm);
    form.elements.identifier.value = credentials.identifier;
    form.hidden = true;
    activationForm.hidden = true;
    setupForm.hidden = false;
    feedbackMessage(setupMessage);
    configureSetup();
    updatePasswordChecks();
    passwordInput.focus();
  }

  function showProfile(profile) {
    try { sessionStorage.removeItem(hubReauthKey); } catch {}
    if (hubLaunchReturn) {
      location.replace(hubLaunchReturn);
      return;
    }
    clearSetup();
    form.reset();
    activationForm.reset();
    clearValidation(form);
    clearValidation(activationForm);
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
      const status=rule.querySelector('.password-rule-status');
      status.dataset.i18n=passed?'authRulePassed':'authRulePending';
      status.textContent=passed?text('authRulePassed','ผ่าน'):text('authRulePending','ยังไม่ผ่าน');
    }
    const state = !confirmation ? 'pending' : confirmation === password ? 'match' : 'mismatch';
    const matchKey=(settingPin()?'authPin':'authPassword')+({pending:'Pending',match:'Match',mismatch:'Mismatch'}[state]);
    const matchMessage=text(matchKey,settingPin()?'กรอก PIN ยืนยันให้ตรงกัน':'กรอกรหัสผ่านยืนยันให้ตรงกัน');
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
  const authInputs=[...form.querySelectorAll('input'),...activationForm.querySelectorAll('input'),...setupForm.querySelectorAll('input')];
  for(const input of authInputs) {
    input.addEventListener('invalid',()=>{
      const key=input.validity.valueMissing?'authRequired':'authInvalidFormat';
      input.dataset.authValidation=key;input.setCustomValidity(text(key,'กรุณาตรวจข้อมูลในช่องนี้'));
    });
    input.addEventListener('input',()=>{input.setCustomValidity('');delete input.dataset.authValidation;});
  }
  const refreshLocale=()=>{configureSetup();updatePasswordChecks();for(const input of authInputs)
    if(input.dataset.authValidation) input.setCustomValidity(text(input.dataset.authValidation,'กรุณาตรวจข้อมูลในช่องนี้'));};
  const bindLocale=()=>{window.HamhangLocale?.subscribe(refreshLocale);refreshLocale();};
  if(window.HamhangLocale) bindLocale(); else window.addEventListener('hamhang:locale-ready',bindLocale,{once:true});

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (signIn.hidden || form.hidden || loginButton.disabled) return;
    const { identifier, password } = Object.fromEntries(new FormData(form));
    form.elements.password.value = '';
    loginButton.disabled = openActivation.disabled = true;
    feedbackMessage(message);
    try {
      const result = await uatRequest('/login', 'POST', { identifier, password });
      if (['pin', 'password'].includes(result.credential_setup_required)) {
        showCredentialSetup({ identifier: result.username, mode: result.credential_setup_required, transition: true });
      } else {
        showProfile(result);
      }
    } catch (error) {
      feedbackMessage(message,errorKey(error));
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
    feedbackMessage(activationMessage);
    try {
      const result = await uatRequest('/login/activation', 'POST', { identifier, activation_code });
      if (result.setup_required !== true) {
        feedbackMessage(activationMessage,'authActivationFailed');
        return;
      }
      showCredentialSetup({ identifier: result.username || identifier, mode: result.credential,
        activationCode: activation_code });
    } catch (error) {
      feedbackMessage(activationMessage,errorKey(error));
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
    feedbackMessage(setupMessage);
    setupSubmitting = true;
    setupForm.setAttribute('aria-busy', 'true');
    setupButton.disabled = cancelSetup.disabled = true;
    passwordInput.readOnly = confirmationInput.readOnly = true;
    const { identifier, transition, activationCode } = setupCredentials;
    const pin = settingPin();
    try {
      const result = transition
        ? await uatRequest('/login/credential', 'POST', { new_password: newPassword })
        : await uatRequest('/login/setup', 'POST', { identifier, activation_code: activationCode, new_password: newPassword });
      if (result.ok !== true) {
        feedbackMessage(setupMessage,pin?'authSetPinFailed':'authSetPasswordFailed');
        return;
      }
      setupCredentials = null;
      setupForm.reset();
      updatePasswordChecks();
      signingIn=true;setupButton.textContent=setupButtonLabel();
      try {
        const profile = await uatRequest('/login', 'POST', { identifier: result.username || identifier, password: newPassword });
        if (profile.credential_setup_required) {
          showCredentialSetup({ identifier: profile.username, mode: profile.credential_setup_required, transition: true });
        } else {
          showProfile(profile);
        }
        return;
      } catch {
        showLogin(pin?'authSignInNewPin':'authSignInNewPassword');
      }
      form.elements.password.focus();
    } catch (error) {
      if (error.code === 'account_invalid_activation') {
        showActivation(identifier, errorKey(error));
      } else if (transition && ['sign_in_required', 'account_credential_changed'].includes(error.code)) {
        showLogin(errorKey(error));
        form.elements.password.focus();
      } else if (error.code === 'account_credential_changed') {
        showActivation(identifier, errorKey(error));
      } else {
        feedbackMessage(setupMessage,errorKey(error));
      }
    } finally {
      setupSubmitting = false;
      signingIn = false;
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
      await uatLogout();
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
    const hubMode = error.session_mode === 'hub' || document.documentElement.dataset.sessionMode === 'hub';
    if (hubMode || error.status == null) {
      if (hubMode && error.status === 401) {
        try {
          if (sessionStorage.getItem(hubReauthKey) !== '1') {
            sessionStorage.setItem(hubReauthKey, '1');
            if (sessionStorage.getItem(hubReauthKey) === '1') { location.replace('/auth/sso/start'); return; }
          }
        } catch {}
      }
      signIn.hidden = true;
      hubSessionError.hidden = false;
      feedbackMessage(hubSessionError, error.status === 401 ? 'authUnavailable' : errorKey(error));
      return;
    }
    showLogin(error.status === 401 ? '' : errorKey(error));
  });

  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
})();

