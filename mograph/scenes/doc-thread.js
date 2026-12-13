/*
 * doc-thread — a recreated Claude Docs page at phone size: one line with its comment thread, the line changing, the reply arriving; or several people on the same page.
 * params: { heading?: line above the highlighted text, oldLine?: the line before the edit, newLine: the line after, comment: { name, time, body }, reply?: { name, time, body }, swapAt?: seconds (-1 = already swapped), replyAt?: seconds (-1 = already there), countFrom?: 1, countTo?: 2, people?: [{ name, tone: 0-2, from: [x, y], to: [x, y], at?: seconds }], above?: left-aligned heading above, below?: [{ text, bold? }] page lines under the card, image?: PNG/JPEG data URI of the real page drawn full frame instead of the line, zoom?: { box: [x, y, w, h], at, dur } the camera moves from the whole image at fit width to box filling the frame, mark?: [[x, y, w, h]] highlighted page rows, compose?: { text, chip?: '@Claude', at, typeAt, typeDur, sendAt, y } a comment box typed on the page, push?: 1.05, dur?: 4 }
 * beats: dur, rounded up to a half beat
 * handoff: a hard cut against the real recording of the same page
 * use: when he talks about a doc comment and the moment is not in the recording. Only real text: the comment, the line before and after, the reply.
 *
 * Tones are measured from the real Claude Docs page: page #ffffff, highlight #f7f2de and #ead5b6 when selected, ink #1f1e1c, dim #8a8984, edge #e6e4dc, the commenter's avatar #7a4863, Claude #d97757.
 */
