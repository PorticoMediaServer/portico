import {readPlayerGuide} from '../src/guide/player-guide.ts';
import {legacyChannel} from '../src/guide/legacy-source.ts';
import {fetchGuideSourceSummaries} from '../src/guide/directory.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {liveChannel, nextChannelRow, nextGuideSource, NEXT_CHANNEL_SOURCE} from '../src/guide/next-source.ts';

const channel = (n: number) => ({id: `ch_${n}`, name: `Channel ${n}`, number: String(n), kind: 'live', favorite: false, hidden: false});
const programme = (n: number) => ({id: `pg_${n}`, startsAt: '2026-11-12T18:00:00Z', endsAt: '2026-11-12T19:00:00Z', title: `Show ${n}`, season: 1, episode: n});
function server() {
  const paths: string[] = [];
  const api = {request: async <T>(path: string): Promise<T> => {
    paths.push(path);
    const page = Number(new URL('http://x' + path).searchParams.get('cursor') ?? 0), rows = [0, 1].map(i => page * 2 + i + 1);
    const nextCursor = page < 2 ? String(page + 1) : undefined; // three pages of two channels
    if (path.startsWith('/v1/live/channels')) return {items: rows.map(channel), nextCursor} as T;
    return {items: rows.map(n => ({channel: channel(n), programmes: [programme(n)]})), nextCursor, outOfDate: false} as T;
  }};
  return {paths, api};
}
const signal = new AbortController().signal;

test('the guide screens page channels by place while the server pages by cursor, and scrolling back reads nothing again', async () => {
  const {paths, api} = server();
  const source = nextGuideSource(api);
  const first = await source.channels(0, 3, signal);
  assert.deepEqual(first.items.map(row => row.id), ['ch_1', 'ch_2', 'ch_3']);
  assert.equal(first.total, 5, 'more to scroll to, until the last page is read');
  const last = await source.channels(3, 10, signal);
  assert.deepEqual(last.items.map(row => row.id), ['ch_4', 'ch_5', 'ch_6']);
  assert.equal(last.total, 6);
  const reads = paths.length;
  await source.channels(0, 3, signal);
  assert.equal(paths.length, reads);
});

test('a block of the guide is answered by channel from the server\'s pages for that stretch of time, read once', async () => {
  const {paths, api} = server();
  const source = nextGuideSource(api);
  const start = Date.parse('2026-11-12T18:00:00Z'), end = Date.parse('2026-11-12T21:00:00Z');
  const block = await source.programs(['ch_1', 'ch_3'], start, end, signal);
  assert.deepEqual(block.ch_3!.map(p => [p.title, p.episode?.number, p.start]), [['Show 3', 3, start]]);
  assert.equal(paths.filter(path => path.startsWith('/v1/live/guide')).length, 2);
  await source.programs(['ch_2'], start, end, signal);
  assert.equal(paths.filter(path => path.startsWith('/v1/live/guide')).length, 2);
});

test('On now lists the server\'s order with what is on and next, and a channel named by a link is found by paging when the server has no around', async () => {
  const {nextOnNowSource, findChannel} = await import('../src/guide/next-source.ts');
  const now = {request: async <T>(path: string): Promise<T> => ({items: [{channel: channel(9), now: programme(9)}, {channel: channel(2)}], nextCursor: undefined}) as T};
  const source = nextOnNowSource(now);
  const page = await source.channels(0, 10, signal);
  assert.deepEqual(page.items.map(row => row.id), ['ch_9', 'ch_2']);
  const block = await source.programs(['ch_9', 'ch_2'], Date.parse('2026-11-12T18:30:00Z'), Date.parse('2026-11-12T19:30:00Z'), signal);
  assert.deepEqual([block.ch_9!.length, block.ch_2!.length], [1, 0]);
  const {api} = server();
  const found = await findChannel(api, 'ch_5', Date.parse('2026-11-12T18:30:00Z'));
  assert.deepEqual([found?.row.name, found?.now?.title], ['Channel 5', 'Show 5']);
  assert.equal(await findChannel(api, 'ch_99'), undefined);
});

test('a linked channel the profile may not see is simply not found', async () => {
  const {findChannel} = await import('../src/guide/next-source.ts');
  const api = {request: async <T>(): Promise<T> => { throw Object.assign(new Error('Not found.'), {status: 404, code: 'not_found'}); }};
  assert.equal(await findChannel(api, 'ch_hidden'), undefined);
});

