/*
 * claude-prompt — a recreated Claude app prompt: the text typed character by character in a phone-friendly line length, Enter, the message rises; optionally opens on the real recording and moves into the box.
 * params: { text: the prompt, band?: "full" | "top" (default "full"; "top" is the upper third of a split, two lines at most), theme?: "dark" | "light" (default "dark"), title?: session name in the header, model?: "Opus 5.5", effort?: "High", mode?: "Auto", key?: words to highlight once typed, attach?: PNG/JPEG data URI shown as an attachment, attachAt?: seconds, fromImage?: PNG/JPEG data URI of the real frame, fromBox?: [x, y, w, h] of its prompt box in image pixels, moveAt?: seconds the real frame holds still before the move (default 0), moveDur?: 1, typeAt?: seconds, typeDur?: seconds, sendAt?: seconds, hold?: 1, floor?: y of the prompt box's bottom edge (band default), head?: y where sent messages stop (band default; set it below a face circle so the bubble is not under it), history?: earlier messages already sent, as bubbles above }
 * beats: from the timing params, rounded up to a quarter second
 * handoff: footage (the first frame equals fromImage) → a hard cut
 * use: whenever he says he asked Claude something. Place the keyboard and Enter sounds with `capcutctl sfx --sound typing|enter`; the scene carries no sound.
 *
 * Tones and proportions are measured from the real dark app: page #131313, box #1b1c1a with a
 * #4b4b4b edge, text #f9f9f9, dim text #8a8b89, spinner #d97757. The app's system font is drawn as it is.
 */
