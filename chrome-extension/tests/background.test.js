import { describe, expect, it } from 'vitest';

import { loadScriptIntoContext } from './helpers/load-script.js';

function makeChromeStub() {
  const onMessageListeners = [];
  return {
    runtime: {
      sendMessage: () => {},
      lastError: null,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
      __onMessageListeners: onMessageListeners,
      openOptionsPage: () => {},
      getManifest: () => ({ version: '0.0.0' }),
    },
    storage: {
      sync: {
        get: (_keys, cb) => cb({}),
        set: async () => {},
      },
      local: {
        set: async () => {},
        get: async () => ({}),
      },
      onChanged: { addListener: () => {} },
    },
    webRequest: {
      onBeforeRequest: { addListener: () => {} },
      onSendHeaders: { addListener: () => {} },
      onHeadersReceived: { addListener: () => {} },
    },
    action: {
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
      onClicked: { addListener: () => {} },
    },
    tabs: {
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onActivated: { addListener: () => {} },
      query: (_q, cb) => cb([]),
      get: (_id, cb) => cb({ id: _id, url: 'https://page.example/watch' }),
    },
    webNavigation: {
      onCommitted: { addListener: () => {} },
    },
    contextMenus: {
      create: () => {},
      onClicked: { addListener: () => {} },
    },
    notifications: {
      create: () => {},
    },
    sidePanel: {
      open: async () => {},
    },
    cookies: {
      getAll: async () => [],
    },
  };
}

function withFixedNow(ctx, nowMs) {
  ctx.Date = class extends Date {
    static now() {
      return nowMs;
    }
  };
}

