import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

let server, browser, origin, inbox;
const errors = [];
const viewports = [
  [240, 320], [280, 653], [320, 568], [360, 800], [375, 667], [390, 844], [430, 932],
  [568, 320], [667, 375], [767, 1024], [768, 1024], [820, 1180], [844, 390],
  [1024, 768], [1025, 768], [1026, 768], [1120, 800], [1121, 800], [1200, 750],
  [1201, 750], [1280, 800], [1281, 800], [1366, 768], [1440, 900], [1441, 900],
  [1536, 864], [1600, 900], [1601, 900], [1800, 1100], [1919, 1080], [1920, 1080],
  [2048, 1152], [2560, 1440], [3440, 1440], [3840, 2160], [4096, 2160],
];

before(async () => {
  inbox = await mkdtemp(join(tmpdir(), 'swift-test-'));
  process.env.SWIFT_INBOX = inbox;
  process.env.ASTRO_NODE_AUTOSTART = 'disabled';
  process.env.HOST = '127.0.0.1';
  process.env.PORT = '0';
  const app = await import('../dist/server/entry.mjs');
  ({ server } = app.startServer());
  if (!server.server.listening) await once(server.server, 'listening');
  origin = 'http://127.0.0.1:' + server.server.address().port;
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
});

after(async () => {
  await browser?.close();
  await server?.stop();
  if (inbox) {
    await unlink(join(inbox, 'contacts.jsonl')).catch(err => { if (err.code !== 'ENOENT') throw err; });
    await rmdir(inbox);
  }
  assert.deepEqual(errors, []);
});

async function open(width, height, reducedMotion = 'reduce') {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion });
  page.setDefaultTimeout(7000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => {
    if (new URL(req.url()).origin !== origin) errors.push('Unexpected remote request: ' + req.url());
  });
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(origin);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

test('No lateral overflow, clipped text or overlapping columns at ' + viewports.length + ' viewport sizes', async () => {
  const page = await open(1440, 900);
  await page.evaluate(async () => {
    for (const img of document.images) img.loading = 'eager';
    await Promise.all([...document.images].map(img => img.decode()));
  });
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    const issues = await page.evaluate(() => {
      const problems = [];
      if (document.documentElement.scrollWidth > innerWidth) problems.push('horizontal scrolling');
      if (!document.fonts.check('700 16px "League Spartan"')) problems.push('font');
      const visible = [...document.querySelectorAll('h1,h2,h3,h4,p,.overview li,article img,.feature img,.stats a,.intro a,form button,input,textarea')];
      for (const el of visible) {
        const r = el.getBoundingClientRect();
        if (!r.width || r.left < -1 || r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1) {
          problems.push('outside ' + (el.textContent || el.tagName).slice(0, 30));
        }
      }
      for (const el of document.querySelectorAll('.feature img, article img')) {
        const r = el.getBoundingClientRect();
        for (const copy of el.parentElement.querySelectorAll('p,h3')) {
          const q = copy.getBoundingClientRect();
          if (Math.min(r.right, q.right) - Math.max(r.left, q.left) > 1 &&
              Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top) > 1) problems.push('overlap ' + el.src);
        }
      }
      return problems;
    });
    assert.deepEqual(issues, [], width + ' × ' + height + ' ' + issues.join(', '));
  }
  await page.close();
});

test('The saved desktop and phone hero dimensions are preserved', async () => {
  const page = await open(1440, 900);
  for (const [width, height, heroHeight, textTop, buttonTop] of [
    [390, 844, 737, 211, 481], [1440, 900, 874, 314, 514],
    [1920, 1080, 960, 357, 557], [3840, 2160, 1920, 714, 1114],
  ]) {
    await page.setViewportSize({ width, height });
    const rect = await page.locator('.hero').boundingBox();
    const heading = await page.locator('h1').boundingBox();
    const action = await page.locator('.hero a').boundingBox();
    assert.equal(Math.round(rect.height), heroHeight);
    assert.ok(Math.abs(heading.y - textTop) <= 2, 'title at ' + width);
    assert.ok(Math.abs(action.y - buttonTop) <= 2, 'action at ' + width);
  }
  await page.close();
});

