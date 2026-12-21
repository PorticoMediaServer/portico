/**
 * Portico on an LG webOS set, end to end: the production build with a webOS 6 set's page globals,
 * driven by LG's remote codes and the Magic Remote's pointer. Sign-in, the set's own facts reaching
 * the server, Home, the rail and a row's end, the pointer and the arrows together, a show's details
 * with its cast, then a film: details, playing, its controls, and LG's Back (461) unwinding the
 * player, the details, Home and the rail until the app asks webOS to leave (`platformBack()`).
 *
 * The steps run in order on one page, as a viewer would. A step fails on any page error, console
 * error or failed request, except requests to other addresses, which the test refuses so that
 * nothing leaves this machine.
 */
import {expect, test, type BrowserContext, type CDPSession, type Page} from '@playwright/test';
import {focus, press, pressCode, screenshot, type Focus} from './remote';
import {installWebOsMock, MOCK_SET, WEBOS_6_USER_AGENT} from './webos-mock';
import {CLOSED_ATTRIBUTE, GUIDE_ATTRIBUTE} from '../../../tv-web/src/focus/engine';

const origin = process.env.WEBOS_ORIGIN ?? '';
const username = process.env.WEBOS_USERNAME ?? '';
const password = process.env.WEBOS_PASSWORD ?? '';

const LG_BACK = 461;
const CURSOR_SHOWN = 1536;
const CURSOR_HIDDEN = 1537;
const HOME_CARD = /^home\.row\./;
const CONTINUE_CARD = /^home\.row\."continue"\./;
const RECENT_CARD = /^home\.row\."recently_added"\./;

let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
const problems: string[] = [];
const refused = new Set<string>();
const capabilityUploads: string[] = [];
/** The bodies of title state writes (`PUT /v1/items/{id}/state`): My List, progress. */
const stateWrites: string[] = [];
/** The device each sign-in request describes (`POST /v1/auth/...`). */
const signInDevices: unknown[] = [];

/** What the app has asked of webOS, in order (`webos-mock.ts`). */
const webosCalls = (): Promise<string[]> => page.evaluate(() => [...(window as unknown as {__webosCalls: string[]}).__webosCalls]);
const exits = async (): Promise<number> => (await webosCalls()).filter(call => call === 'platformBack').length;
const pointer = (): Promise<string | undefined> => page.evaluate(() => document.documentElement.dataset.webosPointer);
const showCursor = (visibility: boolean) => page.evaluate(shown => document.dispatchEvent(new CustomEvent('cursorStateChange', {detail: {visibility: shown}})), visibility);

test.describe.configure({mode: 'serial'});

test.beforeAll(async ({browser}) => {
  expect(origin, 'the global setup gives the address').not.toBe('');
  context = await browser.newContext({viewport: {width: 1920, height: 1080}, userAgent: WEBOS_6_USER_AGENT});
  await context.route(url => url.protocol !== 'data:' && url.origin !== origin, route => {
    refused.add(route.request().url());
    return route.abort('blockedbyclient');
  });
  await context.addInitScript(installWebOsMock, MOCK_SET);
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
  page.on('request', request => {
    const route = new URL(request.url()).pathname;
    if (request.method() === 'POST' && route.startsWith('/v1/auth/')) {
      const body = JSON.parse(request.postData() || '{}') as {device?: unknown};
      if (body.device) signInDevices.push(body.device);
    }
    if (request.method() !== 'PUT') return;
    if (route === '/v1/devices/current/capabilities') capabilityUploads.push(request.postData() ?? '');
    if (/^\/v1\/items\/[^/]+\/state$/.test(route)) stateWrites.push(request.postData() ?? '{}');
  });
});

test.afterAll(async () => {
  await context?.close();
});

test.afterEach(() => {
  expect(problems, 'page and console errors').toEqual([]);
});

test('opens on sign-in, and reads the set through webOS\'s own services', async () => {
  await page.goto(origin + '/');
  await expect.poll(async () => (await focus(page)).id, {timeout: 30_000}).toMatch(/^portico\.focus\.tv\.auth\./);
  await expect.poll(webosCalls).toContainEqual(expect.stringContaining('luna://com.webos.service.config/getConfigs'));
  expect(await pointer(), 'the Magic Remote starts in 5-way mode').toBe('off');
  // The page drew under the hidden cursor before it ever moved: Chromium reports what is beneath it.
  // That must not switch to pointer mode, or OK (Enter, which signs in next) would be held back.
  await page.evaluate(() => document.elementFromPoint(960, 540)?.dispatchEvent(new MouseEvent('mouseover', {bubbles: true, clientX: 960, clientY: 540})));
  expect(await pointer(), 'a hover never shows the cursor').toBe('off');
  await screenshot(page, 'webos-01-sign-in');
});