describe('background.js pure helpers', () => {
  it('does not let play events in any frame unlock unrelated rows', () => {
    const ctx = loadScriptIntoContext('background.js', { chrome: makeChromeStub() });
    ctx.registerDetectedUrl({ tabId: 5, url: 'https://cdn.example/master.m3u8' });
    ctx.updateTabPlaybackState(5, { videoElementId: 'ad', timestamp: Date.now() }, { frameId: 7 }, true);
    expect(ctx.getSortedUrlsForTab(5)[0].pagePlaybackStarted).toBeUndefined();
    expect(ctx.getSortedUrlsForTab(5)[0].playbackObserved).toBeUndefined();
  });
  it('matches declared playback, keeps advisory fragment rows, and clears evidence on navigation', () => {
    const chrome = makeChromeStub(); let onRequest, onNavigation;
    chrome.webRequest.onBeforeRequest.addListener = fn => { onRequest = fn; };
    chrome.webNavigation.onCommitted.addListener = fn => { onNavigation = fn; };
    const ctx = loadScriptIntoContext('background.js', { chrome, fetch: async () => ({ ok: true, json: async () => ({}) }) });
    const segment = 'https://media.example/range/part.mp4?range=1-99';
    const manifest = 'https://cdn.example/playlist/media.m3u8';
    // The request arrives before inject.js finishes parsing the response.
    onRequest({ tabId: 7, url: segment, type: 'xmlhttprequest' });
    let offerAnswer;
    for (const listener of chrome.runtime.__onMessageListeners) listener({
      action: 'manifestDetected', url: manifest, format: 'm3u8', pageUrl: 'https://page.example/watch',
      bodyOffered: true,
    }, { tab: { id: 7 }, frameId: 0 }, (answer) => { offerAnswer = answer; });
    expect(typeof offerAnswer.bodyTicket).toBe('string');
    for (const listener of chrome.runtime.__onMessageListeners) listener({
      action: 'manifestBody', url: manifest, ticket: offerAnswer.bodyTicket,
      manifestText: `#EXTM3U\n#EXTINF:4,\n${segment}\n`,
    }, { tab: { id: 7 }, frameId: 0 }, () => {});
    const rows = ctx.__eval('currentTabUrls[7]');
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.url === manifest).playbackObserved).toBe(true);
    expect(rows.find(r => r.url === segment).hlsSegmentHint).toBe(true);
    onRequest({ tabId: 7, url: segment, type: 'xmlhttprequest' });
    expect(ctx.__eval('currentTabUrls[7].length')).toBe(2);
    onNavigation({ tabId: 7, frameId: 0 });
    expect(ctx.__eval(`hlsPlaybackTracker.evidence(7, '${manifest}')`)).toBe(0);
  });
  it('parses a page body only with an unused ticket issued to the same frame and URL', () => {
    const chrome = makeChromeStub(); let onRequest;
    chrome.webRequest.onBeforeRequest.addListener = fn => { onRequest = fn; };
    const ctx = loadScriptIntoContext('background.js', { chrome, fetch: async () => ({ ok: true, json: async () => ({}) }) });
    const segment = 'https://media.example/part.mp4';
    const manifest = 'https://cdn.example/media.m3u8';
    const send = (message, frameId = 0) => {
      let answer;
      for (const listener of chrome.runtime.__onMessageListeners) listener(message, { tab: { id: 9 }, frameId }, (a) => { answer = a; });
      return answer;
    };
    const offer = () => send({ action: 'manifestDetected', url: manifest, format: 'm3u8', bodyOffered: true }).bodyTicket;
    const body = (ticket, frameId = 0, url = manifest) => send({
      action: 'manifestBody', url, ticket, manifestText: `#EXTM3U\n#EXTINF:4,\n${segment}\n`,
    }, frameId);
    const evidence = () => ctx.__eval(`hlsPlaybackTracker.evidence(9, '${manifest}')`);
    onRequest({ tabId: 9, url: segment, type: 'xmlhttprequest' });
    body(undefined);
    body('not-a-ticket');
    const ticket = offer();
    body(ticket, 3);
    body(ticket, 0, 'https://cdn.example/other.m3u8');
    expect(evidence()).toBe(0);
    body(ticket);
    expect(evidence()).toBeGreaterThan(0);
    ctx.__eval('hlsPlaybackTracker.clearTab(9)');
    onRequest({ tabId: 9, url: segment, type: 'xmlhttprequest' });
    body(ticket);
    expect(evidence()).toBe(0);
    // The burst was 8 tokens and one is spent: seven more offers get tickets.
    const tickets = Array.from({ length: 9 }, offer);
    expect(tickets.filter((t) => typeof t === 'string')).toHaveLength(7);
  });
  function postPlaylist(chrome, tabId, url, manifestText) {
    const send = (message) => {
      let answer;
      for (const listener of chrome.runtime.__onMessageListeners) {
        listener(message, { tab: { id: tabId }, frameId: 0 }, (a) => { answer = a; });
      }
      return answer;
    };
    const { bodyTicket } = send({ action: 'manifestDetected', url, format: 'm3u8', bodyOffered: true });
    send({ action: 'manifestBody', url, ticket: bodyTicket, manifestText });
  }
  function panelRows(ctx, tabId) {
    return ctx.enrichWithThumbnails(ctx.__eval(`currentTabUrls[${tabId}]`), tabId);
  }
  it('fills lengths from ticketed page bodies when the extension cannot fetch the playlist', async () => {
    const chrome = makeChromeStub();
    // Some CDNs refuse the extension's own request (it carries its Origin).
    const ctx = loadScriptIntoContext('background.js', { chrome, fetch: async () => ({ ok: false, status: 403 }) });
    const lengths = (tabId) => Object.fromEntries(
      panelRows(ctx, tabId).map((row) => [row.url.split('/').pop(), row.duration ?? null]),
    );
    const masterText = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\n1080p/chunklist.m3u8\n';
    const mediaText = '#EXTM3U\n#EXTINF:6.0,\na.ts\n#EXTINF:1.5,\nb.ts\n#EXT-X-ENDLIST\n';
    // A master's body can arrive before or after its variant's.
    for (const [tabId, order] of [[11, ['master', 'media']], [12, ['media', 'master']]]) {
      const urls = {
        master: `https://cdn.example/${tabId}/playlist.m3u8`,
        media: `https://cdn.example/${tabId}/1080p/chunklist.m3u8`,
      };
      for (const url of Object.values(urls)) {
        ctx.registerDetectedUrl({ tabId, url });
        await ctx.probeVideoMeta({ url, detectedFormat: 'm3u8' }, tabId);
      }
      expect(lengths(tabId)).toEqual({ 'playlist.m3u8': null, 'chunklist.m3u8': null });
      for (const which of order) postPlaylist(chrome, tabId, urls[which], which === 'master' ? masterText : mediaText);
      expect(lengths(tabId)).toEqual({ 'playlist.m3u8': 7.5, 'chunklist.m3u8': 7.5 });
    }
  });
  it('keeps probed lengths and keeps page-posted lengths in their own tab', async () => {
    const chrome = makeChromeStub(); let onNavigation;
    chrome.webNavigation.onCommitted.addListener = (fn) => { onNavigation = fn; };
    const probed = 'https://cdn.example/probed.m3u8';
    const shared = 'https://cdn.example/shared.m3u8';
    const live = 'https://cdn.example/live.m3u8';
    const ctx = loadScriptIntoContext('background.js', {
      chrome,
      fetch: async (url) => (String(url) === probed
        ? { ok: true, text: async () => '#EXTM3U\n#EXTINF:100,\na.ts\n#EXT-X-ENDLIST\n' }
        : { ok: false, status: 403 }),
    });
    for (const [tabId, url] of [[13, probed], [13, shared], [13, live], [14, shared]]) {
      ctx.registerDetectedUrl({ tabId, url });
      await ctx.probeVideoMeta({ url, detectedFormat: 'm3u8' }, tabId);
    }
    const sevenSeconds = '#EXTM3U\n#EXTINF:7,\na.ts\n#EXT-X-ENDLIST\n';
    postPlaylist(chrome, 13, probed, sevenSeconds);
    postPlaylist(chrome, 13, shared, sevenSeconds);
    postPlaylist(chrome, 13, live, '#EXTM3U\n#EXTINF:4,\na.ts\n');
    const row = (tabId, url) => panelRows(ctx, tabId).find((r) => r.url === url);
    expect(row(13, probed).duration).toBe(100);
    expect(row(13, shared).duration).toBe(7);
    expect(row(13, live).isLive).toBe(true);
    expect(row(14, shared).duration).toBeUndefined();
    // Navigating the tab drops its page-posted lengths with its rows.
    onNavigation({ tabId: 13, frameId: 0 });
    ctx.registerDetectedUrl({ tabId: 13, url: shared });
    expect(row(13, shared).duration).toBeUndefined();
  });
  it('probes an HLS master through its first listed variant', async () => {
    const master = 'https://cdn.example/master.m3u8';
    const fetched = [];
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async (url) => {
        fetched.push(String(url));
        return {
          ok: true,
          text: async () => (String(url) === master
            ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n#not-a-uri\n#EXT-X-STREAM-INF:BANDWIDTH=2\r\nhi/index.m3u8\r\n'
            : '#EXTM3U\r\n#EXTINF:10.5,\r\na.ts\r\n#EXTINF:2,\r\nb.ts\r\n#EXT-X-ENDLIST\r\n'),
        };
      },
    });
    ctx.registerDetectedUrl({ tabId: 15, url: master });
    await ctx.probeVideoMeta({ url: master, detectedFormat: 'm3u8' }, 15);
    expect(fetched).toEqual([master, 'https://cdn.example/hi/index.m3u8']);
    expect(panelRows(ctx, 15)[0].duration).toBe(12.5);
  });
  it('isCandidateVideoUrl accepts m3u8/mpd/mp4/mov and rejects obvious non-video', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });

    expect(ctx.isCandidateVideoUrl('https://a/b/c.m3u8')).toBe(true);
    expect(ctx.isCandidateVideoUrl('https://a/b/c.mpd')).toBe(true);
    expect(ctx.isCandidateVideoUrl('https://a/b/manifest.mpd?token=abc')).toBe(true);
    expect(ctx.isCandidateVideoUrl('https://a/b/c.mp4')).toBe(true);
    expect(ctx.isCandidateVideoUrl('https://a/b/c.mov')).toBe(true);
    expect(ctx.isCandidateVideoUrl('https://lurl6.lurl.cc/20260501/abc.mov')).toBe(true);

    // segments
    expect(ctx.isCandidateVideoUrl('https://a/b/seg0001.ts')).toBe(false);
    expect(ctx.isCandidateVideoUrl('https://a/b/seg0001.m4s')).toBe(false);

    // false positives
    expect(ctx.isCandidateVideoUrl('https://a/b/preview_720p.mp4.jpg')).toBe(false);
    expect(ctx.isCandidateVideoUrl('https://a/b/playlist.m3u8.png')).toBe(false);
    expect(ctx.isCandidateVideoUrl('https://a/b/token/playlist.m3u8/key_b5000000.m3u8key')).toBe(false);
    expect(ctx.isCandidateVideoUrl('https://a/b/app.js?video=1.mp4')).toBe(false);
    expect(ctx.isCandidateVideoUrl('https://a/b/preview.mov.jpg')).toBe(false);
  });

  it('registers paired JSON DASH tracks as one MPD tile and refreshes signed URLs by stable key', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    const base = {
      pageUrl: 'https://page.example/watch',
      duration: 120,
      video: {
        url: 'https://cdn.example.com/video-1080.m4s?token=old',
        mimeType: 'video/mp4',
        codecs: 'avc1.640028',
        width: 1920,
        height: 1080,
      },
      audio: {
        url: 'https://cdn.example.com/audio.m4s?token=old',
        mimeType: 'audio/mp4',
        codecs: 'mp4a.40.2',
      },
    };
    expect(ctx.registerDirectDashDetection(7, base)).toBe(true);
    expect(ctx.registerDirectDashDetection(7, {
      ...base,
      video: { ...base.video, url: 'https://cdn.example.com/video-1080.m4s?token=fresh' },
      audio: { ...base.audio, url: 'https://cdn.example.com/audio.m4s?token=fresh' },
    })).toBe(true);

    const rows = ctx.__eval('currentTabUrls[7]');
    expect(rows).toHaveLength(1);
    expect(rows[0].detectedFormat).toBe('mpd');
    expect(rows[0].qualityHeight).toBe(1080);
    expect(rows[0].url).toContain('token=fresh');
    expect(rows[0].directDash.audio.url).toContain('token=fresh');
  });

  it('scopes detected DASH metadata and titles to the source tab', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    const sharedUrl = 'https://cdn.example.com/video.m4s?shared=1';
    ctx.__eval(`
      currentTabUrls[7] = [{
        url: ${JSON.stringify(sharedUrl)},
        pageTitle: 'Tab Seven',
        detectedFormat: 'mpd',
        directDash: { audio: { url: 'https://cdn.example.com/audio-a.m4s' } },
      }];
      currentTabUrls[8] = [{
        url: ${JSON.stringify(sharedUrl)},
        pageTitle: 'Tab Eight',
        detectedFormat: 'mpd',
        directDash: { audio: { url: 'https://cdn.example.com/audio-b.m4s' } },
      }];
    `);

    expect(ctx.getDetectedUrlInfo(sharedUrl, 7).directDash.audio.url).toContain('audio-a');
    expect(ctx.getDetectedUrlInfo(sharedUrl, 8).directDash.audio.url).toContain('audio-b');
    expect(ctx.getDetectedUrlInfo(sharedUrl, 9)).toBe(null);
    expect(ctx.getStoredPageTitle(sharedUrl, 7)).toBe('Tab Seven');
    expect(ctx.getStoredPageTitle(sharedUrl, 8)).toBe('Tab Eight');
  });

  it('does not use shared DASH audio to select every quality, including request-before-detection races', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    const audio = { url: 'https://cdn.example.com/audio.m4s?sig=1', mimeType: 'audio/mp4' };
    ctx.rememberRecentDirectDashTrackRequest({
      tabId: 7,
      url: 'https://cdn.example.com/audio.m4s?sig=played-before-detection',
    });
    for (const height of [1080, 720]) {
      ctx.registerDirectDashDetection(7, {
        pageUrl: 'https://page.example/watch',
        video: { url: `https://cdn.example.com/video-${height}.m4s?sig=1`, mimeType: 'video/mp4', height },
        audio,
      });
    }

    const matches = ctx.markExistingDirectDashPlaybackFromTrack({
      tabId: 7,
      url: 'https://cdn.example.com/audio.m4s?sig=refreshed',
    });
    expect(matches).toHaveLength(0);
    expect(ctx.__eval('currentTabUrls[7].every((row) => !row.playbackObserved)')).toBe(true);

    const videoMatches = ctx.markExistingDirectDashPlaybackFromTrack({
      tabId: 7,
      url: 'https://cdn.example.com/video-720.m4s?sig=played',
    });
    expect(videoMatches).toHaveLength(1);
    expect(videoMatches[0].qualityHeight).toBe(720);
    expect(ctx.__eval('currentTabUrls[7].find((row) => row.qualityHeight === 1080).playbackObserved')).not.toBe(true);
    expect(ctx.__eval('currentTabUrls[7].find((row) => row.qualityHeight === 720).playbackObserved')).toBe(true);
  });

  it('uses DASH audio as weak playback evidence when the tab has one video candidate', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    ctx.registerDirectDashDetection(7, {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://cdn.example.com/video-1080.m4s?sig=1',
        mimeType: 'video/mp4',
        height: 1080,
      },
      audio: {
        url: 'https://cdn.example.com/audio.m4s?sig=1',
        mimeType: 'audio/mp4',
      },
    });

    const matches = ctx.markExistingDirectDashPlaybackFromTrack({
      tabId: 7,
      url: 'https://cdn.example.com/audio.m4s?sig=played',
    });
    expect(matches).toHaveLength(1);
    expect(matches[0].qualityHeight).toBe(1080);
    expect(ctx.__eval('currentTabUrls[7][0].playbackObserved')).toBe(true);
  });

  it('backfills weak audio evidence when audio starts before the sole JSON candidate', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    ctx.rememberRecentDirectDashTrackRequest({
      tabId: 7,
      url: 'https://cdn.example.com/audio.m4s?sig=played-before-json',
    });
    ctx.registerDirectDashDetection(7, {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://cdn.example.com/video.m4s?qn=1080&sig=fresh',
        mimeType: 'video/mp4',
        height: 1080,
      },
      audio: {
        url: 'https://cdn.example.com/audio.m4s?sig=fresh',
        mimeType: 'audio/mp4',
      },
    });

    expect(ctx.__eval('currentTabUrls[7][0].playbackObserved')).toBe(true);
    expect(ctx.__eval('currentTabUrls[7][0].directDashPlaybackEvidence')).toBe('audio');
  });

  it('uses the exact query to distinguish qualities sharing one m4s path', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    const audio = { url: 'https://cdn.example.com/audio.m4s?sig=1', mimeType: 'audio/mp4' };
    for (const height of [1080, 720]) {
      ctx.registerDirectDashDetection(7, {
        pageUrl: 'https://page.example/watch',
        video: {
          url: `https://cdn.example.com/video.m4s?quality=${height}&sig=shared`,
          mimeType: 'video/mp4',
          height,
        },
        audio,
      });
    }

    const matches = ctx.markExistingDirectDashPlaybackFromTrack({
      tabId: 7,
      url: 'https://cdn.example.com/video.m4s?quality=720&sig=shared',
    });
    expect(matches).toHaveLength(1);
    expect(matches[0].qualityHeight).toBe(720);
    expect(ctx.__eval('currentTabUrls[7].find((row) => row.qualityHeight === 1080).playbackObserved')).not.toBe(true);
  });

  it('revokes provisional path evidence when a later JSON candidate owns the same path', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    ctx.rememberRecentDirectDashTrackRequest({
      tabId: 7,
      url: 'https://cdn.example.com/video.m4s?quality=720&sig=shared',
    });
    const audio = { url: 'https://cdn.example.com/audio.m4s?sig=1', mimeType: 'audio/mp4' };

    ctx.registerDirectDashDetection(7, {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://cdn.example.com/video.m4s?quality=1080&sig=shared',
        mimeType: 'video/mp4',
        height: 1080,
      },
      audio,
    });
    expect(ctx.__eval('currentTabUrls[7][0].directDashPlaybackEvidence')).toBe('video-path');

    ctx.registerDirectDashDetection(7, {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://cdn.example.com/video.m4s?quality=720&sig=shared',
        mimeType: 'video/mp4',
        height: 720,
      },
      audio,
    });

    expect(ctx.__eval('currentTabUrls[7].find((row) => row.qualityHeight === 720).playbackObserved')).toBe(true);
    expect(ctx.__eval('currentTabUrls[7].find((row) => row.qualityHeight === 720).directDashPlaybackEvidence')).toBe('video');
    expect(ctx.__eval('currentTabUrls[7].find((row) => row.qualityHeight === 1080).playbackObserved')).not.toBe(true);
  });

  it('revokes weak DASH audio evidence if another quality registers later', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    const audio = {
      url: 'https://cdn.example.com/audio.m4s?sig=1',
      mimeType: 'audio/mp4',
    };
    ctx.registerDirectDashDetection(7, {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://cdn.example.com/video-1080.m4s?sig=1',
        mimeType: 'video/mp4',
        height: 1080,
      },
      audio,
    });
    ctx.markExistingDirectDashPlaybackFromTrack({
      tabId: 7,
      url: 'https://cdn.example.com/audio.m4s?sig=played',
    });
    expect(ctx.__eval('currentTabUrls[7][0].playbackObserved')).toBe(true);

    ctx.registerDirectDashDetection(7, {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://cdn.example.com/video-720.m4s?sig=1',
        mimeType: 'video/mp4',
        height: 720,
      },
      audio,
    });

    expect(ctx.__eval('currentTabUrls[7].every((row) => !row.playbackObserved)')).toBe(true);
    expect(ctx.__eval('currentTabUrls[7].every((row) => !row.directDashPlaybackEvidence)')).toBe(true);

    ctx.markExistingDirectDashPlaybackFromTrack({
      tabId: 7,
      url: 'https://cdn.example.com/video-1080.m4s?sig=played',
    });
    ctx.registerDirectDashDetection(7, {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://cdn.example.com/video-480.m4s?sig=1',
        mimeType: 'video/mp4',
        height: 480,
      },
      audio,
    });
    expect(ctx.__eval('currentTabUrls[7].find((row) => row.qualityHeight === 1080).playbackObserved')).toBe(true);
    expect(ctx.__eval('currentTabUrls[7].find((row) => row.qualityHeight === 1080).directDashPlaybackEvidence')).toBe('video-path');
  });

  it('backfills DASH playback when the first m4s request arrives before JSON detection', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    const now = 5_000_000;
    withFixedNow(ctx, now);

    ctx.rememberRecentDirectDashTrackRequest({
      tabId: 7,
      url: 'https://backup.example.com/video-1080.m4s?token=played',
    });
    ctx.registerDirectDashDetection(7, {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://primary.example.com/video-1080.m4s?token=fresh',
        backupUrls: ['https://backup.example.com/video-1080.m4s?token=fresh'],
        mimeType: 'video/mp4',
        height: 1080,
      },
      audio: {
        url: 'https://primary.example.com/audio.m4s?token=fresh',
        mimeType: 'audio/mp4',
      },
    });

    const [row] = ctx.__eval('currentTabUrls[7]');
    expect(row.playbackObserved).toBe(true);
    expect(row.lastSegmentAt).toBe(now);
  });

  it('does not backfill DASH playback across tabs, representations, or expired requests', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    const base = {
      pageUrl: 'https://page.example/watch',
      video: {
        url: 'https://cdn.example.com/video-1080.m4s?token=fresh',
        mimeType: 'video/mp4',
        height: 1080,
      },
      audio: {
        url: 'https://cdn.example.com/audio.m4s?token=fresh',
        mimeType: 'audio/mp4',
      },
    };

    withFixedNow(ctx, 1_000_000);
    ctx.rememberRecentDirectDashTrackRequest({
      tabId: 8,
      url: 'https://cdn.example.com/video-1080.m4s?token=other-tab',
    });
    ctx.rememberRecentDirectDashTrackRequest({
      tabId: 7,
      url: 'https://cdn.example.com/video-720.m4s?token=other-quality',
    });
    ctx.registerDirectDashDetection(7, base);
    expect(ctx.__eval('currentTabUrls[7][0].playbackObserved')).toBe(false);

    ctx.__eval('currentTabUrls[7] = []; currentTabUrlKeys[7] = new Set();');
    ctx.rememberRecentDirectDashTrackRequest({
      tabId: 7,
      url: 'https://cdn.example.com/video-1080.m4s?token=expired',
    });
    withFixedNow(ctx, 1_120_001);
    ctx.registerDirectDashDetection(7, base);
    expect(ctx.__eval('currentTabUrls[7][0].playbackObserved')).toBe(false);
  });

  it('probes complete DASH track length with a one-byte Range request', async () => {
    let requestInit = null;
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async (_url, init) => {
        requestInit = init;
        return {
          status: 206,
          headers: {
            get(name) {
              if (String(name).toLowerCase() === 'content-range') return 'bytes 0-0/12345678';
              if (String(name).toLowerCase() === 'content-length') return '1';
              return null;
            },
          },
          arrayBuffer: async () => new Uint8Array([0]).buffer,
        };
      },
    });

    await expect(ctx._wv2nasProbeDirectDashLength(
      { url: 'https://cdn.example.com/video.m4s' },
      { Authorization: 'Bearer token', Cookie: 'secret' },
    )).resolves.toBe(12345678);
    expect(requestInit.headers.Range).toBe('bytes=0-0');
    expect(requestInit.headers.Authorization).toBe('Bearer token');
    expect(requestInit.headers.Cookie).toBeUndefined();
    expect(requestInit.redirect).toBe('error');
  });

  it('rejects a DASH length probe that omits Content-Range', async () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({
        status: 206,
        headers: {
          get(name) {
            return String(name).toLowerCase() === 'content-length' ? '1' : null;
          },
        },
        arrayBuffer: async () => new Uint8Array([0]).buffer,
      }),
    });

    await expect(ctx._wv2nasProbeDirectDashLength({
      url: 'https://cdn.example.com/video.m4s',
      contentLength: 12345678,
    }, {})).rejects.toThrow(/Content-Range/);
  });

  it('never treats a complete JSON DASH m4s track as MPD text during metadata probing', async () => {
    let fetchCalls = 0;
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => {
        fetchCalls += 1;
        throw new Error('binary track must not be fetched by probeMpd');
      },
    });
    await ctx.probeVideoMeta({
      url: 'https://cdn.example.com/video.m4s',
      detectedFormat: 'mpd',
      directDash: { video: {}, audio: {} },
      duration: 90,
    }, 7);
    expect(fetchCalls).toBe(0);
    expect(ctx.__eval("videoMetaByUrl['https://cdn.example.com/video.m4s'].duration")).toBe(90);
  });

  it('infers an HLS variant playlist from segment URLs without treating segments as videos', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });

    const segment = 'https://cdn.example.com/hls/videos/202402/15/448181161/720P_4000K_448181161.mp4/seg-13-v1-a1.ts?h=tok%2Bsig&e=1778524057&f=1';
    expect(ctx.isCandidateVideoUrl(segment)).toBe(false);
    expect(ctx.inferHlsManifestFromSegmentUrl(segment))
      .toEqual({
        url: 'https://cdn.example.com/hls/videos/202402/15/448181161/720P_4000K_448181161.mp4/index-v1-a1.m3u8?h=tok%2Bsig&e=1778524057&f=1',
        dedupeKey: 'https://cdn.example.com/hls/videos/202402/15/448181161/720P_4000K_448181161.mp4/index-v1-a1.m3u8',
      });

    expect(ctx.inferHlsManifestFromSegmentUrl('https://cdn.example.com/hls/seg-9-v2.m4s?x=1'))
      .toBeNull();
    expect(ctx.inferHlsManifestFromSegmentUrl('https://cdn.example.com/hls/random.ts?x=1'))
      .toBeNull();
  });

  it('infers bitrate chunklists while preserving path-embedded auth tokens', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });

    const segment = 'https://cdn.example.com/video/1080p/hdntl=exp%3D999~hmac%3Dabc/media_b5000000_324.ts';
    expect(ctx.inferHlsManifestFromSegmentUrl(segment)).toEqual({
      url: 'https://cdn.example.com/video/1080p/hdntl=exp%3D999~hmac%3Dabc/chunklist_b5000000.m3u8',
      dedupeKey: 'https://cdn.example.com/video/1080p/hdntl=exp%3D999~hmac%3Dabc/chunklist_b5000000.m3u8',
    });
  });

  it('marks the closest observed HLS manifest as played for unknown segment names', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });

    const now = 4_000_000;
    withFixedNow(ctx, now);
    ctx.__eval(`currentTabUrls[7] = [
      {
        url: 'https://cdn.example.com/video/master.m3u8',
        detectedFormat: 'm3u8',
        timestamp: 10
      },
      {
        url: 'https://cdn.example.com/video/1080p/token/chunklist.m3u8',
        detectedFormat: 'm3u8',
        timestamp: 20
      },
      {
        url: 'https://other.example/video/1080p/token/chunklist.m3u8',
        detectedFormat: 'm3u8',
        timestamp: 30
      }
    ]`);

    const marked = ctx.markExistingHlsPlaybackFromSegment({
      tabId: 7,
      url: 'https://cdn.example.com/video/1080p/token/part-0042.ts',
    });
    expect(marked.url).toBe('https://cdn.example.com/video/1080p/token/chunklist.m3u8');
    expect(marked.playbackObserved).toBe(true);
    expect(marked.lastSegmentAt).toBe(now);

    const rows = ctx.__eval('currentTabUrls[7]');
    expect(rows[0].playbackObserved).not.toBe(true);
    expect(rows[1].playbackObserved).toBe(true);
    expect(rows[2].playbackObserved).not.toBe(true);
  });

  it('does not treat unrelated files as HLS playback evidence', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });
    ctx.__eval(`currentTabUrls[7] = [{
      url: 'https://cdn.example.com/video/chunklist.m3u8',
      detectedFormat: 'm3u8'
    }]`);

    expect(ctx.markExistingHlsPlaybackFromSegment({
      tabId: 7,
      url: 'https://cdn.example.com/video/app.js',
    })).toBeNull();
    expect(ctx.markExistingHlsPlaybackFromSegment({
      tabId: 7,
      url: 'https://other.example/video/part-1.ts',
    })).toBeNull();
    expect(ctx.__eval('currentTabUrls[7][0].playbackObserved')).not.toBe(true);
  });

  it('dedupes inferred HLS manifests by stable playlist key while keeping the latest token', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });

    const first = ctx.inferHlsManifestFromSegmentUrl('https://cdn.example.com/hls/seg-1-v1-a1.ts?token=one');
    const second = ctx.inferHlsManifestFromSegmentUrl('https://cdn.example.com/hls/seg-2-v1-a1.ts?token=two');
    expect(first.dedupeKey).toBe(second.dedupeKey);

    const details = {
      tabId: 7,
      initiator: 'https://page.example/watch',
      documentUrl: 'https://page.example/watch',
      type: 'media',
      frameId: 0,
      method: 'GET',
    };
    ctx.registerDetectedUrl(
      { ...details, url: first.url },
      { detectedFormat: 'm3u8', playbackObserved: true, dedupeKey: first.dedupeKey },
    );
    ctx.registerDetectedUrl(
      { ...details, url: second.url },
      { detectedFormat: 'm3u8', playbackObserved: true, dedupeKey: second.dedupeKey },
    );

    const rows = ctx.__eval(`
      currentTabUrls[7].map(({ url, dedupeKey, hitCount, playbackObserved }) => ({
        url, dedupeKey, hitCount, playbackObserved
      }))
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      url: second.url,
      dedupeKey: second.dedupeKey,
      hitCount: 2,
      playbackObserved: true,
    });
    expect(ctx.__eval('currentTabUrlKeys[7].size')).toBe(1);
  });

  it('merges direct and inferred detections for the same manifest URL', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    });

    const manifestUrl = 'https://cdn.example.com/hls/videos/202402/15/448181161/720P_4000K_448181161.mp4/index-v1-a1.m3u8?token=one';
    const inferred = ctx.inferHlsManifestFromSegmentUrl(
      'https://cdn.example.com/hls/videos/202402/15/448181161/720P_4000K_448181161.mp4/seg-1-v1-a1.ts?token=one',
    );
    expect(inferred.url).toBe(manifestUrl);

    const details = {
      tabId: 7,
      initiator: 'https://page.example/watch',
      documentUrl: 'https://page.example/watch',
      type: 'media',
      frameId: 0,
      method: 'GET',
    };
    ctx.registerDetectedUrl({ ...details, url: manifestUrl }, { detectedFormat: 'm3u8' });
    ctx.registerDetectedUrl(
      { ...details, url: inferred.url },
      { detectedFormat: 'm3u8', playbackObserved: true, dedupeKey: inferred.dedupeKey },
    );

    const rows = ctx.__eval(`
      currentTabUrls[7].map(({ url, dedupeKey, hitCount, playbackObserved }) => ({
        url, dedupeKey, hitCount, playbackObserved
      }))
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      url: manifestUrl,
      dedupeKey: inferred.dedupeKey,
      hitCount: 2,
      playbackObserved: true,
    });
    expect(ctx.__eval('currentTabUrlKeys[7].size')).toBe(2);
  });

  it('scoreUrlInfo prefers recent + range hits + media type', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });

    const now = 1_000_000;
    withFixedNow(ctx, now);

    const base = {
      url: 'https://cdn.example.com/v/video.mp4',
      timestamp: now - 5_000,
      requestType: 'media',
      hitCount: 1,
      rangeHitCount: 0,
    };

    const s1 = ctx.scoreUrlInfo(base);
    const s2 = ctx.scoreUrlInfo({ ...base, rangeHitCount: 1 });
    const s3 = ctx.scoreUrlInfo({ ...base, rangeHitCount: 1, hitCount: 10 });

    expect(s2).toBeGreaterThan(s1);
    expect(s3).toBeGreaterThan(s2);
  });

  it('getSortedUrlsForTab does not mark now playing without user click', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });

    const now = 2_000_000;
    withFixedNow(ctx, now);

    const tabId = 123;
    ctx.__eval(`currentTabUrls[${tabId}] = ${JSON.stringify([
      {
        url: 'https://cdn.example.com/v/low.m3u8',
        timestamp: now - 60_000,
        requestType: 'xmlhttprequest',
        hitCount: 1,
        rangeHitCount: 0,
      },
      {
        url: 'https://cdn.example.com/v/high.mp4',
        timestamp: now - 2_000,
        requestType: 'media',
        hitCount: 3,
        rangeHitCount: 2,
      },
    ])};`);

    const sorted = ctx.getSortedUrlsForTab(tabId);
    // Without user click, no item should be marked as now playing
    expect(sorted[0].url).toContain('high.mp4');
    expect(sorted[0].isNowPlaying).toBe(false);
    expect(sorted[1].isNowPlaying).toBe(false);
  });

  it('marks only the freshest recently requested HLS rendition as now playing', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });
    const now = 5_000_000;
    withFixedNow(ctx, now);
    const tabId = 124;
    ctx.__eval(`currentTabUrls[${tabId}] = ${JSON.stringify([
      {
        url: 'https://cdn.example.com/v/720/chunklist.m3u8',
        timestamp: now - 5_000,
        lastSegmentAt: now - 8_000,
        playbackObserved: true,
      },
      {
        url: 'https://cdn.example.com/v/1080/chunklist.m3u8',
        timestamp: now - 2_000,
        lastSegmentAt: now - 1_000,
        playbackObserved: true,
      },
      {
        url: 'https://cdn.example.com/v/old/chunklist.m3u8',
        timestamp: now - 60_000,
        lastSegmentAt: now - 30_001,
        playbackObserved: true,
      },
    ])};`);

    const sorted = ctx.getSortedUrlsForTab(tabId);
    expect(sorted.find(x => x.url.includes('/1080/')).isNowPlaying).toBe(true);
    expect(sorted.find(x => x.url.includes('/720/')).isNowPlaying).toBe(false);
    expect(sorted.find(x => x.url.includes('/old/')).isNowPlaying).toBe(false);
  });

  it('does not resurrect a stale/ad manifest after the player pauses', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });
    const now = 5_100_000;
    withFixedNow(ctx, now);
    const tabId = 125;

    ctx.__eval(`currentTabUrls[${tabId}] = ${JSON.stringify([
      {
        url: 'https://cdn.example.com/ad/welcome/playlist.m3u8',
        timestamp: now - 60_000,
        lastSegmentAt: now - 2_000,
        playbackObserved: true,
      },
      {
        url: 'https://cdn.example.com/episode/1080/chunklist.m3u8',
        timestamp: now - 30_000,
        lastSegmentAt: now - 31_000,
        playbackObserved: true,
      },
    ])};`);
    ctx.__eval(`userClickedVideoByTab[${tabId}] = {
      videoSrc: 'blob:https://page.example/player',
      videoIndex: 0,
      timestamp: ${now - 1_000},
      matchedUrl: 'https://cdn.example.com/ad/welcome/playlist.m3u8'
    };`);
    ctx.__eval(`videoPlaybackStateByTab[${tabId}] = {
      isPlaying: false,
      videoIndex: 0,
      frameId: 0,
      timestamp: ${now - 500}
    };`);

    const sorted = ctx.getSortedUrlsForTab(tabId);
    expect(sorted.every(item => item.isNowPlaying === false)).toBe(true);
  });

  it('ignores segments buffered before the latest resume event', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });
    const now = 5_200_000;
    const rows = [
      { url: 'https://cdn.example.com/old.m3u8', lastSegmentAt: now - 2_000, isNowPlaying: false },
      { url: 'https://cdn.example.com/new.m3u8', lastSegmentAt: now - 200, isNowPlaying: false },
    ];

    expect(ctx.markFreshSegmentNowPlaying(rows, now, {
      isPlaying: true,
      timestamp: now - 500,
    })).toBe(true);
    expect(rows[0].isNowPlaying).toBe(false);
    expect(rows[1].isNowPlaying).toBe(true);
  });

  it('getSortedUrlsForTab marks video as now playing when user clicked', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });

    const now = 2_000_000;
    withFixedNow(ctx, now);

    const tabId = 123;
    ctx.__eval(`currentTabUrls[${tabId}] = ${JSON.stringify([
      {
        url: 'https://cdn.example.com/v/low.m3u8',
        timestamp: now - 60_000,
        requestType: 'xmlhttprequest',
        hitCount: 1,
        rangeHitCount: 0,
      },
      {
        url: 'https://cdn.example.com/v/high.mp4',
        timestamp: now - 2_000,
        requestType: 'media',
        hitCount: 3,
        rangeHitCount: 2,
      },
    ])};`);

    // Simulate user clicking on the second video (index 1)
    ctx.__eval(`userClickedVideoByTab[${tabId}] = {
      videoIndex: 1,
      videoCount: 2,
      timestamp: ${now - 1000},
      matchedUrl: 'https://cdn.example.com/v/high.mp4'
    };`);

    const sorted = ctx.getSortedUrlsForTab(tabId);
    expect(sorted[0].url).toContain('high.mp4');
    expect(sorted[0].isNowPlaying).toBe(true);
    expect(sorted[1].isNowPlaying).toBe(false);
  });

  it('safeOrigin returns null on invalid URL', () => {
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });

    expect(ctx.safeOrigin('https://example.com/a')).toBe('https://example.com');
    expect(ctx.safeOrigin('not a url')).toBe(null);
  });

  it('findBestCapturedEntry never crosses tabs even on same-origin sites (multi-tab regression)', () => {
    // Regression: with origin-prefix scoring, sending from tab B/C in a
    // multi-tab same-site session would pick up tab A's most-recent
    // captured manifest (because every capture matched the origin and the
    // tie-breaker was timestamp). Result: A/B/C all downloaded video A.
    // Now the substitution is hard-filtered by tabId.
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });
    const now = 5_000_000;
    withFixedNow(ctx, now);

    const tabA = 100;
    const tabB = 200;
    const tabC = 300;
    const videoA = 'https://cdn.missav.ws/v/code-A.m3u8?token=AAA';
    const videoB = 'https://cdn.missav.ws/v/code-B.m3u8?token=BBB';
    const videoC = 'https://cdn.missav.ws/v/code-C.m3u8?token=CCC';

    ctx.__eval(`capturedHeaders = ${JSON.stringify({
      [videoA]: {
        headers: { Cookie: 'a=1' },
        timestamp: now - 1_000,         // most recent — would have won under old scoring
        initiator: 'https://missav.ws',
        tabId: tabA,
      },
      [videoB]: {
        headers: { Cookie: 'b=1' },
        timestamp: now - 30_000,
        initiator: 'https://missav.ws',
        tabId: tabB,
      },
      [videoC]: {
        headers: { Cookie: 'c=1' },
        timestamp: now - 60_000,
        initiator: 'https://missav.ws',
        tabId: tabC,
      },
    })};`);

    // Sending from tab B must pick tab B's capture, not tab A's, despite A
    // being more recent and all three sharing origin.
    const fromB = ctx.findBestCapturedEntry(videoB, 'https://missav.ws', tabB);
    expect(fromB).not.toBeNull();
    expect(fromB.url).toBe(videoB);

    const fromC = ctx.findBestCapturedEntry(videoC, 'https://missav.ws', tabC);
    expect(fromC.url).toBe(videoC);

    const fromA = ctx.findBestCapturedEntry(videoA, 'https://missav.ws', tabA);
    expect(fromA.url).toBe(videoA);
  });

  it('findBestCapturedEntry without sourceTabId falls back to strict initiator equality', () => {
    // When the caller can't supply a tab anchor (orphan / service-worker
    // capture path), substitution must NOT use the old origin-prefix logic.
    // It must require entry.initiator === sourcePageUrl exactly, otherwise
    // same-origin different-page captures would still leak.
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });
    const now = 5_000_000;
    withFixedNow(ctx, now);

    const pageA = 'https://missav.ws/dm18/code-A';
    const pageB = 'https://missav.ws/dm18/code-B';
    const videoA = 'https://cdn.missav.ws/v/code-A.m3u8?token=AAA';
    const videoB = 'https://cdn.missav.ws/v/code-B.m3u8?token=BBB';

    ctx.__eval(`capturedHeaders = ${JSON.stringify({
      [videoA]: { headers: { Cookie: 'a=1' }, timestamp: now - 1_000, initiator: pageA, tabId: -1 },
      [videoB]: { headers: { Cookie: 'b=1' }, timestamp: now - 30_000, initiator: pageB, tabId: -1 },
    })};`);

    // No sourceTabId — must fall back to initiator equality. Sending
    // for tab-B's URL with pageB anchor must not pick videoA (different page).
    const fromB = ctx.findBestCapturedEntry(videoB, pageB, null);
    expect(fromB).not.toBeNull();
    expect(fromB.url).toBe(videoB);

    // No sourceTabId AND no sourcePageUrl — refuse substitution outright
    // rather than guessing across tabs.
    const ambiguous = ctx.findBestCapturedEntry(videoB, '', null);
    expect(ambiguous).toBeNull();
  });

  it('rejects other same-tab media even without an exact capture', () => {
    const ctx = loadScriptIntoContext('background.js', { chrome: makeChromeStub() });
    const stale = 'https://cdn.example/video.m3u8?id=1&token=abc';
    ctx.__eval(`capturedHeaders = { "${stale}": { tabId: 42, headers: {}, timestamp: Date.now() } }`);
    for (const target of ['video.m3u8?id=2', 'other.m3u8?id=1', 'video.m3u8?id=1&token=new']) {
      expect(ctx.findBestCapturedEntry('https://cdn.example/' + target, '', 42)).toBeNull();
    }
  });

  it('keeps the selected playlist when another same-tab video scores higher', () => {
    const ctx = loadScriptIntoContext('background.js', { chrome: makeChromeStub() });
    const selected = 'https://cdn.example/path/123.m3u8';
    const other = 'https://cdn.example/path/456.m3u8?token=abc';
    ctx.__eval(`capturedHeaders = {
      "${other}": { tabId: 42, headers: { Cookie: 'test=1' }, timestamp: Date.now() },
      "${selected}": { tabId: 42, headers: {}, timestamp: 1 }
    }`);
    expect(ctx.findBestCapturedEntry(selected, '', 42).url).toBe(selected);
  });

  it('allows a later signature only for the same resource, including query IDs', () => {
    const ctx = loadScriptIntoContext('background.js', { chrome: makeChromeStub() });
    const base = 'https://cdn.example/video.m3u8';
    const fresh = base + '?v=1&token=new&exp=200&q=hd';
    ctx.__eval(`capturedHeaders = { "${fresh}": { tabId: 42, headers: {}, timestamp: Date.now() } }`);
    const match = query => ctx.findBestCapturedEntry(base + query, '', 42);
    expect(match('?q=hd&v=1&token=old&exp=100').url).toBe(fresh);
    expect(match('?q=hd&v=1&token=old&exp=300')).toBeNull();
    expect(match('?q=hd&v=2')).toBeNull();
    expect(match('?q=hd&v=1&v=2')).toBeNull();
  });

  it('findBestCapturedEntry within one tab still re-keys clean URL → tokenized variant', () => {
    // Substitution's whole purpose: when the user clicks Send on the
    // detected clean URL, but the player actually fetched a tokenized
    // variant (whose Cookie/Referer we captured), we want to swap to the
    // tokenized one. Same-tab filter must NOT break this.
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });
    const now = 5_000_000;
    withFixedNow(ctx, now);

    const tab = 42;
    const cleanUrl   = 'https://cdn.example.com/v/master.m3u8';
    const tokenUrl   = 'https://cdn.example.com/v/master.m3u8?auth=abc&exp=999';

    ctx.__eval(`capturedHeaders = ${JSON.stringify({
      [cleanUrl]: { headers: {}, timestamp: now - 60_000, initiator: 'https://example.com', tabId: tab },
      [tokenUrl]: { headers: { Cookie: 'sid=1' }, timestamp: now - 1_000, initiator: 'https://example.com', tabId: tab },
    })};`);

    const best = ctx.findBestCapturedEntry(cleanUrl, 'https://example.com', tab);
    // Tokenized variant scores higher (search + cookie + recent), and the
    // same-tab filter doesn't disqualify it.
    expect(best.url).toBe(tokenUrl);
  });

  it('getStoredPageTitle pins the title to the URL\'s source tab (multi-tab regression)', () => {
    // Regression: previously the side panel passed the *active* tab's title
    // when sending to NAS, so a URL detected in tab A would get tab B's
    // title if the user switched tabs before clicking Send. Now background
    // looks the title up from the urlInfo that was registered when the URL
    // was first detected.
    const ctx = loadScriptIntoContext('background.js', {
      chrome: makeChromeStub(),
    });

    const tabA = 100;
    const tabB = 200;
    ctx.__eval(`currentTabUrls[${tabA}] = ${JSON.stringify([
      { url: 'https://cdn.example.com/v/episode-1.m3u8', pageTitle: 'Anime · Episode 1', timestamp: 1000 },
    ])};`);
    ctx.__eval(`currentTabUrls[${tabB}] = ${JSON.stringify([
      { url: 'https://cdn.example.com/v/episode-2.m3u8', pageTitle: 'News · Top Story', timestamp: 1000 },
    ])};`);

    expect(ctx.getStoredPageTitle('https://cdn.example.com/v/episode-1.m3u8')).toBe('Anime · Episode 1');
    expect(ctx.getStoredPageTitle('https://cdn.example.com/v/episode-2.m3u8')).toBe('News · Top Story');
    // Unknown URL → null (caller falls back to whatever the message had)
    expect(ctx.getStoredPageTitle('https://cdn.example.com/v/unknown.m3u8')).toBe(null);
  });

  it('stores deepDetected messages separately from downloadable URLs', () => {
    const chrome = makeChromeStub();
    loadScriptIntoContext('background.js', {
      chrome,
    });
    const listener = chrome.runtime.__onMessageListeners[0];
    expect(listener).toBeDefined();

    const responses = [];
    listener({
      action: 'deepDetected',
      kind: 'manifest-text-no-url',
      format: 'm3u8',
      source: 'atob',
      pageUrl: 'https://page.example/watch',
      timestamp: Date.now(),
    }, { tab: { id: 55 } }, (response) => responses.push(response));

    expect(responses[0]).toEqual({ success: true });

    let detectedResponse = null;
    const keepAlive = listener({
      action: 'getDetectedUrls',
      tabId: 55,
    }, {}, (response) => {
      detectedResponse = response;
    });

    expect(keepAlive).toBe(true);
    expect(detectedResponse.urls).toEqual([]);
    expect(detectedResponse.deepHits).toEqual([
      expect.objectContaining({
        kind: 'manifest-text-no-url',
        format: 'm3u8',
        source: 'atob',
        pageUrl: 'https://page.example/watch',
        hitCount: 1,
      }),
    ]);
  });

  it('does not map a blob video index to the first detected manifest', () => {
    const chrome = makeChromeStub();
    const ctx = loadScriptIntoContext('background.js', { chrome });
    const tabId = 56;
    ctx.__eval(`currentTabUrls[${tabId}] = ${JSON.stringify([
      { url: 'https://cdn.example.com/ad/welcome/playlist.m3u8' },
      { url: 'https://cdn.example.com/episode/1080/chunklist.m3u8' },
    ])};`);

    const listener = chrome.runtime.__onMessageListeners[0];
    listener({
      action: 'videoStartedPlaying',
      videoSrc: 'blob:https://page.example/player',
      videoIndex: 0,
      videoCount: 1,
      pageUrl: 'https://page.example/watch',
      timestamp: 10_000,
    }, { tab: { id: tabId }, frameId: 0 }, () => {});

    expect(ctx.__eval(`userClickedVideoByTab[${tabId}].matchedUrl`)).toBe(null);
    expect(ctx.__eval(`videoPlaybackStateByTab[${tabId}].isPlaying`)).toBe(true);
  });

  it('keeps the tab playing while another video element pauses', () => {
    const chrome = makeChromeStub();
    const ctx = loadScriptIntoContext('background.js', { chrome });
    const listener = chrome.runtime.__onMessageListeners[0];
    const tabId = 57;
    const sender = { tab: { id: tabId }, frameId: 0 };
    const send = (action, videoElementId, timestamp) => listener({
      action,
      videoElementId,
      videoIndex: videoElementId === 'video-a' ? 0 : 1,
      timestamp,
    }, sender, () => {});

    send('videoStartedPlaying', 'video-a', 1_000);
    send('videoStartedPlaying', 'video-b', 2_000);
    send('videoPaused', 'video-b', 3_000);
    expect(ctx.__eval(`videoPlaybackStateByTab[${tabId}].isPlaying`)).toBe(true);
    expect(ctx.__eval(`videoPlaybackStateByTab[${tabId}].videoElementId`)).toBe('video-a');

    send('videoEnded', 'video-a', 4_000);
    expect(ctx.__eval(`videoPlaybackStateByTab[${tabId}].isPlaying`)).toBe(false);
  });
});