test('Navigation, keyboard dismissal and all calls to action', async () => {
  for (const [width, height] of [[320, 568], [844, 390], [1440, 900], [3840, 2160]]) {
    const page = await open(width, height);
    const toggle = page.locator('header button');
    await toggle.click();
    await page.keyboard.press('Escape');
    await page.locator('dialog').waitFor({ state: 'hidden' });
    for (const id of ['service', 'partners', 'yelp', 'contact', 'home']) {
      await toggle.click();
      await page.locator('dialog a[href="#' + id + '"]').click();
      await page.waitForURL('**/#' + id);
      assert.equal(await page.locator('dialog').isVisible(), false);
      const target = await page.locator('#' + id).boundingBox();
      assert.ok(target.y >= -1 && target.y < height, 'scroll target ' + id);
    }
    await page.locator('.hero a').click();
    await page.waitForURL('**/#form');
    for (const selector of ['.get-started', '.stats a']) {
      await page.locator(selector).click();
      await page.waitForURL('**/#contact');
    }
    await page.close();
  }
});

test('Partner controls, mobile and desktop video, motion preference', async () => {
  for (const [width, height, source] of [[390, 844, 'reel-mobile.mp4'], [1920, 1080, 'reel2.mp4']]) {
    const page = await open(width, height, 'no-preference');
    await page.waitForFunction(() => document.querySelector('video').currentTime > 0);
    assert.ok(await page.locator('video').evaluate((el, name) => el.muted && el.currentSrc.endsWith(name), source));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForFunction(() => document.querySelector('video').paused);
    if (width < 768) {
      await page.getByRole('button', { name: 'Show Google' }).click();
      assert.equal(await page.locator('.logos .active img').getAttribute('alt'), 'Google');
      assert.equal(await page.locator('.dots [aria-pressed=true]').count(), 1);
    }
    await page.close();
  }
});


test('Contact form validates submissions and writes once to an isolated test inbox', async () => {
  const page = await open(390, 844);
  const data = {
    name: 'Test Person',
    email: 'swift-test@example.com',
    phone: '+1 (202) 555-0117',
    company: 'Test',
    message: 'Automated test',
  };
  const invalid = await fetch(origin + '/api/contact', {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ ...data, email: 'invalid' }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(await page.locator('form').evaluate(el => el.checkValidity()), false);
  for (const [name, value] of Object.entries(data)) await page.locator('[name="' + name + '"]').fill(value);
  assert.equal(await page.locator('form').evaluate(el => el.checkValidity()), true);
  const response = page.waitForResponse(resp => resp.url().endsWith('/api/contact'));
  await page.locator('form button').click();
  assert.equal((await response).status(), 201);
  await page.locator('output').waitFor({ state: 'visible' });
  assert.match(await page.locator('output').textContent(), /Thank you/);
  const content = await readFile(join(inbox, 'contacts.jsonl'), 'utf8');
  const { receivedAt, ...entry } = JSON.parse(content);
  assert.ok(Date.parse(receivedAt));
  assert.deepEqual(entry, data);
  assert.equal((await fetch(origin + '/.swift-inbox/contacts.jsonl')).status, 404);
  await page.close();
});

test('Touch controls work immediately after swiping the partner logos', async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(5000);
  await page.goto(origin);
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.toggle').tap();
  await page.locator('nav a[href="#partners"]').tap();
  await page.waitForURL('**/#partners');
  const { y } = await page.locator('.logos').boundingBox();
  const touch = await page.context().newCDPSession(page);
  for (const [type, x] of [['touchStart', 275], ['touchMove', 195], ['touchMove', 78], ['touchEnd', 0]]) {
    await touch.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x, y: y + 45 }],
    });
  }
  await page.locator('.logos .google.active').waitFor();
  await page.locator('.toggle').tap();
  await page.locator('nav a[href="#contact"]').tap();
  await page.waitForURL('**/#contact');
  await page.locator('input[name="name"]').tap();
  assert.equal(await page.evaluate(() => document.activeElement.name), 'name');
  await page.close();
});
