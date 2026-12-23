import test from 'node:test';
import assert from 'node:assert/strict';
import {EventsClient} from '../src/playback-v1/events.ts';
import {FreshnessHub, dependsOn, listedTitlesWithPersonalState, readsPersonalState, titleIdsOf, titleWithPersonalState, titlesWithPersonalState} from '../src/freshness-hub.ts';
import {serverEventsFrom} from '../src/server-events.ts';

/** A clock the test moves by hand; timers fire in order as it advances. */
function clock() {
  let now = 0, next = 1;
  const timers = new Map<number, {at: number; fn: () => void}>();
  return {
    env: {setTimer: (fn: () => void, ms: number) => { const id = next++; timers.set(id, {at: now + Math.max(0, ms), fn}); return id; }, clearTimer: (id: unknown) => { timers.delete(id as number); }, now: () => now, random: () => 0, contentEveryMs: 0},
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let due: [number, {at: number; fn: () => void}] | undefined;
        for (const entry of timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
        if (!due) break;
        timers.delete(due[0]); now = due[1].at; due[1].fn();
        for (let i = 0; i < 8; i++) await Promise.resolve();
      }
      now = end;
      for (let i = 0; i < 8; i++) await Promise.resolve();
    },
  };
}
const library = (id: string, content: string, order = '1') => ({id: 'e' + content + order + id, type: 'library.changed', resource: {kind: 'library', id}, data: {content, contentOrder: order}});
const personal = (id: string, value: string, observation = '1') => ({id: 'p' + value + observation + id, type: 'personal.changed', resource: {kind: 'library', id}, data: {personal: value, observation}});
const progress = (id: string, value: string, observation: string) => ({id: 'o' + observation + id, type: 'progress.changed', resource: {kind: 'library', id}, data: {personal: value, observation}});

test('a document is read again only when something it depends on moved', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let films = 0, shows = 0;
  const a = hub.document({dependencies: [dependsOn.content('films')], revalidate: async () => { films++; }});
  const b = hub.document({dependencies: [dependsOn.content('shows')], revalidate: async () => { shows++; }});
  a.setOpen(true); b.setOpen(true);
  await c.advance(60_000);
  assert.equal(films + shows, 0, 'nothing moved, so nothing is read however long the screen stays open');
  hub.accept(library('films', '2'));
  assert.equal(a.getState().stale, true);
  await c.advance(1000);
  assert.deepEqual([films, shows], [1, 0]);
  assert.equal(a.getState().stale, false);
  // The feed replays a hint after a reconnect: the same counter is not a change.
  hub.accept({...library('films', '2'), id: 'replayed'});
  await c.advance(1000);
  assert.equal(films, 1);
  // Only the order moved: a document that depends on content alone is left alone.
  hub.accept(library('films', '2', '9'));
  await c.advance(1000);
  assert.equal(films, 1);
});

test('a library being scanned is read again at a steady pace, not on every hint', async () => {
  const c = clock(), hub = new FreshnessHub({...c.env, contentEveryMs: 5000});
  let reads = 0;
  const home = hub.document({dependencies: [dependsOn.content()], revalidate: async () => { reads++; }});
  home.setOpen(true);
  // A lone change after a quiet spell is read as soon as the hints are gathered.
  hub.accept(library('films', '1'));
  await c.advance(1000);
  assert.equal(reads, 1);
  // A scan moves the library twice a second for ten seconds: one read per five seconds, not twenty.
  for (let i = 2; i <= 21; i++) { hub.accept(library('films', String(i))); await c.advance(500); }
  assert.equal(reads, 3, 'the hints inside one spacing are answered together');
  await c.advance(5000);
  assert.equal(reads, 4, 'what moved during the last spacing is still read once it ends');
  await c.advance(60_000);
  assert.equal(reads, 4, 'nothing moved after that');
});