describe('extension update check (getUpdateStatus)', () => {
  function makeBackedLocalStorage() {
    const store = {};
    return {
      store,
      api: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (k in store) out[k] = store[k];
          }
          return out;
        },
        set: async (obj) => { Object.assign(store, obj); },
      },
    };
  }

  function dispatchMessage(chromeStub, msg) {
    return new Promise((resolve) => {
      for (const fn of chromeStub.runtime.__onMessageListeners) {
        fn(msg, {}, resolve);
      }
    });
  }

  function loadWithRelease({ tagName, htmlUrl, failFetch = false }) {
    const chromeStub = makeChromeStub();
    const local = makeBackedLocalStorage();
    chromeStub.storage.local = local.api;
    const fetchCalls = [];
    loadScriptIntoContext('background.js', {
      chrome: chromeStub,
      fetch: async (url) => {
        fetchCalls.push(url);
        if (failFetch) throw new Error('network down');
        return {
          ok: true,
          json: async () => ({ tag_name: tagName, html_url: htmlUrl }),
        };
      },
    });
    return { chromeStub, local, fetchCalls };
  }

  it('reports updateAvailable for a newer release and caches the result', async () => {
    const releaseUrl = 'https://github.com/asdfghj1237890/WebVideo2NAS/releases/tag/v9.9.9';
    const { chromeStub, local, fetchCalls } = loadWithRelease({
      tagName: 'v9.9.9',
      htmlUrl: releaseUrl,
    });

    const resp = await dispatchMessage(chromeStub, { action: 'getUpdateStatus' });
    expect(resp.status).toMatchObject({
      updateAvailable: true,
      latestVersion: '9.9.9',
      currentVersion: '0.0.0',
      releaseUrl,
      lastResult: 'ok',
    });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toContain('api.github.com');
    expect(local.store.extUpdateCheck).toMatchObject({
      latestVersion: '9.9.9',
      lastResult: 'ok',
    });

    // Second ask inside the throttle window: served from storage, no refetch.
    const resp2 = await dispatchMessage(chromeStub, { action: 'getUpdateStatus' });
    expect(resp2.status.updateAvailable).toBe(true);
    expect(fetchCalls).toHaveLength(1);
  });

  it('does not flag an update when the release is not newer', async () => {
    const { chromeStub } = loadWithRelease({
      tagName: 'v0.0.0',
      htmlUrl: 'https://github.com/asdfghj1237890/WebVideo2NAS/releases/tag/v0.0.0',
    });

    const resp = await dispatchMessage(chromeStub, { action: 'getUpdateStatus' });
    expect(resp.status.updateAvailable).toBe(false);
    expect(resp.status.latestVersion).toBe('0.0.0');
  });

  it('records a failed check without flagging an update, and throttles retries', async () => {
    const { chromeStub, local, fetchCalls } = loadWithRelease({ failFetch: true });

    const resp = await dispatchMessage(chromeStub, { action: 'getUpdateStatus' });
    expect(resp.status.updateAvailable).toBe(false);
    expect(resp.status.latestVersion).toBeUndefined();
    expect(resp.status.lastResult).toBe('error');
    expect(local.store.extUpdateCheck.lastResult).toBe('error');

    // Failed checks retry on the 1h interval, not immediately.
    await dispatchMessage(chromeStub, { action: 'getUpdateStatus' });
    expect(fetchCalls).toHaveLength(1);
  });
});

