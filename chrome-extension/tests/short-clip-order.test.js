import { describe, expect, it } from 'vitest';

import { loadScriptIntoContext } from './helpers/load-script.js';

// A seven-second bumper is detected before the episode, and with no length on
// the tiles it was the one sent. When the page also has a long video, short
// clips now go last, dimmed and labelled, and select-all leaves them out. They
// are never hidden: a length can come from the page, and a page that lies
// about one may only reorder its own tiles.

let listStub;
function makeCtx(rows) {
  listStub = {
    innerHTML: '',
    classList: { toggle() {}, add() {}, remove() {} },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const ctx = loadScriptIntoContext('sidepanel.js', {
    chrome: {
      storage: {
        sync: { get: async () => ({}) },
        local: { get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}) },
        onChanged: { addListener() {} },
      },
      runtime: {
        onMessage: { addListener() {} }, openOptionsPage: () => {},
        sendMessage: async () => {}, lastError: null,
      },
      tabs: {
        query: (_q, cb) => cb([]), onUpdated: { addListener() {} },
        onActivated: { addListener() {} },
      },
    },
    document: {
      addEventListener() {},
      getElementById: (id) => (id === 'detectedUrlsList' ? listStub : null),
      querySelector: () => null, querySelectorAll: () => [],
      // escapeHtml() goes through textContent -> innerHTML, as a browser does.
      createElement: () => {
        let text = '';
        return {
          classList: { add() {} },
          set textContent(value) { text = String(value); },
          get textContent() { return text; },
          get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
        };
      },
      documentElement: { setAttribute() {} }, body: { appendChild() {} },
    },
    window: {}, navigator: { clipboard: {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => [] }),
  });
  ctx.renderQualityChips = () => {};
  ctx.updateBulkBar = () => {};
  ctx.__eval(`detectedUrls = ${JSON.stringify(rows)};`);
  return ctx;
}

// The HTML of one tile, from its opening tag to the next tile. The outer tag
// is `class="tile"` or `class="tile …"`; inner parts are tile-title and so on.
function tileOf(html, url) {
  const starts = [...html.matchAll(/<div class="tile[ "]/g)].map((m) => m.index);
  const at = html.indexOf(`data-url="${url}"`);
  const start = starts.filter((i) => i < at).pop();
  const next = starts.find((i) => i > at);
  return html.slice(start, next);
}

// The bumper reports a higher quality than the episode, so ordering by
// quality alone would list it first.
const bumper = { url: 'https://cdn.example.com/intro/1080p/playlist.m3u8', detectedFormat: 'm3u8', duration: 7 };
const episode = { url: 'https://cdn.example.com/ep/720p/chunklist.m3u8', detectedFormat: 'm3u8', duration: 1500 };
const trailer = { url: 'https://cdn.example.com/trailer/480p/index.m3u8', detectedFormat: 'm3u8', duration: 45 };

describe('short clips on a page with a long video', () => {
  it('sort after the long video even when their quality is higher', () => {
    const ctx = makeCtx([bumper, episode]);
    expect(ctx.sortedDetectedUrls().map((row) => row.url)).toEqual([episode.url, bumper.url]);
  });

  it('are dimmed and labelled but still listed', () => {
    const ctx = makeCtx([bumper, episode]);
    ctx.renderDetectedUrls();
    const html = listStub.innerHTML;
    expect(html.indexOf(`data-url="${episode.url}"`)).toBeLessThan(html.indexOf(`data-url="${bumper.url}"`));
    expect(tileOf(html, bumper.url)).toMatch(/^<div class="tile[^"]*\bshort-clip\b/);
    expect(tileOf(html, bumper.url)).toContain('url.shortClip');
    expect(tileOf(html, episode.url)).not.toContain('short-clip');
    expect(tileOf(html, episode.url)).not.toContain('url.shortClip');
  });

  it('are left out of select-all unless the page has nothing else', () => {
    const ctx = makeCtx([bumper, episode]);
    expect(ctx.bulkSelectTargets([episode, bumper]).map((row) => row.url)).toEqual([episode.url]);
    const shortOnly = makeCtx([bumper, trailer]);
    expect(shortOnly.bulkSelectTargets([bumper, trailer]).map((row) => row.url)).toEqual([bumper.url, trailer.url]);
  });

  it('change nothing on a page of short clips only', () => {
    const ctx = makeCtx([bumper, trailer]);
    ctx.renderDetectedUrls();
    expect(listStub.innerHTML).not.toContain('short-clip');
    expect(ctx.sortedDetectedUrls().map((row) => row.url)).toEqual([bumper.url, trailer.url]);
  });
});
