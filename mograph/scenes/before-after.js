/*
 * before-after — one photo, two states: the "after" fills the left part and the "before" the right, split by a slider line with a knob; the line sweeps across and the after takes the whole photo.
 * params: { before: PNG/JPEG data URI, after: PNG/JPEG data URI (same framing: register the two first), dur: seconds, keys?: [[seconds, fraction of the width that shows after]] (default [[0, 0.38], [0.55, 0.38], [1.65, 1]]), labels?: [before, after] (default ["قبل", "بعد"]), title?: 1–3 words on a brand slab above the photo, settled from frame 0 (the hook text), tag?: 1–3 words on a small ink slab above the title, top?: photo top px (default from the photo height, centred at y 980), width?: photo width px (default 1000), page?: page colour (default ink), fillAt?: seconds when the camera pushes into the result until it fills the frame (labels and hook text leave), fillDur?: 0.5, focus?: [x, y, w, h] of the after image (its own pixels) that ends filling the frame (default the whole photo) }
 * beats: from dur
 * handoff: a hard cut → a hard cut
 * use: the hook frame of a "fix this photo / file" video: frame 1 already shows both states. Once per video.
 *
 * Timing: frame 0 is settled (both states and both tags visible, nothing animates in); the photo
 * drifts 1.00 → 1.04 over the clip; the line moves between its keys with inOutCubic; a soft whoosh
 * rides each move; a tag fades when its side is narrower than 14% of the photo.
 */
