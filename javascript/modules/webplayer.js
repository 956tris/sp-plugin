/* Spotify Web Player queue/state and history protocols ported from legacy MetroFuse. */
import {entityId,track} from './catalog.js';
import {protobuf,text,unbase64} from './encoding.js';

const SDK='harmony:4.72.0',PLATFORM='web_player windows 10;chrome 148.0.0.0;desktop',CLIENT='65b708073fc0480ea92a077233ca87bd';
const randomId=(length=32)=>Array.from({length},()=>Math.floor(Math.random()*16).toString(16)).join('');
const SPOTIFY_TRACK_PREFIX='metrofuse:metrofuse.spotify:';
const SPOTIFY_BASE62='0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function isBlockedAdUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (/(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|googleadservices\.com)$/i.test(host)) return true;
    if ((host === 'spotify.com' || host.endsWith('.spotify.com') || host.endsWith('.spotifycdn.com') || host.endsWith('.scdn.co')) &&
        /^\/(?:ads?|ad-logic|gabo-receiver-service)(?:\/|$)/i.test(path)) return true;
    return false;
  } catch {
    return false;
  }
}

export function isAdItem(value) {
  if (!value || typeof value !== 'object') return false;
  const meta = value.metadata && typeof value.metadata === 'object' ? value.metadata : null;
  const boolTrue = field => {
    const v = value[field] ?? meta?.[field];
    return v === true || /^true$/i.test(String(v ?? '').trim());
  };
  if (boolTrue('is_ad') || boolTrue('isAd') || boolTrue('is_advertisement') || boolTrue('isAdvertisement') || boolTrue('is_ad_break') || boolTrue('isAdBreak')) return true;
  const uris = [value.uri, value.track_uri, value.trackUri, value.entity_uri, value.entityUri, value.id,
    meta?.uri, meta?.track_uri, meta?.trackUri, meta?.entity_uri, meta?.entityUri];
  if (uris.some(u => /^spotify:ads?:/i.test(String(u ?? '').trim()))) return true;
  const types = [value.type, value.media_type, value.mediaType, value.entity_type, value.entityType,
    meta?.type, meta?.media_type, meta?.mediaType, meta?.entity_type, meta?.entityType];
  if (types.some(t => /^(?:ad|audio_ad|video_ad|interruption)$/i.test(String(t ?? '').trim()) || /advert/i.test(String(t ?? '')))) return true;
  const adMarkers = [value.ad_id, value.adId, value.ad_break_id, value.adBreakId, value.advertiser, value.clickthrough_url, value.clickthroughUrl, value.ad_url, value.adUrl,
    meta?.ad_id, meta?.adId, meta?.ad_break_id, meta?.adBreakId, meta?.advertiser, meta?.clickthrough_url, meta?.clickthroughUrl, meta?.ad_url, meta?.adUrl];
  if (adMarkers.some(v => typeof v === 'string' && v.trim().length > 0)) return true;
  return false;
}

function isAdStateNode(state, tracks) {
  if (!state || typeof state !== 'object') return false;
  if (state.ad_break_context || state.playback_features?.ad_break_context) return true;
  const tr = tracks?.[state.track];
  return isAdItem(tr);
}

function metadataTrack(bytes, id) {
  const fields=protobuf(bytes);
  const firstText=(message,field)=>message?.get(field)?.[0] ? text(message.get(field)[0]) : undefined;
  const albumBytes=fields.get(3)?.[0];
  const album=albumBytes&&protobuf(albumBytes);
  const group=album?.get(17)?.[0];
  const covers=[...(group ? protobuf(group).get(1)??[] : []),...(album?.get(9)??[])];
  const images=covers.map(protobuf).flatMap(image=>{
    const file=image.get(1)?.[0];
    if(!file?.length)return [];
    const hex=[...file].map(b=>b.toString(16).padStart(2,'0')).join('');
    return [{url:'https://i.scdn.co/image/'+hex,width:(image.get(3)?.[0]??0)/2||image.get(2)?.[0]}];
  });
  const artists=(fields.get(4)??[]).map(artist=>({name:firstText(protobuf(artist),2)}));
  return track({id,name:firstText(fields,2),artists,album:{name:firstText(album,2),images},
    duration_ms:(fields.get(7)?.[0]??0)/2,explicit:fields.get(9)?.[0]===1});
}

export function isPlaylistContext(uri) {
  return typeof uri==='string'&&/^(?:metrofuse:[^:]+:)?(?:spotify:)?(?:(?:user:[^:]+:)?playlist:.+|playlist-format:.+|collection(?::.+)?)$/i.test(uri.trim());
}
export function isProtectedQueueContext(uri) {
  return isPlaylistContext(uri)||(typeof uri==='string'&&/^(?:metrofuse:[^:]+:)?(?:spotify:)?album:.+$/i.test(uri.trim()));
}
export function isExternalPlaylistPlaying(cluster,deviceId) {
  const activeId=cluster?.active_device_id;
  if(typeof activeId!=='string'||!activeId.trim()||activeId===deviceId)return false;
  if(cluster?.devices&&typeof cluster.devices==='object'&&!Object.hasOwn(cluster.devices,activeId))return false;
  const state=cluster?.player_state;
  if(!state||state.is_paused===true||state.is_playing===false)return false;
  return isPlaylistContext(state.context_uri??state.context?.uri);
}