test('a row made from a new-server channel names that channel; any other row names none', () => {
  const channel = {id: 'chn_1', name: 'Harbour News', number: '101', kind: 'source', favorite: false, hidden: true, canRecord: false};
  const row = nextChannelRow(channel);
  assert.equal(liveChannel(row)?.hidden, true);
  assert.equal(row.recordAvailable, false, 'Record follows what the server says this viewer may do');
  assert.equal(nextChannelRow({...channel, canRecord: true}).recordAvailable, true);
  assert.equal(liveChannel({...row}), undefined, 'a copy, or a row of the old guide, is not one');
});

test('a new-server row starts as a channel the player\'s identity accepts: a Library Channel names itself as its source', async () => {
  const {liveGuideChannel, NEXT_CHANNEL_SOURCE, NEXT_CHANNEL_GENERATION} = await import('../src/guide/next-source.ts');
  const {playbackFence} = await import('../../player-core/src/identity.ts');
  const scope = {serverId: 's', authority: 'local' as const, accountId: 'a', profileId: 'p', controllerId: 'c', controllerEpoch: 'e', commandLaneId: 'l'};
  const library = liveGuideChannel(nextChannelRow({id: 'chn_lib', name: 'Harbour Classics', number: '1', kind: 'library', favorite: false, hidden: false, canRecord: false}))!;
  const live = liveGuideChannel(nextChannelRow({id: 'chn_1', name: 'Dockside News', number: '201', kind: 'source', favorite: false, hidden: false, canRecord: true}))!;
  assert.deepEqual([library.provenance, library.sourceId, library.generation], ['library-channel', 'chn_lib', NEXT_CHANNEL_GENERATION]);
  assert.deepEqual([live.provenance, live.sourceId], ['live-source', NEXT_CHANNEL_SOURCE]);
  for (const channel of [library, live]) assert.doesNotThrow(() => playbackFence({kind: 'channel', playback: {scope, run: 1}, sessionId: 'ses_1', generation: 1,
    channelKind: channel.provenance, sourceId: channel.sourceId, channelId: channel.id, channelGeneration: channel.generation} as never));
  assert.equal(liveGuideChannel({...nextChannelRow({id: 'x', name: 'x', number: '1', kind: 'source', favorite: false, hidden: false, canRecord: true})}), undefined, 'only a row made from the new server');
});


test('source summaries keep watchable sources available even when the profile hid their channels', async()=>{
 const paths:string[]=[],stop=new AbortController();
 const api={request:async<T>(path:string,method?:string,_body?:unknown,signal?:AbortSignal):Promise<T>=>{
  paths.push(path);assert.equal(method,'GET');assert.equal(signal,stop.signal);
  return {items:[],sources:[{id:'antenna',name:'Antenna',kind:'live',channels:12,favorites:2,groups:[{name:'News',count:3}],guideFrom:'2026-11-12T00:00:00Z',guideThrough:'2026-11-15T00:00:00Z',outOfDate:true},
   {id:'library',name:'Library Channels',kind:'library',channels:1,favorites:0,groups:[]}]} as T;
 }};
 const result=await fetchGuideSourceSummaries(api,'server','America/Halifax',stop.signal);
 assert.deepEqual(paths,['/v1/live/channels?hidden=true']);
 assert.deepEqual(result.sources.map(source=>[source.id,source.provenance,source.channelCount,source.favoriteCount]),[['antenna','live-source',12,2],['library','library-channel',1,0]]);
 assert.deepEqual(result.sources[0].groupCounts,[{name:'News',count:3}]);
 assert.equal(result.sources[0].availableStart,'2026-11-12T00:00:00Z');
 assert.equal(result.sources[1].availableStart,'','an unknown start stays unknown');
 assert.equal(result.sources[0].refreshState,'stale');assert.equal(result.sources[0].availableEnd,'2026-11-15T00:00:00Z');
});


