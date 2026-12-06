import { withAudioTimeout, createAudioWatchdog } from './audio-lifecycle.js';
import './style.css';
import { BasicPitch, outputToNotesPoly, noteFramesToTime } from '@spotify/basic-pitch';
import { Midi } from '@tonejs/midi';
import { createLiveSession } from './live-session.js';
import { cueLabel, DEFAULT_CUE_LABEL } from './cue-label.js';
const $=s=>document.querySelector(s);
const canvas=$('#stageCanvas'), ctx=canvas.getContext('2d');
const stageBackground=document.createElement('canvas'),stageBackgroundCtx=stageBackground.getContext('2d');
stageBackground.width=stageBackground.height=0;
const RANGE_MIN=24,RANGE_MAX=35; // C1 through B1
const whites=[24,26,28,29,31,33,35];
const all=Array.from({length:RANGE_MAX-RANGE_MIN+1},(_,i)=>RANGE_MIN+i);
const whiteSet=new Set(whites);
const black=all.filter(n=>!whiteSet.has(n));
const noteNames=['Do','Di','Re','Ri','Mi','Fa','Fis','Sol','Sis','La','Lis','Ti'];
const displayPitchName=n=>noteNames[((n%12)+12)%12];
// A TRANSPOSE cue alerts every player; it does not shift audio pitches.
const TRANSPOSE_LENGTH=.9;
// Adjacent semitones deliberately alternate hue and luminance so neighboring
// angklung parts remain easy to distinguish on stage and on a phone.
const NOTE_COLORS=['#f43f5e','#22d3ee','#854d0e','#a3e635','#8b5cf6','#f97316','#2563eb','#facc15','#17202a','#ec4899','#10b981','#f8fafc'];
const noteColor=pitch=>NOTE_COLORS[((pitch%12)+12)%12];
function colorLuminance(hex){
  const channels=[1,3,5].map(index=>parseInt(hex.slice(index,index+2),16)/255).map(value=>value<=.04045?value/12.92:Math.pow((value+.055)/1.055,2.4));
  return channels[0]*.2126+channels[1]*.7152+channels[2]*.0722;
}
const NOTE_INKS=NOTE_COLORS.map(color=>colorLuminance(color)<.34?'#fff':'#10201b');
const noteInk=pitch=>NOTE_INKS[((pitch%12)+12)%12];
const noteOutline=pitch=>noteInk(pitch)==='#fff'?'rgba(255,255,255,.62)':'rgba(11,25,21,.48)';
const KEYBOARD_PITCHES=new Map([
  ['KeyA',24],['KeyW',25],['KeyS',26],['KeyE',27],['KeyD',28],['KeyF',29],
  ['KeyT',30],['KeyG',31],['KeyY',32],['KeyH',33],['KeyU',34],['KeyJ',35],
]);
const PITCH_KEY_LABELS=new Map([...KEYBOARD_PITCHES].map(([code,pitch])=>[pitch,code.slice(3)]));
// Fold every detected octave into the single C1-B1 angklung layout.
const foldToAngklungRange=pitch=>RANGE_MIN+((pitch%12)+12)%12;
const q=new Set();
let notes=[],transposes=[],duration=0,sourceDuration=0,time=0,playing=false,lead=3,playbackSpeed=1,audioUrl=null,source=null,startedAt=0,initialTime=0,isAudio=false,lastFrame=0,lastMediaMaintenanceAt=0,lastClockPaintAt=0,noteSequence=0,groupSequence=0,currentSourceName='';
let transposeSequence=0;
const nextTransposeId=()=>`klung-transpose-${Date.now().toString(36)}-${(++transposeSequence).toString(36)}`;
let pianoMuted=false;
let backingUrl=null,backingName='',backingDuration=0,backingOffset=0,backingPlaybackRate=1,exporting=false,exportAudioDestination=null;
let sourceMediaAsset=null,backingMediaAsset=null,liveSession=null,pendingPlayTimer=null,pendingPlayPosition=0,lastLiveSyncAt=0;
let recording=false,recordingPlaying=false,recordPosition=0,recordStartedAt=0,recordedNotes=[],recordingSnapshot=null;
let recordingBackingPlayPending=false,recordingBackingPlayToken=0;
let preparingPlayback=false,playbackGeneration=0,pendingBackingLoad=null;
const mediaPlayRequests=new WeakMap(),audioWatchdog=createAudioWatchdog();
const playbackMedia=()=>[$('#audio'),$('#backingAudio')];
const pressedKeyboard=new Map();
const touchPianoPointers=new Map();
let mobileRecordingMode=false,mobileRecordOwnsFullscreen=false;
// Keep the actual interactive keys and recording HUD, but port them outside #app.
const mobileRecordScreen=$('#mobileRecordScreen');
const mobilePiano=$('#piano'),mobileRecordHud=$('#recordHud');
const mobilePianoHome={parent:mobilePiano.parentNode,next:mobilePiano.nextSibling};
const mobileHudHome={parent:mobileRecordHud.parentNode,next:mobileRecordHud.nextSibling};
function updateMobileRecordViewport(){
  if(!mobileRecordingMode)return;
  const viewport=window.visualViewport;
  const width=viewport?.width||window.innerWidth,height=viewport?.height||window.innerHeight;
  const left=viewport?.offsetLeft||0,top=viewport?.offsetTop||0;
  for(const [key,value] of [['width',width],['height',height],['left',left],['top',top]])
    mobileRecordScreen.style.setProperty(`--record-viewport-${key}`,`${Math.round(value*100)/100}px`);
}
window.addEventListener('resize',updateMobileRecordViewport);
window.addEventListener('orientationchange',()=>requestAnimationFrame(updateMobileRecordViewport));
window.visualViewport?.addEventListener('resize',updateMobileRecordViewport);
window.visualViewport?.addEventListener('scroll',updateMobileRecordViewport);
const nextNoteId=()=>`klung-note-${Date.now().toString(36)}-${(++noteSequence).toString(36)}`;
const nextGroupId=()=>`klung-group-${Date.now().toString(36)}-${(++groupSequence).toString(36)}`;
function ensureNoteIds(list=notes){for(const note of list)if(!note.id)note.id=nextNoteId();return list}
const keyEls=new Map();
whites.forEach((m,i)=>{const e=document.createElement('div');e.className='key';e.dataset.pitch=String(m);e.textContent=displayPitchName(m);e.style.setProperty('--note-color',noteColor(m));$('#piano').append(e);keyEls.set(m,e)});
black.forEach(m=>{const after=whites.findIndex(w=>w>m);const el=document.createElement('div');el.className='key black';el.dataset.pitch=String(m);el.textContent=displayPitchName(m);el.style.left=`${after/whites.length*100}%`;el.style.setProperty('--note-color',noteColor(m));$('#piano').append(el);keyEls.set(m,el)});
function setPianoKeyboardLabels(enabled){for(const [pitch,element] of keyEls)element.textContent=enabled?PITCH_KEY_LABELS.get(pitch):displayPitchName(pitch);$('#piano').classList.toggle('computer-keys',enabled)}
// C1-B1 are layout labels; synth playback uses the brighter C4-B4 register.
const freq=n=>440*Math.pow(2,((n+36)-69)/12);
// This game follows a single melody. Only model-backed attacks are accepted;
// inferred onsets and energy-only notes are deliberately disabled below.
const detection={onsetThreshold:.35,frameThreshold:.28,minNoteFrames:5,attackWindowFrames:6,minAmplitude:.20};
function foldAndDeduplicate(detectedNotes){
  const folded=detectedNotes.map(n=>({...n,sourcePitch:n.pitch,pitch:foldToAngklungRange(n.pitch)}))
    .sort((a,b)=>a.start-b.start||b.amplitude-a.amplitude);
  const result=[];
  for(const note of folded){
    const duplicate=result.slice().reverse().find(existing=>
      existing.pitch===note.pitch&&Math.abs(existing.start-note.start)<=.09
    );
    if(!duplicate){result.push(note);continue}
    if(note.amplitude>duplicate.amplitude)duplicate.sourcePitch=note.sourcePitch;
    duplicate.amplitude=Math.max(duplicate.amplitude,note.amplitude);
    duplicate.duration=Math.max(duplicate.duration,note.duration);
  }
  return result.sort((a,b)=>a.start-b.start);
}
function extractSinglePressMelody(rawEvents,onsets,audioDuration){
  const candidates=rawEvents.map(event=>{
    const pitchIndex=event.pitchMidi-21;
    const onsetScore=Math.max(0,...[-1,0,1].map(offset=>onsets[event.startFrame+offset]?.[pitchIndex]||0));
    const durationScore=Math.min(event.durationFrames/18,1);
    return {event,onsetScore,score:onsetScore*.65+event.amplitude*.25+durationScore*.10};
  }).filter(candidate=>candidate.onsetScore>=detection.onsetThreshold&&candidate.event.amplitude>=detection.minAmplitude);

  // Non-maximum suppression across every pitch: one acoustic attack becomes
  // exactly one event, while a later repeated press remains independent.
  const attackCenters=[];
  for(const candidate of [...candidates].sort((a,b)=>b.score-a.score)){
    if(attackCenters.every(center=>Math.abs(center.event.startFrame-candidate.event.startFrame)>detection.attackWindowFrames)){
      attackCenters.push(candidate);
    }
  }
  const orderedCenters=attackCenters.sort((a,b)=>a.event.startFrame-b.event.startFrame);
  const pitchSupport=Array(12).fill(0);
  let previousPitchClass=null;
  const winners=orderedCenters.map(center=>{
    const nearby=candidates.filter(candidate=>Math.abs(candidate.event.startFrame-center.event.startFrame)<=detection.attackWindowFrames);
    const byPitchClass=new Map();
    for(const candidate of nearby){
      const pitchClass=((candidate.event.pitchMidi%12)+12)%12;
      if(!byPitchClass.has(pitchClass)||candidate.score>byPitchClass.get(pitchClass).score)byPitchClass.set(pitchClass,candidate);
    }
    const winner=[...byPitchClass.entries()].reduce((best,[pitchClass,candidate])=>{
      const distance=previousPitchClass===null?0:Math.min(Math.abs(pitchClass-previousPitchClass),12-Math.abs(pitchClass-previousPitchClass));
      const supportBonus=Math.min(pitchSupport[pitchClass],3)*.025;
      const continuityBonus=previousPitchClass===null?0:(6-distance)*.005;
      const adjustedScore=candidate.score+supportBonus+continuityBonus;
      return !best||adjustedScore>best.adjustedScore?{candidate,pitchClass,adjustedScore}:best;
    },null);
    pitchSupport[winner.pitchClass]++;
    previousPitchClass=winner.pitchClass;
    return winner.candidate;
  });
  const timed=noteFramesToTime(winners.map(winner=>winner.event));
  const folded=timed.map((n,index)=>({
    pitch:foldToAngklungRange(n.pitchMidi),
    sourcePitch:n.pitchMidi,
    start:Math.max(0,n.startTimeSeconds),
    duration:Math.max(.08,Math.min(n.durationSeconds,Math.max(.08,audioDuration-n.startTimeSeconds))),
    amplitude:n.amplitude,
    confidence:winners[index].score,
  })).sort((a,b)=>a.start-b.start);

  // Reject pitch classes that appear for the first time only in the model's
  // final edge window. These are commonly padding/decay artifacts.
  const tailStart=Math.max(audioDuration*.85,audioDuration-2);
  const established=new Set(folded.filter(note=>note.start<tailStart).map(note=>note.pitch%12));
  return folded.filter(note=>note.start<tailStart||established.has(note.pitch%12));
}
let audioContext;
function context(){
  if(!audioContext){
    audioContext=new (window.AudioContext||window.webkitAudioContext)();
    audioContext.addEventListener('statechange',()=>console.info('[Klung audio] context:',audioContext.state));
  }
  return audioContext;
}
let mediaGraph=null;
function ensureMediaGraph(){
  if(mediaGraph)return mediaGraph;
  const audio=context(),primarySource=audio.createMediaElementSource($('#audio')),backingSource=audio.createMediaElementSource($('#backingAudio'));
  const primaryGain=audio.createGain(),backingGain=audio.createGain();
  primarySource.connect(primaryGain).connect(audio.destination);backingSource.connect(backingGain).connect(audio.destination);
  mediaGraph={primaryGain,backingGain};updateMediaGains();return mediaGraph;
}
function updateMediaGains(){
  if(!mediaGraph)return;const volume=Number($('#volume').value);
  mediaGraph.primaryGain.gain.value=!preparingPlayback&&isAudio&&!pianoMuted?volume:0;
  mediaGraph.backingGain.gain.value=!preparingPlayback&&backingUrl?volume:0;
}
async function resampleForBasicPitch(buffer){
  const targetRate=22050;
  if(buffer.sampleRate===targetRate)return buffer;
  const OfflineContext=window.OfflineAudioContext||window.webkitOfflineAudioContext;
  if(!OfflineContext)throw new Error('Audio resampling is not supported by this browser. Try the latest Chrome or Edge.');
  const output=new OfflineContext(1,Math.ceil(buffer.duration*targetRate),targetRate);
  const source=output.createBufferSource();
  source.buffer=buffer;
  source.connect(output.destination);
  source.start(0);
  return output.startRendering();
}
function beep(n,when=0,d=.21){if(pianoMuted)return;const a=context(),osc=a.createOscillator(),gain=a.createGain();osc.type='sine';osc.frequency.value=freq(n);gain.gain.setValueAtTime(0.0001,a.currentTime+when);gain.gain.exponentialRampToValueAtTime(.12*Number($('#volume').value)+.001,a.currentTime+when+.02);gain.gain.exponentialRampToValueAtTime(.0001,a.currentTime+when+Math.max(.12,d));osc.connect(gain);gain.connect(a.destination);if(exportAudioDestination)gain.connect(exportAudioDestination);osc.onended=()=>{osc.disconnect();gain.disconnect()};osc.start(a.currentTime+when);osc.stop(a.currentTime+when+Math.max(.13,d)+.03)}
function startKeyboardVoice(pitch){
  if(pianoMuted)return null;
  const audio=context(),oscillator=audio.createOscillator(),gain=audio.createGain(),now=audio.currentTime;
  oscillator.type='sine';oscillator.frequency.value=freq(pitch);gain.gain.setValueAtTime(.0001,now);gain.gain.exponentialRampToValueAtTime(.14*Number($('#volume').value)+.001,now+.018);
  oscillator.connect(gain).connect(audio.destination);oscillator.onended=()=>{oscillator.disconnect();gain.disconnect()};oscillator.start(now);return {oscillator,gain,stopped:false};
}
function stopKeyboardVoice(voice){
  if(!voice||voice.stopped)return;voice.stopped=true;const audio=context(),now=audio.currentTime;
  voice.gain.gain.cancelScheduledValues(now);voice.gain.gain.setValueAtTime(Math.max(.0001,voice.gain.gain.value),now);voice.gain.gain.exponentialRampToValueAtTime(.0001,now+.08);
  voice.oscillator.stop(now+.1);
}
function syncMuteButton(){
  const button=$('#muteSong');button.disabled=!notes.length;button.classList.toggle('active',pianoMuted);button.setAttribute('aria-pressed',String(pianoMuted));$('#muteSongLabel').textContent=pianoMuted?'Piano off':'Piano on';$('#audio').muted=pianoMuted;$('#backingAudio').muted=false;updateMediaGains();
}
function setPianoMuted(muted){pianoMuted=Boolean(muted);syncMuteButton();rebuildPlayedQueue(time)}
async function assetFromFile(file){return {name:file.name,type:file.type||'application/octet-stream',bytes:await file.arrayBuffer()}}
function assetToDataUrl(asset){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error||new Error('Could not package media.'));reader.readAsDataURL(new Blob([asset.bytes],{type:asset.type}))})}
async function assetFromPayload(payload){if(!payload?.dataUrl)return null;const response=await fetch(payload.dataUrl);return {name:String(payload.name||'media'),type:String(payload.type||response.headers.get('content-type')||'application/octet-stream'),bytes:await response.arrayBuffer()}}
function clearSourceMedia(){
  const media=$('#audio');cancelMediaPlay(media);media.removeAttribute('src');media.load();if(audioUrl)URL.revokeObjectURL(audioUrl);audioUrl=null;sourceMediaAsset=null;isAudio=false;updateMediaGains();
}
function attachSourceAsset(asset){
  if(audioUrl)URL.revokeObjectURL(audioUrl);sourceMediaAsset=asset;audioUrl=URL.createObjectURL(new Blob([asset.bytes],{type:asset.type}));$('#audio').src=audioUrl;$('#audio').volume=mediaGraph?1:Number($('#volume').value);$('#audio').preservesPitch=true;isAudio=true;
}
function noteTimelineEnd(list=notes){return list.length?Math.max(...list.map(note=>note.start+note.duration)):0}
function transposeTimelineEnd(list=transposes){return list.length?Math.max(...list.map(cue=>cue.start+TRANSPOSE_LENGTH)):0}
function backingTimelineDuration(){return backingUrl?backingDuration/Math.max(.01,backingPlaybackRate):0}
function recalculateDuration(){const editing=typeof editorRoot!=='undefined'&&!editorRoot.hidden,activeNotes=editing?editorNotes:notes,activeTransposes=editing?editorTransposes:transposes;duration=Math.max(.1,sourceDuration,noteTimelineEnd(activeNotes),transposeTimelineEnd(activeTransposes),backingUrl?backingOffset+backingTimelineDuration():0);$('#duration').textContent='/ '+format(duration)}
function setBackingTimelineLength(length,persist=false){
  if(!backingUrl||!backingDuration)return;const target=clamp(Number(length)||backingDuration,backingDuration/4,backingDuration/.25);backingPlaybackRate=Math.round(backingDuration/target*1000)/1000;$('#backingAudio').playbackRate=backingPlaybackRate*playbackSpeed;updateBackingControls();recalculateDuration();syncTimelineMedia(time,playing);if(persist)persistProject();
}
function updateBackingControls(){
  const lengthInput=$('#backingLength');$('#backingName').textContent=backingUrl?backingName:'NO BACKSOUND';$('#backingName').title=backingUrl?`${backingName} · ${backingPlaybackRate.toFixed(2)}× speed`:'';$('#recordBackingLabel').textContent=backingUrl?backingName.slice(0,28):'Upload backsound';$('#mobileRecordBackingName').textContent=backingUrl?backingName:'NO BACKSOUND';$('#mobileRecordBackingName').title=backingUrl?backingName:'';$('#backingOffset').value=backingOffset.toFixed(2);lengthInput.value=backingUrl?backingTimelineDuration().toFixed(2):'0';lengthInput.min=backingUrl?(backingDuration/4).toFixed(2):'.25';lengthInput.max=backingUrl?(backingDuration*4).toFixed(2):'';for(const id of ['backingRemove','backingNudgeBack','backingNudgeForward','backingLength','backingResetSize'])$('#'+id).disabled=!backingUrl;syncMuteButton();
}
function clearBackingTrack(recalculate=true){
  const media=$('#backingAudio');cancelBackingLoad();cancelMediaPlay(media);media.removeAttribute('src');media.load();if(backingUrl)URL.revokeObjectURL(backingUrl);
  backingUrl=null;backingName='';backingDuration=0;backingOffset=0;backingPlaybackRate=1;backingMediaAsset=null;updateBackingControls();updateMediaGains();if(recalculate)recalculateDuration();
}
function setMediaPosition(media,timeline,offset=0,timelineRate=1,forcePosition=true){
  if(!media.src)return false;const mediaTime=(timeline-offset)*timelineRate;media.playbackRate=timelineRate*playbackSpeed;
  if(mediaTime<0||!Number.isFinite(media.duration)||mediaTime>=media.duration){cancelMediaPlay(media);return false}
  const drift=Math.abs(media.currentTime-mediaTime);
  // Do not repeatedly seek a paused media element while play() is still pending.
  // In particular, Safari can delay the start of backed audio after a user gesture.
  if(forcePosition||drift>.7)media.currentTime=Math.max(0,mediaTime);return true;
}
function cancelMediaPlay(media){
  mediaPlayRequests.delete(media);media.pause();
}
function playbackFailure(error){
  console.warn('[Klung audio] playback failed',error);
  if(!playing||exporting)return;
  pause();$('#info').textContent='Audio playback stopped. Press Play to reconnect audio. '+(error?.message||'');
}
function requestMediaPlay(media){
  if(mediaPlayRequests.has(media)||!media.paused)return;
  const request={};mediaPlayRequests.set(media,request);
  let result;
  try{result=media.play()}catch(error){result=Promise.reject(error)}
  Promise.resolve(result).then(()=>{
    if(mediaPlayRequests.get(media)===request)mediaPlayRequests.delete(media);
  },error=>{
    if(mediaPlayRequests.get(media)!==request)return;
    mediaPlayRequests.delete(media);
    console.warn('[Klung audio] media play rejected',media.id,error);
    if(error?.name==='NotAllowedError')playbackFailure(error);
    else if(!exporting)$('#info').textContent='Audio interrupted; checking playback…';
  });
}
function syncTimelineMedia(timeline,shouldPlay,forcePosition=true){
  if(preparingPlayback)return;
  for(const [media,enabled,offset,rate] of [[$('#audio'),isAudio,0,1],[$('#backingAudio'),Boolean(backingUrl),backingOffset,backingPlaybackRate]]){
    if(!shouldPlay&&mediaPlayRequests.has(media))cancelMediaPlay(media);
    const pending=mediaPlayRequests.has(media);
    const ready=enabled&&(pending&&shouldPlay&&!forcePosition?true:setMediaPosition(media,timeline,offset,rate,forcePosition));
    if(shouldPlay&&ready)requestMediaPlay(media);
    else if(!media.paused||pending)cancelMediaPlay(media);
  }
}
function expectedPlaybackMedia(timeline){
  const backing=$('#backingAudio'),primary=$('#audio');
  if(backingUrl&&timeline>=backingOffset&&timeline<backingOffset+backingTimelineDuration()&&!backing.ended)return backing;
  if(isAudio&&timeline>=0&&timeline<sourceDuration&&!primary.ended)return primary;
  return null;
}
function checkAudioHealth(now){
  if(!playing||exporting)return;
  const media=expectedPlaybackMedia(time);
  const needsContext=Boolean(media)||(!isAudio&&!pianoMuted);
  if(!needsContext){audioWatchdog.reset();return}
  const healthy=context().state==='running'&&(!media||(!media.paused&&media.readyState>=2));
  const action=audioWatchdog.sample(now,media,media?media.currentTime:context().currentTime,healthy);
  if(action==='recover'){
    console.warn('[Klung audio] stalled; attempting recovery',{context:context().state,media:media?.id,time,readyState:media?.readyState});
    if(context().state!=='running')withAudioTimeout(context().resume(),1500,'Audio context recovery timed out').catch(error=>console.warn('[Klung audio]',error));
    if(media){cancelMediaPlay(media);requestMediaPlay(media)}
  }else if(action==='stop')playbackFailure(new Error('Audio did not recover.'));
}
// One media clock for recording and playback. The backing track is authoritative
// whenever it covers the timeline, including while play() is starting/buffering.
function backingTimelinePosition(timeline){
  if(!backingUrl||!backingDuration)return null;
  const backing=$('#backingAudio');
  const end=backingOffset+backingTimelineDuration();
  if(timeline<backingOffset||timeline>=end||backing.ended||backing.readyState<1||!Number.isFinite(backing.currentTime))return null;
  return backingOffset+backing.currentTime/Math.max(.01,backingPlaybackRate);
}
function mediaTimelinePosition(){
  const backingPosition=backingTimelinePosition(time);
  if(backingPosition!==null)return backingPosition;
  // When a backing track exists, the primary audio must never override its clock.
  if(backingUrl)return null;
  const primary=$('#audio');
  if(isAudio&&!primary.paused&&!primary.ended&&Number.isFinite(primary.currentTime))return primary.currentTime;
  return null;
}
function maintainTimelineMedia(timeline,now){
  // Check frequently at the start boundary so audio doesn't start up to a second
  // after the visual timeline reaches a positive backing offset.
  const nearBackingStart=backingUrl&&timeline>=backingOffset-.3&&timeline<backingOffset+.2;
  if(now-lastMediaMaintenanceAt<(nearBackingStart?50:1000))return;
  lastMediaMaintenanceAt=now;syncTimelineMedia(timeline,true,false);
}
function syncRecordingBacking(timeline,shouldPlay,forcePosition=true){
  const media=$('#backingAudio');
  if(!shouldPlay){
    const pending=recordingBackingPlayPending;
    recordingBackingPlayPending=false;
    recordingBackingPlayToken++;
    if(pending||!media.paused)media.pause();
    return;
  }
  // play() can take several frames to resolve on iOS. Repeated currentTime seeks
  // during that startup skip the beginning of the track and desync captured notes.
  if(recordingBackingPlayPending&&!forcePosition)return;
  if(recordingBackingPlayPending&&forcePosition){
    recordingBackingPlayToken++;
    media.pause();recordingBackingPlayPending=false;
  }
  const ready=Boolean(backingUrl)&&setMediaPosition(media,timeline,backingOffset,backingPlaybackRate,forcePosition);
  if(ready&&media.paused){
    const token=++recordingBackingPlayToken;
    recordingBackingPlayPending=true;
    Promise.resolve(media.play()).then(()=>{
      if(token===recordingBackingPlayToken)recordingBackingPlayPending=false;
    },error=>{
      if(token!==recordingBackingPlayToken)return;
      recordingBackingPlayPending=false;
      console.warn('Could not play recording backsound',error);
    });
  }else if(!ready&&!media.paused)media.pause();
}
function cancelBackingLoad(){
  const pending=pendingBackingLoad;
  if(pending){pendingBackingLoad=null;pending.cancel()}
}
async function attachBackingAsset(asset){
  cancelBackingLoad();
  const media=$('#backingAudio'),nextUrl=URL.createObjectURL(new Blob([asset.bytes],{type:asset.type})),previous={url:backingUrl,name:backingName,duration:backingDuration,playbackRate:backingPlaybackRate,asset:backingMediaAsset};
  cancelMediaPlay(media);
  let cleanup=()=>{},rejectLoad;
  const operation={cancel:()=>{cleanup();URL.revokeObjectURL(nextUrl);rejectLoad?.(new Error('Backsound load superseded.'))}};
  pendingBackingLoad=operation;
  try{
    const metadataReady=new Promise((resolve,reject)=>{
      rejectLoad=reject;
      const loaded=()=>{cleanup();resolve()};
      const failed=()=>{cleanup();reject(new Error('This file has no browser-decodable audio track.'))};
      cleanup=()=>{media.removeEventListener('loadedmetadata',loaded);media.removeEventListener('error',failed)};
      media.addEventListener('loadedmetadata',loaded);media.addEventListener('error',failed);
    });
    media.src=nextUrl;media.load();
    await withAudioTimeout(metadataReady,12000,'Backsound loading timed out. Try loading the audio again.');
    if(pendingBackingLoad!==operation)throw new Error('Backsound load superseded.');
    if(!Number.isFinite(media.duration)||media.duration<=0)throw new Error('Invalid backsound duration.');
    if(previous.url)URL.revokeObjectURL(previous.url);
    backingUrl=nextUrl;backingName=asset.name;backingDuration=media.duration;backingPlaybackRate=1;backingMediaAsset=asset;media.playbackRate=playbackSpeed;media.preservesPitch=true;updateBackingControls();recalculateDuration();updateMediaGains();syncTimelineMedia(time,playing);return true;
  }catch(error){
    if(pendingBackingLoad===operation){
      URL.revokeObjectURL(nextUrl);backingUrl=previous.url;backingName=previous.name;backingDuration=previous.duration;backingPlaybackRate=previous.playbackRate;backingMediaAsset=previous.asset;
      if(previous.url){media.src=previous.url;media.load();media.playbackRate=backingPlaybackRate*playbackSpeed}else{media.removeAttribute('src');media.load()}
      updateBackingControls();updateMediaGains();
    }
    throw error;
  }finally{cleanup();if(pendingBackingLoad===operation)pendingBackingLoad=null}
}
async function loadBackingFile(file){
  if(!file)return;const isMedia=/^(audio|video)\//.test(file.type)||/\.(mp3|wav|ogg|m4a|mp4|aac|webm|mov)$/i.test(file.name);if(!isMedia){$('#info').textContent='Choose an audio or video file for the backing track.';return}
  try{await attachBackingAsset(await assetFromFile(file));if(recording){syncRecordingBacking(recordElapsed(),recordingPlaying);$('#duration').textContent=`/ ${format(Math.max(0,backingOffset+backingTimelineDuration()))}`}persistProject();$('#info').textContent=recording?`Backsound ready · press Space to ${recordingPlaying?'pause':'play'}.`:`Backsound ready · ${format(backingTimelineDuration())}${notes.length?' · open Edit to align it.':' · press Record and play along.'}`}catch(error){$('#info').textContent=error.message}
}
function demo(){if(recording)return;transposes=[];disableStageQuickEdit();if(!editorRoot.hidden)closeEditor(true);clearBackingTrack(false);clearSourceMedia();const seq=[24,26,28,29,31,33,35,33,31,29,28,26,24,28,31,35,33,31,29,28,26,24],holds=[.3,.3,.3,.72,.3,.3,.82,.3,.3,.65,.3,.3,.9,.3,.3,.7,.3,.3,.62,.3,.3,.95];notes=seq.map((pitch,i)=>({pitch,start:i*.46+.65,duration:holds[i],amplitude:.8}));const lastNote=notes[notes.length-1];sourceDuration=lastNote.start+lastNote.duration+.65;duration=sourceDuration;currentSourceName='klung-demo';$('#songTitle').textContent='Nusantara Melody';$('#songSubtitle').textContent='';finishLoad('Demo ready.');}
function finishLoad(message){pause();q.clear();time=0;ensureNoteIds();recalculateDuration();$('#audio').pause();$('#empty').style.display='none';for(const id of ['play','restart','seek','saveProject','exportVideo','editNotes','hostSession'])$('#'+id).disabled=false;syncMuteButton();$('#noteCount').textContent=notes.length;$('#rangeCount').textContent=notes.filter(n=>n.pitch>=RANGE_MIN&&n.pitch<=RANGE_MAX).length;$('#duration').textContent='/ '+format(duration);$('#info').textContent=message;$('#meterBar').style.width='100%';updateClock();liveSession?.refresh();enableStageQuickEdit()}
function format(s){let t=Math.max(0,Math.floor(s||0));return `${String(Math.floor(t/60)).padStart(2,'0')}:${String(t%60).padStart(2,'0')}`}
function updateClock(){$('#clock').textContent=format(time);$('#seek').value=duration?Math.round(Math.min(1,time/duration)*1000):0}
function normalizeProjectNote(note){
  const rawPitch=Number(note.pitch);
  return {
    ...note,
    id:typeof note.id==='string'&&note.id?note.id:nextNoteId(),
    pitch:rawPitch>=RANGE_MIN&&rawPitch<=RANGE_MAX?Math.round(rawPitch):foldToAngklungRange(Math.round(rawPitch||RANGE_MIN)),
    start:Math.max(0,Number(note.start)||0),
    duration:Math.max(.08,Number(note.duration)||.08),
    amplitude:Math.max(0,Math.min(1,Number(note.amplitude)||.8)),
  };
}
async function loadProjectData(project,fallbackTitle='Saved Klung project'){
  if(!project||!Array.isArray(project.notes))throw new Error('This is not a valid Klung project file.');
  notes=project.notes.map(normalizeProjectNote).sort((a,b)=>a.start-b.start);
  transposes=Array.isArray(project.transposes)?project.transposes.filter(cue=>Number.isFinite(Number(cue?.start))).map(cue=>({id:typeof cue.id==='string'&&cue.id?cue.id:nextTransposeId(),start:roundTime(Math.max(0,Number(cue.start))),label:cueLabel(cue)})).sort((a,b)=>a.start-b.start):[];
  if(!notes.length)throw new Error('This Klung project does not contain any notes.');
  clearBackingTrack(false);clearSourceMedia();sourceDuration=Math.max(Number(project.sourceDuration??project.duration)||0,...notes.map(note=>note.start+note.duration));duration=sourceDuration;currentSourceName=String(project.sourceName||fallbackTitle);
  const settings=project.settings||{};lead=clamp(Number(settings.lead)||3,1.5,7);playbackSpeed=clamp(Number(settings.playbackSpeed)||1,.5,2);$('#lead').value=String(playbackSpeed);$('#leadText').textContent=playbackSpeed.toFixed(2)+'×';const savedVolume=clamp(Number(settings.volume??.7),0,1);$('#volume').value=String(savedVolume);$('#volText').textContent=Math.round(savedVolume*100)+'%';pianoMuted=Boolean(settings.pianoMuted);
  if(project.media?.source)attachSourceAsset(await assetFromPayload(project.media.source));else isAudio=false;
  if(project.media?.backing){await attachBackingAsset(await assetFromPayload(project.media.backing));backingOffset=roundTime(Number(settings.backingOffset??project.backing?.offset)||0);backingPlaybackRate=clamp(Number(settings.backingPlaybackRate??project.backing?.playbackRate)||1,.25,4);$('#backingAudio').playbackRate=backingPlaybackRate*playbackSpeed;updateBackingControls()}
  updateMediaGains();recalculateDuration();
  $('#songTitle').textContent=String(project.title||fallbackTitle).slice(0,48);
  $('#songSubtitle').textContent='';
  finishLoad(`Project ready · ${notes.length} notes${project.media?.source?' + song':''}${project.media?.backing?' + backsound':''}.`);
}
async function loadFile(file){if(!file)return;transposes=[];disableStageQuickEdit();if(!editorRoot.hidden)closeEditor(true);pause();clearBackingTrack(false);currentSourceName=file.name;$('#empty').style.display='none';$('#info').textContent='Loading…';$('#meterBar').style.width='3%';$('#songTitle').textContent=file.name.replace(/\.[^.]+$/,'').slice(0,48);$('#songSubtitle').textContent='';try{
clearSourceMedia();
if(/\.(json|klung)$/i.test(file.name)){
  await loadProjectData(JSON.parse(await file.text()),file.name.replace(/\.(klung\.)?json$|\.klung$/i,''));return;
}
if(/\.mid(i)?$/i.test(file.name)){
  const midi=new Midi(await file.arrayBuffer()); notes=foldAndDeduplicate(midi.tracks.flatMap(t=>t.notes.map(n=>({pitch:n.midi,start:n.time,duration:n.duration,amplitude:n.velocity}))));sourceDuration=midi.duration;duration=sourceDuration;finishLoad(`MIDI ready · ${notes.length} notes.`);return;
}
const audioExt=/\.(m4a|mp4|aac)$/i.test(file.name);
const a=context();await a.resume();
let buf;const sourceAsset=await assetFromFile(file);
try {
  // Chrome and Edge decode standard iPhone Voice Memos M4A (AAC) via Web Audio.
  // The extension alone doesn't guarantee a supported codec (e.g. ALAC).
  buf=await a.decodeAudioData(sourceAsset.bytes.slice(0));
} catch(decodeError) {
  throw new Error(audioExt
    ? 'This M4A codec could not be decoded by your browser. Open the app in the latest Chrome or Edge. iPhone Voice Memos AAC recordings are supported; ALAC or unusual codecs may require conversion to WAV.'
    : 'Your browser could not decode this audio. Try MP3, WAV, or an iPhone Voice Memos M4A (AAC) recording.');
}
if(!Number.isFinite(buf.duration)||buf.duration<=0)throw new Error('This audio file is empty or invalid');
attachSourceAsset(sourceAsset);$('#audio').muted=false;sourceDuration=buf.duration;duration=sourceDuration;
const analysisBuffer=await resampleForBasicPitch(buf);
$('#info').textContent='Loading note model…';
const config=await fetch('/model-path.json');if(!config.ok)throw new Error('AI model files missing. Run npm install in the project folder.');const {path}=await config.json();
const bp=new BasicPitch(path),frames=[],onsets=[];
await bp.evaluateModel(analysisBuffer,(f,o)=>{frames.push(...f);onsets.push(...o)},p=>{$('#meterBar').style.width=`${Math.round(5+p*90)}%`;$('#info').textContent=`Analyzing · ${Math.round(p*100)}%`});
const rawEvents=outputToNotesPoly(
  frames,onsets,detection.onsetThreshold,detection.frameThreshold,detection.minNoteFrames,
  false,null,null,false,6
);
notes=extractSinglePressMelody(rawEvents,onsets,duration);
finishLoad(`Ready · ${notes.length} notes.`);
}catch(err){console.error(err);$('#info').textContent='Could not load file: '+(err?.message||err);$('#meterBar').style.width='0%';}}
function syncPlayButtons(){const label=preparingPlayback||pendingPlayTimer?'…':playing?'Ⅱ':'▶';$('#play').textContent=label;const livePlay=$('#editorPlay');if(livePlay)livePlay.textContent=label}
function pause(broadcast=true){
  playbackGeneration++;
  if(preparingPlayback){preparingPlayback=false;for(const media of playbackMedia())cancelMediaPlay(media);updateMediaGains()}
  if(pendingPlayTimer){clearTimeout(pendingPlayTimer);pendingPlayTimer=null;time=pendingPlayPosition}
  if(playing){const mediaPosition=mediaTimelinePosition();time=Math.min(duration,mediaPosition??initialTime+(performance.now()-startedAt)/1000*playbackSpeed)}
  playing=false;audioWatchdog.reset();for(const media of playbackMedia())cancelMediaPlay(media);syncTimelineMedia(time,false);syncPlayButtons();if(broadcast)liveSession?.broadcastPause(time);
}
function startPlaybackAt(position,executeAt=Date.now()){
  pendingPlayTimer=null;const late=Math.max(0,(Date.now()-executeAt)/1000);time=clamp(position+late*playbackSpeed,0,duration);playing=true;audioWatchdog.reset();initialTime=time;startedAt=performance.now();lastLiveSyncAt=startedAt;lastMediaMaintenanceAt=startedAt;rebuildPlayedQueue(time);syncTimelineMedia(time,true,true);syncPlayButtons();$('#liveSessionModal').hidden=true;
}
async function play(){
  if(!notes.length||exporting)return;if(playing||pendingPlayTimer||preparingPlayback){pause();return}
  if(time>=duration-.05){time=0;q.clear()}
  const generation=++playbackGeneration;preparingPlayback=true;syncPlayButtons();
  try{
    ensureMediaGraph();$('#audio').volume=$('#backingAudio').volume=1;updateMediaGains();
    // Invoke resume and play synchronously inside the user's gesture. Reuse these
    // exact media elements at the scheduled start; keep the warm-up inaudible.
    const ctx=context(),warmup=[ctx.resume()];
    for(const [media,enabled] of [[$('#audio'),isAudio],[$('#backingAudio'),Boolean(backingUrl)]]){
      if(!enabled)continue;
      if(media.ended)media.currentTime=0;
      warmup.push(Promise.resolve(media.play()));
    }
    await withAudioTimeout(Promise.all(warmup),2500,'Audio preparation timed out.');
    if(generation!==playbackGeneration)return;
    if(ctx.state!=='running')throw new Error('Audio context is not running.');
  }catch(error){
    if(generation!==playbackGeneration)return;
    console.warn('[Klung audio] preparation failed',error);pause();$('#info').textContent='Audio is not ready. Press Play to try again. '+(error?.message||'');return;
  }
  if(generation!==playbackGeneration)return;
  for(const media of playbackMedia())cancelMediaPlay(media);
  preparingPlayback=false;updateMediaGains();syncTimelineMedia(time,false);
  const scheduled=liveSession?.preparePlay(time);
  if(scheduled?.blocked){syncPlayButtons();$('#info').textContent=scheduled.message;liveSession.show();return}
  if(scheduled?.executeAt){pendingPlayPosition=time;pendingPlayTimer=setTimeout(()=>{if(generation===playbackGeneration)startPlaybackAt(pendingPlayPosition,scheduled.executeAt)},Math.max(0,scheduled.executeAt-Date.now()));syncPlayButtons();$('#info').textContent='Everyone starts together in a moment…';return}
  startPlaybackAt(time);
}
function rebuildPlayedQueue(at=time){q.clear();for(const note of visibleNotes())if(note.start<at-.06)q.add(note.id)}
function seekTo(nextTime){
  if(preparingPlayback||pendingPlayTimer)pause();
  audioWatchdog.reset();time=clamp(Number(nextTime)||0,0,duration);if(playing){initialTime=time;startedAt=performance.now()}
  syncTimelineMedia(time,playing);
  rebuildPlayedQueue(time);updateClock();liveSession?.broadcastSeek(time,playing);
}
function reset(){pause();seekTo(0)}

