import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const temp = mkdtempSync(join(tmpdir(), 'audio-offline-'));
const port = process.env.AUDIO_BROWSER_TEST_PORT ?? '38991';
const debugPort = process.env.AUDIO_CHROME_DEBUG_PORT ?? '38992';
const origin = `http://localhost:${port}`;
const debug = `http://localhost:${debugPort}`;
const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const env = { ...process.env, AUDIO_ORIGIN: origin, AUDIO_PORT: port, AUDIO_DATA_DIR: join(temp, 'data') };
const children = [];
const deadline = setTimeout(() => {
  for (const child of children) child.kill();
  rmSync(temp, { recursive: true, force: true });
  console.error('Chrome offline check timed out.');
  process.exit(1);
}, 45_000);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function poll(fn) {
  for (let i=0; i<80; i++) {
    try { const result=await fn(); if(result) return result; } catch {}
    await delay(100);
  }
  throw new Error('Timed out');
}
function track(file, freq, args) {
  execFileSync('ffmpeg',['-f','lavfi','-i',`sine=frequency=${freq}:duration=2`,'-y',file],{stdio:'ignore'});
  execFileSync('node',['server/import.mjs',file,'--title','Test song','--artist','Test artist',...args],{env});
}
try {
  track(join(temp,'a.mp3'), 400, []);
  children.push(spawn('node',['server/index.mjs'],{env, stdio:'inherit'}));
  await poll(async()=> (await fetch(origin)).ok);
  children.push(spawn(chrome, ['--headless=new','--no-first-run','--mute-audio','--autoplay-policy=no-user-gesture-required',`--remote-debugging-port=${debugPort}`,`--user-data-dir=${join(temp,'chrome')}`,origin],{stdio:'ignore'}));
  const tabs=await poll(async()=> (await fetch(debug+'/json')).json());
  const ws = new WebSocket(tabs.find(x=>x.type==='page').webSocketDebuggerUrl);
  const pending = new Map();
  let counter=0;
  ws.addEventListener('message', ({data})=>{
    const { id, result, error }=JSON.parse(data);
    const resolve=pending.get(id);
    if (resolve) { pending.delete(id); resolve(error ?? result); }
  });
  await new Promise(resolve=>ws.addEventListener('open',resolve,{once:true}));
  function call(method,params) {
    const id=++counter;
    return new Promise(resolve=>{ pending.set(id,resolve); ws.send(JSON.stringify({id,method,params})); });
  }
  async function evaluate(expression) {
    const result = await call('Runtime.evaluate', { expression, awaitPromise:true,userGesture:true,returnByValue:true });
    if(result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
    return result.result.value;
  }
  await poll(()=>evaluate('location.hostname === "localhost" && document.readyState === "complete"'));
  await evaluate(`(async()=>{
    window.offline=await import(location.origin+"/offline.js");
    await offline.initOffline();
    await navigator.serviceWorker.ready;
    window.songs=await (await fetch('/v1/songs')).json();
    await offline.refreshDownloads(songs);
    const nativeFetch=window.fetch;
    const incomplete=[
      () => new Response(null),
      () => new Response('short',{headers:{'Content-Length':'42'}}),
      () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          setTimeout(()=>controller.error(new Error('Download interrupted')),20);
        }
      }))
    ];
    try {
      for(const response of incomplete) {
        window.fetch=async()=>response();
        const succeeded=await offline.downloadSong(songs[0]).then(()=>true,()=>false);
        if(succeeded || (await offline.listDownloads()).size) throw new Error('Incomplete download published');
      }
    } finally {
      window.fetch=nativeFetch;
    }
    await offline.downloadSong(songs[0]);
    await offline.savePlaylistList([{id:1,name:'Repeat'}]);
    await offline.savePlaylistDetail({
      id:1, revision:3, name:'Repeat', entries:[
        {id:11,songID:songs[0].id,song:songs[0]},
        {id:12,songID:999,song:{id:999,title:'Not downloaded'}},
        {id:13,songID:songs[0].id,song:songs[0]}
      ]
    });
  })()`);
  await poll(()=>evaluate('Boolean(navigator.serviceWorker.controller)'));
  const first=await evaluate('songs[0]');
  assert.equal(await evaluate('offline.listDownloads().then(map=>map.size)'),1);
  await call('Network.enable');
  await call('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
  await call('Page.reload');
  await poll(()=>evaluate('document.readyState === "complete" && Boolean(navigator.serviceWorker.controller)'));
  await poll(()=>evaluate('location.hostname === "localhost" && document.readyState === "complete"'));
  assert.equal(await evaluate(`(async()=>{
    window.offline=await import(location.origin+"/offline.js");
    const ready=await offline.listDownloads();
    const lists=await offline.loadPlaylistList();
    const playlist=await offline.loadPlaylistDetail(1);
    if (lists[0]?.name!=='Repeat' || playlist.revision!==3 ||
        playlist.entries.filter(entry=>ready.has(entry.songID)).map(entry=>entry.id).join(',')!=='11,13') return false;
    const audio=new Audio(ready.values().next().value.url);
    await audio.play();
    audio.currentTime=1;
    await new Promise(resolve=>audio.addEventListener('seeked',resolve,{once:true}));
    await new Promise(resolve=>audio.addEventListener('ended',resolve,{once:true}));
    const range=await fetch(ready.values().next().value.url,{headers:{Range:'bytes=-10'}});
    return range.status === 206 && range.headers.get('content-length') === '10';
  })()`),true);
  await call('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
  track(join(temp,'b.mp3'), 600, ['--replace',String(first.id)]);
  const old=JSON.stringify(first.audioUrl);
  await poll(()=>evaluate('location.hostname === "localhost" && document.readyState === "complete"'));
  assert.equal(await evaluate(`(async()=>{
    const songs=await (await fetch('/v1/songs')).json();
    if (songs[0].audioUrl===${old}) return false;
    const cleared=await offline.refreshDownloads(songs);
    const cache=await caches.open('audio-downloads-v1');
    if(cleared.size || await cache.match(${old})) return false;
    await offline.downloadSong(songs[0]);
    if((await offline.refreshDownloads(songs)).size !== 1) return false;
    await cache.put(${old},new Response('interrupted cleanup fixture'));
    const store=await import(location.origin+'/offline-store.js');
    await store.transact(['cleanup'],'readwrite',({cleanup})=>cleanup.put(${old},${old}));
    await offline.initOffline();
    if (await cache.match(${old}) || !(await cache.match(songs[0].audioUrl))) return false;
    await cache.delete(songs[0].audioUrl);
    return (await offline.listDownloads()).size === 0;
  })()`),true);
  ws.close();
  console.log('Chrome passed offline reload, playback, seek, cached suffix range, media replacement, interrupted cleanup, duplicate playlist snapshots, incomplete downloads, re-download and eviction.');
} finally {
  clearTimeout(deadline);
  for(const child of children) child.kill();
  await delay(400);
  rmSync(temp,{recursive:true,force:true});
}
