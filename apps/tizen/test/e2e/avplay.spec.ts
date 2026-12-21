/**
 * The Tizen player on a set with AVPlay: the packaged app, with `webapis.avplay` stood in for by a
 * small AVPlay that keeps Samsung's states and refuses a call made in the wrong one
 * (`tizen-set.ts`). Through the debugging build's hook (`globalThis.porticoPlayer`), a title is
 * opened, played, sought, switched to other tracks, trick-played and shown with subtitles; the app
 * is hidden and shown again, as the set does when another app comes in front, once slowly and once
 * in quick succession; and Samsung's Exit key closes AVPlay and the app. Each step checks the AVPlay
 * calls the app made, in order. AVPlay draws nothing here, so the screenshots show the page over
 * where the picture would be.
 *
 * The core's own Watch screen still plays through hls.js and `<video>` (README, "AVPlay"); these
 * steps hold the Samsung player to AVPlay's contract until the core can use it.
 */
import {expect, test, type BrowserContext, type CDPSession, type Page} from '@playwright/test';
import {focus, KEY, pressCode, screenshot} from './remote';
import {installTizenSet, setCalls, setVisible, type Call} from './tizen-set';

const origin = process.env.TIZEN_ORIGIN ?? '';
/** AVPlay plays a file itself, so nothing fetches it here. */
const title = () => `${origin}/direct/sample.mkv`;

const AVPLAY_CALLS = new Set(['open', 'close', 'setListener', 'setDisplayMethod', 'setDisplayRect', 'setStreamingProperty', 'prepareAsync', 'play', 'pause',
  'stop', 'seekTo', 'setSpeed', 'setSelectTrack', 'setSilentSubtitle', 'suspend', 'restore']);

let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
const problems: string[] = [];
const refused = new Set<string>();
/** How many AVPlay calls earlier steps have checked. */
let checked = 0;

type Player = {
  engine: string;
  open(url: string, options?: object): Promise<void>;
  play(): void;
  pause(): void;
  seekTo(ms: number): Promise<boolean>;
  setSpeed(speed: number): void;
  selectTrack(kind: 'audio' | 'text', index: number): void;
  currentTimeMs(): number;
  durationMs(): number;
  tracks(): unknown[];
  state(): string;
  subscribe(listener: (event: {type: string}) => void): () => void;
};
type Tools = {create(options?: object): Promise<Player>; active(): Player | undefined; subtitles(player: Player, element: HTMLElement): () => void};
type Session = {player: Player; events: {type: string}[]};

/** The AVPlay calls since the last step, and every refused call so far. */
async function avplayCalls(): Promise<{calls: Call[]; refusedCalls: Call[]}> {
  const all = await setCalls(page);
  const avplay = all.filter(call => AVPLAY_CALLS.has(call[0]));
  return {calls: avplay.slice(checked), refusedCalls: all.filter(call => call[0].endsWith(':refused'))};
}

async function expectCalls(expected: Call[]): Promise<void> {
  await expect.poll(async () => (await avplayCalls()).calls, {message: 'the AVPlay calls, in order'}).toEqual(expected);
  expect((await avplayCalls()).refusedCalls, 'AVPlay refused nothing').toEqual([]);
  checked += expected.length;
}

const playerState = () => page.evaluate(() => (window as unknown as {__avplayTest: Session}).__avplayTest.player.state());

/** Samsung's `<object type="application/avplayer">` in the page: how many, and where the first is. */
const surface = () => page.evaluate(() => {
  const found = Array.from(document.querySelectorAll('object[type="application/avplayer"]')) as HTMLElement[];
  const style = found[0] ? getComputedStyle(found[0]) : undefined;
  return {count: found.length, ...(style ? {first: document.body.firstElementChild === found[0], pointerEvents: style.pointerEvents, left: style.left, top: style.top, width: style.width, height: style.height} : {})};
});

test.describe.configure({mode: 'serial'});

