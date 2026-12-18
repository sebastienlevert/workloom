import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { atlas, base, example, families, fixture, layouts, root, types } from './helpers/paper-fixture.mjs';

const options = { skip: !process.env.PAPER_BROWSER, timeout: 120_000 };

async function browserFor(t) {
  const channel = process.env.PAPER_BROWSER;
  const browser = await chromium.launch({ headless: true, ...(channel === 'chromium' ? {} : { channel }) });
  t.after(() => browser.close());
  return browser;
}

async function contextFor(browser, settings = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...settings });
  await context.addInitScript(() => {
    window.__paperErrors = [];
    window.addEventListener('error', (event) => window.__paperErrors.push(event.message || 'Unknown window error'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async (value) => { window.__paperCopied = value; } },
    });
  });
  return context;
}

async function open(context, file) {
  const page = await context.newPage(), errors = [], requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route(/^https?:/, (route) => { requests.push(route.request().url()); return route.abort(); });
  await page.goto(pathToFileURL(file).href);
  await page.waitForTimeout(100);
  return { page, errors, requests };
}

async function reveal(page, selector) {
  await page.locator(selector).evaluate((node) => {
    for (let parent = node; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true;
  });
}

async function clean(result, frame = result.page) {
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.requests, []);
  assert.deepEqual(await frame.evaluate(() => window.__paperErrors), []);
}

test('all finished layouts keep visible anchors, exact code copy and author-selected palettes offline', options, async (t) => {
  const browser = await browserFor(t);
  for (const template of layouts) {
    const value = fixture(t, 'research-and-investigation', { palette: 'forest', template });
    const context = await contextFor(browser);
    const result = await open(context, value.paper), { page } = result;
    assert.equal(await page.title(), value.fields.TITLE);
    assert.equal(await page.locator('#paper-title').innerText(), value.fields.TITLE);
    assert.equal(await page.locator('meta[name="paper-title"]').getAttribute('content'), value.fields.TITLE);
    assert.equal(await page.locator('meta[property="og:title"]').getAttribute('content'), value.fields.TITLE);
    assert.equal(await page.locator('#paper > section').count(), 5);
    assert.equal(await page.locator('.sidebar .contents-list a').count(), 5);
    assert.equal(await page.locator('meta[name="paper-default-palette"]').getAttribute('content'), 'forest');
    assert.equal(await page.locator('html').getAttribute('data-palette'), 'forest');
    assert.equal(await page.locator('#paper-palette,#paper-reader-persona,#paper-use-default,#paper-chooser-preview,details,footer,.reader-section-controls').count(), 0);
    assert.equal(await page.locator('#depth-one').evaluate((node) => node.tagName), 'SECTION');
    assert(await page.locator('#deep-target').isVisible());
    await page.locator('a[href="#deep-target"]').click();
    assert.equal(new URL(page.url()).hash, '#deep-target');
    assert(await page.locator('#fixture-code [class^="syn-"]').count() > 0);
    await page.locator('#fixture-code').locator('..').getByRole('button', { name: /copy code/i }).click();
    assert.equal(await page.evaluate(() => window.__paperCopied), '{\n  "sample": true\n}');
    const previous = await page.locator('html').getAttribute('data-theme');
    await page.locator('#theme-button').click();
    assert.notEqual(await page.locator('html').getAttribute('data-theme'), previous);
    await clean(result);
    await context.close();
  }
});

test('local browser tab keeps the authored title when a generated paper is opened under another filename', options, async (t) => {
  const browser = await browserFor(t);
  const title = 'What the evidence says & where it stops';
  const value = fixture(t, 'evidence-and-recommendation', { template: 'decision-brief', fields: { TITLE: title } });
  const copy = join(value.directory, '0007-generic-slug.html');
  writeFileSync(copy, readFileSync(value.paper));
  const context = await contextFor(browser, { javaScriptEnabled: false });
  for (const file of [value.paper, copy]) {
    const result = await open(context, file);
    assert.equal(await result.page.title(), title);
    assert.equal(await result.page.getByRole('heading', { name: title, exact: true }).count(), 1);
    assert.equal(await result.page.locator('meta[property="og:title"]').getAttribute('content'), title);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.requests, []);
  }
});

