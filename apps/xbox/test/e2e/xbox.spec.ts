/**
 * Portico on Xbox, end to end, by the controller only: sign-in, Home, rows by the D-pad and the
 * left stick, the rail, a show's details with its cast and crew, a film's details and its player
 * with the controller's transport buttons, B back through every screen, and leaving the app
 * through the host. The steps run in order on one page, as a viewer would.
 *
 * The app runs at its packaged origin (`http://xbox.portico.localhost`) and signs in to the server
 * at the server's own address, so every API call is cross-origin and passes the server's rule for
 * the Xbox app. A step fails on any page error, console error or failed response, except requests
 * to other addresses, which the test refuses so that nothing leaves this machine.
 */
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {expect, test, type BrowserContext, type Page} from './playwright';
import {focus, focusedTextShown, ringShown, type Focus} from '../../../tv-web/test/e2e/remote';
import {APP_ORIGIN, Button, becomeConsole, connectController, flick, hostMessages, pressUntil, sendFromHost, tap} from './console';

const server = process.env.XBOX_SERVER ?? '';
const username = process.env.XBOX_USERNAME ?? '';
const password = process.env.XBOX_PASSWORD ?? '';
const staged = process.env.XBOX_STAGED ?? '';
const screenshots = process.env.XBOX_SCREENSHOTS ?? '/tmp/xbox-screenshots';
const XBOX_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; Xbox; Xbox Series X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

const HOME_CARD = /^home\.row\./;
const CONTINUE_CARD = /^home\.row\."continue"\./;

let context: BrowserContext;
let page: Page;
const problems: string[] = [];
const refused = new Set<string>();

/** Saves the screen once the motion a press started has settled. */
async function screenshot(name: string): Promise<void> {
  await page.waitForTimeout(600);
  mkdirSync(screenshots, {recursive: true});
  await page.screenshot({path: path.join(screenshots, `${name}.png`)});
}

const press = (button: number, expected?: RegExp | ((focused: Focus) => boolean)) => pressUntil(page, button, expected);
const video = () => page.evaluate(() => {
  const element = document.querySelector('video');
  return element ? {paused: element.paused, time: element.currentTime} : undefined;
});

test.describe.configure({mode: 'serial'});

test.beforeAll(async ({browser}) => {
  expect(server, 'the global setup gives the server').not.toBe('');
  context = await browser.newContext({viewport: {width: 1920, height: 1080}, userAgent: XBOX_USER_AGENT});
  const serverOrigin = new URL(server).origin;
  await context.route(url => url.protocol !== 'data:' && url.origin !== APP_ORIGIN && url.origin !== serverOrigin, route => {
    refused.add(route.request().url());
    return route.abort('blockedbyclient');
  });
  await becomeConsole(context, staged);
  page = await context.newPage();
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

test('opens on sign-in at the packaged origin, and a controller connects', async () => {
  await page.goto(APP_ORIGIN + '/');
  await expect.poll(async () => (await focus(page)).id, {timeout: 30_000}).toMatch(/^portico\.focus\.tv\.auth\./);
  await expect.poll(() => ringShown(page)).toBe(true);
  expect(await page.evaluate(() => location.origin)).toBe(APP_ORIGIN);
  await connectController(page);
  await screenshot('xbox-01-sign-in');
});

test('signs in to the server at its own address with the controller; Left moves the caret, B ends typing, A submits', async () => {
  const typing = (focused: Focus) => focused.tag === 'INPUT';
  await press(Button.Right, /\.code\.local$/);
  await press(Button.A, focused => focused.tag === 'BUTTON' && focused.id === '');
  await press(Button.A, typing);
  // The console's on-screen keyboard types into the field.
  await page.keyboard.type(server);
  // While typing, the controller's Left moves the caret instead of focus.
  await press(Button.Left, typing);
  expect(await page.evaluate(() => (document.activeElement as HTMLInputElement).selectionStart)).toBe(server.length - 1);
  // B ends typing and gives focus back to the field, which keeps what was typed.
  const field = await press(Button.B, focused => focused.tag === 'BUTTON' && focused.text.includes(server));
  expect(field.text).toContain(server);
  await press(Button.Down, /accounts-entry\./);
  await press(Button.A, /\.auth\.local\.code\.credentials$/);
  await press(Button.A, /\.credentials\.username$/);
  await press(Button.A, typing);
  await page.keyboard.type(username);
  // The controller's A submits the field being typed into.
  await press(Button.A, /\.credentials\.password$/);
  await press(Button.A, typing);
  await page.keyboard.type(password);
  // So does the on-screen keyboard's own Enter key.
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await focus(page)).id).toMatch(/\.credentials\.submit$/);
  await screenshot('xbox-02-sign-in-filled');
  // Home opens on Continue Watching's first card: the film the setup part-watched last.
  await press(Button.A, CONTINUE_CARD);
  await expect.poll(() => ringShown(page)).toBe(true);
});

test('Home shows the rail, the hero and the shelves, and survives the host\'s memory warning', async () => {
  const text = await page.evaluate(() => document.body.innerText);
  expect(text).toContain('Continue Watching');
  expect(text).toContain('Recently Added');
  expect(text).toContain('Portico Test Pattern');
  await sendFromHost(page, {type: 'portico.memory-warning'});
  await page.waitForTimeout(300);
  expect((await focus(page)).id).toMatch(CONTINUE_CARD);
  await screenshot('xbox-03-home');
});

