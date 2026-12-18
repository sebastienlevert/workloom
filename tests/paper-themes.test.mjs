import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';
import { base, families, fixture, layouts } from './helpers/paper-fixture.mjs';

test('six layouts and all themes keep the reading frame, both appearances, mobile fit and print', {
  skip: !process.env.PAPER_BROWSER, timeout: 180_000,
}, async (t) => {
  const palettes = JSON.parse(readFileSync(join(base, 'references', 'theme-presets.json'), 'utf8')).presets;
  const channel = process.env.PAPER_BROWSER;
  const browser = await chromium.launch({ headless: true, ...(channel === 'chromium' ? {} : { channel }) });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addInitScript(() => {
    window.__paperErrors = [];
    window.addEventListener('error', (event) => window.__paperErrors.push(event.message));
  });
  const page = await context.newPage(), errors = [], requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route(/^https?:/, (route) => { requests.push(route.request().url()); return route.abort(); });
  for (const template of layouts) {
    const treatments = new Set();
    const selected = families.includes(template) ? palettes.filter(({ id }) => ['azure', 'forest', 'graphite'].includes(id)) : palettes;
    for (const { id: palette } of selected) {
      const value = fixture(t, 'product-vision', { palette, template });
      await page.goto(pathToFileURL(value.paper).href);
      assert.equal(await page.locator('#paper-palette,#paper-reader-persona,details,footer').count(), 0);
      for (const appearance of ['light', 'dark']) {
        await page.evaluate((mode) => { document.documentElement.dataset.theme = mode; }, appearance);
        for (const width of [1722, 1440, 1024, 320]) {
          await page.setViewportSize({ width, height: 900 });
          const geometry = await page.evaluate(() => {
            const box = (selector) => document.querySelector(selector).getBoundingClientRect();
            const heading = document.querySelector('#paper-section-2 h3');
            const terms = document.querySelector('#terminology > table');
            return {
              viewport: innerWidth, overflow: document.documentElement.scrollWidth,
              brand: box('.brand').x, nav: box('.sidebar').x,
              readingWidth: box('#paper').width,
              documentWidth: box('.document-layout').width, topbarWidth: box('.topbar-inner').width,
              railWidth: box('.sidebar').width, gap: box('#paper').x - box('.sidebar').right,
              title: heading.getBoundingClientRect().x,
              prose: heading.nextElementSibling.getBoundingClientRect().x,
              headerDisplay: getComputedStyle(document.querySelector('.paper-head')).display,
              fontSize: parseFloat(getComputedStyle(document.body).fontSize),
              terminologyFits: terms.getBoundingClientRect().right <= innerWidth && terms.scrollWidth <= terms.clientWidth,
              treatment: JSON.stringify({
                body: getComputedStyle(document.body).fontFamily,
                leading: getComputedStyle(document.body).lineHeight,
                heading: getComputedStyle(document.querySelector('h1')).fontFamily,
                spacing: getComputedStyle(document.querySelector('#paper-section-2')).paddingTop,
                radius: getComputedStyle(document.documentElement).getPropertyValue('--paper-radius'),
              }),
            };
          });
          const label = `${template}/${palette}/${appearance}/${width}`;
          assert(geometry.overflow <= width, `${label}: overflow ${JSON.stringify(geometry)}`);
          assert(geometry.terminologyFits, `${label}: terminology table fits the reading column`);
          assert(Math.abs(geometry.title - geometry.prose) < 1, `${label}: subsection offset ${JSON.stringify(geometry)}`);
          if (width > 900) assert(Math.abs(geometry.brand - geometry.nav) < 1, `${label}: header/nav offset`);
          if (width > 900) {
            assert.equal(geometry.railWidth, 210, `${label}: rail width`);
            assert.equal(geometry.gap, 36, `${label}: rail gap`);
          }
          if (width === 1722) {
            assert.equal(geometry.documentWidth, 1560, `${label}: document container`);
            assert.equal(geometry.topbarWidth, 1560, `${label}: header container`);
          }
          if (width >= 1440) {
            assert.equal(geometry.readingWidth, 1040, `${label}: reading frame`);
            treatments.add(geometry.treatment);
          }
          if (width === 320) {
            assert.equal(geometry.headerDisplay, 'block');
            assert(geometry.fontSize >= 16);
          }
        }
        const contrast = await page.evaluate(() => {
          const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
          const rgb = (css) => { ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3); };
          const luminance = (channels) => channels.map((channel) => {
            const value = channel / 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
          }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
          const style = getComputedStyle(document.body), a = luminance(rgb(style.color)), b = luminance(rgb(style.backgroundColor));
          return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
        });
        assert(contrast >= 4.5, `${template}/${palette}/${appearance}: prose contrast ${contrast}`);
      }
      await page.emulateMedia({ media: 'print' });
      assert.equal(await page.locator('.document-layout').evaluate((node) => getComputedStyle(node).display), 'block');
      assert(await page.locator('#deep-target').isVisible());
      assert.equal(await page.locator('body').evaluate((node) => getComputedStyle(node).backgroundColor), 'rgb(255, 255, 255)');
      await page.emulateMedia({ media: 'screen' });
      assert.deepEqual(await page.evaluate(() => window.__paperErrors), []);
    }
    assert.equal(treatments.size, selected.length, `${template}: retain distinct palette typography/spacing treatments`);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
});