test('author-only previews export defaults and browser-saved copies reopen twice without duplicate controls', options, async (t) => {
  const browser = await browserFor(t);
  for (const template of ['enriched', 'product-story']) {
    const value = fixture(t, 'product-vision', { template });
    const context = await contextFor(browser, { acceptDownloads: true });
    const source = template === 'enriched' ? atlas : join(base, 'assets', 'product-story.html');
    const result = await open(context, source), { page } = result;
    assert.equal(await page.locator('.topbar select').count(), 0);
    await reveal(page, '#paper-default-palette');
    await page.locator('#paper-default-palette').selectOption('festival');
    await page.locator('#paper-set-default').click();
    await reveal(page, '#paper-palette');
    await page.locator('#paper-palette').selectOption('rose');
    await page.locator('#paper-use-default').click();
    assert.equal(await page.locator('#paper-palette').inputValue(), 'festival');
    await reveal(page, '#paper-download-default');
    const pending = page.waitForEvent('download');
    await page.locator('#paper-download-default').click();
    const exported = join(value.directory, 'configured.html');
    await (await pending).saveAs(exported);
    await clean(result);
    let file = exported, previous;
    for (let pass = 0; pass < 3; pass++) {
      const current = await open(context, file);
      assert.equal(await current.page.locator('html').getAttribute('data-palette'), 'festival');
      assert.equal(await current.page.locator('#paper > section').count(), 5);
      const counts = await current.page.evaluate(() => ({
        headings: document.querySelectorAll('.heading-anchor').length,
        tools: document.querySelectorAll('.figure-tools').length,
        code: document.querySelectorAll('.code-panel').length,
        steps: document.querySelectorAll('#fv-steps button').length,
        scenarios: document.querySelectorAll('#fv-scenario option').length,
        gantt: document.querySelectorAll('.rm-mobile-controls').length,
        nestedCode: document.querySelectorAll('.code-panel .code-panel').length,
        repeatedLinks: Array.from(document.querySelectorAll('h2,h3,h4')).filter((node) => node.querySelectorAll(':scope > .heading-anchor').length > 1).length,
      }));
      assert.equal(counts.nestedCode, 0);
      assert.equal(counts.repeatedLinks, 0);
      if (previous) assert.deepEqual(counts, previous);
      previous = counts;
      file = join(value.directory, `saved-${pass}.html`);
      writeFileSync(file, await current.page.content());
      await clean(current);
      await current.page.close();
    }
    await context.close();
    const finished = await open(await contextFor(browser), value.paper);
    const before = await finished.page.locator('.code-panel').count();
    const saved = join(value.directory, 'finished-saved.html');
    writeFileSync(saved, await finished.page.content());
    const reopened = await open(await contextFor(browser), saved);
    assert.equal(await reopened.page.locator('.code-panel').count(), before);
    assert.equal(await reopened.page.locator('details,footer,.reader-section-controls').count(), 0);
    await clean(finished);
    await clean(reopened);
  }
});