test.beforeAll(async ({browser}) => {
  expect(origin, 'the global setup gives the address').not.toBe('');
  context = await browser.newContext({viewport: {width: 1920, height: 1080}});
  await installTizenSet(context, {avplay: true});
  await context.route(url => url.protocol !== 'data:' && url.origin !== origin, route => {
    refused.add(route.request().url());
    return route.abort('blockedbyclient');
  });
  page = await context.newPage();
  cdp = await context.newCDPSession(page);
  page.on('pageerror', error => problems.push(`page error: ${error.message}`));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const at = message.location().url;
    if (at && refused.has(at)) return;
    if ([...refused].some(url => message.text().includes(url))) return;
    problems.push(`console error: ${message.text()}`);
  });
  page.on('response', answer => {
    if (answer.status() >= 400) problems.push(`HTTP ${answer.status()} ${answer.url()}`);
  });
});

test.afterAll(async () => {
  await context?.close();
});

test.afterEach(() => {
  expect(problems, 'page and console errors').toEqual([]);
});

test('opens a title in AVPlay in Samsung\'s order: listener and picture area while idle, then prepare, seek and play', async () => {
  await page.goto(origin + '/');
  await expect.poll(async () => (await focus(page)).id, {timeout: 30_000}).toMatch(/^portico\.focus\.tv\.auth\./);
  const opened = await page.evaluate(async url => {
    const tools = (globalThis as unknown as {porticoPlayer: Tools}).porticoPlayer;
    const player = await tools.create();
    const session: Session = {player, events: []};
    (window as unknown as {__avplayTest: Session}).__avplayTest = session;
    player.subscribe(event => session.events.push(event));
    // The picture in the lower-right quarter of the page.
    await player.open(url, {startMs: 4_000, rect: {x: 960, y: 540, width: 960, height: 540}});
    const ready = {engine: player.engine, state: player.state(), ms: player.currentTimeMs(), durationMs: player.durationMs(), active: tools.active() === player};
    player.play();
    return ready;
  }, title());
  expect(opened).toEqual({engine: 'avplay', state: 'ready', ms: 4_000, durationMs: 60_000, active: true});
  // The hole in the page AVPlay's picture shows through, beneath everything and out of focus's way.
  expect(await surface()).toEqual({count: 1, first: true, pointerEvents: 'none', left: '960px', top: '540px', width: '960px', height: '540px'});
  await expectCalls([
    ['open', title()],
    ['setListener', 'IDLE'],
    ['setDisplayMethod', 'PLAYER_DISPLAY_MODE_LETTER_BOX'],
    // Samsung's display area is always 1920×1080, whatever the page's size.
    ['setDisplayRect', 960, 540, 960, 540],
    ['prepareAsync'],
    ['seekTo', 4_000],
    ['play'],
  ]);
  await expect.poll(playerState).toBe('playing');
  await expect.poll(() => page.evaluate(() => (window as unknown as {__avplayTest: Session}).__avplayTest.player.currentTimeMs()), {message: 'the set reports the time'})
    .toBeGreaterThan(4_000);
});

test('seeks, switches audio and subtitle tracks, trick-plays and shows the set\'s subtitles', async () => {
  const result = await page.evaluate(async () => {
    const {player} = (window as unknown as {__avplayTest: Session}).__avplayTest;
    const tools = (globalThis as unknown as {porticoPlayer: Tools}).porticoPlayer;
    const before = player.tracks();
    const landed = await player.seekTo(20_000);
    player.selectTrack('audio', 2);
    player.selectTrack('text', 3);
    player.setSpeed(2);
    player.setSpeed(1);
    const line = document.createElement('div');
    line.dataset.testid = 'tizen-subtitles';
    line.style.cssText = 'position:fixed;left:0;right:0;bottom:96px;text-align:center;font:600 44px sans-serif;color:#fff;text-shadow:0 2px 6px #000;pointer-events:none';
    document.body.appendChild(line);
    tools.subtitles(player, line);
    return {before, landed};
  });
  expect(result.landed).toBe(true);
  expect(result.before).toEqual([
    {kind: 'video', index: 0, codec: 'h264', width: 1280, height: 720, selected: false},
    {kind: 'audio', index: 1, language: 'eng', codec: 'aac', channels: 2, selected: true},
    {kind: 'audio', index: 2, language: 'fra', codec: 'ac3', channels: 6, selected: false},
    {kind: 'text', index: 3, language: 'eng', codec: 'srt', selected: false},
  ]);
  await expectCalls([
    ['seekTo', 20_000],
    ['setSelectTrack', 'AUDIO', 2],
    ['setSelectTrack', 'TEXT', 3],
    ['setSilentSubtitle', false],
    ['setSpeed', 2],
    ['setSpeed', 1],
  ]);
  await expect.poll(() => page.evaluate(() => (window as unknown as {__avplayTest: Session}).__avplayTest.player.currentTimeMs())).toBeGreaterThanOrEqual(20_000);

  await page.evaluate(() => (window as unknown as {webapis: {avplay: {testSubtitle(text: string, ms: number): void}}}).webapis.avplay.testSubtitle('Where the picture would be.', 4_000));
  await expect(page.getByTestId('tizen-subtitles')).toHaveText('Where the picture would be.');
  await screenshot(page, 'tizen-avplay-01-subtitle');
  const events = await page.evaluate(() => (window as unknown as {__avplayTest: Session}).__avplayTest.events.filter(event => event.type !== 'time'));
  expect(events).toEqual([
    {type: 'state', state: 'opening'},
    {type: 'state', state: 'ready'},
    {type: 'state', state: 'playing'},
    // The seek clears whatever line was on screen.
    {type: 'subtitle', text: '', durationMs: 0},
    {type: 'subtitle', text: 'Where the picture would be.', durationMs: 4_000},
  ]);
});

