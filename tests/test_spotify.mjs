import test from 'node:test';
import assert from 'node:assert/strict';
import {utf8,text,base64,unbase64,sha1,hmacSha1,totp,protoBytes,protoString,protobuf,varint} from '../javascript/modules/encoding.js';
import {cookieInput,SpotifySession,webLogin} from '../javascript/modules/account.js';
import {track,album,artist,playlist,entityId,matchTrack,homeShelves,parseCanvas,usableCanvas,lyrics,SpotifyCatalog} from '../javascript/modules/catalog.js';
import {isAdItem,isBlockedAdUrl,resolvePlayableState,stateMachineQueue,clusterQueue,machineTrack,dealerMessage,statePayload,historyEvents,isPlaylistContext,isProtectedQueueContext,isExternalPlaylistPlaying,SpotifyWebPlayer} from '../javascript/modules/webplayer.js';
const ID='0000000000000000000001',OTHER='0000000000000000000002',URI='spotify:track:'+ID;
const raw=(id=ID)=>({id,name:'One',artists:[{id:OTHER,name:'Artist'}],album:{id:OTHER,name:'Album',images:[{url:'https://i.scdn.co/image/cover'}]},duration_ms:180000,external_ids:{isrc:'USAAA0000001'},explicit:true});
const hex=bytes=>bytes.map(x=>x.toString(16).padStart(2,'0')).join('');
const response=(body,status=200,extra={})=>({status,body:typeof body==='string'?body:JSON.stringify(body),...extra});
function authHost(fn){return {http:fn,log(){},settings:{get:async()=>false},locale:()=>({timeZone:'Asia/Kolkata'})};}
function ready(fn){const session=new SpotifySession(authHost(fn));session.cookie='sp_dc=test';session.tokenCache={cookie:session.cookie,value:'web',expires:Date.now()+3600000};return session;}
const machine={state_machine_id:'machine',tracks:[{uri:URI,metadata:{name:'One',artist_name:'Artist',duration:180000},logData:{playbackId:'play'}},{uri:'spotify:track:'+OTHER,metadata:{name:'Two',artist_name:'Artist'}}],states:[{state_id:'s0',track:0,transitions:{show_next:{state_index:1}}},{state_id:'s1',track:0,transitions:{show_next:{state_index:2}}},{state_id:'s2',track:1,transitions:{}}]};

test('UTF8, Base64 and SHA1 known vectors',()=>{assert.equal(text(utf8('A??�')),'A??�');assert.equal(base64(utf8('hello')),'aGVsbG8=');assert.deepEqual(unbase64('aGVsbG8='),utf8('hello'));assert.equal(hex(sha1(utf8('abc'))),'a9993e364706816aba3e25717850c26c9cd0d89d');assert.equal(hex(hmacSha1(utf8('key'),utf8('The quick brown fox jumps over the lazy dog'))),'de7c9b85b8b78aa6bc8a7a36f70a90701c9db4d9');});
test('RFC6238 six-digit TOTP',()=>{assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',59),'287082');assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',1111111109),'081804');});
test('protobuf roundtrip and truncation rejection',()=>{const bytes=protoBytes(1,protoString(2,'canvas'));assert.equal(text(protobuf(protobuf(bytes).get(1)[0]).get(2)[0]),'canvas');assert.throws(()=>protobuf([10,6,1]),/INVALID_PROTOBUF/);assert.throws(()=>unbase64('a='),/INVALID_BASE64/);});
test('cookie input rejects injection and keeps only Spotify cookies',()=>{assert.equal(cookieInput('sp_dc=abc; other=secret; sp_t=xyz'),'sp_dc=abc; sp_t=xyz');for(const value of ['sp_t=only','sp_dc=abc\r\nX: bad','sp_dc=a\0b'])assert.throws(()=>cookieInput(value));});
test('REST metadata keeps factual ISRC, IDs and milliseconds',()=>{const value=track(raw());assert.equal(value.duration,180000);assert.equal(value.extras.isrc,'USAAA0000001');assert.equal(value.extras.explicit,'true');assert.equal(JSON.parse(value.extras['spotify.metadata']).name,'One');assert.equal(album(raw().album).title,'Album');assert.equal(artist(raw().artists[0]).name,'Artist');});
test('GraphQL wrapped tracks retain library _uri',()=>{const value=track({track:{_uri:URI,data:{...raw(),id:undefined}}});assert.equal(value.id,URI);});
test('Spotify artwork picks the largest valid source and upgrades standalone album covers', () => {
  const small = 'ab67616d000048518863bc11d2aa12b54f5aeb36';
  const large = 'https://i.scdn.co/image/ab67616d0000b2738863bc11d2aa12b54f5aeb36';
  const sources = [
    {url: 'https://i.scdn.co/image/small', width: 64},
    {url: '', width: 1000},
    {url: large, height: 640},
  ];
  const albumValue = {...raw().album, images: [], coverArt: {sources}};
  assert.equal(track({...raw(), album: albumValue}).artwork, large);
  assert.equal(album(albumValue).artwork, large);
  assert.equal(playlist({id: ID, name: 'Playlist', images: {items: [{sources}]}}).artwork, large);
  assert.equal(machineTrack({uri: URI, metadata: {name: 'One', image_url: 'spotify:image:' + small}}).artwork, large);
  const external = 'https://example.com/image/' + small;
  assert.equal(album({...albumValue, coverArt: {sources: [{url: external}]}}).artwork, external);
});
test('metadata matching rejects wrong artist and wrong duration',()=>{const candidate=track(raw());assert.equal(matchTrack([candidate],{title:'One',artist:'Unrelated',duration:180000}),null);assert.equal(matchTrack([candidate],{title:'One',artist:'Artist',duration:220000}),null);assert.equal(matchTrack([candidate],{isrc:'US-AAA-00-00001'}),candidate);});
test('metadata and lyrics providers skip requests while signed out',async()=>{
  await import('../javascript/index.js');
  let resolveMetadata,resolveLyrics;
  const ignore=()=>{};
  const host={...authHost(()=>assert.fail('Signed-out lookup made a request')),login:ignore,home:ignore,search:ignore,catalog:ignore,lyrics:(_id,resolve)=>{resolveLyrics=resolve;},service:ignore,on:ignore,
    metadataSource:(_id,resolve)=>{resolveMetadata=resolve;}};
  await globalThis.plugin.init(host);
  try {
    assert.equal(await resolveMetadata({identity:{canonicalId:URI}}),null);
    assert.equal(await resolveLyrics({identity:{canonicalId:URI}}),null);
  } finally {
    await globalThis.plugin.dispose();
  }
});
test('Home parses factual album and playlist shelf',()=>{const shelves=homeShelves({sections:[{title:{text:'For you'},sectionItems:{items:[{data:{...raw().album,uri:'spotify:album:'+OTHER,__typename:'Album'}},{data:{id:ID,name:'Playlist',type:'playlist'}}]}}]});assert.equal(shelves.length,1);assert.equal(shelves[0].items.length,2);});
test('Canvas verifies requested URI and rejects manifests',()=>{const safe='https://canvaz.scdn.co/a.mp4',canvas=uri=>protoBytes(1,[...protoString(2,safe),...protoString(5,uri)]);assert.equal(parseCanvas(canvas(URI),URI),safe);assert.equal(parseCanvas(canvas('spotify:track:'+OTHER),URI),null);for(const url of ['http://canvaz.scdn.co/a.mp4','https://evil.com/a.mp4','https://canvaz.scdn.co/a.m3u8'])assert.equal(usableCanvas(url),false);});
test('lyrics preserve synchronized timestamps',()=>{assert.deepEqual(lyrics({lyrics:{syncType:'LINE_SYNCED',lines:[{words:'hi',startTimeMs:'1000'}]}}).lines,[{text:'hi',timeMs:1000}]);});
test('state-machine queue retains adjacent duplicates and cycle completeness',()=>{const queue=stateMachineQueue(machine,{state_index:0});assert.deepEqual(queue.tracks.map(t=>t.id),[URI,URI,'spotify:track:'+OTHER]);assert.equal(queue.complete,true);const cyclic=structuredClone(machine);cyclic.states[2].transitions={show_next:{state_index:0}};assert.equal(stateMachineQueue(cyclic,{state_index:0}).complete,false);});
test('Connect cluster order preserves repetitions',()=>{const value=clusterQueue({player_state:{track:{uri:URI,metadata:{name:'One'}},next_tracks:[{uri:URI,metadata:{name:'One'}},{uri:'spotify:track:'+OTHER,metadata:{name:'Two'}}]}});assert.deepEqual(value.tracks.map(x=>x.id),[URI,URI,'spotify:track:'+OTHER]);});
test('reads the full Spotify queue without issuing playback commands or shrinking to a Connect preview', async () => {
  const calls = [];
  const session = ready(request => {
    calls.push([request.method, new URL(request.url).pathname]);
    return response({currently_playing: raw(), queue: [raw(OTHER), raw(OTHER), raw()]});
  });
  const player = new SpotifyWebPlayer(session, {});
  player.readConnectCluster = async () => null;
  player.open = async () => assert.fail('Full queue reads must not open a playback device');
  const result = await player.queue({track: track(raw()), refresh: true});
  const expected = ['spotify:track:' + OTHER, 'spotify:track:' + OTHER, URI];
  assert.equal(result.complete, true);
  assert.deepEqual(result.tracks.map(item => item.id), expected);
  assert.deepEqual(calls, [['GET', '/v1/me/player/queue']]);
  const preview = clusterQueue({player_state: {track: raw(), next_tracks: [raw(OTHER)]}});
  player.cacheQueue(preview, session.snapshot(), {preview: true});
  assert.deepEqual((await player.queue({track: track(raw())})).tracks.map(item => item.id), expected);
});

