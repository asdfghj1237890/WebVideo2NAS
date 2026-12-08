import { describe, expect, it } from 'vitest';

import '../sidepanelCore.js';

const core = globalThis.WV2NSidepanelCore;

describe('sidepanelCore shared helpers', () => {
  it('exposes pure helpers used by sidepanel.js rendering code', () => {
    expect(core).toBeDefined();
    expect(typeof core.parseTrustedCdnSuffixesInput).toBe('function');
    expect(typeof core.deriveTrustedCdnSuffix).toBe('function');
    expect(typeof core.hostMatchesAnyTrustedSuffix).toBe('function');
    expect(typeof core.formatDuration).toBe('function');
  });

  it('marks clips under a minute as short only when the page also has a long video', () => {
    const row = (url, duration, extra = {}) => ({ url, duration, ...extra });
    const ad = row('ad', 7);
    expect([...core.shortClipUrls([ad, row('episode', 1500)])]).toEqual(['ad']);
    // A page of short clips only keeps its order.
    expect(core.shortClipUrls([ad, row('trailer', 45)]).size).toBe(0);
    // Under 60 s is short; 300 s and longer counts as a long video.
    expect([...core.shortClipUrls([row('a', 59.9), row('b', 60), row('c', 300)])]).toEqual(['a']);
    expect(core.shortClipUrls([ad, row('c', 299)]).size).toBe(0);
    // Live rows and rows without a known length are neither short nor long.
    expect(core.shortClipUrls([ad, row('live', 1500, { isLive: true })]).size).toBe(0);
    expect([...core.shortClipUrls([row('live', 7, { isLive: true }), row('episode', 1500)])]).toEqual([]);
    expect([...core.shortClipUrls([ad, row('b', null), row('c', undefined), row('d', 1500)])]).toEqual(['ad']);
    expect(core.shortClipUrls(null).size).toBe(0);
  });

  it('normalizes trusted CDN inputs without guessing eTLD+1', () => {
    expect(core.parseTrustedCdnSuffixesInput(
      ' https://cdn.example.co.uk/path, .media.example.net\ncdn.example.co.uk '
    )).toEqual(['cdn.example.co.uk', 'media.example.net']);

    expect(core.deriveTrustedCdnSuffix('https://cdn.example.co.uk/video/master.m3u8'))
      .toBe('cdn.example.co.uk');
    expect(core.hostMatchesAnyTrustedSuffix('a.media.example.net', ['.media.example.net']))
      .toBe(true);
  });
});
