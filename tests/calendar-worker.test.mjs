import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';

const origin = 'https://uat.example.test';
const env = {
  APP_ENV: 'UAT', APP_MODULES: 'planner', SUPABASE_URL: 'https://supabase.example.test',
  SUPABASE_PUBLISHABLE_KEY: 'test'
};
const sessionCookie = '__Host-hamhang_session=test.jwt.token';

function request(path, { config = env, token = sessionCookie, method = 'GET', payload } = {}) {
  return worker.fetch(new Request(origin + path, {
    method, headers: { origin, cookie: token },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  }), config);
}

test('calendar management requires a UAT member session', async () => {
  const path = '/api/calendar/subscription';
  assert.equal((await request(path, {config:{...env, APP_ENV:'Prod'}})).status,404);
  assert.equal((await request(path, {token:''})).status,401);
  assert.equal((await request(path, {token:'', method:'POST', payload:{}})).status,401);
});

test('Google and Apple use independent URLs and only the Google feed omits event classification', async (t) => {
  const appleSecret = 'a'.repeat(64);
  let googleDigest;
  let appleRevoked = false;
  let day = '2026-11-17';
  let revision = '2026-11-16T13:00:00Z';
  const applePath = '/calendar/subscription/' + appleSecret + '.ics';
  const googleApi = '/api/calendar/subscription/google';
  const data = () => ({ modified_at: revision, tasks: [
    { id: 'work:1', source: 'work', title: 'งานของเจ้าของลิงก์', due_date: day }
  ] });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const name = url.pathname.split('/').at(-1);
    const input = JSON.parse(options.body);
    if (name.endsWith('_feed')) {
      assert.equal(options.headers.authorization, undefined);
      if (name === 'uat_calendar_subscription_feed') {
        return Response.json(!appleRevoked && input.subscription_secret === appleSecret ? data() : null);
      }
      assert.equal(name, 'uat_calendar_google_subscription_feed');
      const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.subscription_secret))).toString('hex');
      return Response.json(googleDigest === digest ? data() : null);
    }
    assert.equal(options.headers.authorization, 'Bearer test.jwt.token');
    if (name === 'uat_calendar_google_subscription_create') {
      googleDigest = input.token_digest_hex;
      return Response.json({ active: true });
    }
    if (name === 'uat_calendar_google_subscription_delete') {
      googleDigest = undefined;
      return Response.json({ active: false });
    }
    assert.equal(name, 'uat_calendar_subscription_delete');
    appleRevoked = true;
    return Response.json({ active: false });
  });
  assert.equal((await request(googleApi, { token: '' })).status, 401);
  const created = await request(googleApi, { method: 'POST', payload: {} });
  assert.equal(created.status, 201);
  const googlePath = new URL((await created.json()).subscription_url).pathname;
  assert.match(googlePath, /^\/calendar\/subscription\/google\/[a-f0-9]{64}\.ics$/);
  assert.equal((await request(applePath.replace('/subscription/', '/subscription/google/'), { token: '' })).status, 404);
  assert.equal((await request(googlePath.replace('/google/', '/'), { token: '' })).status, 404);
  const apple = await request(applePath + '?provider=google', { token: '' });
  assert.equal(apple.status, 200);
  assert.match(await apple.text(), /^CLASS:PRIVATE\r$/m);
  const google = await request(googlePath, { token: '' });
  assert.equal(google.status, 200);
  assert.match(google.headers.get('cache-control'), /private, no-store/);
  const first = (await google.text()).replace(/\r\n[ \t]/g, '');
  assert.doesNotMatch(first, /^CLASS:/m);
  assert.match(first, /^UID:[a-f0-9]{64}@hamhang-uat-google\.invalid\r$/m);
  assert.match(first, /^DTSTART;VALUE=DATE:20261117\r$/m);
  day = '2026-11-18';
  revision = '2026-11-16T13:01:00Z';
  const next = (await (await request(googlePath, { token: '' })).text()).replace(/\r\n[ \t]/g, '');
  assert.match(next, /^DTSTART;VALUE=DATE:20261118\r$/m);
  assert.equal(next.match(/^UID:.*$/m)[0], first.match(/^UID:.*$/m)[0]);
  assert.equal((await request(googleApi, { method: 'DELETE' })).status, 200);
  assert.equal((await request(googlePath, { token: '' })).status, 404);
  assert.equal((await request(applePath, { token: '' })).status, 200);
});

