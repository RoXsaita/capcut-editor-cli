/*
 * url-type — the real browser frame floats on ink, the camera punches into its address bar, the bar becomes a large recreated bar, the URL is typed in it, Enter, and the camera zooms through the bar into the next real frame.
 * params: { text: the URL, key?: part of the URL to mark once typed (default the first label, e.g. "gemini"), fromImage: PNG/JPEG data URI of the real frame, fromBox: [x, y, w, h] of the address bar (or the part to punch into) in image pixels, toImage?: PNG/JPEG data URI of the frame after Enter (default fromImage), moveAt?: 0.15, moveDur?: 0.55, typeAt?: seconds, typeDur?: seconds, sendAt?: seconds, hold?: 0.9, y?: bar centre y (default 900), placeholder?: text shown before typing }
 * beats: from the timing params, rounded up to a half beat
 * handoff: footage (the first frame shows fromImage whole) → footage (the last frame shows toImage whole)
 * use: he says he opened a site; the URL is the beat. Place typing and Enter with `capcutctl sfx --sound typing|enter` on typeAt and sendAt; the scene's own sound is the two whooshes.
 *
 * Tones are the real Chrome bar: bar #f5f7fb, text #14171a, dim #5f6368. The stage is the profile ink;
 * the accent marks the key once it is typed.
 */