test('hints that arrive together are answered by one read, and every library moves the any-library dependency', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let reads = 0;
  const home = hub.document({dependencies: titlesWithPersonalState(), revalidate: async () => { reads++; }});
  home.setOpen(true);
  hub.accept(library('films', '2')); hub.accept(library('shows', '5')); hub.accept(personal('films', '3'));
  await c.advance(1000);
  assert.equal(reads, 1);
  assert.equal(hub.version(dependsOn.content()), 2);
  assert.equal(hub.version(dependsOn.content('films')), 1);
});

test('a document that is not on screen remembers it is out of date and catches up when shown', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let reads = 0;
  const doc = hub.document({dependencies: [dependsOn.personal('films')], revalidate: async () => { reads++; }});
  hub.accept(personal('films', '2'));
  await c.advance(10_000);
  assert.equal(reads, 0, 'a covered screen reads nothing');
  doc.setOpen(true);
  await c.advance(1000);
  assert.equal(reads, 1);
  doc.setOpen(true);
  await c.advance(10_000);
  assert.equal(reads, 1, 'coming back with nothing new reads nothing');
});

test('nothing is read in the background, and what moved meanwhile is read once on return', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let reads = 0;
  const doc = hub.document({dependencies: [dependsOn.content('films')], revalidate: async () => { reads++; }});
  doc.setOpen(true);
  hub.setActive(false);
  hub.accept(library('films', '2')); hub.accept(library('films', '3'));
  await c.advance(120_000);
  assert.equal(reads, 0);
  hub.setActive(true);
  await c.advance(1000);
  assert.equal(reads, 1);
});

test('a playback position moving elsewhere is answered at a slower pace than a real change', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let reads = 0, progressOnly: boolean[] = [];
  const doc = hub.document({dependencies: titlesWithPersonalState('films'), revalidate: async context => { reads++; progressOnly.push(context.progressOnly); }});
  doc.setOpen(true);
  hub.accept(progress('films', '1', '2'));
  await c.advance(1000);
  assert.equal(reads, 0, 'a position hint waits longer than a content hint');
  await c.advance(3000);
  assert.equal(reads, 1);
  for (let i = 3; i < 9; i++) { hub.accept(progress('films', '1', String(i))); await c.advance(2000); }
  assert.equal(reads, 1, 'a stream of position hints does not become a stream of reads');
  await c.advance(15_000);
  assert.equal(reads, 2);
  // A watched tick is a real change and is not held back by the pace.
  hub.accept(personal('films', '2', '9'));
  await c.advance(1000);
  assert.equal(reads, 3);
  assert.deepEqual(progressOnly, [true, true, false]);
});

test('a failed quiet read keeps trying, a little later each time, and only a sustained failure is reported', async () => {
  const c = clock(), hub = new FreshnessHub({...c.env, backoffMs: [2000, 5000, 10_000], sustainedMs: 15_000});
  let attempts = 0, fail = true;
  const seen: string[] = [];
  hub.subscribeReachability(() => seen.push(hub.getReachability()));
  const doc = hub.document({dependencies: [dependsOn.content('films')], revalidate: async () => { attempts++; if (fail) throw Object.assign(new Error('down'), {status: 503}); }});
  doc.setOpen(true);
  hub.accept(library('films', '2'));
  await c.advance(500);
  assert.equal(attempts, 1);
  assert.equal(doc.getState().failures, 1);
  assert.equal(doc.getState().stale, true, 'the read is still owed');
  assert.equal(hub.getReachability(), 'reachable', 'one failure says nothing');
  await c.advance(2000);
  assert.equal(attempts, 2);
  await c.advance(5000);
  assert.equal(attempts, 3);
  assert.equal(hub.getReachability(), 'reachable');
  await c.advance(10_000);
  assert.equal(attempts, 4);
  assert.equal(hub.getReachability(), 'unreachable', 'failing for longer than the limit raises the quiet state');
  fail = false;
  await c.advance(10_000);
  assert.equal(attempts, 5);
  assert.equal(hub.getReachability(), 'reachable', 'the first success takes it down again');
  assert.deepEqual(seen, ['unreachable', 'reachable']);
  assert.equal(doc.getState().failures, 0);
  await c.advance(120_000);
  assert.equal(attempts, 5, 'a document that is current is left alone');
});