(() => {
  const decode = async (data, name) => {
    if (typeof data !== 'string' || !/^data:image\/(?:png|jpeg);base64,/.test(data)) throw new Error(`SCENE_PARAM: before-after ${name} must be a PNG/JPEG base64 data URI`);
    const image = new Image(); image.src = data; await image.decode(); return image;
  };
  const keysOf = p => (Array.isArray(p.keys) && p.keys.length ? p.keys : [[0, 0.38], [0.55, 0.38], [1.65, 1]])
    .map(([at, f]) => [Number(at), Math.max(0, Math.min(1, Number(f)))]).sort((a, b) => a[0] - b[0]);
  SCENE.define({
    id: 'before-after',
    beats: (p, K) => {
      if (!(Number(p.dur) > 0)) throw new Error('SCENE_PARAM: before-after needs dur (seconds)');
      return Math.ceil(Number(p.dur) / K.BEAT * 2) / 2;
    },
    handoff: { in: 'cut', out: 'cut' },
    still: p => Math.max(0.05, Math.min(Number(p.dur) * 0.9, keysOf(p).at(-1)[0] + 0.3)),
    cues: p => {
      const k = keysOf(p), out = [];
      for (let i = 1; i < k.length; i++) {
        const d = Math.abs(k[i][1] - k[i - 1][1]), dur = k[i][0] - k[i - 1][0];
        if (d > 0.05 && dur > 0.15) out.push({ at: k[i - 1][0], kind: 'whoosh', dur, gain: 0.35 + 0.3 * d });
      }
      if (p.fillAt != null) out.push({ at: Number(p.fillAt), kind: 'whoosh', dur: Number(p.fillDur ?? 0.5), gain: 0.5, shape: 'up' });
      return out;
    },
    async setup(p) { return { before: await decode(p.before, 'before'), after: await decode(p.after, 'after'), keys: keysOf(p) }; },
    draw(ctx, t, p, s, K) {
      const { E, prog, W } = K;
      ctx.fillStyle = p.page || K.color('ink'); ctx.fillRect(0, 0, W, K.H);
      // divider fraction at t
      let f = s.keys[0][1];
      for (let i = 1; i < s.keys.length; i++) {
        const [a0, f0] = s.keys[i - 1], [a1, f1] = s.keys[i];
        if (t >= a1) f = f1; else if (t > a0) { f = K.lerp(f0, f1, E.inOutCubic(prog(t, a0, a1))); break; } else break;
      }
      const w = Number(p.width ?? 1000), h = w * s.after.naturalHeight / s.after.naturalWidth;
      const x = (W - w) / 2, y = p.top != null ? Number(p.top) : 980 - h / 2;
      const drift = 1 + 0.04 * E.inOutCubic(prog(t, 0, K.duration));
      // the push into the result: the focus box ends covering the frame
      const fill = p.fillAt != null ? E.inOutCubic(prog(t, Number(p.fillAt), Number(p.fillAt) + Number(p.fillDur ?? 0.5))) : 0;
      const [qx, qy, qw, qh] = Array.isArray(p.focus) ? p.focus.map(Number) : [0, 0, s.after.naturalWidth, s.after.naturalHeight];
      const u = w / s.after.naturalWidth, fcx = x + (qx + qw / 2) * u, fcy = y + (qy + qh / 2) * u;
      const fk = K.lerp(1, Math.max(W / (qw * u), K.H / (qh * u)) / drift, fill);
      ctx.save();
      ctx.translate(K.lerp(fcx, W / 2, fill), K.lerp(fcy, K.H / 2, fill)); ctx.scale(fk, fk); ctx.translate(-fcx, -fcy);
      ctx.save();
      ctx.translate(W / 2, y + h / 2); ctx.scale(drift, drift); ctx.translate(-W / 2, -(y + h / 2));
      ctx.save(); ctx.shadowColor = K.rgba('ink', 0.6); ctx.shadowBlur = 60; ctx.shadowOffsetY = 18;
      ctx.beginPath(); ctx.roundRect(x, y, w, h, 26); ctx.fillStyle = K.color('ink'); ctx.fill(); ctx.restore();
      ctx.save(); ctx.beginPath(); ctx.roundRect(x, y, w, h, 26); ctx.clip();
      ctx.drawImage(s.before, x, y, w, h);
      const cx = x + w * f;
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, cx - x, h); ctx.clip(); ctx.drawImage(s.after, x, y, w, h); ctx.restore();
      ctx.restore();
      // the slider line and knob
      if (f > 0.005 && f < 0.995) {
        ctx.fillStyle = K.color('paper'); ctx.fillRect(cx - 3, y, 6, h);
        const ky = y + h / 2;
        ctx.beginPath(); ctx.arc(cx, ky, 38, 0, K.TAU); ctx.fillStyle = K.color('brand'); ctx.fill();
        ctx.lineWidth = 6; ctx.strokeStyle = K.color('paper'); ctx.stroke();
        ctx.fillStyle = K.color('paper');
        for (const dir of [-1, 1]) {
          ctx.beginPath(); ctx.moveTo(cx + dir * 22, ky); ctx.lineTo(cx + dir * 9, ky - 12); ctx.lineTo(cx + dir * 9, ky + 12); ctx.closePath(); ctx.fill();
        }
      }
      // tags: before on the right (read first in Arabic), after on the left
      const [lb, la] = Array.isArray(p.labels) ? p.labels : ['قبل', 'بعد'];
      const tag = (text, side, alpha, fill, ink) => {
        if (!text || alpha <= 0) return;
        ctx.save(); ctx.globalAlpha = alpha; ctx.font = K.font(800, 50); ctx.direction = 'rtl';
        const tw = ctx.measureText(text).width, bw = tw + 52, bh = 80;
        // the right tag stays left of the platform's right rail (x ≥ 940)
        const bx = side === 'right' ? Math.min(x + w - 26, 924) - bw : x + 26, by = y + 26;
        ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 16); ctx.fillStyle = fill; ctx.fill();
        ctx.fillStyle = ink; K.text(ctx, text, bx + bw - 26, by + bh / 2, { align: 'right', baseline: 'middle' });
        ctx.restore();
      };
      // the hook text: settled on frame 0 (frame 1 must carry text), above the photo
      // the hook text and the tags leave fast as the push starts (before the push can carry them into the top bar)
      const leave = p.fillAt != null ? E.outExpo(prog(t, Number(p.fillAt) - 0.12, Number(p.fillAt) + 0.12)) : 0;
      ctx.globalAlpha = 1 - leave;
      if (p.title && leave < 1) {
        ctx.save(); ctx.font = K.font(800, 96);
        const tw = ctx.measureText(p.title).width, bw = tw + 72, bh = 140, bx = (W - bw) / 2, by = y - bh - 70;
        ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 18); ctx.fillStyle = K.color('brand'); ctx.fill();
        ctx.fillStyle = K.color('paper'); K.text(ctx, p.title, W / 2, by + bh / 2 + 6, { align: 'center', baseline: 'middle' });
        if (p.tag) {
          ctx.font = K.font(800, 52);
          const gw = ctx.measureText(p.tag).width + 48, gh = 82, gx = (W - gw) / 2, gy = by - gh + 8;
          ctx.beginPath(); ctx.roundRect(gx, gy, gw, gh, 14); ctx.fillStyle = K.color('ink'); ctx.fill();
          ctx.lineWidth = 3; ctx.strokeStyle = K.rgba('paper', 0.35); ctx.stroke();
          ctx.fillStyle = K.color('paper'); K.text(ctx, p.tag, W / 2, gy + gh / 2 + 3, { align: 'center', baseline: 'middle' });
        }
        ctx.restore();
      }
      const vis = width => Math.max(0, Math.min(1, (width - 0.14) / 0.08));
      tag(lb, 'right', vis(1 - f) * (1 - leave), K.color('ink'), K.color('paper'));
      tag(la, 'left', vis(f) * (1 - leave), K.color('brand'), K.color('paper'));
      ctx.restore();
      ctx.restore();
    },
  });
})();
