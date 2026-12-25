import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasBinary } from '../src/core.mjs';
import { pythonForTool } from '../src/python.mjs';

// gate --xray needs the export's transcript (speech, first-word, last-word), also from a scan without
// the text on screen. The words take a while, so they are read while the pictures are.
test('xray reads the words beside the pictures, and --no-text leaves out only the text on screen', { skip: !hasBinary('ffmpeg') && 'needs ffmpeg' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcutctl-xray-speech-')), film = path.join(dir, 'film.mp4');
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=270x480:rate=30:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1', '-pix_fmt', 'yuv420p', film]);
    const tools = fileURLToPath(new URL('../tools', import.meta.url));
    const scan = (...options) => {
      const out = path.join(dir, `scan-${options.length}`);
      execFileSync(pythonForTool('xray.py').executable, ['-c', [
        'import sys, threading',
        'sys.path.insert(0, sys.argv[1])',
        'import xray, xray_text',
        'pictures, texts, words, scan = threading.Event(), threading.Event(), threading.Event(), xray.scan_video',
        'def transcribe(video, cache, lang=None):',
        '    words.set()',
        '    assert pictures.wait(20), "the pictures wait for the words"',
        '    assert "--no-text" in sys.argv or texts.wait(20), "the text on screen waits for the words"',
        '    return {"words": [{"word": "hi", "start": 0.1, "end": 0.4}], "segments": [{"start": 0.1, "end": 0.4, "text": "hi"}], "lang": lang}',
        'def scan_video(*a):',
        '    pictures.set()',
        '    assert "--speech" not in sys.argv or words.wait(20), "the words wait for the pictures"',
        '    return scan(*a)',
        'def read(helper, paths):',
        '    texts.set()',
        '    return {str(path): {"path": str(path), "text": [], "faces": []} for path in paths}',
        'xray_text.transcribe_export, xray_text.vision_helper, xray_text.run_vision, xray.scan_video = transcribe, str, read, scan_video',
        'xray.main(sys.argv[2:])',
      ].join('\n'), tools, 'scan', film, '--out', out, ...options], { encoding: 'utf8' });
      const read = name => { try { return JSON.parse(fs.readFileSync(path.join(out, name), 'utf8')); } catch { return null; } };
      const { intent, verdicts } = read('xray.json');
      return { words: read('speech.json'), beats: intent.beats.length, captions: verdicts.find(v => v.property === 'captions'), heard: verdicts.find(v => v.property === 'captions.text_vs_speech')?.verdict };
    };
    for (const more of [[], ['--no-text']]) {
      const { words, beats, captions, heard } = scan('--speech', '--lang', 'ar', ...more);
      assert.equal(heard, more.length ? undefined : 'PASS', 'the text on screen is compared with the words');
      assert.deepEqual([words.words, words.lang, beats], [[{ word: 'hi', start: 0.1, end: 0.4 }], 'ar', 1]);
      assert.deepEqual([captions?.verdict, captions?.detail], more.length ? ['NOT CHECKED', '--no-text'] : [undefined, undefined]);
    }
    assert.equal(scan('--no-text').words, null, 'no transcript without --speech');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
