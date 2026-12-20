import { readFile } from 'node:fs/promises';
import { preflight } from './profile.mjs';

const errors = await preflight(process.argv.slice(2), readFile);
if (errors.length) {
  console.error('PL UAT BLOCKED (offline): ' + errors.join(', '));
  process.exitCode = 1;
} else console.log('PL offline profile matches. No deployment.');