test('a refusal the server will repeat is an answer, not a failure to retry', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let attempts = 0;
  const doc = hub.document({dependencies: [dependsOn.content('films')], revalidate: async () => { attempts++; throw Object.assign(new Error('gone'), {status: 404}); }});
  doc.setOpen(true);
  hub.accept(library('films', '2'));
  await c.advance(120_000);
  assert.equal(attempts, 1);
  assert.equal(hub.getReachability(), 'reachable');
});

test('a read a screen keeps failing with an answer (a 405 it wrapped in its own error) never says the server cannot be reached', async () => {
  const c = clock(), hub = new FreshnessHub({...c.env, backoffMs: [2000, 5000, 10_000], sustainedMs: 15_000});
  let attempts = 0;
  // A screen whose read is not on this server yet, wrapping the refusal as older screens do; marked retryable, so it keeps trying.
  const doc = hub.document({dependencies: [dependsOn.content('films')], revalidate: async () => { attempts++;
    throw Object.assign(new Error('Could not load'), {retryable: true, cause: Object.assign(new Error('Method Not Allowed'), {status: 405})}); }});
  doc.setOpen(true);
  hub.accept(library('films', '2'));
  await c.advance(60_000);
  assert.ok(attempts > 3, 'still tried again later');
  assert.equal(hub.getReachability(), 'reachable');
});

test('an event feed the server refuses (a route it does not serve) is an answer; one that gets no answer is not', async () => {
  for (const [refusal, expected] of [[Object.assign(new Error('not here'), {status: 404}), 'reachable'], [new TypeError('Failed to fetch'), 'unreachable']] as const) {
    const c = clock(), hub = new FreshnessHub({...c.env, sustainedMs: 15_000});
    const listeners = new Set<() => void>();
    let status = {mode: 'poll' as const, connected: false, failures: 0, answered: undefined as boolean | undefined};
    const events = {getStatus: () => status, subscribeStatus: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); }, onAny: () => () => {}, onResync: () => () => {}};
    hub.attach(events as never);
    status = {...status, failures: 3, answered: !(refusal instanceof TypeError)};
    for (const fn of listeners) fn();
    await c.advance(30_000);
    assert.equal(hub.getReachability(), expected, String(refusal));
    hub.dispose();
  }
});

test('a read waits for a pause in input before it changes the screen', async () => {
  const c = clock(), hub = new FreshnessHub({...c.env, settleMs: 300, settleLimitMs: 5000, gatherMs: 100});
  let reads = 0;
  const doc = hub.document({dependencies: [dependsOn.content('films')], revalidate: async () => { reads++; }});
  doc.setOpen(true);
  hub.accept(library('films', '2'));
  // The person holds a direction key down: an input every 100 ms.
  for (let i = 0; i < 20; i++) { hub.touch(); await c.advance(100); }
  assert.equal(reads, 0);
  await c.advance(400);
  assert.equal(reads, 1);
  // Input that never stops does not hold a read for ever.
  hub.accept(library('films', '3'));
  for (let i = 0; i < 70; i++) { hub.touch(); await c.advance(100); }
  assert.equal(reads, 2);
});

