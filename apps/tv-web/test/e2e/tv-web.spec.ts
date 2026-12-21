/**
 * The TV browser app, end to end, by remote keys only: sign-in, Home, the rail, a show's details
 * and Back, playing a film and Back, and leaving the app. The steps run in order on one page, as a
 * viewer would; each one leaves the app where the next begins. A step fails on any page error or
 * console error, except requests to other addresses, which the test refuses so that nothing
 * leaves this machine (the hosted sign-in service, artwork sites).
 */
import {expect, test, type BrowserContext, type CDPSession, type Page} from '@playwright/test';
import {focus, focusedTextShown, press, pressCode, ringShown, screenshot} from './remote';

const origin = process.env.TV_WEB_ORIGIN ?? '';
const username = process.env.TV_WEB_USERNAME ?? '';
const password = process.env.TV_WEB_PASSWORD ?? '';

const HOME_CARD = /^home\.row\./;
const CONTINUE_CARD = /^home\.row\."continue"\./;
const RAIL = /^rail\./;
const LG_BACK = 461;
const SAMSUNG_BACK = 10009;

let context: BrowserContext;
let page: Page;
let cdp: CDPSession;
const problems: string[] = [];
const refused = new Set<string>();

test.describe.configure({mode: 'serial'});

test.beforeAll(async ({browser}) => {
  expect(origin, 'the global setup gives the address').not.toBe('');
  context = await browser.newContext({viewport: {width: 1920, height: 1080}});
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

test('opens on sign-in with a visible focus ring', async () => {
  await page.goto(origin + '/');
  await expect.poll(async () => (await focus(page)).id, {timeout: 30_000}).toMatch(/^portico\.focus\.tv\.auth\./);
  await expect.poll(() => ringShown(page)).toBe(true);
  await screenshot(page, 'e2e-01-sign-in');
});

test('signs in to a local server with the remote', async () => {
  const typing = (focused: {tag: string}) => focused.tag === 'INPUT';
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
  await screenshot(page, 'e2e-02-sign-in-filled');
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
  await screenshot(page, 'e2e-03-home');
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
  await screenshot(page, 'e2e-04-row-end');
  const below = await press(page, 'ArrowDown', focused => HOME_CARD.test(focused.id) && !CONTINUE_CARD.test(focused.id));
  await press(page, 'ArrowUp', CONTINUE_CARD);
  expect(below.id).not.toBe(last.id);
  // Back to the row's start for the rail.
  for (let step = 0; step < 30 && (await focus(page)).id !== first.id; step++) await press(page, 'ArrowLeft');
  expect((await focus(page)).id).toBe(first.id);
});

test('Left opens the rail and Right goes back to the same card', async () => {
  const card = await focus(page);
  await press(page, 'ArrowLeft', /\.?rail\.home$/);
  await expect.poll(() => ringShown(page)).toBe(true);
  // The open rail fades its labels in after the panel widens: wait for the focused entry's label.
  await expect.poll(() => focusedTextShown(page, 'Home')).toBe(true);
  await screenshot(page, 'e2e-05-rail');
  expect((await press(page, 'ArrowRight', HOME_CARD)).id).toBe(card.id);
});

test('a show\'s details: hero, seasons, episodes, cast and crew, and Back to Home', async () => {
  await press(page, 'ArrowLeft', /rail\.home$/);
  let shows = await focus(page);
  for (let step = 0; step < 8 && !shows.text.startsWith('Shows'); step++) shows = await press(page, 'ArrowDown');
  expect(shows.text).toMatch(/^Shows/);
  await press(page, 'Enter', /^library\./);
  await page.waitForTimeout(800);
  await press(page, 'Enter', /^watch-title-play$/);
  await screenshot(page, 'e2e-06-details');
  const details = await page.evaluate(() => document.body.innerText);
  expect(details).toMatch(/Season 1/);
  expect(details).toMatch(/My List/);

  await press(page, 'ArrowDown', /^tv-season-/);
  await press(page, 'ArrowRight', /tv-episodes\./);
  await screenshot(page, 'e2e-07-episodes');
  await press(page, 'ArrowLeft', /^tv-season-/);
  let reached = await focus(page);
  for (let step = 0; step < 30 && !/tv-cast\./.test(reached.id); step++) reached = await press(page, 'ArrowDown');
  expect(reached.id, 'Down reaches Cast & crew').toMatch(/tv-cast\./);
  expect(await page.evaluate(() => document.body.innerText)).toContain('Cast & crew');
  expect((await press(page, 'ArrowDown')).id, 'Down at the bottom of the page stays put').toBe(reached.id);
  await screenshot(page, 'e2e-08-cast');

  // Back by the television's own keys: LG's and Samsung's, then Escape, until Home.
  await pressCode(cdp, LG_BACK);
  await expect.poll(async () => (await focus(page)).id).toMatch(/^library\./);
  await pressCode(cdp, SAMSUNG_BACK);
  for (let step = 0; step < 4 && !HOME_CARD.test((await focus(page)).id); step++) await press(page, 'Escape');
  expect((await focus(page)).id).toMatch(CONTINUE_CARD);
});

test('plays a film, shows and hides its controls, and Back returns to Home', async () => {
  await press(page, 'Enter', focused => /^watch-|^playback-/.test(focused.id));
  await expect.poll(() => page.evaluate(() => {
    const video = document.querySelector('video');
    return !!video && !video.paused && video.currentTime > 1;
  }), {timeout: 30_000, message: 'the film plays'}).toBe(true);
  await screenshot(page, 'e2e-09-playing');
  await press(page, 'ArrowDown');
  await screenshot(page, 'e2e-10-controls');
  // Back hides the controls first, then leaves the player.
  const hidden = await press(page, 'Escape', focused => focused.id === 'watch-picture');
  expect(hidden.id).toBe('watch-picture');
  await screenshot(page, 'e2e-11-controls-hidden');
  await press(page, 'Escape', CONTINUE_CARD);
  const progress = await page.evaluate(() => document.body.innerText);
  expect(progress).toMatch(/\d+ s left|\d+ min left/);
  await screenshot(page, 'e2e-12-back-home');
});

test('Back on Home opens the rail, and Back again asks the television to close the app', async () => {
  await press(page, 'Escape', /rail\.home$/);
  expect(await page.evaluate(() => document.documentElement.dataset.tvExitRequests ?? '0')).toBe('0');
  await press(page, 'Escape');
  expect(await page.evaluate(() => document.documentElement.dataset.tvExitRequests)).toBe('1');
  expect(RAIL.test((await focus(page)).id)).toBe(true);
});
