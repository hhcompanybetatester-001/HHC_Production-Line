addEventListener('load',()=>{
  const fail=message=>{document.documentElement.dataset.localeTest='FAIL: '+message;};
  const check=(condition,message)=>{if(!condition)throw Error(message);};
  const button=language=>document.querySelector(`[data-language="${language}"]`);
  const label=input=>input.closest('label')?.textContent.trim().replace(/\s+/g,' ');
  const run=async()=>{
    try {
      if(document.getElementById('sign-in').hidden){setTimeout(run,50);return;}
      const phase=new URLSearchParams(location.search).get('phase');
      const login=document.getElementById('login'), activation=document.getElementById('login-activation');
      const identifier=login.elements.identifier, password=login.elements.password;
      if(phase!=='2'){
        check(document.documentElement.lang==='th','default Thai');
        identifier.value='Synthetic unchanged';
        check(button('en').type==='button','language control must not submit');
        button('en').click();
        check(document.documentElement.lang==='en','English selected');
        check(label(identifier)==='Username or email','English username label');
        check(label(password)==='Password or 6-digit PIN','English password label');
        check(login.querySelector('[type="submit"]').textContent.trim()==='Sign in','English sign-in button');
        check(identifier.value==='Synthetic unchanged','input preserved');
        document.getElementById('open-login-activation').click();
        check(!activation.hidden && activation.elements.identifier.value==='Synthetic unchanged','activation opens with identifier');
        check(document.getElementById('login-activation-heading').textContent==='Use activation code','English activation heading');
        check(label(activation.elements.identifier)==='Username or email','English activation username label');
        check(label(activation.elements.activation_code)==='Activation code','English activation code label');
        check(activation.querySelector('[type="submit"]').textContent.trim()==='Verify activation code','English activation button');
        button('th').click();check(document.documentElement.lang==='th','Thai selected');
        check(activation.elements.identifier.value==='Synthetic unchanged','activation input preserved');
        button('en').click();
        check(localStorage.getItem('hamhang.production.locale')==='en','English preference saved');
        location.replace('/__signin-locale-test?phase=2');return;
      }
      check(document.documentElement.lang==='en','English restored after reload');
      check(label(identifier)==='Username or email'&&label(password)==='Password or 6-digit PIN','restored English labels');
      identifier.dispatchEvent(new Event('invalid',{cancelable:true}));
      check(identifier.validationMessage==='Please fill out this field.','English validation');
      button('th').click();check(identifier.validationMessage==='กรุณากรอกข้อมูลในช่องนี้','Thai validation');
      button('en').click();identifier.value='Synthetic unchanged';identifier.dispatchEvent(new Event('input',{bubbles:true}));
      identifier.value='';
      document.getElementById('open-login-activation').click();
      check(!activation.checkValidity() && activation.elements.identifier.validity.customError,'empty activation identifier is invalid');
      document.getElementById('cancel-login-activation').click();
      identifier.value='Synthetic unchanged';identifier.dispatchEvent(new Event('input',{bubbles:true}));
      document.getElementById('open-login-activation').click();
      check(activation.elements.identifier.value==='Synthetic unchanged' && !activation.elements.identifier.validity.customError,'prefilled activation identifier clears prior validation');
      check(!activation.elements.activation_code.validity.customError,'new activation code clears prior validation');
      document.getElementById('cancel-login-activation').click();
      let calls=0;
      window.uatRequest=async path=>{
        calls++;
        if(path==='/login')throw Object.assign(Error('synthetic'),{code:'invalid_credentials'});
        if(path==='/login/activation')return {setup_required:true,credential:'pin',username:'Synthetic unchanged'};
        throw Error('unexpected synthetic request');
      };
      login.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await Promise.resolve();await Promise.resolve();
      check(document.getElementById('login-message').textContent==='Incorrect username or sign-in details.','English error');
      const errorCalls=calls;button('th').click();
      check(document.getElementById('login-message').textContent==='ชื่อผู้ใช้หรือข้อมูลเข้าสู่ระบบไม่ถูกต้อง','Thai error');
      button('en').click();check(calls===errorCalls,'language change sends no request');
      document.getElementById('open-login-activation').click();
      check(label(activation.elements.activation_code)==='Activation code','restored English activation');
      activation.elements.identifier.value='Synthetic unchanged';activation.elements.activation_code.value='synthetic';
      activation.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await Promise.resolve();await Promise.resolve();
      const setup=document.getElementById('login-setup');
      check(!setup.hidden&&document.getElementById('login-setup-heading').textContent==='Set a 6-digit PIN','English PIN setup');
      setup.elements.new_password.value='synthetic unsent';
      const setupCalls=calls;button('th').click();
      check(document.getElementById('login-setup-heading').textContent==='ตั้ง PIN 6 หลัก','Thai PIN setup');
      check(setup.elements.new_password.value==='synthetic unsent'&&calls===setupCalls,'setup draft preserved without request');
      setup.elements.new_password.dispatchEvent(new Event('invalid',{cancelable:true}));
      check(setup.elements.new_password.validity.customError,'setup field records invalid state');
      document.getElementById('cancel-login-setup').click();
      document.getElementById('open-login-activation').click();
      button('th').click();
      check(document.documentElement.lang==='th'&&label(activation.elements.activation_code)==='รหัสเริ่มต้น','Thai restored');
      activation.elements.activation_code.value='synthetic';
      activation.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await Promise.resolve();await Promise.resolve();
      check(!setup.hidden && !setup.elements.new_password.validity.customError,'reset setup clears prior validation');
      document.documentElement.dataset.localeTest='PASS';
    }catch(error){fail(error.message);}
  };
  run();
});