(() => {
  const C = { page: '#ffffff', hi: '#f7f2de', hiOn: '#ead5b6', ink: '#1f1e1c', dim: '#8a8984', soft: '#55534e', edge: '#e6e4dc', card: '#fffffd', shade: '#1f1e1c29', avatar: '#7a4863', claude: '#d97757', chip: '#dbe7fb', chipInk: '#3b6fc9', tick: '#3b6fc9', tones: ['#4040fe', '#2f7d6b', '#b2552d'] };
  const FONT = (weight, size) => `${weight} ${size}px -apple-system, BlinkMacSystemFont, "Helvetica Neue", "IBM Plex Sans Arabic"`;
  const MARGIN = { x: 40, w: 1000, line: 920 };
  const path = (ctx, x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };
  const wrap = (c, text, width) => {
    const lines = []; let line = '';
    for (const word of String(text || '').split(' ')) {
      const next = line ? `${line} ${word}` : word;
      if (line && c.measureText(next).width > width) { lines.push(line); line = word; } else line = next;
    }
    if (line) lines.push(line);
    return lines;
  };
  const chip = (ctx, K, x, y, count, pulse) => {
    ctx.save(); ctx.translate(x, y); ctx.scale(1 + pulse * 0.28, 1 + pulse * 0.28);
    ctx.beginPath(); ctx.arc(-24, 0, 14, 0.15 * Math.PI, 2.05 * Math.PI); ctx.lineTo(-37, 16); ctx.closePath();
    ctx.strokeStyle = C.ink; ctx.lineWidth = 3; ctx.stroke();
    ctx.font = FONT(500, 32); ctx.fillStyle = C.soft; K.text(ctx, String(count), 4, 1, { align: 'left', baseline: 'middle' });
    ctx.restore();
  };
  const message = (ctx, K, m, x, y, tone, mark) => {
    ctx.beginPath(); ctx.arc(x + 30, y + 30, 30, 0, Math.PI * 2); ctx.fillStyle = tone; ctx.fill();
    ctx.font = FONT(600, 30); ctx.fillStyle = C.page; K.text(ctx, mark, x + 30, y + 31, { align: 'center', baseline: 'middle' });
    ctx.font = FONT(600, 38); ctx.fillStyle = C.ink; K.text(ctx, m.name, x + 78, y + 30, { align: 'left', baseline: 'middle' });
    const nameW = ctx.measureText(m.name).width;
    ctx.font = FONT(400, 32); ctx.fillStyle = C.dim; K.text(ctx, m.time || '', x + 92 + nameW, y + 31, { align: 'left', baseline: 'middle' });
    ctx.font = FONT(400, 41); ctx.fillStyle = C.ink;
    m.lines.forEach((l, i) => K.text(ctx, l, x, y + 106 + i * 58, { align: 'left', baseline: 'middle' }));
    return 76 + m.lines.length * 58 + 24;
  };
  const cursor = (ctx, x, y, color) => {
    ctx.save(); ctx.translate(x, y);
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(44, 16); ctx.lineTo(19, 24); ctx.lineTo(11, 48); ctx.closePath();
    ctx.fillStyle = color; ctx.fill(); ctx.strokeStyle = C.page; ctx.lineWidth = 4; ctx.stroke();
    ctx.restore();
  };

  SCENE.define({
    id: 'doc-thread',
    beats: (p, K) => Math.ceil(Number(p.dur ?? 4) / K.BEAT * 2) / 2,
    handoff: { in: 'cut', out: 'cut' },
    grain: false,
    vignette: false,
    still: p => Number(p.dur ?? 4) - 0.2,
    cues: () => [],
    async setup(p, K) {
      if (!p.newLine && !p.image) throw new Error('SCENE_PARAM: doc-thread needs newLine or image');
      const c = document.createElement('canvas').getContext('2d');
      c.font = K.font(500, 50);
      const out = { oldL: wrap(c, p.oldLine || p.newLine, MARGIN.line - 90), newL: wrap(c, p.newLine, MARGIN.line - 90) };
      c.font = FONT(400, 41);
      for (const key of ['comment', 'reply']) if (p[key]) out[key] = { ...p[key], lines: wrap(c, p[key].body, MARGIN.w - 150) };
      if (p.image) { out.image = new Image(); out.image.src = p.image; await out.image.decode(); }
      return out;
    },
    draw(ctx, t, p, s, K) {
      const { E, prog, W, H } = K;
      const dur = Number(p.dur ?? 4), swapAt = Number(p.swapAt ?? -1), replyAt = Number(p.replyAt ?? -1);
      ctx.fillStyle = C.page; ctx.fillRect(0, 0, W, H);
      // the camera breathes in slowly: a held page, never a still frame
      const push = K.lerp(1, Number(p.push ?? 1.05), E.inOutCubic(prog(t, 0, dur)));
      ctx.save(); ctx.translate(W / 2, 900); ctx.scale(push, push); ctx.translate(-W / 2, -900);

      if (s.image && p.zoom) {
        const iw = s.image.naturalWidth, ih = s.image.naturalHeight, [bx, by, bw] = p.zoom.box;
        const m = E.inOutCubic(prog(t, p.zoom.at ?? 0, (p.zoom.at ?? 0) + (p.zoom.dur ?? 1.2)));
        const fit = W / iw, end = W / bw, scale = K.lerp(fit, end, m);
        ctx.drawImage(s.image, K.lerp(0, -bx * end, m), K.lerp((H - ih * fit) / 2, -by * end, m), iw * scale, ih * scale);
      } else if (s.image) ctx.drawImage(s.image, 0, 0, W, H);
      for (const [mx, my, mw, mh] of p.mark || []) {
        const a = E.outExpo(prog(t, p.markAt ?? 0, (p.markAt ?? 0) + 0.3));
        ctx.save(); ctx.globalCompositeOperation = 'multiply'; ctx.fillStyle = C.hiOn; ctx.globalAlpha = a; ctx.fillRect(mx, my, mw, mh); ctx.restore();
      }
      let ty = 310;
      for (const row of p.top || []) { ctx.font = K.font(row.bold ? 700 : 400, row.bold ? 44 : 42); ctx.fillStyle = row.bold ? C.ink : C.soft; K.text(ctx, row.text, MARGIN.line, ty, { align: 'right', baseline: 'middle' }); ty += row.bold ? 70 : 84; }
      if (p.above) { ctx.font = '500 58px Georgia, serif'; ctx.fillStyle = C.ink; K.text(ctx, p.above, MARGIN.x + 24, 490, { align: 'left', baseline: 'middle' }); }
      let y = 570;
      if (p.heading && !s.image) {
        ctx.font = K.font(700, 46); ctx.fillStyle = C.ink;
        K.text(ctx, p.heading, MARGIN.line, y, { align: 'right', baseline: 'middle' });
        y += 62;
      }
      // the line: the old words wipe out from the right and the new ones arrive in the same highlight
      const swap = swapAt < 0 ? 1 : E.inOutCubic(prog(t, swapAt, swapAt + 0.55));
      const lines = swap > 0.5 ? s.newL : s.oldL;
      const lead = 78, top = y;
      if (!s.image) lines.forEach((l, i) => {
        ctx.font = K.font(500, 50);
        const w = ctx.measureText(l).width;
        path(ctx, MARGIN.line - w - 12, top + i * lead, w + 24, lead - 6, 6);
        ctx.fillStyle = swapAt >= 0 && swap > 0 && swap < 1 ? C.hiOn : (p.people ? C.hi : C.hiOn); ctx.fill();
        ctx.save(); ctx.globalAlpha = Math.abs(swap - 0.5) * 2; ctx.fillStyle = C.ink;
        K.text(ctx, l, MARGIN.line, top + i * lead + (lead - 6) / 2, { align: 'right', baseline: 'middle' });
        ctx.restore();
      });
      y = top + lines.length * lead;

      const replied = replyAt < 0 ? 1 : E.outExpo(prog(t, replyAt, replyAt + 0.45));
      const flip = replyAt < 0 ? 0 : Math.sin(Math.PI * prog(t, replyAt, replyAt + 0.3));
      if (!s.image) chip(ctx, K, 1000, top + 36, replied > 0.2 ? (p.countTo ?? 2) : (p.countFrom ?? 1), flip);

      // the thread card, the same card as the real page at phone size
      if (s.comment) {
        const inner = MARGIN.x + 42, base = 76 + s.comment.lines.length * 58 + 24;
        const extra = s.reply ? (76 + s.reply.lines.length * 58 + 24 + 22) * replied : 0;
        const cardY = y + 34, h = 34 + base + extra + 112;
        ctx.save(); ctx.shadowColor = C.shade; ctx.shadowBlur = 44; ctx.shadowOffsetY = 12;
        path(ctx, MARGIN.x, cardY, MARGIN.w, h, 28); ctx.fillStyle = C.card; ctx.fill(); ctx.restore();
        path(ctx, MARGIN.x, cardY, MARGIN.w, h, 28); ctx.strokeStyle = C.edge; ctx.lineWidth = 2; ctx.stroke();
        ctx.save(); path(ctx, MARGIN.x, cardY, MARGIN.w, h, 28); ctx.clip();
        message(ctx, K, s.comment, inner, cardY + 34, C.avatar, (s.comment.name || 'S')[0]);
        if (s.reply && replied > 0) {
          ctx.save(); ctx.globalAlpha = replied * replied * replied;
          message(ctx, K, s.reply, inner, cardY + 34 + base + 22, C.claude, (s.reply.name || 'C')[0]);
          ctx.restore();
        }
        // the empty reply box
        const by = cardY + h - 104;
        path(ctx, inner, by, MARGIN.w - 84, 76, 16); ctx.strokeStyle = C.edge; ctx.lineWidth = 2.5; ctx.stroke();
        ctx.font = FONT(400, 34); ctx.fillStyle = C.dim; K.text(ctx, 'Reply', inner + 24, by + 38, { align: 'left', baseline: 'middle' });
        ctx.restore();
        // the page carries on under the card
        let py = cardY + h + 64;
        for (const row of p.below || []) {
          if (py > 1400) break;   // the page runs on under the platform's caption zone
          ctx.font = K.font(row.bold ? 700 : 400, row.bold ? 44 : 42); ctx.fillStyle = row.bold ? C.ink : C.soft;
          K.text(ctx, row.text, MARGIN.line, py, { align: 'right', baseline: 'middle' });
          py += row.bold ? 70 : 84;
        }
      }

      // a comment being written: the real compose box, typed, then sent
      if (p.compose && t >= p.compose.at) {
        const c = p.compose, y0 = c.y ?? 1110, x0 = 120, bw = 800, sent = prog(t, c.sendAt, c.sendAt + 0.18);
        const chipText = c.chip || '@Claude', body = c.text;
        const n = Math.floor(body.length * prog(t, c.typeAt, c.typeAt + c.typeDur));
        ctx.save(); ctx.globalAlpha = (1 - sent) * E.outExpo(prog(t, c.at, c.at + 0.2));
        ctx.font = FONT(400, 42);
        const lines = wrap(ctx, body.slice(0, n) || ' ', bw - 80 - ctx.measureText(chipText).width);
        const bh = 170 + (lines.length - 1) * 58;
        ctx.save(); ctx.shadowColor = C.shade; ctx.shadowBlur = 40; ctx.shadowOffsetY = 10;
        path(ctx, x0, y0, bw, bh, 26); ctx.fillStyle = C.card; ctx.fill(); ctx.restore();
        const cw = ctx.measureText(chipText).width;
        path(ctx, x0 + 28, y0 + 22, cw + 20, 56, 10); ctx.fillStyle = C.chip; ctx.fill();
        ctx.fillStyle = C.chipInk; K.text(ctx, chipText, x0 + 38, y0 + 52, { align: 'left', baseline: 'middle' });
        ctx.fillStyle = C.ink;
        const tx = x0 + 60 + cw;
        lines.forEach((l, i) => K.text(ctx, l, tx, y0 + 52 + i * 58, { align: 'left', baseline: 'middle' }));
        const last = lines[lines.length - 1];
        if (n < body.length || Math.floor(t * 2.4) % 2 === 0) { ctx.fillRect(tx + ctx.measureText(last).width + 4, y0 + 26 + (lines.length - 1) * 58, 3.5, 52); }
        const ry = y0 + bh - 46;
        path(ctx, x0 + 28, ry - 16, 32, 32, 7); ctx.fillStyle = C.tick; ctx.fill();
        ctx.beginPath(); ctx.moveTo(x0 + 36, ry); ctx.lineTo(x0 + 42, ry + 7); ctx.lineTo(x0 + 53, ry - 8); ctx.strokeStyle = C.page; ctx.lineWidth = 4; ctx.stroke();
        ctx.font = FONT(400, 36); ctx.fillStyle = C.ink; K.text(ctx, 'Send to Claude', x0 + 74, ry + 1, { align: 'left', baseline: 'middle' });
        const ax = x0 + bw - 50;
        ctx.beginPath(); ctx.moveTo(ax, ry + 18); ctx.lineTo(ax, ry - 18); ctx.moveTo(ax - 14, ry - 4); ctx.lineTo(ax, ry - 18); ctx.lineTo(ax + 14, ry - 4); ctx.strokeStyle = C.ink; ctx.lineWidth = 4; ctx.stroke();
        ctx.restore();
      }

      // other people on the same page: their cursors arrive and settle on the lines
      for (const [i, person] of (p.people || []).entries()) {
        const at = Number(person.at ?? 0.2 + i * 0.5), k = E.inOutCubic(prog(t, at, at + 0.9));
        if (t < at) continue;
        const x = K.lerp(person.from[0], person.to[0], k), py = K.lerp(person.from[1], person.to[1], k);
        const tone = C.tones[(person.tone ?? i) % C.tones.length];
        cursor(ctx, x, py, tone);
        if (k < 0.7) continue;   // the name tag arrives with the cursor
        ctx.font = FONT(600, 34);
        const w = ctx.measureText(person.name).width + 36;
        path(ctx, x + 34, py + 44, w, 54, 14); ctx.fillStyle = tone; ctx.fill();
        ctx.fillStyle = C.page; K.text(ctx, person.name, x + 34 + w / 2, py + 72, { align: 'center', baseline: 'middle' });
      }
      ctx.restore();
    },
  });
})();