test('the feed is the source: events move dependencies, a resync makes everything out of date, a lost feed is reported after a while', async () => {
  const c = clock(), hub = new FreshnessHub({...c.env, sustainedMs: 10_000});
  const events = new EventsClient({http: {send: async () => ({status: 200, headers: {}, body: {}})}});
  hub.attach(events);
  let reads = 0, other = 0;
  const doc = hub.document({dependencies: [dependsOn.libraries], revalidate: async () => { reads++; }});
  const inbox = hub.document({dependencies: [dependsOn.event('notification.changed')], revalidate: async () => { other++; }});
  doc.setOpen(true); inbox.setOpen(true);
  events.deliver({id: '1', type: 'libraries.changed', resource: {kind: 'catalogue', id: 'libraries'}, revision: '4', data: {directory: '4'}});
  await c.advance(1000);
  assert.deepEqual([reads, other], [1, 0]);
  events.deliver({id: '2', type: 'notification.changed', resource: {kind: 'inbox', id: 'inbox'}, revision: '8'});
  await c.advance(1000);
  assert.deepEqual([reads, other], [1, 1]);
  events.deliver({id: '3', type: 'stream.resync'});
  await c.advance(1000);
  assert.deepEqual([reads, other], [2, 2]);
  // A watcher that is not a document hears the same movement.
  let heard = 0;
  const off = hub.watch([dependsOn.settings('server')], () => heard++);
  events.deliver({id: '4', type: 'settings.changed', resource: {kind: 'settings', id: 'server'}, revision: '3'});
  events.deliver({id: '5', type: 'settings.changed', resource: {kind: 'settings', id: 'preferences'}, revision: '3'});
  assert.equal(heard, 1);
  off();
  hub.dispose();
});

test('History observations refresh history dependencies without moving personal membership', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let history = 0, personalReads = 0;
  const historyDoc = hub.document({dependencies: [dependsOn.progress(), dependsOn.personal()], revalidate: async () => { history++; }});
  const personalDoc = hub.document({dependencies: [dependsOn.personal()], revalidate: async () => { personalReads++; }});
  historyDoc.setOpen(true); personalDoc.setOpen(true);
  hub.accept({id: '1', type: 'progress.changed', resource: {kind: 'personal', id: 'history'}, revision: '5', data: {observation: '5'}});
  await c.advance(4000);
  assert.deepEqual([history, personalReads], [1, 0]);
  hub.accept({id: '2', type: 'personal.changed', resource: {kind: 'personal', id: 'history'}, revision: '6'});
  await c.advance(1000);
  assert.deepEqual([history, personalReads], [2, 1]);
  historyDoc.dispose(); personalDoc.dispose(); hub.dispose();
});

test('a list the server sends no hint for is read again when this device\'s clock says to look', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let recordings = 0, films = 0;
  const dvr = hub.document({dependencies: [dependsOn.clock('dvr'), dependsOn.event('notification.changed')], revalidate: async () => { recordings++; }});
  const other = hub.document({dependencies: [dependsOn.content('films')], revalidate: async () => { films++; }});
  dvr.setOpen(true); other.setOpen(true);
  hub.note(dependsOn.clock('dvr'));
  await c.advance(5_000);
  assert.equal(recordings, 1, 'read once, on the hub\'s usual terms');
  assert.equal(films, 0, 'nothing else is disturbed');
  // The one hint the server does send for it (a recording finished) reads it again too.
  hub.accept({id: 'n1', type: 'notification.changed', resource: {kind: 'inbox', id: 'inbox'}});
  await c.advance(5_000);
  assert.equal(recordings, 2);
  // A screen that is not open only remembers, and catches up once when shown again.
  dvr.setOpen(false);
  hub.note(dependsOn.clock('dvr')); hub.note(dependsOn.clock('dvr'));
  await c.advance(60_000);
  assert.equal(recordings, 2);
  dvr.setOpen(true);
  await c.advance(5_000);
  assert.equal(recordings, 3);
  hub.dispose();
});

