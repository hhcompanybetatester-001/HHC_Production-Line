import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const [css, tokens, controller] = await Promise.all([
  read('../review-uat/review.css'), read('../review-uat/tokens.css'), read('../review-uat/review.js'),
]);
const firstLine = source => source.trimStart().split(/\r?\n/, 1)[0];

test('both local stylesheets carry the same Hallmark handoff stamp', () => {
  const stamp = firstLine(css);
  assert.equal(stamp, firstLine(tokens));
  assert.ok(stamp.startsWith('/* Hallmark · macrostructure: Workbench'));
  for (const field of ['pre-emit critique:', 'theme: Midnight', 'contrast: pass', 'mobile: pass']) {
    assert.ok(stamp.includes(field), field);
  }
});

test('font tokens prefer locally available display and Thai faces', () => {
  assert.ok(/--font-display:\s*"?Montserrat"?\s*,/.test(tokens));
  assert.ok(/--font-body:\s*"Leelawadee UI",\s*"Nirmala UI",\s*"Segoe UI"/.test(tokens));
});

test('marker text stays accessible without a duplicate browser tooltip', () => {
  assert.ok(controller.includes("marker.setAttribute('aria-label', label)"));
  assert.ok(!/marker\.title\s*=|marker\.setAttribute\(['"]title/.test(controller));
});

test('marker rail insets use the spacing scale and review prose has a readable measure', () => {
  assert.ok(/\.marker-rail\s*\{[^}]*margin-inline:\s*var\(--space-5\)/.test(css));
  assert.ok(/\.thread-body[^{}]*\.reply-body[^{}]*\{[^}]*max-width:\s*65ch/.test(css));
});

test('viewport edges clip overflow and the filename can contract', () => {
  assert.ok(/html,\s*body\s*\{[^}]*overflow-x:\s*clip/.test(css));
  assert.ok(/\.asset-heading h1\s*\{[^}]*min-width:\s*0/.test(css));
});

test('disabled and focused controls have explicit state cues', () => {
  assert.ok(/:disabled[^{}]*\[aria-disabled="true"\][^{}]*\{[^}]*cursor:\s*not-allowed/.test(css));
  assert.ok(/input,\s*textarea\s*\{[^}]*outline:\s*[^;]*var\(--color-clear\)/.test(css));
  assert.ok(!/\.quiet:where\(:hover[^}]+color:\s*var\(--color-ink\)/.test(css));
});

test('toolbar controls use single-line leading independently of prose', () => {
  assert.ok(/--leading-control:\s*1\s*;/.test(tokens));
  assert.ok(/line-height:\s*var\(--leading-control\)/.test(css));
});

test('disabled buttons use opaque token colors for their text, fill and boundary', () => {
  const rule = css.match(/button:is\(:disabled,\s*\[aria-disabled="true"\]\)\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.ok(/color:\s*var\(--color-disabled-ink\)/.test(rule));
  assert.ok(/background:\s*var\(--color-disabled-surface\)/.test(rule));
  assert.ok(/border-color:\s*var\(--color-disabled-border\)/.test(rule));
  assert.ok(!/:is\(button,\s*input,\s*textarea\)[^{]*:disabled[^{}]*\{[^}]*opacity:\s*0\./.test(css));
});

test('enablement adds no specificity to button or field hover and press rules', () => {
  for (const selector of [
    'button:where(:enabled:not([aria-disabled="true"])):hover',
    'button:where(:enabled:not([aria-disabled="true"])):active',
    ':is(input, textarea):where(:enabled:not([aria-disabled="true"]))',
  ]) assert.ok(css.includes(selector), selector);
});