test('the pointer passes through open focus guides to what they hold, and never into a closed one', async () => {
  const reach = await page.evaluate(({guide, closed}) => {
    const fixture = document.createElement('div');
    // `held-off` stands for a view's own pointerEvents="none", which react-native-web writes as an !important rule.
    fixture.innerHTML = `<style>.held-off{pointer-events:none!important}</style>
      <div ${guide} id="open"><div id="open-child"><span id="open-grandchild"></span></div><div class="held-off" id="held-off"></div></div>
      <div ${guide} ${closed} id="closed"><div id="closed-child"><span id="closed-grandchild"></span></div>
        <div ${guide} id="nested"><div id="nested-child"></div></div></div>`;
    document.body.append(fixture);
    const ids = ['open', 'open-child', 'open-grandchild', 'held-off', 'closed', 'closed-child', 'closed-grandchild', 'nested', 'nested-child'];
    const styles = Object.fromEntries(ids.map(id => [id, getComputedStyle(document.getElementById(id)!).pointerEvents]));
    fixture.remove();
    return styles;
  }, {guide: GUIDE_ATTRIBUTE, closed: CLOSED_ATTRIBUTE});
  expect(reach).toEqual({
    open: 'none', 'open-child': 'auto', 'open-grandchild': 'auto', 'held-off': 'none',
    closed: 'none', 'closed-child': 'none', 'closed-grandchild': 'none', nested: 'none', 'nested-child': 'none',
  });
});

test('signs in to a local server with the remote', async () => {
  const typing = (focused: Focus) => focused.tag === 'INPUT';
  await press(page, 'ArrowRight', /\.code\.local$/);
  await press(page, 'Enter', focused => focused.tag === 'BUTTON' && focused.id === '');
  await press(page, 'Enter', typing);
  await page.keyboard.type(origin);
  await press(page, 'Enter', focused => focused.tag === 'BUTTON' && focused.text.includes(origin));
  await press(page, 'ArrowDown', /accounts-entry\./);
  await press(page, 'Enter', /\.auth\.local\.code\.credentials$/);
  await press(page, 'Enter', /\.credentials\.username$/);
  await press(page, 'Enter', typing);
  await page.keyboard.type(username);
  await press(page, 'Enter', /\.credentials\.password$/);
  await press(page, 'Enter', typing);
  await page.keyboard.type(password);
  await press(page, 'Enter', /\.credentials\.submit$/);
  await screenshot(page, 'webos-02-sign-in-filled');
  await press(page, 'Enter', CONTINUE_CARD);
  // The server records this device as an LG TV, under webOS's platform word.
  expect(signInDevices.length, 'sign-in described the device').toBeGreaterThan(0);
  for (const device of signInDevices) expect(device).toMatchObject({platform: 'webos'});
});

test('the server is told what this LG set plays: LG\'s family, the model, the 4K panel and its HDR', async () => {
  await expect.poll(() => capabilityUploads.length, {timeout: 30_000}).toBeGreaterThan(0);
  const document = JSON.parse(capabilityUploads.at(-1)!) as {client: Record<string, string>; display: {width: number; height: number; dynamicRanges: string[]}};
  expect(document.client).toMatchObject({family: 'webos', platform: 'webos', os: 'webos', form: 'tv', model: MOCK_SET.modelName, osVersion: MOCK_SET.platformVersion});
  expect(document.display).toMatchObject({width: 3840, height: 2160});
  expect(document.display.dynamicRanges).toEqual(expect.arrayContaining(['sdr', 'hdr10', 'hlg', 'dolby_vision']));
});

test('Home: the rail opens on Left and Right returns to the same card', async () => {
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).toContain('Continue Watching');
  expect(text).toContain('Portico Test Pattern');
  await screenshot(page, 'webos-03-home');
  const card = await focus(page);
  await press(page, 'ArrowLeft', /rail\.home$/);
  await screenshot(page, 'webos-04-rail');
  expect((await press(page, 'ArrowRight', HOME_CARD)).id).toBe(card.id);
});