test('resizing local and actual sandboxed srcdoc papers emits no window errors; fragments stay in the frame', options, async (t) => {
  const browser = await browserFor(t);
  for (const template of layouts) {
    const value = fixture(t, 'architecture-and-convergence', { template });
    for (const embedded of [false, true]) {
      const context = await contextFor(browser);
      const result = await open(context, value.paper), { page } = result;
      let target = page;
      if (embedded) {
        await page.route('http://127.0.0.1/paper-preview', (route) => route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><iframe sandbox="allow-scripts" style="width:1100px;height:900px"></iframe>',
        }));
        await page.goto('http://127.0.0.1/paper-preview');
        await page.locator('iframe').evaluate((node, source) => { node.srcdoc = source; }, readFileSync(value.paper, 'utf8'));
        await page.waitForTimeout(200);
        target = page.frames().find((frame) => frame.url().startsWith('about:srcdoc'));
        assert(target, 'use a real opaque srcdoc frame, not setContent');
        await target.locator('#paper').waitFor();
      }
      assert.equal(await target.locator('#fixture-diagram .dg-viewport').count(), 1, 'exercise a mounted, observed diagram');
      for (const width of [800, 640, 960, 520, 1040, 390, 720, 1040]) {
        await target.locator('#paper').evaluate((node, width) => {
          node.style.maxWidth = `${width}px`; node.style.width = `${width}px`;
        }, width);
        await page.waitForTimeout(70);
      }
      await target.locator('a[href="#deep-target"]').click();
      assert(target.url().endsWith('#deep-target'), target.url());
      if (embedded) {
        assert(target.url().startsWith('about:srcdoc'));
        assert.equal(page.frames().length, 2);
        assert.equal(page.url(), 'http://127.0.0.1/paper-preview');
      }
      const diagram = target.locator('#fixture-diagram');
      await diagram.getByRole('button', { name: /expand/i }).first().click();
      assert.equal(await target.locator('dialog[open]').count(), 1);
      await page.keyboard.press('Escape');
      await clean(result, target);
      await context.close();
    }
  }
});

test('phone diagrams retain full fit, pinch and expanded view, with a vertical phase roadmap', options, async (t) => {
  const browser = await browserFor(t);
  const context = await contextFor(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  const result = await open(context, atlas), { page } = result;
  await reveal(page, '#component-example-diagram-overview');
  const viewport = page.locator('#component-example-diagram-overview .dg-viewport').first();
  await viewport.scrollIntoViewIfNeeded();
  const box = await viewport.boundingBox();
  assert(box.width <= 390 && box.height > 100, JSON.stringify(box));
  const svg = viewport.locator('svg').first();
  assert(await svg.evaluate((node) => {
    const content = node.getBBox(), camera = node.viewBox.baseVal;
    return camera.x <= content.x && camera.y <= content.y &&
      camera.x + camera.width >= content.x + content.width && camera.y + camera.height >= content.y + content.height;
  }), 'the initial camera contains the complete overview');
  const before = await svg.getAttribute('viewBox'), session = await context.newCDPSession(page);
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x - 35, y, id: 1 }, { x: x + 35, y, id: 2 }] });
  await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 70, y, id: 1 }, { x: x + 70, y, id: 2 }] });
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.notEqual(await svg.getAttribute('viewBox'), before);
  await page.locator('#component-example-diagram-overview').getByRole('button', { name: /expand/i }).first().click();
  const dialog = page.locator('dialog[open]').first();
  assert.equal(await dialog.count(), 1);
  assert((await dialog.boundingBox()).width <= 390);
  await page.keyboard.press('Escape');
  await reveal(page, '#component-horizontal-roadmap');
  const stages = await page.locator('#component-horizontal-roadmap .hr-stage').evaluateAll((nodes) =>
    nodes.filter((node) => node.getBoundingClientRect().height > 0).map((node) => {
      const box = node.getBoundingClientRect(); return { x: box.x, y: box.y };
    }));
  assert(stages.length > 1);
  assert(stages[1].y > stages[0].y);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(100);
  await clean(result);
});

