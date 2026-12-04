import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';

const origin = 'https://uat.example.test';
const media = 'https://media.uat.example.test:9443';
const env = {
  APP_ENV: 'UAT',
  REVIEW_MEDIA_AGENT_ORIGIN: media,
  ASSETS: { fetch(request) { return new Response('<!doctype html><title>fixture</title>', { headers: { 'content-type': 'text/html; charset=utf-8' } }); } },
};

async function policy(path, override = {}) {
  const response = await worker.fetch(new Request(origin + path), { ...env, ...override });
  assert.equal(response.status, 200, path);
  return Object.fromEntries(response.headers.get('content-security-policy').split(';').map(directive => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name, sources];
  }));
}

test('My Tasks and Workflows may connect to the trusted media agent for LAN uploads', async () => {
  for (const path of ['/', '/?task=task%3Aexample', '/workflows.html', '/workflows.html?project=example']) {
    const csp = await policy(path);
    assert.deepEqual(csp['connect-src'], ["'self'", 'wss://uat.example.test', media], path);
    assert.deepEqual(csp['media-src'], ["'self'"], path);
    assert.deepEqual(csp['img-src'], ["'self'", 'data:'], path);
  }
});

test('Review retains poster and playback access while unrelated documents and scripts stay closed', async () => {
  const review = await policy('/review.html?project=example');
  assert.deepEqual(review['connect-src'], ["'self'", 'wss://uat.example.test', media]);
  assert.deepEqual(review['media-src'], ["'self'", 'blob:', media]);
  assert.deepEqual(review['img-src'], ["'self'", 'data:', 'blob:', media]);

  for (const path of ['/planner.html', '/workflows.kpi.html', '/workflows-templates.html', '/workflow-task-inline.js', '/review.js']) {
    const csp = await policy(path);
    assert.deepEqual(csp['connect-src'], ["'self'", 'wss://uat.example.test'], path);
    assert.deepEqual(csp['media-src'], ["'self'"], path);
    assert.deepEqual(csp['img-src'], ["'self'", 'data:'], path);
  }
});

test('an invalid configured origin and a Production homepage cannot enable LAN connections', async () => {
  const badConfig = await policy('/workflows.html', { REVIEW_MEDIA_AGENT_ORIGIN: media + '/unexpected' });
  assert.deepEqual(badConfig['connect-src'], ["'self'", 'wss://uat.example.test']);
  const prod = await policy('/style.css', { APP_ENV: 'PROD', APP_MODULES: 'planner', ASSETS: { fetch: () => new Response(null) } });
  assert.deepEqual(prod['connect-src'], ["'self'", 'wss://uat.example.test']);
});