test('history playback commands preserve playlist context and leave an active Spotify playlist alone', async () => {
  const session = ready(() => assert.fail('Unexpected HTTP request'));
  const player = new SpotifyWebPlayer(session, {});
  const contextUri = 'spotify:playlist:' + OTHER;
  const source = playlist({id: OTHER, name: 'Playlist'}, [track(raw())]).tracks[0];
  assert.equal(source.extras['spotify.contextUri'], contextUri);
  player.open = async () => ({deviceId: 'plugin'});
  player.readConnectCluster = async () => ({active_device_id: 'external', player_state: {context_uri: contextUri}});
  const commands = [];
  player.post = async (_path, body) => { commands.push(body.command.context.uri); };
  await assert.rejects(player.requestState(source, session.snapshot(), contextUri), /SPOTIFY_PLAYLIST_ACTIVE/);
  assert.deepEqual(commands, []);
  player.readConnectCluster = async () => ({});
  player.waitCommand = async () => ({state_machine: machine, state_ref: {state_index: 0}});
  await player.requestState(source, session.snapshot(), contextUri);
  assert.deepEqual(commands, [contextUri]);
});

test('Connect resolves all sparse queue occurrences through internal binary metadata', async () => {
  const calls = [];
  const metadata = [
    ...protoString(2,'Resolved song'), ...protoBytes(4,protoString(2,'Artist')),
    ...varint(7*8), ...varint(360000), ...varint(9*8), 1,
  ];
  const session = ready(request => {
    const url = new URL(request.url);
    calls.push(url.pathname);
    if(url.hostname==='apresolve.spotify.com')return response({spclient:['spclient.spotify.com']});
    if(url.pathname==='/connect-state/v1/cluster')return response({player_state:{track:raw(),
      next_tracks:[{uri:'spotify:track:'+OTHER},{uri:URI},{uri:'spotify:track:'+OTHER}]}});
    assert.equal(request.responseType,'base64');
    return response(base64(metadata),200,{bodyEncoding:'base64'});
  });
  session.clientToken=async()=>null;
  const player=new SpotifyWebPlayer(session,{});
  const queue=await player.queue({track:track(raw()),refresh:true});
  assert.equal(queue.complete,true);
  assert.deepEqual(queue.tracks.map(t=>t.id),['spotify:track:'+OTHER,URI,'spotify:track:'+OTHER]);
  assert.deepEqual(queue.tracks.map(t=>[t.title,t.artist,t.duration,t.extras.explicit]),
    Array(3).fill(['Resolved song','Artist',180000,'true']));
  assert.deepEqual(calls,['/','/connect-state/v1/cluster','/metadata/4/track/00000000000000000000000000000002','/metadata/4/track/00000000000000000000000000000001']);
});
test('GID decoding and ads',()=>{assert.equal(machineTrack({gid:'00000000000000000000000000000001',metadata:{name:'One'}}).id,URI);assert.equal(machineTrack({gid:base64([...Array(15).fill(0),1]),metadata:{name:'One'}}).id,URI);assert.equal(machineTrack({uri:URI,type:'ad',metadata:{name:'Ad'}}),null);});
test('dealer messages parse ping, real state command and connection ID',()=>{assert.equal(dealerMessage('{"type":"ping"}').ping,true);assert.equal(dealerMessage({type:'message',headers:{'Spotify-Connection-Id':'connection'},payloads:[]}).connectionId,'connection');assert.equal(dealerMessage({type:'message',uri:'hm://track-playback/v1/command',payloads:[{type:'replace_state',state_machine:machine}]}).command.state_machine,machine);});
test('state and history payloads carry state reference and observed elapsed playback',()=>{const s={stateMachineId:'machine',stateId:'s0',durationMs:180000,playbackId:'real',trackUri:URI,sessionId:'session',correlationId:'correlation',startedAtMs:1000};const body=statePayload(s,{position:5000,previousPosition:1000,paused:false,stats:true},7);assert.equal(body.state_ref.state_id,'s0');assert.equal(body.seq_num,7);assert.equal(body.sub_state.position,5000);const events=historyEvents(s,'finalize',51000);assert.equal(events[0].message.ms_played,51000);assert.equal(events[1].message.playback_id,'real');});
test('401 refresh retries with fresh token',async()=>{const calls=[];const session=ready(async request=>{calls.push(request);return response({ok:true},calls.length===1?401:200);});session.token=async(s,force)=>force?'fresh':calls.length?'fresh':'web';assert.equal((await session.json('https://api.spotify.com/v1/me')).ok,true);assert.equal(calls[1].headers.Authorization,'Bearer fresh');});
test('403 uses desktop token fallback',async()=>{const calls=[];const session=ready(async request=>{calls.push(request);return response({ok:true},calls.length===1?403:200);});session.desktopToken=async()=> 'desktop';await session.json('https://api.spotify.com/v1/me');assert.equal(calls[1].headers.Authorization,'Bearer desktop');});
test('logout invalidates pending request before returning its data',async()=>{let resolve;const session=ready(()=>new Promise(r=>resolve=r));const pending=session.json('https://api.spotify.com/v1/me');await new Promise(r=>setImmediate(r));session.clear();resolve(response({id:'old-account'}));await assert.rejects(pending,/ACCOUNT_CHANGED/);});
test('anonymous web token is rejected',async()=>{const session=ready(async request=>response(request.url.includes('server-time')?{serverTime:59}:{accessToken:'anonymous',isAnonymous:true}));session.nuance={s:'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',v:1};await assert.rejects(session.token(session.snapshot(),true),/SESSION_EXPIRED/);});
test('GraphQL stale hashes refresh once',async()=>{let count=0;const session=ready(async()=>response(++count===1?{errors:[{message:'PersistedQueryNotFound hash'}]}:{data:{yes:true}}));session.hashes.set('test','a'.repeat(64));session.discoverHashes=async()=>session.hashes.set('test','b'.repeat(64));assert.equal((await session.graph('test')).data.yes,true);assert.equal(count,2);});
test('GraphQL library primary retains saved entities and continuation',async()=>{const session=ready(()=>{throw Error('REST not expected');});session.graph=async(op,vars)=>{assert.equal(op,'libraryV3');assert.deepEqual(vars.filters,['Playlists']);return {data:{me:{libraryV3:{totalCount:51,items:Array.from({length:50},()=>({item:{data:{id:ID,name:'Private',type:'playlist'}}}))}}}};};const result=await new SpotifyCatalog(session).library({});assert.equal(result.items.length,50);assert.ok(result.continuation);session.clear();await assert.rejects(new SpotifyCatalog(session).library({continuation:result.continuation}),/LOGIN_REQUIRED/);});
test('GraphQL saved tracks parsing without REST',async()=>{const session=ready(()=>{throw Error('REST not expected');});session.graph=async()=>({data:{me:{library:{tracks:{totalCount:1,items:[{track:{_uri:URI,data:{...raw(),id:undefined}}}]}}}}});const result=await new SpotifyCatalog(session).library({likedSongsOnly:true});assert.equal(result.items[0].track.id,URI);assert.equal(result.complete,true);});
test('sparse GraphQL hydration retains repeated positions',async()=>{const session=ready(()=>{});session.rest=async()=>({tracks:[raw()]});const result=await new SpotifyCatalog(session).hydrate([{uri:URI},{uri:URI}],session.snapshot());assert.deepEqual(result.map(t=>t.id),[URI,URI]);});
test('queue service excludes current occurrence but keeps later duplicate',async()=>{const session=ready(()=>{}),player=new SpotifyWebPlayer(session,{});player.queueCache={...stateMachineQueue(machine,{state_index:0}),revision:session.revision,at:Date.now()};const result=await player.queue({track:track(raw())});assert.deepEqual(result.tracks.map(t=>t.id),[URI,'spotify:track:'+OTHER]);assert.equal(result.current.id,URI);assert.equal(result.source,'spotify-web-player');});
test('history disabled and logged out never opens sockets or reports',async()=>{const session=ready(()=>{throw Error('unexpected request');}),player=new SpotifyWebPlayer(session,{});await player.observe({track:track(raw()),playing:true});session.clear();await player.observe({track:track(raw()),playing:true});assert.equal(player.current,null);});
test('dealer registration and state request use legacy actual IDs',async()=>{const calls=[],events=[{type:'text',text:JSON.stringify({type:'message',headers:{'Spotify-Connection-Id':'conn'},payloads:[]})},{type:'text',text:JSON.stringify({type:'message',uri:'hm://track-playback/v1/command',payloads:[{type:'replace_state',state_machine:machine,state_ref:{state_index:0}}]})}];const session=ready(async request=>{calls.push(request);return response(request.url.includes('apresolve')?{'dealer-g2':['dealer.spotify.com'],'spclient':['spclient.spotify.com']}:{initial_seq_num:4});});session.host.socket={open:async()=> 'socket',receive:async()=>events.shift()??null,close:async()=>{},send:async()=>{}};const player=new SpotifyWebPlayer(session,{}),state=await player.requestState(track(raw()),session.snapshot());assert.equal(state.stateId,'s0');const registration=calls.find(r=>r.url.endsWith('/track-playback/v1/devices'));assert.equal(JSON.parse(registration.body).connection_id,'conn');const command=calls.find(r=>r.url.includes('/command/from/'));assert.equal(JSON.parse(command.body).command.options.skip_to.track_uri,URI);await player.stop();});
test('adjacent duplicate playback occurrence finalizes separately',async()=>{const session=ready(()=>{});session.host.settings.get=async()=>true;const player=new SpotifyWebPlayer(session,{}),seen=[];player.begin=async(item,p)=>{seen.push(['begin',p.playbackInstanceId]);player.current={hostTrackId:item.id,occurrence:p.playbackInstanceId};};player.finish=async()=>{seen.push(['finish']);player.current=null;};await player.observe({track:track(raw()),playing:true,playbackInstanceId:'a'});await player.observe({track:track(raw()),playing:true,playbackInstanceId:'b'});assert.deepEqual(seen,[['begin','a'],['finish'],['begin','b']]);});
test('account reset clears queue and closes socket without final reports',async()=>{let closed=0;const session=ready(()=>{throw Error('report forbidden');});session.host.socket={close:async()=>closed++};const player=new SpotifyWebPlayer(session,{});player.device={id:'socket'};player.current={};player.queueCache={};session.clear();await player.reset();assert.equal(closed,1);assert.equal(player.current,null);assert.equal(player.queueCache,null);});
test('desktop device flow follows allowed redirect and sends user code only',async()=>{
 const calls=[],session=ready(async request=>{calls.push(request);
  if(request.url.endsWith('/device/authorize'))return response({device_code:'device',user_code:'ABCD',verification_uri_complete:'https://accounts.spotify.com/pair/start'});
  if(request.url.endsWith('/pair/start'))return response('',302,{headers:{Location:'//accounts.spotify.com/pair/confirm?flow_ctx=context%3A1'},setCookies:['csrf_cookie=value; Path=/; Secure']});
  if(request.url.includes('/pair/confirm'))return response('<script id="__NEXT_DATA__">{"props":{"initialToken":"csrf"}}</script>',200,{finalUrl:request.url});
  if(request.url.includes('/pair/api/resolve'))return response({result:'ok'});
  if(request.url.endsWith('/api/token'))return response({access_token:'desktop',expires_in:3600});
  throw Error('Unexpected endpoint');
 });assert.equal(await session.desktopToken(),'desktop');const confirm=calls.find(r=>r.url.includes('/pair/api/resolve'));assert.deepEqual(JSON.parse(confirm.body),{code:'ABCD'});assert.equal(confirm.headers['x-csrf-token'],'csrf');assert.ok(confirm.headers.Cookie.includes('csrf_cookie=value'));assert.ok(calls.at(-1).body.includes('device_code=device'));
});
test('desktop flow rejects external redirect before sending credentials',async()=>{const calls=[],session=ready(async request=>{calls.push(request);return request.url.endsWith('/device/authorize')?response({device_code:'device',user_code:'ABCD',verification_uri_complete:'https://accounts.spotify.com/pair/start'}):response('',302,{headers:{location:'https://evil.example/steal'}});});await assert.rejects(session.desktopToken(),/INVALID_SPOTIFY_REDIRECT/);assert.equal(calls.length,2);});
test('Web Player bundle discovers tuple and persistedQuery hash encodings',async()=>{for(const body of ['["custom","query","'+ 'f'.repeat(64)+'"]','operationName:"custom",extensions:{persistedQuery:{sha256Hash:"'+'f'.repeat(64)+'"}}']){const session=ready(async request=>response(request.url==='https://open.spotify.com/'?'<script src="https://open.spotify.com/web-player/main.js"></script>':body));await session.discoverHashes(new Set(['custom']));assert.equal(session.hashes.get('custom'),'f'.repeat(64));}});
test('real report transport PUT and melody batch preserve payload IDs',async()=>{const calls=[],session=ready(async request=>{calls.push(request);return response({});});const player=new SpotifyWebPlayer(session,{});player.device={id:'socket',revision:0,created:Date.now(),webgate:'https://spclient.spotify.com',deviceId:'device',sequence:2};player.current={stateMachineId:'machine',stateId:'s0',durationMs:180000,playbackId:'real',trackUri:URI,sessionId:'session',correlationId:'correlation',startedAtMs:1000};player.fetchQueue=async()=>null;await player.reportState({position:60000,previousPosition:59000,paused:false,stats:true},session.snapshot());await player.batch(historyEvents(player.current,'finalize',51000),session.snapshot());const reportCalls=calls.filter(c=>!c.url.includes('clienttoken.spotify.com'));assert.equal(reportCalls[0].method,'PUT');assert.equal(JSON.parse(reportCalls[0].body).state_ref.state_machine_id,'machine');assert.ok(reportCalls[1].url.endsWith('/melody/v1/msg/batch'));assert.equal(JSON.parse(reportCalls[1].body).messages[1].message.ms_played,51000);});
test('account switch while socket opens closes late socket and never registers',async()=>{let opened,closed=0;const session=ready(async()=>response({'dealer-g2':['dealer.spotify.com'],spclient:['spclient.spotify.com']}));session.host.socket={open:()=>new Promise(r=>opened=r),receive:async()=>null,close:async()=>closed++};const player=new SpotifyWebPlayer(session,{}),pending=player.open();await new Promise(r=>setImmediate(r));session.clear();opened('late');await assert.rejects(pending,/ACCOUNT_CHANGED/);assert.equal(closed,1);assert.equal(player.device,null);});
test('entry point registers provider/service contracts and disables routine observer failures',async()=>{await import('../javascript/index.js');const registrations={},host=authHost(()=>{throw Error('no network');});Object.assign(host,{login:v=>registrations.login=v,loginState:v=>registrations.state=v,home:v=>registrations.home=v,search:(k,v)=>registrations.search=v,catalog:(k,v)=>registrations.catalog=v,metadataSource:(k,v)=>registrations.metadata=v,lyrics:(k,v)=>registrations.lyrics=v,service:(k,v)=>registrations[k]=v,on:(k,v)=>{registrations[k]=v;return()=>registrations.unsubscribed=true;}});await globalThis.plugin.init(host);for(const key of ['spotify.canvas/v1','artwork.canvas/v1','spotify.queue/v1','spotify.history/v1','catalog.artist-metadata/v1'])assert.equal(typeof registrations[key],'function');await registrations.playback_changed({track:track(raw()),playing:true});await registrations.login.logout();assert.deepEqual(registrations.state,{loggedIn:false});await globalThis.plugin.dispose();assert.equal(registrations.unsubscribed,true);});
test('metadata direct ID uses GraphQL when private REST is forbidden',async()=>{const session=ready(()=>{});session.graph=async()=>({data:{tracks:[{...raw(),external_ids:undefined}]}});session.rest=async()=>{throw Error('SPOTIFY_HTTP_403');};const value=await new SpotifyCatalog(session).resolve({identity:{canonicalId:URI}});assert.equal(value.id,URI);assert.equal(value.title,'One');});
test('library REST fallback and liked flag remain factual',async()=>{const session=ready(()=>{});session.graph=async()=>{throw Error('SPOTIFY_GRAPHQL_UNAVAILABLE');};session.rest=async()=>({items:[{track:raw()}],next:null});const value=await new SpotifyCatalog(session).library({likedSongsOnly:true});assert.equal(value.items[0].track.extras.likeStatus,'LIKE');assert.equal(value.complete,true);});
test('current advertisement state cannot masquerade as next track',()=>{const value=structuredClone(machine);value.tracks[0]={uri:'spotify:ad:advert',metadata:{name:'Ad'}};assert.equal(stateMachineQueue(value,{state_index:0}),null);});
test('unknown metadata match never replaces host queue with remote current',async()=>{const session=ready(()=>{}),player=new SpotifyWebPlayer(session,{resolve:async()=>null});const result=await player.queue({track:{id:'foreign-id',title:'Unknown'}});assert.equal(result.complete,false);assert.deepEqual(result.tracks,[]);});
test('millisecond durations survive GraphQL, state-machine fallback and history initialization',async()=>{const graph=track({uri:URI,name:'One',artists:{items:[{profile:{name:'Artist'}}]},duration:{totalMilliseconds:180000}});assert.equal(graph.duration,180000);const m=structuredClone(machine);delete m.tracks[0].metadata.duration;m.tracks[0].duration_ms=180000;assert.equal(stateMachineQueue(m,{state_index:0}).durationMs,180000);const session=ready(()=>{}),player=new SpotifyWebPlayer(session,{});player.requestState=async()=>({durationMs:0,stateMachineId:'machine',stateId:'s0'});player.reportState=async()=>{};player.batch=async()=>{};await player.begin(track(raw()),{playing:true,position:0,playbackInstanceId:'real'},session.snapshot());assert.equal(player.current.durationMs,180000);});
test('millisecond matching enforces twelve-second tolerance',()=>{const candidate=track(raw());assert.equal(matchTrack([candidate],{title:'One',artist:'Artist',duration:192001}),null);assert.equal(matchTrack([candidate],{title:'One',artist:'Artist',duration:184000}),candidate);});
test('malformed and missing Connect upcoming lists cannot clear host queue',()=>{for(const next_tracks of [undefined,{},[{}],[{uri:URI,metadata:{name:'One'}},{}]])assert.equal(clusterQueue({player_state:{track:{uri:URI,metadata:{name:'One'}},next_tracks}}),null);assert.equal(clusterQueue({player_state:{track:{uri:URI,metadata:{name:'One'}},next_tracks:[]}}).complete,true);});
test('unparseable mid-chain and dangling state transitions remain incomplete',()=>{const malformed=structuredClone(machine);malformed.tracks[1]={};assert.equal(stateMachineQueue(malformed,{state_index:0}).complete,false);const dangling=structuredClone(machine);dangling.states[2].transitions.show_next={state_index:99};assert.equal(stateMachineQueue(dangling,{state_index:0}).complete,false);});
test('threshold state emits no verification batch and finalizes once with distinct media position',async()=>{const session=ready(()=>{});session.host.settings.get=async()=>true;const player=new SpotifyWebPlayer(session,{}),states=[],batches=[];player.current={stateMachineId:'machine',stateId:'s0',hostTrackId:URI,trackUri:URI,occurrence:'same',durationMs:180000,lastPosition:0,lastTime:Date.now()-50000,playing:true,playedMs:0,reported:false,startedAtMs:1000};player.reportState=async data=>states.push(data);player.batch=async events=>batches.push(events);await player.observe({track:track(raw()),position:50000,playing:true,playbackInstanceId:'same'});assert.equal(batches.length,0);assert.equal(states.at(-1).source,'played_threshold_reached');assert.equal(states.at(-1).stats,false);player.current.lastPosition=120000;await Promise.all([player.finish(session.snapshot()),player.finish(session.snapshot())]);assert.equal(batches.length,1);const stats=batches[0].find(e=>e.type==='jssdk_playback_stats');assert.equal(stats.message.ms_played,50000);assert.equal(stats.message.ms_end_position,120000);assert.equal(states.at(-1).source,'track_data_finalized');assert.equal(states.at(-1).position,120000);assert.deepEqual(historyEvents({},'stats',50000),[]);});
test('same-occurrence Connect refresh reconciles host upcoming tracks',async()=>{
 await import('../javascript/index.js');let currentNext=[{uri:URI,metadata:{name:'One'}}];const events=[],replaced=[],registered={},host=authHost(async request=>{
  if(request.url.includes('api.github.com'))return response({files:{'nuances.json':{content:JSON.stringify([{s:'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',v:1}])}}});
  if(request.url.endsWith('/api/server-time'))return response({serverTime:Math.floor(Date.now()/1000)});
  if(request.url.includes('/api/token?'))return response({accessToken:'web',accessTokenExpirationTimestampMs:Date.now()+3600000,isAnonymous:false});
  if(request.url.includes('/v1/me'))return response({id:'account'});
  if(request.url.includes('apresolve'))return response({'dealer-g2':['dealer.spotify.com'],spclient:['spclient.spotify.com']});
  if(request.url.endsWith('/connect-state/v1/cluster'))return response({player_state:{track:{uri:URI,metadata:{name:'One'}},next_tracks:currentNext}});
  return response({initial_seq_num:0});
 });Object.assign(host,{settings:{get:async key=>key==='queueSyncEnabled'},login:value=>registered.login=value,loginState(){},home(){},search(){},catalog(){},metadataSource(){},lyrics(){},service(){},on:(key,fn)=>{registered[key]=fn;return()=>{};},playerCapabilities:()=>['replaceUpcomingQueue'],replaceUpcomingQueue:async tracks=>replaced.push(tracks),socket:{open:async()=>{events.push({type:'text',text:JSON.stringify({type:'message',headers:{'Spotify-Connection-Id':'conn'},payloads:[]})});return 'socket';},close:async()=>{},send:async()=>{},receive:async()=>events.shift()??null}});
 await globalThis.plugin.init(host);await registered.login.login({values:{cookie:'sp_dc=test'}});const playback={track:track(raw()),playing:true,position:0,playbackInstanceId:'same'};await registered.playback_changed({...playback,currentIndex:0,queue:[playback.track,track(raw(OTHER))]});assert.equal(replaced.length,0);await registered.playback_changed(playback);assert.deepEqual(replaced[0].map(t=>t.id),['metrofuse:metrofuse.spotify:'+URI]);
 const originalNow=Date.now;
 try {
   currentNext=[{uri:'spotify:track:'+OTHER,metadata:{name:'Two'}}];
   Date.now=()=>originalNow()+16000;
   await registered.playback_changed({...playback,position:16000});
   assert.deepEqual(replaced[1].map(t=>t.id),['metrofuse:metrofuse.spotify:spotify:track:'+OTHER]);
   await registered.playback_changed({...playback,position:17000});
   assert.equal(replaced.length,2);
 } finally {
   Date.now=originalNow;
   await globalThis.plugin.dispose();
 }
});
test('history waits for physical playback ID and missing-to-real transition creates one listen',async()=>{const session=ready(()=>{});session.host.settings.get=async()=>true;const player=new SpotifyWebPlayer(session,{}),seen=[];player.begin=async(item,p)=>{seen.push(['begin',p.playbackInstanceId]);player.current={hostTrackId:item.id,occurrence:p.playbackInstanceId,lastTime:Date.now(),lastPosition:p.position,playing:p.playing,durationMs:180000,playedMs:0,reported:false};};player.finish=async()=>{seen.push(['finish']);player.current=null;};player.reportState=async()=>{};const playback={track:track(raw()),playing:true,position:0,currentIndex:3};await player.observe(playback);await player.observe({...playback,playbackInstanceId:''});assert.deepEqual(seen,[]);await player.observe({...playback,playbackInstanceId:'physical'});await player.observe({...playback,playbackInstanceId:'physical',position:1000});assert.deepEqual(seen,[['begin','physical']]);await player.observe({...playback,position:2000});assert.deepEqual(seen,[['begin','physical']]);await player.observe({...playback,playing:false});assert.deepEqual(seen,[['begin','physical'],['finish']]);});