test('hiding the app suspends AVPlay; showing it restores at the same place, still playing', async () => {
  await setVisible(page, false);
  await expect.poll(playerState).toBe('suspended');
  const kept = await page.evaluate(() => (window as unknown as {__avplayTest: Session}).__avplayTest.player.currentTimeMs());
  expect(kept).toBeGreaterThanOrEqual(20_000);
  await expectCalls([['suspend']]);

  await setVisible(page, true);
  await expect.poll(playerState).toBe('playing');
  // Samsung's restore reopens the media at the kept place and resumes as it was (bPrepare false).
  await expectCalls([['restore', title(), kept, false], ['setDisplayRect', 960, 540, 960, 540]]);
  await expect.poll(() => page.evaluate(() => (window as unknown as {__avplayTest: Session}).__avplayTest.player.currentTimeMs())).toBeGreaterThan(kept);
});

test('hidden, shown and hidden again in quick succession: AVPlay stays suspended until shown for good', async () => {
  await page.evaluate(() => {
    const flip = (shown: boolean) => {
      Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => (shown ? 'visible' : 'hidden')});
      Object.defineProperty(document, 'hidden', {configurable: true, get: () => !shown});
      document.dispatchEvent(new Event('visibilitychange'));
    };
    flip(false);
    flip(true);
    flip(false);
  });
  await page.waitForTimeout(500);
  expect(await playerState()).toBe('suspended');
  await expectCalls([['suspend']]);

  await setVisible(page, true);
  await expect.poll(playerState).toBe('playing');
  await expectCalls([['restore', title(), expect.any(Number), false], ['setDisplayRect', 960, 540, 960, 540]]);
});

test('Samsung\'s Exit key lets AVPlay go and closes the app through Tizen', async () => {
  await screenshot(page, 'tizen-avplay-02-before-exit');
  await pressCode(cdp, KEY.exit);
  await expect.poll(async () => (await setCalls(page)).filter(call => call[0] === 'exit').length, {message: 'the app asked Tizen to close'}).toBe(1);
  await expectCalls([['stop'], ['close']]);
  const closedFirst = await page.evaluate(() => {
    const calls = (window as unknown as {__tizenSet: {calls: [string][]}}).__tizenSet.calls.map(call => call[0]);
    return calls.lastIndexOf('close') < calls.lastIndexOf('exit');
  });
  expect(closedFirst, 'AVPlay is closed before the app').toBe(true);
  expect(await playerState()).toBe('closed');
  expect(await page.evaluate(() => (globalThis as unknown as {porticoPlayer: Tools}).porticoPlayer.active() === undefined)).toBe(true);
  expect((await surface()).count, 'the hole in the page goes with the session').toBe(0);
  expect(await page.evaluate(() => document.documentElement.dataset.tvExitRequests ?? '0'), 'Tizen closed the app, not the desktop fallback').toBe('0');
});