test('player guide keeps only two neighbours each side and maps rebuilt channel identities and programmes', async () => {
 const requests:string[]=[], signal=new AbortController().signal;
 const channels=Array.from({length:11},(_,i)=>({id:'ch-'+i,name:'Channel '+i,number:String(i),kind:i===6?'library':'source',favorite:false,hidden:false}));
 const api={request:async<T>(path:string,_method?:string,_body?:unknown,actualSignal?:AbortSignal):Promise<T>=>{
  assert.equal(actualSignal,signal);requests.push(path);
  if(path.startsWith('/v1/live/channels?'))return {items:channels} as T;
  const query=new URL(path,'https://test').searchParams;
  return {items:channels.map(channel=>({channel,programmes:[{id:'p-'+channel.id,title:'On now',startsAt:query.get('from'),endsAt:query.get('to')}]}))} as T;
 }};
 const options={kind:'all' as const,sourceId:'',timezone:'UTC',group:'News',favorites:true,includeHidden:true,sort:'name' as const};
 const rows=await readPlayerGuide(api,'ch-5',options,signal);
 assert.deepEqual(rows.map(row=>[row.channel.id,row.step]),[['ch-3',-2],['ch-4',-1],['ch-5',0],['ch-6',1],['ch-7',2]]);
 assert.equal(legacyChannel(rows[2].channel)?.sourceId,NEXT_CHANNEL_SOURCE);
 assert.equal(legacyChannel(rows[3].channel)?.sourceId,'ch-6');
 const window={from:new Date('2026-11-13T00:00:00Z'),to:new Date('2026-11-13T03:00:00Z')};
 const guide=await readPlayerGuide(api,'ch-5',options,signal,window);
 assert.equal(guide[2].programmes[0].title,'On now');assert.equal(guide[2].programmes[0].start,window.from.getTime());
 assert.equal(requests.length,2);assert.ok(requests[1].startsWith('/v1/live/guide?'));
 for(const path of requests){const query=new URL(path,'https://test').searchParams;assert.equal(query.get('around'),'ch-5');assert.equal(query.get('hidden'),'true');assert.equal(query.get('group'),'News');assert.equal(query.get('favorites'),'true');assert.equal(query.get('sort'),'name');assert.equal(query.has('cursor'),false);}
});

test('channels past #800 load guide data in O(1) channelIds requests and stay memory-bounded while scrolling', async () => {
  const totalChannels = 1200;
  const pageSize = 50;
  const requests: string[] = [];
  const api = {
    request: async <T>(path: string): Promise<T> => {
      requests.push(path);
      const url = new URL('http://x' + path);
      if (path.startsWith('/v1/live/channels')) {
        const cursor = Number(url.searchParams.get('cursor') ?? 0);
        const rows: ReturnType<typeof channel>[] = [];
        for (let i = cursor; i < Math.min(totalChannels, cursor + pageSize); i++) {
          rows.push(channel(i + 1));
        }
        const nextCursor = cursor + pageSize < totalChannels ? String(cursor + pageSize) : undefined;
        return {items: rows, nextCursor} as T;
      }
      const idsParam = url.searchParams.get('channelIds');
      assert.ok(idsParam, 'guide request should use direct channelIds lookup');
      const ids = idsParam.split(',').filter(Boolean);
      return {
        items: ids.map(id => {
          const n = Number(id.replace('ch_', ''));
          return {channel: channel(n), programmes: [programme(n)]};
        }),
        outOfDate: false,
      } as T;
    },
  };
  const source = nextGuideSource(api);
  const start = Date.parse('2026-11-12T18:00:00Z'), end = Date.parse('2026-11-12T21:00:00Z');
  // Scroll past channel #800 (channels 901..925) and fetch their guide.
  const deepPage = await source.channels(900, 25, signal);
  assert.equal(deepPage.items.length, 25);
  assert.equal(deepPage.items[0]!.id, 'ch_901');
  assert.equal(deepPage.items[24]!.id, 'ch_925');

  const beforeGuide = requests.filter(p => p.startsWith('/v1/live/guide')).length;
  const block = await source.programs(deepPage.items.map(r => r.id), start, end, signal);
  const afterGuide = requests.filter(p => p.startsWith('/v1/live/guide')).length;
  assert.equal(afterGuide - beforeGuide, 1, 'channels 901..925 must resolve in 1 O(1) guide request');
  assert.equal(block.ch_901?.[0]?.title, 'Show 901');
  assert.equal(block.ch_925?.[0]?.title, 'Show 925');

  // Verify bounded LRU eviction on channel pages: scrolling back to page 0 after reading 19 pages
  // (950/50 = 19 > MAX_CACHED_CHANNEL_PAGES = 10) must re-fetch page 0 transparently.
  const beforeBack = requests.filter(p => p.startsWith('/v1/live/channels')).length;
  const topPage = await source.channels(0, 10, signal);
  assert.equal(topPage.items[0]!.id, 'ch_1');
  assert.equal(requests.filter(p => p.startsWith('/v1/live/channels')).length, beforeBack + 1, 'evicted page 0 was re-fetched via saved cursor');
});
