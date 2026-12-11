/* Ported from MetroFuse/MetroList legacy Spotify integration. GPL-3.0; see SOURCE. */
import {SpotifySession,loginRequest,loginUi} from './modules/account.js';
import {SpotifyCatalog,entityId} from './modules/catalog.js';
import {SpotifyWebPlayer,isPlaylistContext,isProtectedQueueContext} from './modules/webplayer.js';
let host,session,catalog,webplayer,unsubscribe,lastQueueOccurrence,lastQueueKey,lastQueueRefresh=0,lastQueueComplete=false,lastClusterPushSeen=0,importedQueue;
let pendingPlayback=null,playbackWaiters=[],pumpingPlayback=false;
const generatedQueueIds=new Set();

function noteGeneratedTracks(tracks=[]) {
  for(const item of tracks) {
    for(const id of [item?.id,ownTrack(item)?.id]) {
      if(typeof id==='string'&&id){generatedQueueIds.delete(id);generatedQueueIds.add(id);}
    }
  }
  while(generatedQueueIds.size>500)generatedQueueIds.delete(generatedQueueIds.values().next().value);
}

function samePlaybackTarget(a,b) {
  return a?.track?.id===b?.track?.id&&a?.playbackInstanceId===b?.playbackInstanceId&&a?.currentIndex===b?.currentIndex;
}
function clearPendingPlayback() {
  pendingPlayback=null;
  const waiters=playbackWaiters;playbackWaiters=[];
  for(const resolve of waiters)resolve();
}

