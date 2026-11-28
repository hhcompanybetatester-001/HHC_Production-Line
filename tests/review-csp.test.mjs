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

test('only the Review document grants the configured media agent CSP access', async () => {
  const home = await worker.fetch(new Request(origin + '/'), env);
  const homePolicy = home.headers.get('content-security-policy');
  assert(!homePolicy.includes(media));
  assert.match(homePolicy, /media-src 'self';/);
  assert.match(homePolicy, /img-src 'self' data:;/);

  const review = await worker.fetch(new Request(origin + '/review.html'), env);
  const reviewPolicy = review.headers.get('content-security-policy');
  assert.match(reviewPolicy, new RegExp("connect-src 'self' wss://uat\\.example\\.test " + media.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(reviewPolicy, new RegExp("media-src 'self' blob: " + media.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(reviewPolicy, new RegExp("img-src 'self' data: blob: " + media.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const script = await worker.fetch(new Request(origin + '/review.js'), env);
  assert(!script.headers.get('content-security-policy').includes(media));
});