test('the D-pad stops at a row\'s end', async () => {
  const first = await focus(page);
  let last = await press(page, 'ArrowRight', focused => focused.id !== first.id && CONTINUE_CARD.test(focused.id));
  for (let step = 0; step < 30; step++) {
    const next = await press(page, 'ArrowRight');
    if (next.id === last.id) break;
    last = next;
  }
  expect(last.id).toMatch(CONTINUE_CARD);
  expect((await press(page, 'ArrowRight')).id, 'Right at the end of a row stays put').toBe(last.id);
  await screenshot(page, 'webos-05-row-end');
  for (let step = 0; step < 30 && (await focus(page)).id !== first.id; step++) await press(page, 'ArrowLeft');
  expect((await focus(page)).id).toBe(first.id);
});

test('Magic Remote: the pointer moves focus, the arrows take it back, and a hidden cursor never steals it', async () => {
  const first = await focus(page);
  // A Continue Watching card clear of the closed rail's area (see the README's known gaps).
  const target = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid]'))
    .map(element => ({raw: decodeURIComponent(element.getAttribute('data-testid') ?? ''), box: element.getBoundingClientRect()}))
    .map(({raw, box}) => { const opened = raw.indexOf('"opened"]'); return {id: opened >= 0 ? raw.slice(opened + 10) : raw, left: box.left, x: box.left + box.width / 2, y: box.top + box.height / 2}; })
    .find(card => /^home\.row\."continue"\./.test(card.id) && card.x > 600 && card.x < 1500));
  expect(target, 'a Continue Watching card in the middle of the screen').toBeTruthy();

  // The viewer lifts the remote: webOS shows the cursor where it rests (beside the card), and it moves onto the card.
  await showCursor(true);
  expect(await pointer()).toBe('on');
  await page.mouse.move(target!.left - 8, target!.y);
  await page.mouse.move(target!.x, target!.y, {steps: 4});
  await expect.poll(async () => (await focus(page)).id).toBe(target!.id);
  // The row may scroll to place the card; the resting pointer does not then take focus elsewhere.
  await page.waitForTimeout(800);
  expect((await focus(page)).id).toBe(target!.id);
  await screenshot(page, 'webos-06-magic-remote-pointer');

  // An arrow switches to 5-way mode and moves focus from where the pointer left it.
  const left = await press(page, 'ArrowLeft', focused => focused.id !== target!.id && CONTINUE_CARD.test(focused.id));
  expect(await pointer()).toBe('off');
  // The row moves under the resting, hidden cursor and Chromium re-reports the card beneath it.
  await page.evaluate(({x, y}) => document.elementFromPoint(x, y)?.dispatchEvent(new MouseEvent('mouseover', {bubbles: true, clientX: x, clientY: y})), {x: target!.x, y: target!.y});
  await page.waitForTimeout(400);
  expect((await focus(page)).id, 'the hidden cursor did not take focus back').toBe(left.id);

  // The oldest sets' cursor codes switch the mode and are never remote keys.
  await pressCode(page, cdp, CURSOR_SHOWN);
  expect(await pointer()).toBe('on');
  await pressCode(page, cdp, CURSOR_HIDDEN);
  expect(await pointer()).toBe('off');
  expect((await focus(page)).id).toBe(left.id);

  // A pointer click presses the control under it, once: My List on a title's details, on and off.
  await press(page, 'ArrowDown', RECENT_CARD);
  await press(page, 'Enter', /^watch-title-play$/);
  await showCursor(true);
  const myList = await page.evaluate(() => {
    const button = Array.from(document.querySelectorAll('[data-testid]')).find(element => /watch-title-my-list$/.test(decodeURIComponent(element.getAttribute('data-testid') ?? '')));
    const box = button?.getBoundingClientRect();
    return box && {x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2)};
  });
  expect(myList, 'the details show My List').toBeTruthy();
  await page.mouse.move(myList!.x - 30, myList!.y);
  await page.mouse.move(myList!.x, myList!.y, {steps: 3});
  await expect.poll(async () => (await focus(page)).id).toBe('watch-title-my-list');
  stateWrites.length = 0;
  await page.mouse.click(myList!.x, myList!.y);
  await expect.poll(() => stateWrites.map(body => JSON.parse(body).inList)).toEqual([true]);
  await screenshot(page, 'webos-07-pointer-pressed-my-list');
  await page.mouse.click(myList!.x, myList!.y);
  await expect.poll(() => stateWrites.map(body => JSON.parse(body).inList)).toEqual([true, false]);
  await showCursor(false);
  await pressCode(page, cdp, LG_BACK, RECENT_CARD);
  await press(page, 'ArrowUp', CONTINUE_CARD);
  for (let step = 0; step < 30 && (await focus(page)).id !== first.id; step++) await press(page, 'ArrowLeft');
  expect((await focus(page)).id).toBe(first.id);
});