test('native content and source permalinks work without JavaScript; keyboard and print remain readable', options, async (t) => {
  const browser = await browserFor(t);
  for (const template of layouts) {
    const value = fixture(t, 'delivery-roadmap', { palette: 'forest', template });
    const plain = await open(await contextFor(browser, { javaScriptEnabled: false, viewport: { width: 320, height: 740 } }), value.paper);
    const termTable = plain.page.locator('#terminology').getByRole('table');
    assert.deepEqual(await termTable.getByRole('columnheader').allInnerTexts(), ['Term', 'Definition']);
    assert.equal(await termTable.getByRole('rowheader').getAttribute('id'), 'fixture-term');
    assert.equal(await termTable.getByRole('cell').getAttribute('id'), 'fixture-definition');
    assert(await termTable.evaluate(node => node.getBoundingClientRect().right <= innerWidth &&
      node.scrollWidth <= node.clientWidth));
    assert(await plain.page.locator('#deep-target').isVisible());
    await plain.page.locator('a[href="#deep-target"]').click();
    assert.equal(new URL(plain.page.url()).hash, '#deep-target');
    assert.match(await plain.page.locator('body').evaluate((node) => getComputedStyle(node).fontFamily), /Georgia/);
    const result = await open(await contextFor(browser, { reducedMotion: 'reduce', viewport: { width: 430, height: 932 } }), value.paper);
    await result.page.keyboard.press('Tab');
    assert.equal(await result.page.locator(':focus').getAttribute('href'), '#paper');
    await result.page.keyboard.press('Enter');
    assert.equal(new URL(result.page.url()).hash, '#paper');
    await result.page.getByRole('link', { name: 'Fixture definition' }).focus();
    await result.page.keyboard.press('Enter');
    assert.equal(new URL(result.page.url()).hash, '#fixture-definition');
    await result.page.emulateMedia({ media: 'print' });
    assert(await result.page.locator('#paper').isVisible());
    assert(await result.page.locator('#deep-target').isVisible());
    assert(await result.page.locator('#terminology').getByRole('table').isVisible());
    await clean(result);
  }
});

test('Product story examples use working keyboard tabs and stay labelled as synthetic', options, async (t) => {
  const browser = await browserFor(t);
  const result = await open(await contextFor(browser), join(base, 'assets', 'product-story.html'));
  await reveal(result.page, '#component-example-story-product-concept');
  await result.page.locator('#story-tab-author').focus();
  await result.page.keyboard.press('ArrowRight');
  assert.equal(await result.page.locator('#story-tab-evidence').getAttribute('aria-selected'), 'true');
  assert(await result.page.locator('#story-panel-evidence').isVisible());
  assert.match(await result.page.locator('#story-panel-evidence').innerText(), /synthetic sample evidence/);
  await clean(result);
});

function screenshotDirectory(setting) {
  if (!process.env[setting]) return undefined;
  const output = resolve(root, process.env[setting]);
  const path = relative(root, output);
  assert(path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path), 'Keep screenshots inside this checkout.');
  mkdirSync(output, { recursive: true });
  return output;
}

