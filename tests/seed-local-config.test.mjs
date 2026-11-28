import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeEnvFile } from '../tools/dev-vars.mjs';

test('local seeding updates Supabase values without erasing LAN secrets, TLS paths, or comments', () => {
  const existing = '# keep this\nSUPABASE_URL=old\nREVIEW_MEDIA_TICKET_KEY=secret\nREVIEW_MEDIA_TLS_CERT=C:/secure/cert.pem\n';
  const merged = mergeEnvFile(existing, {
    SUPABASE_URL: 'http://127.0.0.1:55321',
    SUPABASE_PUBLISHABLE_KEY: 'publishable',
  });
  assert.match(merged, /# keep this/);
  assert.match(merged, /SUPABASE_URL=http:\/\/127\.0\.0\.1:55321/);
  assert.match(merged, /SUPABASE_PUBLISHABLE_KEY=publishable/);
  assert.match(merged, /REVIEW_MEDIA_TICKET_KEY=secret/);
  assert.match(merged, /REVIEW_MEDIA_TLS_CERT=C:\/secure\/cert\.pem/);
  assert.equal((merged.match(/SUPABASE_URL=/g) ?? []).length, 1);
});