function playbackTrackId(item) {
  const id=item?.id;
  return entityId(item?.extras?.['spotify.uri']) ??
    entityId(id?.startsWith(SPOTIFY_TRACK_PREFIX) ? id.slice(SPOTIFY_TRACK_PREFIX.length) : id);
}
export function machineTrackId(value) {
  if(!value||isAdItem(value))return null;const meta=value.metadata??value;
  const uri=value.uri??value.track_uri??value.trackUri??meta.track_uri??meta.trackUri??meta.entity_uri??meta.entityUri??meta.uri;
  if(/^spotify:ads?:/i.test(String(uri??''))||/^(?:ad|audio_ad|video_ad|interruption|advertisement)$/i.test(value.type??meta.type??''))return null;
  let id=entityId(uri)??entityId(value.id);
  if(!id){try{const gid=value.gid??meta.gid;const bytes=/^[a-f0-9]{32}$/i.test(gid??'')?gid.match(/../g).map(x=>parseInt(x,16)):unbase64(gid);if(bytes.length===16){let n=bytes.reduce((n,b)=>n*256n+BigInt(b),0n),out='';const alphabet='0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';do{out=alphabet[Number(n%62n)]+out;n/=62n;}while(n);id=out.padStart(22,'0');}}catch{}}
  return id;
}
export function machineTrack(value) {
  const id=machineTrackId(value);if(!id)return null;const meta=value.metadata??value;
  let artists;
  if(Array.isArray(meta.artists))artists=meta.artists;
  else if(Array.isArray(value.artists))artists=value.artists;
  else {
    artists=[];
    const firstName=meta.artist_name??meta.artist??meta.artistName;
    if(firstName)artists.push({name:firstName,uri:meta.artist_uri??meta.artistUri});
    for(let i=1;i<20;i++){const n=meta['artist_name:'+i];if(!n)break;artists.push({name:n,uri:meta['artist_uri:'+i]});}
  }
  const album={name:meta.group_name??meta.album_name??meta.album_title??meta.albumName??meta.album??value.album?.name??'',uri:meta.group_uri??meta.album_uri??value.album?.uri,
    coverArt:value.album?.coverArt,
    images:[...(Array.isArray(value.album?.images)?value.album.images:[]),{url:meta.image_large_url??meta.image_url??meta.imageUrl??meta.image??meta.cover_url}]};
  const duration=Number(meta.duration??meta.duration_ms??value.duration_ms??0);
  return track({uri:'spotify:track:'+id,name:meta.name??meta.title??value.name??value.title,artists,album,duration_ms:duration,explicit:meta.is_explicit===true||meta.is_explicit==='true'||meta.explicit===true||meta.explicit==='true'});
}
function queueTrackEntry(value) {
  const full=machineTrack(value);if(full)return full;
  const id=machineTrackId(value);if(!id)return null;
  return {id:'spotify:track:'+id,uri:'spotify:track:'+id,_sparse:true};
}
function nextNonAdStateIndex(states, tracks, startCursor, seen) {
  let cursor = startCursor;
  for (let hop = 0; hop < 32 && Number.isInteger(cursor) && cursor >= 0 && cursor < states.length; hop++) {
    const state = states[cursor];
    if (!state || !isAdStateNode(state, tracks)) return cursor;
    seen.add(cursor);
    const nextRef = state.transitions?.advance ?? state.transitions?.skip_next ?? state.transitions?.show_next;
    const nextIdx = nextRef?.state_index;
    if (!Number.isInteger(nextIdx) || seen.has(nextIdx)) return nextIdx;
    cursor = nextIdx;
  }
  return cursor;
}
export function stateMachineQueue(machine,reference,{allowSparse=false}={}) {
  const states=machine?.states,tracks=machine?.tracks,index=Number(reference?.state_index);
  if(!Array.isArray(states)||!Array.isArray(tracks)||!Number.isInteger(index)||index<0||index>=states.length)return null;
  const parse=allowSparse?queueTrackEntry:machineTrack;
  const current=states[index],stateId=current?.state_id,machineId=machine.state_machine_id;
  if(isAdStateNode(current,tracks)||!parse(tracks[current?.track]))return null;
  const result=[],seen=new Set();let cursor=index,malformed=false;
  while(Number.isInteger(cursor)&&cursor>=0&&cursor<states.length&&!seen.has(cursor)&&result.length<100) {
    seen.add(cursor);const state=states[cursor],item=parse(tracks[state?.track]);if(!item){malformed=true;break;}result.push(item);
    const next=state.transitions?.show_next;
    cursor=next?.state_index;
    if(Number.isInteger(cursor)&&cursor>=0&&cursor<states.length&&isAdStateNode(states[cursor],tracks)){
      cursor=nextNonAdStateIndex(states,tracks,cursor,seen);
    }
    if(next&&(!Number.isInteger(cursor)||cursor<0||cursor>=states.length)){malformed=true;break;}
  }
  if(!result.length||!stateId||!machineId)return null;
  const raw=tracks[current.track];
  return {tracks:result,currentIndex:0,complete:!malformed&&(cursor==null||result.length>=100),
    stateMachineId:machineId,stateId,paused:reference.paused===true,playbackId:raw?.logData?.playbackId??raw?.log_data?.playback_id,
    durationMs:Number(current.duration_override??raw?.metadata?.duration??result[0].duration??0)};
}
function adDescriptor(machine, state, tracks) {
  const tr = tracks?.[state?.track];
  const durationMs = Math.max(1000, Number(state?.duration_override ?? tr?.metadata?.duration ?? tr?.duration_ms ?? 30000) || 30000);
  return state?.state_id && machine?.state_machine_id
    ? { stateMachineId: machine.state_machine_id, stateId: state.state_id, durationMs, trackUri: tr?.uri ?? tr?.metadata?.uri ?? 'spotify:ad:ad' }
    : null;
}
export function resolvePlayableState(machine, reference, expectedTrackId = null, { allowSparse = false } = {}) {
  const states = machine?.states, tracks = machine?.tracks, index = Number(reference?.state_index);
  if (!Array.isArray(states) || !Array.isArray(tracks) || !Number.isInteger(index) || index < 0 || index >= states.length) {
    return { queue: null, bypassedAds: [], adOnly: null };
  }
  const direct = stateMachineQueue(machine, reference, { allowSparse });
  if (direct && (!expectedTrackId || entityId(direct.tracks[0]?.id) === expectedTrackId)) {
    return { queue: direct, bypassedAds: [], adOnly: null };
  }
  const current = states[index];
  const currentIsAd = isAdStateNode(current, tracks);
  const visited = new Set([index]);
  const bfs = [{ idx: index, ads: [] }];
  while (bfs.length) {
    const { idx, ads } = bfs.shift();
    const st = states[idx];
    if (!st) continue;
    const tr = tracks[st.track];
    const stIsAd = isAdStateNode(st, tracks);
    const tid = stIsAd ? null : machineTrackId(tr);
    if (!stIsAd && tid && (!expectedTrackId || tid === expectedTrackId)) {
      const queue = stateMachineQueue(machine, { ...reference, state_index: idx }, { allowSparse });
      if (queue) return { queue, bypassedAds: ads, adOnly: null };
    }
    const nextAds = stIsAd ? [...ads, adDescriptor(machine, st, tracks)].filter(Boolean) : ads;
    const t = st.transitions || {};
    for (const ref of [t.advance, t.skip_next, t.show_next]) {
      const nIdx = ref?.state_index;
      if (Number.isInteger(nIdx) && nIdx >= 0 && nIdx < states.length && !visited.has(nIdx)) {
        visited.add(nIdx);
        bfs.push({ idx: nIdx, ads: nextAds });
      }
    }
  }
  for (let offset = 1; offset < states.length; offset++) {
    const scanIdx = (index + offset) % states.length;
    const st = states[scanIdx];
    if (!st || isAdStateNode(st, tracks)) continue;
    const tid = machineTrackId(tracks[st.track]);
    if (tid && (!expectedTrackId || tid === expectedTrackId)) {
      const queue = stateMachineQueue(machine, { ...reference, state_index: scanIdx }, { allowSparse });
      if (queue) {
        const curAd = currentIsAd ? adDescriptor(machine, current, tracks) : null;
        return { queue, bypassedAds: curAd ? [curAd] : [], adOnly: null };
      }
    }
  }
  return { queue: null, bypassedAds: [], adOnly: currentIsAd ? adDescriptor(machine, current, tracks) : null };
}
export function clusterQueue(value,{allowSparse=false}={}) {
  const state=value?.cluster?.player_state??value?.player_state;if(!state?.track||isAdItem(state.track))return null;
  const parse=allowSparse?queueTrackEntry:machineTrack;
  const current=parse(state.track);if(!current)return null;
  if(!Array.isArray(state.next_tracks)||state.next_tracks.length>1000)return null;
  const isMarker=item=>isAdItem(item)||(typeof item?.uri==='string'&&/^spotify:(?:delimiter|meta:)/i.test(item.uri));
  const upcoming=state.next_tracks.filter(item=>!isMarker(item)).map(parse);
  if(upcoming.some(item=>!item))return null;const tracks=[current,...upcoming];
  return {tracks,currentIndex:0,contextUri:state.context_uri??state.context?.uri,complete:true};
}
export function webApiQueue(value) {
  const current=track(value?.currently_playing);
  if(!current||!Array.isArray(value.queue)||value.queue.length>1000)return null;
  const upcoming=value.queue.map(track);
  if(upcoming.some(item=>!item))return null;
  return {tracks:[current,...upcoming],currentIndex:0,complete:true};
}
export function dealerMessage(message) {
  let root;try{root=typeof message==='string'?JSON.parse(message):message;}catch{return {};}
  if(root?.type==='ping')return {ping:true};
  if(root?.type!=='message')return {};
  const connectionId=root.headers?.['Spotify-Connection-Id']??/hm:\/\/pusher\/(?:[^/]+\/)?connections\/([^/?#]+)/.exec(root.uri??'')?.[1];
  const payload=root.payloads?.[0],command=root.uri==='hm://track-playback/v1/command'&&payload?.type==='replace_state'?payload:null;
  const cluster=String(root.uri??'').endsWith('connect-state/v1/cluster')?payload?.cluster:null;
  return {connectionId:connectionId?decodeURIComponent(connectionId):undefined,command,cluster};
}
export function statePayload(session,{position,previousPosition,paused,source='started_playing',stats=false},sequence) {
  const payload={seq_num:sequence,debug_source:source,previous_position:Math.max(0,previousPosition),
    state_ref:{state_machine_id:session.stateMachineId,state_id:session.stateId,paused},
    sub_state:{playback_speed:paused?0:1,position:Math.max(0,position),duration:Math.max(0,session.durationMs),media_type:'AUDIO',bitrate:128000,audio_quality:'HIGH',format:'file_ids_mp4',is_video_on:false}};
  if(stats)payload.playback_stats={ms_total_est:Math.max(0,session.durationMs),ms_metadata_duration:0,ms_manifest_latency:0,ms_latency:98};return payload;
}
export function historyEvents(session,kind,position=0,nextPlaybackId='',endPosition=position) {
  if (/^spotify:ads?:/i.test(String(session?.trackUri ?? ''))) return [];
  const common={play_track:session.trackUri,playback_id:session.playbackId,session_id:session.sessionId};
  if(kind==='start')return [{type:'jssdk_playback_start',message:{...common,file_id:'',ms_start_position:0,initially_paused:false,client_id:CLIENT,correlation_id:session.correlationId,feature_identifier:'web-player'}}];
  if(kind!=='finalize')return [];
  const stats={...common,file_id:'',internal_play_id:session.playbackId,memory_cached:false,persistent_cached:false,audio_format:'',video_format:'',manifest_id:'',protected:false,key_system:'',key_system_impl:'',urls_json:'[]',
    start_time:session.startedAtMs,end_time:session.startedAtMs+position,external_start_time:session.startedAtMs,ms_played:position,ms_nominal_played:position,ms_file_duration:session.durationMs,ms_actual_duration:session.durationMs,
    ms_start_position:0,ms_end_position:endPosition,ms_played_per_surface:{},ms_played_visible:position,audio_start_bitrate:128000,start_bitrate:128000,audio_quality:'',time_weighted_bitrate:128000,reason_start:'playbtn',reason_end:'endplay',initially_paused:false,had_error:false,
    sequence_id:1,client_id:CLIENT,correlation_id:session.correlationId,strategy:'',ms_played_per_audio_format:{},ms_played_per_video_format:{}};
  for(const key of ['ms_play_latency','ms_init_latency','ms_head_latency','ms_first_bytes_latency','ms_manifest_latency','ms_resolve_latency','ms_license_session_latency','ms_license_generation_latency','ms_license_request_latency','ms_license_update_latency','ms_metadata_duration','ms_initial_rebuffer','ms_seek_rebuffer','ms_seek_rebuffer_longest','ms_stall_rebuffer','ms_stall_rebuffer_longest','n_stalls','n_rendition_upgrade','n_rendition_downgrade','bps_bandwidth_max','bps_bandwidth_min','bps_bandwidth_avg','n_seekback','n_seekforward','video_start_bitrate','n_warnings','n_navigator_offline','n_dropped_video_frames','n_total_video_frames','resolution_max','resolution_min','total_bytes'])stats[key]=0;
  return [{type:'jssdk_playback_stats',message:stats},{type:'track_stream_verification',message:{...common,ms_played:position,ms_nominal_played:position,sequence_id:1,next_playback_id:nextPlaybackId,playback_service:'web_player'}}];
}
export class SpotifyWebPlayer {
  constructor(session,catalog) {this.auth=session;this.catalog=catalog;this.host=session.host;this.device=null;this.current=null;this.queueCache=null;this.queueMetadata=new Map();this.connectWebgate=null;this.dealerUrl=null;this.openPromise=null;this.commands=[];this.blockedUntil=0;this.tail=Promise.resolve();this.stopped=false;this.lastSessionTime=0;this.resolvedCache=new Map();this.pendingObservation=null;this.protectedOccurrence=null;this.lastClusterPushAt=0;this.activeDeviceId=null;this.activeDeviceAt=0;this.activeContextUri=null;}
  check(snapshot) {this.auth.check(snapshot);if(this.stopped)throw Error('PLUGIN_STOPPED');}
  enqueue(fn) {const result=this.tail.then(fn);this.tail=result.catch(error=>{if(error.message!=='ACCOUNT_CHANGED'&&error.message!=='PLUGIN_STOPPED'){const code=/^SPOTIFY_[A-Z_0-9]+$/.test(error.message)?error.message:'UNKNOWN_ERROR';this.host.log('Spotify Web Player operation failed ('+code+')');}});return result;}
  async post(path,body,snapshot,method='POST',{keepDeviceOnConflict=false}={}) {
    if(!this.device)throw Error('SPOTIFY_DEALER_CLOSED');
    const url=this.device.webgate+path;
    if(isBlockedAdUrl(url))throw Error('SPOTIFY_AD_BLOCKED');
    try{return await this.auth.json(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},snapshot);}
    catch(error){
      if(error.message==='SPOTIFY_HTTP_429')this.blockedUntil=Date.now()+45000;
      if(error.message==='SPOTIFY_HTTP_404'||(error.message==='SPOTIFY_HTTP_409'&&!keepDeviceOnConflict))await this.closeDevice();
      throw error;
    }
  }
  async open(snapshot=this.auth.snapshot()) {
    this.check(snapshot);if(Date.now()<this.blockedUntil)throw Error('SPOTIFY_HISTORY_BACKOFF');
    if(this.device?.revision===snapshot.revision&&Date.now()-this.device.created<2700000)return this.device;
    if(this.openPromise)return this.openPromise;
    const promise=(async()=>{
      await this.closeDevice();this.check(snapshot);
      if(!this.host.socket?.open||!this.host.socket?.receive)throw Error('SDK_WEBSOCKET_REQUIRED');
      const resolveEndpoints=async()=>{
        if(this.dealerUrl&&this.connectWebgate)return {dealer:this.dealerUrl,webgate:this.connectWebgate};
        const endpoints=await this.auth.publicJson('https://apresolve.spotify.com/?type=dealer-g2&type=spclient');
        this.check(snapshot);
        const dealer=endpoints['dealer-g2']?.[0],webgate=endpoints.spclient?.[0];
        if(typeof dealer!=='string'||typeof webgate!=='string'||![dealer,webgate].every(x=>/^[A-Za-z0-9.-]+\.spotify\.com(?::443)?$/.test(x)))throw Error('INVALID_SPOTIFY_ENDPOINT');
        this.dealerUrl='wss://'+dealer.replace(/:443$/,'');
        this.connectWebgate='https://'+webgate.replace(/:443$/,'');
        return {dealer:this.dealerUrl,webgate:this.connectWebgate};
      };
      const [{dealer,webgate},token]=await Promise.all([
        resolveEndpoints(),
        this.auth.token(snapshot).catch(error=>{this.check(snapshot);return this.auth.desktopToken(snapshot);})
      ]);
      const id=await this.host.socket.open({url:dealer+'?access_token='+encodeURIComponent(token)});
      try{this.check(snapshot);}catch(error){await this.host.socket.close(id);throw error;}
      const device={id,revision:snapshot.revision,webgate,deviceId:randomId(40),created:Date.now(),sequence:0,unsubscribe:null};this.device=device;
      try {
        const deadline=Date.now()+10000;
        while(!device.connectionId&&Date.now()<deadline)await this.read(device,deadline-Date.now(),snapshot);
        if(!device.connectionId)throw Error('SPOTIFY_DEALER_TIMEOUT');const connectionId=device.connectionId;this.check(snapshot);
        const observer={member_type:'CONNECT_STATE',device:{device_info:{capabilities:{can_be_player:false,hidden:true,needs_full_player_state:true}}}};
        const payload={device:{brand:'SpotifyHarmonyGeneric',capabilities:{change_volume:true,enable_play_token:true,supports_file_media_type:true,play_token_lost_behavior:'pause',disable_connect:false,audio_podcasts:true,manifest_formats:['file_ids_mp3','file_urls_mp3','file_ids_mp4','file_ids_mp4_dual'],supports_preferred_media_type:true,supports_playback_offsets:true,supports_playback_speed:true},device_id:device.deviceId,device_type:'computer',metadata:{},model:'harmony-4.72.0-web-player',name:'Spotify Web Player',platform_name:PLATFORM,platform_identifier:PLATFORM,is_group:false,correlation_id:randomId(),client_version:SDK},outro_endcontent_snooping:false,connection_id:connectionId,client_version:SDK,volume:65535};
        const [obsCluster,response]=await Promise.all([
          this.auth.json(device.webgate+'/connect-state/v1/devices/hobs_'+device.deviceId.slice(0,35),{method:'PUT',headers:{'Content-Type':'application/json','X-Spotify-Connection-Id':connectionId},body:JSON.stringify(observer)},snapshot).catch(error=>{this.check(snapshot);return null;}),
          this.post('/track-playback/v1/devices',payload,snapshot)
        ]);
        this.check(snapshot);
        if(obsCluster){
          const obsQueue=clusterQueue(obsCluster,{allowSparse:true});
          if(obsQueue){this.lastClusterPushAt=Date.now();this.cacheQueue({...obsQueue,webgate:device.webgate},snapshot,{preview:true});}
        }
        device.sequence=Number(response.initial_seq_num)||0;return device;
      }catch(error){if(this.device===device)await this.closeDevice();throw error;}
    })();this.openPromise=promise;
    try{return await promise;}finally{if(this.openPromise===promise)this.openPromise=null;}
  }
  async read(device,timeoutMs,snapshot) {
    let message;
    try {
      const event=await this.host.socket.receive(device.id,Math.max(0,Math.min(timeoutMs,10000)));
      if(!event){this.check(snapshot);return false;}
      if(event.type!=='text')throw Error('SPOTIFY_DEALER_CLOSED');
      message=dealerMessage(event.text);
      if(message.ping)await this.host.socket.send(device.id,JSON.stringify({type:'pong'}));
    } catch(error) {
      this.check(snapshot);
      if(this.device===device)await this.closeDevice();
      throw Error('SPOTIFY_DEALER_CLOSED');
    }
    this.check(snapshot);
    if(message.connectionId)device.connectionId=message.connectionId;
    if(message.cluster){
      if(message.cluster.active_device_id){this.activeDeviceId=message.cluster.active_device_id;this.activeDeviceAt=Date.now();}
      if(!isAdItem(message.cluster.player_state?.track)){
        this.activeContextUri=message.cluster.player_state?.context_uri??message.cluster.player_state?.context?.uri??null;
        const queue=clusterQueue(message.cluster,{allowSparse:true});if(queue){this.lastClusterPushAt=Date.now();this.cacheQueue({...queue,webgate:device.webgate},snapshot,{preview:true});}
      }
    }
    if(message.command){this.commands.push(message.command);while(this.commands.length>32)this.commands.shift();}
    return true;
  }
  async waitCommand(snapshot) {
    const deadline=Date.now()+10000;
    while(!this.commands.length&&Date.now()<deadline)await this.read(this.device,deadline-Date.now(),snapshot);
    if(!this.commands.length)throw Error('SPOTIFY_DEALER_TIMEOUT');return this.commands.shift();
  }
  async dismissAdState(device,adState,snapshot,expectedTrackId=null) {
    if(!device||!adState)return null;
    try {
      const payload=statePayload({stateMachineId:adState.stateMachineId,stateId:adState.stateId,durationMs:adState.durationMs},
        {position:adState.durationMs,previousPosition:0,paused:true,source:'track_data_finalized',stats:false},++device.sequence);
      const response=await this.post('/track-playback/v1/devices/'+device.deviceId+'/state',payload,snapshot,'PUT',{keepDeviceOnConflict:true});
      this.check(snapshot);
      if(response?.state_machine&&response?.updated_state_ref){
        const resolved=resolvePlayableState(response.state_machine,response.updated_state_ref,expectedTrackId,{allowSparse:true});
        if(resolved.queue){
          return {...resolved.queue,webgate:device.webgate};
        }
      }
    } catch(error) {
      this.check(snapshot);
      if(['SPOTIFY_HTTP_429','ACCOUNT_CHANGED','PLUGIN_STOPPED'].includes(error.message))throw error;
    }
    return null;
  }
  async requestState(item,snapshot,contextUri,{isSuperseded}={}) {
    if(isSuperseded?.())throw Error('SPOTIFY_SUPERSEDED');
    const device=await this.open(snapshot),id=playbackTrackId(item);if(!id)throw Error('SPOTIFY_TRACK_REQUIRED');
    if(!(this.activeDeviceId===device.deviceId&&!isPlaylistContext(this.activeContextUri)&&Date.now()-this.activeDeviceAt<5000)){
      const cluster=await this.readConnectCluster(snapshot);
      this.activeDeviceId=cluster?.active_device_id||null;
      this.activeDeviceAt=Date.now();
      this.activeContextUri=cluster?.player_state?.context_uri??cluster?.player_state?.context?.uri??null;
      if(isExternalPlaylistPlaying(cluster,device.deviceId)){
        throw Error('SPOTIFY_PLAYLIST_ACTIVE');
      }
    }
    const uri='spotify:track:'+id;
    const isCollectionContext=typeof contextUri==='string'&&/^(?:metrofuse:[^:]+:)?(?:spotify:)?collection(?::.+)?$/i.test(contextUri.trim());
    const playableContext=isCollectionContext?null:contextUri;
    const contexts=(playableContext&&isPlaylistContext(playableContext))
      ?[playableContext]
      :[playableContext,uri,'spotify:station:track:'+id].filter((v,i,all)=>v&&all.indexOf(v)===i);
    this.commands.length=0;
    for(const context of contexts) {
      if(isSuperseded?.())throw Error('SPOTIFY_SUPERSEDED');
      let active=this.device??device;
      try {
        for(let adBypass=0;adBypass<3;adBypass++){
          if(isSuperseded?.())throw Error('SPOTIFY_SUPERSEDED');
          active=this.device??await this.open(snapshot);
          await this.post('/connect-state/v1/player/command/from/'+active.deviceId+'/to/'+active.deviceId,
            {command:{endpoint:'play',context:{uri:context,url:'context://'+context},play_origin:{feature_identifier:'web-player',feature_version:SDK},options:{license:'',skip_to:{track_uri:uri},initially_paused:false},logging_params:{page_instance_ids:[],interaction_ids:[],command_id:randomId()}}},snapshot);
          let adSkipPending=false;
          for(let n=0;n<32;n++) {
            const command=await this.waitCommand(snapshot);this.check(snapshot);
            if(isSuperseded?.())throw Error('SPOTIFY_SUPERSEDED');
            const resolved=resolvePlayableState(command.state_machine,command.state_ref,id,{allowSparse:true});
            if(resolved.queue){
              for(const ad of resolved.bypassedAds){
                const recovered=await this.dismissAdState(active,ad,snapshot,id);
                if(recovered&&recovered.stateId){
                  resolved.queue.stateMachineId=recovered.stateMachineId;
                  resolved.queue.stateId=recovered.stateId;
                }
              }
              this.activeDeviceId=active.deviceId;this.activeDeviceAt=Date.now();this.activeContextUri=context;
              this.cacheQueue({...resolved.queue,webgate:active.webgate},snapshot,{preview:true});
              return resolved.queue;
            }
            if(resolved.adOnly){
              const recovered=await this.dismissAdState(active,resolved.adOnly,snapshot,id);
              if(recovered){
                this.activeDeviceId=active.deviceId;this.activeDeviceAt=Date.now();this.activeContextUri=context;
                this.cacheQueue(recovered,snapshot,{preview:true});
                return recovered;
              }
              adSkipPending=true;
              break;
            }
          }
          if(!adSkipPending)break;
        }
      }catch(error){this.check(snapshot);if(['SPOTIFY_SUPERSEDED','SPOTIFY_DEALER_CLOSED','SPOTIFY_HTTP_429','ACCOUNT_CHANGED','PLUGIN_STOPPED'].includes(error.message))throw error;}
    }throw Error('SPOTIFY_PLAYBACK_STATE_UNAVAILABLE');
  }
  async hydrateQueue(queueObj,snapshot) {
    if(!queueObj)return null;
    if(!queueObj.tracks.some(item=>item._sparse||!item.artist))return queueObj;
    const byId=new Map();
    const missing=[];
    for(const item of queueObj.tracks){
      if(!item._sparse&&item.artist)continue;
      const id=entityId(item.id);
      if(!id)continue;
      const cached=this.queueMetadata.get(id);
      if(cached)byId.set(id,cached);
      else if(!missing.includes(id))missing.push(id);
    }
    if(missing.length&&typeof this.catalog?.hydrate==='function'){
      try {
        const hydrated=await this.catalog.hydrate(missing.map(id=>({uri:'spotify:track:'+id})),snapshot);
        this.check(snapshot);
        for(const item of hydrated){
          const id=entityId(item.id);
          if(id){
            byId.set(id,item);
            this.queueMetadata.set(id,item);
            if(this.queueMetadata.size>1000)this.queueMetadata.delete(this.queueMetadata.keys().next().value);
          }
        }
      }catch(error){this.check(snapshot);}
    }
    const stillMissing=missing.filter(id=>!byId.has(id));
    if(stillMissing.length&&queueObj.webgate){
      for(let offset=0;offset<stillMissing.length;offset+=6){
        const batch=stillMissing.slice(offset,offset+6);
        const results=await Promise.all(batch.map(id=>this.readQueueMetadata(id,queueObj.webgate,snapshot)));
        results.forEach((item,i)=>{if(item)byId.set(batch[i],item);});
      }
    }
    const resolved=queueObj.tracks.map(item=>{
      const full=byId.get(entityId(item.id));
      if(item._sparse)return full??null;
      return (!item.artist&&full)?full:item;
    });
    if(resolved.some(item=>!item))return null;
    return {...queueObj,tracks:resolved};
  }
  async readQueueMetadata(id,webgate,snapshot) {
    if(!id)return null;
    if(this.queueMetadata.has(id))return this.queueMetadata.get(id);
    const gid=[...id].reduce((value,char)=>value*62n+BigInt(SPOTIFY_BASE62.indexOf(char)),0n).toString(16).padStart(32,'0');
    if(gid.length!==32)return null;
    try{
      const token=await this.auth.token(snapshot);
      const response=await this.auth.request({url:webgate+'/metadata/4/track/'+gid,responseType:'base64',
        headers:{Accept:'application/x-protobuf',Authorization:'Bearer '+token},maxBytes:524288});
      this.check(snapshot);
      const item=response.status===200&&response.bodyEncoding==='base64'?metadataTrack(unbase64(response.body),id):null;
      if(item){
        this.queueMetadata.set(id,item);
        if(this.queueMetadata.size>1000)this.queueMetadata.delete(this.queueMetadata.keys().next().value);
      }
      return item;
    }catch(error){this.check(snapshot);return null;}
  }
  async connectEndpoint(snapshot) {
    if(this.device?.webgate)return this.device.webgate;
    if(this.connectWebgate)return this.connectWebgate;
    const endpoints=await this.auth.publicJson('https://apresolve.spotify.com/?type=spclient');
    this.check(snapshot);
    const host=endpoints.spclient?.[0];
    if(typeof host!=='string'||!/^[-a-z0-9.]+\.spotify\.com(?::443)?$/i.test(host))throw Error('INVALID_SPOTIFY_ENDPOINT');
    return this.connectWebgate='https://'+host.replace(/:443$/,'');
  }
  async readConnectCluster(snapshot) {
    const webgate=await this.connectEndpoint(snapshot);
    const root=await this.auth.json(webgate+'/connect-state/v1/cluster',{},snapshot);
    return root.cluster??root;
  }
  cacheQueue(queue,snapshot,{preview=false}={}) {
    const cached=this.queueCache;
    if(preview&&queue.tracks.length>1&&cached?.revision===snapshot.revision&&Date.now()-cached.at<60000&&
        queue.tracks.length<cached.tracks.length&&queue.tracks.every((item,i)=>item.id===cached.tracks[i].id))return cached;
    return this.queueCache={...queue,revision:snapshot.revision,at:Date.now()};
  }
  async fetchQueue(snapshot,expectedId) {
    if(Date.now()<this.blockedUntil){
      return (expectedId&&this.queueCache?.revision===snapshot.revision&&entityId(this.queueCache.tracks[0]?.id)===expectedId)?this.queueCache:null;
    }
    const cluster=await this.readConnectCluster(snapshot).catch(()=>{this.check(snapshot);return null;});
    if(cluster?.active_device_id){this.activeDeviceId=cluster.active_device_id;this.activeDeviceAt=Date.now();}
    const remoteTrackId=machineTrackId(cluster?.player_state?.track);
    if(expectedId&&remoteTrackId&&remoteTrackId!==expectedId){
      const propagating=this.current&&entityId(this.current.trackUri)===expectedId&&Date.now()-this.current.startedAtMs<6000;
      if(propagating&&this.queueCache?.revision===snapshot.revision&&entityId(this.queueCache.tracks[0]?.id)===expectedId)return this.queueCache;
      this.queueCache=null;return null;
    }
    const queue=clusterQueue(cluster,{allowSparse:true});
    if(queue){
      const webgate=await this.connectEndpoint(snapshot);
      return this.cacheQueue({...queue,webgate},snapshot,{preview:true});
    }
    if(!this.auth.isRestBackedOff?.()){
      const response=await this.auth.rest('/me/player/queue',{},snapshot).catch(()=>{this.check(snapshot);return null;});
      if(response?.currently_playing===null){
        this.queueCache=null;
        return null;
      }
      const remoteId=playbackTrackId(response?.currently_playing);
      if(expectedId&&remoteId&&remoteId!==expectedId){
        this.queueCache=null;
        return null;
      }
      const full=webApiQueue(response);
      if(full)return this.cacheQueue(full,snapshot);
    }
    const propagating=expectedId&&this.current&&entityId(this.current.trackUri)===expectedId&&Date.now()-this.current.startedAtMs<6000;
    if(propagating&&this.queueCache?.revision===snapshot.revision&&entityId(this.queueCache.tracks[0]?.id)===expectedId)return this.queueCache;
    return null;
  }
  async resolveTrack(item,identity) {
    if(playbackTrackId(item))return item;
    const key=item?.id??identity?.canonicalId;
    if(key&&this.resolvedCache.has(key))return this.resolvedCache.get(key);
    if(!this.catalog?.resolve)return null;
    const resolved=await this.catalog.resolve({track:item,identity});
    if(key&&resolved){this.resolvedCache.set(key,resolved);while(this.resolvedCache.size>256)this.resolvedCache.delete(this.resolvedCache.keys().next().value);}
    return resolved;
  }
  async queue(request={}) {
    const snapshot=this.auth.snapshot();let item=request.track??(request.identity?await this.resolveTrack(null,request.identity):this.host.playerState?.()?.track);
    if(item&&!playbackTrackId(item))item=await this.resolveTrack(item,request.identity);this.check(snapshot);const id=playbackTrackId(item);
    if(request.track&&!id)return {tracks:[],source:'spotify-web-player',complete:false};
    let cached=this.queueCache?.revision===snapshot.revision&&Date.now()-this.queueCache.at<600000?this.queueCache:null;
    if(request.refresh||!cached||(id&&entityId(cached.tracks[0].id)!==id)) {
      cached=request.cacheOnly?null:await this.fetchQueue(snapshot,id);
    }
    cached=await this.hydrateQueue(cached,snapshot);
    if(!cached)return {tracks:[],source:'spotify-web-player',complete:false};
    return {tracks:cached.tracks.slice((cached.currentIndex??0)+1),current:cached.tracks[cached.currentIndex??0],contextUri:cached.contextUri,source:'spotify-web-player',complete:cached.complete};
  }
  async reportState(data,snapshot) {
    const current=this.current;if(!current)return;
    const device=await this.open(snapshot);
    if(current.deviceId&&current.deviceId!==device.deviceId) {
      if(data.source!=='track_data_finalized') {
        const state=await this.requestState({id:current.trackUri},snapshot,current.contextUri);
        current.stateMachineId=state.stateMachineId;
        current.stateId=state.stateId;
      }
      current.deviceId=device.deviceId;
    }
    const payload=statePayload(current,data,++device.sequence);
    const response=await this.post('/track-playback/v1/devices/'+device.deviceId+'/state',payload,snapshot,'PUT',{keepDeviceOnConflict:data.source==='track_data_finalized'});this.check(snapshot);
    const resolved=resolvePlayableState(response.state_machine,response.updated_state_ref,entityId(current.trackUri),{allowSparse:true});
    if(resolved.queue){
      current.stateMachineId=resolved.queue.stateMachineId;current.stateId=resolved.queue.stateId;current.playbackId=resolved.queue.playbackId??current.playbackId;
      this.cacheQueue({...resolved.queue,webgate:device.webgate},snapshot,{preview:true});
    }
  }
  async batch(events,snapshot) {
    const cleanEvents=(events||[]).filter(e=>!/^spotify:ads?:/i.test(String(e?.message?.play_track??'')));
    if(!cleanEvents.length)return;
    const webgate=this.device?.webgate??'https://gew1-spclient.spotify.com';
    try{await this.auth.auth(webgate+'/melody/v1/msg/batch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_version:'0.0.0',platform:PLATFORM,sdk_id:SDK,messages:cleanEvents})},snapshot);}
    catch(error){if(error.message==='SPOTIFY_HTTP_429')this.blockedUntil=Date.now()+45000;throw error;}
  }
  async begin(item,playback,snapshot,occurrence,{isSuperseded}={}) {
    if(isSuperseded?.())return;
    const resolved=await this.resolveTrack(item,{canonicalId:item.id,isrc:item.extras?.isrc});this.check(snapshot);
    if(isSuperseded?.())return;
    const id=playbackTrackId(resolved);if(!id)return;
    const contextUri=item.extras?.['spotify.contextUri'];
    const state=await this.requestState(resolved,snapshot,contextUri,{isSuperseded});this.check(snapshot);
    if(isSuperseded?.())return;
    const now=Date.now();this.lastSessionTime=Math.max(now,this.lastSessionTime+1);const initialPos=Math.max(0,Number(playback.position)||0);
    const current={trackUri:'spotify:track:'+id,hostTrackId:item.id,occurrence,
      stateMachineId:state.stateMachineId,stateId:state.stateId,playbackId:state.playbackId??randomId(),sessionId:String(this.lastSessionTime),correlationId:randomId(),startedAtMs:now,durationMs:state.durationMs||resolved.duration,
      contextUri,deviceId:this.device?.deviceId,lastPosition:initialPos,lastTime:now,playing:playback.playing,playedMs:0,reported:false};
    this.current=current;
    try {
      await this.reportState({position:current.lastPosition,previousPosition:0,paused:!playback.playing,source:'before_track_load',stats:false},snapshot);
      await this.batch(historyEvents(current,'start'),snapshot);
      if(isSuperseded?.())return;
      await this.reportState({position:current.lastPosition,previousPosition:current.lastPosition,paused:!playback.playing,source:'started_playing',stats:false},snapshot);
    } catch(error) {
      if(this.current===current)this.current=null;
      throw error;
    }
  }
  async finish(snapshot,{updateDeviceState=true}={}) {
    const current=this.current;if(!current||current.finalized)return;this.check(snapshot);current.finalized=true;
    const position=Math.min(current.durationMs,Math.max(0,current.lastPosition));
    try{
      await this.batch(historyEvents(current,'finalize',current.playedMs,'',position),snapshot);
      if(updateDeviceState)await this.reportState({position,previousPosition:position,paused:true,source:'track_data_finalized',stats:true},snapshot);
    }finally{if(this.current===current)this.current=null;}
  }
  async observe(playback,{isSuperseded}={}) {
    if(this.stopped||!this.auth.cookie)return;
    const snapshot=this.auth.snapshot();this.check(snapshot);
    if(this.device) {
      try{for(let n=0;n<128;n++){if(!await this.read(this.device,0,snapshot))break;}}
      catch(error){if(error.message!=='SPOTIFY_DEALER_CLOSED')throw error;}
    }
    const enabled=await this.host.settings.get('historyEnabled');this.check(snapshot);if(!enabled){if(this.current){this.current=null;await this.closeDevice();}return;}
    const item=playback?.track;if(!item?.id){this.pendingObservation=null;await this.finish(snapshot);return;}
    const explicitOccurrence=typeof playback.playbackInstanceId==='string'&&playback.playbackInstanceId.trim()?playback.playbackInstanceId:null;
    const occurrence=explicitOccurrence??('track:'+item.id+':'+(playback.currentIndex??0));
    if(!explicitOccurrence) {
      if(!playback.playing){this.pendingObservation=null;await this.finish(snapshot);return;}
      const prev=this.pendingObservation,pos=Math.max(0,Number(playback.position)||0);
      if(!this.current&&(prev?.trackId!==item.id||pos<=prev.position)){this.pendingObservation={trackId:item.id,position:pos};return;}
      this.pendingObservation={trackId:item.id,position:pos};
    } else {
      this.pendingObservation=null;
    }
    if(this.current&&(this.current.hostTrackId!==item.id||(explicitOccurrence!=null&&this.current.occurrence!==explicitOccurrence&&!this.current.occurrence.startsWith('track:')))){
      try{await this.finish(snapshot,{updateDeviceState:!playback.playing});}
      catch(error){this.check(snapshot);if(this.current?.finalized)this.current=null;}
    }
    if(!this.current){
      if(playback.playing&&this.protectedOccurrence!==occurrence){
        if(isSuperseded?.())return;
        try{await this.begin(item,playback,snapshot,occurrence,{isSuperseded});}
        catch(error){
          if(error.message==='SPOTIFY_SUPERSEDED')return;
          if(error.message!=='SPOTIFY_PLAYLIST_ACTIVE')throw error;
          this.protectedOccurrence=occurrence;
        }
      }
      return;
    }
    if(explicitOccurrence!=null&&this.current.occurrence.startsWith('track:'))this.current.occurrence=explicitOccurrence;
    const current=this.current,now=Date.now(),position=Math.max(0,Number(playback.position)||0),previous=current.lastPosition,delta=position-previous;
    const sought=Math.abs(delta-(current.playing?now-current.lastTime:0))>1500&&!(previous===0&&position===0);
    if(current.playing&&!sought)current.playedMs+=Math.min(Math.max(0,delta),Math.max(0,now-current.lastTime)+1500);
    const changed=current.playing!==playback.playing;
    current.lastPosition=position;current.lastTime=now;current.playing=playback.playing;
    if(sought)await this.reportState({position,previousPosition:previous,paused:!playback.playing,source:'seek',stats:false},snapshot);
    else if(changed)await this.reportState({position,previousPosition:previous,paused:!playback.playing,source:playback.playing?'playback_started':'playback_paused',stats:false},snapshot);
    const threshold=Math.min(50000,Math.max(0,current.durationMs*0.5));
    if(!current.reported&&current.durationMs>=30000&&current.playedMs>=threshold){await this.reportState({position,previousPosition:position,paused:!playback.playing,source:'played_threshold_reached',stats:false},snapshot);current.reported=true;}
  }
  async closeDevice() {
    const device=this.device;this.device=null;this.commands=[];this.activeDeviceId=null;this.activeDeviceAt=0;this.activeContextUri=null;
    if(device){device.unsubscribe?.();try{await this.host.socket.close(device.id);}catch{}}
  }
  async reset() {this.current=null;this.queueCache=null;this.queueMetadata.clear();this.connectWebgate=null;this.dealerUrl=null;this.lastClusterPushAt=0;this.blockedUntil=0;this.pendingObservation=null;this.protectedOccurrence=null;this.resolvedCache.clear();await this.closeDevice();}
  async stop() {this.stopped=true;await this.reset();}
}