const editorRoot=$('#liveEditor'),arrangementCanvas=$('#arrangementCanvas'),arrangementCtx=arrangementCanvas.getContext('2d'),arrangementScroller=$('.arrangement-timeline-wrap'),noteContextMenu=$('#noteContextMenu');
let editorNotes=[],editorTransposes=[],selectedTransposeId=null,selectedNoteIds=new Set(),editorDirty=false,editorDrag=null,noteHitRegions=[],noteClipboard=null,arrangementDrag=null,arrangementHitRegions=[];
let stageQuickEdit=false,arrangementZoom=1,arrangementViewportWidth=0;
let editorHistory=[],editorHistoryIndex=-1,editorInitialSignature='';
// Track two independent touch pointers so pinch-zoom doesn't edit notes accidentally.
const arrangementTouchPointers=new Map();
let arrangementPinch=null,arrangementPinchGesture=false;
function arrangementPinchCoordinates(){
  const [a,b]=[...arrangementTouchPointers.values()];
  if(!a||!b)return null;
  return {centerX:(a.x+b.x)/2,distance:Math.max(8,Math.hypot(a.x-b.x,a.y-b.y))};
}
function startArrangementPinch(){
  if(arrangementPinchGesture)return;
  // Cancel the first finger's pending note/backing edit when a second finger arrives.
  if(arrangementDrag){
    if(arrangementDrag.type==='backing'){backingOffset=arrangementDrag.originalOffset;updateBackingControls();recalculateDuration();syncTimelineMedia(time,playing)}
    else if(arrangementDrag.type==='backing-resize')setBackingTimelineLength(arrangementDrag.originalLength);
    else if(editorHistoryIndex>=0&&['note','note-resize-left','note-resize-right','transpose'].includes(arrangementDrag.type))
      restoreEditorState(editorHistory[editorHistoryIndex]);
    arrangementDrag=null;
  }
  arrangementPinchGesture=true;
  const coordinates=arrangementPinchCoordinates();
  if(coordinates)arrangementPinch={initialDistance:coordinates.distance,initialZoom:arrangementZoom,lastCenterX:coordinates.centerX};
}
function resetArrangementTouches(){
  arrangementTouchPointers.clear();arrangementPinch=null;arrangementPinchGesture=false;
}
for(let pitch=RANGE_MIN;pitch<=RANGE_MAX;pitch++){
  const option=document.createElement('option');option.value=String(pitch);option.textContent=displayPitchName(pitch);$('#editorPitch').append(option);
}
function roundTime(value){return Math.round(value*100)/100}
function clamp(value,min,max){return Math.min(max,Math.max(min,value))}
function editableNotes(){return recording?recordedNotes:editorRoot.hidden?notes:editorNotes}
function noteEditingActive(){return stageQuickEdit||!editorRoot.hidden}
function selectedEditorNotes(){return editableNotes().filter(note=>selectedNoteIds.has(note.id))}
function selectedEditorNote(){const selected=selectedEditorNotes();return selected.length===1?selected[0]:null}
function groupedNoteIds(id){const activeNotes=editableNotes(),note=activeNotes.find(item=>item.id===id);return note?.groupId?activeNotes.filter(item=>item.groupId===note.groupId).map(item=>item.id):id?[id]:[]}
function expandGroupedSelection(ids){const expanded=new Set(ids);for(const id of [...expanded])for(const groupedId of groupedNoteIds(id))expanded.add(groupedId);return expanded}
function visibleNotes(){if(recording)return recordedNotes;return editorRoot.hidden?notes:editorNotes}
function visibleTransposes(){return recording?[]:editorRoot.hidden?transposes:editorTransposes}
function editorNotesSignature(list=editorNotes,cues=editorTransposes){return JSON.stringify({notes:list,transposes:cues})}
function captureEditorState(){return {notes:editorNotes.map(note=>({...note})),transposes:editorTransposes.map(cue=>({...cue})),selectedTransposeId,selectedIds:[...selectedNoteIds]}}
function updateEditorHistoryControls(){
  $('#editorUndo').disabled=editorHistoryIndex<=0;$('#editorRedo').disabled=editorHistoryIndex<0||editorHistoryIndex>=editorHistory.length-1;
}
function setEditorDirty(){editorDirty=editorNotesSignature()!==editorInitialSignature;updateEditorHistoryControls()}
function beginEditorAction(){if(!editorRoot.hidden&&editorHistoryIndex>=0)editorHistory[editorHistoryIndex]=captureEditorState()}
function commitEditorAction(){
  if(editorRoot.hidden)return;
  const state=captureEditorState(),current=editorHistory[editorHistoryIndex];
  if(current&&editorNotesSignature(current.notes,current.transposes)===editorNotesSignature(state.notes,state.transposes)){setEditorDirty();return}
  editorHistory=editorHistory.slice(0,editorHistoryIndex+1);editorHistory.push(state);if(editorHistory.length>100)editorHistory.shift();else editorHistoryIndex++;setEditorDirty();
}
function resetEditorHistory(){editorInitialSignature=editorNotesSignature();editorHistory=[captureEditorState()];editorHistoryIndex=0;setEditorDirty()}
function restoreEditorState(state){
  editorNotes=state.notes.map(note=>({...note}));editorTransposes=(state.transposes||[]).map(cue=>({...cue}));selectedTransposeId=editorTransposes.some(cue=>cue.id===state.selectedTransposeId)?state.selectedTransposeId:null;const validIds=new Set(editorNotes.map(note=>note.id));selectedNoteIds=new Set(state.selectedIds.filter(id=>validIds.has(id)));q.clear();for(const note of editorNotes)refreshEditedNoteSchedule(note);recalculateDuration();updateEditorInspector();setEditorDirty();
}
function undoEditorAction(){if(editorHistoryIndex<=0)return;restoreEditorState(editorHistory[--editorHistoryIndex]);$('#info').textContent='Note edit undone.'}
function redoEditorAction(){if(editorHistoryIndex<0||editorHistoryIndex>=editorHistory.length-1)return;restoreEditorState(editorHistory[++editorHistoryIndex]);$('#info').textContent='Note edit redone.'}
function refreshEditedNoteSchedule(note){if(note.start>time+.06)q.delete(note.id);else q.add(note.id)}
function projectPayload(){return {format:'Klung! Project',version:10,title:$('#songTitle').textContent||'My Klung Song',sourceName:currentSourceName,duration,sourceDuration,backing:backingName?{name:backingName,offset:backingOffset,playbackRate:backingPlaybackRate}:null,settings:{lead,playbackSpeed,volume:Number($('#volume').value),pianoMuted,backingOffset,backingPlaybackRate},notes:notes.map(note=>({...note})),transposes:transposes.map(cue=>({...cue}))}}
function persistProject(){try{localStorage.setItem('klung:lastProject',JSON.stringify(projectPayload()))}catch(error){console.warn('Could not persist Klung project',error)}}
async function saveProjectFile(){
  if(!notes.length)return;const button=$('#saveProject'),original=button.innerHTML;button.disabled=true;button.textContent='PACKING…';persistProject();$('#info').textContent='Packing notes, song, backsound, and playback settings into one project…';
  try{
    const project={...projectPayload(),format:'Klung! Project',version:10,createdAt:new Date().toISOString(),media:{source:sourceMediaAsset?{name:sourceMediaAsset.name,type:sourceMediaAsset.type,dataUrl:await assetToDataUrl(sourceMediaAsset)}:null,backing:backingMediaAsset?{name:backingMediaAsset.name,type:backingMediaAsset.type,dataUrl:await assetToDataUrl(backingMediaAsset)}:null}};
    const blob=new Blob([JSON.stringify(project)],{type:'application/json'}),link=document.createElement('a'),safeName=(project.title||'klung-project').replace(/[^a-z0-9-_]+/gi,'-').replace(/^-|-$/g,'').toLowerCase()||'klung-project';link.href=URL.createObjectURL(blob);link.download=`${safeName}.klung-project.json`;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);$('#info').textContent=`Project saved · notes${sourceMediaAsset?' + song':''}${backingMediaAsset?' + backsound':''} + playback settings.`;
  }catch(error){console.error(error);$('#info').textContent='Could not save project: '+(error?.message||error)}finally{button.innerHTML=original;button.disabled=false}
}
function drawTransposeCue(c,cue,timeline,width,hitY,pixelsPerSecond,topLimit=0){
  const dt=cue.start-timeline;if(dt>lead||dt<-TRANSPOSE_LENGTH)return false;
  const active=dt<=.06&&dt>=-TRANSPOSE_LENGTH,headY=hitY-dt*pixelsPerSecond,barHeight=Math.max(40,TRANSPOSE_LENGTH*pixelsPerSecond),barY=headY-barHeight;
  c.save();c.beginPath();c.rect(0,topLimit,width,Math.max(0,hitY-topLimit+30));c.clip();
  c.globalAlpha=active?.96:dt>0?.63:.38;
  const fill=c.createLinearGradient(0,barY,0,headY);fill.addColorStop(0,'rgba(255,207,82,.15)');fill.addColorStop(1,'rgba(255,207,82,.45)');
  c.fillStyle=fill;c.fillRect(0,barY,width,barHeight);c.strokeStyle='#ffcf52';c.lineWidth=3;c.strokeRect(1,barY+1,width-2,Math.max(1,barHeight-2));
  c.shadowColor='#ffcf52';c.shadowBlur=active?32:9;c.fillStyle='#fff1b9';c.font=`900 ${Math.max(17,Math.min(35,width/21))}px Outfit, sans-serif`;c.textAlign='center';c.textBaseline='middle';
  c.fillText(cueLabel(cue),width/2,Math.max(barY+20,Math.min(headY-17,(barY+headY)/2)),Math.max(28,width-32));c.restore();
  return active;
}
function drawExportFrame(target,timeline,exportNotes,exportTransposes){
  const c=target.getContext('2d'),w=target.width,h=target.height,headerH=72,keysH=104,footerH=28,fieldY=headerH,fieldH=h-headerH-keysH-footerH,lineY=fieldY+fieldH-34,travel=fieldH-58,lane=w/whites.length;
  c.clearRect(0,0,w,h);c.fillStyle='#101a19';c.fillRect(0,0,w,h);
  c.fillStyle='#172423';c.fillRect(0,0,w,headerH);c.strokeStyle='rgba(255,255,255,.1)';c.beginPath();c.moveTo(0,headerH-.5);c.lineTo(w,headerH-.5);c.stroke();
  c.fillStyle='#ffcf52';c.font='800 30px Outfit, sans-serif';c.textAlign='left';c.textBaseline='middle';c.fillText('Klung!',28,headerH/2);
  c.fillStyle='#f2eee3';c.font='600 25px Outfit, sans-serif';c.textAlign='center';c.fillText(($('#songTitle').textContent||'Klung!').slice(0,54),w/2,headerH/2);
  c.fillStyle='#cbb785';c.font='700 16px DM Sans, sans-serif';c.textAlign='right';c.fillText(`${displayPitchName(RANGE_MIN)} — ${displayPitchName(RANGE_MAX)}`,w-28,headerH/2);
  const bg=c.createLinearGradient(0,fieldY,w,fieldY+fieldH);bg.addColorStop(0,'#192c26');bg.addColorStop(.55,'#1b302b');bg.addColorStop(1,'#12221f');c.fillStyle=bg;c.fillRect(0,fieldY,w,fieldH);
  c.save();c.strokeStyle='rgba(207,186,143,.057)';c.lineWidth=1;
  for(let x=70;x<w+140;x+=150){for(let y=fieldY+60;y<fieldY+fieldH+140;y+=150){for(let k=0;k<4;k++){const angle=k*Math.PI/2,px=x+Math.cos(angle)*20,py=y+Math.sin(angle)*20;c.save();c.translate(px,py);c.rotate(angle);c.beginPath();c.ellipse(0,0,21,12,0,0,Math.PI*2);c.stroke();c.restore()}c.beginPath();c.arc(x,y,3,0,Math.PI*2);c.stroke()}}c.restore();
  for(let i=0;i<whites.length;i++){const x=i*lane;if(i%2===0){c.fillStyle='rgba(245,233,209,.025)';c.fillRect(x,fieldY,lane,fieldH)}c.strokeStyle='rgba(235,227,204,.10)';c.beginPath();c.moveTo(x+.5,fieldY);c.lineTo(x+.5,fieldY+fieldH);c.stroke()}
  c.strokeStyle='rgba(232,221,193,.12)';for(let i=1;i<=4;i++){const y=lineY-travel*i/4;c.setLineDash([2,9]);c.beginPath();c.moveTo(0,y);c.lineTo(w,y);c.stroke()}c.setLineDash([]);
  const activePitches=new Set(),hitEffects=[];
  for(const note of exportNotes){
    if(note.pitch<RANGE_MIN||note.pitch>RANGE_MAX)continue;const dt=note.start-timeline;if(dt>lead||dt<-note.duration-.22)continue;
    const pps=travel/lead,x=laneCenter(note.pitch,w),isBlack=!whiteSet.has(note.pitch),headY=lineY-dt*pps,width=lane*(isBlack?.58:.82),noteH=Math.max(18,note.duration*pps),topY=headY-noteH,color=noteColor(note.pitch),radius=Math.min(8,noteH/2);
    const active=dt<=.08&&dt>=-note.duration;if(active)activePitches.add(note.pitch);c.save();c.globalAlpha=active?1:dt>0?.48:.28;c.shadowColor=color;c.shadowBlur=active?28:7;c.fillStyle=color;round(c,x-width/2,topY,width,noteH,radius);c.fill();c.shadowBlur=0;c.strokeStyle=noteOutline(note.pitch);c.lineWidth=2;c.stroke();
    const shade=c.createLinearGradient(x-width/2,0,x+width/2,0);shade.addColorStop(0,'rgba(0,0,0,.16)');shade.addColorStop(.4,'rgba(255,255,255,.12)');shade.addColorStop(1,'rgba(0,0,0,.08)');c.fillStyle=shade;round(c,x-width/2,topY,width,noteH,radius);c.fill();c.fillStyle='rgba(255,255,255,.74)';round(c,x-width/2+2,headY-4,width-4,3,1.5);c.fill();
    c.restore();const impactSpan=.16*Math.max(.5,playbackSpeed);if(dt<=.045*playbackSpeed&&dt>=-impactSpan)hitEffects.push({x,color,strength:1-clamp(Math.abs(dt)/impactSpan,0,1)});
  }
  for(const cue of exportTransposes)if(drawTransposeCue(c,cue,timeline,w,lineY,travel/lead,fieldY))for(const pitch of all)activePitches.add(pitch);
  c.fillStyle='rgba(235,192,135,.12)';c.fillRect(0,lineY-9,w,20);c.shadowColor='#e9b77d';c.shadowBlur=13;c.fillStyle='#ecc28b';c.fillRect(0,lineY,w,3);c.shadowBlur=0;c.fillStyle='#e0bf91';c.font='700 12px DM Sans, sans-serif';c.textAlign='left';c.fillText('HIT',18,lineY-15);
  for(const effect of hitEffects)drawHitImpact(c,effect.x,lineY,effect.color,effect.strength,1.35);
  const keyY=fieldY+fieldH,keyW=w/whites.length;
  for(let i=0;i<whites.length;i++){const pitch=whites[i],x=i*keyW,active=activePitches.has(pitch);c.fillStyle=active?noteColor(pitch):'#eee9dc';c.fillRect(x,keyY,keyW,keysH);c.strokeStyle='#9ea7a3';c.strokeRect(x+.5,keyY+.5,keyW-1,keysH-1);c.fillStyle=noteColor(pitch);c.fillRect(x,keyY,keyW,6);c.fillStyle=active?noteInk(pitch):'#3b4742';c.font='700 15px DM Sans, sans-serif';c.textAlign='center';c.fillText(displayPitchName(pitch),x+keyW/2,keyY+keysH-18)}
  for(const pitch of black){const x=laneCenter(pitch,w),width=keyW*.43,active=activePitches.has(pitch);c.fillStyle=active?noteColor(pitch):'#18211f';c.fillRect(x-width/2,keyY,width,keysH*.63);c.strokeStyle=noteOutline(pitch);c.lineWidth=1.5;c.strokeRect(x-width/2+.5,keyY+.5,width-1,keysH*.63-1);c.fillStyle=active?noteInk(pitch):'#d3dbd7';c.font='700 12px DM Sans, sans-serif';c.textAlign='center';c.fillText(displayPitchName(pitch),x,keyY+keysH*.63-15)}
  c.fillStyle='#14201e';c.fillRect(0,h-footerH,w,footerH);c.fillStyle='#8fa29b';c.font='700 10px DM Sans, sans-serif';c.textAlign='left';c.fillText('KLUNG! PERFORMANCE',18,h-footerH/2);c.textAlign='right';c.fillText(format(Math.max(0,timeline)),w-18,h-footerH/2);
}
function videoMimeType(){
  if(!window.MediaRecorder)return '';
  const candidates=['video/mp4;codecs=avc1.42E01E,mp4a.40.2','video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'];return typeof MediaRecorder.isTypeSupported==='function'?candidates.find(type=>MediaRecorder.isTypeSupported(type))||'':'video/webm';
}
function setExportingControls(active){
  exporting=active;for(const id of ['file','projectFile','demo','record','play','restart','seek','editNotes','saveProject','exportVideo','hostSession'])$('#'+id).disabled=active||(!notes.length&&['play','restart','seek','editNotes','saveProject','exportVideo','hostSession'].includes(id));for(const id of ['lead','volume'])$('#'+id).disabled=active;$('#muteSong').disabled=active||!notes.length;$('#dropZone').classList.toggle('disabled',active);$('#exportVideo').classList.toggle('exporting',active);
}
async function exportVideo(){
  if(exporting||!notes.length)return;const mimeType=videoMimeType();
  if(!mimeType||!HTMLCanvasElement.prototype.captureStream){$('#info').textContent='Video export needs a current Chrome, Edge, Firefox, or Safari browser.';return}
  pause();const restoreTime=time,exportNotes=notes.map(note=>({...note})).sort((a,b)=>a.start-b.start),timelineStart=Math.min(exportNotes[0].start,...transposes.map(cue=>cue.start))-lead,timelineEnd=Math.max(noteTimelineEnd(exportNotes)+.75,transposeTimelineEnd(transposes)+.75,isAudio?sourceDuration:0,backingUrl?backingOffset+backingTimelineDuration():0),total=Math.max(.5,timelineEnd-timelineStart);
  const exportTransposes=transposes.map(cue=>({...cue}));const exportCanvas=document.createElement('canvas');exportCanvas.width=1280;exportCanvas.height=720;drawExportFrame(exportCanvas,timelineStart,exportNotes,exportTransposes);const canvasStream=exportCanvas.captureStream(30),audio=context(),graph=ensureMediaGraph(),mix=audio.createMediaStreamDestination();
  $('#audio').volume=$('#backingAudio').volume=1;updateMediaGains();graph.primaryGain.connect(mix);graph.backingGain.connect(mix);exportAudioDestination=mix;
  const stream=new MediaStream([...canvasStream.getVideoTracks(),...mix.stream.getAudioTracks()]),recorder=new MediaRecorder(stream,{mimeType,videoBitsPerSecond:8_000_000}),chunks=[];recorder.ondataavailable=event=>{if(event.data.size)chunks.push(event.data)};
  const stopped=new Promise((resolve,reject)=>{recorder.onstop=resolve;recorder.onerror=event=>reject(event.error||new Error('Video recorder failed.'))});
  const button=$('#exportVideo');setExportingControls(true);button.lastChild.textContent=' 0%';$('#info').textContent='Rendering video in real time · 0%';$('#meterBar').style.width='0%';q.clear();
  try{
    await audio.resume();recorder.start(250);const realStart=performance.now();let previousTimeline=timelineStart;
    await new Promise(resolve=>{
      const frame=now=>{
        const timeline=Math.min(timelineEnd,timelineStart+(now-realStart)/1000*playbackSpeed);time=clamp(timeline,0,duration);syncTimelineMedia(timeline,true,false);
        if(!isAudio){for(const note of exportNotes)if(note.start>previousTimeline&&note.start<=timeline)beep(note.pitch,0,Math.min(note.duration/playbackSpeed,3))}
        drawExportFrame(exportCanvas,timeline,exportNotes,exportTransposes);previousTimeline=timeline;const progress=clamp((timeline-timelineStart)/total,0,1),percent=Math.round(progress*100);button.lastChild.textContent=` ${percent}%`;$('#info').textContent=`Rendering video in real time · ${percent}%`;$('#meterBar').style.width=`${percent}%`;
        if(timeline>=timelineEnd){resolve();return}requestAnimationFrame(frame);
      };requestAnimationFrame(frame);
    });
    syncTimelineMedia(timelineEnd,false);recorder.stop();await stopped;const blob=new Blob(chunks,{type:mimeType}),link=document.createElement('a'),safeName=($('#songTitle').textContent||'klung-performance').replace(/[^a-z0-9-_]+/gi,'-').replace(/^-|-$/g,'').toLowerCase()||'klung-performance',extension=mimeType.startsWith('video/mp4')?'mp4':'webm';link.href=URL.createObjectURL(blob);link.download=`${safeName}.${extension}`;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);$('#info').textContent=`Video saved as ${extension.toUpperCase()} · starts when the first note enters.`;$('#meterBar').style.width='100%';
  }catch(error){console.error(error);if(recorder.state!=='inactive')recorder.stop();$('#info').textContent='Could not export video: '+(error?.message||error);$('#meterBar').style.width='0%';
  }finally{
    syncTimelineMedia(time,false);exportAudioDestination=null;try{graph.primaryGain.disconnect(mix);graph.backingGain.disconnect(mix)}catch{}for(const track of stream.getTracks())track.stop();time=restoreTime;syncTimelineMedia(time,false);rebuildPlayedQueue(time);updateClock();setExportingControls(false);button.innerHTML='<span>▶</span> VIDEO';
  }
}
function updateEditorInspector(){
  const selected=selectedEditorNotes(),note=selected.length===1?selected[0]:null,cue=!editorRoot.hidden?editorTransposes.find(item=>item.id===selectedTransposeId):null,hasSelection=selected.length>0,grouped=selected.length>1&&selected.every(item=>item.groupId&&item.groupId===selected[0].groupId);
  $('#transposeField').hidden=!cue;$('#transposeLabelField').hidden=!cue;$('#editorTransposeAt').disabled=!cue;$('#editorTransposeLabel').disabled=!cue;if(cue){$('#editorTransposeAt').value=cue.start.toFixed(2);$('#editorTransposeLabel').value=cueLabel(cue)}
  for(const element of [$('#editorPitch'),$('#editorStart'),$('#editorLength')])element.disabled=!note;
  $('#editorDelete').disabled=!hasSelection&&!cue;$('#editorCopy').disabled=!hasSelection;
  $('#editorPaste').disabled=!noteClipboard;
  $('#stageEditCopy').disabled=!hasSelection;$('#stageEditDelete').disabled=!hasSelection;$('#stageEditPaste').disabled=!noteClipboard;
  updateEditorHistoryControls();
  const selectionText=cue?`${cueLabel(cue)} · ${cue.start.toFixed(2)}s`:selected.length>1?`${selected.length} NOTES ${grouped?'GROUPED':'SELECTED'}`:note?`${displayPitchName(note.pitch)}  ·  ${note.start.toFixed(2)}s`:'SELECT NOTES';
  $('#liveSelection').textContent=selectionText;$('#stageEditSelection').textContent=selectionText;
  if(!note){$('#editorPitch').value=String(RANGE_MIN);$('#editorStart').value='';$('#editorLength').value='';return}
  $('#editorPitch').value=String(note.pitch);$('#editorStart').value=note.start.toFixed(2);$('#editorLength').value=note.duration.toFixed(2);
}
function commitStageQuickEdit(message=''){
  if(!stageQuickEdit)return;const activeNotes=editableNotes();activeNotes.sort((a,b)=>a.start-b.start);$('#noteCount').textContent=activeNotes.length;$('#rangeCount').textContent=activeNotes.filter(note=>note.pitch>=RANGE_MIN&&note.pitch<=RANGE_MAX).length;if(message)$('#info').textContent=message;if(recording)return;if(!isAudio)sourceDuration=Math.max(sourceDuration,noteTimelineEnd(notes)+.45);recalculateDuration();persistProject();$('#duration').textContent='/ '+format(duration);liveSession?.refresh();
}
function enableStageQuickEdit(announce=false){
  if((!recording&&!notes.length)||!editorRoot.hidden)return;stageQuickEdit=true;selectedNoteIds.clear();editorDrag=null;noteHitRegions=[];$('#stageEditHud').hidden=false;$('#stage').classList.add('quick-editing');updateEditorInspector();if(announce)$('#info').textContent='Click a note to edit it. Scroll up/down to find more notes.';
}
function disableStageQuickEdit(){
  if(!stageQuickEdit)return;stageQuickEdit=false;selectedNoteIds.clear();editorDrag=null;noteHitRegions=[];hideNoteContextMenu();$('#stageEditHud').hidden=true;$('#stage').classList.remove('quick-editing');updateEditorInspector();
}
function selectEditorNote(id,additive=false){
  selectedTransposeId=null;
  if(!id)selectedNoteIds.clear();
  else{const ids=groupedNoteIds(id);if(additive){const remove=ids.every(groupedId=>selectedNoteIds.has(groupedId));for(const groupedId of ids)remove?selectedNoteIds.delete(groupedId):selectedNoteIds.add(groupedId)}else selectedNoteIds=new Set(ids)}
  updateEditorInspector();
}
function openEditor(){
  if(!notes.length)return;const carriedSelection=new Set(selectedNoteIds);disableStageQuickEdit();editorNotes=notes.map(note=>({...note,id:note.id||nextNoteId()}));editorTransposes=transposes.map(cue=>({...cue}));selectedTransposeId=null;selectedNoteIds=new Set([...carriedSelection].filter(id=>editorNotes.some(note=>note.id===id)));editorDirty=false;editorDrag=null;arrangementDrag=null;arrangementZoom=1;arrangementViewportWidth=0;resetArrangementTouches();arrangementCanvas.style.width='100%';arrangementScroller.scrollLeft=0;editorRoot.hidden=false;document.body.classList.add('editor-open');$('#stage').classList.add('live-editing');$('#editNotes').classList.add('active');$('#editNotes').lastChild.textContent=' EDITING';for(const id of ['saveProject','exportVideo','hostSession'])$('#'+id).disabled=true;resetEditorHistory();updateBackingControls();updateEditorInspector();syncPlayButtons();requestAnimationFrame(renderArrangement);
}
function closeEditor(force=false){
  if(!force&&editorDirty&&!window.confirm('Discard your unsaved note edits?'))return;
  const discarded=editorDirty;if(discarded){q.clear();for(const note of notes)if(note.start<=time+.06)q.add(note.id)}editorDirty=false;
  editorRoot.hidden=true;hideNoteContextMenu();document.body.classList.remove('editor-open');$('#stage').classList.remove('live-editing');$('#editNotes').classList.remove('active');$('#editNotes').lastChild.textContent=' EDIT';for(const id of ['saveProject','exportVideo','hostSession'])$('#'+id).disabled=!notes.length;selectedNoteIds.clear();editorDrag=null;arrangementDrag=null;resetArrangementTouches();noteHitRegions=[];arrangementHitRegions=[];editorHistory=[];editorHistoryIndex=-1;selectedTransposeId=null;editorTransposes=[];updateEditorHistoryControls();recalculateDuration();updateClock();
}
function closeEditorToStage(){closeEditor();if(editorRoot.hidden)enableStageQuickEdit()}
function saveEditorChanges(){
  notes=editorNotes.map(note=>({...note})).sort((a,b)=>a.start-b.start);transposes=editorTransposes.map(cue=>({...cue})).sort((a,b)=>a.start-b.start);if(!isAudio)sourceDuration=Math.max(sourceDuration,noteTimelineEnd(notes)+.45);recalculateDuration();editorDirty=false;persistProject();closeEditor(true);enableStageQuickEdit();$('#noteCount').textContent=notes.length;$('#rangeCount').textContent=notes.length;$('#duration').textContent='/ '+format(duration);$('#info').textContent='Edits saved. Notes remain editable on the stage.';liveSession?.refresh();
}
async function copySelectedEditorNote(){
  const selected=selectedEditorNotes().sort((a,b)=>a.start-b.start||a.pitch-b.pitch);if(!selected.length)return;const firstStart=selected[0].start;
  noteClipboard={notes:selected.map(({id,start,...note})=>({...note,offset:roundTime(start-firstStart)})),span:Math.max(...selected.map(note=>note.start+note.duration))-firstStart};$('#editorPaste').disabled=false;$('#stageEditPaste').disabled=false;$('#info').textContent=`Copied ${selected.length} note${selected.length===1?'':'s'}.`;
  try{await navigator.clipboard?.writeText(JSON.stringify({type:'klung-notes',...noteClipboard}))}catch{}
}
function pasteEditorNote(){
  if(!noteClipboard?.notes?.length)return;beginEditorAction();const selected=selectedEditorNotes(),start=roundTime(Math.max(0,selected.length?Math.max(...selected.map(note=>note.start+note.duration))+.05:time)),groupIds=new Map(),pasted=noteClipboard.notes.map(({offset,...note})=>{const pastedNote={...note,id:nextNoteId(),start:roundTime(start+offset)};if(note.groupId){if(!groupIds.has(note.groupId))groupIds.set(note.groupId,nextGroupId());pastedNote.groupId=groupIds.get(note.groupId)}return pastedNote});
  const target=editableNotes();target.push(...pasted);selectedTransposeId=null;selectedNoteIds=new Set(pasted.map(note=>note.id));for(const note of pasted)refreshEditedNoteSchedule(note);if(!recording)recalculateDuration();commitEditorAction();updateEditorInspector();const message=`Pasted ${pasted.length} note${pasted.length===1?'':'s'} at ${start.toFixed(2)}s.`;if(stageQuickEdit)commitStageQuickEdit(message);else $('#info').textContent=message;
}
function deleteSelectedEditorNote(){
  if(selectedTransposeId&&!editorRoot.hidden){
    beginEditorAction();editorTransposes=editorTransposes.filter(cue=>cue.id!==selectedTransposeId);selectedTransposeId=null;recalculateDuration();commitEditorAction();updateEditorInspector();$('#info').textContent='Transpose cue removed.';return;
  }
  if(!selectedNoteIds.size)return;beginEditorAction();const count=selectedNoteIds.size;for(const id of selectedNoteIds)q.delete(id);if(recording)recordedNotes=recordedNotes.filter(note=>!selectedNoteIds.has(note.id));else if(editorRoot.hidden)notes=notes.filter(note=>!selectedNoteIds.has(note.id));else editorNotes=editorNotes.filter(note=>!selectedNoteIds.has(note.id));selectedNoteIds.clear();if(!recording)recalculateDuration();commitEditorAction();updateEditorInspector();if(stageQuickEdit)commitStageQuickEdit(`Deleted ${count} note${count===1?'':'s'}.`);
}
function addTransposeCue(){
  if(editorRoot.hidden)return;beginEditorAction();
  const cue={id:nextTransposeId(),start:roundTime(Math.max(0,time)),label:DEFAULT_CUE_LABEL};
  editorTransposes.push(cue);editorTransposes.sort((a,b)=>a.start-b.start);selectedTransposeId=cue.id;selectedNoteIds.clear();
  recalculateDuration();commitEditorAction();updateEditorInspector();$('#info').textContent=`Cue added at ${cue.start.toFixed(2)}s. Rename it in the TEXT field or drag it in the CUES lane.`;
}
function hideNoteContextMenu(){noteContextMenu.hidden=true}
function showNoteContextMenu(event,noteId){
  if(!selectedNoteIds.has(noteId))selectEditorNote(noteId);const selected=selectedEditorNotes(),sameGroup=selected.length>1&&selected.every(note=>note.groupId&&note.groupId===selected[0].groupId);$('#groupNotes').disabled=selected.length<2||sameGroup;$('#ungroupNotes').disabled=!selected.some(note=>note.groupId);noteContextMenu.hidden=false;const bounds=noteContextMenu.getBoundingClientRect();noteContextMenu.style.left=`${Math.max(8,Math.min(event.clientX,innerWidth-bounds.width-8))}px`;noteContextMenu.style.top=`${Math.max(8,Math.min(event.clientY,innerHeight-bounds.height-8))}px`;
}
function groupSelectedEditorNotes(){
  const selected=selectedEditorNotes();if(selected.length<2)return;beginEditorAction();const groupId=nextGroupId();for(const note of selected)note.groupId=groupId;commitEditorAction();updateEditorInspector();hideNoteContextMenu();const message=`Grouped ${selected.length} notes.`;if(stageQuickEdit)commitStageQuickEdit(message);else $('#info').textContent=message;
}
function ungroupSelectedEditorNotes(){
  const selected=selectedEditorNotes().filter(note=>note.groupId);if(!selected.length)return;beginEditorAction();for(const note of selected)delete note.groupId;commitEditorAction();updateEditorInspector();hideNoteContextMenu();const message=`Ungrouped ${selected.length} notes.`;if(stageQuickEdit)commitStageQuickEdit(message);else $('#info').textContent=message;
}
function noteMoveSnapshot(anchorNote){
  const originals=selectedEditorNotes().map(note=>({...note}));return {originals,anchorOriginal:{...anchorNote}};
}
function moveSelectedNotes(drag,desiredStart,desiredPitch){
  const minStart=Math.min(...drag.originals.map(note=>note.start)),minPitch=Math.min(...drag.originals.map(note=>note.pitch)),maxPitch=Math.max(...drag.originals.map(note=>note.pitch));
  const startDelta=roundTime(Math.max(-minStart,desiredStart-drag.anchorOriginal.start)),pitchDelta=clamp(desiredPitch-drag.anchorOriginal.pitch,RANGE_MIN-minPitch,RANGE_MAX-maxPitch);let changed=false;
  const activeNotes=editableNotes();for(const original of drag.originals){const note=activeNotes.find(item=>item.id===original.id);if(!note)continue;const nextStart=roundTime(original.start+startDelta),nextPitch=original.pitch+pitchDelta;changed ||= note.start!==nextStart||note.pitch!==nextPitch;note.start=nextStart;note.pitch=nextPitch;refreshEditedNoteSchedule(note)}
  if(changed){drag.moved=true;if(!editorRoot.hidden)setEditorDirty();if(!recording)recalculateDuration();updateEditorInspector()}return changed;
}
function pitchAtX(x,width){return all.reduce((closest,pitch)=>Math.abs(laneCenter(pitch,width)-x)<Math.abs(laneCenter(closest,width)-x)?pitch:closest,RANGE_MIN)}
function arrangementGeometry(width,height){
  const gutter=clamp(width*.115,82,122),left=gutter+13,right=18,rulerBottom=30,backingY=38,backingH=clamp(height*.16,42,65),transposeY=backingY+backingH+5,transposeH=27,notesY=transposeY+transposeH+14,notesBottom=Math.max(notesY+96,height-12),laneH=(notesBottom-notesY)/all.length;
  const first=Math.min(0,backingUrl?backingOffset:0)-.25,last=Math.max(1,duration,noteTimelineEnd(editorNotes),transposeTimelineEnd(editorTransposes),backingUrl?backingOffset+backingTimelineDuration():0)+.35,span=Math.max(1,last-first),timelineWidth=Math.max(80,width-left-right),pps=timelineWidth/span;
  return {width,height,gutter,left,right,rulerBottom,backingY,backingH,transposeY,transposeH,notesY,notesBottom,laneH,first,last,span,timelineWidth,pps,xAt:value=>left+(value-first)*pps,timeAt:x=>first+(x-left)/pps};
}
function arrangementPitchAtY(y,geometry){return clamp(RANGE_MAX-Math.floor((y-geometry.notesY)/geometry.laneH),RANGE_MIN,RANGE_MAX)}
function arrangementTickStep(span){return [0.25,.5,1,2,5,10,15,30,60,120,300].find(step=>span/step<=11)||600}
function syncArrangementCanvasWidth(){
  const viewportWidth=arrangementScroller.clientWidth;if(!viewportWidth)return;
  if(Math.abs(viewportWidth-arrangementViewportWidth)<1&&arrangementCanvas.style.width)return;
  const previousWidth=arrangementCanvas.getBoundingClientRect().width||viewportWidth,centerRatio=previousWidth?(arrangementScroller.scrollLeft+viewportWidth/2)/previousWidth:0;
  arrangementViewportWidth=viewportWidth;arrangementCanvas.style.width=`${Math.round(viewportWidth*arrangementZoom)}px`;
  const nextWidth=arrangementCanvas.getBoundingClientRect().width;arrangementScroller.scrollLeft=Math.max(0,centerRatio*nextWidth-viewportWidth/2);
}
function setArrangementZoom(nextZoom,clientX){
  const viewportWidth=arrangementScroller.clientWidth;if(!viewportWidth)return;const maximumZoom=Math.max(1,Math.min(8,7200/viewportWidth)),next=clamp(nextZoom,1,maximumZoom);if(Math.abs(next-arrangementZoom)<.005)return;
  const viewportBounds=arrangementScroller.getBoundingClientRect(),pointerX=clamp(clientX-viewportBounds.left,0,viewportWidth),oldWidth=arrangementCanvas.getBoundingClientRect().width||viewportWidth,anchorRatio=clamp((arrangementScroller.scrollLeft+pointerX)/oldWidth,0,1);
  arrangementZoom=next;arrangementViewportWidth=viewportWidth;arrangementCanvas.style.width=`${Math.round(viewportWidth*arrangementZoom)}px`;const newWidth=arrangementCanvas.getBoundingClientRect().width;arrangementScroller.scrollLeft=Math.max(0,anchorRatio*newWidth-pointerX);$('#arrangementZoomLabel').textContent=`${Math.round(arrangementZoom*100)}%`;renderArrangement();
}
function renderArrangement(){
  if(editorRoot.hidden)return;syncArrangementCanvasWidth();const bounds=arrangementCanvas.getBoundingClientRect(),w=bounds.width,h=bounds.height,dpr=Math.min(window.devicePixelRatio||1,2,8192/Math.max(w,h));if(!w||!h)return;
  if(arrangementCanvas.width!==Math.round(w*dpr)||arrangementCanvas.height!==Math.round(h*dpr)){arrangementCanvas.width=Math.round(w*dpr);arrangementCanvas.height=Math.round(h*dpr)}
  const c=arrangementCtx,g=arrangementGeometry(w,h);c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,w,h);c.fillStyle='#0b1413';c.fillRect(0,0,w,h);arrangementHitRegions=[];
  c.fillStyle='#71847e';c.font='800 9px DM Sans';c.textAlign='right';c.textBaseline='middle';c.fillText('BACKSOUND',g.gutter,g.backingY+g.backingH/2);c.fillText('CUES',g.gutter,g.transposeY+g.transposeH/2);c.fillText('NOTES',g.gutter,g.notesY+12);
  const step=arrangementTickStep(g.span/arrangementZoom),firstTick=Math.ceil(g.first/step)*step;c.textAlign='center';c.textBaseline='top';c.font='700 8px DM Sans';
  for(let tick=firstTick;tick<=g.last+.001;tick+=step){const x=g.xAt(tick);c.strokeStyle='rgba(255,255,255,.09)';c.beginPath();c.moveTo(x,g.rulerBottom);c.lineTo(x,g.notesBottom);c.stroke();c.fillStyle='#70827c';c.fillText(tick<0?`−${Math.abs(tick).toFixed(step<1?1:0)}s`:`${tick.toFixed(step<1?1:0)}s`,x,11)}
  c.fillStyle='#101d1b';c.fillRect(g.left,g.backingY,g.timelineWidth,g.backingH);c.strokeStyle='#2d403b';c.strokeRect(g.left+.5,g.backingY+.5,g.timelineWidth-1,g.backingH-1);
  if(backingUrl){
    const x=g.xAt(backingOffset),barW=Math.max(8,backingTimelineDuration()*g.pps);c.fillStyle='#275d55';c.beginPath();c.roundRect(x,g.backingY+7,barW,g.backingH-14,6);c.fill();c.strokeStyle='#6dd5c5';c.lineWidth=1.5;c.stroke();c.save();c.beginPath();c.rect(x+3,g.backingY+10,Math.max(0,barW-6),g.backingH-20);c.clip();c.strokeStyle='rgba(176,255,240,.64)';c.lineWidth=1;
    for(let px=x+7,index=0;px<x+barW-5;px+=5,index++){const amp=(.2+Math.abs(Math.sin(index*.73))* .75)*(g.backingH-25)/2;c.beginPath();c.moveTo(px,g.backingY+g.backingH/2-amp);c.lineTo(px,g.backingY+g.backingH/2+amp);c.stroke()}c.restore();c.fillStyle='#d6fff8';c.font='800 9px DM Sans';c.textAlign='left';c.textBaseline='middle';c.fillText(`${backingName.slice(0,28)} · ${backingPlaybackRate.toFixed(2)}×`,x+9,g.backingY+g.backingH/2);c.fillStyle='#cafff6';c.fillRect(x+barW-6,g.backingY+14,3,g.backingH-28);arrangementHitRegions.push({type:'backing',x,y:g.backingY+7,width:barW,height:g.backingH-14});
  }else{c.fillStyle='#61726c';c.font='700 9px DM Sans';c.textAlign='left';c.textBaseline='middle';c.fillText('Upload a backsound above to add its audio track',g.left+12,g.backingY+g.backingH/2)}
  c.fillStyle='#1f241b';c.fillRect(g.left,g.transposeY,g.timelineWidth,g.transposeH);c.strokeStyle='#544c2c';c.strokeRect(g.left+.5,g.transposeY+.5,g.timelineWidth-1,g.transposeH-1);
  for(const cue of editorTransposes){
    const x=g.xAt(cue.start),y=g.transposeY+3,barW=clamp(g.pps*.8,76,140),barH=g.transposeH-6,selected=cue.id===selectedTransposeId;
    c.fillStyle=selected?'#ffcf52':'#7f692d';c.beginPath();c.roundRect(x,y,barW,barH,4);c.fill();c.strokeStyle=selected?'#fff':'#d9b955';c.lineWidth=selected?2:1;c.stroke();
    c.font='800 9px DM Sans';c.textAlign='left';c.textBaseline='middle';c.fillStyle=selected?'#20251b':'#fff0b9';c.fillText(`✦ ${cueLabel(cue)}`,x+7,y+barH/2,Math.max(20,barW-14));
    arrangementHitRegions.push({type:'transpose',cueId:cue.id,x,y,width:barW,height:barH});
  }
  for(let laneIndex=0;laneIndex<all.length;laneIndex++){const pitch=RANGE_MAX-laneIndex,y=g.notesY+laneIndex*g.laneH;c.fillStyle=laneIndex%2?'#0e1917':'#111e1b';c.fillRect(g.left,y,g.timelineWidth,g.laneH);c.strokeStyle='rgba(255,255,255,.055)';c.beginPath();c.moveTo(g.left,y+.5);c.lineTo(g.left+g.timelineWidth,y+.5);c.stroke();c.fillStyle=noteColor(pitch);c.font='800 8px DM Sans';c.textAlign='right';c.textBaseline='middle';c.fillText(displayPitchName(pitch),g.gutter,y+g.laneH/2)}
  for(const note of editorNotes){
    const laneIndex=RANGE_MAX-note.pitch,y=g.notesY+laneIndex*g.laneH+2,x=g.xAt(note.start),noteW=Math.max(5,note.duration*g.pps),noteH=Math.max(5,g.laneH-4),selected=selectedNoteIds.has(note.id);c.fillStyle=noteColor(note.pitch);c.beginPath();c.roundRect(x,y,noteW,noteH,Math.min(4,noteH/2));c.fill();c.strokeStyle=selected?'#fff':noteOutline(note.pitch);c.lineWidth=selected?2.5:1;c.stroke();if(selected&&selectedNoteIds.size===1){c.fillStyle='#fff';c.fillRect(x-1,y+2,3,Math.max(2,noteH-4));c.fillRect(x+noteW-2,y+2,3,Math.max(2,noteH-4))}arrangementHitRegions.push({type:'note',noteId:note.id,x,y,width:noteW,height:noteH});
  }
  if(arrangementDrag?.type==='marquee'){
    const x=Math.min(arrangementDrag.startX,arrangementDrag.currentX),y=Math.min(arrangementDrag.startY,arrangementDrag.currentY),width=Math.abs(arrangementDrag.currentX-arrangementDrag.startX),height=Math.abs(arrangementDrag.currentY-arrangementDrag.startY);c.save();c.fillStyle='rgba(99,216,198,.14)';c.fillRect(x,y,width,height);c.strokeStyle='#8ff2e3';c.lineWidth=1.5;c.setLineDash([6,4]);c.strokeRect(x+.75,y+.75,Math.max(0,width-1.5),Math.max(0,height-1.5));c.restore();
  }
  const playheadX=g.xAt(time);if(playheadX>=g.left&&playheadX<=g.left+g.timelineWidth){c.strokeStyle='#ffcf52';c.lineWidth=2;c.beginPath();c.moveTo(playheadX,g.rulerBottom);c.lineTo(playheadX,g.notesBottom);c.stroke();c.fillStyle='#ffcf52';c.beginPath();c.moveTo(playheadX-5,g.rulerBottom);c.lineTo(playheadX+5,g.rulerBottom);c.lineTo(playheadX,g.rulerBottom+7);c.closePath();c.fill()}
  $('#arrangementClock').textContent=`${format(time)} / ${format(duration)}`;
}
arrangementCanvas.addEventListener('pointerdown',event=>{
  if(editorRoot.hidden||event.button!==0)return;
  if(event.pointerType==='touch'){
    arrangementTouchPointers.set(event.pointerId,{x:event.clientX,y:event.clientY});
    try{arrangementCanvas.setPointerCapture(event.pointerId)}catch{}
    if(arrangementTouchPointers.size>=2){event.preventDefault();startArrangementPinch();return}
    if(arrangementPinchGesture)return;
  }
  hideNoteContextMenu();event.preventDefault();const bounds=arrangementCanvas.getBoundingClientRect(),x=event.clientX-bounds.left,y=event.clientY-bounds.top,g=arrangementGeometry(bounds.width,bounds.height),region=[...arrangementHitRegions].reverse().find(item=>x>=item.x&&x<=item.x+item.width&&y>=item.y&&y<=item.y+item.height);
  if(region?.type==='transpose'){
    const cue=editorTransposes.find(item=>item.id===region.cueId);if(!cue)return;
    selectedTransposeId=cue.id;selectedNoteIds.clear();updateEditorInspector();beginEditorAction();
    arrangementDrag={pointerId:event.pointerId,type:'transpose',cueId:cue.id,originalStart:cue.start,timeOffset:g.timeAt(x)-cue.start,moved:false};arrangementCanvas.setPointerCapture?.(event.pointerId);return;
  }
  if(region?.type==='backing'){const resize=Math.abs(x-(region.x+region.width))<=12;arrangementDrag={pointerId:event.pointerId,type:resize?'backing-resize':'backing',startClientX:event.clientX,originalOffset:backingOffset,originalLength:backingTimelineDuration(),pps:g.pps};arrangementCanvas.setPointerCapture?.(event.pointerId);return}
  if(region?.type==='note'){const note=editorNotes.find(item=>item.id===region.noteId);if(!note)return;const additive=event.shiftKey||event.ctrlKey||event.metaKey;if(additive){selectEditorNote(note.id,true);return}const alreadySelected=selectedNoteIds.has(note.id);if(!alreadySelected)selectEditorNote(note.id);const canResize=selectedNoteIds.size===1&&region.width>=16,rightEdge=canResize&&Math.abs(x-(region.x+region.width))<=9,leftEdge=canResize&&Math.abs(x-region.x)<=9;beginEditorAction();arrangementDrag={pointerId:event.pointerId,type:rightEdge?'note-resize-right':leftEdge?'note-resize-left':'note',noteId:note.id,timeOffset:g.timeAt(x)-note.start,startClientX:event.clientX,original:{...note},...noteMoveSnapshot(note),pps:g.pps,moved:false};arrangementCanvas.setPointerCapture?.(event.pointerId);return}
  if(x>=g.left&&x<=g.left+g.timelineWidth&&y>=g.notesY&&y<=g.notesBottom){arrangementDrag={pointerId:event.pointerId,type:'marquee',startX:x,startY:y,currentX:x,currentY:y,moved:false,additive:event.shiftKey||event.ctrlKey||event.metaKey,initialSelection:new Set(selectedNoteIds),seekTime:g.timeAt(x)};arrangementCanvas.setPointerCapture?.(event.pointerId);return}
  if(event.pointerType==='touch'&&x>=g.left&&x<=g.left+g.timelineWidth&&y<g.notesY){
    arrangementDrag={pointerId:event.pointerId,type:'timeline-pan',startClientX:event.clientX,originalScrollLeft:arrangementScroller.scrollLeft,seekTime:g.timeAt(x),moved:false};
    return;
  }
  if(x>=g.left&&x<=g.left+g.timelineWidth)seekTo(g.timeAt(x));selectEditorNote(null);
});
arrangementCanvas.addEventListener('contextmenu',event=>{
  if(editorRoot.hidden)return;event.preventDefault();const bounds=arrangementCanvas.getBoundingClientRect(),x=event.clientX-bounds.left,y=event.clientY-bounds.top,region=[...arrangementHitRegions].reverse().find(item=>item.type==='note'&&x>=item.x&&x<=item.x+item.width&&y>=item.y&&y<=item.y+item.height);if(region)showNoteContextMenu(event,region.noteId);else hideNoteContextMenu();
});
arrangementCanvas.addEventListener('pointermove',event=>{
  if(arrangementDrag||arrangementPinchGesture)return;const bounds=arrangementCanvas.getBoundingClientRect(),x=event.clientX-bounds.left,y=event.clientY-bounds.top,region=[...arrangementHitRegions].reverse().find(item=>x>=item.x&&x<=item.x+item.width&&y>=item.y&&y<=item.y+item.height);if(!region){arrangementCanvas.style.cursor='crosshair';return}const edge=region.type==='backing'?Math.abs(x-(region.x+region.width))<=12:(selectedNoteIds.size===1&&selectedNoteIds.has(region.noteId)&&region.width>=16&&(Math.abs(x-region.x)<=9||Math.abs(x-(region.x+region.width))<=9));arrangementCanvas.style.cursor=edge?'ew-resize':'grab';
});
canvas.addEventListener('pointerdown',event=>{
  if(!noteEditingActive()||event.button!==0)return;hideNoteContextMenu();event.preventDefault();const bounds=canvas.getBoundingClientRect(),x=event.clientX-bounds.left,y=event.clientY-bounds.top;
  const region=[...noteHitRegions].reverse().find(item=>x>=item.x&&x<=item.x+item.width&&y>=item.visibleTop&&y<=item.visibleBottom);
  if(!region){selectEditorNote(null);return}
  const note=editableNotes().find(item=>item.id===region.noteId);if(!note)return;const additive=event.shiftKey||event.ctrlKey||event.metaKey;if(additive){selectEditorNote(note.id,true);return}const alreadySelected=selectedNoteIds.has(note.id);if(!alreadySelected)selectEditorNote(note.id);
  const resize=selectedNoteIds.size===1&&Math.abs(y-region.visibleTop)<=10;beginEditorAction();
  editorDrag={pointerId:event.pointerId,mode:resize?'resize':'move',noteId:note.id,original:{...note},...noteMoveSnapshot(note),pointerToHead:y-region.headY,handleOffset:y-region.topY,pps:region.pps,moved:false};canvas.setPointerCapture?.(event.pointerId);
});
canvas.addEventListener('contextmenu',event=>{
  if(!noteEditingActive())return;event.preventDefault();const bounds=canvas.getBoundingClientRect(),x=event.clientX-bounds.left,y=event.clientY-bounds.top,region=[...noteHitRegions].reverse().find(item=>x>=item.x&&x<=item.x+item.width&&y>=item.visibleTop&&y<=item.visibleBottom);if(region)showNoteContextMenu(event,region.noteId);else hideNoteContextMenu();
});
document.addEventListener('pointermove',event=>{
  if(arrangementTouchPointers.has(event.pointerId)){
    arrangementTouchPointers.set(event.pointerId,{x:event.clientX,y:event.clientY});
    if(arrangementPinchGesture){
      event.preventDefault();
      const current=arrangementPinchCoordinates();
      if(current&&arrangementPinch){
        // Drag both fingers to scroll, move apart/together to zoom around midpoint.
        arrangementScroller.scrollLeft-=current.centerX-arrangementPinch.lastCenterX;
        arrangementPinch.lastCenterX=current.centerX;
        setArrangementZoom(arrangementPinch.initialZoom*current.distance/arrangementPinch.initialDistance,current.centerX);
      }
      return;
    }
  }
  if(arrangementDrag&&event.pointerId===arrangementDrag.pointerId){
    event.preventDefault();const bounds=arrangementCanvas.getBoundingClientRect(),g=arrangementGeometry(bounds.width,bounds.height),x=clamp(event.clientX-bounds.left,g.left,g.left+g.timelineWidth),y=clamp(event.clientY-bounds.top,g.notesY,g.notesBottom-.01);
    if(arrangementDrag.type==='timeline-pan'){
      const delta=event.clientX-arrangementDrag.startClientX;
      arrangementDrag.moved ||= Math.abs(delta)>4;
      arrangementScroller.scrollLeft=arrangementDrag.originalScrollLeft-delta;
    }else if(arrangementDrag.type==='marquee'){
      arrangementDrag.currentX=x;arrangementDrag.currentY=y;arrangementDrag.moved ||= Math.hypot(x-arrangementDrag.startX,y-arrangementDrag.startY)>4;const left=Math.min(arrangementDrag.startX,x),right=Math.max(arrangementDrag.startX,x),top=Math.min(arrangementDrag.startY,y),bottom=Math.max(arrangementDrag.startY,y),next=arrangementDrag.additive?new Set(arrangementDrag.initialSelection):new Set();for(const region of arrangementHitRegions)if(region.type==='note'&&region.x<=right&&region.x+region.width>=left&&region.y<=bottom&&region.y+region.height>=top)next.add(region.noteId);selectedTransposeId=null;selectedNoteIds=expandGroupedSelection(next);updateEditorInspector();
    }else if(arrangementDrag.type==='transpose'){
      const cue=editorTransposes.find(item=>item.id===arrangementDrag.cueId);if(!cue)return;
      const nextStart=roundTime(Math.max(0,g.timeAt(x)-arrangementDrag.timeOffset));arrangementDrag.moved ||= nextStart!==arrangementDrag.originalStart;cue.start=nextStart;setEditorDirty();recalculateDuration();updateEditorInspector();
    }else if(arrangementDrag.type==='backing'){
      backingOffset=roundTime(Math.max(-Math.max(0,backingTimelineDuration()-.05),arrangementDrag.originalOffset+(event.clientX-arrangementDrag.startClientX)/arrangementDrag.pps));updateBackingControls();recalculateDuration();syncTimelineMedia(time,playing);
    }else if(arrangementDrag.type==='backing-resize'){
      setBackingTimelineLength(arrangementDrag.originalLength+(event.clientX-arrangementDrag.startClientX)/arrangementDrag.pps);
    }else if(arrangementDrag.type==='note'){
      moveSelectedNotes(arrangementDrag,g.timeAt(x)-arrangementDrag.timeOffset,arrangementPitchAtY(y,g));
    }else{
      const note=editorNotes.find(item=>item.id===arrangementDrag.noteId);if(!note)return;const delta=(event.clientX-arrangementDrag.startClientX)/arrangementDrag.pps;if(arrangementDrag.type==='note-resize-right')note.duration=roundTime(Math.max(.08,arrangementDrag.original.duration+delta));else{const originalEnd=arrangementDrag.original.start+arrangementDrag.original.duration;note.start=roundTime(clamp(arrangementDrag.original.start+delta,0,originalEnd-.08));note.duration=roundTime(originalEnd-note.start)}arrangementDrag.moved ||= note.start!==arrangementDrag.original.start||note.duration!==arrangementDrag.original.duration;refreshEditedNoteSchedule(note);setEditorDirty();recalculateDuration();updateEditorInspector();
    }
    return;
  }
  if(!editorDrag||event.pointerId!==editorDrag.pointerId)return;event.preventDefault();const note=editableNotes().find(item=>item.id===editorDrag.noteId);if(!note)return;
  const bounds=canvas.getBoundingClientRect(),x=clamp(event.clientX-bounds.left,0,bounds.width),y=clamp(event.clientY-bounds.top,0,bounds.height),lineY=bounds.height-42;
  if(editorDrag.mode==='move'){
    const desiredHead=y-editorDrag.pointerToHead;moveSelectedNotes(editorDrag,time+(lineY-desiredHead)/editorDrag.pps,pitchAtX(x,bounds.width));
  }else{
    const headY=lineY-(note.start-time)*editorDrag.pps,desiredTop=y-editorDrag.handleOffset;note.duration=roundTime(clamp((headY-desiredTop)/editorDrag.pps,.08,Math.max(.08,(recording?recordElapsed()+lead:duration)-note.start)));editorDrag.moved ||= note.duration!==editorDrag.original.duration;refreshEditedNoteSchedule(note);if(!editorRoot.hidden)setEditorDirty();if(!recording)recalculateDuration();updateEditorInspector();
  }
});
document.addEventListener('pointerup',event=>{
  if(arrangementTouchPointers.delete(event.pointerId)&&arrangementPinchGesture){
    if(arrangementTouchPointers.size<2)arrangementPinch=null;
    if(!arrangementTouchPointers.size)arrangementPinchGesture=false;
    return;
  }
  if(editorDrag&&event.pointerId===editorDrag.pointerId){const drag=editorDrag;editorDrag=null;if(drag.moved){if(stageQuickEdit)commitStageQuickEdit('Note moved.');else commitEditorAction()}}
  if(arrangementDrag&&event.pointerId===arrangementDrag.pointerId){const drag=arrangementDrag,resized=drag.type==='backing-resize';if((drag.type==='marquee'||drag.type==='timeline-pan')&&!drag.moved){selectEditorNote(null);seekTo(drag.seekTime)}arrangementDrag=null;arrangementCanvas.style.cursor='crosshair';if(drag.moved&&(drag.type.startsWith('note')||drag.type==='transpose'))commitEditorAction();if(drag.type==='backing'||resized)persistProject();if(resized)$('#info').textContent=`Backsound resized to ${backingTimelineDuration().toFixed(2)}s · ${backingPlaybackRate.toFixed(2)}× speed.`}
});
document.addEventListener('pointercancel',event=>{
  if(arrangementTouchPointers.delete(event.pointerId)){
    if(arrangementTouchPointers.size<2)arrangementPinch=null;
    if(!arrangementTouchPointers.size)arrangementPinchGesture=false;
  }
  if(arrangementDrag?.pointerId===event.pointerId){arrangementDrag=null;arrangementCanvas.style.cursor='crosshair'}
});
arrangementCanvas.addEventListener('wheel',event=>{
  if(editorRoot.hidden||arrangementDrag||event.ctrlKey||event.shiftKey||Math.abs(event.deltaX)>Math.abs(event.deltaY)||!event.deltaY)return;
  event.preventDefault();const pixels=event.deltaY*(event.deltaMode===1?18:event.deltaMode===2?arrangementCanvas.clientWidth:1),factor=Math.exp(-clamp(pixels,-240,240)*.0018);setArrangementZoom(arrangementZoom*factor,event.clientX);
},{passive:false});
canvas.addEventListener('wheel',event=>{
  if((!noteEditingActive()&&!recording)||editorDrag||event.ctrlKey||!event.deltaY)return;
  event.preventDefault();
  const pixels=event.deltaY*(event.deltaMode===1?18:event.deltaMode===2?canvas.clientHeight:1);
  let seconds=clamp(pixels*.004,-1.5,1.5);if(Math.abs(seconds)<.06)seconds=Math.sign(seconds)*.06;
  if(recording)seekRecordingTo(recordElapsed()-seconds);else seekTo(time-seconds);
},{passive:false});
$('#editorAddTranspose').onclick=addTransposeCue;
$('#editorTransposeAt').addEventListener('change',event=>{
  const cue=editorTransposes.find(item=>item.id===selectedTransposeId);if(!cue)return;
  beginEditorAction();cue.start=roundTime(Math.max(0,Number(event.target.value)||0));recalculateDuration();commitEditorAction();updateEditorInspector();
});
$('#editorTransposeLabel').addEventListener('change',event=>{
  const cue=editorTransposes.find(item=>item.id===selectedTransposeId);if(!cue)return;
  const label=cueLabel({label:event.target.value});if(label===cueLabel(cue)){event.target.value=label;return}
  beginEditorAction();cue.label=label;commitEditorAction();updateEditorInspector();
});
$('#editorPitch').addEventListener('change',event=>{const note=selectedEditorNote();if(!note)return;beginEditorAction();note.pitch=Number(event.target.value);commitEditorAction();updateEditorInspector()});
$('#editorStart').addEventListener('change',event=>{const note=selectedEditorNote();if(!note)return;beginEditorAction();note.start=roundTime(clamp(Number(event.target.value)||0,0,Math.max(0,duration-note.duration)));refreshEditedNoteSchedule(note);recalculateDuration();commitEditorAction();updateEditorInspector()});
$('#editorLength').addEventListener('change',event=>{const note=selectedEditorNote();if(!note)return;beginEditorAction();note.duration=roundTime(Math.max(.08,Number(event.target.value)||.08));recalculateDuration();commitEditorAction();updateEditorInspector()});
$('#editorPlay').onclick=play;$('#editorUndo').onclick=undoEditorAction;$('#editorRedo').onclick=redoEditorAction;$('#editorCopy').onclick=copySelectedEditorNote;$('#editorPaste').onclick=pasteEditorNote;$('#editorDelete').onclick=deleteSelectedEditorNote;$('#groupNotes').onclick=groupSelectedEditorNotes;$('#ungroupNotes').onclick=ungroupSelectedEditorNotes;$('#editorCancel').onclick=closeEditorToStage;$('#editorSave').onclick=saveEditorChanges;$('#editNotes').onclick=()=>editorRoot.hidden?openEditor():closeEditorToStage();$('#saveProject').onclick=saveProjectFile;$('#exportVideo').onclick=exportVideo;
$('#stageEditCopy').onclick=copySelectedEditorNote;$('#stageEditPaste').onclick=pasteEditorNote;$('#stageEditDelete').onclick=deleteSelectedEditorNote;$('#stageEditTimeline').onclick=openEditor;$('#stageEditDone').onclick=()=>{commitStageQuickEdit();$('#info').textContent='Edits saved. Notes remain editable here.'};
document.addEventListener('pointerdown',event=>{if(!noteContextMenu.hidden&&!noteContextMenu.contains(event.target))hideNoteContextMenu()});
function setRecordingControls(active){
  const hasSong=notes.length>0;
  for(const id of ['file','projectFile','demo','centerDemo'])$("#"+id).disabled=active;
  $('#recordBackingFile').disabled=false;$('#recordBacking').classList.remove('disabled');
  for(const id of ['play','restart','seek','editNotes','saveProject','exportVideo','hostSession'])$("#"+id).disabled=active||!hasSong;
  $('#muteSong').disabled=active||!notes.length;
  $('#dropZone').classList.toggle('disabled',active);$('#stage').classList.toggle('recording',active);$('#recordHud').hidden=!active;
  $('#stageEditTimeline').disabled=active;
  $('#record').classList.toggle('active',active);$('#record').setAttribute('aria-pressed',String(active));$('#record').setAttribute('aria-label',active?'Stop recording':'Record with computer keyboard');$('#recordLabel').textContent=active?'Stop':'Record';
}
function recordElapsed(){
  if(recording&&recordingPlaying&&backingUrl){
    const fallback=recordPosition+(performance.now()-recordStartedAt)/1000*playbackSpeed;
    const synced=backingTimelinePosition(fallback);
    if(synced!==null){
      // Notes recorded on a phone use exactly the same clock as the falling
      // notes when the project is reopened on desktop. A pending play or
      // buffering backing track freezes both clocks instead of drifting.
      recordPosition=Math.max(0,synced);
      recordStartedAt=performance.now();
      return recordPosition;
    }
  }
  return Math.max(0,recordPosition+(recordingPlaying?(performance.now()-recordStartedAt)/1000*playbackSpeed:0));
}
function syncRecordingTransport(){
  $('#recordPlay').textContent=recordingPlaying?'Ⅱ':'▶';$('#recordPlay').setAttribute('aria-label',recordingPlaying?'Pause recording timeline':'Play recording timeline');$('#recordHud').classList.toggle('playing',recordingPlaying);
}
async function toggleRecordingPlayback(){
  if(!recording)return;
  if(recordingPlaying){recordPosition=recordElapsed();finishAllKeyboardNotes(recordPosition);recordingPlaying=false;syncRecordingBacking(recordPosition,false)}
  else{try{await context().resume()}catch{}recordStartedAt=performance.now();recordingPlaying=true;syncRecordingBacking(recordPosition,true)}
  time=recordPosition;syncRecordingTransport();$('#info').textContent=recordingPlaying?(backingUrl?'Playing backsound · record your notes.':'Recording timeline is playing.'):'Recording paused · Space to continue.';
}
function seekRecordingTo(nextTime){
  if(!recording)return;const current=recordElapsed();finishAllKeyboardNotes(current);recordPosition=Math.max(0,Number(nextTime)||0);time=recordPosition;if(recordingPlaying)recordStartedAt=performance.now();q.clear();for(const note of recordedNotes)if(note.start<recordPosition-.06)q.add(note.id);syncRecordingBacking(recordPosition,recordingPlaying);$('#recordTime').textContent=format(recordPosition);$('#clock').textContent=format(recordPosition);
}
async function rewindRecording(){if(recordingPlaying)await toggleRecordingPlayback();seekRecordingTo(0);$('#info').textContent='Recording rewound · press Space or Play to start.'}
function finishKeyboardNote(code,elapsed=recordElapsed()){
  const pressed=pressedKeyboard.get(code);if(!pressed)return;
  pressed.note.duration=Math.max(.08,Math.round((elapsed-pressed.note.start)*1000)/1000);stopKeyboardVoice(pressed.voice);pressedKeyboard.delete(code);
}
function finishAllKeyboardNotes(elapsed=recordElapsed()){for(const code of [...pressedKeyboard.keys()])finishKeyboardNote(code,elapsed)}
function startRecordedPitch(pitch,code){
  if(!recording||!Number.isInteger(pitch)||pitch<RANGE_MIN||pitch>RANGE_MAX||pressedKeyboard.has(code))return;
  const start=Math.round(recordElapsed()*1000)/1000;
  const note={id:nextNoteId(),pitch,sourcePitch:pitch+36,start,duration:.08,amplitude:.9};
  recordedNotes.push(note);q.add(note.id);pressedKeyboard.set(code,{note,voice:startKeyboardVoice(pitch)});
  $('#noteCount').textContent=recordedNotes.length;
}
function startRecordedNote(event){
  const pitch=KEYBOARD_PITCHES.get(event.code);
  if(pitch===undefined||event.repeat||event.ctrlKey||event.metaKey||event.altKey)return;
  event.preventDefault();startRecordedPitch(pitch,event.code);
}
// The browser touch keyboard supports independent pointers, including simultaneous notes.
$('#piano').addEventListener('pointerdown',event=>{
  if(!recording||!mobileRecordingMode||event.button!==0)return;
  const key=event.target.closest('.key');if(!key||!$('#piano').contains(key))return;
  const pitch=Number(key.dataset.pitch);if(!Number.isInteger(pitch))return;
  event.preventDefault();
  setMobileRecordMenuOpen(false);
  if(!recordingPlaying){
    // The first piano touch can start the timeline; users needn't reach Play first.
    void context().resume().catch(()=>{});
    recordStartedAt=performance.now();recordingPlaying=true;time=recordPosition;
    syncRecordingBacking(recordPosition,true);syncRecordingTransport();
    $('#info').textContent='Recording from touch piano.';
  }
  const code=`Touch-${event.pointerId}`;touchPianoPointers.set(event.pointerId,code);
  startRecordedPitch(pitch,code);
  try{key.setPointerCapture(event.pointerId)}catch{}
},{passive:false});
function finishTouchPianoPointer(event){
  const code=touchPianoPointers.get(event.pointerId);if(!code)return;
  touchPianoPointers.delete(event.pointerId);finishKeyboardNote(code);
}
for(const name of ['pointerup','pointercancel','lostpointercapture'])$('#piano').addEventListener(name,finishTouchPianoPointer);
function setMobileRecordMenuOpen(open){
  const hud=$('#recordHud'),button=$('#mobileRecordMenuToggle');
  const expanded=Boolean(open&&mobileRecordingMode&&recording);
  hud.classList.toggle('mobile-menu-open',expanded);
  button.setAttribute('aria-expanded',String(expanded));
  button.setAttribute('aria-label',expanded?'Close recording controls':'Open recording controls');
}
$('#mobileRecordMenuToggle').onclick=()=>setMobileRecordMenuOpen(!$('#recordHud').classList.contains('mobile-menu-open'));
mobileRecordScreen.addEventListener('pointerdown',event=>{
  if(mobileRecordingMode&&!event.target.closest('.record-hud'))setMobileRecordMenuOpen(false);
});
$('#mobileRecordExit').onclick=()=>{if(recording)stopRecording()};
function isPhoneRecordingViewport(){
  return window.matchMedia('(pointer:coarse)').matches&&Math.min(window.innerWidth,window.innerHeight)<=900;
}
function enterMobileRecordMode(){
  mobileRecordingMode=isPhoneRecordingViewport();
  if(!mobileRecordingMode)return;
  mobileRecordScreen.append(mobileRecordHud,mobilePiano);
  mobileRecordScreen.hidden=false;
  document.body.classList.add('mobile-record-mode');
  document.body.classList.remove('performance-mode');
  updateMobileRecordViewport();
  setMobileRecordMenuOpen(false);
  // Request while the Record tap still has user activation; Safari may reject it.
  try{
    if(!document.fullscreenElement&&document.documentElement.requestFullscreen){
      Promise.resolve(document.documentElement.requestFullscreen({navigationUI:'hide'}))
        .then(()=>{
          if(!mobileRecordingMode){void document.exitFullscreen?.().catch(()=>{});return}
          mobileRecordOwnsFullscreen=true;
          try{void screen.orientation?.lock?.('landscape')?.catch(()=>{})}catch{}
        }).catch(()=>{});
    }else{
      try{void screen.orientation?.lock?.('landscape')?.catch(()=>{})}catch{}
    }
  }catch{}
}
function leaveMobileRecordMode(){
  if(!mobileRecordingMode)return;
  mobileRecordingMode=false;
  setMobileRecordMenuOpen(false);
  document.body.classList.remove('mobile-record-mode');
  mobileRecordScreen.hidden=true;
  mobileHudHome.parent.insertBefore(mobileRecordHud,mobileHudHome.next);
  mobilePianoHome.parent.insertBefore(mobilePiano,mobilePianoHome.next);
  touchPianoPointers.clear();
  try{screen.orientation?.unlock?.()}catch{}
  if(mobileRecordOwnsFullscreen&&document.fullscreenElement)void document.exitFullscreen?.().catch(()=>{});
  mobileRecordOwnsFullscreen=false;
}
async function startRecording(){
  if(recording)return;
  disableStageQuickEdit();
  if(!editorRoot.hidden){closeEditor();if(!editorRoot.hidden)return}
  pause();enterMobileRecordMode();recordingSnapshot={time,duration,isAudio,pianoMuted,currentSourceName,title:$('#songTitle').textContent,subtitle:$('#songSubtitle').textContent,info:$('#info').textContent,emptyDisplay:$('#empty').style.display,noteCount:$('#noteCount').textContent,rangeCount:$('#rangeCount').textContent,meterWidth:$('#meterBar').style.width,audioTime:$('#audio').currentTime};
  try{ensureMediaGraph();$('#audio').volume=$('#backingAudio').volume=1;updateMediaGains();await Promise.race([context().resume(),new Promise(resolve=>setTimeout(resolve,300))])}catch(error){console.warn('Could not start audio context',error)}
  recordingBackingPlayPending=false;recordingBackingPlayToken++;recording=true;recordingPlaying=false;recordPosition=0;recordedNotes=[];pressedKeyboard.clear();q.clear();time=0;recordStartedAt=performance.now();syncRecordingBacking(0,false);setPianoKeyboardLabels(!mobileRecordingMode);updateBackingControls();setRecordingControls(true);enableStageQuickEdit();syncRecordingTransport();document.activeElement?.blur?.();
  $('#empty').style.display='none';$('#songTitle').textContent='Recording';$('#songSubtitle').textContent=backingUrl?`Ready with ${backingName}`:'';$('#recordTime').textContent='00:00';$('#clock').textContent='00:00';$('#duration').textContent=backingUrl?`/ ${format(Math.max(0,backingOffset+backingTimelineDuration()))}`:'/ REC';$('#noteCount').textContent='0';$('#rangeCount').textContent='0';$('#info').textContent='Recording paused · press Space or Play to start.';$('#meterBar').style.width='100%';
}
function restoreRecordingSnapshot(){
  const snapshot=recordingSnapshot;if(!snapshot)return;
  time=snapshot.time;duration=snapshot.duration;isAudio=snapshot.isAudio;pianoMuted=snapshot.pianoMuted;currentSourceName=snapshot.currentSourceName;$('#songTitle').textContent=snapshot.title;$('#songSubtitle').textContent=snapshot.subtitle;$('#empty').style.display=snapshot.emptyDisplay;$('#noteCount').textContent=snapshot.noteCount;$('#rangeCount').textContent=snapshot.rangeCount;$('#meterBar').style.width=snapshot.meterWidth;if(isAudio)$('#audio').currentTime=snapshot.audioTime;recalculateDuration();time=clamp(time,0,duration);syncTimelineMedia(time,false);syncMuteButton();$('#info').textContent='No notes recorded.';recordingSnapshot=null;updateClock();if(notes.length)enableStageQuickEdit();else disableStageQuickEdit();
}
function stopRecording(){
  if(!recording)return;const elapsed=recordElapsed();finishAllKeyboardNotes(elapsed);recordPosition=elapsed;recordingPlaying=false;syncRecordingBacking(elapsed,false);syncRecordingTransport();recording=false;setPianoKeyboardLabels(false);setRecordingControls(false);leaveMobileRecordMode();
  if(!recordedNotes.length){restoreRecordingSnapshot();return}
  notes=recordedNotes.map(note=>({...note})).sort((a,b)=>a.start-b.start);transposes=[];sourceDuration=Math.max(...notes.map(note=>note.start+note.duration))+.45;time=0;isAudio=false;currentSourceName='keyboard-recording';
  clearSourceMedia();
  recalculateDuration();$('#songTitle').textContent='My Recording';$('#songSubtitle').textContent=backingUrl?backingName:'';recordingSnapshot=null;finishLoad(`Recording ready · ${notes.length} notes${backingUrl?' + backsound':''}.`);persistProject();
}
$('#record').onclick=()=>recording?stopRecording():startRecording();
$('#stopRecord').onclick=stopRecording;
$('#recordPlay').onclick=()=>{if(mobileRecordingMode)setMobileRecordMenuOpen(false);void toggleRecordingPlayback()};
$('#recordRestart').onclick=()=>{if(mobileRecordingMode)setMobileRecordMenuOpen(false);void rewindRecording()};
window.addEventListener('blur',()=>{if(recording)finishAllKeyboardNotes()});
document.addEventListener('visibilitychange',()=>{if(recording&&document.hidden)finishAllKeyboardNotes()});
window.addEventListener('beforeunload',event=>{if(editorDirty||recording){event.preventDefault();event.returnValue=''}});

