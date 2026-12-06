// Bound browser media promises and monitor sustained lack of progress.
// The caller owns cancellation of the underlying browser operation.
export function withAudioTimeout(promise,ms,message='Audio operation timed out.'){
  let timer;
  return Promise.race([Promise.resolve(promise),new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error(message)),ms);
  })]).finally(()=>clearTimeout(timer));
}
export function createAudioWatchdog({stallMs=2500,recoveryMs=2500,epsilon=.015}={}){
  let identity,lastPosition,lastProgressAt,attempted=false;
  function reset(){identity=undefined;lastPosition=undefined;lastProgressAt=undefined;attempted=false}
  function sample(now,media,position,healthy){
    if(lastProgressAt===undefined||identity!==media){
      identity=media;lastPosition=position;lastProgressAt=now;attempted=false;return null;
    }
    if(healthy&&Number.isFinite(position)&&(!Number.isFinite(lastPosition)||Math.abs(position-lastPosition)>=epsilon)){
      lastPosition=position;lastProgressAt=now;attempted=false;return null;
    }
    if(now-lastProgressAt<(attempted?recoveryMs:stallMs))return null;
    if(attempted)return 'stop';
    attempted=true;lastProgressAt=now;return 'recover';
  }
  return {sample,reset};
}
