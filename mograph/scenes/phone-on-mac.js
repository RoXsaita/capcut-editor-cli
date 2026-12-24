/*
 * phone-on-mac — the real desktop, then the real phone rises in front of it, then the camera pushes into one box on the phone until it can be read.
 * params: { mac: image data URI, phone: image data URI, box: [x, y, w, h] in phone pixels, riseAt?: 1.05, zoomAt?: 1.7, zoomDur?: 0.55, hold?: 1.8, band?: "top" | "full" }
 * beats: from zoomAt + zoomDur + hold
 * handoff: a hard cut → a hard cut
 * use: a real message on a phone, shown as it happened beside the computer. The cue marks the landing; place the real error sound there with `capcutctl sfx --file`.
 */
SCENE.define({
  id: 'phone-on-mac',
  beats: (p, K) => Math.ceil((Number(p.zoomAt ?? 1.7) + Number(p.zoomDur ?? 0.55) + Number(p.hold ?? 1.8)) / K.BEAT * 2) / 2,
  alpha: p => p.band !== 'full',
  handoff: { in: 'cut', out: 'cut' },
  still: p => Number(p.zoomAt ?? 1.7) + Number(p.zoomDur ?? 0.55) + 0.5,
  cues: p => [{ at: Number(p.zoomAt ?? 1.7) + Number(p.zoomDur ?? 0.55), kind: 'thud', gain: 0.55 }],
  async setup(p) {
    const load = async src => { if (!src) return null; const im = new Image(); im.src = src; await im.decode(); return im; };
    return { mac: await load(p.mac), phone: await load(p.phone) };
  },
  draw(ctx, t, p, s, K) {
    const { E, prog, W, lerp } = K, H = p.band === 'full' ? K.H : 640;
    const riseAt = Number(p.riseAt ?? 1.05), zoomAt = Number(p.zoomAt ?? 1.7), zoomDur = Number(p.zoomDur ?? 0.55);
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.clip();
    ctx.fillStyle = '#0d0d0f'; ctx.fillRect(0, 0, W, H);
    const rise = E.outExpo(prog(t, riseAt, riseAt + 0.45)), zoom = E.inOutCubic(prog(t, zoomAt, zoomAt + zoomDur));
    if (s.mac) {
      // whole screen at fit height, slowly closer; it stays in the back once the phone is up
      const k = Math.max(W / s.mac.naturalWidth, H / s.mac.naturalHeight) * (1 + 0.04 * E.inOutCubic(prog(t, 0, zoomAt)));
      const w = s.mac.naturalWidth * k, h = s.mac.naturalHeight * k;
      ctx.drawImage(s.mac, (W - w) * Number(p.macAnchor ?? 0.5), (H - h) / 2, w, h);
      ctx.save(); ctx.globalAlpha *= 0.55 * rise; ctx.fillStyle = '#000000'; ctx.fillRect(0, 0, W, H); ctx.restore();
    }
    if (s.phone) {
      const pw = s.phone.naturalWidth, ph = s.phone.naturalHeight, [bx, by, bw, bh] = p.box;
      const k0 = (H - 60) / ph, k1 = (W - 56) / bw, k = lerp(k0, k1, zoom);
      // the box centre travels from where it sits in the upright phone to the frame centre
      const x0 = W / 2 - pw * k0 / 2, y0 = (H - ph * k0) / 2 + (1 - rise) * H;
      const cx = lerp(x0 + (bx + bw / 2) * k0, W / 2, zoom), cy = lerp(y0 + (by + bh / 2) * k0, H / 2, zoom);
      const x = cx - (bx + bw / 2) * k, y = cy - (by + bh / 2) * k, w = pw * k, h = ph * k, r = 44 * k / k0 * k0 / 0.36;
      ctx.save();
      ctx.fillStyle = '#050506'; ctx.beginPath(); ctx.roundRect(x - 10, y - 10, w + 20, h + 20, r + 10); ctx.fill();
      ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.clip();
      ctx.drawImage(s.phone, x, y, w, h);
      ctx.restore();
    }
    ctx.restore();
  },
});