$('#centerDemo').onclick=$('#demo').onclick=demo;$('#play').onclick=play;$('#restart').onclick=reset;
$('#file').addEventListener('change',event=>{loadFile(event.target.files?.[0]);event.target.value=''});
$('#projectFile').addEventListener('change',event=>{loadFile(event.target.files?.[0]);event.target.value=''});
$('#backingFile').addEventListener('change',async event=>{await loadBackingFile(event.target.files?.[0]);event.target.value=''});
$('#recordBackingFile').addEventListener('click',()=>{if(recordingPlaying)toggleRecordingPlayback()});
$('#recordBackingFile').addEventListener('change',async event=>{await loadBackingFile(event.target.files?.[0]);event.target.value=''});
$('#mobileRecordBackingFile').addEventListener('click',()=>{if(recordingPlaying)void toggleRecordingPlayback()});
$('#mobileRecordBackingFile').addEventListener('change',async event=>{await loadBackingFile(event.target.files?.[0]);event.target.value='';setMobileRecordMenuOpen(false)});
function shiftBacking(seconds){if(!backingUrl)return;backingOffset=roundTime(Math.max(-Math.max(0,backingTimelineDuration()-.05),backingOffset+seconds));updateBackingControls();recalculateDuration();syncTimelineMedia(time,playing);persistProject();$('#info').textContent=`Backsound starts at ${backingOffset.toFixed(2)}s.`}
$('#backingNudgeBack').onclick=()=>shiftBacking(-.1);$('#backingNudgeForward').onclick=()=>shiftBacking(.1);
$('#backingOffset').addEventListener('change',event=>{backingOffset=roundTime(Number(event.target.value)||0);updateBackingControls();recalculateDuration();syncTimelineMedia(time,playing);persistProject();$('#info').textContent=`Backsound starts at ${backingOffset.toFixed(2)}s.`});
$('#backingLength').addEventListener('change',event=>{setBackingTimelineLength(event.target.value,true);$('#info').textContent=`Backsound resized to ${backingTimelineDuration().toFixed(2)}s · ${backingPlaybackRate.toFixed(2)}× speed.`});
$('#backingResetSize').onclick=()=>{setBackingTimelineLength(backingDuration,true);$('#info').textContent='Backsound length reset to 1:1.'};
$('#backingRemove').onclick=()=>{clearBackingTrack();persistProject();$('#info').textContent='Backsound removed.'};
const zone=$('#dropZone');zone.addEventListener('dragover',e=>{e.preventDefault();if(!recording)zone.classList.add('drag')});zone.addEventListener('dragleave',()=>zone.classList.remove('drag'));zone.addEventListener('drop',e=>{e.preventDefault();zone.classList.remove('drag');if(!recording)loadFile(e.dataTransfer.files[0])});
$('#seek').addEventListener('input',e=>seekTo(duration*Number(e.target.value)/1000));
$('#muteSong').onclick=()=>{setPianoMuted(!pianoMuted);persistProject()};
function setPlaybackSpeed(value){
  const now=performance.now();if(playing){time=Math.min(duration,initialTime+(now-startedAt)/1000*playbackSpeed);initialTime=time;startedAt=now}if(recordingPlaying){recordPosition=recordElapsed();recordStartedAt=now;time=recordPosition}playbackSpeed=clamp(Number(value)||1,.5,2);$('#lead').value=String(playbackSpeed);$('#leadText').textContent=playbackSpeed.toFixed(2)+'×';syncTimelineMedia(time,playing);if(recording)syncRecordingBacking(recordElapsed(),recordingPlaying);liveSession?.broadcastSeek(time,playing);persistProject();
}
$('#lead').addEventListener('input',e=>setPlaybackSpeed(e.target.value));
$('#volume').addEventListener('input',e=>{$('#volText').textContent=Math.round(e.target.value*100)+'%';if(mediaGraph){$('#audio').volume=$('#backingAudio').volume=1;updateMediaGains()}else{$('#audio').volume=$('#backingAudio').volume=Number(e.target.value)}});
$('#audio').addEventListener('ended',()=>{if(playing&&duration<=sourceDuration+.05){playing=false;time=duration;syncTimelineMedia(time,false);syncPlayButtons();updateClock();liveSession?.broadcastPause(time)}});
$('#fullscreen').onclick=async()=>{if(document.fullscreenElement){await document.exitFullscreen()}else{document.body.classList.add('performance-mode');try{await document.documentElement.requestFullscreen()}catch(e){document.body.classList.remove('performance-mode');$('#info').textContent='Fullscreen unavailable: '+e.message}}};
document.addEventListener('fullscreenchange',()=>{document.body.classList.toggle('performance-mode',Boolean(document.fullscreenElement)&&!mobileRecordingMode)});
document.addEventListener('keydown',e=>{
  if(liveSession?.isMobile)return;
  if(noteEditingActive()){
    const typing=['INPUT','SELECT','TEXTAREA'].includes(e.target?.tagName);
    if(!editorRoot.hidden&&(e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'&&!typing){e.preventDefault();if(e.shiftKey)redoEditorAction();else undoEditorAction();return}
    if(!editorRoot.hidden&&(e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='y'&&!typing){e.preventDefault();redoEditorAction();return}
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='a'&&!typing){e.preventDefault();selectedTransposeId=null;selectedNoteIds=new Set(editableNotes().map(note=>note.id));updateEditorInspector();return}
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='c'&&!typing){e.preventDefault();copySelectedEditorNote();return}
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v'&&!typing){e.preventDefault();pasteEditorNote();return}
    if((e.key==='Delete'||e.key==='Backspace')&&!typing){e.preventDefault();deleteSelectedEditorNote();return}
  }
  if(recording){if(e.code==='Escape'){e.preventDefault();if(mobileRecordingMode&&$('#recordHud').classList.contains('mobile-menu-open'))setMobileRecordMenuOpen(false);else stopRecording()}else if(e.code==='Space'&&!e.repeat){e.preventDefault();toggleRecordingPlayback()}else startRecordedNote(e);return}
  if(noteEditingActive()&&e.key==='Escape'){if(!noteContextMenu.hidden)hideNoteContextMenu();else if(!editorRoot.hidden)closeEditorToStage();else selectEditorNote(null);return}
  if(e.code==='Space'&&e.target?.tagName!=='INPUT'&&e.target?.tagName!=='BUTTON'){e.preventDefault();play()}
});
document.addEventListener('keyup',e=>{if(pressedKeyboard.has(e.code)){e.preventDefault();finishKeyboardNote(e.code)}});

function laneCenter(m,w){if(whiteSet.has(m))return (whites.indexOf(m)+.5)*w/whites.length;const next=whites.findIndex(p=>p>m);return next*w/whites.length}
function rebuildStageBackground(w,h,dpr){
 stageBackground.width=Math.round(w*dpr);stageBackground.height=Math.round(h*dpr);const c=stageBackgroundCtx;c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,w,h);
 const bg=c.createLinearGradient(0,0,w,h);bg.addColorStop(0,'#192c26');bg.addColorStop(.55,'#1b302b');bg.addColorStop(1,'#12221f');c.fillStyle=bg;c.fillRect(0,0,w,h);
 c.save();c.strokeStyle='rgba(207,186,143,.057)';c.lineWidth=1;
 for(let x=70;x<w+140;x+=150){for(let y=60;y<h+140;y+=150){for(let k=0;k<4;k++){const a=k*Math.PI/2,px=x+Math.cos(a)*20,py=y+Math.sin(a)*20;c.save();c.translate(px,py);c.rotate(a);c.beginPath();c.ellipse(0,0,21,12,0,0,Math.PI*2);c.stroke();c.restore()}c.beginPath();c.arc(x,y,3,0,Math.PI*2);c.stroke()}}c.restore();
 const lineY=h-42,travel=Math.max(110,lineY-22),lane=w/whites.length;
 for(let i=0;i<whites.length;i++){const x=i*lane;if(i%2===0){c.fillStyle='rgba(245,233,209,.025)';c.fillRect(x,0,lane,h)}c.strokeStyle='rgba(235,227,204,.10)';c.lineWidth=1;c.beginPath();c.moveTo(x+.5,0);c.lineTo(x+.5,h);c.stroke()}
 c.strokeStyle='rgba(232,221,193,.12)';c.lineWidth=1;for(let i=1;i<=4;i++){const y=lineY-travel*i/4;c.setLineDash([2,9]);c.beginPath();c.moveTo(0,y);c.lineTo(w,y);c.stroke()}c.setLineDash([]);
}
function render(ms){
 requestAnimationFrame(render);
 if(ms-lastFrame<1000/70)return;lastFrame=ms;
 // Canvas is intentionally hidden in mobile piano mode: still update recording.
 if(recording&&mobileRecordingMode){
   time=recordElapsed();
   if(recordingPlaying)syncRecordingBacking(time,true,false);
   for(const key of keyEls.values())key.classList.remove('active');
   for(const {note} of pressedKeyboard.values()){
     note.duration=Math.max(.08,time-note.start);
     keyEls.get(note.pitch)?.classList.add('active');
   }
   $('#recordTime').textContent=format(time);
   $('#clock').textContent=format(time);
   return;
 }
 const rect=canvas.getBoundingClientRect(),dpr=Math.min(window.devicePixelRatio||1,2);
 if(canvas.width!==Math.round(rect.width*dpr)||canvas.height!==Math.round(rect.height*dpr)||stageBackground.width!==Math.round(rect.width*dpr)||stageBackground.height!==Math.round(rect.height*dpr)){
   canvas.width=Math.round(rect.width*dpr);canvas.height=Math.round(rect.height*dpr);rebuildStageBackground(rect.width,rect.height,dpr);
 }
 const w=rect.width,h=rect.height;
 if(!w||!h)return;
 ctx.setTransform(1,0,0,1,0,0);ctx.drawImage(stageBackground,0,0);ctx.setTransform(dpr,0,0,dpr,0,0);
 const lineY=h-42,travel=Math.max(110,lineY-22),lane=w/whites.length;
  if(recording){
  time=recordElapsed();if(recordingPlaying)syncRecordingBacking(time,true,false);for(const {note} of pressedKeyboard.values())note.duration=Math.max(.08,time-note.start);
  $('#recordTime').textContent=format(time);$('#clock').textContent=format(time);
 }else if(playing){const mediaPosition=mediaTimelinePosition();if(mediaPosition===null)time=Math.min(duration,initialTime+(ms-startedAt)/1000*playbackSpeed);else{time=clamp(mediaPosition,0,duration);initialTime=time;startedAt=ms}checkAudioHealth(ms);if(playing)maintainTimelineMedia(time,ms);if(playing&&ms-lastLiveSyncAt>1800){lastLiveSyncAt=ms;liveSession?.broadcastSync(time)}if(time>=duration){pause();time=duration}if(ms-lastClockPaintAt>80||time>=duration){lastClockPaintAt=ms;updateClock()}}
 for(const key of keyEls.values())key.classList.remove('active');
 for(const {note} of pressedKeyboard.values())keyEls.get(note.pitch)?.classList.add('active');
 noteHitRegions=[];const hitEffects=[];
 for(const n of visibleNotes()){
  if(n.pitch<RANGE_MIN||n.pitch>RANGE_MAX)continue;
  const dt=n.start-time;if(dt>lead||dt<-n.duration-.22)continue;
  const pixelsPerSecond=travel/lead,x=laneCenter(n.pitch,w),isBlack=!whiteSet.has(n.pitch),headY=lineY-dt*pixelsPerSecond;
  const width=lane*(isBlack?.58:.82),height=Math.max(18,n.duration*pixelsPerSecond),topY=headY-height,color=noteColor(n.pitch),radius=Math.min(8,height/2);
  const active=dt<=.08&&dt>=-n.duration;if(active)keyEls.get(n.pitch)?.classList.add('active');
  if((recordingPlaying||playing&&!isAudio)&&dt<=.06*playbackSpeed&&dt>=-.09*playbackSpeed&&!q.has(n.id)){beep(n.pitch,0,Math.min(n.duration/playbackSpeed,3));q.add(n.id)}
  const noteAlpha=active?1:dt>0?.48:.28;ctx.save();ctx.globalAlpha=noteAlpha;ctx.shadowColor=color;ctx.shadowBlur=active?28:7;
   ctx.fillStyle=color;round(ctx,x-width/2,topY,width,height,radius);ctx.fill();ctx.shadowBlur=0;ctx.strokeStyle=noteOutline(n.pitch);ctx.lineWidth=1.5;ctx.stroke();
  const bodyShade=ctx.createLinearGradient(x-width/2,0,x+width/2,0);bodyShade.addColorStop(0,'rgba(0,0,0,.16)');bodyShade.addColorStop(.4,'rgba(255,255,255,.12)');bodyShade.addColorStop(1,'rgba(0,0,0,.08)');ctx.fillStyle=bodyShade;round(ctx,x-width/2,topY,width,height,radius);ctx.fill();
  ctx.fillStyle='rgba(255,255,255,.72)';round(ctx,x-width/2+2,headY-4,width-4,3,1.5);ctx.fill();
   ctx.fillStyle=noteInk(n.pitch);ctx.font=`800 ${Math.max(11,Math.min(16,w/82))}px DM Sans`;
  ctx.textAlign='center';ctx.textBaseline='middle';
  if(noteEditingActive()&&selectedNoteIds.has(n.id)&&width>33&&height>20)ctx.fillText(displayPitchName(n.pitch),x,Math.max(topY+12,Math.min(headY-12,lineY-13)));
  ctx.restore();
  const impactSpan=.16*Math.max(.5,playbackSpeed);if((playing||recordingPlaying)&&dt<=.045*playbackSpeed&&dt>=-impactSpan)hitEffects.push({x,color,strength:1-clamp(Math.abs(dt)/impactSpan,0,1)});
  if(noteEditingActive()){
   const region={noteId:n.id,x:x-width/2,width,topY,headY,visibleTop:Math.max(0,topY),visibleBottom:Math.min(h,headY),pps:pixelsPerSecond};
   if(region.visibleBottom>region.visibleTop)noteHitRegions.push(region);
   if(selectedNoteIds.has(n.id)){
    ctx.save();ctx.strokeStyle='#fff';ctx.lineWidth=3;ctx.setLineDash([6,4]);round(ctx,x-width/2-3,topY-3,width+6,height+6,radius+2);ctx.stroke();ctx.setLineDash([]);
    const handleY=clamp(topY,6,h-6);ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(x,handleY,6,0,Math.PI*2);ctx.fill();ctx.strokeStyle=color;ctx.lineWidth=2;ctx.stroke();ctx.restore();
   }
  }
 }
 for(const cue of visibleTransposes())if(drawTransposeCue(ctx,cue,time,w,lineY,travel/lead))for(const pitch of all)keyEls.get(pitch)?.classList.add('active');
  // A single clear performance horizon, echoing the brass color of angklung bamboo fixtures.
 ctx.fillStyle='rgba(235,192,135,.12)';ctx.fillRect(0,lineY-9,w,20);
 ctx.shadowColor='#e9b77d';ctx.shadowBlur=13;ctx.fillStyle='#ecc28b';ctx.fillRect(0,lineY,w,3);ctx.shadowBlur=0;
 ctx.fillStyle='#e0bf91';ctx.font='700 10px DM Sans';ctx.textAlign='left';ctx.textBaseline='alphabetic';ctx.fillText('HIT',17,lineY-15);
 for(const effect of hitEffects)drawHitImpact(ctx,effect.x,lineY,effect.color,effect.strength);
  renderArrangement();
 if(q.size>3000)q.clear();
}
function round(c,x,y,w,h,r){c.beginPath();c.roundRect(x,y,w,h,r)}
function drawHitImpact(c,x,y,color,strength,scale=1){
 if(strength<=0)return;c.save();const radius=(22+22*strength)*scale,glow=c.createRadialGradient(x,y,0,x,y,radius);glow.addColorStop(0,`${color}f2`);glow.addColorStop(.28,`${color}8c`);glow.addColorStop(1,`${color}00`);c.globalAlpha=.35+.65*strength;c.fillStyle=glow;c.beginPath();c.arc(x,y,radius,0,Math.PI*2);c.fill();c.strokeStyle='#fff';c.lineWidth=(1.5+2.5*strength)*scale;c.beginPath();c.arc(x,y,(7+13*(1-strength))*scale,0,Math.PI*2);c.stroke();c.shadowColor=color;c.shadowBlur=24*scale;c.fillStyle='#fff';c.beginPath();c.arc(x,y,Math.max(2.5,4.5*strength)*scale,0,Math.PI*2);c.fill();c.restore();
}
liveSession=createLiveSession({
  getSnapshot:()=>({title:$('#songTitle').textContent||'Klung!',duration,playbackSpeed,notes:notes.map(note=>({pitch:note.pitch,start:note.start,duration:note.duration})),transposes:transposes.map(cue=>({start:cue.start,label:cueLabel(cue)}))}),
  getPosition:()=>time,
  getPlaybackRate:()=>playbackSpeed,
  isPlaying:()=>playing,
  onMasterPlay:()=>play(),
  saveHostProject:()=>{
    if(!notes.length)return;
    try{sessionStorage.setItem('klung:live-host-project:v1',JSON.stringify(projectPayload()))}catch(error){console.warn('Could not save live project for refresh',error)}
  },
  restoreHostProject:async()=>{
    const saved=sessionStorage.getItem('klung:live-host-project:v1');
    if(!saved)throw new Error('Live project could not be restored. Load the song again.');
    await loadProjectData(JSON.parse(saved));
  },
  clearHostProject:()=>sessionStorage.removeItem('klung:live-host-project:v1'),
  noteNames,
  noteColors:NOTE_COLORS,
  noteInk,
  allPitches:all,
});
requestAnimationFrame(render);