test('production planner serves calendar subscriptions with production metadata', async (t) => {
  const plannerOrigin = 'https://hhc-production-line.hhc-admin.workers.dev';
  const hubOrigin = 'https://hhc-hamhang-hub.hhc-admin.workers.dev';
  const subject = '00000000-0000-4000-8000-000000000101', expiry = new Date(Date.now()+60000).toISOString();
  const config = { ...env, APP_ENV: 'PROD', SUPABASE_URL: 'https://supabase-prod.example.test', HUB_SSO_ENABLED:'true',
    HUB_SSO_SOURCE_ORIGIN:plannerOrigin,HUB_SSO_HUB_ORIGIN:hubOrigin,HUB_SSO_CLIENT_ID:'production',HUB_SSO_CLIENT_SECRET:'s'.repeat(48),
    PLANNER_SYNC:{getByName(){return {async getSession(){return {ref:'r'.repeat(43),subjectId:subject,expiresAt:expiry,continuation:'/'};}};}} };
  const issue = '/api/calendar/subscription';
  const responseFor = (path, init) => worker.fetch(new Request(plannerOrigin + path, init), config);
  assert.equal((await responseFor(issue)).status, 401);
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url=new URL(input);
    if(url.origin===hubOrigin)return Response.json({active:true,subject_id:subject,access_token:'test.jwt.token',expires_at:expiry});
    assert.equal(url.origin, config.SUPABASE_URL);
    if(url.pathname.endsWith('/uat_profile'))return Response.json({user_id:subject});
    if (url.pathname.endsWith('/uat_calendar_subscription_create')) {
      assert.equal(options.headers.authorization, 'Bearer test.jwt.token');
      return Response.json({ active: true });
    }
    assert.equal(url.pathname, '/rest/v1/rpc/uat_calendar_subscription_feed');
    assert.equal(options.headers.authorization, undefined);
    return Response.json({ modified_at: '2026-11-15T13:00:00Z', tasks: [
      { id: 'work:1', source: 'work', title: 'เตรียมงาน', due_date: '2026-11-16' }
    ] });
  });
  const created = await responseFor(issue, {
    method: 'POST', headers: { origin: plannerOrigin, cookie: '__Host-pl_sso='+'h'.repeat(43) }, body: '{}'
  });
  assert.equal(created.status, 201);
  const subscription = new URL((await created.json()).subscription_url);
  assert.equal(subscription.origin, plannerOrigin);
  const feed = await responseFor(subscription.pathname);
  assert.equal(feed.status, 200);
  assert.equal(feed.headers.get('content-disposition'), 'inline; filename="hamhang-prod.ics"');
  const calendar = (await feed.text()).replace(/\r\n[ \t]/g, '');
  assert.match(calendar, /UID:[0-9a-f]{64}@hamhang-prod\.invalid/);
  assert.match(calendar, /^URL:https:\/\/hhc-production-line\.hhc-admin\.workers\.dev\/planner\.html\r$/m);
});

test('a link is issued once, stores only its digest, and can be rotated or revoked', async (t) => {
  let digest;
  let browserToken;
  const path = '/api/calendar/subscription';
  const mockStatus = (active) => ({active,created_at:active?'2026-11-15T14:00:00Z':null});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const rpc = url.pathname.split('/').at(-1);
    const body = JSON.parse(options.body);
    if (rpc === 'uat_calendar_subscription_feed') {
      assert.equal(options.headers.authorization, undefined);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.subscription_secret));
      if (!digest || Buffer.from(hash).toString('hex') !== digest) return Response.json(null);
      return Response.json({modified_at:'2026-11-15T13:00:00Z', tasks:[
        {id:'work:1',source:'work',title:'ทดสอบแพลน',due_date:'2026-11-16'}
      ]});
    }
    assert.equal(options.headers.authorization,'Bearer test.jwt.token');
    if (rpc === 'uat_calendar_subscription_status') return Response.json(mockStatus(Boolean(digest)));
    if (rpc === 'uat_calendar_subscription_delete') {
      digest = undefined;
      return Response.json(mockStatus(false));
    }
    assert.equal(rpc, 'uat_calendar_subscription_create');
    if (digest && !body.replace_existing) return Response.json({message:'calendar_subscription_exists',code:'PT409'},{status:409});
    digest = body.token_digest_hex;
    assert.match(digest,/^[a-f0-9]{64}$/);
    assert.notEqual(digest,browserToken);
    return Response.json(mockStatus(true));
  });
  assert.deepEqual(await (await request(path)).json(),mockStatus(false));
  const first = await request(path,{method:'POST',payload:{replace_existing:false}});
  assert.equal(first.status,201);
  const firstUrl = new URL((await first.json()).subscription_url);
  assert.equal(firstUrl.origin,origin);
  assert.match(firstUrl.pathname,/^\/calendar\/subscription\/[a-f0-9]{64}\.ics$/);
  browserToken = firstUrl.pathname.split('/').at(-1).slice(0,-4);
  const expectedDigest = Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(browserToken))).toString('hex');
  assert.equal(digest,expectedDigest);
  assert.deepEqual(await (await request(path)).json(),mockStatus(true));
  const feed = await request(firstUrl.pathname,{token:''});
  assert.equal(feed.status,200);
  assert.match(feed.headers.get('content-type'),/^text\/calendar/);
  assert.match(feed.headers.get('cache-control'),/no-store/);
  assert.match(feed.headers.get('x-robots-tag'),/noindex/);
  assert.match(await feed.text(),/SUMMARY:ทดสอบแพลน/);
  const head = await request(firstUrl.pathname,{token:'',method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(await head.text(),'');
  assert.equal((await request(firstUrl.pathname,{config:{...env,APP_ENV:'Prod'}})).status,404);
  assert.equal((await request(path,{method:'POST',payload:{replace_existing:false}})).status,409);
  const rotated = new URL((await (await request(path,{method:'POST',payload:{replace_existing:true}})).json()).subscription_url);
  assert.notEqual(rotated.pathname,firstUrl.pathname);
  assert.equal((await request(firstUrl.pathname,{token:''})).status,404);
  assert.equal((await request(rotated.pathname,{token:''})).status,200);
  assert.deepEqual(await (await request(path,{method:'DELETE'})).json(),mockStatus(false));
  assert.equal((await request(rotated.pathname,{token:''})).status,404);
});

