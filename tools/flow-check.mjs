#!/usr/bin/env node
// Drives a real browser over the one thing CSS cannot prove on its own: the
// whole card is a link to the project, every empty pixel of it included, the
// Source link below it still goes to GitHub, and the install command is not
// swallowed by the overlay.
//
//     npm ci && npx playwright install chromium && node tools/flow-check.mjs
//
// Nothing leaves the machine. A static server runs out of the repository root
// and every request that is not to it is answered with a stub, so a click on
// an external link is observed by where the browser tried to go.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, resolve } from 'node:path';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const failures = [];
const pass = (message) => console.log(`  ok    ${message}`);
const fail = (message) => { failures.push(message); console.log(`  FAIL  ${message}`); };

// Paths the server answers from memory instead of the repository, so a test
// can put an older tree back at a path (the old app at /calcul-flash/) and then
// take it away again. A service worker's update fetch comes from the worker,
// not the page, so a page route would not see it; this server does.
const overrides = new Map();

async function serve() {
  const server = createServer(async (request, response) => {
    // Like GitHub Pages: a folder answers with its index.html, and anything
    // missing gets this site's 404.html, which is how old paths are forwarded.
    const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const planted = overrides.get(path);
    if (planted) {
      response.writeHead(planted.status ?? 200, { 'content-type': planted.type, 'cache-control': 'no-store' });
      response.end(planted.body);
      return;
    }
    const file = join(ROOT, normalize(path.endsWith('/') ? `${path}index.html` : path));
    if (!file.startsWith(ROOT)) { response.writeHead(403).end(); return; }
    try {
      const body = await readFile(file);
      const extension = file.slice(file.lastIndexOf('.'));
      response.writeHead(200, { 'content-type': TYPES[extension] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404, { 'content-type': TYPES['.html'] }).end(await readFile(join(ROOT, '404.html')));
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const projects = JSON.parse(await readFile(join(ROOT, 'projects.json'), 'utf8'));
const items = projects.groups.flatMap((group) => group.items);
const { server, base } = await serve();
const browser = await chromium.launch();

async function open({ plantCss, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  const page = await context.newPage();
  // The self-checks below plant a known bug in the real stylesheet. Served
  // from the file, it goes through the page's own CSP like the original.
  if (plantCss) {
    await page.route(`${base}/assets/home.css`, async (route) => {
      const css = await readFile(join(ROOT, 'assets/home.css'), 'utf8');
      await route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: `${css}\n${plantCss}\n` });
    });
  }
  // Everything off the local server is answered here: clicks are measured by
  // the URL the browser asked for, and no request reaches the internet.
  await page.route('**/*', (route) => {
    if (route.request().url().startsWith(base)) return route.fallback();
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title>' });
  });
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  return { context, page };
}

async function navigatesTo(page, expected, act) {
  let arrived = false;
  try {
    await Promise.all([page.waitForURL(expected, { timeout: 5000 }), act()]);
    arrived = true;
  } catch {
    arrived = false;
  }
  // Back to a known state: history after a stubbed navigation is not worth trusting.
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  return arrived;
}

/** Click a point, not an element: the overlay is meant to be in the way. */
const clickAt = (page, x, y) => () => page.mouse.click(x, y);

console.log(`cards — ${items.length} projects, served from ${base}`);
{
  const { context, page } = await open();
  const count = await page.locator('.card').count();
  if (count !== items.length) fail(`the page has ${count} cards, projects.json has ${items.length}`);

  for (const [index, item] of items.entries()) {
    const card = page.locator('.card').nth(index);
    // Mouse coordinates are viewport coordinates, so the card has to be in it.
    await card.scrollIntoViewIfNeeded();
    const box = await card.boundingBox();

    // An empty corner of the card, clear of the heading, the summary and
    // every control: the stretched ::after is the only thing under it.
    const corner = { x: box.x + box.width - 9, y: box.y + 7 };
    const under = await page.evaluate(
      ([x, y]) => {
        const element = document.elementFromPoint(x, y);
        const link = element?.closest('a');
        return { tag: element?.tagName.toLowerCase(), href: link?.getAttribute('href') ?? null };
      },
      [corner.x, corner.y],
    );
    if (under.href === item.url) pass(`${item.name}: the card's empty corner belongs to ${item.url}`);
    else fail(`${item.name}: the corner hit <${under.tag}> for ${under.href}, expected ${item.url}`);

    if (await navigatesTo(page, item.url, clickAt(page, corner.x, corner.y))) {
      pass(`${item.name}: clicking the corner opened ${item.url}`);
    } else {
      fail(`${item.name}: clicking the corner did not open ${item.url}`);
    }

    // And the middle of the thumbnail, which is the obvious place to aim.
    await page.locator('.card').nth(index).scrollIntoViewIfNeeded();
    const thumb = await page.locator('.card').nth(index).locator('.thumb').boundingBox();
    const middle = { x: thumb.x + thumb.width / 2, y: thumb.y + thumb.height / 2 };
    if (await navigatesTo(page, item.url, clickAt(page, middle.x, middle.y))) {
      pass(`${item.name}: clicking the thumbnail opened ${item.url}`);
    } else {
      fail(`${item.name}: clicking the thumbnail did not open ${item.url}`);
    }

    const source = page.locator('.card').nth(index).locator('.src');
    if (item.source === item.url) {
      if (await source.count()) fail(`${item.name}: Source repeats the card's own link and should be dropped`);
      else pass(`${item.name}: no Source link, because it would repeat the card link`);
      continue;
    }
    if (await navigatesTo(page, item.source, () => source.click())) {
      pass(`${item.name}: Source opened ${item.source}`);
    } else {
      fail(`${item.name}: Source did not open ${item.source}`);
    }
  }
  await context.close();
}

// ------------------------------------------------------------ hit-test
// "Click anywhere on the card" is checked pixel by pixel, not at a couple of
// chosen points: every ~6px across each card, whatever the browser puts on
// top has to be the card's own link (its stretched ::after) or one of the
// three controls deliberately lifted above it. A lifted row — .links or
// .install with a z-index — shows up here as a dead strip, and a hover
// effect that moves the card shows up in the hovered pass.
const STEP = 6;
const LIFTED = '.src, .install code, .copy';

/** The sample grid of a card in viewport coordinates: every STEP px, plus
 *  the last row and column, two pixels in from the edge (the 1px border is
 *  the card's, not the link's), so the edges themselves are always tested. */
function grid(box) {
  const axis = (from, to) => {
    const points = [];
    for (let at = from + 2; at <= to - 2; at += STEP) points.push(at);
    if (to - 2 - points[points.length - 1] > 0.5) points.push(to - 2);
    return points;
  };
  const xs = axis(box.left, box.right);
  return axis(box.top, box.bottom).flatMap((y) => xs.map((x) => ({ x, y })));
}

/** What is on top at (x, y), and whether it reaches the card's link. */
function probe(element, [points, lifted, left, top]) {
  const go = element.querySelector('.name .go');
  const misses = [];
  for (const { x, y } of points) {
    const hit = document.elementFromPoint(x, y);
    if (hit && go.contains(hit)) continue;
    const control = hit?.closest(lifted);
    if (control && element.contains(control)) continue;
    const what = !hit ? 'nothing'
      : hit.tagName.toLowerCase() + (hit.className ? '.' + String(hit.className).split(' ')[0] : '');
    misses.push({ x: Math.round(x - left), y: Math.round(y - top), what });
  }
  return misses;
}

const settle = (page) => page.evaluate(() =>
  Promise.all(document.getAnimations().map((animation) => animation.finished)));

/**
 * Every sample point in every card that does not reach the card's link.
 *
 * hover: false reads the page at rest, all points of a card in one go.
 *
 * hover: true reads it the way a mouse sees it, because :hover can move the
 * card out from under the pointer (a translateY lift leaves the bottom edge
 * behind). A pointer on any point of the card's resting box hovers the card,
 * so the card is put in :hover through DevTools (CSS.forcePseudoState), its
 * transitions are let finish, and every grid point is probed in that state.
 * On top of that the real mouse is moved onto each point of the card's last
 * row and last column, the edges a lift or a shift uncovers, and each is
 * probed where it lands. A real move costs a frame (~16 ms), which is why it
 * is not spent on all ~50 000 points at 1280 px. The grid is always the
 * card's resting box, which is where a visitor aims.
 */
async function deadPoints(page, { hover = false } = {}) {
  const dead = [];
  const count = await page.locator('.card').count();
  let cdp = null;
  let cardNodes = [];
  if (hover) {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
    ({ nodeIds: cardNodes } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '.card' }));
  }
  for (let index = 0; index < count; index += 1) {
    const card = page.locator('.card').nth(index);
    await card.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await settle(page);
    const box = await card.evaluate((element) => {
      const { left, top, right, bottom } = element.getBoundingClientRect();
      return { left, top, right, bottom };
    });
    const points = grid(box);
    const misses = [];
    if (!hover) {
      misses.push(...await card.evaluate(probe, [points, LIFTED, box.left, box.top]));
    } else {
      const nodeId = cardNodes[index];
      await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
      await settle(page);
      misses.push(...(await card.evaluate(probe, [points, LIFTED, box.left, box.top]))
        .map((miss) => ({ ...miss, what: `${miss.what}, card hovered` })));
      await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
      await page.mouse.move(0, 0);
      await settle(page);

      const lastY = Math.max(...points.map((point) => point.y));
      const lastX = Math.max(...points.map((point) => point.x));
      const edges = points.filter((point) => point.y === lastY || point.x === lastX);
      for (const point of edges) {
        await page.mouse.move(point.x, point.y);
        await settle(page);
        misses.push(...(await card.evaluate(probe, [[point], LIFTED, box.left, box.top]))
          .map((miss) => ({ ...miss, what: `${miss.what}, mouse on it` })));
      }
    }
    // A point both passes probe counts once.
    const unique = [...new Map(misses.map((miss) => [`${miss.x},${miss.y}`, miss])).values()];
    if (unique.length) dead.push({ name: items[index]?.name ?? `card ${index + 1}`, total: points.length, misses: unique });
  }
  if (cdp) await cdp.detach();
  return dead;
}

/** One fail line per card, with the first dead point as the example. */
function report(dead, label) {
  if (!dead.length) pass(`${label}: no dead point in any card`);
  for (const card of dead) {
    const first = card.misses[0];
    fail(`${label}: ${card.name} has ${card.misses.length}/${card.total} dead points, e.g. (${first.x}, ${first.y}) hits <${first.what}>`);
  }
  return dead.reduce((sum, card) => sum + card.misses.length, 0);
}

// Phones, the two-column tablet range, and desktop.
const VIEWPORTS = [320, 390, 768, 900, 1280];
const SCHEMES = ['light', 'dark'];
// Where a mouse is likely, so where :hover is: the hovered pass runs here.
const HOVER_VIEWPORTS = [768, 1024, 1280];

console.log(`hit-test — every ${STEP}px of every card opens it, at ${VIEWPORTS.join(', ')} px, light and dark`);
for (const width of VIEWPORTS) {
  for (const colorScheme of SCHEMES) {
    const { context, page } = await open({ viewport: { width, height: 900 }, colorScheme });
    report(await deadPoints(page), `${width}px ${colorScheme}`);
    // Same pass, same widths: a group whose cards do not fill a row leaves
    // an empty track that reads as a missing project. Measured, not counted:
    // cards can span tracks, so every row's cards have to reach both edges of
    // their list.
    const ragged = await page.locator('.cards').evaluateAll((lists) => lists.flatMap((list) => {
      const group = list.closest('.group')?.querySelector('h2')?.textContent ?? '?';
      const edge = list.getBoundingClientRect();
      const rows = new Map();
      for (const card of list.children) {
        const box = card.getBoundingClientRect();
        const key = Math.round(box.top);
        rows.set(key, [...(rows.get(key) ?? []), box]);
      }
      return [...rows.values()].flatMap((row, index) => {
        const left = Math.min(...row.map((box) => box.left));
        const right = Math.max(...row.map((box) => box.right));
        const gap = Math.round(edge.right - right + left - edge.left);
        return gap > 1 ? [{ group, row: index + 1, cards: row.length, gap }] : [];
      });
    }));
    if (!ragged.length) pass(`${width}px ${colorScheme}: every row of every group is full`);
    for (const row of ragged) fail(`${width}px ${colorScheme}: ${row.group} row ${row.row} (${row.cards} cards) leaves ${row.gap}px of empty track`);
    await context.close();
  }
}

// Theme does not move anything, so one scheme is enough for the hovered pass.
console.log(`hit-test, hovered — each card in :hover, the real mouse on its edges, at ${HOVER_VIEWPORTS.join(', ')} px`);
for (const width of HOVER_VIEWPORTS) {
  const { context, page } = await open({ viewport: { width, height: 900 } });
  report(await deadPoints(page, { hover: true }), `${width}px hovered`);
  await context.close();
}

// The hit-test has to bite. Put back each bug it was written for and it must
// report the cards that bug breaks. If it stays quiet, the test is broken,
// not the page.
console.log('hit-test self-check — a lifted .links / .install row must be caught');
{
  const { context, page } = await open({
    viewport: { width: 390, height: 900 },
    plantCss: '.links, .install { position: relative; z-index: 2; }',
  });
  const dead = await deadPoints(page);
  const expected = await page.locator('.card').filter({ has: page.locator('.links, .install') }).count();
  if (expected > 0 && dead.length === expected) {
    pass(`with the rows lifted, the hit-test flags all ${expected} cards that have one`);
  } else {
    fail(`with the rows lifted, the hit-test flagged ${dead.length} cards, expected ${expected}: it would not catch the regression`);
  }
  await context.close();
}

console.log('hit-test self-check — a translateY hover lift must be caught by the hovered pass');
{
  const { context, page } = await open({
    viewport: { width: 1280, height: 900 },
    plantCss: '@media (min-width: 680px) { .card { transition: transform 0.15s ease; } .card:hover { transform: translateY(-2px); } }',
  });
  const dead = await deadPoints(page, { hover: true });
  const expected = await page.locator('.card').count();
  if (dead.length === expected) {
    const points = dead.reduce((sum, card) => sum + card.misses.length, 0);
    pass(`with the hover lift back, the hovered pass flags all ${expected} cards (${points} dead points)`);
  } else {
    fail(`with the hover lift back, the hovered pass flagged ${dead.length} of ${expected} cards: it would not catch the regression`);
  }
  await context.close();
}

console.log('install row — stays above the overlay');
{
  const { context, page } = await open({ permissions: ['clipboard-read', 'clipboard-write'] });
  const code = page.locator('.install code').first();
  const card = page.locator('.card').filter({ has: page.locator('.install') }).first();
  const expected = await card.locator('.name .go').getAttribute('href');

  await code.click();
  await page.waitForTimeout(400);
  if (page.url().startsWith(base)) pass('clicking the install command does not follow the card link');
  else fail(`clicking the install command navigated to ${page.url()} instead of staying put (card link is ${expected})`);

  const copy = card.locator('.copy');
  await copy.click();
  await page.waitForTimeout(400);
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const wanted = (await code.textContent()).trim();
  if (!page.url().startsWith(base)) fail(`the Copy button navigated to ${page.url()}`);
  else if (copied === wanted) pass(`Copy put ${JSON.stringify(wanted)} on the clipboard and stayed on the page`);
  else fail(`Copy wrote ${JSON.stringify(copied)}, expected ${JSON.stringify(wanted)}`);
  await context.close();
}

console.log('keyboard — card link, then its Source link');
{
  const { context, page } = await open();
  for (const index of [0, 1, items.length - 1]) {
    const card = page.locator('.card').nth(index);
    await card.locator('.name .go').focus();
    const first = await page.evaluate(() => document.activeElement.getAttribute('href'));
    const focused = () => page.evaluate(() => ({
      href: document.activeElement.getAttribute('href'),
      klass: document.activeElement.className,
    }));
    await page.keyboard.press('Tab');
    let second = await focused();
    // A card with an install line has its Copy button in between, in
    // reading order. It has to be this card's own, then Source follows.
    let via = '';
    if (second.klass.includes('copy') && await card.locator('.copy').evaluate((button) => button === document.activeElement)) {
      via = ' → Copy';
      await page.keyboard.press('Tab');
      second = await focused();
    }
    const item = items[index];
    if (first !== item.url) {
      fail(`card ${index + 1}: focusing the heading link reached ${first}, expected ${item.url}`);
    } else if (second.klass.includes('src') && second.href === item.source) {
      pass(`card ${index + 1}: Tab goes ${item.url}${via} → Source (${item.source})`);
    } else {
      fail(`card ${index + 1}: after the card link Tab reached ${second.href}, expected Source ${item.source}`);
    }
  }
  await context.close();
}

// An old lowercase path, bookmarked before a repository was renamed to
// UPPERCASE, has to land on the new path with its query and hash. The stub
// answers the folder itself; 404.html answers everything below it.
console.log('moved — old paths forward to the renamed projects');
{
  const moved = Object.entries(projects.moved?.paths ?? {});
  // Retiring the last old path is allowed; there is then nothing to forward.
  if (!moved.length) console.log('  skip  projects.json has no moved.paths');
  const context = await browser.newContext();
  const page = await context.newPage();
  // The renamed project lives in another repository, so nothing local answers
  // it; only the URL the browser was sent to matters here.
  await page.route((url) => moved.some(([, target]) => url.pathname.startsWith(`/${target}/`)),
    (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>moved</title>' }));
  const cases = moved.flatMap(([old, target]) => [
    [`/${old}/`, `/${target}/`],
    [`/${old}/?from=bookmark#top`, `/${target}/?from=bookmark#top`],
    [`/${old}/deep/page.html?q=1#h`, `/${target}/deep/page.html?q=1#h`],
  ]);
  for (const [from, to] of cases) {
    await page.goto(base + from);
    try {
      await page.waitForURL(base + to, { timeout: 5000 });
      pass(`${from} → ${to}`);
    } catch {
      fail(`${from} ended at ${page.url().replace(base, '')}, expected ${to}`);
    }
  }
  // A path that never existed stays on the 404 page.
  await page.goto(base + '/no-such-project/');
  if (new URL(page.url()).pathname === '/no-such-project/') pass('/no-such-project/ stays on 404.html');
  else fail(`/no-such-project/ was sent to ${page.url()}`);
  await context.close();
}

// The old apps registered a cache-first service worker at /<old>/. After the
// rename /<old>/sw.js answered 404, a failed update keeps the old worker, and
// a returning visitor kept the cached old app forever. tools/site.py now
// writes a kill-switch at /<old>/sw.js. Each case installs an old worker like
// the real ones, proves the stuck state with sw.js answering 404, then serves
// the real tree and proves the worker is gone, the caches are empty and the
// tab landed on /<NEW>/ with its path, query and hash.
console.log('moved — the old service workers are replaced and the tab forwarded');
{
  const workers = (projects.moved?.workers ?? []).map((old) => [old, projects.moved.paths[old]]);
  if (!workers.length) console.log('  skip  projects.json has no moved.workers');
  const OLD_PAGE = '<!doctype html><title>old app</title><p id="old">old app</p>'
    + "<script>navigator.serviceWorker.register('./sw.js');</script>";
  // Precache, cache-first with the query ignored, index fallback: the shape of
  // the real apps' workers, so a cached copy answers any URL under the scope.
  const OLD_WORKER = `
    self.addEventListener('install', (e) => e.waitUntil(
      caches.open('old-v1').then((c) => c.addAll(['./'])).then(() => self.skipWaiting())));
    self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
    self.addEventListener('fetch', (e) => {
      if (e.request.method !== 'GET' || e.request.mode !== 'navigate') return;
      e.respondWith(caches.match('./').then((hit) => hit || fetch(e.request)));
    });`;
  const state = (page) => page.evaluate(async () => ({
    workers: (await navigator.serviceWorker.getRegistrations()).length,
    caches: (await caches.keys()).length,
    old: Boolean(document.getElementById('old')),
  }));
  const plant = (old) => {
    overrides.set(`/${old}/`, { type: TYPES['.html'], body: OLD_PAGE });
    overrides.set(`/${old}/sw.js`, { type: TYPES['.js'], body: OLD_WORKER });
  };
  async function installOld(old) {
    const context = await browser.newContext();
    const page = await context.newPage();
    plant(old);
    await page.goto(`${base}/${old}/`);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10000 });
    return { context, page };
  }

  // The test has to bite: with sw.js answering 404, as it did live before this
  // change, the old app must still be served from its cache after a reload.
  if (workers.length) {
    const [old] = workers[0];
    const { context, page } = await installOld(old);
    try {
      overrides.set(`/${old}/sw.js`, { status: 404, type: TYPES['.html'], body: 'not found' });
      overrides.delete(`/${old}/`);
      await page.goto(`${base}/${old}/?q=1`);
      // Run the update check to its end instead of sleeping: it rejects on the 404.
      const update = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        return registration.update().then(() => 'resolved', (error) => `rejected: ${error.name}`);
      });
      const stuck = await state(page);
      if (stuck.old && stuck.workers === 1 && new URL(page.url()).pathname === `/${old}/`) {
        pass(`self-check: with /${old}/sw.js at 404 (update ${update}) the cached old app and its worker survive`);
      } else {
        fail(`self-check: with /${old}/sw.js at 404 the old app did not stay stuck (${JSON.stringify(stuck)}): the test would not catch the bug`);
      }
    } finally {
      overrides.clear();
      await context.close();
    }
  }

  for (const [old, target] of workers) {
    const { context, page } = await installOld(old);
    try {
      const before = await state(page);
      if (!before.old || before.caches < 1) fail(`/${old}/: the old worker did not take over (${JSON.stringify(before)})`);
      // The real tree from here on: the generated stub, sw.js and version.json.
      overrides.clear();
      const from = `/${old}/deep/page.html?from=sw#top`;
      const to = `/${target}/deep/page.html?from=sw#top`;
      try {
        await Promise.all([page.waitForURL(base + to, { timeout: 15000 }), page.goto(base + from)]);
        pass(`${from} served by the old worker → ${to}`);
      } catch {
        fail(`${from} ended at ${page.url().replace(base, '')}, expected ${to}`);
      }
      // The tab has landed; the worker's unregister and cache wipe may still be settling.
      await page.waitForFunction(async () => !(await navigator.serviceWorker.getRegistrations()).length
        && !(await caches.keys()).length, null, { timeout: 5000 }).catch(() => {});
      const after = await state(page).catch(() => null);
      if (after && after.workers === 0 && after.caches === 0) pass(`/${old}/: no service worker left, Cache Storage empty`);
      else fail(`/${old}/: after the kill-switch ${JSON.stringify(after)}, expected no worker and no cache`);
      // Read from here, not the page: the landing page's CSP has connect-src 'none'.
      const version = await fetch(`${base}/${old}/version.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (version?.version === 'moved') pass(`/${old}/version.json answers {"version":"moved"}, so the old update banner shows`);
      else fail(`/${old}/version.json answered ${JSON.stringify(version)}`);
    } finally {
      overrides.clear();
      await context.close();
    }
  }
}

await browser.close();
server.close();

console.log();
if (failures.length) {
  console.log(`${failures.length} failure(s):`);
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
console.log('all card flows behave');