(() => {
  const THEME = {
    dark: { page: '#131313', box: '#1b1c1a', edge: '#4b4b4b', text: '#f9f9f9', dim: '#8a8b89', soft: '#c9c9c6', bubble: '#2a2a28', key: '#ffd84d', keyText: '#131313', ring: '#4a7fd6', spin: '#d97757' },
    light: { page: '#fafafa', box: '#ffffff', edge: '#c4c4c4', text: '#1f1e1c', dim: '#8a8984', soft: '#55534e', bubble: '#ecebe4', key: '#ffd84d', keyText: '#1f1e1c', ring: '#4a7fd6', spin: '#d97757' },
  };
  const FONT = (weight, size) => `${weight} ${size}px -apple-system, BlinkMacSystemFont, "Helvetica Neue", "IBM Plex Sans Arabic"`;
  const SIZE = 48, LEAD = 66, PAD = 27, TEXT_X = 104, TEXT_W = 800, ROW = 120, BOX = { x: 40, w: 1000 };   // one line = the real box's height
  const decode = async (data, name) => {
    if (typeof data !== 'string' || !/^data:image\/(?:png|jpeg);base64,/.test(data)) throw new Error(`SCENE_PARAM: claude-prompt ${name} must be a PNG/JPEG base64 data URI`);
    const image = new Image(); image.src = data;
    try { await image.decode(); } catch { throw new Error(`SCENE_PARAM: claude-prompt ${name} could not decode`); }
    return image;
  };
  const wrap = (c, text, width) => {
    const lines = []; let line = '', start = 0, at = 0;
    for (const word of text.split(' ')) {
      const next = line ? `${line} ${word}` : word;
      if (line && c.measureText(next).width > width) { lines.push({ str: line, start }); start = at; line = word; } else line = next;
      at += word.length + 1;
    }
    lines.push({ str: line, start });
    return lines;
  };
  const timing = p => {
    const moveDur = p.fromImage ? Number(p.moveDur ?? 1) : 0;
    const moveAt = p.fromImage ? Number(p.moveAt ?? 0) : 0, moveEnd = moveAt + moveDur;
    const typeAt = Number(p.typeAt ?? moveEnd + 0.2);
    const typeDur = Number(p.typeDur ?? Math.max(1.2, Math.min(5, p.text.length / 26)));
    const sendAt = Number(p.sendAt ?? typeAt + typeDur + 0.45);
    const hold = Number(p.hold ?? 1);
    return { moveDur, moveAt, moveEnd, typeAt, typeDur, sendAt, hold, end: sendAt + hold };
  };
  const path = (ctx, x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };
  const stroke = (ctx, color, width) => { ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke(); };

  SCENE.define({
    id: 'claude-prompt',
    beats: (p, K) => {
      if (typeof p.text !== 'string' || !p.text.trim()) throw new Error('SCENE_PARAM: claude-prompt needs text');
      return Math.ceil(timing(p).end / K.BEAT * 2) / 2;
    },
    alpha: p => p.band === 'top',
    handoff: { in: 'footage', out: 'cut' },
    still: p => timing(p).sendAt - 0.1,
    cues: () => [],
    async setup(p, K) {
      const c = document.createElement('canvas').getContext('2d');
      c.font = FONT(400, SIZE);
      const text = p.text.trim(), rtl = K.isArabic(text);
      const lines = wrap(c, text, TEXT_W);
      const t = timing(p);
      // the hand's rhythm: a pause after a space, a little jitter on each key; pure function of the text
      const weights = [...text].map((ch, i) => (ch === ' ' ? 2.1 : 0.7 + K.hash(i, 7) * 0.8));
      const total = weights.reduce((a, b) => a + b, 0);
      let acc = 0; const clock = weights.map(w => { acc += w; return t.typeAt + t.typeDur * acc / total; });
      const band = p.band === 'top' ? { y0: 0, y1: 640, floor: 540, head: 300 } : { y0: 0, y1: 1920, floor: 1270, head: 300 };
      if (p.floor) band.floor = Number(p.floor);
      if (p.head) band.head = Number(p.head);
      const keyAt = p.key ? text.indexOf(p.key) : -1;
      if (p.key && keyAt < 0) throw new Error('SCENE_PARAM: claude-prompt key is not in text');
      if (p.band === 'top' && lines.length > 2) throw new Error('SCENE_PARAM: claude-prompt text is too long for the top band');
      return {
        text, rtl, lines, t, clock, band, keyAt, keyEnd: keyAt + (p.key || '').length,
        theme: THEME[p.theme || 'dark'] || THEME.dark,
        from: p.fromImage ? await decode(p.fromImage, 'fromImage') : null,
        attach: p.attach ? await decode(p.attach, 'attach') : null,
      };
    },
    draw(ctx, t, p, s, K) {
      const { E, prog, W } = K, C = s.theme, T = s.t;
      const attachH = s.attach ? 236 : 0;
      const typed = s.clock.filter(at => at <= t).length;
      // the box starts one line tall and grows upward as the lines wrap, like the app
      const shown = Math.max(1, s.lines.filter(l => l.start <= Math.max(0, typed - 1)).length);
      const sent = E.inOutCubic(prog(t, T.sendAt, T.sendAt + 0.32));
      const liveH = Math.max(ROW, PAD * 2 + shown * LEAD) + (t >= (p.attachAt ?? 0) ? attachH : 0);
      const boxH = K.lerp(liveH, ROW, sent);
      const boxY = s.band.floor - boxH;
      const reveal = T.moveDur ? E.inOutCubic(prog(t, T.moveAt + T.moveDur * 0.62, T.moveEnd)) : 1;

      ctx.save();
      ctx.beginPath(); ctx.rect(0, s.band.y0, W, s.band.y1 - s.band.y0); ctx.clip();
      ctx.fillStyle = C.page; ctx.fillRect(0, s.band.y0, W, s.band.y1);

      // the real frame: fit to width at first, then the camera carries its box onto the recreated box
      const fromEnd = Math.min(T.moveEnd + 0.3, Math.max(T.typeAt, T.moveEnd + 0.03));   // gone before the first letter: its box holds the real placeholder
      if (s.from && t < fromEnd) {
        ctx.save(); ctx.globalAlpha = 1 - E.outExpo(prog(t, T.moveEnd, fromEnd));   // the real page fades after the box has landed
        const m = E.inOutCubic(prog(t, T.moveAt, T.moveEnd));
        const [bx, by, bw, bh] = p.fromBox || [0, 0, s.from.naturalWidth, s.from.naturalHeight];
        const fit = W / s.from.naturalWidth, fitY = (s.band.y0 + s.band.y1) / 2 - s.from.naturalHeight * fit / 2;
        const endScale = BOX.w / bw, endX = BOX.x - bx * endScale, endY = s.band.floor - ROW + (ROW - bh * endScale) / 2 - by * endScale;
        const scale = K.lerp(fit, endScale, m);
        ctx.drawImage(s.from, K.lerp(0, endX, m), K.lerp(fitY, endY, m), s.from.naturalWidth * scale, s.from.naturalHeight * scale);
        ctx.restore();
      }
      ctx.globalAlpha = reveal;

      // header
      if (p.title) {
        ctx.font = FONT(500, 40); ctx.fillStyle = C.text;
        K.text(ctx, p.title, BOX.x + 8, s.band.head - 90, { align: 'left', baseline: 'middle' });
      }

      // earlier messages in this session: already sent, right-aligned from the head down
      let histEnd = s.band.head;
      for (const m of p.history || []) {
        ctx.font = FONT(400, 46);
        const ls = wrap(ctx, m, BOX.w - 140);
        const w = Math.min(BOX.w, Math.max(...ls.map(l => ctx.measureText(l.str).width)) + 76), h = ls.length * 64 + 48, x = BOX.x + BOX.w - w;
        path(ctx, x, histEnd, w, h, 30); ctx.fillStyle = C.bubble; ctx.fill();
        ctx.fillStyle = C.text;
        ls.forEach((l, i) => K.text(ctx, l.str, x + 38, histEnd + 24 + i * 64 + 32, { align: 'left', baseline: 'middle' }));
        histEnd += h + 28;
      }

      // the message after Enter: a rounded bubble on the right, and the app's working dots
      if (sent > 0) {
        ctx.save(); ctx.globalAlpha *= sent;
        const inner = BOX.w - 140;
        ctx.font = FONT(400, 46);
        const ls = wrap(ctx, s.text, inner);
        const w = Math.min(BOX.w, Math.max(...ls.map(l => ctx.measureText(l.str).width)) + 76), h = ls.length * 64 + 48;
        const toY = histEnd, fromY = boxY + 40, y = K.lerp(fromY, toY, sent), x = BOX.x + BOX.w - w;
        path(ctx, x, y, w, h, 30); ctx.fillStyle = C.bubble; ctx.fill();
        ctx.fillStyle = C.text;
        ls.forEach((l, i) => K.text(ctx, l.str, s.rtl ? x + w - 38 : x + 38, y + 24 + i * 64 + 32, { align: s.rtl ? 'right' : 'left', baseline: 'middle' }));
        if (sent >= 1) {
          const dotY = y + h + 66;
          for (let i = 0; i < 3; i++) {
            const a = (Math.sin((t - T.sendAt) * 5 - i * 0.9) + 1) / 2;
            ctx.fillStyle = C.spin; ctx.globalAlpha = 0.45 + 0.55 * a;
            ctx.beginPath(); ctx.arc(BOX.x + 12 + i * 22, dotY + (i === 1 ? 6 : 0), 6.5, 0, Math.PI * 2); ctx.fill();
          }
        }
        ctx.restore();
      }

      // the prompt box
      path(ctx, BOX.x, boxY, BOX.w, boxH, 44); ctx.fillStyle = C.box; ctx.fill(); stroke(ctx, C.edge, 2.5);
      let y = boxY + PAD;   // the first text row sits level with the plus on a one-line box
      if (s.attach && t >= (p.attachAt ?? 0) && t < T.sendAt) {
        const a = E.outExpo(prog(t, p.attachAt ?? 0, (p.attachAt ?? 0) + 0.3));
        const h = 200, w = h * s.attach.naturalWidth / s.attach.naturalHeight;
        ctx.save(); ctx.globalAlpha *= a;
        path(ctx, BOX.x + PAD, y - 12, w, h, 18); ctx.clip();
        ctx.drawImage(s.attach, BOX.x + PAD, y - 12, w, h);
        ctx.restore();
        y += attachH;
      }
      ctx.font = FONT(400, SIZE); ctx.textBaseline = 'middle';
      if (t < T.sendAt) {
        const x0 = s.rtl ? BOX.x + BOX.w - TEXT_X : BOX.x + TEXT_X;
        ctx.direction = s.rtl ? 'rtl' : 'ltr';
        if (typed === 0) {
          ctx.fillStyle = C.dim;
          K.text(ctx, s.rtl ? 'اكتب هنا' : 'Type / for commands', x0, y + LEAD / 2 - 4, { align: s.rtl ? 'right' : 'left', baseline: 'middle' });
        }
        let caret = [x0, y + LEAD / 2 - 4];
        s.lines.forEach((l, i) => {
          const n = typed - l.start;
          if (n <= 0) return;
          const str = l.str.slice(0, n), ly = y + i * LEAD + LEAD / 2 - 4;
          const k = s.keyAt >= 0 ? E.outExpo(prog(t, T.typeAt + T.typeDur + 0.02, T.typeAt + T.typeDur + 0.3)) : 0;
          if (k > 0 && !s.rtl) {
            const a = Math.max(s.keyAt - l.start, 0), b = Math.min(s.keyEnd - l.start, l.str.length);
            if (b > a) {
              const px = x0 + ctx.measureText(l.str.slice(0, a)).width, pw = ctx.measureText(l.str.slice(a, b)).width;
              path(ctx, px - 8, ly - 36, (pw + 16) * k, 72, 10); ctx.fillStyle = C.key; ctx.fill();
            }
          }
          ctx.fillStyle = C.text;
          K.text(ctx, str, x0, ly, { align: s.rtl ? 'right' : 'left', baseline: 'middle' });
          if (k > 0 && !s.rtl) {
            const a = Math.max(s.keyAt - l.start, 0), b = Math.min(s.keyEnd - l.start, l.str.length);
            if (b > a) { ctx.fillStyle = C.keyText; ctx.fillText(l.str.slice(a, b), x0 + ctx.measureText(l.str.slice(0, a)).width, ly); }
          }
          const w = ctx.measureText(str).width;
          caret = [s.rtl ? x0 - w : x0 + w, ly];
        });
        const typing = typed > 0 && typed < s.text.length;
        if (typing || Math.floor(t * 2.4) % 2 === 0) { ctx.fillStyle = C.text; ctx.fillRect(caret[0] + 3, caret[1] - 30, 3.5, 60); }
      } else {
        ctx.fillStyle = C.dim;
        K.text(ctx, 'Type / for commands', BOX.x + TEXT_X, boxY + ROW / 2, { align: 'left', baseline: 'middle' });
      }

      // the icons on the box's last row: plus on the left, microphone on the right
      const iy = boxY + boxH - ROW / 2;
      ctx.beginPath(); ctx.moveTo(BOX.x + 34, iy); ctx.lineTo(BOX.x + 70, iy); ctx.moveTo(BOX.x + 52, iy - 18); ctx.lineTo(BOX.x + 52, iy + 18); stroke(ctx, C.soft, 3.5);
      const mx = BOX.x + BOX.w - 52;
      path(ctx, mx - 10, iy - 24, 20, 32, 10); stroke(ctx, C.soft, 3.5);
      ctx.beginPath(); ctx.arc(mx, iy - 2, 18, 0.05 * Math.PI, 0.95 * Math.PI); ctx.moveTo(mx, iy + 16); ctx.lineTo(mx, iy + 26); stroke(ctx, C.soft, 3.5);

      // the row under the box
      const uy = s.band.floor + 54;
      ctx.font = FONT(400, 34); ctx.fillStyle = C.soft;
      K.text(ctx, p.mode || 'Auto', BOX.x + 36, uy, { align: 'left', baseline: 'middle' });
      const effort = p.effort || 'High', model = p.model || 'Opus 5.5';
      const rx = BOX.x + BOX.w - 76;   // clear of the right rail
      ctx.beginPath(); ctx.arc(rx - 14, uy, 15, 0, Math.PI * 2); stroke(ctx, C.edge, 5);
      ctx.beginPath(); ctx.arc(rx - 14, uy, 15, -0.2 * Math.PI, 0.9 * Math.PI); stroke(ctx, C.ring, 5);
      ctx.fillStyle = C.dim;
      K.text(ctx, effort, rx - 56, uy, { align: 'right', baseline: 'middle' });
      ctx.fillStyle = C.soft;
      K.text(ctx, model, rx - 72 - ctx.measureText(effort).width, uy, { align: 'right', baseline: 'middle' });
      ctx.restore();
    },
  });
})();
