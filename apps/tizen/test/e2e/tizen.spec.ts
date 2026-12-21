/**
 * The Samsung app end to end, by a Samsung remote's keys only: start (keys registered with the
 * set, its facts read), sign-in, Home, the rail, a row's end, a show's details with its cast and
 * crew, playing a film, and Samsung's Back (10009) from the player all the way out of the app,
 * which closes through Tizen. The page has the set's `tizen` and `webapis` but no AVPlay, so
 * titles play through the core's hls.js and `<video>` (the Tizen player's own `<video>` stand-in is
 * played too). Every step fails on any page or console error, except requests to other addresses,
 * which are refused so that nothing leaves this machine.
 */
import {expect, test, type BrowserContext, type CDPSession, type Page} from '@playwright/test';
import {focus, KEY, press, pressCode, pressSamsung, ringShown, screenshot} from './remote';
import {installTizenSet, SET, setCalls} from './tizen-set';

const origin = process.env.TIZEN_ORIGIN ?? '';
const username = process.env.TIZEN_USERNAME ?? '';
const password = process.env.TIZEN_PASSWORD ?? '';

const HOME_CARD = /^home\.row\./;
const CONTINUE_CARD = /^home\.row\."continue"\./;
const RAIL = /^rail\./;
const REGISTERED = ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaFastForward', 'MediaRewind', 'MediaTrackNext', 'MediaTrackPrevious',
  'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'ChannelUp', 'ChannelDown', 'Info', 'Tools'];

let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
const problems: string[] = [];
const refused = new Set<string>();
const playlists: string[] = [];

test.describe.configure({mode: 'serial'});

test.beforeAll(async ({browser}) => {
  expect(origin, 'the global setup gives the address').not.toBe('');
  context = await browser.newContext({viewport: {width: 1920, height: 1080}});
  await installTizenSet(context);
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
  page.on('request', request => { if (/\.m3u8(\?|$)/.test(request.url())) playlists.push(request.url()); });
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

test('starts on sign-in: keys registered with the set, its facts read, a visible focus ring', async () => {
  await page.goto(origin + '/?debugplayer');
  await expect.poll(async () => (await focus(page)).id, {timeout: 30_000}).toMatch(/^portico\.focus\.tv\.auth\./);
  await expect.poll(() => ringShown(page)).toBe(true);
  const calls = await setCalls(page);
  expect(calls.filter(call => call[0] === 'registerKeyBatch')).toEqual([['registerKeyBatch', REGISTERED]]);
  expect(calls.some(call => call[0] === 'registerKey'), 'the batch was accepted').toBe(false);
  const info = await page.evaluate(() => (globalThis as unknown as {porticoPlayer: {device(): unknown}}).porticoPlayer.device());
  expect(info).toMatchObject({model: SET.model, osVersion: '6.5', memoryBytes: SET.memory, display: {width: 3840, height: 2160, hdr: {hdr10: true, hlg: true, dolbyVision: false}}});
  await screenshot(page, 'tizen-01-sign-in');
});

test('signs in to a local server with the remote and the on-screen keyboard', async () => {
  const typing = (focused: {tag: string}) => focused.tag === 'INPUT';
  await press(page, 'ArrowRight', /\.code\.local$/);
  await press(page, 'Enter', focused => focused.tag === 'BUTTON' && focused.id === '');
  await press(page, 'Enter', typing);
  await page.keyboard.type(origin);
  // The set's keyboard closes with its own Done key; the address stays typed.
  await pressSamsung(page, cdp, KEY.imeDone, focused => focused.tag === 'BUTTON' && focused.text.includes(origin));
  await press(page, 'ArrowDown', /accounts-entry\./);
  await press(page, 'Enter', /\.auth\.local\.code\.credentials$/);
  await press(page, 'Enter', /\.credentials\.username$/);
  await press(page, 'Enter', typing);
  await page.keyboard.type(username);
  await press(page, 'Enter', /\.credentials\.password$/);
  await press(page, 'Enter', typing);
  await page.keyboard.type(password);
  await press(page, 'Enter', /\.credentials\.submit$/);
  await screenshot(page, 'tizen-02-sign-in-filled');
  // Home opens on Continue Watching's first card: the film the setup part-watched last.
  await press(page, 'Enter', CONTINUE_CARD);
  await expect.poll(() => ringShown(page)).toBe(true);
});

test('Home shows the rail, the hero and the shelves', async () => {
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).toContain('Continue Watching');
  expect(text).toContain('Recently Added');
  expect(text).toContain('Portico Test Pattern');
  const rail = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid]'))
    .map(element => decodeURIComponent(element.getAttribute('data-testid') ?? '')).filter(id => /\.rail\.(home|search|settings)$/.test(id)).length);
  expect(rail).toBe(3);
  await screenshot(page, 'tizen-03-home');
});

test('the D-pad moves along a row, stops at its end, and moves between rows', async () => {
  const first = await focus(page);
  const second = await press(page, 'ArrowRight', focused => focused.id !== first.id && CONTINUE_CARD.test(focused.id));
  let last = second;
  for (let step = 0; step < 30; step++) {
    const next = await press(page, 'ArrowRight');
    if (next.id === last.id) break;
    last = next;
  }
  expect(CONTINUE_CARD.test(last.id), 'the row end keeps focus in the row').toBe(true);
  expect((await press(page, 'ArrowRight')).id, 'Right at the end of a row stays put').toBe(last.id);
  await screenshot(page, 'tizen-04-row-end');
  const below = await press(page, 'ArrowDown', focused => HOME_CARD.test(focused.id) && !CONTINUE_CARD.test(focused.id));
  await press(page, 'ArrowUp', CONTINUE_CARD);
  expect(below.id).not.toBe(last.id);
  for (let step = 0; step < 30 && (await focus(page)).id !== first.id; step++) await press(page, 'ArrowLeft');
  expect((await focus(page)).id).toBe(first.id);
});

