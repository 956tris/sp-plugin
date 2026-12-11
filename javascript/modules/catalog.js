import {base64,unbase64,protobuf,protoBytes,protoString,text} from './encoding.js';

const arr=value=>Array.isArray(value)?value:Array.isArray(value?.items)?value.items:[];
export function unwrap(value) {
  for(let i=0;i<6&&value&&typeof value==='object';i++){
    const content=(value.name==null&&value.title==null&&(value.content?.data||value.content?.__typename?.endsWith('Wrapper')||value.content?.uri))?value.content:null;
    const next=value.itemV2?.data??value.item?.data??value.item??content?.data??content??value.data??(value.track?.data?{...value.track.data,uri:value.track.data.uri??value.track._uri}:value.track);
    if(!next||next===value)break;
    value=next;
  }
  return value;
}
export function entityId(value,type='track') {
  if(typeof value!=='string')return null;
  const clean=value.replace(/^metrofuse:[^:]+:/i,'');
  const uri=type==='playlist'?/^spotify:(?:user:[^:]+:)?playlist:([A-Za-z0-9]{22})$/.exec(clean):new RegExp('^spotify:'+type+':([A-Za-z0-9]{22})$').exec(clean);
  const url=new RegExp('^https://open\\.spotify\\.com/(?:intl-[a-z]+/)?'+type+'/([A-Za-z0-9]{22})(?:[/?#]|$)').exec(clean);
  return uri?.[1]??url?.[1]??(/^[A-Za-z0-9]{22}$/.test(clean)?clean:null);
}
export function identityId(identity,type='track') {
  return entityId(identity?.identifiers?.spotify,type)??entityId(identity?.identifiers?.['spotify.'+type],type)??entityId(identity?.canonicalId,type);
}
const name=x=>x?.profile?.name??x?.name??x?.title;
function coverUrl(url) {
  const resolved = url.replace(/^spotify:image:([a-f0-9]{40})$/i, 'https://i.scdn.co/image/$1');
  // Album covers use the same image ID suffix at 64, 300 and 640 px.
  return resolved.replace(/^(https:\/\/(?:i\.scdn\.co|image-cdn-fa\.spotifycdn\.com)\/image\/ab67616d0000)(?:1e02|4851)([a-f0-9]{24})$/i, '$1b273$2');
}

