import test from 'node:test';
import assert from 'node:assert/strict';
import {withAudioTimeout,createAudioWatchdog} from '../src/audio-lifecycle.js';

test('bounded media promise resolves and rejects without hanging',async()=>{
  assert.equal(await withAudioTimeout(Promise.resolve(7),100),7);
  await assert.rejects(withAudioTimeout(new Promise(()=>{}),5,'stalled'),/stalled/);
  await assert.rejects(withAudioTimeout(Promise.reject(new Error('blocked')),100),/blocked/);
});
test('stuck media requests recovery once and then stops',()=>{
  const w=createAudioWatchdog(),media={};
  assert.equal(w.sample(0,media,0,false),null);
  assert.equal(w.sample(2499,media,0,false),null);
  assert.equal(w.sample(2500,media,0,false),'recover');
  assert.equal(w.sample(4999,media,0,false),null);
  assert.equal(w.sample(5000,media,0,false),'stop');
});
test('progress clears recovery and restart resets state',()=>{
  const w=createAudioWatchdog(),media={};
  w.sample(0,media,0,false);
  assert.equal(w.sample(2500,media,0,false),'recover');
  assert.equal(w.sample(2600,media,.1,true),null);
  assert.equal(w.sample(5099,media,.1,false),null);
  assert.equal(w.sample(5100,media,.1,false),'recover');
  w.reset();
  assert.equal(w.sample(8000,media,0,false),null);
});
test('suspended context is unhealthy even if media position moves',()=>{
  const w=createAudioWatchdog(),media={};
  w.sample(0,media,0,false);
  assert.equal(w.sample(1000,media,1,false),null);
  assert.equal(w.sample(2500,media,2.5,false),'recover');
});
test('new track starts a fresh watchdog window',()=>{
  const w=createAudioWatchdog();
  w.sample(0,{},0,false);
  assert.equal(w.sample(3000,{},0,false),null);
});
