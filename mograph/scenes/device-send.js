/*
 * device-send — a real-looking phone sends its files to a MacBook: picks three tiles from the gallery (a photo, a video, a document), they lift off and arc over Bluetooth to the laptop, and hover there waiting.
 * params: { thumbs?: PNG/JPEG data URIs for the gallery tiles, picked?: three tile indexes, phone?: label, mac?: label, status?: words on the laptop screen, duration?: seconds (default 4.1), band?: "top" | "full" (default "top") }
 * beats: from duration, rounded up to a half beat
 * handoff: footage → a hard cut
 * use: when he says files should travel from one device to another. It shows no result: the files wait at the laptop, so an error or a success can follow.
 *
 * Timing: devices slide in (0–0.55 s), tiles picked (28, 34, 40 % of the length), launches (49, 56, 63 %), each flight 1 s.
 * Tones are device materials (graphite, aluminium), not the brand; only the stream and the ticks take the brand's colours.
 */
(() => {
  const decode = async d => { const i = new Image(); i.src = d; await i.decode(); return i; };
  const rr = (c, x, y, w, h, r) => { c.beginPath(); c.roundRect(x, y, w, h, r); };
  const cover = (c, im, x, y, w, h) => {
    const k = Math.max(w / im.naturalWidth, h / im.naturalHeight), sw = w / k, sh = h / k;
    c.drawImage(im, (im.naturalWidth - sw) / 2, (im.naturalHeight - sh) / 2, sw, sh, x, y, w, h);
  };
  const bt = (c, x, y, s, color, lw) => {   // the Bluetooth rune
    c.beginPath();
    c.moveTo(x - s * 0.45, y - s * 0.45); c.lineTo(x + s * 0.45, y + s * 0.45); c.lineTo(x, y + s * 0.95); c.lineTo(x, y - s * 0.95); c.lineTo(x + s * 0.45, y - s * 0.45); c.lineTo(x - s * 0.45, y + s * 0.45);
    c.strokeStyle = color; c.lineWidth = lw; c.lineJoin = 'round'; c.lineCap = 'round'; c.stroke();
  };
  const FONT = (w, s) => `${w} ${s}px -apple-system, BlinkMacSystemFont, "Helvetica Neue"`;
  const PH = { x: 62, y: 292, w: 306, h: 620 }, MAC = { x: 404, y: 318, w: 636, h: 412 };
  const GRID = { cols: 3, x: PH.x + 22, y: PH.y + 112, w: PH.w - 44, gap: 7 };
  const tile = i => { const s = (GRID.w - GRID.gap * 2) / 3; return { x: GRID.x + (i % 3) * (s + GRID.gap), y: GRID.y + Math.floor(i / 3) * (s + GRID.gap), s }; };
  const DUR = p => Number(p.duration ?? 4.1);

  // one travelling tile: photo, video or document; drawn centred on the origin
  const token = (c, kind, im, s, K) => {
    c.save();
    c.shadowColor = `rgba(${0},0,0,.55)`; c.shadowBlur = 34; c.shadowOffsetY = 16;
    rr(c, -s / 2, -s / 2, s, s, s * 0.12); c.fillStyle = kind === 'doc' ? '#f6f5f1' : '#222'; c.fill();
    c.shadowColor = 'transparent';
    c.save(); rr(c, -s / 2, -s / 2, s, s, s * 0.12); c.clip();
    if (kind === 'doc') {
      c.fillStyle = '#c9c8c2';
      for (let i = 0; i < 6; i++) c.fillRect(-s * 0.34, -s * 0.2 + i * s * 0.1, s * (i % 3 === 2 ? 0.42 : 0.68), s * 0.035);
      c.fillStyle = K.color('brand'); rr(c, -s * 0.34, -s * 0.4, s * 0.36, s * 0.15, s * 0.03); c.fill();
      c.fillStyle = '#fff'; c.font = FONT(700, s * 0.1); c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText('PDF', -s * 0.16, -s * 0.325);
    } else if (im) cover(c, im, -s / 2, -s / 2, s, s);
    if (kind === 'video') {
      c.fillStyle = `rgba(${0},0,0,.3)`; c.fillRect(-s / 2, -s / 2, s, s);
      c.beginPath(); c.arc(0, 0, s * 0.17, 0, 7); c.fillStyle = `rgba(${255},255,255,.94)`; c.fill();
      c.beginPath(); c.moveTo(-s * 0.05, -s * 0.085); c.lineTo(s * 0.095, 0); c.lineTo(-s * 0.05, s * 0.085); c.closePath(); c.fillStyle = '#17171a'; c.fill();
      c.fillStyle = `rgba(${255},255,255,.35)`; c.fillRect(-s * 0.4, s * 0.37, s * 0.8, s * 0.03);
      c.fillStyle = '#fff'; c.fillRect(-s * 0.4, s * 0.37, s * 0.3, s * 0.03);
    }
    c.restore();
    rr(c, -s / 2, -s / 2, s, s, s * 0.12); c.strokeStyle = `rgba(${255},255,255,.28)`; c.lineWidth = 2; c.stroke();
    c.restore();
  };

  SCENE.define({
    id: 'device-send',
    beats: (p, K) => Math.ceil(DUR(p) / K.BEAT * 2) / 2,
    alpha: p => p.band !== 'full',
    handoff: { in: 'footage', out: 'cut' },
    cues: () => [],
    async setup(p) {
      const thumbs = []; for (const d of p.thumbs || []) thumbs.push(await decode(d));
      return { thumbs, picked: p.picked || [4, 7, 9] };
    },
    draw(ctx, t, p, s, K) {
      const { E, prog, W } = K, c = ctx, D = DUR(p), bandH = p.band === 'full' ? K.H : 640;
      const pct = v => v * D;
      c.save(); c.beginPath(); c.rect(0, 0, W, bandH); c.clip();

      // the room: graphite, a lamp behind the laptop, a desk that catches the light
      c.fillStyle = '#121214'; c.fillRect(0, 0, W, bandH);
      let g = c.createRadialGradient(700, 470, 40, 700, 470, 720);
      g.addColorStop(0, '#34343a'); g.addColorStop(0.55, '#1c1c20'); g.addColorStop(1, '#101012');
      c.fillStyle = g; c.fillRect(0, 0, W, bandH);
      const desk = p.band === 'full' ? 760 : 484;
      g = c.createLinearGradient(0, desk, 0, desk + 200);
      g.addColorStop(0, `rgba(${255},255,255,.075)`); g.addColorStop(0.12, `rgba(${255},255,255,.025)`); g.addColorStop(1, `rgba(${0},0,0,.25)`);
      c.fillStyle = g; c.fillRect(0, desk, W, 200);

      // the drawing is laid out 690 px high; the top third of a split shows all of it, a little smaller
      if (p.band !== 'full') { c.translate(97, -139); c.scale(0.82, 0.82); }

      // a slow push, the whole picture breathing in
      const push = 1 + 0.045 * E.inOutCubic(prog(t, 0, D));
      c.translate(540, 560); c.scale(push, push); c.translate(-540, -560);
      const inP = E.outExpo(prog(t, 0, 0.6));

      // ---- the laptop
      c.save(); c.translate(90 * (1 - inP), 0); c.globalAlpha = inP;
      c.save(); c.filter = 'blur(26px)'; c.fillStyle = `rgba(${0},0,0,.7)`; c.beginPath(); c.ellipse(MAC.x + MAC.w / 2, MAC.y + MAC.h + 46, MAC.w * 0.56, 22, 0, 0, 7); c.fill(); c.restore();
      rr(c, MAC.x, MAC.y, MAC.w, MAC.h, 24); g = c.createLinearGradient(0, MAC.y, 0, MAC.y + MAC.h); g.addColorStop(0, '#4a4a50'); g.addColorStop(1, '#2a2a2e'); c.fillStyle = g; c.fill();
      rr(c, MAC.x + 4, MAC.y + 4, MAC.w - 8, MAC.h - 8, 21); c.fillStyle = '#060607'; c.fill();
      const SC = { x: MAC.x + 15, y: MAC.y + 17, w: MAC.w - 30, h: MAC.h - 30 };
      c.save(); rr(c, SC.x, SC.y, SC.w, SC.h, 10); c.clip();
      g = c.createLinearGradient(SC.x, SC.y, SC.x + SC.w, SC.y + SC.h); g.addColorStop(0, '#20223a'); g.addColorStop(0.55, '#17171d'); g.addColorStop(1, '#2b2118');
      c.fillStyle = g; c.fillRect(SC.x, SC.y, SC.w, SC.h);
      c.fillStyle = `rgba(${255},255,255,.08)`; c.fillRect(SC.x, SC.y, SC.w, 24);
      c.fillStyle = `rgba(${255},255,255,.6)`; c.font = FONT(600, 13); c.textAlign = 'left'; c.textBaseline = 'middle';
      c.fillText('Finder   File   Edit   View   Go', SC.x + 16, SC.y + 12);
      // the receiving tray
      const arrive = E.outExpo(prog(t, pct(0.49), pct(0.72)));
      const cx = SC.x + SC.w / 2, cy = SC.y + SC.h * 0.53;
      rr(c, cx - 180, cy - 112, 360, 224, 22); c.fillStyle = `rgba(${255},255,255,${0.035 + 0.04 * arrive})`; c.fill();
      c.setLineDash([12, 10]); c.lineDashOffset = -t * 26; c.strokeStyle = `rgba(${255},255,255,${0.22 + 0.3 * arrive})`; c.lineWidth = 2.5; c.stroke(); c.setLineDash([]);
      if (p.status) {
        c.fillStyle = `rgba(${255},255,255,${0.55 + 0.3 * arrive})`; c.font = FONT(500, 22); c.textAlign = 'center';
        K.text(c, p.status, cx, cy + 86, { align: 'center', baseline: 'middle' });
      }
      c.restore();
      c.beginPath(); c.roundRect(MAC.x + MAC.w / 2 - 54, SC.y - 2, 108, 18, [0, 0, 9, 9]); c.fillStyle = '#060607'; c.fill();
      // the deck
      c.beginPath(); c.moveTo(MAC.x - 2, MAC.y + MAC.h); c.lineTo(MAC.x + MAC.w + 2, MAC.y + MAC.h); c.lineTo(MAC.x + MAC.w + 38, MAC.y + MAC.h + 24); c.quadraticCurveTo(MAC.x + MAC.w + 38, MAC.y + MAC.h + 36, MAC.x + MAC.w + 22, MAC.y + MAC.h + 36); c.lineTo(MAC.x - 22, MAC.y + MAC.h + 36); c.quadraticCurveTo(MAC.x - 38, MAC.y + MAC.h + 36, MAC.x - 38, MAC.y + MAC.h + 24); c.closePath();
      g = c.createLinearGradient(0, MAC.y + MAC.h, 0, MAC.y + MAC.h + 36); g.addColorStop(0, '#77777f'); g.addColorStop(0.5, '#55555b'); g.addColorStop(1, '#2d2d31'); c.fillStyle = g; c.fill();
      rr(c, MAC.x + MAC.w / 2 - 70, MAC.y + MAC.h, 140, 10, [0, 0, 8, 8]); c.fillStyle = '#35353a'; c.fill();
      if (p.mac) { c.fillStyle = `rgba(${255},255,255,.5)`; c.font = FONT(500, 26); K.text(c, p.mac, MAC.x + MAC.w / 2, MAC.y + MAC.h + 80, { align: 'center', baseline: 'middle' }); }
      c.restore();

      // ---- the phone
      c.save(); c.translate(-90 * (1 - inP), 0); c.globalAlpha = inP;
      c.save(); c.filter = 'blur(22px)'; c.fillStyle = `rgba(${0},0,0,.75)`; rr(c, PH.x + 8, PH.y + 26, PH.w, PH.h, 40); c.fill(); c.restore();
      rr(c, PH.x, PH.y, PH.w, PH.h, 40); g = c.createLinearGradient(PH.x, 0, PH.x + PH.w, 0); g.addColorStop(0, '#5a5a60'); g.addColorStop(0.06, '#2c2c30'); g.addColorStop(0.94, '#2c2c30'); g.addColorStop(1, '#55555b'); c.fillStyle = g; c.fill();
      c.fillStyle = '#44444a'; c.fillRect(PH.x + PH.w, PH.y + 150, 4, 84);
      rr(c, PH.x + 9, PH.y + 9, PH.w - 18, PH.h - 18, 32); c.fillStyle = '#0b0b0d'; c.fill();
      c.save(); rr(c, PH.x + 9, PH.y + 9, PH.w - 18, PH.h - 18, 32); c.clip();
      c.beginPath(); c.arc(PH.x + PH.w / 2, PH.y + 30, 8, 0, 7); c.fillStyle = '#000'; c.fill();
      c.fillStyle = `rgba(${255},255,255,.8)`; c.font = FONT(600, 15); c.textAlign = 'left'; c.textBaseline = 'middle'; c.fillText('9:41', PH.x + 30, PH.y + 31);
      const pickedN = [0.28, 0.34, 0.40].filter(v => t >= pct(v)).length;
      c.font = FONT(700, 25); c.fillStyle = '#f3f3f1';
      c.fillText(pickedN ? `${pickedN} selected` : 'Gallery', PH.x + 28, PH.y + 76);
      const N = 15, kinds = ['photo', 'video', 'doc'];
      for (let i = 0; i < N; i++) {
        const q = tile(i), which = s.picked.indexOf(i);
        rr(c, q.x, q.y, q.s, q.s, 7); c.save(); c.clip();
        const im = s.thumbs.length ? s.thumbs[i % s.thumbs.length] : null;
        if (which === 2 ) { c.fillStyle = '#f6f5f1'; c.fillRect(q.x, q.y, q.s, q.s); c.fillStyle = '#c9c8c2'; for (let k = 0; k < 4; k++) c.fillRect(q.x + 12, q.y + 24 + k * 11, q.s - 24, 4); }
        else if (im) cover(c, im, q.x, q.y, q.s, q.s); else { c.fillStyle = `hsl(${i * 37},12%,${24 + (i % 4) * 7}%)`; c.fillRect(q.x, q.y, q.s, q.s); }
        if (which === 1) { c.beginPath(); c.moveTo(q.x + q.s / 2 - 7, q.y + q.s / 2 - 10); c.lineTo(q.x + q.s / 2 + 10, q.y + q.s / 2); c.lineTo(q.x + q.s / 2 - 7, q.y + q.s / 2 + 10); c.closePath(); c.fillStyle = '#fff'; c.fill(); }
        c.restore();
        if (which >= 0) {
          const on = E.outBack(prog(t, pct([0.28, 0.34, 0.40][which]), pct([0.28, 0.34, 0.40][which]) + 0.2));
          if (on > 0) {
            rr(c, q.x, q.y, q.s, q.s, 7); c.strokeStyle = K.color('accent'); c.lineWidth = 4 * Math.min(1, on); c.stroke();
            c.beginPath(); c.arc(q.x + q.s - 17, q.y + 17, 12 * on, 0, 7); c.fillStyle = K.color('accent'); c.fill();
            c.beginPath(); c.moveTo(q.x + q.s - 23, q.y + 17); c.lineTo(q.x + q.s - 18.5, q.y + 22); c.lineTo(q.x + q.s - 11, q.y + 12); c.strokeStyle = '#17171a'; c.lineWidth = 3 * Math.min(1, on); c.lineCap = 'round'; c.stroke();
          }
        }
      }
      // the share bar rises when the picking ends
      const bar = E.outExpo(prog(t, pct(0.42), pct(0.42) + 0.35));
      if (bar > 0) {
        const by = PH.y + PH.h - 22 - 62 * bar;
        rr(c, PH.x + 22, by, PH.w - 44, 50, 25); c.fillStyle = '#26262b'; c.fill(); c.strokeStyle = `rgba(${255},255,255,.2)`; c.lineWidth = 1.5; c.stroke();
        bt(c, PH.x + 50, by + 25, 12, '#f3f3f1', 2.5);
        c.fillStyle = '#f3f3f1'; c.font = FONT(600, 18); c.textAlign = 'left'; c.fillText('Send via Bluetooth', PH.x + 70, by + 26);
      }
      c.restore();
      if (p.phone) { c.fillStyle = `rgba(${255},255,255,.5)`; c.font = FONT(500, 26); K.text(c, p.phone, PH.x + PH.w / 2, PH.y - 28, { align: 'center', baseline: 'middle' }); }
      c.restore();

      // ---- the stream between them
      const launches = [0.49, 0.56, 0.63].map(pct), A = { x: PH.x + PH.w * 0.55, y: PH.y + 420 }, END = [{ x: 620, y: 500 }, { x: 742, y: 472 }, { x: 864, y: 500 }];
      const beam = E.inOutCubic(prog(t, launches[0] - 0.15, launches[0] + 0.35));
      if (beam > 0) {
        const C1 = { x: 520, y: 150 }, B = { x: 742, y: 480 };
        c.save(); c.beginPath(); c.moveTo(A.x, A.y); c.quadraticCurveTo(C1.x, C1.y, B.x, B.y);
        c.setLineDash([3, 15]); c.lineDashOffset = -t * 150; c.lineCap = 'round'; c.lineWidth = 5; c.strokeStyle = K.rgba('accent', 0.75 * beam); c.stroke(); c.setLineDash([]);
        c.restore();
        // rings from the phone, the signal going out
        for (let i = 0; i < 3; i++) {
          const k = ((t - launches[0]) * 0.9 + i / 3) % 1; if (t < launches[0] || k < 0) continue;
          c.beginPath(); c.arc(A.x, A.y, 34 + k * 170, 0, 7); c.strokeStyle = K.rgba('brand', (1 - k) * 0.55); c.lineWidth = 3; c.stroke();
        }
        c.beginPath(); c.arc(A.x, A.y, 34, 0, 7); c.fillStyle = K.color('brand'); c.fill();
        bt(c, A.x, A.y, 15, '#fff', 3.2);
      }
      // ---- the three files: lift out of their tiles, fly, then hover over the tray
      s.picked.forEach((idx, i) => {
        const go = launches[i], f = prog(t, go, go + 1.0);
        if (t < go) return;
        const q = tile(idx), from = { x: q.x + q.s / 2, y: q.y + q.s / 2 }, m = E.inOutCubic(f), to = END[i];
        const ctrl = { x: (from.x + to.x) / 2 - 20, y: 110 + i * 30 };
        let x = (1 - m) ** 2 * from.x + 2 * (1 - m) * m * ctrl.x + m ** 2 * to.x;
        let y = (1 - m) ** 2 * from.y + 2 * (1 - m) * m * ctrl.y + m ** 2 * to.y;
        y += f >= 1 ? Math.sin((t - go - 1) * 3 + i) * 5 : 0;
        const size = K.lerp(q.s, 118, E.outExpo(prog(t, go, go + 0.35)));
        const rot = (1 - m) * (i - 1) * 0.5 + (i - 1) * 0.09;
        c.save(); c.translate(x, y); c.rotate(rot);
        token(c, kinds[i], s.thumbs.length ? s.thumbs[idx % s.thumbs.length] : null, size, K);
        c.restore();
      });
      c.restore();
    },
  });
})();
