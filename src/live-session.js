import { cueLabel } from './cue-label.js';
import QRCode from 'qrcode';
import {createRealtimeHub,realtimeConfigured} from './realtime-hub.js';
import {sessionRoute,newSessionCode,sessionUrl,findSessionMaster,isFourDigitCode,joinSessionUrl,isLegacyJoinSessionPath,createMissingSessionGuard} from './session-routing.js';
import {deliverSnapshotWithFallback} from './snapshot-delivery.js';
import {canonicalJson} from './canonical-json.js';

const MAX_PLAYERS=50,CHUNK_SIZE=40000;
const $=selector=>document.querySelector(selector);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const encoder=new TextEncoder();
const randomId=()=>crypto.randomUUID();

function toBase64Url(bytes){
  let s='';for(const n of bytes)s+=String.fromCharCode(n);
  return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
function fromBase64Url(value){
  const s=atob(value.replace(/-/g,'+').replace(/_/g,'/'));
  return Uint8Array.from(s,c=>c.charCodeAt(0));
}
async function createMasterKey(){
  const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const publicBytes=await crypto.subtle.exportKey('raw',pair.publicKey);
  return {signer:pair.privateKey,publicKey:toBase64Url(new Uint8Array(publicBytes)),privateJwk:await crypto.subtle.exportKey('jwk',pair.privateKey)};
}
async function createVerifier(key){
  const bytes=fromBase64Url(key);
  if(bytes.byteLength!==65)throw new Error('Invalid session link. Please scan the QR again.');
  return crypto.subtle.importKey('raw',bytes,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
}

const HOST_KEY='klung:live-host:v1', HEARTBEAT_MS=3000, MASTER_GRACE_MS=20000, FOREGROUND_GRACE_MS=5000;
function readHost(){try{
  const value=JSON.parse(sessionStorage.getItem(HOST_KEY)||'null');
  if(!value||!isFourDigitCode(value.code)||!value.id||!value.publicKey||!value.privateJwk)return null;
  if(value.lastActiveAt&&Date.now()-value.lastActiveAt>MASTER_GRACE_MS){sessionStorage.removeItem(HOST_KEY);return null}
  return value;
}catch{return null}}

export function createLiveSession({getSnapshot,getPosition,getPlaybackRate,isPlaying,onMasterPlay,saveHostProject,restoreHostProject,clearHostProject,noteNames,noteColors,noteInk,allPitches}){
  const route=sessionRoute(location.pathname,location.search),joinCode=route.code,joinKey=route.key;
  const isMobile=route.isPlayer,isJoinPage=route.isJoinPage;
  const storedHost=!isMobile&&!isJoinPage?readHost():null;
  const clientId=storedHost?.id||randomId();
  let role=isMobile?'mobile':null,room=null,code='',signer=null,publicKey='',verifier=null;
  let sessionPublicKey=joinKey,verifyingMaster=false,masterCodeConflict=false;
  let snapshot=null,snapshotVersion='',masterId=null,clockOffset=0,clockSamples=[],mobileSelection=new Set();
  let mobileTransport={playing:false,position:0,executeAt:0,playbackRate:1,status:'Waiting for master'};
  let mobileFrame=0,mobileLastFrame=0,wakeLock=null,joining=false;
  let transportSeq=Date.now()*1000,lastSeq=0,lastSyncAt=0,pendingTransport=null,masterTransport=null;
  let download=null,downloadQueue=new Set(),downloadTimer=null,clockTimer=null;
  let flushingSnapshots=false,expectedSnapshotVersion='',songRequestTimer=null;
  const outgoingTransfers=new Map();
  const peers=new Map(),pendingPings=new Map(),leaveTimers=new Map();
  let onlinePresence=new Set(),masterPresent=false,ending=false;
  let heartbeatTimer=null,watchdogTimer=null,lastMasterSignal=Date.now(),foregroundDeadline=0,waitingForMaster=false;
  function stopHeartbeat(){if(heartbeatTimer!==null)clearInterval(heartbeatTimer);heartbeatTimer=null}
  function stopWatchdog(){if(watchdogTimer!==null)clearInterval(watchdogTimer);watchdogTimer=null}
  function heartbeat(){
    if(role!=='master'||ending)return;
    try{const saved=JSON.parse(sessionStorage.getItem(HOST_KEY)||'null');if(saved?.code===code){saved.lastActiveAt=Date.now();sessionStorage.setItem(HOST_KEY,JSON.stringify(saved))}}catch{}
    if(liveConnected())void sendFromMaster('heartbeat',{version:snapshotVersion,masterNow:Date.now()}).catch(()=>{});
  }
  function startHeartbeat(){stopHeartbeat();heartbeat();heartbeatTimer=setInterval(heartbeat,HEARTBEAT_MS)}
  function checkMasterLease(){
    if(ending||role!=='mobile'||document.visibilityState==='hidden')return;
    const now=Date.now(),deadline=Math.max(lastMasterSignal+MASTER_GRACE_MS,foregroundDeadline);
    if(now>=deadline)returnToJoin('The master has left this session. Enter a new code to join.');
    else if(now-lastMasterSignal>=HEARTBEAT_MS*3)waitForMaster();
  }
  function startWatchdog(){stopWatchdog();lastMasterSignal=Date.now();watchdogTimer=setInterval(checkMasterLease,1000)}
  function noteMasterSignal(){
    lastMasterSignal=Date.now();
    const wasWaiting=waitingForMaster;waitingForMaster=false;
    if(wasWaiting&&liveConnected()){sayHello();if(snapshot)void startClockSync()}
  }
  function returnToJoin(message){
    if(ending)return;ending=true;stopWatchdog();stopHeartbeat();missingSessionGuard.stop();
    if(songRequestTimer)clearInterval(songRequestTimer);if(clockTimer)clearTimeout(clockTimer);
    cancelAnimationFrame(mobileFrame);void wakeLock?.release().catch(()=>{});
    mobileTransport.playing=false;room?.close();room=null;
    try{localStorage.removeItem(savedNotesKey());sessionStorage.setItem('klung:join-feedback',message)}catch{}
    location.replace(joinSessionUrl(location.origin));
  }
  function waitForMaster(){
    if(ending||waitingForMaster)return;
    waitingForMaster=true;mobileTransport.playing=false;mobileTransport.status='RECONNECTING TO MASTER';
    if(!$('#mobileCue').hidden)setMobileStatus('RECONNECTING TO MASTER',true);
  }
  const mobileTimeline=$('#mobileTimeline'),mobileTimelineContext=mobileTimeline?.getContext('2d');
  const displayedName=pitch=>noteNames[((pitch%12)+12)%12];
  const liveConnected=()=>room?.connected()===true;
  const missingSessionGuard=createMissingSessionGuard({
    isConnected:liveConnected,
    onMissing:()=>{
      // A pairing code is active only while its master is present.
      // Store a one-time explanation, but keep the URL exactly /joinsession.
      try{sessionStorage.setItem('klung:join-feedback',
        'No live session found for code '+joinCode+'. Check the code and try again.')}catch{}
      location.replace(new URL('/joinsession',location.origin).toString());
    }
  });
  // A returning player keeps their Ready selection for this exact QR/session.
  // No account is needed. A new QR/public key cannot accidentally reuse it.
  const savedNotesKey=()=>`klung:ready:v1:${joinCode}:${sessionPublicKey}`;
  function savedNotes(){
    try{
      const record=JSON.parse(localStorage.getItem(savedNotesKey())||'null');
      if(!record?.ready||!Array.isArray(record.pitches))return null;
      return [...new Set(record.pitches.map(Number).filter(Number.isInteger))].slice(0,12);
    }catch{return null}
  }
  function saveReadyNotes(){
    try{
      localStorage.setItem(savedNotesKey(),JSON.stringify({
        ready:true,pitches:[...mobileSelection],savedAt:Date.now()
      }));
    }catch{/* Private mode may not allow persistent storage. */}
  }
  function restoreReadyNotes(){
    if(!snapshot)return false;
    const stored=savedNotes();
    if(!stored?.length)return false;
    const valid=new Set(Array.isArray(allPitches)&&allPitches.length
      ?allPitches:snapshot.notes.map(note=>note.pitch));
    mobileSelection=new Set(stored.filter(pitch=>valid.has(pitch)));
    return mobileSelection.size>0;
  }

  function joinUrl(){return joinSessionUrl(location.origin)}
  function showConnectionError(message){
    if(role==='mobile'){
      closeMobileNoteMenu();
      $('#mobileConnect').hidden=false;$('#mobileNotePicker').hidden=true;$('#mobileCue').hidden=true;
      $('#mobileConnectTitle').textContent='Could not connect';$('#mobileConnectText').textContent=message;
      $('#mobileReconnect').hidden=false;
    }else $('#info').textContent=message;
  }
  async function sendFromMaster(kind,data={},recipient=null){
    if(!liveConnected()||!signer)return false;
    const unsigned={kind,source:clientId,...data};
    const bytes=encoder.encode(canonicalJson(unsigned));
    const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},signer,bytes);
    const signed={...unsigned,signature:toBase64Url(new Uint8Array(signature))};
    if(!liveConnected())return false;
    return recipient?room.sendDirect(kind,signed,recipient):room.send(kind,signed);
  }
  async function verifyFromMaster(data){
    if(!verifier||typeof data?.signature!=='string'||!data.source)return false;
    const {signature,...unsigned}=data;
    try{
      return await crypto.subtle.verify(
        {name:'ECDSA',hash:'SHA-256'},verifier,fromBase64Url(signature),
        encoder.encode(canonicalJson(unsigned))
      );
    }catch{return false}
  }
  function sendFromPlayer(kind,data={}){
    return room?.send(kind,{...data,source:clientId})===true;
  }
  function sayHello(){
    const isReady=Boolean(mobileSelection.size&&(snapshot||expectedSnapshotVersion));
    sendFromPlayer('hello',{
      version:snapshotVersion||null,device:'Mobile player',
      pitches:isReady?[...mobileSelection]:[]
    });
  }
  function updateOwnPresence(){
    room?.setPresence({id:clientId,role,publicKey:role==='master'?publicKey:undefined,
      ready:Boolean(mobileSelection.size)&&!$('#mobileCue').hidden,
      pitches:[...mobileSelection].slice(0,12)});
  }
  function renderMasterPlayers(){
    const online=[...peers.values()];
    const ready=online.filter(p=>p.ready).length;
    $('#livePlayerCount').textContent=online.length+'/'+MAX_PLAYERS+' connected · '+ready+' ready';
    $('#liveSessionPlay').disabled=masterCodeConflict;
    const list=$('#livePlayerList');
    if(!online.length){list.innerHTML='<small>Waiting for players…</small>';return}
    list.replaceChildren(...online.map(player=>{
      const row=document.createElement('div');row.className='live-player-row';
      const colors=(player.selection||[]).map(pitch=>'<b style="background:'+noteColors[((pitch%12)+12)%12]+'"></b>').join('');
      row.innerHTML='<i></i><strong>Player '+player.number+'</strong><small>'+(player.ready?'READY':'CHOOSING')+
        '</small><span>'+colors+(player.selection||[]).map(pitch=>displayedName(pitch)).join(' · ')+'</span>';
      return row;
    }));
  }
  function onPresence(list){
    if(ending)return;
    if(role==='master'){
      // A four-digit code can collide with an existing live master. Never play over
      // somebody else's room. Tell the host to end and generate a fresh code.
      masterCodeConflict=list.some(p=>p.role==='master'&&p.id!==clientId);
      if(masterCodeConflict)$('#info').textContent='This session code is already in use. End the session and start another one.';
      onlinePresence=new Set(list.filter(p=>p.role==='mobile'&&typeof p.id==='string').map(p=>p.id));
      for(const [id] of peers){
        if(onlinePresence.has(id)){
          const timer=leaveTimers.get(id);
          if(timer)clearTimeout(timer);
          leaveTimers.delete(id);
        }else if(!leaveTimers.has(id)){
          // Presence can briefly disappear during refresh. Remove only after grace.
          leaveTimers.set(id,setTimeout(()=>{
            leaveTimers.delete(id);
            if(!onlinePresence.has(id)){peers.delete(id);renderMasterPlayers()}
          },3000));
        }
      }
      renderMasterPlayers();
    }else if(role==='mobile'){
      const discovered=findSessionMaster(list);
      if(discovered.status==='conflict'){
        missingSessionGuard.markFound();
        // Multiple masters sharing a short code is ambiguous: reject, never guess.
        masterCodeConflict=true;
        showConnectionError('Two masters are using this code. Ask the master to start a new session.');
        return;
      }
      if(discovered.status==='found'){
        missingSessionGuard.markFound();
        if((sessionPublicKey&&discovered.key!==sessionPublicKey)||
           (masterId&&discovered.id!==masterId)){
          masterCodeConflict=true;
          returnToJoin('The original master has left. Enter the new session code.');
          return;
        }
        const reappeared=!masterPresent;masterPresent=true;
        if(reappeared&&verifier&&!masterCodeConflict){sayHello();if(snapshot)void startClockSync()}
        if(!verifier&&!verifyingMaster&&!masterCodeConflict){
          verifyingMaster=true;masterId=discovered.id;sessionPublicKey=discovered.key;
          void createVerifier(discovered.key).then(key=>{
            if(role!=='mobile'||masterCodeConflict)return;
            verifier=key;
            if(liveConnected()){
              $('#mobileConnectTitle').textContent='Connected · loading song…';
              $('#mobileConnectText').textContent='Downloading notes from the master.';
              sayHello();
            }
          }).catch(error=>showConnectionError('Invalid master session key: '+error.message))
            .finally(()=>{verifyingMaster=false});
        }
      }else if(masterId){
        masterPresent=false;waitForMaster();
      }
    }
  }
  function onReady(){
    if(ending)return;
    updateOwnPresence();
    if(role==='mobile'){
      onPresence(room?.getPresence()||[]);
      if(isFourDigitCode(joinCode)&&!joinKey)missingSessionGuard.start();
      $('#mobileConnectTitle').textContent='Connected · loading song…';
      $('#mobileConnectText').textContent='Downloading the note timeline once.';
      $('#mobileReconnect').hidden=true;
      if(verifier)sayHello();
      else {
        $('#mobileConnectTitle').textContent='Finding master…';
        $('#mobileConnectText').textContent='Looking for the host of room '+joinCode+'.';
      }
      if(snapshot){
        if(mobileSelection.size){$('#mobileConnect').hidden=true;$('#mobileCue').hidden=false}
        void startClockSync();
      }
    }else{
      $('#info').textContent='Live session connected. Players can scan the QR.';
      renderMasterPlayers();
      // A reloaded master has the same signing key and room. Ask phones to re-register.
      void sendFromMaster('resume',{version:snapshotVersion});
      startHeartbeat();
      if(downloadQueue.size)queueSnapshotFlush();
    }
  }
  function onDisconnect(){
    if(ending)return;
    if(role==='mobile'){
      masterPresent=false;missingSessionGuard.stop();waitForMaster();
      if(!snapshot){
        $('#mobileConnectTitle').textContent='Reconnecting…';
        $('#mobileConnectText').textContent='Trying to reach the session relay.';
      }else if(!$('#mobileCue').hidden&&!mobileTransport.playing){
        closeMobileNoteMenu();
        $('#mobileCue').hidden=true;$('#mobileConnect').hidden=false;
        $('#mobileConnectTitle').textContent='Reconnecting…';
        $('#mobileConnectText').textContent='Song is saved locally. Restoring master controls.';
      }
      $('#mobileReconnect').hidden=false;
    }else $('#info').textContent='Live relay disconnected. Reconnecting automatically…';
  }
  function connect(sessionCode){
    room?.close();
    room=createRealtimeHub({
      code:sessionCode,clientId,role,onReady,onPresence,onDisconnect,
      onError:message=>showConnectionError(String(message)),
      onEvent:data=>{void handleMessage(data)}
    });
    return room.firstConnection;
  }
  async function handleMessage(data){
    if(!data||typeof data.kind!=='string')return;
    if(role==='master'){
      const id=String(data.source||'');
      if(!id||id===clientId)return;
      if(data.kind==='hello'){
        if(!peers.has(id)&&peers.size>=MAX_PLAYERS){
          await sendFromMaster('room-full',{target:id});return;
        }
        const player=peers.get(id)||{number:peers.size+1,selection:[],ready:false};
        if(Array.isArray(data.pitches)){
          player.selection=[...new Set(data.pitches.map(Number).filter(Number.isInteger))].slice(0,12);
          player.ready=player.selection.length>0;
        }
        player.lastSeen=Date.now();peers.set(id,player);
        if(leaveTimers.has(id)){clearTimeout(leaveTimers.get(id));leaveTimers.delete(id)}
        renderMasterPlayers();
        if(data.version!==snapshotVersion)queueSnapshot(id);
        else void sendCurrentTransport([id]);
      }else if(data.kind==='snapshot-ack'&&peers.has(id)){
        const transfer=outgoingTransfers.get(id);
        if(transfer&&transfer.transferId===data.transferId&&transfer.version===data.version){
          transfer.acknowledged=true;
          for(const notify of transfer.waiters)notify(true);
          transfer.waiters.clear();
        }
      }else if(data.kind==='ready'&&peers.has(id)){
        const player=peers.get(id);
        player.selection=Array.isArray(data.pitches)?[...new Set(data.pitches.map(Number).filter(Number.isInteger))].slice(0,12):[];
        player.ready=player.selection.length>0;player.lastSeen=Date.now();renderMasterPlayers();
        void sendCurrentTransport([id]);
      }else if(data.kind==='ping'&&peers.has(id)){
        void sendFromMaster('pong',{target:id,id:data.id,clientSent:data.clientSent,masterNow:Date.now()});
      }else if(data.kind==='bye'){
        peers.delete(id);renderMasterPlayers();
      }
      return;
    }
    if(ending||role!=='mobile'||!await verifyFromMaster(data))return;
    if(masterId&&data.source!==masterId)return;
    if(data.target&&data.target!==clientId&&!Array.isArray(data.target))return;
    if(Array.isArray(data.target)&&!data.target.includes(clientId))return;
    if(data.kind==='ended'){returnToJoin('The master has ended this session. Enter a new code to join.');return}
    noteMasterSignal();
    // A signed heartbeat proves the host is actually alive even if Presence is stale.
    // It also repairs a missed resume/song-change packet.
    if(data.kind==='heartbeat'&&(!data.version||data.version===snapshotVersion||data.version===expectedSnapshotVersion))return;
    if(data.kind==='resume'&&data.version===snapshotVersion&&snapshot){
      sayHello();void startClockSync();return;
    }
    if(data.kind==='snapshot-updated'||data.kind==='resume'||data.kind==='heartbeat'){
      if(typeof data.version!=='string'||!data.version||
         data.version===snapshotVersion||data.version===expectedSnapshotVersion)return;
      // A new song replaces the cached notes, but players keep their assigned pitches.
      expectedSnapshotVersion=data.version;
      closeMobileNoteMenu();
      snapshot=null;download=null;pendingTransport=null;clockSamples=[];
      mobileTransport={playing:false,position:0,executeAt:0,playbackRate:1,status:'Updating song'};
      $('#mobileCue').hidden=true;$('#mobileNotePicker').hidden=true;$('#mobileConnect').hidden=false;
      $('#mobileConnectTitle').textContent='Updating song…';
      $('#mobileConnectText').textContent='Downloading the latest notes for this phone.';
      sayHello(); // Request the new version; the master will reply privately.
      return;
    }
    if(data.kind==='snapshot-chunk'){
      receiveChunk(data);return;
    }
    if(data.kind==='transport'){
      // Join/rejoin: don't calculate song time with an unsynchronized device clock.
      // Keep only the newest command until a signed master pong establishes the offset.
      if(!snapshot||!clockSamples.length){
        if(!pendingTransport||Number(data.sequence)>Number(pendingTransport.sequence)){
          pendingTransport=data;
        }
        if(snapshot&&!$('#mobileCue').hidden)setMobileStatus('SYNCING WITH MASTER');
        return;
      }
      applyMobileTransport(data);return;
    }
    if(data.kind==='pong'){
      if(masterId&&data.source!==masterId)return;
      const sent=pendingPings.get(data.id);
      if(sent===undefined)return;
      pendingPings.delete(data.id);
      const localNow=Date.now(),rtt=Math.max(0,localNow-sent);
      clockSamples.push({rtt,offset:Number(data.masterNow)+rtt/2-localNow});
      clockSamples.sort((a,b)=>a.rtt-b.rtt);
      const samples=clockSamples.slice(0,Math.min(3,clockSamples.length));
      clockOffset=samples.reduce((sum,s)=>sum+s.offset,0)/samples.length;
      if(pendingTransport&&snapshot){
        const latest=pendingTransport;pendingTransport=null;
        applyMobileTransport(latest);
      }
      return;
    }
    if(data.kind==='room-full'){showConnectionError('Room is full. Maximum 50 players.');return}

  }
  function queueSnapshotFlush(delay=350){
    if(downloadTimer)clearTimeout(downloadTimer);
    downloadTimer=setTimeout(()=>{downloadTimer=null;void flushSnapshots()},delay);
  }
  function queueSnapshot(id){
    if(!id||!peers.has(id)||outgoingTransfers.has(id))return;
    downloadQueue.add(id);
    if(!flushingSnapshots)queueSnapshotFlush();
  }
  function waitForReceipt(transfer,timeoutMs){
    if(transfer.acknowledged)return Promise.resolve(true);
    return new Promise(resolve=>{
      const listener=received=>{clearTimeout(timer);resolve(received)};
      const timer=setTimeout(()=>{
        transfer.waiters.delete(listener);resolve(false);
      },timeoutMs);
      transfer.waiters.add(listener);
    });
  }
  async function sendSnapshotToPlayer(id){
    if(!peers.has(id)||!liveConnected())return true;
    const version=snapshotVersion;
    const serialized=JSON.stringify({...getSnapshot(),version});
    const total=Math.max(1,Math.ceil(serialized.length/CHUNK_SIZE));
    const transferId=randomId();
    const transfer={id,transferId,version,acknowledged:false,waiters:new Set()};
    outgoingTransfers.set(id,transfer);
    try{
      const chunks=Array.from({length:total},(_,index)=>({
        target:id,transferId,version,index,total,
        chunk:serialized.slice(index*CHUNK_SIZE,(index+1)*CHUNK_SIZE)
      }));
      // HTTP 202 only means Supabase accepted the request. Use an ACK from
      // the phone, and fall back to the room topic if targeted delivery stalls.
      const delivery=await deliverSnapshotWithFallback({
        packets:chunks,
        sendTargeted:packet=>sendFromMaster('snapshot-chunk',packet,id),
        sendFallback:packet=>sendFromMaster('snapshot-chunk',packet),
        waitForReceipt:timeout=>waitForReceipt(transfer,timeout),
        isValid:()=>liveConnected()&&peers.has(id)&&snapshotVersion===version,
        pause:()=>wait(60)
      });
      if(!delivery.ok){
        console.warn('Phone did not acknowledge song download',id);
        return false; // The retry queue handles temporary packet loss.
      }
      if(snapshotVersion===version)await sendCurrentTransport([id]);
      return true;
    }finally{
      if(outgoingTransfers.get(id)===transfer)outgoingTransfers.delete(id);
      for(const notify of transfer.waiters)notify(false);
      transfer.waiters.clear();
    }
  }
  async function flushSnapshots(){
    if(flushingSnapshots||!liveConnected()||role!=='master')return;
    flushingSnapshots=true;
    try{
      while(downloadQueue.size&&liveConnected()&&role==='master'){
        // Four simultaneous targeted transfers at most, even when 50 phones join.
        const targets=[...downloadQueue].slice(0,4);
        for(const id of targets)downloadQueue.delete(id);
        const results=await Promise.all(targets.map(async id=>{
          try{return {id,ok:await sendSnapshotToPlayer(id)}}
          catch(error){console.warn('Song transfer failed',error);return {id,ok:false}}
        }));
        const failed=results.filter(result=>!result.ok);
        if(failed.length){
          for(const {id} of failed)downloadQueue.add(id);
          break; // Avoid a tight retry loop when the relay is unavailable.
        }
      }
    }finally{
      flushingSnapshots=false;
      if(downloadQueue.size&&liveConnected()&&role==='master')queueSnapshotFlush(1500);
    }
  }
  function receiveChunk(data){
    if(!Number.isInteger(data.index)||!Number.isInteger(data.total)||data.total<1||data.total>300||
      data.index<0||data.index>=data.total||typeof data.chunk!=='string'||data.chunk.length>CHUNK_SIZE)return;
    if(expectedSnapshotVersion&&data.version!==expectedSnapshotVersion)return;
    if(data.version===snapshotVersion&&snapshot)return;
    if(!download||download.id!==data.transferId){
      // Chunks may arrive slightly out of order; assemble by index.
      download={id:data.transferId,total:data.total,parts:new Array(data.total),received:0};
      if(!snapshot){$('#mobileConnectTitle').textContent='Downloading song…';$('#mobileConnect').hidden=false;}
    }
    if(download.total!==data.total||download.parts[data.index]!==undefined)return;
    download.parts[data.index]=data.chunk;download.received++;
    if(!snapshot)$('#mobileConnectText').textContent=Math.round(100*download.received/download.total)+'% of the song loaded';
    if(download.received!==download.total)return;
    try{
      const incoming=JSON.parse(download.parts.join(''));
      if(!Array.isArray(incoming.notes)||!Number.isFinite(Number(incoming.duration)))throw new Error('Invalid song');
      snapshot=incoming;snapshotVersion=data.version;expectedSnapshotVersion='';masterId=data.source;
      download=null;
      // ACK the exact transfer so the master can tell accepted HTTP from
      // an actually completed phone download.
      sendFromPlayer('snapshot-ack',{version:snapshotVersion,transferId:data.transferId});
      // First visit: choose notes. Returning visit: auto-restore Ready and catch up.
      if(restoreReadyNotes())void readyMobile({restored:true});
      else showMobilePicker();
      // Master responds with its CURRENT playback position, even during a song.
      // Hold that command until clock synchronization has finished.
      sayHello();
      void startClockSync();
    }catch(error){
      download=null;
      showConnectionError('Song download failed. Tap RECONNECT.');
      console.warn('Invalid song transfer',error);
    }
  }
  function currentTransport(){
    if(masterTransport?.command==='play'&&Date.now()<masterTransport.executeAt)return masterTransport;
    return {command:'sync',position:getPosition(),playing:isPlaying(),
      playbackRate:Number(getPlaybackRate?.())||1,masterNow:Date.now(),sequence:++transportSeq};
  }
  function sendCurrentTransport(target=null){
    return sendFromMaster('transport',{...currentTransport(),target});
  }
  async function startClockSync(){
    if(!liveConnected()||!snapshot)return;
    if(clockTimer)clearTimeout(clockTimer);
    clockSamples=[];
    for(let i=0;i<4;i++){
      if(!liveConnected())return;
      const id=randomId(),sent=Date.now();
      pendingPings.set(id,sent);
      sendFromPlayer('ping',{id,clientSent:sent});
      await wait(500);
    }
    clockTimer=setTimeout(()=>{void startClockSync()},120000);
  }
  async function host({resume=false}={}){
    if(room&&role==='master'){$('#liveSessionModal').hidden=false;return}
    if(joining)return;
    if(!realtimeConfigured()){
      $('#info').textContent='Klung Realtime not configured. Set the two Vercel Supabase public variables.';
      return;
    }
    joining=true;ending=false;role='master';snapshotVersion=randomId();masterCodeConflict=false;
    const previous=readHost();
    try{
      if(previous){
        code=previous.code;publicKey=previous.publicKey;
        signer=await crypto.subtle.importKey('jwk',previous.privateJwk,{name:'ECDSA',namedCurve:'P-256'},true,['sign']);
        if(resume&&restoreHostProject)await restoreHostProject();
      }else{
        code=newSessionCode();const credentials=await createMasterKey();signer=credentials.signer;publicKey=credentials.publicKey;
        sessionStorage.setItem(HOST_KEY,JSON.stringify({code,id:clientId,publicKey,privateJwk:credentials.privateJwk,lastActiveAt:Date.now()}));
      }
      saveHostProject?.();
      await connect(code);
      const url=joinUrl();
      $('#liveSessionCode').textContent=code;
      $('#liveSessionLink').value=url;
      $('#liveSessionModal').hidden=false;$('#hostSession').classList.add('active');
      $('#hostSession').innerHTML='<span>●</span> LIVE';
      await QRCode.toCanvas($('#liveSessionQr'),url,{width:260,margin:1,errorCorrectionLevel:'M',
        color:{dark:'#14211fff',light:'#ffffffff'}});
      renderMasterPlayers();
    }catch(error){
      stopHeartbeat();room?.close();room=null;role=null;$('#info').textContent='Could not start session: '+error.message;
    }finally{joining=false}
  }
  async function end(){
    if(role==='master'){
      if(ending)return;ending=true;stopHeartbeat();
      try{sessionStorage.removeItem(HOST_KEY);clearHostProject?.()}catch{}
      try{await sendFromMaster('ended');await wait(200);await sendFromMaster('ended');await wait(200)}catch{}
    }
    else if(role==='mobile')sendFromPlayer('bye');
    room?.close();room=null;code='';masterId=null;snapshot=null;peers.clear();
    for(const timer of leaveTimers.values())clearTimeout(timer);
    leaveTimers.clear();onlinePresence.clear();
    if(downloadTimer)clearTimeout(downloadTimer);
    if(clockTimer)clearTimeout(clockTimer);
    if(songRequestTimer)clearInterval(songRequestTimer);
    missingSessionGuard.stop();
    for(const transfer of outgoingTransfers.values()){
      for(const notify of transfer.waiters)notify(false);
      transfer.waiters.clear();
    }
    outgoingTransfers.clear();
    role=isMobile?'mobile':null;masterCodeConflict=false;ending=false;
    $('#liveSessionModal').hidden=true;
    $('#hostSession')?.classList.remove('active');
    if($('#hostSession'))$('#hostSession').innerHTML='<span>⌁</span> MOBILE';
  }
  function preparePlay(position){
    if(masterCodeConflict)return {blocked:true,message:'Session code is also used by another master. End this room and start a new one.'};
    if(!liveConnected()||role!=='master'||!peers.size)return null;
    const executeAt=Date.now()+3500;
    masterTransport={command:'play',position,executeAt,
      playbackRate:Number(getPlaybackRate?.())||1,sequence:++transportSeq};
    void sendFromMaster('transport',masterTransport);
    return {blocked:false,executeAt};
  }
  function broadcastPause(position){
    if(!liveConnected()||role!=='master')return;
    masterTransport={command:'pause',position,playing:false,
      playbackRate:Number(getPlaybackRate?.())||1,sequence:++transportSeq,masterNow:Date.now()};
    void sendFromMaster('transport',masterTransport);
  }
  function broadcastSeek(position,playing){
    if(!liveConnected()||role!=='master')return;
    masterTransport={command:'sync',position,playing:Boolean(playing),playbackRate:Number(getPlaybackRate?.())||1,
      masterNow:Date.now(),sequence:++transportSeq};
    void sendFromMaster('transport',masterTransport);
  }
  function broadcastSync(position){
    // Mobile animates locally; do not stream the playhead 30x per minute.
    if(!liveConnected()||Date.now()-lastSyncAt<30000)return;
    lastSyncAt=Date.now();broadcastSeek(position,true);
  }
  function refresh(){
    if(role!=='master'||ending)return;
    saveHostProject?.();
    snapshotVersion=randomId();
    if(!liveConnected())return;
    // Tell all phones the song changed; each downloads it on its own topic.
    void sendFromMaster('snapshot-updated',{version:snapshotVersion});
    void sendCurrentTransport();
    renderMasterPlayers();
  }

  let draftSelection=null;
  function closeMobileNoteMenu({focus=false}={}){
    draftSelection=null;
    $('#mobileNoteMenu').hidden=true;
    $('#mobileNoteMenuToggle').setAttribute('aria-expanded','false');
    if(focus)$('#mobileNoteMenuToggle').focus();
  }
  function fillMobileNoteChoices(choices,selection,action){
    const counts=new Map();
    for(const note of snapshot.notes)counts.set(note.pitch,(counts.get(note.pitch)||0)+1);
    const pitches=Array.isArray(allPitches)&&allPitches.length?[...allPitches]:[...counts.keys()].sort((a,b)=>a-b);
    const available=new Set(pitches);
    for(const pitch of selection)if(!available.has(pitch))selection.delete(pitch);
    action.disabled=!selection.size;
    choices.replaceChildren(...pitches.map(pitch=>{
      const count=counts.get(pitch)||0,button=document.createElement('button');
      button.type='button';button.className='mobile-note-choice';
      button.classList.toggle('unused',!count);
      button.style.setProperty('--note-color',noteColors[pitch%12]);
      button.style.setProperty('--note-ink',noteInk(pitch));
      button.dataset.pitch=String(pitch);
      button.innerHTML=`${displayedName(pitch)}<small>${count} NOTES</small>`;
      const reflect=()=>{
        button.classList.toggle('selected',selection.has(pitch));
        button.setAttribute('aria-pressed',String(selection.has(pitch)));
        action.disabled=!selection.size;
      };
      button.onclick=()=>{selection.has(pitch)?selection.delete(pitch):selection.add(pitch);reflect()};
      reflect();return button;
    }));
  }
  function openMobileNoteMenu(){
    if(!snapshot||$('#mobileCue').hidden)return;
    draftSelection=new Set(mobileSelection);
    fillMobileNoteChoices($('#mobileEditNoteChoices'),draftSelection,$('#mobileApplyNotes'));
    $('#mobileNoteMenu').hidden=false;
    $('#mobileNoteMenuToggle').setAttribute('aria-expanded','true');
    $('#mobileCancelNotes').focus();
  }
  function applyMobileNoteMenu(){
    if(!snapshot||!draftSelection?.size)return;
    mobileSelection=new Set(draftSelection);
    saveReadyNotes();
    updateOwnPresence();
    sendFromPlayer('ready',{pitches:[...mobileSelection]});
    closeMobileNoteMenu({focus:true});
    // Do not reset transport, request fullscreen, or restart the animation loop.
  }
  function showMobilePicker(){
    if(!snapshot)return;
    closeMobileNoteMenu();
    $('#mobileConnect').hidden=true;$('#mobileCue').hidden=true;$('#mobileNotePicker').hidden=false;
    fillMobileNoteChoices($('#mobileNoteChoices'),mobileSelection,$('#mobileReady'));
  }

  async function readyMobile({restored=false}={}){
    if(!mobileSelection.size||!snapshot)return;
    saveReadyNotes();
    closeMobileNoteMenu();
    $('#mobileNotePicker').hidden=true;$('#mobileConnect').hidden=true;$('#mobileCue').hidden=false;
    setMobileStatus(restored?'SYNCING WITH MASTER':liveConnected()?'WAITING FOR MASTER':'OFFLINE');
    updateOwnPresence();
    sendFromPlayer('ready',{pitches:[...mobileSelection]});
    try{wakeLock=await navigator.wakeLock?.request('screen')}catch{}
    // Browser fullscreen requires a direct tap. Don't request it on auto-restore.
    if(!restored){try{await document.documentElement.requestFullscreen?.()}catch{}}
    cancelAnimationFrame(mobileFrame);mobileFrame=requestAnimationFrame(renderMobileCue);
  }

  function setMobileStatus(label,disconnected=false){const cue=$('#mobileCue');$('#mobileCueStatus').textContent=label;cue.classList.toggle('disconnected',disconnected);cue.classList.remove('playing');cue.style.background='#0d1715'}
  function applyMobileTransport(data){
    const sequence=Number(data.sequence)||0;
    if(sequence<=lastSeq||!clockSamples.length)return;
    lastSeq=sequence;
    const playbackRate=Math.max(.1,Number(data.playbackRate)||Number(snapshot?.playbackSpeed)||1);
    if(data.command==='play'){
      mobileTransport={playing:true,position:Number(data.position)||0,
        executeAt:Number(data.executeAt)||Date.now()+clockOffset,playbackRate,status:'Get ready'};
      $('#mobileCue').classList.add('playing');return;
    }
    if(data.command==='pause'){
      mobileTransport={playing:false,position:Number(data.position)||0,executeAt:0,
        playbackRate,status:'PAUSED BY MASTER'};
      setMobileStatus('PAUSED BY MASTER');return;
    }
    if(data.command==='sync'){
      const masterNow=Date.now()+clockOffset;
      const elapsed=data.playing?Math.max(0,(masterNow-(Number(data.masterNow)||masterNow))/1000):0;
      const corrected=(Number(data.position)||0)+elapsed*playbackRate;
      mobileTransport={playing:Boolean(data.playing),position:corrected,executeAt:masterNow,
        playbackRate,status:data.playing?'Playing':'Waiting for master'};
      if(!data.playing)setMobileStatus('WAITING FOR MASTER');
    }
  }

  function renderMobileTimeline(timeline){
    if(!snapshot||!mobileTimelineContext)return false;const bounds=mobileTimeline.getBoundingClientRect(),dpr=Math.min(window.devicePixelRatio||1,2),width=bounds.width,height=bounds.height;if(!width||!height)return false;
    if(mobileTimeline.width!==Math.round(width*dpr)||mobileTimeline.height!==Math.round(height*dpr)){mobileTimeline.width=Math.round(width*dpr);mobileTimeline.height=Math.round(height*dpr)}
    const selectedPitches=[...mobileSelection].sort((a,b)=>a-b),laneByPitch=new Map(selectedPitches.map((pitch,index)=>[pitch,index])),activePitches=new Set(),hitEffects=[],c=mobileTimelineContext,laneWidth=width/Math.max(1,selectedPitches.length),top=58,hitY=Math.max(top+120,height-92),travel=hitY-top,lookAhead=4;c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,width,height);if(!selectedPitches.length)return false;
    for(let lane=0;lane<selectedPitches.length;lane++){if(lane%2===0){c.fillStyle='rgba(255,255,255,.022)';c.fillRect(lane*laneWidth,top,laneWidth,hitY-top)}c.strokeStyle='rgba(255,255,255,.075)';c.beginPath();c.moveTo(lane*laneWidth+.5,top);c.lineTo(lane*laneWidth+.5,hitY+27);c.stroke()}
    for(const note of snapshot.notes){
      if(!mobileSelection.has(note.pitch))continue;const delta=note.start-timeline,duration=Math.max(.08,Number(note.duration)||.08);if(delta>lookAhead||delta<-duration-.18)continue;const lane=laneByPitch.get(note.pitch),gap=Math.min(12,Math.max(3,laneWidth*.035)),x=lane*laneWidth+gap,headY=hitY-delta/lookAhead*travel,noteHeight=Math.max(18,duration/lookAhead*travel),noteWidth=Math.max(12,laneWidth-gap*2),y=headY-noteHeight,color=noteColors[((note.pitch%12)+12)%12],active=delta<=.035&&delta>=-duration;if(active)activePitches.add(note.pitch);if(delta<=.045&&delta>=-.16)hitEffects.push({x:x+noteWidth/2,color,strength:1-Math.min(1,Math.abs(delta)/.16)});c.save();c.globalAlpha=active?1:delta>0?.48:.18;c.fillStyle=color;if(active){c.shadowColor=color;c.shadowBlur=34}c.beginPath();c.roundRect(x,y,noteWidth,noteHeight,Math.min(10,noteHeight/2));c.fill();c.shadowBlur=0;c.strokeStyle=active?'#fff':'rgba(255,255,255,.7)';c.lineWidth=active?4:1.5;c.stroke();if(noteWidth>=36&&noteHeight>=18){const label=active?'Klung!':displayedName(note.pitch),fontSize=Math.max(11,Math.min(active?30:25,noteWidth/(active?6:3.8))),labelY=active?Math.max(y+10,Math.min(headY-10,hitY-16)):Math.max(y+10,headY-11);c.fillStyle=noteInk(note.pitch);c.font=`900 ${fontSize}px sans-serif`;c.textAlign='center';c.textBaseline='middle';c.fillText(label,x+noteWidth/2,labelY)}c.restore();
    }
    // Transpose is a visual all-player cue; it does not generate piano notes.
    const transposeCues=Array.isArray(snapshot.transposes)?snapshot.transposes:[];
    let transposeActive=false;
    for(const cue of transposeCues){
      const delta=Number(cue.start)-timeline,seconds=.9;
      if(!Number.isFinite(delta)||delta>lookAhead||delta<-seconds)continue;
      const cueHead=hitY-delta/lookAhead*travel,cueHeight=Math.max(35,seconds/lookAhead*travel),cueTop=cueHead-cueHeight,active=delta<=.05&&delta>=-seconds;
      transposeActive ||= active;
      c.save();c.beginPath();c.rect(0,top,width,Math.max(0,hitY-top+30));c.clip();
      c.globalAlpha=active?.96:delta>0?.62:.32;
      c.fillStyle='rgba(255,207,82,.36)';c.fillRect(0,cueTop,width,cueHeight);c.strokeStyle='#ffcf52';c.lineWidth=3;c.strokeRect(1,cueTop,width-2,cueHeight);
      c.shadowColor='#ffcf52';c.shadowBlur=active?30:8;c.font=`900 ${Math.max(16,Math.min(28,width/15))}px sans-serif`;c.textAlign='center';c.textBaseline='middle';c.fillStyle='#fff2b9';c.fillText(cueLabel(cue),width/2,(cueTop+cueHead)/2,Math.max(28,width-28));c.restore();
    }
    if(transposeActive)for(const pitch of selectedPitches)activePitches.add(pitch);
    c.shadowColor='#ffcf52';c.shadowBlur=10;c.fillStyle='#ffcf52';c.fillRect(0,hitY,width,3);c.shadowBlur=0;
    for(const effect of hitEffects){const radius=24+25*effect.strength,glow=c.createRadialGradient(effect.x,hitY,0,effect.x,hitY,radius);glow.addColorStop(0,`${effect.color}f2`);glow.addColorStop(.28,`${effect.color}8c`);glow.addColorStop(1,`${effect.color}00`);c.save();c.globalAlpha=.4+.6*effect.strength;c.fillStyle=glow;c.beginPath();c.arc(effect.x,hitY,radius,0,Math.PI*2);c.fill();c.strokeStyle='#fff';c.lineWidth=2+3*effect.strength;c.beginPath();c.arc(effect.x,hitY,7+13*(1-effect.strength),0,Math.PI*2);c.stroke();c.restore()}
    c.textAlign='center';c.textBaseline='top';for(let lane=0;lane<selectedPitches.length;lane++){const pitch=selectedPitches[lane],active=activePitches.has(pitch),label=active?'Klung!':displayedName(pitch);c.save();c.fillStyle=active?'#fff':noteColors[((pitch%12)+12)%12];c.font=`900 ${Math.max(11,Math.min(active?20:22,laneWidth/(active?5.5:4)))}px sans-serif`;if(active){c.shadowColor=noteColors[((pitch%12)+12)%12];c.shadowBlur=20}c.fillText(label,lane*laneWidth+laneWidth/2,hitY+12);c.restore()}
    return activePitches.size>0;
  }

  function renderMobileCue(ms){
    mobileFrame=requestAnimationFrame(renderMobileCue);if(ms-mobileLastFrame<1000/70||!snapshot||$('#mobileCue').hidden)return;mobileLastFrame=ms;const cue=$('#mobileCue');
    if(!mobileTransport.playing){renderMobileTimeline(mobileTransport.position);cue.classList.remove('playing','active');cue.style.background='#0d1715';$('#mobileCueStatus').textContent=mobileTransport.status.toUpperCase();return}
    const masterNow=Date.now()+clockOffset;if(masterNow<mobileTransport.executeAt){renderMobileTimeline(mobileTransport.position);cue.classList.remove('active');cue.style.background='#0d1715';$('#mobileCueStatus').textContent='GET READY';return}
    const timeline=mobileTransport.position+(masterNow-mobileTransport.executeAt)/1000*mobileTransport.playbackRate,active=renderMobileTimeline(timeline);cue.classList.add('playing');cue.classList.toggle('active',active);cue.style.background='#0d1715';const activeCue=(snapshot?.transposes||[]).find(item=>timeline>=Number(item.start)&&timeline<Number(item.start)+.9);$('#mobileCueStatus').textContent=activeCue?cueLabel(activeCue):'PLAYING';
    if(timeline>(snapshot.duration||0)+.5){mobileTransport.playing=false;mobileTransport.status='Finished';setMobileStatus('FINISHED')}
  }

  async function initMobile(){
    document.body.classList.add('mobile-player-mode');
    $('#mobilePlayer').hidden=false;$('#mobileReady').onclick=readyMobile;
    $('#mobileNoteMenuToggle').onclick=()=>$('#mobileNoteMenu').hidden?openMobileNoteMenu():closeMobileNoteMenu({focus:true});
    $('#mobileCancelNotes').onclick=()=>closeMobileNoteMenu({focus:true});
    $('#mobileApplyNotes').onclick=applyMobileNoteMenu;
    $('#mobileNoteMenu').addEventListener('keydown',event=>{if(event.key==='Escape')closeMobileNoteMenu({focus:true})});
    $('#mobileReconnect').onclick=()=>{room?.reconnect();$('#mobileReconnect').hidden=true};
    if(!joinCode){showConnectionError('Invalid session code. Enter the four-digit code shown by the master.');return}
    if(!realtimeConfigured()){showConnectionError('Realtime relay has not been configured on this deployment.');return}
    role='mobile';code=joinCode;startWatchdog();
    // Old /joinsession/1234 bookmarks still work; keep the actual room at /1234.
    if(isLegacyJoinSessionPath(location.pathname))history.replaceState(null,'',sessionUrl(location.origin,joinCode)+location.search+location.hash);
    try{
      if(joinKey)verifier=await createVerifier(joinKey);
      await connect(joinCode);
      // If the first hello or a song chunk is lost, retry without refreshing
      // Safari or forcing everyone else to reconnect.
      if(songRequestTimer)clearInterval(songRequestTimer);
      songRequestTimer=setInterval(()=>{
        if(role==='mobile'&&!ending&&!snapshot&&liveConnected()&&verifier&&!masterCodeConflict){
          $('#mobileConnectTitle').textContent='Waiting for song…';
          $('#mobileConnectText').textContent='Requesting notes from the master again.';
          sayHello();
        }
      },5000);
    }catch(error){
      showConnectionError('Connection failed: '+(error?.message||error));
    }
    setTimeout(()=>{
      if(!snapshot&&room){
        $('#mobileConnectTitle').textContent='Still waiting for master…';
        $('#mobileConnectText').textContent='Keep the master session open, or tap RECONNECT.';
        $('#mobileReconnect').hidden=false;
      }
    },12000);
  }

  // Safari may freeze an inactive tab. On foreground resume, ask the master for
  // the latest transport so missed Pause/Seek events don't leave the player behind.
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState!=='visible'||ending)return;
    if(role==='master'){heartbeat();return}
    if(!isMobile)return;
    // A sleeping phone may have missed both the end event and Presence changes.
    // Give a still-active master a short chance to prove liveness after wake.
    foregroundDeadline=Date.now()+FOREGROUND_GRACE_MS;
    if(!liveConnected()){room?.reconnect();return}
    sayHello();if(snapshot)void startClockSync();
  });
  window.addEventListener('pagehide',()=>{
    // Reload and tab close look identical here: release the socket immediately,
    // but keep the host key so a reload can resume inside its lease.
    if(role==='master'&&!ending)heartbeat();
    stopHeartbeat();stopWatchdog();room?.close();
  });
  window.addEventListener('pageshow',event=>{if(event.persisted&&(role==='master'||isMobile))location.reload()});

  $('#liveSessionClose').title='Hide this panel (keeps the live session running)';
  $('#liveSessionClose').setAttribute('aria-label','Hide session panel, keep session live');
  $('#liveSessionClose').onclick=()=>{$('#liveSessionModal').hidden=true};
  $('#liveSessionEnd').onclick=end;
  $('#liveSessionCopy').onclick=async()=>{try{await navigator.clipboard.writeText($('#liveSessionLink').value);$('#liveSessionCopy').textContent='COPIED';setTimeout(()=>$('#liveSessionCopy').textContent='COPY',1200)}catch{}}
  $('#liveSessionPlay').onclick=()=>onMasterPlay();
  $('#hostSession').onclick=()=>host({resume:Boolean(readHost())});
  if(isJoinPage){
    document.body.classList.add('join-session-mode');
    $('#joinSessionPage').hidden=false;
    const input=$('#joinSessionCode'),error=$('#joinSessionError');
    try{
      const feedback=sessionStorage.getItem('klung:join-feedback');
      if(feedback){
        error.textContent=feedback;
        sessionStorage.removeItem('klung:join-feedback');
      }
    }catch{/* Private browsing can disable session storage. */}
    input.addEventListener('input',()=>{
      const digits=input.value.replace(/[^0-9]/g,'').slice(0,4);
      if(input.value!==digits)input.value=digits;
      error.textContent='';
    });
    $('#joinSessionForm').addEventListener('submit',event=>{
      event.preventDefault();
      const value=input.value.trim();
      if(!isFourDigitCode(value)){
        error.textContent='Enter exactly 4 numbers to join.';
        input.focus();
        return;
      }
      // The QR opens the join page; submitting the code opens the actual room.
      // The player discovers the master key
      // through live Presence; no extra URL parameters are required.
      location.assign(sessionUrl(location.origin,value));
    });
  }
  if(isMobile)void initMobile();
  else if(storedHost)queueMicrotask(()=>{void host({resume:true})});

  return {isMobile,host,end,preparePlay,broadcastPause,broadcastSeek,broadcastSync,refresh,show:()=>{$('#liveSessionModal').hidden=false},isHosting:()=>Boolean(room&&role==='master')};
}
