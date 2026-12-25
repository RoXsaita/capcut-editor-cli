import fs from 'node:fs';
import { CapcutError, allSegments, contentEndUs } from './core.mjs';
import { pictureChanges, planPolish, cutPoints, seamVariety, principalTrack, coldOpen } from './polish.mjs';
import { renderTimeline } from './timeline.mjs';
import { musicPrompt, musicCachePaths } from './music.mjs';
import { scoreCrispness, crispnessLine } from './crispness.mjs';
import { lintProjectBroll } from './broll-lint.mjs';
import { isMusicSegment } from './loudness.mjs';

const S = us => (us || 0) / 1e6;
const r2 = n => Math.round(n * 100) / 100;

function transitionTimes(doc) {
  const ids = new Set((doc.materials?.transitions || []).map(m => m.id));
  const out = [];
  for (const track of doc.tracks || []) {
    if (track.type !== 'video') continue;
    for (const s of track.segments || []) {
      if (!(s.extra_material_refs || []).some(id => ids.has(id))) continue;
      out.push({
        t: r2(S(s.target_timerange.start + s.target_timerange.duration)),
        atClip: r2(S(s.target_timerange.start)),
      });
    }
  }
  return out;
}

function musicState(doc, projectDir) {
  const audios = new Map((doc.materials?.audios || []).map(m => [m.id, m]));
  const seg = allSegments(doc).find(({ track, segment }) => track.type === 'audio' && segment.volume !== 0
    && isMusicSegment(track, segment, audios.get(segment.material_id)))?.segment;
  const cache = projectDir ? musicCachePaths(projectDir) : null;
  return {
    present: Boolean(seg),
    volume: seg?.volume ?? null,
    cached: Boolean(cache && fs.existsSync(cache.file)),
    file: audios.get(seg?.material_id)?.path || null,
  };
}

function volumeOutliers(doc) {
  const videos = new Map((doc.materials?.videos || []).map(m => [m.id, m]));
  const out = [];
  for (const track of doc.tracks || []) {
    if (track.type !== 'video' || track.flag === 0) continue;
    for (const s of track.segments || []) {
      const desc = s.desc || '';
      if (desc.startsWith('layout:')) continue;
      const m = videos.get(s.material_id);
      const isBroll = desc.startsWith('broll:') || /Screen_Recording|screen\.mp4|gameplay/i.test(m?.path || '');
      if (!isBroll) continue;
      const vol = s.volume ?? 1;
      if (vol >= 0.9) out.push({ at: r2(S(s.target_timerange.start)), volume: vol, desc });
    }
  }
  return out;
}

function countFaceZooms(doc) {
  let n = 0;
  try {
    const { track } = principalTrack(doc);
    for (const s of track.segments || []) {
      if ((s.clip?.alpha ?? 1) <= 0) continue;
      const k = (s.common_keyframes || []).find(x => x.property_type === 'KFTypeScaleX');
      if (new Set((k?.keyframe_list || []).map(p => p.values?.[0])).size >= 2) n++;
    }
  } catch { /* no principal */ }
  return n;
}

/**
 * The opening proof is a safety gate for finalization. A plain `cut --keep` remains a
 * review/build stage; only finish/polish writes call the assertion below.
 */
export function firstPictureProof(doc, { seconds = 5, projectDir = null } = {}) {
  const miss = coldOpen(doc, { seconds, projectDir });
  return miss
    ? { ok: false, code: 'FIRST_PICTURE_NOT_PROOF', ...miss }
    : { ok: true, code: 'FIRST_PICTURE_PROOF' };
}

export function assertFirstPictureProof(doc, options = {}) {
  const proof = firstPictureProof(doc, options);
  if (!proof.ok) {
    throw new CapcutError(
      'Refusing finalization: the first picture is full-face without proof B-roll. '
      + 'Add or anchor B-roll over the opening, then run finish/polish again.',
      { code: proof.code, exitCode: 2, details: proof }
    );
  }
  return proof;
}

/**
 * Read-only scorecard for the finish pass. Does not write.
 */