function picture(x) {
  const images = [...arr(x?.images), ...arr(x?.images).flatMap(i=>arr(i?.sources)), ...arr(x?.coverArt?.sources),
    ...arr(x?.visuals?.avatarImage?.sources), ...arr(x?.visuals?.headerImage?.sources),
    ...arr(x?.visualIdentityTrait?.squareCoverImage?.image?.sources)];
  const best = images.filter(i=>typeof i?.url==='string'&&i.url.trim())
    .sort((a,b)=>(b.width??b.height??0)-(a.width??a.height??0))[0];
  if (best) return coverUrl(best.url);
  const attrImg = Array.isArray(x?.attributes) ? x.attributes.find(a=>a?.key==='image_url'&&typeof a.value==='string'&&a.value.trim())?.value : null;
  return attrImg ? coverUrl(attrImg) : '';
}
export function track(value) {
  value=unwrap(value);if(!value||value.is_local)return null;
  const id=entityId(value.uri??value.id),title=name(value);if(!id||typeof title!=='string'||!title.trim())return null;
  const artists=arr(value.artists).map(x=>unwrap(x)).map(x=>({id:entityId(x?.uri??x?.id,'artist'),name:name(x)})).filter(x=>typeof x.name==='string'&&x.name.trim());
  const album=unwrap(value.album??value.albumOfTrack),durationMs=Number(value.duration_ms??value.trackDuration?.totalMilliseconds??value.duration?.totalMilliseconds??value.duration?.milliseconds);
  const extras={provider:'spotify','spotify.uri':'spotify:track:'+id,explicit:String(value.explicit??value.contentRating?.label==='EXPLICIT'),
    'spotify.metadata':JSON.stringify(value)};
  const isrc=value.external_ids?.isrc??value.isrc;if(isrc)extras.isrc=isrc;
  const albumId=entityId(album?.uri??album?.id,'album');if(albumId)extras.albumId='spotify:album:'+albumId;
  if(artists.some(x=>x.id))extras.artistIds=artists.filter(x=>x.id).map(x=>'spotify:artist:'+x.id).join(',');
  if(value.album?.release_date)extras.releaseDate=value.album.release_date;
  return {id:'spotify:track:'+id,title,artist:artists.map(x=>x.name).join(', '),album:name(album)??'',duration:Number.isFinite(durationMs)&&durationMs>0?Math.floor(durationMs):0,artwork:picture(album)||picture(value),extras};
}
export function album(value,tracks=[]) {
  value=unwrap(value);const id=entityId(value?.uri??value?.id,'album'),title=name(value);if(!id||typeof title!=='string')return null;
  const contextUri='spotify:album:'+id;
  return {id:contextUri,title,artist:arr(value.artists).map(x=>name(unwrap(x))).filter(Boolean).join(', '),artwork:picture(value),
    tracks:tracks.map(item=>({...item,extras:{'spotify.contextUri':contextUri,...item.extras}})),
    metadata:{releaseDate:value.release_date??value.date?.isoString,totalTracks:value.total_tracks??value.tracks?.totalCount,explicit:value.contentRating?.label==='EXPLICIT',copyrights:value.copyrights??[],label:value.label,spotify:value}};
}
export function artist(value,tracks=[],albums=[]) {
  value=unwrap(value);const id=entityId(value?.uri??value?.id,'artist'),title=name(value);if(!id||typeof title!=='string')return null;
  return {id:'spotify:artist:'+id,name:title,artwork:picture(value),tracks,albums,metadata:{biography:value.profile?.biography?.text??value.biography,monthlyListeners:value.stats?.monthlyListeners,
    followers:value.stats?.followers??value.followers?.total,verified:value.profile?.verified??value.verified,spotify:value}};
}
export function playlist(value,tracks=[]) {
  value=unwrap(value);const raw=value?.uri??value?.id,id=entityId(raw,'playlist'),title=name(value);if(!id||typeof title!=='string')return null;
  const contextUri='spotify:playlist:'+id;
  return {id:contextUri,title,author:value.owner?.display_name??value.owner?.name??value.ownerV2?.data?.name??'',artwork:picture(value),
    tracks:tracks.map(item=>({...item,extras:{...item.extras,'spotify.contextUri':contextUri}})),
    metadata:{description:value.description??'',trackCount:value.tracks?.total??value.content?.totalCount,owner:value.owner??value.ownerV2?.data,editable:value.canEdit??false,spotify:value}};
}
export function homeItem(value) {
  value=unwrap(value);const uri=value?.uri??'',type=value?.__typename??value?.type??uri.split(':')[1];
  if(/track/i.test(type)){const v=track(value);return v?{track:v}:null;}
  if(/album|prerelease/i.test(type)){const v=album(value);return v?{album:v}:null;}
  if(/artist/i.test(type)){const v=artist(value);return v?{artist:v}:null;}
  if(/playlist/i.test(type)){const v=playlist(value);return v?{playlist:v}:null;}
  return null;
}
export function searchResult(root,limit=30) {
  const data=root.data?.searchV2??root.data?.search??root;
  const entries=keys=>keys.flatMap(key=>arr(data[key]));
  return {tracks:entries(['tracksV2','tracks']).map(track).filter(Boolean).slice(0,limit),
    albums:entries(['albumsV2','albums']).map(value=>album(value)).filter(Boolean).slice(0,limit),
    artists:entries(['artists']).map(value=>artist(value)).filter(Boolean).slice(0,limit),
    playlists:entries(['playlists']).map(value=>playlist(value)).filter(Boolean).slice(0,limit)};
}
const homeItemId=item=>(item?.track??item?.album??item?.artist??item?.playlist)?.id;
function mobileShelfTier(title,layout,isShorts){
  if(isShorts)return 0;
  const t=String(title??'').trim().toLowerCase();
  if(t==='jump back in'||t==='recently played')return 1;
  if(t.startsWith('made for')||t.includes('your top mixes')||t.includes('daily mix')||t.includes('discover')||
    t.startsWith('recommended for')||t.startsWith('soundtrack your')||t.startsWith('more like')||
    t.startsWith('because you')||t.includes('picked for you')||t.includes('new releases')||
    t==='to get you started'||t.includes('mixes'))return 2;
  if(layout==='ROWS_GRID')return 3;
  if(t.includes('favorite artists')||t.includes('favourite artists')||t.includes('suggested artists')||
    t.includes('popular radio')||t.includes('radio')||t.includes('stations'))return 4;
  if(t.startsWith('popular ')||t.includes('biggest hits')||t.includes('charts')||t.startsWith('top '))return 5;
  return 6;
}
function collectQuickAccess(seed,sections,quickAccessExtras,recentTracks){
  const seen=new Map();
  const addItems=items=>{for(const item of items){if(seen.size>=8)break;const id=homeItemId(item);if(id&&!seen.has(id))seen.set(id,item);}};
  addItems(seed);
  const rank=title=>{
    const t=String(title??'').trim().toLowerCase();
    if(t==='recently played'||t==='jump back in')return 0;
    if(t==='to get you started'||t.startsWith('made for'))return 1;
    if(t.startsWith('more like')||t.startsWith('recommended'))return 2;
    if(t.includes('mix')||t.includes('radio'))return 3;
    return 4;
  };
  const ordered=[...sections].filter(s=>!s.isShorts).sort((a,b)=>rank(a.title)-rank(b.title));
  for(const s of ordered){
    if(seen.size>=8)break;
    const nonTracks=s.items.filter(i=>!i.track);
    if(nonTracks.length)addItems(nonTracks.slice(0,2));
  }
  addItems(quickAccessExtras);
  for(const s of ordered){if(seen.size>=8)break;addItems(s.items);}
  addItems(recentTracks);
  return [...seen.values()];
}
export function homeShelves(root,options={}) {
  const found=[];let visited=0;
  const titleText=x=>typeof x==='string'?x:(x?.transformedLabel??x?.translatedBaseText??x?.text);
  const homeNode=root?.data?.home??root?.home??root;
  const greeting=titleText(homeNode?.greeting);
  const walk=(value,depth=0)=>{
    if(!value||depth>12||++visited>30000)return;
    if(Array.isArray(value)){for(const child of value)walk(child,depth+1);return;}
    if(typeof value!=='object')return;
    const data=value.data??value;
    const typeName=data?.__typename??value.__typename;
    const isShorts=typeName==='HomeShortsSectionData'||(typeof value.uri==='string'&&value.uri.toLowerCase().includes('shorts'));
    const rawTitle=titleText(value.title)??titleText(data.title)??titleText(data.header?.title);
    const title=(typeof rawTitle==='string'&&rawTitle.trim())?rawTitle:(isShorts?(greeting||'Jump back in'):null);
    const candidates=arr(value.sectionItems??value.items??value.content?.items??data.sectionItems??data.items??value.sectionContainer?.items);
    if(typeof title==='string'&&title.trim()&&candidates.length){
      const items=[];const seenIds=new Set();
      for(const item of candidates.map(homeItem).filter(Boolean)){
        const id=homeItemId(item);if(!id||seenIds.has(id))continue;
        seenIds.add(id);items.push(item);if(isShorts&&items.length>=8)break;
      }
      if(items.length){found.push({title:title.trim().slice(0,256),items,isShorts,order:found.length});return;}
    }
    for(const child of Object.values(value))walk(child,depth+1);
  };walk(root);

  const recentExtras=arr(options.recentTracks).map(t=>t?.track?t:{track:t}).filter(i=>i.track&&homeItemId(i));
  const quickExtras=arr(options.quickAccessExtras).filter(i=>homeItemId(i));
  if(recentExtras.length){
    const recentIdx=found.findIndex(s=>s.title.toLowerCase()==='recently played');
    if(recentIdx>=0){
      if(found[recentIdx].items.length<4){
        const seenIds=new Set();const merged=[];
        for(const item of [...found[recentIdx].items,...recentExtras]){
          const id=homeItemId(item);if(id&&!seenIds.has(id)){seenIds.add(id);merged.push(item);if(merged.length>=12)break;}
        }
        found[recentIdx]={...found[recentIdx],items:merged};
      }
    }else if(recentExtras.length>=2&&(found.length>=2||quickExtras.length>0)){
      found.push({title:'Recently played',items:recentExtras.slice(0,12),isShorts:false,order:found.length});
    }
  }

  const shortsIdx=found.findIndex(s=>s.isShorts);
  if(shortsIdx>=0){
    if(found[shortsIdx].items.length<8){
      found[shortsIdx]={...found[shortsIdx],items:collectQuickAccess(found[shortsIdx].items,found,quickExtras,recentExtras)};
    }
  }else if(found.length>=2||quickExtras.length>0||recentExtras.length>0){
    const quickItems=collectQuickAccess([],found,quickExtras,recentExtras);
    if(quickItems.length>=2){
      found.unshift({title:String(greeting||'Jump back in').trim().slice(0,256),items:quickItems,isShorts:true,order:-1});
    }
  }

  const shortsIds=new Set(found.filter(s=>s.isShorts).flatMap(s=>s.items.map(homeItemId)));
  const cleaned=found.length>1?found.filter(s=>s.isShorts||s.items.length!==1||!shortsIds.has(homeItemId(s.items[0]))):found;
  const effective=cleaned.length?cleaned:found;

  const styled=effective.map(s=>{
    const items=[];const seenIds=new Set();
    for(const item of s.items){const id=homeItemId(item);if(id&&!seenIds.has(id)){seenIds.add(id);items.push(item);if(items.length>=40)break;}}
    const songCount=items.filter(i=>Boolean(i.track)).length;
    const isSongHeavy=items.length>=4&&songCount*4>=items.length*3;
    const layout=(s.isShorts||isSongHeavy)?'ROWS_GRID':'CARDS';
    return {title:s.title,items,layout,tier:mobileShelfTier(s.title,layout,s.isShorts),order:s.order};
  }).sort((a,b)=>(a.tier-b.tier)||(a.order-b.order));

  const keys=new Set(),out=[];let remaining=1000;
  for(const s of styled){
    if(!s.title||!s.items.length||out.length>=60||remaining<=0)continue;
    const key=s.title+'|'+s.items.map(homeItemId).join('|');
    if(keys.has(key))continue;keys.add(key);
    const clipped=s.items.slice(0,remaining);remaining-=clipped.length;
    out.push({title:s.title,items:clipped,layout:s.layout});
  }
  return out;
}
function normal(value) {return String(value??'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();}
export function matchTrack(candidates,expectation) {
  const expectedIsrc=String(expectation.isrc??'').replace(/[^a-z0-9]/gi,'').toUpperCase();
  const title=normal(expectation.title),artistName=normal(expectation.artist),albumName=normal(expectation.album);let winner=null,best=0;
  for(const candidate of candidates) {
    const gotIsrc=String(candidate.extras?.isrc??'').replace(/[^a-z0-9]/gi,'').toUpperCase();
    if(expectedIsrc&&gotIsrc===expectedIsrc)return candidate;
    const gotTitle=normal(candidate.title),gotArtist=normal(candidate.artist),gotAlbum=normal(candidate.album);
    if(!title||!artistName||!gotArtist)continue;
    const titleScore=gotTitle===title?40:gotTitle.includes(title)||title.includes(gotTitle)?24:0;
    const artistScore=gotArtist===artistName?35:gotArtist.includes(artistName)||artistName.includes(gotArtist)?25:0;
    const difference=expectation.duration&&candidate.duration?Math.abs(expectation.duration-candidate.duration):0;
    if(!titleScore||!artistScore||difference>12000)continue;
    const score=titleScore+artistScore+(albumName&&gotAlbum===albumName?10:0)-(difference>4000?10:0);
    if(score>best){best=score;winner=candidate;}
  }return best>=59?winner:null;
}
export function usableCanvas(url) {return typeof url==='string'&&/^https:\/\/(?:canvaz\.scdn\.co|[^/]*\.scdn\.co|[^/]*\.spotifycdn\.com)\//i.test(url)&&!/(?:widevine|license|\.m3u8|\.mpd|manifest|drm)/i.test(url);}
export function parseCanvas(bytes,uri) {
  try {for(const message of protobuf(bytes).get(1)??[]){const fields=protobuf(message),gotUri=fields.get(5)?.[0];if(gotUri&&text(gotUri)!==uri)continue;const url=fields.get(2)?.[0];if(url&&usableCanvas(text(url)))return text(url);}}catch{}return null;
}
export function lyrics(root) {
  const value=root.lyrics??root,lines=arr(value.lines).filter(l=>typeof l.words==='string').map(l=>({text:l.words,timeMs:value.syncType==='LINE_SYNCED'?Number(l.startTimeMs):undefined}));
  return lines.length?{lines:lines.filter(l=>l.timeMs===undefined||Number.isFinite(l.timeMs)),source:'Spotify',language:value.language}:null;
}
function cacheGet(map,key){const hit=map.get(key);if(!hit)return undefined;if(hit.expires<=Date.now()){map.delete(key);return undefined;}return hit.value;}
function cacheSet(map,key,value,ttlMs,max=64){map.delete(key);map.set(key,{value,expires:Date.now()+ttlMs});while(map.size>max)map.delete(map.keys().next().value);}
export class SpotifyCatalog {
  constructor(session) {
    this.session=session;
    this.canvasCache=new Map();this.homeCache=new Map();this.albumCache=new Map();
    this.playlistCache=new Map();this.artistCache=new Map();this.resolveCache=new Map();
    this.mixCache=new Map();this.lyricsCache=new Map();this.recsCache=new Map();this.mixBlockedUntil=0;
  }
  clearCache() {
    this.canvasCache.clear();this.homeCache.clear();this.albumCache.clear();
    this.playlistCache.clear();this.artistCache.clear();this.resolveCache.clear();
    this.mixCache.clear();this.lyricsCache.clear();this.recsCache.clear();this.mixBlockedUntil=0;
  }
  async search(query,limit=30) {
    limit=Math.max(1,Math.min(Number(limit)||30,50));if(!String(query).trim())return {tracks:[],albums:[],artists:[],playlists:[]};
    const snapshot=this.session.snapshot();
    try{return searchResult(await this.session.graph('searchDesktop',{searchTerm:query,offset:0,limit,numberOfTopResults:5,includeAudiobooks:true,includePreReleases:true,includeLocalConcertsField:false,includeArtistHasConcertsField:false},snapshot),limit);}
    catch(error){this.session.check(snapshot);return searchResult(await this.session.rest('/search',{q:query,type:'track,album,artist,playlist',limit,market:'from_token'},snapshot),limit);}
  }
  async allPages(path,snapshot,limit=10000) {
    const out=[];let next=path,pages=0;
    while(next&&out.length<limit&&pages++<200) {
      const page=next.startsWith('/')?await this.session.rest(next,{limit:50},snapshot):await this.session.json(next,{},snapshot);
      out.push(...arr(page.items));next=page.next;
      if(next&&!/^https:\/\/api\.spotify\.com\/v1\//.test(next))throw Error('INVALID_CONTINUATION');
    }return out.slice(0,limit);
  }
  async hydrate(items,snapshot,albumValue) {
    const values=items.map(unwrap),missing=[...new Set(values.filter(v=>!track(v)||!arr(v?.artists).length).map(v=>entityId(v?.uri??v?.id)).filter(Boolean))],loaded=new Map();
    const chunks=[];for(let offset=0;offset<missing.length;offset+=50)chunks.push(missing.slice(offset,offset+50));
    for(let i=0;i<chunks.length;i+=6){
      await Promise.all(chunks.slice(i,i+6).map(async ids=>{
        let entries;
        try{const root=await this.session.graph('decorateContextTracks',{uris:ids.map(id=>'spotify:track:'+id)},snapshot);entries=arr(root.data?.tracks).map(unwrap);if(!entries.length)throw Error('SPOTIFY_TRACK_METADATA_UNAVAILABLE');}
        catch(error){this.session.check(snapshot);entries=arr((await this.session.rest('/tracks',{ids:ids.join(','),market:'from_token'},snapshot)).tracks);}
        for(const value of entries){const id=entityId(value?.id??value?.uri);if(id)loaded.set(id,value);}
      }));
    }
    return values.map(v=>{const full=loaded.get(entityId(v?.uri??v?.id))??v;return track(albumValue?{...full,albumOfTrack:albumValue,album:full?.album??albumValue}:full);}).filter(Boolean);
  }
  async album(id) {
    id=entityId(id,'album');if(!id)return null;const snapshot=this.session.snapshot();
    const cacheKey=snapshot.revision+':'+id,cached=cacheGet(this.albumCache,cacheKey);
    if(cached)return cached;
    let out=null;
    try {
      const root=await this.session.graph('getAlbum',{uri:'spotify:album:'+id,locale:'',offset:0,limit:100},snapshot);
      const rawValue=root.data?.albumUnion??root.data?.album;
      if(rawValue){
        const value={...rawValue,uri:rawValue.uri??'spotify:album:'+id};
        const firstRaw=arr(value.tracksV2??value.tracks),total=Math.min(Number(value.tracksV2?.totalCount??firstRaw.length),10000);
        const offsets=[];for(let off=firstRaw.length;off<total;off+=100)offsets.push(off);
        const pages=[firstRaw];
        for(let i=0;i<offsets.length;i+=4){
          const batch=await Promise.all(offsets.slice(i,i+4).map(offset=>
            this.session.graph('getAlbum',{uri:'spotify:album:'+id,locale:'',offset,limit:100},snapshot)
              .then(p=>arr((p.data?.albumUnion??p.data?.album)?.tracksV2))
          ));
          for(const extra of batch){if(!extra.length)break;pages.push(extra);}
        }
        const tracks=await this.hydrate(pages.flat(),snapshot,value);
        out=album(value,tracks);
      }
    }catch(error){this.session.check(snapshot);}
    if(!out){
      try {
        const root=await this.session.graph('getAlbumNameAndTracks',{uri:'spotify:album:'+id,offset:0,limit:50},snapshot);
        const rawValue=root.data?.albumUnion??root.data?.album;
        if(rawValue){
          const value={...rawValue,uri:rawValue.uri??'spotify:album:'+id};
          const raw=arr(value.tracksV2??value.tracks),tracks=await this.hydrate(raw,snapshot,value),total=Number(value.tracksV2?.totalCount??raw.length);
          for(let offset=raw.length;offset<total&&offset<10000;offset+=50){const page=await this.session.graph('getAlbumNameAndTracks',{uri:'spotify:album:'+id,offset,limit:50},snapshot),extra=arr((page.data?.albumUnion??page.data?.album)?.tracksV2);if(!extra.length)break;tracks.push(...await this.hydrate(extra,snapshot,value));}
          out=album(value,tracks);
        }
      }catch(error){this.session.check(snapshot);}
    }
    if(!out){
      const value=await this.session.rest('/albums/'+id,{market:'from_token'},snapshot),items=arr(value.tracks?.items);
      let next=value.tracks?.next,pages=0;while(next&&items.length<10000&&pages++<200){if(!/^https:\/\/api\.spotify\.com\/v1\//.test(next))throw Error('INVALID_CONTINUATION');const page=await this.session.json(next,{},snapshot);items.push(...arr(page.items));next=page.next;}
      out=album(value,items.map(v=>track({...v,album:value})).filter(Boolean));
    }
    if(out)cacheSet(this.albumCache,cacheKey,out,300000,64);
    return out;
  }
  async playlist(id) {
    const snapshot=this.session.snapshot();
    if(['spotify:collection:tracks','collection:tracks','tracks'].includes(id)) {
      const cacheKey=snapshot.revision+':collection:tracks',cached=cacheGet(this.playlistCache,cacheKey);
      if(cached)return cached;
      let items=[];
      try {
        const pageLimit=250;
        const first=await this.session.graph('fetchLibraryTracks',{uri:'spotify:collection:tracks',offset:0,limit:pageLimit},snapshot);
        const data=first.data?.me?.library?.tracks;
        if(!data||!Array.isArray(data.items))throw Error('SPOTIFY_LIBRARY_UNAVAILABLE');
        const firstItems=data.items.map(unwrap).map(track).filter(Boolean);
        items.push(...firstItems);
        const total=Math.min(Number(data.totalCount??firstItems.length),10000);
        const step=Math.max(1,Math.min(data.items.length||pageLimit,pageLimit));
        const offsets=[];for(let off=data.items.length;off<total;off+=step)offsets.push(off);
        for(let i=0;i<offsets.length;i+=6){
          const batch=await Promise.all(offsets.slice(i,i+6).map(offset=>
            this.session.graph('fetchLibraryTracks',{uri:'spotify:collection:tracks',offset,limit:pageLimit},snapshot)
              .then(r=>arr(r.data?.me?.library?.tracks?.items).map(unwrap).map(track).filter(Boolean))
          ));
          for(const pageItems of batch)items.push(...pageItems);
        }
      } catch(error) {
        this.session.check(snapshot);items=[];
        let continuation;for(let page=0;page<200;page++){const result=await this.library({likedSongsOnly:true,continuation});this.session.check(snapshot);items.push(...result.items.map(v=>v.track).filter(Boolean));continuation=result.continuation;if(!continuation)break;}
      }
      const out={id:'spotify:collection:tracks',title:'Liked Songs',author:'Spotify',artwork:items[0]?.artwork??'',tracks:items.map(t=>({...t,extras:{...t.extras,likeStatus:'LIKE','spotify.contextUri':'spotify:collection:tracks'}}))};
      cacheSet(this.playlistCache,cacheKey,out,120000,32);
      return out;
    }
    id=entityId(id,'playlist');if(!id)return null;
    const cacheKey=snapshot.revision+':'+id,cached=cacheGet(this.playlistCache,cacheKey);
    if(cached)return cached;
    let out=null;
    try {
      const pageLimit=500;
      const root=await this.session.graph('fetchPlaylist',{uri:'spotify:playlist:'+id,offset:0,limit:pageLimit,enableWatchFeedEntrypoint:false},snapshot),value=root.data?.playlistV2??root.data?.playlist;
      if(value){
        const items=arr(value.content??value.tracks),count=Math.min(Number(value.content?.totalCount??items.length),10000);
        const step=Math.max(1,Math.min(items.length||pageLimit,pageLimit));
        const offsets=[];for(let off=items.length;off<count;off+=step)offsets.push(off);
        const pages=[items];
        for(let i=0;i<offsets.length;i+=6){
          const batch=await Promise.all(offsets.slice(i,i+6).map(offset=>
            this.session.graph('fetchPlaylist',{uri:'spotify:playlist:'+id,offset,limit:pageLimit,enableWatchFeedEntrypoint:false},snapshot)
              .then(p=>arr((p.data?.playlistV2??p.data?.playlist)?.content))
          ));
          for(const extra of batch){if(!extra.length)break;pages.push(extra);}
        }
        const rawItems=pages.flat();
        const parsed=rawItems.map(v=>track(unwrap(v)));
        const needsHydrate=parsed.some((item,index)=>{
          const raw=unwrap(rawItems[index]);
          return (!item&&Boolean(entityId(raw?.uri??raw?.id)))||(item&&!item.artist);
        });
        const tracks=needsHydrate?await this.hydrate(rawItems,snapshot):parsed.filter(Boolean);
        out=playlist(value,tracks);
      }
    }catch(error){this.session.check(snapshot);}
    if(!out){
      const value=await this.session.rest('/playlists/'+id,{market:'from_token'},snapshot);const items=arr(value.tracks?.items);let next=value.tracks?.next,pages=0;
      while(next&&items.length<10000&&pages++<200){if(!/^https:\/\/api\.spotify\.com\/v1\//.test(next))throw Error('INVALID_CONTINUATION');const page=await this.session.json(next,{},snapshot);items.push(...arr(page.items));next=page.next;}
      out=playlist(value,items.map(track).filter(Boolean));
    }
    if(out)cacheSet(this.playlistCache,cacheKey,out,120000,32);
    return out;
  }
  async artist(id) {
    id=entityId(id,'artist');if(!id)return null;const snapshot=this.session.snapshot();
    const cacheKey=snapshot.revision+':'+id,cached=cacheGet(this.artistCache,cacheKey);
    if(cached)return cached;
    let out=null;
    try {
      const root=await this.session.graph('queryArtistOverview',{uri:'spotify:artist:'+id,locale:await this.session.host.settings.get('contentLanguage')||this.session.host.locale?.().language||'en',includePrerelease:true},snapshot),value=root.data?.artistUnion??root.data?.artist;
      if(value){const tracks=arr(value.discography?.topTracks).map(track).filter(Boolean),albums=arr(value.discography?.popularReleasesAlbums??value.discography?.popularReleases).flatMap(x=>arr(x.releases).length?arr(x.releases):[x]).map(x=>album(x)).filter(Boolean);
        const result=artist(value,tracks,albums);if(result)result.metadata={...result.metadata,relatedArtists:arr(value.relatedContent?.relatedArtists).map(x=>artist(x)).filter(Boolean),
          popularReleases:albums,featuring:arr(value.relatedContent?.appearsOn).flatMap(x=>arr(x.releases)).map(x=>album(x)).filter(Boolean),artistPlaylists:arr(value.profile?.playlistsV2).map(x=>playlist(x)).filter(Boolean),
          discoveredOn:arr(value.relatedContent?.discoveredOnV2).map(x=>playlist(x)).filter(Boolean),featuringPlaylists:arr(value.relatedContent?.featuringV2).map(x=>playlist(x)).filter(Boolean),
          concerts:arr(value.goods?.concerts).map(unwrap).filter(x=>x?.title&&x?.uri).map(x=>({title:x.title,uri:x.uri,city:x.location?.city,venue:x.location?.name,startDateIso:x.startDateIsoString})),
          merch:arr(value.goods?.merch).filter(x=>x?.nameV2&&x?.url).map(x=>({name:x.nameV2,url:x.url,price:x.price,imageUrl:arr(x.image?.sources)[0]?.url})),discography:value.discography,spotify:value};out=result;}
    }catch(error){this.session.check(snapshot);}
    if(!out){
      const [value,top,releases]=await Promise.all([this.session.rest('/artists/'+id,{},snapshot),this.session.rest('/artists/'+id+'/top-tracks',{market:'from_token'},snapshot),this.session.rest('/artists/'+id+'/albums',{include_groups:'album,single,compilation',limit:50},snapshot)]);
      out=artist(value,arr(top.tracks).map(track).filter(Boolean),arr(releases.items).map(x=>album(x)).filter(Boolean));
    }
    if(out)cacheSet(this.artistCache,cacheKey,out,300000,64);
    return out;
  }
  async homeQuickAccessExtras(snapshot) {
    try {
      const libVars=filter=>({filters:[filter],order:null,textFilter:'',features:['LIKED_SONGS'],limit:8,offset:0,flatten:false,expandedFolders:[],folderUri:null,includeFoldersWhenFlattening:true,withCuration:false});
      const [plRoot,alRoot]=await Promise.all([
        this.session.graph('libraryV3',libVars('Playlists'),snapshot).catch(()=>null),
        this.session.graph('libraryV3',libVars('Albums'),snapshot).catch(()=>null),
      ]);
      const pls=arr(plRoot?.data?.me?.libraryV3?.items).map(unwrap).filter(v=>v?.uri&&v.uri!=='spotify:collection:tracks').map(v=>playlist(v)).filter(Boolean).map(p=>({playlist:p}));
      const als=arr(alRoot?.data?.me?.libraryV3?.items).map(unwrap).map(v=>album(v)).filter(Boolean).map(a=>({album:a}));
      return [...pls,...als].slice(0,8);
    }catch{return [];}
  }
  async home() {
    const snapshot=this.session.snapshot();
    const cacheKey=String(snapshot.revision),cached=cacheGet(this.homeCache,cacheKey);
    if(cached)return cached;
    const spT=snapshot.cookie.split('; ').find(x=>x.startsWith('sp_t='))?.slice(5)??'';
    const systemTimeZone=this.session.host.locale?.().timeZone||(typeof Intl==='object'?Intl.DateTimeFormat().resolvedOptions().timeZone:'UTC');
    const timeZone=await this.session.host.settings.get('timeZone')||systemTimeZone;
    const extrasPromise=this.homeQuickAccessExtras(snapshot);
    const recentsPromise=this.recent(12).then(r=>arr(r?.tracks)).catch(()=>[]);
    try {
      const root=await this.session.graph('home',{includeHomeChapterVideoCards:false,homeEndUserIntegration:'INTEGRATION_WEB_PLAYER',timeZone,sp_t:spT,facet:'',sectionItemsLimit:20,includeEpisodeContentRatingsV2:false},snapshot);
      const [quickAccessExtras,recentTracks]=await Promise.all([extrasPromise,recentsPromise]);
      const shelves=homeShelves(root,{quickAccessExtras,recentTracks});
      if(shelves.length){const out={shelves};cacheSet(this.homeCache,cacheKey,out,120000,4);return out;}
    }catch(error){this.session.check(snapshot);}
    try {
      const root=await this.session.graph('home',{timeZone,sp_t:spT,facet:'',sectionItemsLimit:20},snapshot);
      const [quickAccessExtras,recentTracks]=await Promise.all([extrasPromise,recentsPromise]);
      const shelves=homeShelves(root,{quickAccessExtras,recentTracks});
      if(shelves.length){const out={shelves};cacheSet(this.homeCache,cacheKey,out,120000,4);return out;}
    }catch(error){this.session.check(snapshot);}
    const requests=[['Recently played','/me/player/recently-played',v=>track(v)],['Your playlists','/me/playlists',v=>playlist(v)],['Your top tracks','/me/top/tracks',v=>track(v)]];
    const settled=await Promise.allSettled(requests.map(([,path])=>this.session.rest(path,{limit:10,...(path.includes('/top/')?{time_range:'short_term'}:{})},snapshot)));
    this.session.check(snapshot);
    const shelves=[];
    settled.forEach((res,i)=>{if(res.status==='fulfilled'){const [title,path,parse]=requests[i],items=arr(res.value.items).map(parse).filter(Boolean).map(v=>path.includes('playlists')?{playlist:v}:{track:v});if(items.length)shelves.push({title,items});}});
    const out={shelves};if(shelves.length)cacheSet(this.homeCache,cacheKey,out,120000,4);return out;
  }
  async library(request) {
    const snapshot=this.session.snapshot(),category=request.likedSongsOnly?'likes':'library';let cursor={section:0,offset:0,revision:snapshot.revision,category};
    if(request.continuation){if(typeof request.continuation!=='string'||request.continuation.length>512||!request.continuation.startsWith('spotify-library:'))throw Error('INVALID_CONTINUATION');cursor=JSON.parse(request.continuation.slice(16));if(cursor.revision!==snapshot.revision||cursor.category!==category||!Number.isInteger(cursor.section)||cursor.section<0||cursor.section>3||!Number.isInteger(cursor.offset)||cursor.offset<0)throw Error('INVALID_CONTINUATION');}
    const categories=request.likedSongsOnly?['/me/tracks']:['/me/playlists','/me/albums','/me/following','/me/tracks'];
    while(cursor.section<categories.length){
      const path=categories[cursor.section];if(!path)throw Error('INVALID_CONTINUATION');
      let page;
      try {
        const likes=path==='/me/tracks',root=await this.session.graph(likes?'fetchLibraryTracks':'libraryV3',likes?{uri:'spotify:collection:tracks',offset:cursor.offset,limit:50}:{filters:[['Playlists','Albums','Artists'][cursor.section]],order:null,textFilter:'',features:['LIKED_SONGS'],limit:50,offset:cursor.offset,flatten:false,expandedFolders:[],folderUri:null,includeFoldersWhenFlattening:true,withCuration:false},snapshot);
        const data=likes?root.data?.me?.library?.tracks:root.data?.me?.libraryV3;
        if(!data||!Array.isArray(data.items))throw Error('SPOTIFY_LIBRARY_UNAVAILABLE');
        const raw=data.items.map(unwrap);page={items:raw.map(v=>path==='/me/albums'?{album:v}:v),next:raw.length&&(Number.isFinite(Number(data.totalCount))?cursor.offset+raw.length<Number(data.totalCount):raw.length===50)};
      } catch(error) {this.session.check(snapshot);const root=await this.session.rest(path,{limit:50,offset:cursor.offset,...(path==='/me/following'?{type:'artist',after:cursor.after}: {})},snapshot);page=path==='/me/following'?root.artists:root;}

      const items=arr(page.items).map(v=>path==='/me/tracks'?{track:(()=>{const t=track(v);return t?{...t,extras:{...t.extras,likeStatus:'LIKE','spotify.contextUri':'spotify:collection:tracks'}}:null;})()}:path==='/me/albums'?{album:album(v.album)}:path==='/me/following'?{artist:artist(v)}:{playlist:v?.uri==='spotify:collection:tracks'?{id:v.uri,title:'Liked Songs',author:'Spotify',artwork:picture(v),tracks:[]}:playlist(v)}).filter(v=>Object.values(v)[0]);
      const next=page.next?{...cursor,offset:cursor.offset+50,after:page.cursors?.after}:cursor.section+1<categories.length?{...cursor,section:cursor.section+1,offset:0}:null;
      if(items.length||!next)return {items,continuation:next?'spotify-library:'+JSON.stringify(next):null,complete:next===null};
      cursor=next;
    }
    return {items:[],continuation:null,complete:true};
  }
  async liked(request) {
    const id=entityId(request.trackId),snapshot=this.session.snapshot();if(!id)return false;if(!['LIKE','INDIFFERENT'].includes(request.vote))return false;
    const isLike=request.vote==='LIKE',vars=isLike?{libraryItemUris:['spotify:track:'+id],interactionId:null}:{libraryItemUris:['spotify:track:'+id]};
    try{await this.session.graph(isLike?'addToLibrary':'removeFromLibrary',vars,snapshot);this.playlistCache.delete(snapshot.revision+':collection:tracks');return true;}
    catch(error){this.session.check(snapshot);await this.session.rest('/me/tracks',{ids:id},snapshot,{method:isLike?'PUT':'DELETE'});this.playlistCache.delete(snapshot.revision+':collection:tracks');return true;}
  }
  async resolve(request) {
    const direct=identityId(request.identity)??entityId(request.track?.id)??entityId(request.id),snapshot=this.session.snapshot();
    if(direct){
      const cacheKey=snapshot.revision+':id:'+direct,cached=cacheGet(this.resolveCache,cacheKey);
      if(cached)return cached;
      try{
        const root=await this.session.graph('decorateContextTracks',{uris:['spotify:track:'+direct]},snapshot);
        const value=arr(root.data?.tracks).map(track).find(v=>entityId(v?.id)===direct);
        if(value){
          if(!value.extras.isrc&&!this.session.isRestBackedOff?.()){
            try{const rest=await this.session.rest('/tracks/'+direct,{market:'from_token'},snapshot);if(entityId(rest?.uri??rest?.id)===direct){const enriched=track(rest);if(enriched){const merged={...value,...enriched,extras:{...value.extras,...enriched.extras}};cacheSet(this.resolveCache,cacheKey,merged,600000,256);return merged;}}}catch(error){this.session.check(snapshot);}
          }
          cacheSet(this.resolveCache,cacheKey,value,600000,256);return value;
        }
      }catch(error){this.session.check(snapshot);}
      const value=await this.session.rest('/tracks/'+direct,{market:'from_token'},snapshot);if(entityId(value?.uri??value?.id)!==direct)throw Error('SPOTIFY_TRACK_ID_MISMATCH');
      const parsed=track(value);if(parsed)cacheSet(this.resolveCache,cacheKey,parsed,600000,256);return parsed;
    }
    const base=request.base?.fields??{},field=k=>base[k]?.value;
    const expected=request.track??{title:field('title'),artist:field('artist'),album:field('album'),duration:Number(field('duration')),isrc:request.identity?.isrc};
    const query=expected.isrc?'isrc:'+expected.isrc:[expected.title,expected.artist].filter(Boolean).join(' ');if(!query)return null;
    const cacheKey=snapshot.revision+':q:'+query+':'+(expected.duration||''),cached=cacheGet(this.resolveCache,cacheKey);
    if(cached)return cached;
    const candidates=(await this.search(query,10)).tracks;this.session.check(snapshot);
    const matched=matchTrack(candidates,{...expected,isrc:expected.isrc??request.identity?.isrc});
    if(matched)cacheSet(this.resolveCache,cacheKey,matched,600000,256);
    return matched;
  }
  async canvas(request) {
    const resolved=request.id?{id:request.id}:request.track&&entityId(request.track.id)?request.track:await this.resolve(request),id=entityId(resolved?.id);if(!id)return {};
    const snapshot=this.session.snapshot(),uri='spotify:track:'+id,key=snapshot.revision+':'+uri,cached=this.canvasCache.get(key);
    if(cached&&cached.expires>Date.now())return cached.value;
    let url=null;
    try {
      const response=await this.session.auth('https://spclient.wg.spotify.com/canvaz-cache/v0/canvases',{method:'POST',body:base64(protoBytes(1,protoString(1,uri))),bodyEncoding:'base64',responseType:'base64',headers:{Accept:'application/protobuf','Content-Type':'application/x-www-form-urlencoded'},maxBytes:524288},snapshot);
      if(response.bodyEncoding==='base64')url=parseCanvas(unbase64(response.body),uri);
    }catch(error){this.session.check(snapshot);}
    if(!url){try{const root=await this.session.graph('canvas',{trackUri:uri},snapshot),canvas=root.data?.trackUnion?.canvas;if(String(canvas?.type??'').startsWith('VIDEO')&&usableCanvas(canvas.url))url=canvas.url;}catch(error){this.session.check(snapshot);}}
    const value=url?{url,headers:{},trackUri:uri}:{};this.canvasCache.set(key,{value,expires:Date.now()+(url?21600000:300000)});while(this.canvasCache.size>100)this.canvasCache.delete(this.canvasCache.keys().next().value);return value;
  }
  async lyrics(request) {
    const direct=identityId(request.identity),snapshot=this.session.snapshot();
    const id=direct??entityId((await this.resolve({identity:request.identity,track:{title:request.title,artist:request.artist,duration:request.duration}}))?.id);if(!id)return null;
    const cacheKey=snapshot.revision+':'+id,cached=cacheGet(this.lyricsCache,cacheKey);
    if(cached!==undefined)return cached;
    const out=lyrics(await this.session.json('https://spclient.wg.spotify.com/color-lyrics/v2/track/'+id+'?format=json&vocalRemoval=false&market=from_token',{},snapshot));
    cacheSet(this.lyricsCache,cacheKey,out,1800000,100);
    return out;
  }
  async mix(id) {
    id=entityId(id);if(!id)return {};
    const snapshot=this.session.snapshot(),cacheKey=snapshot.revision+':'+id,cached=cacheGet(this.mixCache,cacheKey);
    if(cached!==undefined)return cached;
    if(Date.now()<this.mixBlockedUntil||this.session.isRestBackedOff?.())return {};
    try{
      const value=await this.session.rest('/audio-features/'+id,{},snapshot);
      const out={bpm:Number(value.tempo)>=40&&Number(value.tempo)<=240?String(value.tempo):undefined,key:Number.isInteger(value.key)&&value.key>=0&&value.key<=11?String(value.key):undefined,mode:[0,1].includes(value.mode)?String(value.mode):undefined};
      cacheSet(this.mixCache,cacheKey,out,600000,128);return out;
    }catch(error){
      this.session.check(snapshot);
      if([403,404,429].includes(error.status))this.mixBlockedUntil=Date.now()+300000;
      cacheSet(this.mixCache,cacheKey,{},300000,128);return {};
    }
  }
  async recent(limit=50) {
    limit=Math.max(1,Math.min(Number(limit)||50,50));
    const snapshot=this.session.snapshot();
    try {
      const root=await this.session.graph('recents',{uris:['spotify:list:recents:page']},snapshot);
      const entries=arr(root.data?.lists?.[0]?.items?.items);
      const seen=new Set(),ids=[];
      for(const item of entries){
        let id=entityId(item?.entity?._uri??item?.entity?.data?.uri);
        if(!id){
          const b64=Array.isArray(item?.formatListAttributes)?item.formatListAttributes.find(a=>a?.key==='group_metadata')?.value:null;
          if(b64){try{const decoded=text(unbase64(b64));id=/spotify:track:([A-Za-z0-9]{22})/.exec(decoded)?.[1]??null;}catch{}}
        }
        if(id&&!seen.has(id)){seen.add(id);ids.push(id);if(ids.length>=limit)break;}
      }
      if(ids.length)return {tracks:await this.hydrate(ids.map(id=>({uri:'spotify:track:'+id})),snapshot)};
    }catch(error){this.session.check(snapshot);}
    const root=await this.session.rest('/me/player/recently-played',{limit},snapshot);
    return {tracks:arr(root.items).map(track).filter(Boolean)};
  }
  async recommendations(request={},webplayer=null) {
    const snapshot=this.session.snapshot();
    if(request.continuation!==undefined&&request.continuation!==null) {
      if(typeof request.continuation!=='string'||request.continuation.length>=120||!request.continuation.startsWith('spotify-recs:'))throw Error('INVALID_CONTINUATION');
    }
    const contId=request.continuation?entityId(request.continuation.slice(13)):null;
    if(request.continuation&&!contId)throw Error('INVALID_CONTINUATION');
    const limit=Math.max(1,Math.min(Number(request.limit)||25,50));
    let seedId=contId??identityId(request.identity)??entityId(request.track?.id)??entityId(request.id);
    if(!seedId&&!contId&&(request.identity?.canonicalId||request.track)) {
      const resolved=await this.resolve(request).catch(()=>null);
      this.session.check(snapshot);
      seedId=entityId(resolved?.id);
    }
    if(!seedId)return {tracks:[],continuation:null};
    const seedUri='spotify:track:'+seedId;
    if(!contId&&webplayer&&typeof webplayer.queue==='function') {
      const live=await webplayer.queue({track:{id:seedUri},refresh:false,cacheOnly:true}).catch(()=>null);
      this.session.check(snapshot);
      const liveTracks=(live?.tracks??[]).filter(t=>entityId(t?.id)!==seedId);
      if(liveTracks.length>=Math.min(limit,5)) {
        const sliced=liveTracks.slice(0,limit);
        const nextSeed=[...sliced].reverse().map(t=>entityId(t?.id)).find(id=>id&&id!==seedId);
        return {tracks:sliced,continuation:nextSeed?'spotify-recs:'+nextSeed:null};
      }
    }
    const cacheKey=snapshot.revision+':'+seedId+':'+limit,cached=cacheGet(this.recsCache,cacheKey);
    if(cached)return cached;

    const parseExtender=raw=>arr(raw?.recommendedTracks).map(item=>track({
      ...item,
      uri:item.originalId??item.uri??(item.id?'spotify:track:'+item.id:undefined),
      duration_ms:item.duration_ms??item.duration,
      album:item.album?{...item.album,images:item.album.images??[item.album.largeImageUrl,item.album.imageUrl].filter(Boolean).map(url=>({url}))}:undefined,
    })).filter(Boolean);
    const parseApollo=raw=>arr(raw?.tracks).map(item=>{
      const meta=item?.metadata??{};
      const artistId=entityId(meta.artist_uri??item?.artist_uri,'artist');
      const albumId=entityId(item?.album_uri,'album');
      const artistName=meta.artist_name??'';
      return track({
        uri:item?.uri,
        name:meta.title??item?.name,
        artists:artistName?[{id:artistId,name:artistName}]:[],
        album:{id:albumId,name:meta.album_title??'',images:meta.image_url?[{url:coverUrl(meta.image_url)}]:[]},
        explicit:String(meta.is_explicit).toLowerCase()==='true',
        duration_ms:Number(meta.duration??item?.duration_ms)||0,
      });
    }).filter(Boolean);

    const encSeed=encodeURIComponent(seedUri);
    const [mixRes,extRes,apolloRes]=await Promise.allSettled([
      (async()=>{
        const data=await this.session.json('https://spclient.wg.spotify.com/inspiredby-mix/v2/seed_to_playlist/'+encSeed+'?response-format=json&market=from_token',{},snapshot);
        const plUri=arr(data?.mediaItems).map(x=>x?.uri).find(u=>typeof u==='string'&&u.includes(':playlist:'));
        if(!plUri)return [];
        const pl=await this.playlist(plUri);
        return (pl?.tracks??[]).map(({extras,...rest})=>{const clean={...extras};delete clean['spotify.contextUri'];return {...rest,extras:clean};});
      })(),
      this.session.json('https://spclient.wg.spotify.com/playlistextender/v2/extendp',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({numResults:limit,trackSkipIds:[seedId],seedTrackUris:[seedUri]}),
      },snapshot).then(parseExtender),
      this.session.json('https://spclient.wg.spotify.com/radio-apollo/v3/stations/'+encSeed+'?count='+limit+'&autoplay=true',{},snapshot).then(parseApollo),
    ]);
    this.session.check(snapshot);

    const byId=new Map();
    for(const res of [mixRes,extRes,apolloRes]) {
      if(res.status!=='fulfilled')continue;
      for(const item of res.value) {
        const id=entityId(item?.id);
        if(!id||id===seedId)continue;
        const prev=byId.get(id);
        if(!prev||(prev.duration<=0&&item.duration>0))byId.set(id,item);
      }
    }
    const tracks=[...byId.values()].slice(0,limit);
    const nextSeed=[...tracks].reverse().map(t=>entityId(t?.id)).find(id=>id&&id!==seedId);
    const out={tracks,continuation:nextSeed?'spotify-recs:'+nextSeed:null};
    if(tracks.length)cacheSet(this.recsCache,cacheKey,out,120000,64);
    return out;
  }
}