test('a title page moves for a hint that names it or names nothing, not for another title', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let reads = 0, lists = 0;
  const page = hub.document({dependencies: titleWithPersonalState('shows', ['episode-1', 'show-1']), revalidate: async () => { reads++; }});
  const list = hub.document({dependencies: titlesWithPersonalState('shows'), revalidate: async () => { lists++; }});
  page.setOpen(true); list.setOpen(true);
  hub.accept({...personal('shows', '2'), data: {personal: '2', observation: '1', titles: ['episode-9', 'season-9', 'show-9']}});
  await c.advance(1000);
  assert.deepEqual([reads, lists], [0, 1], 'another show moved: the list reads, the page does not');
  hub.accept({...personal('shows', '3'), data: {personal: '3', observation: '1', titles: ['episode-2', 'season-1', 'show-1']}});
  await c.advance(1000);
  assert.deepEqual([reads, lists], [1, 2], 'an episode of this show moved: the show page reads');
  hub.accept(personal('shows', '4'));
  await c.advance(1000);
  assert.deepEqual([reads, lists], [2, 3], 'a hint that names nothing moves every title page of the library');
  hub.accept({...personal('films', '5'), data: {personal: '5', observation: '1'}});
  await c.advance(1000);
  assert.equal(reads, 2, 'another library does not move it');
});

test('a list of titles moves only for the titles it holds, unless its query reads personal state', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let held = ['show-1'], reads = 0, across = 0, played = 0;
  hub.document({dependencies: () => listedTitlesWithPersonalState('shows', held, false), revalidate: async () => { reads++; }}).setOpen(true);
  hub.document({dependencies: () => listedTitlesWithPersonalState(undefined, held, false), revalidate: async () => { across++; }}).setOpen(true);
  hub.document({dependencies: () => listedTitlesWithPersonalState('shows', held, readsPersonalState(['playState'])), revalidate: async () => { played++; }}).setOpen(true);
  hub.accept({...personal('shows', '2'), data: {personal: '2', observation: '1', titles: ['episode-9', 'season-9', 'show-9']}});
  await c.advance(1000);
  assert.deepEqual([reads, across, played], [0, 0, 1], 'a title not in the list moves only the list filtered by played state');
  held = ['show-1', 'show-9'];
  hub.accept({...personal('shows', '3'), data: {personal: '3', observation: '1', titles: ['episode-8', 'season-9', 'show-9']}});
  await c.advance(1000);
  assert.deepEqual([reads, across, played], [1, 1, 2], 'a title scrolled into view moves the lists');
  hub.accept({...personal('films', '4'), data: {personal: '4', observation: '1'}});
  await c.advance(1000);
  assert.deepEqual([reads, across, played], [1, 2, 2], 'a hint naming no title moves the list across libraries only for another library');
  assert.equal(readsPersonalState(['genre', 'title']), false);
  assert.equal(readsPersonalState(['genre', 'lastPlayedAt']), true);
});

test('a move of one list moves only the screens that depend on that list', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let guide = 0, downloads = 0;
  hub.document({dependencies: [dependsOn.list('guide'), dependsOn.list('myRecordings')], revalidate: async () => { guide++; }}).setOpen(true);
  hub.document({dependencies: [dependsOn.list('myDownloads')], revalidate: async () => { downloads++; }}).setOpen(true);
  hub.note(dependsOn.list('myRecordings'));
  await c.advance(1000);
  assert.deepEqual([guide, downloads], [1, 0]);
  hub.note(dependsOn.list('myDownloads'));
  await c.advance(1000);
  assert.deepEqual([guide, downloads], [1, 1]);
});

test('a playlist or collection edited anywhere moves the screens built from the profile\'s lists', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let saved = 0, films = 0;
  hub.document({dependencies: [dependsOn.lists], revalidate: async () => { saved++; }}).setOpen(true);
  hub.document({dependencies: titlesWithPersonalState('films'), revalidate: async () => { films++; }}).setOpen(true);
  for (const event of serverEventsFrom({id: '9', event: 'change', data: JSON.stringify({topic: 'list', op: 'updated', id: 'pls_1'})})) hub.accept(event);
  await c.advance(1000);
  assert.deepEqual([saved, films], [1, 0]);
  hub.dispose();
});