test('Left opens the rail and Right goes back to the same card', async () => {
  const card = await focus(page);
  await press(page, 'ArrowLeft', /\.?rail\.home$/);
  await expect.poll(() => ringShown(page)).toBe(true);
  await screenshot(page, 'tizen-05-rail');
  expect((await press(page, 'ArrowRight', HOME_CARD)).id).toBe(card.id);
});

test('a show\'s details: hero, seasons, episodes, cast and crew, and Samsung\'s Back to Home', async () => {
  await press(page, 'ArrowLeft', /rail\.home$/);
  let shows = await focus(page);
  for (let step = 0; step < 8 && !shows.text.startsWith('Shows'); step++) shows = await press(page, 'ArrowDown');
  expect(shows.text).toMatch(/^Shows/);
  await press(page, 'Enter', /^library\./);
  await page.waitForTimeout(800);
  await press(page, 'Enter', /^watch-title-play$/);
  await screenshot(page, 'tizen-06-details');
  const details = await page.evaluate(() => document.body.innerText);
  expect(details).toMatch(/Season 1/);
  expect(details).toMatch(/My List/);

  await press(page, 'ArrowDown', /^tv-season-/);
  await press(page, 'ArrowRight', /tv-episodes\./);
  await screenshot(page, 'tizen-07-episodes');
  await press(page, 'ArrowLeft', /^tv-season-/);
  let reached = await focus(page);
  for (let step = 0; step < 30 && !/tv-cast\./.test(reached.id); step++) reached = await press(page, 'ArrowDown');
  expect(reached.id, 'Down reaches Cast & crew').toMatch(/tv-cast\./);
  expect(await page.evaluate(() => document.body.innerText)).toContain('Cast & crew');
  await screenshot(page, 'tizen-08-cast');

  await pressSamsung(page, cdp, KEY.back, /^library\./);
  for (let step = 0; step < 4 && !HOME_CARD.test((await focus(page)).id); step++) await pressSamsung(page, cdp, KEY.back);
  expect((await focus(page)).id).toMatch(CONTINUE_CARD);
});

test('plays a film through the core\'s <video>, and the Tizen <video> player plays its stream too', async () => {
  await press(page, 'Enter', focused => /^watch-|^playback-/.test(focused.id));
  await expect.poll(() => page.evaluate(() => {
    const video = document.querySelector('video');
    return !!video && !video.paused && video.currentTime > 1;
  }), {timeout: 30_000, message: 'the film plays'}).toBe(true);
  await screenshot(page, 'tizen-09-playing');

  // Without AVPlay the Tizen player is its `<video>` stand-in over the core's hls.js reader.
  expect(playlists.length, 'the film is an HLS stream').toBeGreaterThan(0);
  const played = await page.evaluate(async url => {
    type Player = {engine: string; open(url: string, options?: object): Promise<void>; play(): void; currentTimeMs(): number; state(): string; close(): void};
    const tools = (globalThis as unknown as {porticoPlayer: {create(options: object): Promise<Player>}}).porticoPlayer;
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:180px;opacity:0;pointer-events:none';
    document.body.appendChild(box);
    const player = await tools.create({container: box});
    await player.open(url, {startMs: 2_000});
    const video = box.querySelector('video')!;
    video.muted = true;
    player.play();
    const start = performance.now();
    while (player.currentTimeMs() < 3_500 && performance.now() - start < 15_000) await new Promise(resolve => setTimeout(resolve, 100));
    const result = {engine: player.engine, state: player.state(), ms: player.currentTimeMs()};
    player.close();
    box.remove();
    return result;
  }, playlists[0]!);
  expect(played.engine).toBe('video');
  expect(played.state).toBe('playing');
  expect(played.ms).toBeGreaterThanOrEqual(3_500);

  await press(page, 'ArrowDown');
  await screenshot(page, 'tizen-10-controls');
});

test('Samsung\'s Back hides the controls, leaves the player, opens the rail, and closes the app through Tizen', async () => {
  const hidden = await pressSamsung(page, cdp, KEY.back, focused => focused.id === 'watch-picture');
  expect(hidden.id).toBe('watch-picture');
  await screenshot(page, 'tizen-11-controls-hidden');
  await pressSamsung(page, cdp, KEY.back, CONTINUE_CARD);
  expect(await page.evaluate(() => document.body.innerText)).toMatch(/\d+ s left|\d+ min left/);
  await screenshot(page, 'tizen-12-back-home');

  await pressSamsung(page, cdp, KEY.back, /rail\.home$/);
  expect((await setCalls(page)).filter(call => call[0] === 'exit')).toEqual([]);
  await screenshot(page, 'tizen-13-rail-before-exit');
  await pressCode(cdp, KEY.back);
  await expect.poll(async () => (await setCalls(page)).filter(call => call[0] === 'exit').length, {message: 'the app asked Tizen to close'}).toBe(1);
  expect(RAIL.test((await focus(page)).id)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.dataset.tvExitRequests ?? '0'), 'Tizen closed the app, not the desktop fallback').toBe('0');
});