test('the offline chooser selects all types and layouts and applies one theme across six previews', options, async (t) => {
  const browser = await browserFor(t);
  async function chooser(colorScheme) {
    const context = await contextFor(browser, { colorScheme, reducedMotion: 'reduce' });
    const result = await open(context, join(base, 'assets', 'layout-comparison.html')), { page } = result;
    const frames = layouts.map(template => {
      const sample = page.locator(`#layout-${template}`);
      return { sample, frame: sample.frameLocator('iframe'), template };
    });
    return {
      result, page, frames, theme: page.getByLabel('Theme for all previews'),
      type: page.getByLabel('Paper type'), layout: page.getByLabel('Visual layout'), command: page.locator('#draft-command'),
    };
  }
  const light = await chooser('light');
  const { page, theme, type, layout, command, frames } = light;
  const themes = JSON.parse(readFileSync(join(base, 'references', 'theme-presets.json'), 'utf8')).presets;
  const screenshots = screenshotDirectory('PAPER_CHOOSER_SCREENSHOTS');
  assert.deepEqual(await theme.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), themes.map(item => item.id));
  assert.equal(await type.locator('option').count(), types.length);
  assert.equal(await layout.locator('option').count(), layouts.length);
  assert.equal(await page.locator('iframe').count(), layouts.length);
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus-visible').getAttribute('id'), 'chooser-theme');
  assert.equal(await theme.evaluate(node => getComputedStyle(node).outlineStyle), 'solid');
  await page.keyboard.press('End');
  assert.equal(await theme.inputValue(), 'citrus');
  for (const item of types) {
    await type.selectOption(item.id);
    assert.equal(await type.locator('option:checked').innerText(), item.name);
    assert.equal(await page.locator('#type-outcome').innerText(), item.outcome);
    assert.match(await command.innerText(), new RegExp(`--type ${item.id} `));
  }
  const sampleText = new Set();
  for (const { template, sample, frame } of frames) {
    await layout.selectOption(template);
    assert.match(await command.innerText(), new RegExp(`--template ${template} `));
    assert.equal(await page.locator('.sample[data-selected]').getAttribute('id'), `layout-${template}`);
    await sample.locator('iframe').scrollIntoViewIfNeeded();
    await frame.locator('html[data-palette="citrus"]').waitFor();
    assert.equal(await frame.locator('#paper-title').innerText(), example.TITLE);
    sampleText.add((await frame.locator('#paper').textContent()).replace(/\s+/g, ' ').trim());
    assert.equal(await frame.locator('html').getAttribute('data-template-variant'), template === 'enriched' ? null : template);
    assert.equal(await frame.locator('meta[name="paper-default-palette"]').getAttribute('content'), 'azure');
    assert.equal(await frame.locator('#component-library,#paper-palette').count(), 0);
  }
  assert.equal(sampleText.size, 1, 'compare the same content in all six previews');
  const dark = await chooser('dark');
  for (const { sample, frame } of dark.frames) {
    await sample.locator('iframe').scrollIntoViewIfNeeded();
    await frame.locator('html[data-theme="dark"]').waitFor();
  }
  for (const [appearance, current] of [['light', light], ['dark', dark]]) {
    const { result, page, theme, command, frames } = current;
    const newPaint = new Set();
    for (const palette of themes) {
      await theme.selectOption(palette.id);
      assert.match(await command.innerText(), new RegExp(`--palette ${palette.id}$`));
      for (const { frame } of frames) {
        await frame.locator(`html[data-palette="${palette.id}"][data-theme="${appearance}"]`).waitFor();
        if (palette[appearance]) {
          const actual = await frame.locator('html').evaluate((node) =>
            getComputedStyle(node).getPropertyValue('--cp-bg').trim());
          assert.equal(actual, palette[appearance].bg);
          newPaint.add(actual);
          for (const selector of ['#paper-title', '.dek', '#sources a[href="#route-matrix"]']) {
            assert((await signatureContrast(frame, selector)) >= 4.5, `${palette.id}/${appearance}: ${selector} contrast`);
          }
        }
      }
    }
    assert.equal(newPaint.size, themes.filter(palette => palette[appearance]).length);
    const currentTheme = appearance === 'light' ? 'electric' : 'festival';
    await theme.selectOption(currentTheme);
    for (const { frame } of frames) {
      await frame.locator(`html[data-palette="${currentTheme}"][data-theme="${appearance}"]`).waitFor();
      await clean(result, frame.locator('html'));
    }
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    if (screenshots) await page.screenshot({ animations: 'disabled', path: join(screenshots, `chooser-${appearance}-desktop.png`) });
  }

  await dark.page.setViewportSize({ width: 320, height: 780 });
  assert(await dark.page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches));
  assert.equal(await dark.page.evaluate(() => document.documentElement.scrollWidth), 320);
  const positions = await dark.page.locator('.sample').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
  assert(positions.every((node, i) => !i || (node.x === positions[0].x && node.y >= positions[i - 1].bottom)));
  if (screenshots) await dark.page.screenshot({ animations: 'disabled', path: join(screenshots, 'chooser-dark-phone.png') });

  const link = frames.find(({ template }) => template === 'evidence-atlas').sample.getByRole('link', { name: 'Inspect the exhibits' });
  await link.click();
  assert.equal(new URL(page.url()).hash, '#exhibit-pair');
  assert.equal(await page.locator('html').getAttribute('data-palette'), 'azure');
  assert.equal(await page.locator('#chooser-theme,#paper-palette').count(), 0);
  assert(await page.locator('#exhibit-pair').isVisible());
  await clean(light.result);
  await clean(dark.result);
});