(() => {
  const BAR = { x: 40, w: 1000, h: 168, r: 84, size: 76 };
  const UI = { bar: '#f5f7fb', text: '#14171a', dim: '#5f6368', sel: '#c2d7fb' };
  const FONT = (weight, size) => `${weight} ${size}px -apple-system, BlinkMacSystemFont, "Helvetica Neue", "IBM Plex Sans Arabic"`;
  const decode = async (data, name) => {
    if (typeof data !== 'string' || !/^data:image\/(?:png|jpeg);base64,/.test(data)) throw new Error(`SCENE_PARAM: url-type ${name} must be a PNG/JPEG base64 data URI`);
    const image = new Image(); image.src = data;
    try { await image.decode(); } catch { throw new Error(`SCENE_PARAM: url-type ${name} could not decode`); }
    return image;
  };
  const timing = p => {
    const moveAt = Number(p.moveAt ?? 0.15), moveDur = Number(p.moveDur ?? 0.55), moveEnd = moveAt + moveDur;
    const typeAt = Number(p.typeAt ?? moveEnd + 0.25);
    const typeDur = Number(p.typeDur ?? Math.max(0.9, Math.min(2.4, String(p.text || '').length / 11)));
    const sendAt = Number(p.sendAt ?? typeAt + typeDur + 0.45);
    const hold = Number(p.hold ?? 0.9);
    return { moveAt, moveDur, moveEnd, typeAt, typeDur, sendAt, hold, end: sendAt + 0.45 + hold };
  };
  // a real frame floating on the stage: fit to the width minus a margin, rounded, with a shadow
  const plate = (ctx, K, img, cx, cy, scale, alpha) => {
    if (alpha <= 0) return;
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale, x = cx - w / 2, y = cy - h / 2;
    ctx.save(); ctx.globalAlpha = alpha;
    ctx.shadowColor = K.rgba('ink', 0.7); ctx.shadowBlur = 70; ctx.shadowOffsetY = 24;
    ctx.beginPath(); ctx.roundRect(x, y, w, h, 28 * Math.min(1, scale * 2)); ctx.fillStyle = UI.bar; ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.clip(); ctx.drawImage(img, x, y, w, h);
    ctx.restore();
  };

  SCENE.define({
    id: 'url-type',
    beats: (p, K) => {
      if (typeof p.text !== 'string' || !p.text.trim()) throw new Error('SCENE_PARAM: url-type needs text');
      if (!p.fromImage || !Array.isArray(p.fromBox)) throw new Error('SCENE_PARAM: url-type needs fromImage and fromBox');
      return Math.ceil(timing(p).end / K.BEAT * 2) / 2;
    },
    handoff: { in: 'footage', out: 'footage' },
    still: p => timing(p).sendAt - 0.15,
    cues: p => {
      const T = timing(p);
      return [
        { at: T.moveAt, kind: 'whoosh', dur: T.moveDur, gain: 0.5, shape: 'up' },
        { at: T.sendAt + 0.05, kind: 'whoosh', dur: 0.45, gain: 0.55, shape: 'up' },
      ];
    },
    async setup(p, K) {
      const text = p.text.trim(), T = timing(p);
      const weights = [...text].map((ch, i) => (ch === '.' ? 1.6 : 0.7 + K.hash(i, 11) * 0.8));
      const total = weights.reduce((a, b) => a + b, 0);
      let acc = 0; const clock = weights.map(w => { acc += w; return T.typeAt + T.typeDur * acc / total; });
      const key = p.key ?? text.split('.')[0];
      const keyAt = key ? text.indexOf(key) : -1;
      if (key && keyAt < 0) throw new Error('SCENE_PARAM: url-type key is not in text');
      const from = await decode(p.fromImage, 'fromImage');
      return { text, T, clock, keyAt, keyEnd: keyAt + (key || '').length, from, to: p.toImage ? await decode(p.toImage, 'toImage') : from };
    },
    draw(ctx, t, p, s, K) {
      const { E, prog, W, H } = K, T = s.T;
      const cy = Number(p.y ?? 900);
      ctx.fillStyle = K.color('ink'); ctx.fillRect(0, 0, W, H);
      const fitOf = img => (W - 80) / img.naturalWidth;

      // 1) the real frame, then the punch into its bar: the bar's box lands on the recreated bar's box
      const m = E.inOutCubic(prog(t, T.moveAt, T.moveEnd));
      const [bx, by, bw, bh] = p.fromBox;
      const fit = fitOf(s.from);
      const endScale = BAR.w / bw;
      // centre of the bar box, in stage px, moves from where it sits on the fitted frame to the bar's centre
      const fx = W / 2 + (bx + bw / 2 - s.from.naturalWidth / 2) * fit, fy = H / 2 + (by + bh / 2 - s.from.naturalHeight / 2) * fit;
      const scale = K.lerp(fit, endScale, m);
      const bcx = K.lerp(fx, BAR.x + BAR.w / 2, m), bcy = K.lerp(fy, cy, m);
      const icx = bcx - (bx + bw / 2 - s.from.naturalWidth / 2) * scale, icy = bcy - (by + bh / 2 - s.from.naturalHeight / 2) * scale;
      const fromFade = 1 - E.outExpo(prog(t, T.moveEnd - 0.08, T.moveEnd + 0.22));
      if (t < T.sendAt) plate(ctx, K, s.from, icx, icy, scale, fromFade);

      // 2) the recreated bar: grows from the real bar's height to its own
      const grow = E.outBack(prog(t, T.moveEnd - 0.08, T.moveEnd + 0.32), 1.2);
      const send = prog(t, T.sendAt, T.sendAt + 0.45);
      const through = E.inOutCubic(send);
      if (t >= T.moveEnd - 0.08 && through < 1) {
        const h = K.lerp(bh * endScale, BAR.h, Math.min(1, grow)) * (t >= T.sendAt ? 1 - 0.04 * Math.sin(Math.PI * Math.min(1, send * 3)) : 1);
        ctx.save();
        ctx.globalAlpha = Math.min(1, prog(t, T.moveEnd - 0.08, T.moveEnd + 0.08)) * (1 - E.outExpo(prog(t, T.sendAt + 0.12, T.sendAt + 0.4)));
        ctx.translate(W / 2, cy); ctx.scale(1 + 1.6 * through, 1 + 1.6 * through); ctx.translate(-W / 2, -cy);
        ctx.shadowColor = K.rgba('ink', 0.55); ctx.shadowBlur = 50; ctx.shadowOffsetY = 14;
        ctx.beginPath(); ctx.roundRect(BAR.x, cy - h / 2, BAR.w, h, h / 2); ctx.fillStyle = UI.bar; ctx.fill();
        ctx.shadowColor = 'transparent';
        // site-info icon: two sliders, the real bar's left mark
        const ix = BAR.x + 70;
        ctx.strokeStyle = UI.dim; ctx.lineWidth = 5; ctx.lineCap = 'round';
        for (const [dy, kx] of [[-11, 10], [11, -10]]) {
          ctx.beginPath(); ctx.moveTo(ix - 20, cy + dy); ctx.lineTo(ix + 20, cy + dy); ctx.stroke();
          ctx.beginPath(); ctx.arc(ix + kx, cy + dy, 7, 0, K.TAU); ctx.fillStyle = UI.bar; ctx.fill(); ctx.stroke();
        }
        // the text, typed
        const typed = s.clock.filter(at => at <= t).length, x0 = BAR.x + 128;
        ctx.font = FONT(500, BAR.size); ctx.textBaseline = 'middle'; ctx.direction = 'ltr';
        if (typed === 0) {
          ctx.fillStyle = UI.dim; ctx.font = FONT(400, 52);
          K.text(ctx, p.placeholder || 'Search or type URL', x0, cy, { align: 'left', baseline: 'middle' });
          ctx.font = FONT(500, BAR.size);
        }
        const str = s.text.slice(0, typed);
        const k = s.keyAt >= 0 ? E.outExpo(prog(t, T.typeAt + T.typeDur + 0.05, T.typeAt + T.typeDur + 0.35)) : 0;
        if (k > 0) {
          const px = x0 + ctx.measureText(s.text.slice(0, s.keyAt)).width, pw = ctx.measureText(s.text.slice(s.keyAt, s.keyEnd)).width;
          ctx.beginPath(); ctx.roundRect(px - 10, cy - 52, (pw + 20) * k, 104, 14); ctx.fillStyle = K.color('accent'); ctx.fill();
        }
        ctx.fillStyle = UI.text;
        // the full URL may be wider than the bar: keep its typed end in view
        const tw = ctx.measureText(str).width, room = BAR.w - 128 - 60, shift = Math.max(0, tw - room);
        ctx.save(); ctx.beginPath(); ctx.rect(x0 - 4, cy - 70, room + 8, 140); ctx.clip();
        K.text(ctx, str, x0 - shift, cy, { align: 'left', baseline: 'middle' });
        if (t < T.sendAt && (typed < s.text.length || Math.floor(t * 2.4) % 2 === 0)) { ctx.fillRect(x0 - shift + tw + 5, cy - 44, 5, 88); }
        ctx.restore();
        ctx.restore();
      }

      // 3) Enter: zoom through the bar into the next real frame
      if (t >= T.sendAt + 0.12) {
        const a = E.outExpo(prog(t, T.sendAt + 0.12, T.sendAt + 0.45));
        const settle = E.outExpo(prog(t, T.sendAt + 0.12, T.sendAt + 0.75));
        const fitTo = fitOf(s.to);
        plate(ctx, K, s.to, W / 2, H / 2, fitTo * K.lerp(1.35, 1, settle), a);
      }
    },
  });
})();
