import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  applySpec, assertCapcutClosed, CapcutError, isStageDir, loadProject, principalEndUs, projectName, readJson, resolveMediaPath, shq, stableJson, STAGE_OF,
  writeFileAtomicSync,
} from './core.mjs';
import { principalTrack } from './polish.mjs';
import { layoutAudit } from './layouts.mjs';
import { pythonForTool } from './python.mjs';
import { captionContext, captionDisplayText, isCaptionTrack, seamPositionAt, validateCaptionCues } from './captions.mjs';
import { voiceLanguage } from './anchors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code, message) => { throw new CapcutError(`${code}: ${message}`, {code}); };
function working(projectDir) {
  const groups = loadProject(projectDir).groups;
  return groups.find(g=>g.name.startsWith('timeline:'))?.doc || groups[0].doc;
}
function generate(request) {
  const python = pythonForTool('caption_generate.py');
  return new Promise((resolve,reject) => {
    const child = spawn(python.executable,[path.join(ROOT,'tools/caption_generate.py')],{stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='';
    const timer=setTimeout(()=>child.kill('SIGTERM'),20*60*1000);
    child.stdout.on('data', data=>{stdout+=data;if(stdout.length>16*1024*1024)child.kill('SIGTERM');});
    child.stderr.on('data', data=>{stderr=(stderr+data).slice(-12000);});
    child.on('error',error=>{clearTimeout(timer);reject(error);});
    child.stdin.on('error',()=>{});
    child.on('close',code=>{
      clearTimeout(timer);
      if(code!==0)return reject(new CapcutError(`CAPTION_GENERATION: ${stderr || `worker exited ${code}`}`,{code:'CAPTION_GENERATION'}));
      try {resolve(JSON.parse(stdout));}catch {reject(new CapcutError('CAPTION_GENERATION: worker returned invalid JSON',{code:'CAPTION_GENERATION'}));}
    });
    child.stdin.end(JSON.stringify(request));
  });
}

const us = seconds => Math.round(seconds * 1e6);
const mark = text => digest(text).slice(0, 12);

/** The caption clips of a timeline in the order of time: seconds and percent, as in a cue. */
function captionClips(doc) {
  const texts = new Map((doc.materials.texts || []).map(m => [m.id, m]));
  return doc.tracks.filter(t => isCaptionTrack(doc, t)).flatMap(({ name, segments }) => segments.map(s => {
    const { start, duration } = s.target_timerange;
    let text = '';
    try { text = JSON.parse(texts.get(s.material_id)?.content || '{}').text || ''; } catch { /* no text of ours */ }
    return { clip: s.id, track: name, start: start / 1e6, end: (start + duration) / 1e6,
      position: Math.round((50 + 50 * (s.clip?.transform?.y ?? 0)) * 1e4) / 1e4, text, mark: mark(text) };
  })).sort((a, b) => a.start - b.start);
}

/** Less than a frame apart: nobody sees a gap. */
const touch = (a, b) => Math.abs(a - b) < 1 / 30;

/**
 * The words that this command wrote, each with the caption that it is on the timeline of now (`now`), and the captions
 * there that are none of them (`free`). A word goes by its clip. Written again or taken back since, the clips are others:
 * then it goes by its text, but only when that text is there once. Else nobody can say which one it is, and `perhaps` has
 * them all.
 */
function findWords(clips, written) {
  const words = written.map(w => ({ ...w, now: clips.find(c => c.clip === w.clip) }));
  const others = clips.filter(c => !words.some(w => w.now === c)), lost = words.filter(w => !w.now);
  for (const word of lost) {
    const here = others.filter(c => c.mark === word.text);
    if (here.length === 1 && lost.filter(w => w.text === word.text).length === 1) word.now = here[0]; else word.perhaps = here;
  }
  const free = new Set(clips.filter(c => !words.some(w => w.now === c)));
  // A word that somebody split lies in more than one clip: its own is shorter now, and the rest touches it.
  const restOf = ({ start, end, now }) => now && now.end - now.start < end - start - .001 && [...free].find(c => c.mark === now.mark
    && (touch(c.start, now.end) || touch(c.end, now.start)));
  for (const word of words) for (let rest; (rest = restOf(word)); free.delete(rest)) {
    word.now = { ...word.now, start: Math.min(word.now.start, rest.start), end: Math.max(word.now.end, rest.end) };
  }
  return { words, free: [...free] };
}

/**
 * The cues of the file that this command saved, on the timeline of now. The file has the words. The time and the place come
 * from the clip that each word went to (`written`): `ripple`, `captions --reposition` or a person in CapCut may have moved it
 * since. A time or a place that is changed in the file counts too, and so does a word that is changed or added in CapCut.
 * With no cue in the file, all words come from the timeline.
 */
function onTimeline(doc, { cues, written }, language) {
  const refuse = (code, message) => { throw new CapcutError(`${code}: ${message}`, { code, exitCode: 2 }); };
  const clips = captionClips(doc), list = cues.length ? written.clips : [];
  if (!clips.length) refuse('CAPTION_CLIP_GONE', 'there is no caption on the timeline any more. Write them again from the sound: run `captions` without --cues.');
  if (!Array.isArray(list) || (cues.length && !list.length) || !list.every(w => typeof w?.text === 'string' && [w.start, w.end, w.position].every(Number.isFinite))) {
    refuse('CAPTION_INPUT', '"written" in the file is damaged, so nobody can say which caption is which word. Nothing was written. Make the list '
      + '"cues" empty ([]) and run this again: then the file has every word that is on the timeline now, and you can correct it there.');
  }
  const { words, free } = findWords(clips, list), markOf = cue => mark(captionDisplayText(String(cue.text ?? '').trim(), language));
  // A time moves and stretches with the clip that it lies in.
  const at = (time, { start, end, now }) => Math.max(0, us(time < start ? now.start - start + time : time > end ? now.end - end + time
    : now.start + (time - start) * (now.end - now.start) / (end - start))) / 1e6;
  const gone = [];
  const moved = cues.flatMap(cue => {
    if (!Number.isFinite(cue?.start) || !Number.isFinite(cue.end) || cue.end <= cue.start) return [cue];   // the check of the cues says what is wrong with it
    // Two words that are one in the file start in the first clip and end in the second.
    const first = words.find(w => w.end > cue.start) || words.at(-1), last = words.findLast(w => w.start < cue.end) || words[0];
    const samePlace = (cue.position ?? first.position) === first.position, sameText = markOf(cue) === first.text;
    if (first.now && last.now) {
      return [{ ...cue, words: undefined, start: at(cue.start, first), end: at(cue.end, last),
        text: sameText && first.now.mark !== first.text ? first.now.text : cue.text, position: samePlace ? first.now.position : cue.position }];
    }
    // Nothing is changed on it, and the timeline has more than one caption with this text: they all stay as they are.
    const asWritten = samePlace && sameText && cue.start === first.start && cue.end === first.end;
    if (!asWritten || !first.perhaps?.length) gone.push(cue);
    return [];
  });
  if (gone.length) {
    const names = gone.slice(0, 100).map(c => `"${c.text}" (${c.id}, ${c.start} s)`).join(', ');
    refuse('CAPTION_CLIP_GONE', `${gone.length} of ${cues.length} words of the file cannot be found for sure on the timeline: ${names}${
      gone.length > 100 ? ` and ${gone.length - 100} more` : ''}. Nothing was written. Delete them from "cues" in the file, then run this again. `
      + 'Did you go back to an older version? Then that run puts the words of the timeline into the file, and you can correct them there.');
  }
  // On the tracks of the words. With no word in the file, on every caption track.
  const tracks = new Set(words.flatMap(w => w.now?.track ?? [])), added = free.filter(c => !tracks.size || tracks.has(c.track));
  const other = added.filter(clip => { try { validateCaptionCues([{ ...clip, id: 1 }], Infinity); return false; } catch { return true; } });
  if (other.length) {
    refuse('CAPTION_CLIP_OTHER', `on the caption track of the timeline, but not from the file: ${other.map(c => `"${c.text}" at ${c.start} s`).join(', ')}. `
      + 'Nothing was written. A caption there has one or two words, 5 to 85 percent from the bottom. In CapCut, move such a text to a text track '
      + 'of its own: there it stays as it is. Then run this again.');
  }
  return [...moved, ...added.map(({ start, end, position, text }) => ({ id: `from-capcut-${start}`, start, end, text, position }))].sort((a, b) => a?.start - b?.start);
}

export async function runCaptions(projectDir,args,options={}) {
  const doc = working(projectDir), before = digest(doc);
  // The wait for an export can take minutes, and an edit made meanwhile moves the timing: then start again from it.
  const settled = () => { assertCapcutClosed({forceRunning:options.forceRunning,probe:options.processProbe,project:projectDir}); return digest(working(projectDir))===before; };
  let bundle;
  if(args.cues){
    if(args.script || args.track) fail('CAPTION_INPUT','--cues uses timeline timestamps directly; do not combine it with --script or --track.');
    const value=readJson(path.resolve(args.cues));
    bundle=Array.isArray(value)?{version:1,cues:value}:(value.bundle || value);
    if(!bundle || (bundle.version!=null && bundle.version!==1))fail('CAPTION_INPUT','Unsupported cue bundle version.');
    if(bundle.written?.clips!==undefined && Array.isArray(bundle.cues)){
      if(!options.dryRun && !settled())return runCaptions(projectDir,args,options);
      bundle={...bundle,cues:onTimeline(doc,bundle,args.lang||bundle.language||'ar')};
    }
  }else{
    // Refuse before paying for ASR. Every caption layer counts (an SRT or CapCut's own too).
    const existing=doc.tracks.filter(t=>isCaptionTrack(doc,t));
    if(existing.length && !args.replace)fail('CAPTION_CONFLICT',`Caption layers already exist: ${existing.map(t=>t.name||'(unnamed)').join(', ')}. `
      +'Keep them, or run `capcutctl captions --replace` to swap them for new captions (hand corrections on them are lost).');
    let trackIndex;
    if(args.track!=null){
      const matches=doc.tracks.map((t,i)=>({t,i})).filter(({t,i})=>t.name===String(args.track)||String(i)===String(args.track));
      if(matches.length!==1 || !['video','audio'].includes(matches[0].t.type))fail('CAPTION_TRACK','Select one narration video/audio track.');
      trackIndex=matches[0].i;
    }else trackIndex=principalTrack(doc).index;
    const duration=principalEndUs(doc,projectDir)/1e6;
    if(!(duration>0))fail('CAPTION_EMPTY','No edited content.');
    const script=args.script?fs.readFileSync(path.resolve(args.script),'utf8'):'';
    let scenes=[];
    try {scenes=layoutAudit(doc,doc.tracks[trackIndex].type==='video'?trackIndex:null);}
    catch(error){if(doc.tracks[trackIndex].type==='video')throw error;}
    const faces=captionContext(doc,projectDir);
    scenes=scenes.map(s=>({...s,seam:seamPositionAt(doc,s.at,faces)??67}));
    // A single untouched imported master can already contain a split-screen edit.
    // In that case look at its pixels, with the shot detector and Apple Vision.
    const segments=doc.tracks[trackIndex].segments;
    const s=segments.length===1?segments[0]:null;
    const otherPicture=doc.tracks.some((t,i)=>i!==trackIndex && ['video','sticker'].includes(t.type) && t.segments?.length);
    const identity=s && s.target_timerange.start===0 && s.source_timerange?.start===0
      && s.source_timerange.duration===s.target_timerange.duration && !s.reverse
      && !s.clip?.rotation && (s.clip?.scale?.x??1)===1 && (s.clip?.scale?.y??1)===1
      && !(s.clip?.transform?.x||s.clip?.transform?.y) && !s.extra_material_refs?.some(id=>(doc.materials.common_mask||[]).some(m=>m.id===id));
    const material=identity&&!otherPicture?(doc.materials.videos||[]).find(m=>m.id===s.material_id):null;
    const visualSource=material?.width===doc.canvas_config.width && material?.height===doc.canvas_config.height
      ?resolveMediaPath(material.path,projectDir):null;
    if(options.dryRun)return {dryRun:true,planOnly:true,project:projectDir,track:trackIndex,duration,
      scenes,steps:['mix the edited narration only','speech to text','one word per caption, and a typo pass','write editable text clips'],
      warning:'No ASR or model calls were run; use --cues with --dry-run to validate a prepared caption transaction.'};
    if(!settled())return runCaptions(projectDir,args,options);
    bundle=await generate({projectDir,document:doc,trackIndex,duration,scenes,script,visualSource,language:args.lang||voiceLanguage(doc,projectDir)});
    // ASR can take time. Never apply stale timing to a project edited in the meantime.
    if(digest(working(projectDir))!==before)fail('CAPTION_PROJECT_CHANGED','Project changed during transcription; no caption layers were written.');
  }
  const {cues,transcript,written,...record}=bundle, warnings=Array.isArray(bundle.warnings)?bundle.warnings:[];
  const name=args.name||written?.name||'suheil', language=args.lang||bundle.language||voiceLanguage(doc,projectDir);
  const result=applySpec(projectDir,{version:1,name:'captions',operations:[{
    op:'captions',name,cues,language,...(args.replace?{replace:true}:{}),
  }]},options);
  // Each word with its times goes to a file, not to the terminal: a one-minute edit has 100 KB of them. The file belongs to
  // the project in CapCut, also while a staged copy is edited: the path that somebody gets here is still right after the commit.
  const home=isStageDir(projectDir)?readJson(path.join(projectDir,STAGE_OF)).live:null, live=home&&fs.existsSync(home)?home:projectDir;
  const file=path.join(live,'.capcutctl','captions.json');
  if(result.committed){
    const clips=captionClips(working(projectDir)).filter(c=>c.track===`captions:${name}`);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    writeFileAtomicSync(file,stableJson({...bundle,warnings:undefined,language,
      cues:cues.map((cue,i)=>({...cue,start:clips[i].start,end:clips[i].end,position:clips[i].position})),
      written:{name,clips:clips.map(({clip,start,end,position,mark:text})=>({clip,start,end,position,text}))}}));
  }
  return {...result,...(warnings.length?{warnings}:{}),bundle:record,captions:{count:cues.length,text:cues.map(cue=>cue.text).join(' '),
    ...(result.committed?{file,toCorrectAWord:`change its "text" under "cues" in that file, then: capcutctl captions --replace --cues ${shq(file)} --project ${shq(projectName(live))}`}:{})}};
}
