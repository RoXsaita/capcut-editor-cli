/*
 * dictate-prompt — the real chat floats on ink, the camera punches into its prompt box, the box becomes a large recreated box, the mic is tapped (pulse + live waveform), his spoken words land as text one by one, send, and the camera zooms through into the next real frame.
 * params: { text: the words he says (Arabic or English), fromImage: PNG/JPEG data URI of the real frame, fromBox: [x, y, w, h] of the prompt box in image pixels, toImage?: PNG/JPEG data URI of the frame after send (default fromImage), wordTimes?: [seconds per word] (default spread over speakAt..speakAt+speakDur), moveAt?: 0.15, moveDur?: 0.55, micAt?: seconds, speakAt?: seconds, speakDur?: seconds, sendAt?: seconds, hold?: 0.9, floor?: y of the box's bottom edge (default 1300), placeholder?: "Ask Gemini", key?: words to mark once spoken }
 * beats: from the timing params, rounded up to a half beat
 * handoff: footage (the first frame shows fromImage whole) → footage (the last frame shows toImage whole)
 * use: he talks to the app instead of typing. One scene per request. The scene's own sound is the mic tap and the two whooshes; his voice is the A-roll.
 *
 * Tones are the real Gemini box: box #fdfdfd, text #131112, dim #5f6368. The stage is the profile ink;
 * the mic, its rings and the waveform are the brand; the accent marks the key once spoken.
 */