export function finishScorecard(doc, { projectDir = null, width = 64 } = {}) {
  const duration = S(contentEndUs(doc, projectDir));
  const allCuts = cutPoints(doc, { projectDir }).filter(cut => cut.t < duration);
  const picture = pictureChanges(doc, { projectDir }).filter(hit => hit.t < duration);
  const trans = transitionTimes(doc).filter(hit => hit.atClip < duration);
  const nearPicture = t => picture.some(p => Math.abs(p.t - t) < 0.12);
  // transition is stored on the clip BEFORE the cut, so t is the cut time ≈ clip end
  const sameScreenTransitions = trans.filter(t => !nearPicture(t.t));
  const sameScreenCuts = allCuts.filter(c => !nearPicture(c.t));
  const motivated = planPolish(doc, { motivated: true, projectDir });
  const unmotivated = planPolish(doc, { motivated: false, projectDir });
  const logos = (doc.tracks || []).flatMap(t => (t.segments || [])
    .filter(s => (s.desc || '').startsWith('sig:logo'))
    .map(s => ({ at: r2(S(s.target_timerange.start)), desc: s.desc })));
  const endcard = (doc.tracks || []).flatMap(t => (t.segments || [])
    // the endcard CARD, not its paired cue: `sig:sfx:endcard` also contains "endcard",
    // and a substring match counted one endcard as two.
    .filter(s => (s.desc || '') === 'sig:endcard'
              || (t.name === 'sig-endcard' && !(s.desc || '').startsWith('sig:sfx')))
    .map(s => ({ at: r2(S(s.target_timerange.start)), desc: s.desc || t.name })));
  const timeline = renderTimeline(doc, { width });
  const proof = firstPictureProof(doc, { projectDir });
  return {
    duration: r2(duration),
    timeline: timeline.text,
    cuts: allCuts.length,
    pictureChanges: picture,
    transitions: trans.length,
    sameScreenCuts: sameScreenCuts.map(c => r2(c.t)),
    sameScreenTransitions: sameScreenTransitions.map(t => r2(t.t)),
    motivatedSeams: motivated.length,
    unmotivatedSeams: unmotivated.length,
    variety: seamVariety(motivated),
    polishPlan: motivated.map(c => ({ t: c.t, pair: c.pair, transition: c.transition, sfx: c.sfx })),
    music: musicState(doc, projectDir),
    musicPrompt: musicPrompt(doc, { projectDir, duration, hits: picture }),
    logos,
    endcard,
    faceZooms: countFaceZooms(doc),
    validationScope: 'Structural/edit-plan diagnostics only. Check picture and sound in CapCut before delivery.',
    brollHot: volumeOutliers(doc),
    coldOpen: coldOpen(doc, { projectDir }),
    firstPictureProof: proof,
    crispness: scoreCrispness(doc, { projectDir }),
    brollLint: lintProjectBroll(doc, { projectDir }),
    laws: [
      'Transition only on a picture change (B-roll shot or layout class), never on an A-roll splice over the same screen.',
      'Do not recut speech to a beat. Generate and offset the bed so beats land on picture changes.',
      'Music sits under the voice (profile sound.musicVolume), fades in, and is out before the CTA.',
      'Captions show every spoken word (capcutctl captions). A keyword super (1-3 words) is emphasis on top, never the sentence.',
      'The first picture is proof. A 5s+ full-face open with nothing on screen is a miss.',
    ],
  };
}

export function finishText(score) {
  const lines = [
    score.timeline,
    '',
    `cuts ${score.cuts}  picture-changes ${score.pictureChanges.length}  transitions ${score.transitions}  same-screen-cuts ${score.sameScreenCuts.length}`,
    `motivated polish would write ${score.motivatedSeams} seams (all-cuts would write ${score.unmotivatedSeams})`,
    `logos ${score.logos.length}  endcard ${score.endcard.length}  face-zooms ${score.faceZooms}  music ${score.music.present ? 'yes' : 'no'}`,
  ];
  if (score.sameScreenTransitions.length) {
    lines.push(`same-screen transitions (remove these): ${score.sameScreenTransitions.join(', ')}`);
  }
  if (score.sameScreenCuts.length) {
    lines.push(`same-screen cuts (do not decorate): ${score.sameScreenCuts.join(', ')}`);
  }
  if (score.brollHot.length) {
    lines.push(`B-roll at full volume: ${score.brollHot.map(b => `${b.at}s`).join(', ')}`);
  }
  const upscale = crispnessLine(score.crispness);
  if (upscale) lines.push(upscale);
  if (score.crispness?.warnings?.length) {
    lines.push(`crispness WARN >${score.crispness.warnAbove}×: `
      + score.crispness.warnings.map(w => `${w.id} ${w.factor}×@${w.at}s`).join(', '));
  }
  if (score.brollLint?.skipped?.length) {
    lines.push(`b-roll lint skipped: ${score.brollLint.skipped.map(s => `${s.code} (${s.reason})`).join(', ')}`);
  }
  if (score.brollLint?.findings?.length) {
    lines.push(`b-roll lint: ${score.brollLint.findings.length} finding(s)`);
    for (const finding of score.brollLint.findings) lines.push(`  ${finding.code}: ${finding.message}`);
  }
  if (score.coldOpen) {
    lines.push(`cold-open: first ${score.coldOpen.seconds}s are ${score.coldOpen.layout} with no screen — hook on the payoff`);
  }
  if (score.firstPictureProof && !score.firstPictureProof.ok) {
    lines.push('first-picture: FAIL — finalization is blocked until proof B-roll covers the opening');
  }
  if (score.musicPrepared) {
    lines.push(`music plan: ${score.musicPrepared.needsBrief ? 'brief required' : score.musicPrepared.wouldGenerate ? 'would generate' : 'reuse selected/cached track'}`);
    lines.push(`music file: ${score.musicPrepared.file}`);
  }
  if (score.musicPrepared?.mode !== 'local') lines.push('', 'music prompt:', score.musicPrompt);
  return lines.join('\n');
}