test('same-millisecond playback occurrences have distinct transport session IDs',async()=>{const session=ready(()=>{}),player=new SpotifyWebPlayer(session,{}),ids=[];player.requestState=async()=>({stateMachineId:'machine',stateId:'s0',durationMs:180000});player.reportState=async()=>{};player.batch=async()=>ids.push(player.current.sessionId);const original=Date.now;try{Date.now=()=>123456;await player.begin(track(raw()),{playing:true,playbackInstanceId:'a'},session.snapshot());await player.begin(track(raw()),{playing:true,playbackInstanceId:'b'},session.snapshot());assert.deepEqual(ids,['123456','123457']);}finally{Date.now=original;}});

test('browser login captures service cookies without requiring an exact Web Player route',()=>{
 assert.equal(webLogin.cookieUrl,'https://open.spotify.com/');
 assert.deepEqual(webLogin.requiredCookies,['sp_dc']);
 assert.equal(Object.hasOwn(webLogin,'completionPath'),false);
 for(const url of ['https://open.spotify.com/intl-en/','https://open.spotify.com/collection/tracks','https://account.apple.com/','https://m.facebook.com/login.php']){
  assert.equal(webLogin.allowedHosts.includes(new URL(url).hostname),true);
 }
 assert.equal(webLogin.allowedHosts.includes('open.spotify.com.evil.example'),false);
 assert.throws(()=>cookieInput('sp_key=fixture'),/INVALID_CREDENTIALS/);
 assert.throws(()=>cookieInput('sp_dc='),/INVALID_CREDENTIALS/);
 assert.equal(cookieInput('sp_dc=fixture; sp_key=fixture'),'sp_dc=fixture; sp_key=fixture');
});