const signatures = {
  'editorial-journal': { area: '#scope', pair: ['.journal-copy', '.journal-aside'], text: '.journal-aside p' },
  'evidence-atlas': { area: '#summary', phoneArea: '#exhibit-pair', pair: ['#exhibit-before', '#exhibit-after'], text: '#exhibit-before figcaption' },
  'decision-brief': { area: '#route-options', pair: ['#route-matrix', '.brief-bands'], text: '.brief-bands p' },
  'field-notes': { area: '#route-trace', pair: ['.field-boundary', '.field-steps'], text: '.field-note' },
};

async function measure(page, signature) {
  return page.evaluate(({ pair }) => {
    const box = (selector) => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    };
    const heading = getComputedStyle(document.querySelector('h1'));
    return {
      headline: { family: heading.fontFamily, size: parseFloat(heading.fontSize), weight: heading.fontWeight },
      title: box('h1'), lead: box('.dek'), metadata: box('.metadata'),
      sectionHeading: box('#paper-section-1 > h2'), sectionCopy: box('#paper-section-1 .paper-family-copy'),
      signature: pair.map(box), overflow: document.documentElement.scrollWidth,
    };
  }, signature);
}

async function signatureContrast(page, text) {
  return page.locator(text).first().evaluate((node) => {
    const ctx = document.createElement('canvas').getContext('2d');
    const rgb = (css) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    const foreground = rgb(getComputedStyle(node).color);
    let background;
    for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
      background = rgb(getComputedStyle(ancestor).backgroundColor);
      if (background[3] === 255) break;
    }
    const luminance = (channels) => channels.slice(0, 3).map((channel) => {
      const value = channel / 255;
      return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
    }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    const a = luminance(foreground), b = luminance(background);
    return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  });
}

