import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { endcardBox, endcardSpot } from '../src/signature.mjs';

const preset = JSON.parse(fs.readFileSync(new URL('../presets/signature.json', import.meta.url)));
const spot = text => endcardSpot(text, 2.4, preset.textSegmentTemplate.clip.transform, preset.rules.endcard);

test('the end card sits under the top bar and left of the books, and shrinks only when it must', () => {
  for (const text of ['كلود', 'تطبيق', 'جيميناي', 'الذكاء الاصطناعي']) {
    const got = spot(text), box = endcardBox(text, got.scale, got.transform);
    assert.ok(box.x >= 239 && box.x + box.w <= 621 && box.y >= 220, `${text} ${JSON.stringify(box)}`);
  }
  assert.equal(spot('كلود').scale, 2.4);
  assert.ok(spot('جيميناي').scale < 2.4);
});

test('an end card patched up into the top bar is seen there', () => {
  assert.ok(endcardBox('كلود', 2.4, { x: 0, y: 0.79375 }).y < 220);
});
