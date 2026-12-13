/*
 * card-drop — a picture of a message lands hard in the frame: it falls in, the frame shakes once, then it holds and drifts slowly closer, long enough to read.
 * params: { image: PNG/JPEG data URI, hold?: seconds after the landing (default 2), band?: "top" | "full" (default "top") }
 * beats: from hold, rounded up to a half beat
 * handoff: a hard cut → a hard cut
 * use: an error or a refusal someone has to read. Pair it with an error sound on the landing.
 *
 * Timing: falls 0–0.22 s, shake 0.22–0.55 s, drift to the end.
 */
SCENE.define({
  id: 'card-drop',
  beats: (p, K) => Math.ceil((0.25 + Number(p.hold ?? 2)) / K.BEAT * 2) / 2,
  alpha: p => p.band !== 'full',
  handoff: { in: 'cut', out: 'cut' },
  still: p => 0.25 + Number(p.hold ?? 2) / 2,
  cues: () => [],
  async setup(p) {
    if (!p.image) return { im: null };
    const im = new Image(); im.src = p.image; await im.decode(); return { im };
  },
  draw(ctx, t, p, s, K) {
    const { E, prog, W } = K, H = p.band === 'full' ? K.H : 960, d = K.duration;
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.clip();
    ctx.fillStyle = '#0d0d0f'; ctx.fillRect(0, 0, W, H);
    if (s.im) {
      const fall = E.inExpo(prog(t, 0, 0.22));
      const shake = t > 0.22 ? Math.exp(-(t - 0.22) * 11) * Math.sin((t - 0.22) * 62) * 16 : 0;
      const drift = 1 + 0.035 * E.inOutCubic(prog(t, 0.3, d));
      const k = Math.max(W / s.im.naturalWidth, H / s.im.naturalHeight) * drift * K.lerp(1.12, 1, fall);
      const w = s.im.naturalWidth * k, h = s.im.naturalHeight * k;
      ctx.globalAlpha = E.outExpo(prog(t, 0, 0.1));
      ctx.drawImage(s.im, (W - w) / 2 + shake * 0.5, (H - h) / 2 - (1 - fall) * 240 + shake, w, h);
    }
    ctx.restore();
  },
});