(() => {
  const BOX = { x: 40, w: 1000, row: 150, r: 75 };
  const SIZE = 62, LEAD = 88, TEXT_R = 920, TEXT_L = 170;   // text ends left of the right rail (x ≥ 940)
  const UI = { box: '#fdfdfd', text: '#131112', dim: '#5f6368', bubble: '#efedee' };
  const FONT = (weight, size) => `${weight} ${size}px -apple-system, BlinkMacSystemFont, "Helvetica Neue", "IBM Plex Sans Arabic"`;
  const decode = async (data, name) => {
    if (typeof data !== 'string' || !/^data:image\/(?:png|jpeg);base64,/.test(data)) throw new Error(`SCENE_PARAM: dictate-prompt ${name} must be a PNG/JPEG base64 data URI`);
    const image = new Image(); image.src = data;
    try { await image.decode(); } catch { throw new Error(`SCENE_PARAM: dictate-prompt ${name} could not decode`); }
    return image;
  };
  const timing = p => {
    const moveAt = Number(p.moveAt ?? 0.15), moveDur = Number(p.moveDur ?? 0.55), moveEnd = moveAt + moveDur;
    const micAt = Number(p.micAt ?? moveEnd + 0.2);
    const n = String(p.text || '').trim().split(/\s+/).length;
    const speakAt = Number(p.speakAt ?? micAt + 0.35);
    const speakDur = Number(p.speakDur ?? Math.max(1, n * 0.32));
    const lastWord = Array.isArray(p.wordTimes) && p.wordTimes.length ? Math.max(...p.wordTimes.map(Number)) : speakAt + speakDur;
    const sendAt = Number(p.sendAt ?? lastWord + 0.55);
    const hold = Number(p.hold ?? 0.9);
    return { moveAt, moveDur, moveEnd, micAt, speakAt, speakDur, sendAt, hold, end: sendAt + 0.45 + hold };
  };
  const plate = (ctx, K, img, cx, cy, scale, alpha) => {
    if (alpha <= 0) return;
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale, x = cx - w / 2, y = cy - h / 2;
    ctx.save(); ctx.globalAlpha = alpha;
    ctx.shadowColor = K.rgba('ink', 0.7); ctx.shadowBlur = 70; ctx.shadowOffsetY = 24;
    ctx.beginPath(); ctx.roundRect(x, y, w, h, 28 * Math.min(1, scale * 2)); ctx.fillStyle = UI.box; ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.clip(); ctx.drawImage(img, x, y, w, h);
    ctx.restore();
  };
  // words into lines, right to left for Arabic: each word keeps its index so it can land on its own time
  const layout = (c, words, width) => {
    const lines = [[]]; let w = 0; const space = c.measureText(' ').width;
    words.forEach((word, i) => {
      const ww = c.measureText(word).width;
      if (lines.at(-1).length && w + space + ww > width) { lines.push([]); w = 0; }
      lines.at(-1).push({ word, i, w: ww, x: w + (lines.at(-1).length ? space : 0) });
      w += (lines.at(-1).length > 1 ? space : 0) + ww;
      lines.at(-1).at(-1).x = w - ww;
    });
    return lines;
  };

  SCENE.define({
    id: 'dictate-prompt',
    beats: (p, K) => {
      if (typeof p.text !== 'string' || !p.text.trim()) throw new Error('SCENE_PARAM: dictate-prompt needs text');
      if (!p.fromImage || !Array.isArray(p.fromBox)) throw new Error('SCENE_PARAM: dictate-prompt needs fromImage and fromBox');
      return Math.ceil(timing(p).end / K.BEAT * 2) / 2;
    },
    handoff: { in: 'footage', out: 'footage' },
    still: p => timing(p).sendAt - 0.1,
    cues: p => {
      const T = timing(p);
      return [
        { at: T.moveAt, kind: 'whoosh', dur: T.moveDur, gain: 0.5, shape: 'up' },
        { at: T.micAt, kind: 'blip', gain: 0.45, note: 'E6', dur: 0.12 },
        { at: T.sendAt + 0.05, kind: 'whoosh', dur: 0.45, gain: 0.55, shape: 'up' },
      ];
    },
    async setup(p, K) {
      const text = p.text.trim(), words = text.split(/\s+/), T = timing(p);
      const rtl = K.isArabic(text);
      const c = document.createElement('canvas').getContext('2d'); c.font = FONT(500, SIZE);
      const lines = layout(c, words, TEXT_R - TEXT_L);
      const times = Array.isArray(p.wordTimes) && p.wordTimes.length === words.length
        ? p.wordTimes.map(Number)
        : words.map((_, i) => T.speakAt + T.speakDur * (i / Math.max(1, words.length - 1)) * 0.92);
      const bare = w => String(w ?? '').replace(/[\p{P}\p{S}]+/gu, '');   // «للطباعة،» matches the key «للطباعة»
      const keyWords = p.key ? p.key.trim().split(/\s+/) : [];
      const keyStart = keyWords.length ? words.findIndex((_, i) => keyWords.every((k, j) => bare(words[i + j]) === bare(k))) : -1;
      if (p.key && keyStart < 0) throw new Error('SCENE_PARAM: dictate-prompt key is not in text');
      const from = await decode(p.fromImage, 'fromImage');
      return { text, words, rtl, lines, times, T, keyStart, keyEnd: keyStart + keyWords.length, from, to: p.toImage ? await decode(p.toImage, 'toImage') : from };
    },
    draw(ctx, t, p, s, K) {
      const { E, prog, W, H } = K, T = s.T;
      const floor = Number(p.floor ?? 1300);
      ctx.fillStyle = K.color('ink'); ctx.fillRect(0, 0, W, H);
      const fitOf = img => (W - 80) / img.naturalWidth;

      // 1) the real chat, then the punch into its prompt box
      const m = E.inOutCubic(prog(t, T.moveAt, T.moveEnd));
      const [bx, by, bw, bh] = p.fromBox;
      const fit = fitOf(s.from), endScale = BOX.w / bw;
      const fx = W / 2 + (bx + bw / 2 - s.from.naturalWidth / 2) * fit, fy = H / 2 + (by + bh / 2 - s.from.naturalHeight / 2) * fit;
      const scale = K.lerp(fit, endScale, m);
      const bcx = K.lerp(fx, BOX.x + BOX.w / 2, m), bcy = K.lerp(fy, floor - BOX.row / 2, m);
      const icx = bcx - (bx + bw / 2 - s.from.naturalWidth / 2) * scale, icy = bcy - (by + bh / 2 - s.from.naturalHeight / 2) * scale;
      if (t < T.sendAt) plate(ctx, K, s.from, icx, icy, scale, 1 - E.outExpo(prog(t, T.moveEnd - 0.08, T.moveEnd + 0.22)));

      const send = prog(t, T.sendAt, T.sendAt + 0.45), through = E.inOutCubic(send);
      if (t >= T.moveEnd - 0.08 && through < 1) {
        ctx.save();
        ctx.globalAlpha = Math.min(1, prog(t, T.moveEnd - 0.08, T.moveEnd + 0.08)) * (1 - E.outExpo(prog(t, T.sendAt + 0.12, T.sendAt + 0.4)));
        const ccx = W / 2, ccy = floor - 200;
        ctx.translate(ccx, ccy); ctx.scale(1 + 1.4 * through, 1 + 1.4 * through); ctx.translate(-ccx, -ccy);

        // 2) the box grows from the real box's height, then upward as the spoken lines wrap
        const grow = E.outBack(prog(t, T.moveEnd - 0.08, T.moveEnd + 0.32), 1.2);
        const landed = s.times.filter(at => at <= t).length;
        const shownLines = Math.max(1, s.lines.filter(l => l[0].i < landed).length);
        const liveH = landed === 0 ? BOX.row : 34 + shownLines * LEAD + BOX.row - 10;   // the spoken lines sit above the icon row
        const h = K.lerp(bh * endScale, liveH, Math.min(1, grow));
        const top = floor - h;
        ctx.shadowColor = K.rgba('ink', 0.55); ctx.shadowBlur = 50; ctx.shadowOffsetY = 14;
        ctx.beginPath(); ctx.roundRect(BOX.x, top, BOX.w, h, Math.min(BOX.r, h / 2)); ctx.fillStyle = UI.box; ctx.fill();
        ctx.shadowColor = 'transparent';

        // the icons on the last row: plus on the left, the mic on the right
        const iy = floor - BOX.row / 2;
        ctx.strokeStyle = UI.dim; ctx.lineWidth = 5; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(BOX.x + 52, iy); ctx.lineTo(BOX.x + 92, iy); ctx.moveTo(BOX.x + 72, iy - 20); ctx.lineTo(BOX.x + 72, iy + 20); ctx.stroke();
        const mx = BOX.x + BOX.w - 82;
        const on = E.outBack(prog(t, T.micAt, T.micAt + 0.25), 2) * (1 - E.inOutCubic(prog(t, T.sendAt - 0.35, T.sendAt - 0.1)));
        const listening = t >= T.micAt && t < T.sendAt - 0.1;
        if (listening) {   // rings ride the pulse
          for (let r = 0; r < 2; r++) {
            const ph = ((t - T.micAt) * 1.4 + r * 0.5) % 1;
            ctx.beginPath(); ctx.arc(mx, iy, 46 + 60 * ph, 0, K.TAU); ctx.strokeStyle = K.rgba('brand', 0.45 * (1 - ph) * on); ctx.lineWidth = 6; ctx.stroke();
          }
        }
        ctx.beginPath(); ctx.arc(mx, iy, 46 * Math.max(0.0001, on), 0, K.TAU); ctx.fillStyle = K.color('brand'); ctx.fill();
        const glyph = on > 0.5 ? '#ffffff' : UI.dim;
        ctx.strokeStyle = glyph; ctx.lineWidth = 5;
        ctx.beginPath(); ctx.roundRect(mx - 10, iy - 26, 20, 34, 10); ctx.stroke();
        ctx.beginPath(); ctx.arc(mx, iy - 4, 19, 0.05 * Math.PI, 0.95 * Math.PI); ctx.moveTo(mx, iy + 15); ctx.lineTo(mx, iy + 25); ctx.stroke();

        // the live waveform on the last row while he speaks
        if (listening) {
          const n = 26, x0 = BOX.x + 150, x1 = mx - 90, gap = (x1 - x0) / n;
          const speaking = t >= T.speakAt - 0.1 && t <= (s.times.at(-1) + 0.4);
          for (let i = 0; i < n; i++) {
            const e = speaking ? 0.25 + 0.75 * Math.abs(K.noise1(i * 0.7 + t * 9, 3)) : 0.12;
            const bh2 = 8 + 64 * e * on;
            ctx.fillStyle = K.rgba('brand', 0.85);
            ctx.beginPath(); ctx.roundRect(x0 + i * gap, iy - bh2 / 2, gap * 0.55, bh2, gap * 0.27); ctx.fill();
          }
        } else if (landed === 0) {
          ctx.font = FONT(400, 48); ctx.fillStyle = UI.dim;
          K.text(ctx, p.placeholder || 'Ask Gemini', BOX.x + 130, iy, { align: 'left', baseline: 'middle' });
        }

        // 3) his words land one by one: each rises a little and settles
        ctx.font = FONT(500, SIZE);
        const keyOn = s.keyStart >= 0 ? E.outExpo(prog(t, s.times[s.keyEnd - 1] + 0.25, s.times[s.keyEnd - 1] + 0.55)) : 0;
        s.lines.forEach((line, li) => {
          if (line[0].i >= landed) return;
          const ly = top + 34 + li * LEAD + LEAD / 2;
          for (const w of line) {
            const a = E.outExpo(prog(t, s.times[w.i], s.times[w.i] + 0.22));
            if (a <= 0) continue;
            const x = s.rtl ? TEXT_R - w.x - w.w : TEXT_L + w.x;
            ctx.save(); ctx.globalAlpha *= a;
            if (keyOn > 0 && w.i >= s.keyStart && w.i < s.keyEnd) {
              ctx.beginPath(); ctx.roundRect(x - 8, ly - 42, (w.w + 16), 84, 12); ctx.fillStyle = K.rgba('accent', keyOn); ctx.fill();
            }
            ctx.fillStyle = UI.text;
            K.text(ctx, w.word, x + w.w / 2, ly + 14 * (1 - a), { align: 'center', baseline: 'middle' });
            ctx.restore();
          }
        });
        ctx.restore();
      }

      // 4) send: zoom through into the next real frame
      if (t >= T.sendAt + 0.12) {
        const a = E.outExpo(prog(t, T.sendAt + 0.12, T.sendAt + 0.45));
        const settle = E.outExpo(prog(t, T.sendAt + 0.12, T.sendAt + 0.75));
        plate(ctx, K, s.to, W / 2, H / 2, fitOf(s.to) * K.lerp(1.35, 1, settle), a);
      }
    },
  });
})();