test('matched finished papers have four distinct compositions, with visible static signatures', options, async (t) => {
  const browser = await browserFor(t);
  const viewport = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };
  const context = await contextFor(browser, { viewport, colorScheme: 'light', reducedMotion: 'reduce' });
  const staticContext = await contextFor(browser, { viewport: phone, javaScriptEnabled: false });
  const output = screenshotDirectory('PAPER_SCREENSHOTS');
  const comparisons = {}, screenshots = [];
  let originalText, originalAnchors;
  for (const template of families) {
    const value = fixture(t, 'research-and-investigation', { template, fields: example, exactFields: true });
    const signature = signatures[template];
    const result = await open(context, value.paper), { page } = result;
    const capture = async (label, size, area) => {
      if (area) await page.locator(area).evaluate((node) => {
        window.scrollTo({ top: window.scrollY + node.getBoundingClientRect().top - 130, behavior: 'instant' });
      });
      if (area) assert(await page.locator(area).evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        return bounds.top >= 0 && bounds.top < innerHeight - 100;
      }), `${template}: screenshot includes the visible signature`);
      const filename = `${template}-${label}.png`;
      const image = await page.screenshot({ animations: 'disabled', path: join(output || value.directory, filename) });
      assert.equal(image.readUInt32BE(16), size.width);
      assert.equal(image.readUInt32BE(20), size.height);
      screenshots.push(filename);
    };
    const main = page.locator('#paper');
    const text = (await main.textContent()).replace(/\s+/g, ' ').trim();
    const anchors = await main.locator('[id]').evaluateAll((nodes) => nodes.map((node) => node.id));
    if (originalText) {
      assert.equal(text, originalText, `${template}: do not change authored text`);
      assert.deepEqual(anchors, originalAnchors);
    } else {
      originalText = text;
      originalAnchors = anchors;
    }
    assert.equal(await page.locator('html').getAttribute('data-palette'), 'azure');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    assert(await page.locator(signature.area).isVisible());
    const desktop = await measure(page, signature);
    const [first, second] = desktop.signature;
    if (template === 'decision-brief') {
      assert(first.x === second.x && second.y > first.y, 'matrix followed by action/risk bands');
      assert(await page.locator('.brief-bands p').first().evaluate((node) => getComputedStyle(node).borderLeftWidth !== '0px'));
    } else {
      assert(second.x > first.x && Math.abs(first.y - second.y) < 40, `${template}: visible parallel signature regions`);
    }
    if (template === 'evidence-atlas') {
      assert(desktop.lead.x > desktop.title.x && desktop.sectionCopy.x > desktop.sectionHeading.x);
      await page.locator('.atlas-index a').last().click();
      assert.equal(new URL(page.url()).hash, '#exhibit-after');
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    }
    const contrast = { light: await signatureContrast(page, signature.text) };
    await capture('desktop', viewport);
    await capture('signature', viewport, signature.area);
    await page.locator('#theme-button').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    contrast.dark = await signatureContrast(page, signature.text);
    assert(contrast.light >= 4.5 && contrast.dark >= 4.5, `${template}: signature contrast ${JSON.stringify(contrast)}`);
    await page.locator('#theme-button').click();
    await page.setViewportSize(phone);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    const mobile = await measure(page, signature);
    assert.equal(mobile.overflow, phone.width);
    assert(mobile.signature[1].y >= mobile.signature[0].y + mobile.signature[0].height - 1, `${template}: signature stacks in reading order`);
    await capture('phone', phone);
    await capture('phone-signature', phone, signature.phoneArea || signature.area);
    await page.locator('#contents-button').click();
    const contents = page.locator('#contents-dialog');
    assert(await contents.isVisible());
    await contents.locator('a[href="#paper-section-5"]').click();
    assert(!await contents.isVisible());
    assert.equal(new URL(page.url()).hash, '#paper-section-5');
    await page.locator('#back-top').waitFor();
    await page.waitForFunction(() => parseFloat(document.querySelector('.progress-fill').style.transform.slice(7)) > .2);
    await page.locator('#back-top').click();
    assert.equal(await page.evaluate(() => scrollY), 0, 'reduced-motion back-to-top jumps immediately');
    const saved = join(value.directory, 'browser-saved.html');
    writeFileSync(saved, await page.content());
    const reopened = await open(context, saved);
    assert.equal(await reopened.page.locator('.heading-anchor').count(), await page.locator('.heading-anchor').count());
    assert.equal(await reopened.page.locator('#contents-button').count(), 1);
    await reopened.page.locator('#sources a[href="#route-matrix"]').click();
    assert.equal(new URL(reopened.page.url()).hash, '#route-matrix');
    await clean(reopened);
    await reopened.page.close();
    await page.emulateMedia({ media: 'print' });
    assert(!await page.locator('.topbar').isVisible());
    assert(await page.locator('#source-register').isVisible());
    assert(await page.locator(signature.area).isVisible());
    const pdf = await page.pdf({ format: 'A4' });
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    await clean(result);
    await page.close();
    const staticPaper = await open(staticContext, value.paper);
    assert(await staticPaper.page.locator(signature.area).isVisible());
    assert(await staticPaper.page.locator('#route-trace ol').isVisible(), 'ordered text remains available without script');
    await staticPaper.page.locator('#sources a[href="#route-matrix"]').click();
    assert.equal(new URL(staticPaper.page.url()).hash, '#route-matrix');
    assert.deepEqual(staticPaper.errors, []);
    assert.deepEqual(staticPaper.requests, []);
    await staticPaper.page.close();
    comparisons[template] = { desktop, mobile, contrast };
  }
  const pairs = [];
  for (const [index, left] of families.entries()) {
    for (const right of families.slice(index + 1)) {
      const a = comparisons[left].desktop, b = comparisons[right].desktop;
      const field = (m) => [m.lead.x - m.title.x, m.lead.y - m.title.y, m.metadata.y - m.title.y,
        m.sectionCopy.x - m.sectionHeading.x, m.sectionHeading.y, m.signature[1].x - m.signature[0].x];
      assert.notEqual(a.headline.family, b.headline.family, `${left} vs ${right}: typography`);
      assert(field(a).some((value, i) => Math.abs(value - field(b)[i]) >= 24), `${left} vs ${right}: measured composition`);
      pairs.push([left, right]);
    }
  }
  if (output) writeFileSync(join(output, 'comparison.json'), JSON.stringify({
    browser: browser.version(), viewport, phone, palette: 'azure', appearance: 'light', screenshots, comparisons, pairs,
  }, null, 2));
});