test('browser session verifies against the Spotify Web Player profile', async () => {
  const session = ready(async request => {
    assert.equal(request.url, 'https://api-partner.spotify.com/pathfinder/v2/query');
    assert.equal(request.headers.Cookie, 'sp_dc=test');
    assert.equal(JSON.parse(request.body).operationName, 'profileAttributes');
    return response({data: {me: {profile: {name: ' ', username: 'listener'}}}});
  });
  session.cookie = null;
  assert.deepEqual(await session.verify('sp_dc=test'), {loggedIn: true, accountName: 'listener'});
  assert.equal(session.cookie, 'sp_dc=test');
});

test('history starts a namespaced host track and reacquires state after Dealer closes', async () => {
  const calls = [];
  const session = ready(async request => {
    calls.push(request);
    return response(request.url.includes('apresolve')
      ? {'dealer-g2':['gew4-dealer.g2.spotify.com:443'],spclient:['gew4-spclient.spotify.com:443']}
      : {});
  });
  session.host.settings.get = async key => key === 'historyEnabled';
  let opened = 0;
  let pending = [];
  const dealer = message => ({type:'text',text:JSON.stringify(message)});
  session.host.socket = {
    open: async () => {
      opened++;
      pending = [
        dealer({type:'message',headers:{'Spotify-Connection-Id':'connection-'+opened}}),
        dealer({type:'message',uri:'hm://track-playback/v1/command',payloads:[{
          type:'replace_state',
          state_machine:{...machine,state_machine_id:'machine-'+opened},
          state_ref:{state_index:0}
        }]})
      ];
      return 'socket-'+opened;
    },
    receive: async () => pending.shift() ?? null,
    close: async () => {}
  };
  const player = new SpotifyWebPlayer(session, {});
  const item = {...track(raw()),id:'metrofuse:metrofuse.spotify:'+URI,extras:{}};
  const playback = {track:item,playing:true,position:0,playbackInstanceId:'listen'};
  await player.observe(playback);
  assert.equal(player.current.trackUri, URI);
  pending.push({type:'close'});
  await player.observe({...playback,playing:false});
  assert.equal(opened, 2);
  const reports = calls.filter(call => call.url.endsWith('/state')).map(call => JSON.parse(call.body));
  assert.equal(reports.at(-1).state_ref.state_machine_id, 'machine-2');
  assert.equal(reports.at(-1).state_ref.paused, true);
  const batches = calls.filter(call => call.url.endsWith('/msg/batch')).map(call => JSON.parse(call.body));
  assert.equal(batches.length, 1);
  assert.equal(batches[0].messages[0].message.play_track, URI);
  await player.stop();
});

test('open.spotifycdn.com hash discovery extracts all ops and prioritizes matching webpack chunks', async () => {
  const fetched = [];
  const session = ready(async req => {
    fetched.push(req.url);
    if (req.url === 'https://open.spotify.com/') {
      return response('<script src="https://open.spotifycdn.com/cdn/build/web-player/web-player.11111111.js"></script>');
    }
    if (req.url.endsWith('/web-player.11111111.js')) {
      return response('({1:"xpui-other-1",2:"xpui-other-2",3:"xpui-other-3",4:"xpui-other-4",5:"xpui-routes-search"},{1:"aaaaaaaa",2:"aaaaaaab",3:"aaaaaaac",4:"aaaaaaad",5:"bbbbbbbb"});["extraOp","query","' + '1'.repeat(64) + '"]');
    }
    if (req.url.endsWith('/xpui-routes-search.bbbbbbbb.js')) {
      return response('["searchCustomOp","query","' + '2'.repeat(64) + '"]');
    }
    return response('', 404);
  });
  await session.discoverHashes(new Set(['searchCustomOp']));
  assert.equal(session.hashes.get('extraOp'), '1'.repeat(64));
  assert.equal(session.hashes.get('searchCustomOp'), '2'.repeat(64));
  assert.equal(fetched.includes('https://open.spotifycdn.com/cdn/build/web-player/xpui-other-4.aaaaaaad.js'), false);
});