test('the D-pad and the left stick move along a row and between rows', async () => {
  const first = await focus(page);
  const second = await press(Button.Right, focused => focused.id !== first.id && CONTINUE_CARD.test(focused.id));
  const third = await pressUntil(page, () => flick(page, 0.9, 0.1), focused => focused.id !== second.id && CONTINUE_CARD.test(focused.id));
  await screenshot('xbox-04-row-by-stick');
  // A flick is one step: the stick repeats only when held.
  const back = await pressUntil(page, () => flick(page, -0.85, 0.2), focused => focused.id !== third.id);
  expect(back.id).toBe(second.id);
  const below = await pressUntil(page, () => flick(page, 0.1, 0.9), focused => HOME_CARD.test(focused.id) && !CONTINUE_CARD.test(focused.id));
  await press(Button.Up, CONTINUE_CARD);
  expect(below.id).not.toBe(second.id);
  for (let step = 0; step < 30 && (await focus(page)).id !== first.id; step++) await press(Button.Left);
  expect((await focus(page)).id).toBe(first.id);
});

test('Left opens the rail and Right goes back to the same card', async () => {
  const card = await focus(page);
  await press(Button.Left, /\.?rail\.home$/);
  await expect.poll(() => focusedTextShown(page, 'Home')).toBe(true);
  await screenshot('xbox-05-rail');
  expect((await press(Button.Right, HOME_CARD)).id).toBe(card.id);
});

test('a show\'s details: seasons, episodes, cast and crew, and B back to Home', async () => {
  await press(Button.Left, /rail\.home$/);
  let shows = await focus(page);
  for (let step = 0; step < 8 && !shows.text.startsWith('Shows'); step++) shows = await press(Button.Down);
  expect(shows.text).toMatch(/^Shows/);
  await press(Button.A, /^library\./);
  await page.waitForTimeout(800);
  await press(Button.A, /^watch-title-play$/);
  await screenshot('xbox-06-show-details');
  expect(await page.evaluate(() => document.body.innerText)).toMatch(/Season 1/);
  await press(Button.Down, /^tv-season-/);
  await press(Button.Right, /tv-episodes\./);
  await press(Button.Left, /^tv-season-/);
  let reached = await focus(page);
  for (let step = 0; step < 30 && !/tv-cast\./.test(reached.id); step++) reached = await press(Button.Down);
  expect(reached.id, 'Down reaches Cast & crew').toMatch(/tv-cast\./);
  expect(await page.evaluate(() => document.body.innerText)).toContain('Cast & crew');
  await screenshot('xbox-07-cast');
  await press(Button.B, /^library\./);
  for (let step = 0; step < 4 && !HOME_CARD.test((await focus(page)).id); step++) await press(Button.B);
  expect((await focus(page)).id).toMatch(HOME_CARD);
});

test('a film plays from its details; Menu pauses and plays, the triggers skip, the bumpers keep the player', async () => {
  await press(Button.Left, /rail\.home$/);
  let library = await focus(page);
  for (let step = 0; step < 10 && !library.text.startsWith('Test pattern'); step++) library = await press(Button.Down);
  expect(library.text).toMatch(/^Test pattern/);
  await press(Button.A, /^library\./);
  await page.waitForTimeout(800);
  await press(Button.A, /^watch-title-play$/);
  await screenshot('xbox-08-film-details');
  await press(Button.A, focused => /^watch-|^playback-/.test(focused.id) && focused.id !== 'watch-title-play');
  await expect.poll(async () => {
    const now = await video();
    return !!now && !now.paused && now.time > 1;
  }, {timeout: 30_000, message: 'the film plays'}).toBe(true);
  await screenshot('xbox-09-playing');

  await tap(page, Button.Menu);
  await expect.poll(async () => (await video())?.paused, {message: 'Menu pauses'}).toBe(true);
  await screenshot('xbox-10-paused');
  await tap(page, Button.Menu);
  await expect.poll(async () => (await video())?.paused, {message: 'Menu plays again'}).toBe(false);

  const before = (await video())!.time;
  await tap(page, Button.RT);
  await expect.poll(async () => (await video())!.time - before, {message: 'RT skips forward'}).toBeGreaterThan(5);
  const ahead = (await video())!.time;
  await tap(page, Button.LT);
  await expect.poll(async () => ahead - (await video())!.time, {message: 'LT skips back'}).toBeGreaterThan(3);

  await tap(page, Button.LB);
  await tap(page, Button.RB);
  await page.waitForTimeout(500);
  expect(await video(), 'the bumpers leave the film playing in the player').toBeTruthy();

  await press(Button.Down);
  await screenshot('xbox-11-controls');
  // A presses the focused control on the controls.
  const control = await focus(page);
  expect(control.id).not.toBe('watch-picture');
});

test('B unwinds the player, the film\'s details and the library to Home, then opens the rail, then asks the host to close', async () => {
  // B hides the controls first, then leaves the player.
  await press(Button.B, focused => focused.id === 'watch-picture');
  await screenshot('xbox-12-controls-hidden');
  await press(Button.B, /^watch-title-play$/);
  await screenshot('xbox-13-back-to-details');
  await press(Button.B, /^library\./);
  for (let step = 0; step < 4 && !HOME_CARD.test((await focus(page)).id); step++) await press(Button.B);
  expect((await focus(page)).id).toMatch(HOME_CARD);
  await screenshot('xbox-14-back-home');
  await press(Button.B, /rail\.home$/);
  await screenshot('xbox-15-rail-from-back');
  expect(await hostMessages(page)).toEqual([]);
  await press(Button.B);
  expect(await hostMessages(page)).toEqual([{type: 'portico.exit'}]);
});