test('a show\'s details: seasons, episodes, cast and crew, and LG Back to Home', async () => {
  await press(page, 'ArrowLeft', /rail\.home$/);
  let shows = await focus(page);
  for (let step = 0; step < 8 && !shows.text.startsWith('Shows'); step++) shows = await press(page, 'ArrowDown');
  expect(shows.text).toMatch(/^Shows/);
  await press(page, 'Enter', /^library\./);
  await page.waitForTimeout(800);
  await press(page, 'Enter', /^watch-title-play$/);
  await screenshot(page, 'webos-08-show-details');
  expect(await page.evaluate(() => document.body.innerText)).toMatch(/Season 1/);
  await press(page, 'ArrowDown', /^tv-season-/);
  await press(page, 'ArrowRight', /tv-episodes\./);
  await screenshot(page, 'webos-09-episodes');
  await press(page, 'ArrowLeft', /^tv-season-/);
  let reached = await focus(page);
  for (let step = 0; step < 30 && !/tv-cast\./.test(reached.id); step++) reached = await press(page, 'ArrowDown');
  expect(reached.id, 'Down reaches Cast & crew').toMatch(/tv-cast\./);
  expect(await page.evaluate(() => document.body.innerText)).toContain('Cast & crew');
  await screenshot(page, 'webos-10-cast-and-crew');
  await pressCode(page, cdp, LG_BACK, /^library\./);
  for (let step = 0; step < 4 && !HOME_CARD.test((await focus(page)).id); step++) await pressCode(page, cdp, LG_BACK);
  expect((await focus(page)).id).toMatch(CONTINUE_CARD);
  expect(await exits(), 'Back on the way home never leaves the app').toBe(0);
});

test('a film: details, playing, its controls, and LG Back unwinds Watch, Details, Home and the rail, then leaves', async () => {
  await press(page, 'ArrowDown', RECENT_CARD);
  let card = await focus(page);
  for (let step = 0; step < 12 && !card.text.startsWith('Portico Test Pattern'); step++) card = await press(page, 'ArrowRight');
  expect(card.text).toMatch(/^Portico Test Pattern/);
  await press(page, 'Enter', /^watch-title-play$/);
  await screenshot(page, 'webos-11-film-details');
  await press(page, 'Enter', focused => /^watch-|^playback-/.test(focused.id) && focused.id !== 'watch-title-play');
  await expect.poll(() => page.evaluate(() => {
    const video = document.querySelector('video');
    return !!video && !video.paused && video.currentTime > 1;
  }), {timeout: 30_000, message: 'the film plays'}).toBe(true);
  await screenshot(page, 'webos-12-playing');
  await press(page, 'ArrowDown');
  await screenshot(page, 'webos-13-controls');

  await pressCode(page, cdp, LG_BACK, focused => focused.id === 'watch-picture');
  await screenshot(page, 'webos-14-controls-hidden');
  await pressCode(page, cdp, LG_BACK, /^watch-title-play$/);
  await screenshot(page, 'webos-15-back-to-details');
  expect((await pressCode(page, cdp, LG_BACK, RECENT_CARD)).id).toBe(card.id);
  await screenshot(page, 'webos-16-back-to-home');
  await pressCode(page, cdp, LG_BACK, /rail\.home$/);
  await screenshot(page, 'webos-17-rail');
  expect(await exits(), 'nothing has asked to leave yet').toBe(0);
  await pressCode(page, cdp, LG_BACK);
  await expect.poll(exits).toBe(1);
  await screenshot(page, 'webos-18-exit-requested');
});

test('a relaunch brings the running app to the front', async () => {
  await page.evaluate(() => document.dispatchEvent(new Event('webOSRelaunch')));
  await expect.poll(webosCalls).toContain('activate');
});