test('homeShelves prioritizes content.data over HomeRecsItemData and parses transformedLabel and attributes image', () => {
  const shelves = homeShelves({
    data: {
      home: {
        sectionContainer: {
          sections: {
            items: [{
              data: { __typename: 'HomeGenericSectionData', title: { transformedLabel: 'Popular radio' } },
              sectionItems: {
                items: [{
                  data: { __typename: 'HomeRecsItemData' },
                  content: {
                    __typename: 'PlaylistResponseWrapper',
                    data: {
                      __typename: 'Playlist',
                      uri: 'spotify:playlist:' + OTHER,
                      name: 'Daily Mix',
                      attributes: [{ key: 'image_url', value: 'https://pickasso.spotifycdn.com/image/abc' }]
                    }
                  }
                }]
              }
            }]
          }
        }
      }
    }
  });
  assert.equal(shelves.length, 1);
  assert.equal(shelves[0].title, 'Popular radio');
  assert.equal(shelves[0].items[0].playlist.id, 'spotify:playlist:' + OTHER);
  assert.equal(shelves[0].items[0].playlist.artwork, 'https://pickasso.spotifycdn.com/image/abc');
});

test('album uses getAlbum in a single GraphQL call when tracks are populated', async () => {
  const ops = [];
  const session = ready(() => { throw Error('REST not expected'); });
  session.graph = async (op) => {
    ops.push(op);
    return {
      data: {
        albumUnion: {
          __typename: 'Album',
          uri: 'spotify:album:' + OTHER,
          name: 'RAM',
          coverArt: { sources: [{ url: 'https://i.scdn.co/image/cover', width: 640 }] },
          artists: { items: [{ profile: { name: 'Daft Punk' }, uri: 'spotify:artist:' + OTHER }] },
          tracksV2: {
            totalCount: 1,
            items: [{ track: { uri: URI, name: 'One', duration: { totalMilliseconds: 180000 }, artists: { items: [{ profile: { name: 'Daft Punk' }, uri: 'spotify:artist:' + OTHER }] } } }]
          }
        }
      }
    };
  };
  const catalog = new SpotifyCatalog(session);
  const res = await catalog.album(OTHER);
  assert.deepEqual(ops, ['getAlbum']);
  assert.equal(res.title, 'RAM');
  assert.equal(res.tracks.length, 1);
  assert.equal(res.tracks[0].album, 'RAM');
});

test('liked sends libraryItemUris and recent parses GraphQL recents entity and group_metadata', async () => {
  const calls = [];
  const session = ready(() => { throw Error('REST not expected'); });
  session.graph = async (op, vars) => {
    calls.push([op, vars]);
    if (op === 'recents') {
      const b64Meta = base64(utf8('prefix ' + URI + ' suffix'));
      return {
        data: {
          lists: [{
            items: {
              items: [
                { entity: { _uri: 'spotify:track:' + OTHER } },
                { entity: null, formatListAttributes: [{ key: 'group_metadata', value: b64Meta }] }
              ]
            }
          }]
        }
      };
    }
    if (op === 'decorateContextTracks') {
      return { data: { tracks: [raw(OTHER), raw(ID)] } };
    }
    return { data: {} };
  };
  const catalog = new SpotifyCatalog(session);
  assert.equal(await catalog.liked({ trackId: URI, vote: 'LIKE' }), true);
  assert.deepEqual(calls[0], ['addToLibrary', { libraryItemUris: [URI], interactionId: null }]);
  assert.equal(await catalog.liked({ trackId: URI, vote: 'INDIFFERENT' }), true);
  assert.deepEqual(calls[1], ['removeFromLibrary', { libraryItemUris: [URI] }]);
  const rec = await catalog.recent(10);
  assert.deepEqual(rec.tracks.map(t => t.id), ['spotify:track:' + OTHER, URI]);
});

test('Connect parses multi-artist entries, skips delimiter/meta markers, and batch hydrates queue', async () => {
  const m = machineTrack({
    uri: URI,
    metadata: {
      name: 'Trance',
      artist_name: 'Metro Boomin',
      artist_uri: 'spotify:artist:' + ID,
      'artist_name:1': 'Travis Scott',
      'artist_uri:1': 'spotify:artist:' + OTHER
    }
  });
  assert.equal(m.artist, 'Metro Boomin, Travis Scott');

  const cluster = clusterQueue({
    player_state: {
      track: { uri: URI, metadata: { name: 'One', artist_name: 'Artist' } },
      next_tracks: [
        { uri: 'spotify:track:' + OTHER },
        { uri: 'spotify:meta:page:1', metadata: { hidden: 'true' } },
        { uri: 'spotify:delimiter', metadata: { hidden: 'true' } }
      ]
    }
  }, { allowSparse: true });
  assert.equal(cluster.tracks.length, 2);

  let batchHydrated = 0;
  const session = ready(() => { throw Error('No protobuf fallback expected when batch succeeds'); });
  const player = new SpotifyWebPlayer(session, {
    async hydrate(items) {
      batchHydrated++;
      return items.map(it => track(raw(entityId(it.uri))));
    }
  });
  const hydrated = await player.hydrateQueue({ ...cluster, webgate: 'https://spclient.spotify.com' }, session.snapshot());
  assert.equal(batchHydrated, 1);
  assert.equal(hydrated.tracks.length, 2);
  assert.equal(hydrated.tracks[1].id, 'spotify:track:' + OTHER);
});

test('requestState caches state-machine queue and survives brief Connect lag; desktopToken allows spotify.com/pair', async () => {
  const session = ready(async request => {
    if (request.url.endsWith('/device/authorize')) return response({ device_code: 'device', user_code: 'ABCD', verification_uri_complete: 'https://spotify.com/pair?code=ABCD' });
    if (request.url.startsWith('https://spotify.com/pair')) return response('', 302, { headers: { Location: 'https://accounts.spotify.com/pair/confirm?flow_ctx=ctx%3A1' } });
    if (request.url.includes('/pair/confirm')) return response('<script id="__NEXT_DATA__">{"props":{"initialToken":"csrf"}}</script>', 200, { finalUrl: request.url });
    if (request.url.includes('/pair/api/resolve')) return response({ result: 'ok' });
    if (request.url.endsWith('/api/token')) return response({ access_token: 'desktop', expires_in: 3600 });
    throw Error('Unexpected: ' + request.url);
  });
  assert.equal(await session.desktopToken(), 'desktop');

  const player = new SpotifyWebPlayer(session, {});
  player.open = async () => ({ deviceId: 'dev', webgate: 'https://spclient.spotify.com' });
  player.readConnectCluster = async () => ({});
  player.post = async () => ({});
  player.waitCommand = async () => ({ state_machine: machine, state_ref: { state_index: 0 } });
  const state = await player.requestState(track(raw()), session.snapshot());
  assert.equal(state.tracks.length, 3);
  player.current = { trackUri: URI, startedAtMs: Date.now() };
  player.readConnectCluster = async () => ({ player_state: { track: { uri: 'spotify:track:' + OTHER, metadata: { name: 'Old' } }, next_tracks: [] } });
  const q = await player.queue({ track: track(raw()), refresh: true });
  assert.equal(q.current.id, URI);
  assert.deepEqual(q.tracks.map(t => t.id), [URI, 'spotify:track:' + OTHER]);
});