test('a title played on another device moves its own page, a grid holding it and a grid of shows, not another title\'s page', async () => {
  const c = clock(), hub = new FreshnessHub(c.env), reads = {own: 0, other: 0, films: 0, shows: 0, otherLibrary: 0};
  const open = (name: keyof typeof reads, dependencies: readonly string[]) => hub.document({dependencies, revalidate: async () => { reads[name]++; }}).setOpen(true);
  open('own', titleWithPersonalState('lib', ['itm_ep', 'itm_show', 'itm_season']));
  open('other', titleWithPersonalState('lib', ['itm_film']));
  open('films', listedTitlesWithPersonalState('lib', titleIdsOf([{id: 'itm_film', kind: 'movie'}]), false));
  open('shows', listedTitlesWithPersonalState('lib', titleIdsOf([{id: 'itm_show', kind: 'show'}]), false));
  open('otherLibrary', listedTitlesWithPersonalState('lib_2', titleIdsOf([{id: 'itm_show_2', kind: 'show'}]), false));
  for (let i = 0; i < 60; i++) {
    for (const event of serverEventsFrom({id: String(i), event: 'change', data: JSON.stringify({topic: 'state', op: 'updated', id: 'itm_ep', libraryId: 'lib'})})) hub.accept(event);
    await c.advance(10_000);
  }
  assert.equal(reads.other, 0); assert.equal(reads.films, 0); assert.equal(reads.otherLibrary, 0);
  assert.ok(reads.own > 0); assert.ok(reads.shows > 0, 'an episode\'s hint does not name its show, and the show\'s card counts it');
  hub.dispose();
});

test('several moves noted together ask each document for its dependencies once and read it once', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let asked = 0, reads = 0, heard = 0;
  hub.document({dependencies: () => { asked++; return titleWithPersonalState('films', ['t1', 't150']); }, revalidate: async () => { reads++; }}).setOpen(true);
  hub.watch(['personal:title:t3', 'personal:title:t4'], () => { heard++; });
  hub.noteAll(Array.from({length: 200}, (_, i) => `personal:title:t${i}`));
  assert.deepEqual([asked, heard], [1, 1]);
  await c.advance(1000);
  assert.equal(reads, 1);
  hub.noteAll([]);
  assert.equal(asked, 1);
  hub.dispose();
});

test('hints about titles nothing here shows do not fill the history or put anything out of date', async () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let reads = 0;
  hub.document({dependencies: titleWithPersonalState('films', ['mine']), revalidate: async () => { reads++; }}).setOpen(true);
  const before = hub.version('personal:title:unheld');
  for (let i = 0; i < 5000; i++) for (const event of serverEventsFrom({id: String(i), event: 'change', data: JSON.stringify({topic: 'state', op: 'updated', id: `itm_${i}`, libraryId: 'films'})})) hub.accept(event);
  await c.advance(1000);
  assert.equal(reads, 0);
  assert.ok(hub.version('personal:title:unheld') > before, 'a name with no entry of its own never looks unmoved');
  hub.dispose();
});

test('a full history is trimmed once, not again on every new name', () => {
  const c = clock(), hub = new FreshnessHub(c.env);
  let heard = 0;
  hub.watch(['unrelated'], () => { heard++; });
  for (let i = 0; i < 2049 + 500; i++) hub.note(`transient:${i}`);
  assert.equal(heard, 1);
  hub.dispose();
});

test('an event is an answer: it takes the unreachable state down although the connection status never changed', async () => {
  const c = clock(), hub = new FreshnessHub(c.env), listeners = new Set<() => void>();
  let any: ((event: never) => void) | undefined;
  let status = {mode: 'stream', connected: true, cursor: '', failures: 0};
  hub.attach({getStatus: () => status, subscribeStatus: (l: () => void) => { listeners.add(l); return () => listeners.delete(l); },
    onAny: (l: (event: never) => void) => { any = l; return () => {}; }, onResync: () => () => {}} as never);
  status = {...status, connected: false, failures: 1}; for (const l of listeners) l();
  await c.advance(20_000);
  assert.equal(hub.getReachability(), 'unreachable');
  any!({id: '1', type: 'notification.changed'} as never);
  assert.equal(hub.getReachability(), 'reachable');
  hub.dispose();
});
