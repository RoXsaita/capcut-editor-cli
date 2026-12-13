/*
 * window-swap — one window, its interface keeps changing: real frames of the same app dealt like a deck, each new one rising in front while the last recedes behind it, with a numbered tag.
 * params: { frames: [{ image: PNG/JPEG data URI, tag?: short label }] (2-4), swaps: [seconds each later frame arrives], dur: seconds, page?: page colour (default ink), top?: window top px (default 190), size?: window height px (default 1000) }
 * beats: from dur
 * handoff: footage → a hard cut
 * use: a line that sums up "it changed": real before and after frames, each on its spoken word. Place one sound per arrival with `capcutctl sfx`; the scene carries no sound.
 */
(() => {
  const decode = async (data) => {
    if (typeof data !== 'string' || !/^data:image\/(?:png|jpeg);base64,/.test(data)) throw new Error('SCENE_PARAM: window-swap image must be a PNG/JPEG base64 data URI');
    const image = new Image(); image.src = data; await image.decode(); return image;
  };
  SCENE.define({
    id: 'window-swap',
    beats: (p, K) => {
      if (!Array.isArray(p.frames) || p.frames.length < 2) throw new Error('SCENE_PARAM: window-swap needs at least 2 frames');
      if (!Array.isArray(p.swaps) || p.swaps.length !== p.frames.length - 1) throw new Error('SCENE_PARAM: window-swap needs one swap time per later frame');
      return Math.ceil(Number(p.dur) / K.BEAT * 2) / 2;
    },
    handoff: { in: 'footage', out: 'cut' },
    still: p => p.swaps[p.swaps.length - 1] + 0.6,
    cues: () => [],
    async setup(p) { return { images: await Promise.all(p.frames.map(f => decode(f.image))), at: [0, ...p.swaps] }; },
    draw(ctx, t, p, s, K) {
      const { E, prog, W } = K, top = p.top ?? 190, size = p.size ?? 1000, x = 40, w = W - 80;
      ctx.fillStyle = p.page || K.color('ink'); ctx.fillRect(0, 0, W, K.H);
      s.images.forEach((image, i) => {
        if (t < s.at[i]) return;
        const rise = E.outExpo(prog(t, s.at[i], s.at[i] + 0.42));
        const next = i + 1 < s.at.length ? E.inOutCubic(prog(t, s.at[i + 1], s.at[i + 1] + 0.34)) : 0;
        const after = i + 2 < s.at.length ? E.inOutCubic(prog(t, s.at[i + 2], s.at[i + 2] + 0.34)) : 0;
        // the first window zooms out of the shot before it; later ones rise from below
        const zoom = i === 0 ? K.lerp(1.45, 1, rise) : 1;
        const drift = 1 + 0.025 * prog(t, s.at[i], s.at[i] + 1.6);
        const back = 1 - 0.06 * next - 0.06 * after;
        const y = top + (i === 0 ? 0 : (1 - rise) * (K.H - top)) - 44 * next - 44 * after;
        ctx.save();
        ctx.translate(x + w / 2, y + size / 2); ctx.scale(zoom * back, zoom * back); ctx.translate(-(x + w / 2), -(y + size / 2));
        ctx.save(); ctx.shadowColor = K.rgba('ink', 0.55); ctx.shadowBlur = 50; ctx.shadowOffsetY = -14;
        ctx.beginPath(); ctx.roundRect(x, y, w, size, 30); ctx.fillStyle = p.page || K.color('ink'); ctx.fill(); ctx.restore();
        ctx.beginPath(); ctx.roundRect(x, y, w, size, 30); ctx.clip();
        const dw = w * drift, dh = dw * image.naturalHeight / image.naturalWidth;
        ctx.drawImage(image, x + w - dw, y, dw, dh);
        ctx.restore();
      });
      const on = s.at.filter(a => a <= t).length - 1, tag = p.frames[on].tag;
      if (tag) {
        const a = E.outExpo(prog(t, s.at[on] + 0.08, s.at[on] + 0.4));
        ctx.save(); ctx.globalAlpha = a; ctx.font = K.font(800, 54); ctx.direction = 'rtl';
        const tw = ctx.measureText(tag).width, bx = 64, by = top + size - 44;
        ctx.beginPath(); ctx.roundRect(bx, by, tw + 56, 88, 18); ctx.fillStyle = K.color('brand'); ctx.fill();
        ctx.fillStyle = K.color('paper');
        K.text(ctx, tag, bx + tw + 28, by + 44, { align: 'right', baseline: 'middle' });
        ctx.restore();
      }
    },
  });
})();