test('spam skipping coalesces rapid playback_changed events and survives 409/410 without killing Dealer', async () => {
  await import('../javascript/index.js');
  const ids = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(22, '0'));
  const makeTrack = i => ({
    ...track(raw(ids[i])),
    id: 'spotify:track:' + ids[i],
    title: 'Track ' + (i + 1),
    extras: { 'spotify.uri': 'spotify:track:' + ids[i] }
  });
  const makeMachine = id => ({
    state_machine_id: 'sm-' + id,
    tracks: [
      { uri: 'spotify:track:' + id, metadata: { name: 'Track', artist_name: 'Artist', duration: 180000 }, logData: { playbackId: 'pb-' + id } },
      { uri: 'spotify:track:' + OTHER, metadata: { name: 'Next', artist_name: 'Artist', duration: 180000 } }
    ],
    states: [
      { state_id: 'st-' + id, track: 0, transitions: { show_next: { state_index: 1 } } },
      { state_id: 'st-next-' + id, track: 1, transitions: {} }
    ]
  });

  const playCommands = [];
  let releaseFirstCommand;
  const firstCommandStarted = new Promise(resolve => { releaseFirstCommand = { signal: resolve }; });
  let firstCommandGate;
  const gatePromise = new Promise(resolve => { firstCommandGate = resolve; });
  let socketOpens = 0, socketCloses = 0;
  const dealerEvents = [];
  const replacedQueues = [];
  let latestPlayback = null;
  const registered = {};

  const host = authHost(async req => {
    if (req.url.includes('api.github.com')) return response({ files: { 'nuances.json': { content: JSON.stringify([{ s: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', v: 1 }]) } } });
    if (req.url.endsWith('/api/server-time')) return response({ serverTime: Math.floor(Date.now() / 1000) });
    if (req.url.includes('/api/token?')) return response({ accessToken: 'web', accessTokenExpirationTimestampMs: Date.now() + 3600000, isAnonymous: false });
    if (req.url.includes('clienttoken')) return response({ granted_token: { token: 'ct', refresh_after_seconds: 3600 } });
    if (req.url.includes('pathfinder')) return response({ data: { me: { profile: { name: 'Tester', username: 'tester' } } } });
    if (req.url.includes('apresolve')) return response({ 'dealer-g2': ['dealer.spotify.com'], spclient: ['spclient.spotify.com'] });
    if (req.url.includes('/track-playback/v1/devices/') && req.method === 'PUT') return response({});
    if (req.url.endsWith('/track-playback/v1/devices')) return response({ initial_seq_num: 1 });
    if (req.url.includes('/connect-state/v1/cluster')) {
      const lastId = playCommands.at(-1) ?? ids[0];
      return response({ active_device_id: 'dev', player_state: { track: { uri: 'spotify:track:' + lastId, metadata: { name: 'Track', artist_name: 'Artist', duration: 180000 } }, next_tracks: [{ uri: 'spotify:track:' + OTHER, metadata: { name: 'Next', artist_name: 'Artist', duration: 180000 } }] } });
    }
    if (req.url.includes('/command/from/')) {
      const skipUri = JSON.parse(req.body).command.options.skip_to.track_uri;
      const trackId = skipUri.split(':').at(-1);
      playCommands.push(trackId);
      if (playCommands.length === 1) {
        firstCommandStarted && releaseFirstCommand.signal();
        await gatePromise;
      }
      dealerEvents.push({
        type: 'text',
        text: JSON.stringify({
          type: 'message',
          uri: 'hm://track-playback/v1/command',
          payloads: [{ type: 'replace_state', state_machine: makeMachine(trackId), state_ref: { state_index: 0 } }]
        })
      });
      return response({});
    }
    if (req.url.endsWith('/melody/v1/msg/batch')) return response({});
    return response({});
  });

  Object.assign(host, {
    settings: { get: async key => key === 'historyEnabled' || key === 'queueSyncEnabled' },
    login: v => { registered.login = v; },
    loginState() {},
    home() {},
    search() {},
    catalog() {},
    metadataSource() {},
    lyrics() {},
    service() {},
    on: (key, fn) => { registered[key] = fn; return () => {}; },
    playerCapabilities: () => ['replaceUpcomingQueue'],
    playerState: () => latestPlayback,
    replaceUpcomingQueue: async tracks => { replacedQueues.push(tracks.map(t => t.id)); },
    socket: {
      open: async () => {
        socketOpens++;
        dealerEvents.push({ type: 'text', text: JSON.stringify({ type: 'message', headers: { 'Spotify-Connection-Id': 'conn-1' }, payloads: [] }) });
        return 'sock-' + socketOpens;
      },
      receive: async () => dealerEvents.shift() ?? null,
      close: async () => { socketCloses++; },
      send: async () => {}
    }
  });

  await globalThis.plugin.init(host);
  try {
    await registered.login.login({ values: { cookie: 'sp_dc=test' } });
    latestPlayback = { track: makeTrack(0), playing: true, position: 0, currentIndex: 0, playbackInstanceId: 'occ-1' };
    const p0 = registered.playback_changed(latestPlayback);
    await firstCommandStarted;

    const spamPromises = [];
    for (let i = 1; i < 12; i++) {
      latestPlayback = { track: makeTrack(i), playing: true, position: 0, currentIndex: i, playbackInstanceId: 'occ-' + (i + 1) };
      spamPromises.push(registered.playback_changed(latestPlayback));
    }
    firstCommandGate();
    await Promise.all([p0, ...spamPromises]);

    assert.equal(socketOpens, 1);
    assert.equal(socketCloses, 0);
    assert.equal(playCommands.length, 2);
    assert.deepEqual(playCommands, [ids[0], ids[11]]);
    assert.ok(replacedQueues.length >= 1);
    assert.deepEqual(replacedQueues.at(-1), ['metrofuse:metrofuse.spotify:spotify:track:' + OTHER]);
  } finally {
    await globalThis.plugin.dispose();
  }
});

test('409 during finalization and 410 state conflict do not close Dealer device', async () => {
  const session = ready(async req => {
    if (req.url.endsWith('/state')) return response({}, JSON.parse(req.body).debug_source === 'track_data_finalized' ? 409 : 410);
    return response({});
  });
  let closes = 0;
  session.host.socket = { close: async () => { closes++; } };
  const player = new SpotifyWebPlayer(session, {});
  player.device = { id: 'sock', revision: session.revision, created: Date.now(), webgate: 'https://spclient.spotify.com', deviceId: 'dev', sequence: 0 };
  player.current = { stateMachineId: 'sm', stateId: 's0', trackUri: URI, hostTrackId: URI, durationMs: 180000, playbackId: 'pb', sessionId: '1', correlationId: 'c', startedAtMs: 1, lastPosition: 1000, playedMs: 1000 };
  await assert.rejects(player.finish(session.snapshot()), /SPOTIFY_HTTP_409/);
  assert.notEqual(player.device, null);
  assert.equal(closes, 0);
  player.current = { stateMachineId: 'sm', stateId: 's0', trackUri: URI, hostTrackId: URI, durationMs: 180000, playbackId: 'pb', sessionId: '2', correlationId: 'c', startedAtMs: 2, lastPosition: 1000, playedMs: 1000 };
  await assert.rejects(player.reportState({ position: 1000, previousPosition: 0, paused: false }, session.snapshot()), /SPOTIFY_HTTP_410/);
  assert.notEqual(player.device, null);
  assert.equal(closes, 0);
});

test('playlist, collection, and album contexts are recognized and tagged cleanly', async () => {
  for (const uri of [
    'spotify:playlist:' + ID,
    'spotify:user:alice:playlist:' + ID,
    'spotify:playlist-format:abc',
    'spotify:collection:tracks',
    'collection:tracks',
    'metrofuse:metrofuse.spotify:spotify:playlist:' + ID
  ]) {
    assert.equal(isPlaylistContext(uri), true);
    assert.equal(isProtectedQueueContext(uri), true);
  }
  assert.equal(isPlaylistContext('spotify:album:' + ID), false);
  assert.equal(isProtectedQueueContext('spotify:album:' + ID), true);

  const albumValue = album(raw().album, [track(raw())]);
  assert.equal(albumValue.tracks[0].extras['spotify.contextUri'], 'spotify:album:' + OTHER);

  const session = ready(() => { throw Error('REST not expected'); });
  session.graph = async () => ({
    data: { me: { library: { tracks: { totalCount: 1, items: [{ track: { _uri: URI, data: { ...raw(), id: undefined } } }] } } } }
  });
  const likedPage = await new SpotifyCatalog(session).library({ likedSongsOnly: true });
  assert.equal(likedPage.items[0].track.extras['spotify.contextUri'], 'spotify:collection:tracks');
  assert.equal(likedPage.items[0].track.extras.likeStatus, 'LIKE');
});

test('queue sync never overrides playlists, Liked Songs, albums, empty queues, or stale transition frames', async () => {
  await import('../javascript/index.js');
  const THIRD = '0000000000000000000003';
  const replaced = [];
  const registered = {};
  let latestPlayback = null;
  const host = authHost(async req => {
    if (req.url.includes('api.github.com')) return response({ files: { 'nuances.json': { content: JSON.stringify([{ s: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', v: 1 }]) } } });
    if (req.url.endsWith('/api/server-time')) return response({ serverTime: Math.floor(Date.now() / 1000) });
    if (req.url.includes('/api/token?')) return response({ accessToken: 'web', accessTokenExpirationTimestampMs: Date.now() + 3600000, isAnonymous: false });
    if (req.url.includes('pathfinder')) return response({ data: { me: { profile: { name: 'Tester', username: 'tester' } } } });
    if (req.url.includes('apresolve')) return response({ 'dealer-g2': ['dealer.spotify.com'], spclient: ['spclient.spotify.com'] });
    if (req.url.endsWith('/connect-state/v1/cluster')) {
      return response({
        player_state: {
          track: { uri: latestPlayback?.track?.extras?.['spotify.uri'] ?? URI, metadata: { name: 'Current', artist_name: 'Artist', duration: 180000 } },
          next_tracks: [{ uri: 'spotify:track:' + OTHER, metadata: { name: 'Radio Next', artist_name: 'Artist', duration: 180000 } }]
        }
      });
    }
    return response({});
  });
  Object.assign(host, {
    settings: { get: async key => key === 'queueSyncEnabled' },
    login: v => { registered.login = v; },
    loginState() {},
    home() {},
    search() {},
    catalog() {},
    metadataSource() {},
    lyrics() {},
    service() {},
    on: (key, fn) => { registered[key] = fn; return () => {}; },
    playerCapabilities: () => ['replaceUpcomingQueue'],
    playerState: () => latestPlayback,
    replaceUpcomingQueue: async tracks => { replaced.push(tracks.map(t => t.id)); }
  });

  await globalThis.plugin.init(host);
  try {
    await registered.login.login({ values: { cookie: 'sp_dc=test' } });
    const single = { ...track(raw(ID)), id: 'metrofuse:metrofuse.spotify:' + URI };
    latestPlayback = { track: single, playing: true, position: 0, currentIndex: 0, playbackInstanceId: 'radio-1', queue: [single] };
    await registered.playback_changed(latestPlayback);
    assert.equal(replaced.length, 1);
    const importedIds = [single.id, ...replaced[0]];

    // Stale transition frame: currentSong switched to THIRD while queue/index still reflect old importedQueue!
    const playlistSong = {
      ...track(raw(THIRD)),
      id: 'metrofuse:metrofuse.spotify:spotify:track:' + THIRD,
      extras: { 'spotify.uri': 'spotify:track:' + THIRD, 'spotify.contextUri': 'spotify:playlist:' + OTHER }
    };
    const plainPlaylistSong = { ...track(raw(THIRD)), id: 'metrofuse:metrofuse.spotify:spotify:track:' + THIRD };
    latestPlayback = {
      track: plainPlaylistSong,
      playing: true,
      position: 0,
      currentIndex: 0,
      playbackInstanceId: 'pl-1',
      queue: importedIds.map(id => ({ id, title: 'Old' }))
    };
    await registered.playback_changed(latestPlayback);
    assert.equal(replaced.length, 1);

    // 1-song playlist, Liked Song, album track, empty queue, and mixed queue with playlistId must never override.
    for (const bad of [
      { track: playlistSong, playing: true, position: 0, currentIndex: 0, playbackInstanceId: 'p1', queue: [playlistSong] },
      { track: { ...single, extras: { ...single.extras, 'spotify.contextUri': 'spotify:collection:tracks' } }, playing: true, position: 0, currentIndex: 0, playbackInstanceId: 'p2', queue: [single] },
      { track: { ...single, extras: { ...single.extras, 'spotify.contextUri': 'spotify:album:' + OTHER } }, playing: true, position: 0, currentIndex: 0, playbackInstanceId: 'p3', queue: [single] },
      { track: single, playing: true, position: 0, currentIndex: 0, playbackInstanceId: 'p4', queue: [] },
      { track: single, playing: true, position: 0, currentIndex: 0, playbackInstanceId: 'p5', queue: [single, { ...single, id: 'other', extras: { playlistId: 'local-pl-1' } }] }
    ]) {
      latestPlayback = bad;
      await registered.playback_changed(bad);
      assert.equal(replaced.length, 1);
    }
  } finally {
    await globalThis.plugin.dispose();
  }
});

test('stale or paused Connect playlists do not block playback and Liked Songs fall back to track context', async () => {
  const plUri = 'spotify:playlist:' + OTHER;
  assert.equal(isExternalPlaylistPlaying({ player_state: { is_playing: true, context_uri: plUri } }, 'dev'), false);
  assert.equal(isExternalPlaylistPlaying({ active_device_id: '', player_state: { is_playing: true, context_uri: plUri } }, 'dev'), false);
  assert.equal(isExternalPlaylistPlaying({ active_device_id: 'gone', devices: { other: {} }, player_state: { is_playing: true, context_uri: plUri } }, 'dev'), false);
  assert.equal(isExternalPlaylistPlaying({ active_device_id: 'other', devices: { other: {} }, player_state: { is_playing: true, is_paused: true, context_uri: plUri } }, 'dev'), false);
  assert.equal(isExternalPlaylistPlaying({ active_device_id: 'other', devices: { other: {} }, player_state: { is_playing: false, context_uri: plUri } }, 'dev'), false);
  assert.equal(isExternalPlaylistPlaying({ active_device_id: 'dev', devices: { dev: {} }, player_state: { is_playing: true, context_uri: plUri } }, 'dev'), false);
  assert.equal(isExternalPlaylistPlaying({ active_device_id: 'other', devices: { other: {} }, player_state: { is_playing: true, is_paused: false, context_uri: plUri } }, 'dev'), true);

  const session = ready(() => assert.fail('Unexpected HTTP request'));
  const player = new SpotifyWebPlayer(session, {});
  const commands = [];
  player.open = async () => ({ deviceId: 'dev', webgate: 'https://spclient.spotify.com' });
  player.readConnectCluster = async () => ({ active_device_id: '', devices: {}, player_state: { is_playing: false, is_paused: true, context_uri: plUri } });
  player.post = async (_path, body) => { commands.push(body.command.context.uri); };
  player.waitCommand = async () => ({ state_machine: machine, state_ref: { state_index: 0 } });
  await player.requestState(track(raw()), session.snapshot(), 'spotify:collection:tracks');
  assert.deepEqual(commands, [URI]);
});

test('track parses trackDuration and playlist uses fetchPlaylist limit=500 without redundant hydration', async () => {
  const graphTrack = track({
    uri: URI,
    name: 'One',
    trackDuration: { totalMilliseconds: 187906 },
    artists: { items: [{ profile: { name: 'Artist' }, uri: 'spotify:artist:' + OTHER }] },
    albumOfTrack: { uri: 'spotify:album:' + OTHER, name: 'Album', coverArt: { sources: [{ url: 'https://i.scdn.co/image/cover', width: 640 }] } }
  });
  assert.equal(graphTrack.duration, 187906);

  const calls = [];
  const session = ready(() => assert.fail('Unexpected REST request'));
  session.graph = async (op, vars) => {
    calls.push([op, vars.offset, vars.limit, vars.enableWatchFeedEntrypoint]);
    if (op !== 'fetchPlaylist') throw Error('Unexpected op ' + op);
    const makeItem = idx => ({
      itemV2: {
        data: {
          uri: 'spotify:track:' + String(idx).padStart(22, '0'),
          name: 'Song ' + idx,
          trackDuration: { totalMilliseconds: 180000 },
          artists: { items: [{ profile: { name: 'Artist ' + idx }, uri: 'spotify:artist:' + OTHER }] },
          albumOfTrack: { uri: 'spotify:album:' + OTHER, name: 'Album', coverArt: { sources: [{ url: 'https://i.scdn.co/image/cover', width: 640 }] } }
        }
      }
    });
    const count = vars.offset === 0 ? 500 : 120;
    return {
      data: {
        playlistV2: {
          uri: 'spotify:playlist:' + OTHER,
          name: 'Mega Playlist',
          ownerV2: { data: { name: 'Owner' } },
          content: {
            totalCount: 620,
            items: Array.from({ length: count }, (_, i) => makeItem(vars.offset + i + 1))
          }
        }
      }
    };
  };
  const catalog = new SpotifyCatalog(session);
  const pl = await catalog.playlist(OTHER);
  assert.equal(pl.title, 'Mega Playlist');
  assert.equal(pl.tracks.length, 620);
  assert.equal(pl.tracks[0].duration, 180000);
  assert.deepEqual(calls, [
    ['fetchPlaylist', 0, 500, false],
    ['fetchPlaylist', 500, 500, false],
  ]);
});

test('homeShelves structures Spotify mobile shortcuts grid, suppresses 1-item duplicates, and orders mobile tiers', () => {
  const plItem = (id, name) => ({
    data: { __typename: 'HomeRecsItemData' },
    content: { __typename: 'PlaylistResponseWrapper', data: { __typename: 'Playlist', uri: 'spotify:playlist:' + id, name, attributes: [{ key: 'image_url', value: 'https://i.scdn.co/image/' + id }] } }
  });
  const artistItem = (id, name) => ({
    content: { __typename: 'ArtistResponseWrapper', data: { __typename: 'Artist', uri: 'spotify:artist:' + id, profile: { name }, visuals: { avatarImage: { sources: [{ url: 'https://i.scdn.co/image/' + id, width: 640 }] } } } }
  });
  const trackItem = (id, name) => ({
    content: { __typename: 'TrackResponseWrapper', data: { __typename: 'Track', uri: 'spotify:track:' + id, name, duration: { totalMilliseconds: 180000 }, artists: { items: [{ profile: { name: 'Artist' }, uri: 'spotify:artist:' + OTHER }] }, albumOfTrack: { uri: 'spotify:album:' + OTHER, name: 'Album', coverArt: { sources: [{ url: 'https://i.scdn.co/image/' + id, width: 640 }] } } } }
  });
  const idA = '1111111111111111111111', idB = '2222222222222222222222', idC = '3333333333333333333333', idD = '4444444444444444444444', idE = '5555555555555555555555';
  const root = {
    data: {
      home: {
        greeting: { transformedLabel: 'Good evening' },
        sectionContainer: {
          sections: {
            items: [
              { data: { __typename: 'HomeShortsSectionData' }, sectionItems: { items: [plItem(idA, 'Pinned One'), plItem(idB, 'Pinned Two')] } },
              { data: { __typename: 'HomeGenericSectionData', title: { transformedLabel: 'Chill' } }, sectionItems: { items: [plItem(idC, 'Chill Hits'), plItem(idD, 'Lo-Fi')] } },
              { data: { __typename: 'HomeGenericSectionData', title: { transformedLabel: 'To get you started' } }, sectionItems: { items: [plItem(idA, 'Pinned One')] } },
              { data: { __typename: 'HomeGenericSectionData', title: { transformedLabel: 'Suggested artists' } }, sectionItems: { items: [artistItem(idA, 'Tame Impala'), artistItem(idE, 'Daft Punk')] } },
              { data: { __typename: 'HomeGenericSectionData', title: { transformedLabel: 'More like Tame Impala' } }, sectionItems: { items: [plItem(idC, 'Tame Mix'), plItem(idD, 'Psych Rock')] } },
              { data: { __typename: 'HomeGenericSectionData', title: { transformedLabel: 'Quick track picks' } }, sectionItems: { items: [trackItem(idA, 'S1'), trackItem(idB, 'S2'), trackItem(idC, 'S3'), trackItem(idD, 'S4')] } },
              { data: { __typename: 'HomeRecentlyPlayedSectionData', title: { transformedLabel: 'Recently played' } }, sectionItems: { items: [plItem(idB, 'Pinned Two'), plItem(idC, 'Recent Album')] } },
            ]
          }
        }
      }
    }
  };
  const shelves = homeShelves(root);
  assert.deepEqual(
    shelves.map(s => [s.title, s.layout]),
    [
      ['Good evening', 'ROWS_GRID'],
      ['Recently played', 'CARDS'],
      ['More like Tame Impala', 'CARDS'],
      ['Quick track picks', 'ROWS_GRID'],
      ['Suggested artists', 'CARDS'],
      ['Chill', 'CARDS'],
    ],
  );
  assert.ok(shelves[0].items.length >= 4 && shelves[0].items.length <= 8);
});

test('recommendations fetches inspiredby-mix, extender v2, and radio-apollo in parallel without duplicating seed or stale manual queues', async () => {
  const plId = '6666666666666666666666';
  const recA = '7777777777777777777777', recB = '8888888888888888888888', recC = '9999999999999999999999';
  const calls = [];
  const session = ready(async req => {
    calls.push(req.url);
    if (req.url.includes('inspiredby-mix')) return response({ mediaItems: [{ uri: 'spotify:playlist:' + plId }] });
    if (req.url.includes('playlistextender/v2/extendp')) {
      return response({
        recommendedTracks: [
          {
            id: recB,
            originalId: 'spotify:track:' + recB,
            name: 'Extender Track',
            artists: [{ id: OTHER, name: 'Artist B' }],
            album: { id: OTHER, name: 'Album B', largeImageUrl: 'https://i.scdn.co/image/' + recB },
            duration: 215000,
            explicit: true,
          }
        ]
      });
    }
    if (req.url.includes('radio-apollo/v3/stations')) {
      return response({
        tracks: [
          { uri: URI, name: 'Seed Echo', metadata: { title: 'Seed Echo', artist_name: 'Artist', album_title: 'Album', image_url: 'spotify:image:ab67616d0000b273' + '1'.repeat(24) } },
          { uri: 'spotify:track:' + recC, name: 'Apollo Track', album_uri: 'spotify:album:' + OTHER, metadata: { title: 'Apollo Track', artist_name: 'Artist C', album_title: 'Album C', image_url: 'spotify:image:ab67616d0000b273' + '2'.repeat(24) } },
        ]
      });
    }
    throw Error('Unexpected HTTP: ' + req.url);
  });
  session.clientToken = async () => 'ct';
  session.graph = async op => {
    if (op === 'fetchPlaylist') {
      return {
        data: {
          playlistV2: {
            uri: 'spotify:playlist:' + plId,
            name: 'Song Radio',
            ownerV2: { data: { name: 'Spotify' } },
            content: {
              totalCount: 1,
              items: [{
                itemV2: {
                  data: {
                    uri: 'spotify:track:' + recA,
                    name: 'Mix Track',
                    trackDuration: { totalMilliseconds: 192000 },
                    artists: { items: [{ profile: { name: 'Artist A' }, uri: 'spotify:artist:' + OTHER }] },
                    albumOfTrack: { uri: 'spotify:album:' + OTHER, name: 'Album A', coverArt: { sources: [{ url: 'https://i.scdn.co/image/' + recA, width: 640 }] } }
                  }
                }
              }]
            }
          }
        }
      };
    }
    throw Error('Unexpected op ' + op);
  };
  const catalog = new SpotifyCatalog(session);
  const res = await catalog.recommendations({ identity: { canonicalId: 'metrofuse:metrofuse.spotify:' + URI }, limit: 10 });
  assert.deepEqual(res.tracks.map(t => t.id), ['spotify:track:' + recA, 'spotify:track:' + recB, 'spotify:track:' + recC]);
  assert.equal(res.tracks[0].duration, 192000);
  assert.equal(res.tracks[1].duration, 215000);
  assert.equal(res.tracks[1].artwork, 'https://i.scdn.co/image/' + recB);
  assert.equal(res.tracks[0].extras['spotify.contextUri'], undefined);
  assert.equal(res.continuation, 'spotify-recs:' + recC);
  assert.ok(calls.some(u => u.includes('inspiredby-mix')));
  assert.ok(calls.some(u => u.includes('playlistextender/v2/extendp')));
  assert.ok(calls.some(u => u.includes('radio-apollo/v3/stations')));
});

test('Connect bridge adblocker filters ads, bypasses ad states, and keeps listen history uninterrupted', async () => {
  assert.equal(isBlockedAdUrl('https://spclient.wg.spotify.com/ads/v1/targeting'), true);
  assert.equal(isBlockedAdUrl('https://gew1-spclient.spotify.com/ad-logic/flash'), true);
  assert.equal(isBlockedAdUrl('https://spclient.wg.spotify.com/gabo-receiver-service/v2/events'), true);
  assert.equal(isBlockedAdUrl('https://gew1-spclient.spotify.com/track-playback/v1/devices'), false);

  assert.equal(isAdItem({ uri: URI, metadata: { is_advertisement: 'true', ad_id: 'ad-123' } }), true);
  assert.equal(isAdItem({ type: 'audio_ad', uri: 'spotify:ad:break' }), true);
  assert.equal(isAdItem({ uri: URI, metadata: { name: 'Song' } }), false);
  assert.deepEqual(historyEvents({ trackUri: 'spotify:ad:123', playbackId: 'p', sessionId: 's' }, 'start'), []);

  // State machine with mid-queue ad and pre-roll ad before expected track
  const adPreRollMachine = {
    state_machine_id: 'sm-ads',
    tracks: [
      { uri: 'spotify:ad:preroll', type: 'ad', metadata: { is_advertisement: 'true', duration: 15000 } },
      { uri: URI, metadata: { name: 'One', artist_name: 'Artist', duration: 180000 }, logData: { playbackId: 'real-play' } },
      { uri: 'spotify:ad:midroll', metadata: { ad_id: 'mid-1', duration: 10000 } },
      { uri: 'spotify:track:' + OTHER, metadata: { name: 'Two', artist_name: 'Artist', duration: 200000 } },
    ],
    states: [
      { state_id: 'ad0', track: 0, duration_override: 15000, transitions: { advance: { state_index: 1 }, show_next: { state_index: 1 } } },
      { state_id: 's1', track: 1, transitions: { show_next: { state_index: 2 } } },
      { state_id: 'ad1', track: 2, transitions: { advance: { state_index: 3 } } },
      { state_id: 's2', track: 3, transitions: {} },
    ],
  };

  // Starting on ad0 must bypass to s1 and skip ad1 when building upcoming queue
  const resolved = resolvePlayableState(adPreRollMachine, { state_index: 0 }, ID, { allowSparse: true });
  assert.equal(resolved.queue.stateId, 's1');
  assert.equal(resolved.bypassedAds.length, 1);
  assert.equal(resolved.bypassedAds[0].stateId, 'ad0');
  assert.deepEqual(resolved.queue.tracks.map(t => t.id), [URI, 'spotify:track:' + OTHER]);

  // Cluster queue filters ads out of next_tracks and rejects ad current track
  const cq = clusterQueue({
    player_state: {
      track: { uri: URI, metadata: { name: 'One' } },
      next_tracks: [
        { uri: 'spotify:ad:spot1', metadata: { is_advertisement: 'true' } },
        { uri: 'spotify:track:' + OTHER, metadata: { name: 'Two' } },
      ],
    },
  });
  assert.deepEqual(cq.tracks.map(t => t.id), [URI, 'spotify:track:' + OTHER]);
  assert.equal(clusterQueue({ player_state: { track: { uri: 'spotify:ad:spot1' }, next_tracks: [] } }), null);

  // Full Connect bridge requestState: 1) ad-only command -> silently finalized -> 2) pre-roll machine -> bypassed to real track
  const statePuts = [];
  const batches = [];
  const adOnlyMachine = {
    state_machine_id: 'sm-only-ad',
    tracks: [{ uri: 'spotify:ad:only', metadata: { is_advertisement: 'true', duration: 20000 } }],
    states: [{ state_id: 'only-ad-state', track: 0, duration_override: 20000, transitions: {} }],
  };
  let playCount = 0;
  let pending = [];
  const dealer = msg => ({ type: 'text', text: JSON.stringify(msg) });
  const session = ready(async req => {
    if (req.url.includes('apresolve')) return response({ 'dealer-g2': ['dealer.spotify.com'], spclient: ['spclient.spotify.com'] });
    if (req.url.includes('/connect-state/v1/cluster')) return response({});
    if (req.url.includes('/command/from/')) {
      playCount++;
      const cmd = playCount === 1
        ? { type: 'replace_state', state_machine: adOnlyMachine, state_ref: { state_index: 0 } }
        : { type: 'replace_state', state_machine: adPreRollMachine, state_ref: { state_index: 0 } };
      pending.push(dealer({ type: 'message', uri: 'hm://track-playback/v1/command', payloads: [cmd] }));
      return response({});
    }
    if (req.url.endsWith('/state')) {
      statePuts.push(JSON.parse(req.body));
      return response({});
    }
    if (req.url.endsWith('/melody/v1/msg/batch')) {
      batches.push(JSON.parse(req.body));
      return response({});
    }
    return response({ initial_seq_num: 1 });
  });
  session.host.settings.get = async key => key === 'historyEnabled';
  session.host.socket = {
    open: async () => {
      pending.push(dealer({ type: 'message', headers: { 'Spotify-Connection-Id': 'conn-adblock' }, payloads: [] }));
      return 'sock-ad';
    },
    receive: async () => pending.shift() ?? null,
    close: async () => {},
    send: async () => {},
  };

  const player = new SpotifyWebPlayer(session, {});
  await player.observe({ track: track(raw()), playing: true, position: 0, playbackInstanceId: 'adblock-run' });
  assert.equal(playCount, 2);
  assert.equal(player.current.trackUri, URI);
  assert.equal(player.current.stateId, 's1');
  // Both ad states were silently finalized without playback_stats or melody batch events
  assert.equal(statePuts[0].state_ref.state_id, 'only-ad-state');
  assert.equal(statePuts[0].debug_source, 'track_data_finalized');
  assert.equal(statePuts[0].playback_stats, undefined);
  assert.equal(statePuts[1].state_ref.state_id, 'ad0');
  assert.equal(batches.every(b => b.messages.every(m => m.message.play_track === URI)), true);
  assert.equal(player.blockedUntil, 0);
  await player.stop();
});
