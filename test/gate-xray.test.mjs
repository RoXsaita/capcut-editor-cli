import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { foldXray } from '../src/gate.mjs';

const baseReport = () => ({ verdict: 'PASS', failed: [], warned: [], checks: [
  { id: 'hook', level: 'FAIL', ok: true, message: 'first visual event at 0.4s', value: null, target: null },
], scope: 'Draft structure only.' });

function xrayDir(doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-xray-'));
  fs.writeFileSync(path.join(dir, 'xray.json'), JSON.stringify(doc));
  return dir;
}

test('an X-ray FAIL blocks the gate, an UNKNOWN warns, NOT CHECKED is listed and never passed', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-project-'));
  const draft = path.join(project, 'draft_info.json');
  fs.writeFileSync(draft, '{}');
  const older = BigInt(Math.floor(fs.statSync(draft).mtimeMs * 1e6)) + 10n ** 9n;
  const dir = xrayDir({
    export: { path: '/x/export.mp4', sha256: 'ab', mtime_ns: Number(older) },
    draft: { project, draft_path: draft },
    verdicts: [
      { property: 'audio.true_peak', verdict: 'FAIL', detail: '0.0 dBTP' },
      { property: 'video.stutter', verdict: 'UNKNOWN', detail: '2 events' },
      { property: 'audio.loudness', verdict: 'PASS', detail: '-14 LUFS' },
      { property: 'sync.lip', verdict: 'NOT CHECKED', detail: 'no estimator' },
    ],
  });
  const report = foldXray(baseReport(), dir, project);
  assert.equal(report.verdict, 'FAIL');
  assert.deepEqual(report.failed, ['xray:audio.true_peak']);
  assert.deepEqual([report.warned, report.noted], [[], ['xray:video.stutter']], 'one repeated frame is usual: a note');
  assert.deepEqual(report.xray.notChecked, ['sync.lip']);
  assert.match(report.scope, /Not checked: sync\.lip/);
});

test('an X-ray of another project fails the gate rather than lending it evidence', () => {
  const dir = xrayDir({ export: {}, draft: { project: '/somewhere/else', draft_path: '/nope' }, verdicts: [] });
  const report = foldXray(baseReport(), dir, '/my/project');
  assert.equal(report.verdict, 'FAIL');
  assert.deepEqual(report.failed, ['xray-draft']);
});

test('an unreadable X-ray folder fails by name', () => {
  const report = foldXray(baseReport(), '/definitely/not/here', '/my/project');
  assert.equal(report.verdict, 'FAIL');
  assert.deepEqual(report.failed, ['xray']);
});

test('a final export (gate --xray with the profile) blocks on a frozen picture the scan only warns on; what every video has is a note', () => {
  const dir = xrayDir({ export: {}, draft: null, info: { video: { width: 1080, height: 1920, avg_frame_rate: '30/1' }, format: { duration: '10' } },
    audio: { present: true, findings: [], loudness: { momentary: [] } }, verdicts: [
      { property: 'video.frozen', verdict: 'UNKNOWN', detail: 'still 4.2s' },
      { property: 'video.stutter', verdict: 'UNKNOWN', detail: '2 events' },
      { property: 'audio.loudness', verdict: 'UNKNOWN', detail: '-16 LUFS' },
      { property: 'audio.clicks', verdict: 'UNKNOWN', detail: 'listen' },
    ] });
  fs.writeFileSync(path.join(dir, 'speech.json'), JSON.stringify({ words: [{ word: 'a', start: 0.1, end: 9 }] }));
  const profile = { canvas: { width: 1080, height: 1920, fps: 30 }, final: {} };
  const report = foldXray(baseReport(), dir, null, { profile });
  assert.deepEqual(report.failed.filter(id => id.startsWith('xray:')), ['xray:video.frozen']);
  assert.ok(!report.checks.some(c => c.id === 'xray:audio.loudness'), 'export-loudness judges it, once');
  assert.ok(report.noted.includes('xray:audio.clicks') && report.noted.includes('xray:video.stutter'));
  assert.equal(foldXray(baseReport(), dir, null).failed.length, 0, 'a plain scan fold still only warns');
});

test('the export settles what the draft could only guess: does the opening move, does a finished clip move', () => {
  const guess = () => ({ ...baseReport(), checks: [
    { id: 'hook', level: 'NOTE', ok: false, unseen: true, message: 'opens on a finished clip', value: null, target: 0.8 },
    { id: 'max-static', level: 'NOTE', ok: false, unseen: true, message: '1 stretch(es) over 5s inside a finished clip', value: 8, target: 5 }] });
  const fold = (still, draft = { project: '/p' }) => foldXray(guess(), xrayDir({ export: {}, draft, fps: 30, video: { static: still }, verdicts: [] }), '/p');
  const moving = fold([[60, 200]]);
  assert.deepEqual([moving.failed, moving.noted], [[], []], 'still only later: the opening moves');
  assert.ok(moving.checks.filter(c => c.unseen).every(c => c.ok && /seen in the export X-ray/.test(c.message)));
  const dead = fold([[0, 40]]);
  assert.deepEqual(dead.failed, ['hook']);
  assert.match(dead.checks[0].message, /stands still for its first 1\.37s/);
  assert.deepEqual(fold([[0, 12]]).failed, [], 'still for less than the profile allows');
  assert.deepEqual(fold([[60, 200]], null).noted, ['hook', 'max-static'], 'an X-ray that is not tied to this draft settles nothing');
});

test('a proxy-only X-ray NOTE neither blocks nor warns, and PROMOTE does not lift it', () => {
  const dir = xrayDir({ export: {}, draft: null, verdicts: [
    { property: 'video.one_or_two_frame_glitch', verdict: 'NOTE', detail: '1 event(s); proxy-only at 6 fps, verify on the full-rate export' },
    { property: 'video.frozen', verdict: 'NOTE', detail: 'proxy-only' },
    { property: 'audio.clipping', verdict: 'FAIL', detail: '1 stretch' },
  ] });
  const report = foldXray(baseReport(), dir, null);
  assert.deepEqual(report.failed, ['xray:audio.clipping']);
  assert.ok(!report.warned.some(id => id.startsWith('xray:video')));
  assert.deepEqual(report.noted, ['xray:video.one_or_two_frame_glitch', 'xray:video.frozen']);
  const promoted = foldXray(baseReport(), dir, null, { profile: { canvas: { width: 1080, height: 1920, fps: 30 }, final: {} } });
  assert.ok(!promoted.failed.includes('xray:video.frozen'), 'a NOTE is never promoted to a final-export FAIL');
  assert.ok(promoted.noted.includes('xray:video.frozen'));
});