it('updates only indexed rows after an extensionless media request', () => {
  const chrome=makeChromeStub();let onRequest;
  chrome.webRequest.onBeforeRequest.addListener=fn=>{onRequest=fn;};
  const ctx=loadScriptIntoContext('background.js',{chrome});
  const url='https://CDN.EXAMPLE/master.m3u8#player',segment='https://cdn.example/chunk?id=1';
  ctx.registerDetectedUrl({tabId:7,url},{detectedFormat:'m3u8'});
  ctx.__eval(`hlsPlaybackTracker.observeManifest(7,${JSON.stringify(url)},'#EXTM3U\\n#EXTINF:1,\\n'+${JSON.stringify(segment)}+'\\n')`);
  ctx.__eval("currentTabUrls[7].push({get url(){throw Error('Scanned an unrelated row')}})");
  expect(()=>onRequest({tabId:7,url:segment,type:'xmlhttprequest'})).not.toThrow();
  expect(ctx.__eval('currentTabUrls[7][0].playbackObserved')).toBe(true);
});

describe('in-memory HLS', () => {
  const url = 'blob:https://page.example/abc';
  const pageUrl = 'https://page.example/watch';
  const segment = 'https://cdn.page.example/media/a.ts?x=1';
  const vod = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n' + segment + '\n#EXT-X-ENDLIST\n';
  function setup() {
    const chrome = makeChromeStub();
    chrome.offscreen = { hasDocument: async () => false };
    let request, navigate;
    const calls = [];
    chrome.webRequest.onBeforeRequest.addListener = fn => {
      request = fn;
    };
    chrome.webNavigation.onCommitted.addListener = fn => {
      navigate = fn;
    };
    chrome.runtime.getURL = p => 'chrome-extension://example/' + p;
    chrome.storage.sync.get = async (keys, cb) =>
      cb ? cb({}) : { nasEndpoint: 'https://nas.example', apiKey: 'test', useBrowserSide: true };
    const ctx = loadScriptIntoContext('background.js', {
      chrome,
      fetch: async (url, opts) => {
        calls.push([url, JSON.parse(opts.body)]);
        return { ok: false, status: 404, json: async () => ({ detail: 'test init' }) };
      },
    });
    const sender = {
      tab: { id: 7, url: pageUrl, title: 'Sample' },
      frameId: 2,
      url: 'https://page.example/embed?private=1#data',
    };
    function emit(payload) {
      let answer;
      for (const fn of chrome.runtime.__onMessageListeners)
        fn(payload, sender, a => {
          answer = a;
        });
      return answer;
    }
    function offer(text, id = url) {
      const { bodyTicket } = emit({ action: 'manifestDetected', url: id, format: 'm3u8', bodyOffered: true });
      emit({ action: 'manifestBody', url: id, ticket: bodyTicket, manifestText: text });
    }
    return { ctx, request, navigate, offer, calls, chrome };
  }
  it('links a playlist in a subframe to a segment, without sending the blob URL or fetching the page', async () => {
    const { ctx, request, navigate, offer, calls } = setup();
    request({ tabId: 7, url: segment, type: 'xmlhttprequest' });
    offer(vod);
    const rows = ctx.getSortedUrlsForTabWithOrphans(7, pageUrl);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      browserPlaylist: true,
      duration: 4,
      playbackObserved: true,
      mediaOrigin: 'https://cdn.page.example',
    });
    expect(JSON.stringify(rows)).not.toContain('a.ts');
    expect(ctx.__eval('detectedUrls.size')).toBe(0);
    ctx.scheduleProbesForRows(rows, 7);
    expect(calls).toHaveLength(0);
    const result = await ctx.sendToNAS(url, 'sample', pageUrl, 7);
    expect(result.success).toBe(false); // Stub returns 404. Never fall back to NAS-direct.
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual('https://nas.example/api/jobs/init');
    expect(calls[0][1]).toMatchObject({
      manifest_text: vod,
      base_url: pageUrl,
      headers: {},
      referer: 'https://page.example/',
    });
    expect(JSON.stringify(calls)).not.toContain('blob:');
    navigate({ tabId: 7, frameId: 0 });
    expect(ctx.getSortedUrlsForTab(7)).toHaveLength(0);
    expect((await ctx.sendToNAS(url, 'sample', pageUrl, 7)).success).toBe(false);
    expect(calls).toHaveLength(1);
  });
  it('only unlocks on a matching segment from the same tab', async () => {
    const { ctx, request, offer, calls } = setup();
    offer(vod);
    request({ tabId: 8, url: segment });
    request({ tabId: 7, url: segment + '2' });
    expect(ctx.getSortedUrlsForTab(7)[0].playbackObserved).toBeFalsy();
    await ctx.sendToNAS(url, 'sample', pageUrl, 7);
    expect(calls).toHaveLength(0);
    request({ tabId: 7, url: segment });
    expect(ctx.getSortedUrlsForTab(7)[0].playbackObserved).toBe(true);
  });
  it('rejects relative, encrypted, unbounded and foreign blob sources', () => {
    const { ctx, offer } = setup();
    offer(vod.replace(segment, 'x.ts'));
    offer(vod.replace('#EXTINF:', '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:'));
    offer(vod.replace('#EXT-X-ENDLIST', ''));
    offer(vod, 'blob:https://foreign.example/xyz');
    expect(ctx.getSortedUrlsForTab(7)).toHaveLength(0);
  });
  it('does not let a replay change the stored playlist’s playback evidence', () => {
    const { ctx, offer, request } = setup();
    offer(vod);
    offer(vod.replace('a.ts', 'b.ts'));
    request({ tabId: 7, url: segment.replace('a.ts', 'b.ts') });
    expect(ctx.getSortedUrlsForTab(7)[0].playbackObserved).toBeFalsy();
  });

  it('keeps only the most recent two playlists and honors NAS-direct mode', async () => {
    const { ctx, offer, request, chrome, calls } = setup();
    for (const suffix of ['1', '2', '3']) offer(vod, url + suffix);
    expect(ctx.getSortedUrlsForTab(7)).toHaveLength(2);
    expect(ctx.getDetectedUrlInfo(url + '1', 7)).toBeNull();
    request({ tabId: 7, url: segment });
    chrome.storage.sync.get = async () => ({
      nasEndpoint: 'https://nas.example',
      apiKey: 'test',
      useBrowserSide: false,
    });
    const result = await ctx.sendToNAS(url + '3', 'sample', pageUrl, 7);
    expect(result.error).toMatch(/browser-side mode/);
    expect(calls).toHaveLength(0);
  });

  it('checks every destination before initializing a job', async () => {
    for (const target of ['https://127.0.0.1/x.ts', 'https://other.example/x.ts']) {
      const { ctx, offer, request, calls } = setup();
      offer(vod.replace('#EXT-X-ENDLIST', '#EXTINF:3,\n' + target + '\n#EXT-X-ENDLIST'));
      request({ tabId: 7, url: segment });
      const result = await ctx.sendToNAS(url, 'sample', pageUrl, 7);
      expect(result.success).toBe(false);
      expect(calls).toHaveLength(0);
    }
  });
});