async function artistMetadata(request) {
  const value=await catalog.artist(request.id);if(!value)return {};
  return {...value,...value.metadata,popularReleases:value.metadata?.popularReleases??value.albums,
    relatedArtists:value.metadata?.relatedArtists??[],playlists:[...(value.metadata?.artistPlaylists??[]),...(value.metadata?.featuringPlaylists??[])],concerts:value.metadata?.concerts??[],merch:value.metadata?.merch??[]};
}
function ownTrack(track) {
  const rawId=entityId(track?.id)??entityId(track?.extras?.['spotify.uri']);
  if(!rawId)return track;
  const fullId='metrofuse:metrofuse.spotify:spotify:track:'+rawId;
  return {...track,id:fullId,extras:{...track.extras,pluginOwner:'metrofuse.spotify',providerTrackId:'spotify:track:'+rawId}};
}
function hasProtectedQueueExtras(track) {
  const extras=track?.extras;
  if(!extras)return false;
  return isProtectedQueueContext(extras['spotify.contextUri'])||
    isProtectedQueueContext(extras.contextUri)||
    isProtectedQueueContext(extras.queueContext)||
    Boolean(extras.playlistId&&String(extras.playlistId).trim());
}
function canImportQueue(playback) {
  if(!playback?.track?.id||hasProtectedQueueExtras(playback.track))return false;
  const queue=playback.queue;
  if(!Array.isArray(queue))return true;
  if(queue.length===0)return false;
  const idx=Number.isInteger(playback.currentIndex)?playback.currentIndex:-1;
  if(idx>=0){
    if(idx>=queue.length||queue[idx]?.id!==playback.track.id||hasProtectedQueueExtras(queue[idx]))return false;
  } else if(!queue.some(t=>t?.id===playback.track.id)) {
    return false;
  }
  if(queue.some(t=>isPlaylistContext(t?.extras?.['spotify.contextUri'])||isPlaylistContext(t?.extras?.contextUri)||isPlaylistContext(t?.extras?.queueContext)||Boolean(t?.extras?.playlistId&&String(t.extras.playlistId).trim())))return false;
  if(queue.length<=1)return true;
  if(importedQueue&&queue.length===importedQueue.length&&queue.every((t,i)=>t.id===importedQueue[i]))return true;
  if(generatedQueueIds.size) {
    const upcoming=idx>=0?queue.slice(idx+1):queue.filter(t=>t?.id!==playback.track.id);
    if(upcoming.length&&upcoming.every(t=>generatedQueueIds.has(t?.id)))return true;
  }
  return false;
}
async function playbackChanged(playback,revision,isSuperseded=()=>false) {
  if(!session.cookie||revision!==session.revision)return;
  await webplayer.observe(playback,{isSuperseded}).catch(error=>{
    if(error.message==='ACCOUNT_CHANGED'||error.message==='PLUGIN_STOPPED')throw error;
    host.log('Spotify listening history update failed');
  });
  if(isSuperseded()||!session.cookie||revision!==session.revision||!await host.settings.get('queueSyncEnabled'))return;
  if(!host.playerCapabilities?.().includes('replaceUpcomingQueue'))return;
  const occurrence=playback?.playbackInstanceId??playback?.currentIndex??playback?.queueIndex??playback?.track?.id;
  if(!canImportQueue(playback)){
    if(playback?.track?.id){importedQueue=null;lastQueueKey=null;}
    return;
  }
  if(!playback.playing)return;
  const snapshot=session.snapshot();
  const now=Date.now();
  const due=occurrence!==lastQueueOccurrence||now-lastQueueRefresh>=(lastQueueComplete?15000:3000);
  const clusterPush=webplayer.lastClusterPushAt>lastClusterPushSeen;
  if(due){lastQueueOccurrence=occurrence;lastQueueRefresh=now;}
  if(due||clusterPush)lastClusterPushSeen=webplayer.lastClusterPushAt;
  if(isSuperseded())return;
  const result=await webplayer.queue({track:playback.track,refresh:due,cacheOnly:!due&&!clusterPush});session.check(snapshot);
  lastQueueComplete=Boolean(result.complete&&result.current);
  if(isSuperseded())return;
  const latest=host.playerState?.()??playback;
  if(latest.track?.id!==playback.track.id||latest.playbackInstanceId!==playback.playbackInstanceId||
     latest.currentIndex!==playback.currentIndex||!canImportQueue(latest)){
    if(latest?.track?.id&&!canImportQueue(latest)){importedQueue=null;lastQueueKey=null;}
    return;
  }
  const ownedUpcoming=(result.tracks||[]).map(ownTrack);
  const currentHostQueueIds=Array.isArray(latest.queue)&&Number.isInteger(latest.currentIndex)?latest.queue.slice(latest.currentIndex+1).map(t=>t.id):null;
  const upcomingIds=ownedUpcoming.map(t=>t.id);
  const hostMatches=currentHostQueueIds==null||(currentHostQueueIds.length===upcomingIds.length&&currentHostQueueIds.every((id,i)=>id===upcomingIds[i]));
  const key=JSON.stringify([occurrence,result.current?.id,result.contextUri,upcomingIds]);
  if(result.complete&&result.current&&(key!==lastQueueKey||!hostMatches)){
    await host.replaceUpcomingQueue(ownedUpcoming);
    importedQueue=Array.isArray(latest.queue)&&Number.isInteger(latest.currentIndex)
      ?[...latest.queue.slice(0,latest.currentIndex+1).map(t=>t.id),...upcomingIds]:null;
    lastQueueKey=key;
  }
}
function schedulePump() {
  if(pumpingPlayback||!pendingPlayback)return;
  pumpingPlayback=true;
  webplayer.enqueue(drainPlayback).catch(()=>{});
}
async function drainPlayback() {
  try {
    while(pendingPlayback) {
      const next=pendingPlayback;pendingPlayback=null;
      const waiters=playbackWaiters;playbackWaiters=[];
      const isSuperseded=()=>Boolean(pendingPlayback&&(!samePlaybackTarget(pendingPlayback.playback,next.playback)||pendingPlayback.revision!==next.revision));
      try{await playbackChanged(next.playback,next.revision,isSuperseded);}catch{}
      for(const resolve of waiters)resolve();
    }
  } finally {
    pumpingPlayback=false;
    if(pendingPlayback)schedulePump();
  }
}
function schedulePlayback(playback) {
  pendingPlayback={playback,revision:session.revision};
  const promise=new Promise(resolve=>playbackWaiters.push(resolve));
  schedulePump();
  return promise;
}

