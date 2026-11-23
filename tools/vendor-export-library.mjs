import assert from 'node:assert/strict';
import { readFile, copyFile, mkdir } from 'node:fs/promises';
const library = new URL('../node_modules/exceljs/', import.meta.url);
const pkg = JSON.parse(await readFile(new URL('package.json', library), 'utf8'));
assert.equal(pkg.version, '4.4.0', 'Export browser bundle must match the pinned ExcelJS version');
const target = new URL('../public/vendor/', import.meta.url);
await mkdir(target, { recursive: true });
await copyFile(new URL('dist/exceljs.min.js', library), new URL('exceljs-4.4.0.min.js', target));
await copyFile(new URL('LICENSE', library), new URL('exceljs-4.4.0.LICENSE.txt', target));