globalThis.plugin={
  async init(context) {
    host=context;session=new SpotifySession(host);catalog=new SpotifyCatalog(session);webplayer=new SpotifyWebPlayer(session,catalog);
    host.login({request:async()=>loginRequest,ui:async()=>loginUi,
      login:async credentials=>{
        session.clear();clearPendingPlayback();lastQueueOccurrence=null;lastQueueKey=null;lastQueueRefresh=0;lastQueueComplete=false;lastClusterPushSeen=0;importedQueue=null;generatedQueueIds.clear();catalog.clearCache();await webplayer.reset();
        const state=await session.verify(credentials?.values?.cookie);host.loginState(state);return state;
      },logout:async()=>{session.clear();clearPendingPlayback();lastQueueOccurrence=null;lastQueueKey=null;lastQueueRefresh=0;lastQueueComplete=false;lastClusterPushSeen=0;importedQueue=null;generatedQueueIds.clear();catalog.clearCache();await webplayer.reset();host.loginState({loggedIn:false});}});
    host.home(()=>catalog.home());host.search('spotify.search',request=>catalog.search(request.query,request.limit));
    host.catalog('spotify.catalog',{album:id=>catalog.album(id),artist:id=>catalog.artist(id),playlist:id=>catalog.playlist(id),library:request=>catalog.library(request),supportsLikedSongs:true,setSongVote:request=>catalog.liked(request),
      recommendations:async request=>{const res=await catalog.recommendations(request,webplayer);noteGeneratedTracks(res.tracks);return res;}});
    host.metadataSource('spotify.metadata',async request=>{
      if(!session.cookie)return null;
      const value=await catalog.resolve(request);if(!value)return null;
      const snapshot=session.snapshot();
      const [wantMix,wantCanvas]=await Promise.all([host.settings.get('mixMetadataEnabled'),host.settings.get('canvasEnabled')]);
      const [mix,canvas]=await Promise.all([
        wantMix?catalog.mix(value.id):Promise.resolve({}),
        wantCanvas?catalog.canvas({track:value}):Promise.resolve({})
      ]);
      session.check(snapshot);
      return {identity:{...request.identity,identifiers:{...request.identity?.identifiers,spotify:entityId(value.id)},isrc:value.extras?.isrc??request.identity?.isrc},
        fields:{title:value.title,artist:value.artist,album:value.album,duration:value.duration,artwork:value.artwork,...value.extras,...Object.fromEntries(Object.entries(mix).filter(([,v])=>v!==undefined)),...(canvas.url?{'spotify.canvas':canvas.url}:{})},confidence:1};
    });
    host.lyrics('spotify.lyrics',async request=>session.cookie?catalog.lyrics(request):null);
    for(const name of ['spotify.canvas/v1','artwork.canvas/v1'])host.service(name,request=>catalog.canvas(request));
    for(const name of ['spotify.artist/v1','catalog.artist-metadata/v1'])host.service(name,artistMetadata);
    host.service('spotify.history/v1',request=>catalog.recent(request.limit));
    host.service('spotify.queue/v1',request=>webplayer.enqueue(()=>webplayer.queue(request)));
    unsubscribe=host.on('playback_changed',schedulePlayback);
  },
  async dispose(){unsubscribe?.();unsubscribe=null;clearPendingPlayback();session?.clear();await webplayer?.stop();catalog?.clearCache();generatedQueueIds.clear();lastQueueOccurrence=null;lastQueueKey=null;lastQueueRefresh=0;lastQueueComplete=false;lastClusterPushSeen=0;importedQueue=null;}
};
