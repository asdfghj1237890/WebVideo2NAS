import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { loadScriptIntoContext } from './helpers/load-script.js';

function core() {
  return loadScriptIntoContext('hlsPlaybackCore.js').WV2NHlsPlayback;
}
const master = 'https://cdn.example/v2/playlist/master.m3u8?token=one';
const child = 'https://cdn.example/v2/playlist/video/media.m3u8';
const segment = 'https://other-cdn.example/v2/range/part.mp4?range=10-99';
const mediaText = `#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\n${segment}\n`;

describe('observed HLS resource playback', () => {
  it('matches cross-directory mp4 ranges and propagates to a master in another path', () => {
    const tracker = core().createTracker();
    tracker.observeManifest(
      1,
      master,
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nvideo/media.m3u8\n'
    );
    tracker.observeManifest(1, child, mediaText);
    expect(tracker.evidence(1, master)).toBe(0);
    expect(tracker.observeRequest(1, segment)).toBe(true);
    expect(tracker.evidence(1, child)).toBeGreaterThan(0);
    expect(tracker.evidence(1, master)).toBeGreaterThan(0);
  });
  it('handles extensionless media and low-latency parts without fetching anything', () => {
    const tracker = core().createTracker();
    tracker.observeManifest(
      1,
      child,
      '#EXTM3U\n#EXT-X-PART:DURATION=1,URI="https://media.example/chunk?id=7"\n'
    );
    expect(tracker.observeRequest(1, 'https://media.example/chunk?id=7')).toBe(true);
  });
  it('does not unlock siblings, other tabs, different queries, or unrelated resources', () => {
    const tracker = core().createTracker();
    tracker.observeManifest(1, child, mediaText);
    tracker.observeManifest(
      1,
      'https://cdn.example/sibling.m3u8',
      '#EXTM3U\n#EXTINF:4,\nhttps://media.example/other.mp4\n'
    );
    expect(tracker.observeRequest(2, segment)).toBe(false);
    expect(tracker.observeRequest(1, segment + '-wrong')).toBe(false);
    expect(tracker.observeRequest(1, 'https://unrelated.example/movie.mp4')).toBe(false);
    expect(tracker.evidence(1, child)).toBe(0);
    tracker.observeRequest(1, segment);
    expect(tracker.evidence(1, 'https://cdn.example/sibling.m3u8')).toBe(0);
  });
  it('backfills a segment that races ahead of manifest decoding, and a late master', () => {
    const tracker = core().createTracker();
    tracker.observeRequest(1, segment);
    tracker.observeManifest(1, child, mediaText);
    tracker.observeManifest(1, master, `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\n${child}\n`);
    expect(tracker.evidence(1, master)).toBeGreaterThan(0);
  });
  it('follows observed playlist response aliases while preserving signed queries', () => {
    const tracker = core().createTracker();
    tracker.observeManifest(
      1,
      master,
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nhttps://redirect.example/child?sig=1\n'
    );
    tracker.observeManifest(1, child, mediaText, 'https://redirect.example/child?sig=1');
    tracker.observeRequest(1, segment);
    expect(tracker.evidence(1, master)).toBeGreaterThan(0);
    expect(tracker.evidence(1, 'https://redirect.example/child?sig=2')).toBe(0);
  });
  it('ignores initialization, encryption keys, preload hints and untyped URIs', () => {
    const tracker = core().createTracker();
    tracker.observeManifest(
      1,
      child,
      '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="future.mp4"\nuntyped.mp4\n'
    );
    for (const name of ['init.mp4', 'key', 'future.mp4', 'untyped.mp4']) {
      expect(tracker.observeRequest(1, new URL(name, child).href)).toBe(false);
    }
    expect(tracker.evidence(1, child)).toBe(0);
  });
  it('expires pre-manifest evidence and clears evidence on navigation', () => {
    let now = 1000;
    const tracker = core().createTracker({ now: () => now });
    tracker.observeRequest(1, segment);
    now += 120001;
    tracker.observeManifest(1, child, mediaText);
    expect(tracker.evidence(1, child)).toBe(0);
    tracker.observeRequest(1, segment);
    tracker.clearTab(1);
    expect(tracker.evidence(1, child)).toBe(0);
    expect(tracker.observeRequest(-1, segment)).toBe(false);
  });
  it('keeps actively consumed playlists beyond ten minutes without unlocking subtitle-only playback', () => {
    let now = 1000;
    const tracker = core().createTracker({ now: () => now });
    tracker.observeManifest(
      1,
      master,
      '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI="subtitles.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=100\nvideo/media.m3u8\n'
    );
    tracker.observeManifest(1, child, mediaText);
    tracker.observeManifest(
      1,
      'https://cdn.example/v2/playlist/subtitles.m3u8',
      '#EXTM3U\n#EXTINF:5,\nsubtitles.vtt\n'
    );
    tracker.observeRequest(1, 'https://cdn.example/v2/playlist/subtitles.vtt');
    expect(tracker.evidence(1, master)).toBe(0);
    for (let i = 0; i < 12; i++) {
      now += 60000;
      tracker.observeRequest(1, segment);
    }
    expect(tracker.evidence(1, master)).toBe(now);
  });
  it('bounds manifest size, reference count, schemes and credentials', () => {
    const helper = core();
    expect(helper.parse(child, '#EXTM3U\n' + 'x'.repeat(helper.MAX_TEXT))).toBeNull();
    expect(
      helper.parse(
        child,
        '#EXTM3U\n' +
          Array.from({ length: 600 }, (_, i) => `#EXTINF:1,\nhttps://cdn.example/${i}\n`).join('')
      ).media.size
    ).toBe(600);
    const row = helper.parse(
      child,
      '#EXTM3U\n#EXTINF:1,\nfile:///secret\n#EXTINF:1,\nhttps://user:password@cdn.example/video\n'
    );
    expect(row.media.size).toBe(0);
  });
  it('bounds request history and lifetime without evicting other open tabs', () => {
    let now = 1000;
    const tracker = core().createTracker({ now: () => now });
    tracker.observeRequest(1, segment);
    for (let i = 0; i < 256; i++) tracker.observeRequest(1, `https://cdn.example/${i}`);
    tracker.observeManifest(1, child, mediaText);
    expect(tracker.evidence(1, child)).toBe(0);
    tracker.observeRequest(1, segment);
    for (let i = 2; i <= 33; i++) tracker.observeRequest(i, segment);
    expect(tracker.evidence(1, child)).toBeGreaterThan(0);
    tracker.observeManifest(34, child, mediaText);
    tracker.observeRequest(34, segment);
    now += 600001;
    expect(tracker.evidence(34, child)).toBe(0);
  });
  it('bounds expanded relative URLs and reports partial analysis without discarding the URL', () => {
    const helper = core();
    const url = 'https://cdn.example/' + 'signed'.repeat(1200) + '/master.m3u8';
    const text =
      '#EXTM3U\n' +
      Array.from({ length: 2000 }, (_, i) => `#EXTINF:1,\nsegment-${i}.mp4\n`).join('');
    const parsed = helper.parse(url, text);
    expect(parsed.url).toBe(url);
    expect(parsed.truncated).toBe(true);
    expect([...parsed.media].reduce((n, u) => n + u.length, 0)).toBeLessThanOrEqual(
      helper.MAX_TEXT
    );
  });
  it('does not treat a shared init/media URL as playback without byte-range evidence', () => {
    const tracker = core().createTracker();
    tracker.observeManifest(1, child, '#EXTM3U\n#EXT-X-MAP:URI="shared.mp4",BYTERANGE="100@0"\n#EXTINF:1,\n#EXT-X-BYTERANGE:100@100\nshared.mp4\n');
    expect(tracker.observeRequest(1, new URL('shared.mp4', child).href)).toBe(false);
    expect(tracker.evidence(1, child)).toBe(0);
  });

});

it('scans XML comments linearly and accepts only an MPD root', () => {
  const ctx=loadScriptIntoContext('hlsPlaybackCore.js');
  expect(vm.runInContext("WV2NHlsPlayback.isDashManifest('<!---->'.repeat(2000)+'x')",ctx,{timeout:1000})).toBe(false);
  const helper=ctx.WV2NHlsPlayback;
  expect(helper.isDashManifest('\uFEFF <?xml version="1.0"?> <!--one--> <!--two--> <d:MPD xmlns:d="urn:x">')).toBe(true);
  for(const text of ['<!--unfinished','<?xml unfinished','<html><MPD>','<!----><MPDX>']) expect(helper.isDashManifest(text)).toBe(false);
});
it('retains master links and matching for long video and audio playlists', () => {
  let now=1000; const tracker=core().createTracker({now:()=>now});
  const video='https://cdn.example/video.m3u8',audio='https://cdn.example/audio.m3u8';
  tracker.observeManifest(1,master,`#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="${audio}"\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${video}\n`);
  for(const [url,prefix] of [[video,'v'],[audio,'a']]) tracker.observeManifest(1,url,'#EXTM3U\n'+Array.from({length:3000},(_,i)=>`#EXTINF:1,\n${prefix}${i}.mp4\n`).join(''));
  expect(tracker.observeRequest(1,'https://cdn.example/v100.mp4')).toBe(true);
  expect(tracker.evidence(1,video)).toBeGreaterThan(0);
  expect(tracker.evidence(1,master)).toBeGreaterThan(0);
  now+=1000;
  expect(tracker.observeRequest(1,'https://cdn.example/a100.mp4')).toBe(true);
  expect(tracker.evidence(1,audio)).toBeGreaterThan(0);
  expect(tracker.affectedPlaylists(1)).toContain(master);
  // Segments past the first 2,048 stay matchable for both tracks.
  expect(tracker.observeRequest(1,'https://cdn.example/v2999.mp4')).toBe(true);
  expect(tracker.observeRequest(1,'https://cdn.example/a2999.mp4')).toBe(true);
});

describe('tracker budgets', () => {
  const vod = (prefix, count) => '#EXTM3U\n' + Array.from({ length: count }, (_, i) => `#EXTINF:2,\n${prefix}${i}.ts\n`).join('') + '#EXT-X-ENDLIST\n';

  it('keeps a long VOD matchable from start to end', () => {
    const helper = core(), tracker = helper.createTracker();
    expect(tracker.observeManifest(1, child, vod('s', helper.MAX_REFS))).toBe(true);
    for (const i of [0, 2048, 4500, helper.MAX_REFS - 1]) {
      expect(tracker.observeRequest(1, new URL(`s${i}.ts`, child).href)).toBe(true);
    }
  });

  it('keeps the newest live window of every track, dropping the oldest carried refs', () => {
    let now = 1000;
    const helper = core(), tracker = helper.createTracker({ now: () => now });
    const video = 'https://cdn.example/live/video.m3u8', audio = 'https://cdn.example/live/audio.m3u8';
    tracker.observeManifest(1, master, `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="${audio}"\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${video}\n`);
    const live = (prefix, from, count) => '#EXTM3U\n' + Array.from({ length: count }, (_, i) => `#EXTINF:2,\n${prefix}${from + i}.ts\n`).join('');
    // The audio playlist is refreshed less often than the video playlist.
    tracker.observeManifest(1, audio, live('a', 0, 2048));
    for (let start = 0; start <= 3000; start += 100) {
      now += 1000;
      expect(tracker.observeManifest(1, video, live('v', start, 100))).toBe(true);
    }
    now += 1000;
    tracker.observeManifest(1, audio, live('a', 6, 2048));
    const ref = (name) => new URL(name, video).href;
    expect(tracker.observeRequest(1, ref('v3099.ts'))).toBe(true);
    expect(tracker.observeRequest(1, ref('a2053.ts'))).toBe(true);
    expect(tracker.observeRequest(1, ref('a6.ts'))).toBe(true);
    // A window that already holds 2,048 refs carries no older ones.
    expect(tracker.observeRequest(1, ref('a5.ts'))).toBe(false);
    // Video carries the newest 2,048 refs: v1052..v3099.
    expect(tracker.observeRequest(1, ref(`v${3100 - helper.LIVE_MEDIA_KEEP}.ts`))).toBe(true);
    expect(tracker.observeRequest(1, ref(`v${3099 - helper.LIVE_MEDIA_KEEP}.ts`))).toBe(false);
    expect(tracker.evidence(1, master)).toBe(now);
  });

  it('bounds a tab by characters as well as by references', () => {
    let now = 1000;
    const helper = core(), tracker = helper.createTracker({ now: () => now });
    const longBase = (n) => `https://cdn.example/${n}${'p'.repeat(8000)}/index.m3u8`;
    const shortRefs = vod('s', 400);
    for (let n = 0; n < 4; n++) {
      now += 1000;
      expect(tracker.observeManifest(1, longBase(n), shortRefs)).toBe(true);
    }
    const usage = tracker.usage(1);
    expect(usage.chars).toBeLessThanOrEqual(helper.TAB_MAX_CHARS);
    expect(usage.manifests).toBe(2);
    expect(tracker.observeRequest(1, new URL('s0.ts', longBase(3)).href)).toBe(true);
    expect(tracker.observeRequest(1, new URL('s0.ts', longBase(0)).href)).toBe(false);
  });

  it('evicts the least recently active playlist, not the one being played', () => {
    let now = 1000;
    const helper = core(), tracker = helper.createTracker({ now: () => now });
    const url = (name) => `https://cdn.example/${name}/index.m3u8`;
    tracker.observeManifest(1, url('a'), vod('a', helper.MAX_REFS));
    now += 1000;
    tracker.observeManifest(1, url('b'), vod('b', helper.MAX_REFS));
    now += 1000;
    expect(tracker.observeRequest(1, new URL('a5.ts', url('a')).href)).toBe(true);
    now += 1000;
    tracker.observeManifest(1, url('c'), vod('c', helper.MAX_REFS));
    expect(tracker.usage(1).refs).toBeLessThanOrEqual(helper.TAB_MAX_REFS);
    expect(tracker.observeRequest(1, new URL('a6.ts', url('a')).href)).toBe(true);
    expect(tracker.observeRequest(1, new URL('c6.ts', url('c')).href)).toBe(true);
    expect(tracker.observeRequest(1, new URL('b6.ts', url('b')).href)).toBe(false);
  });

  it('limits page-supplied bodies per tab, across navigation, until the tab closes', () => {
    let now = 1000;
    const helper = core(), tracker = helper.createTracker({ now: () => now });
    for (let i = 0; i < helper.BODY_BURST; i++) expect(tracker.observeManifest(1, child, mediaText)).toBe(true);
    expect(tracker.observeManifest(1, child, mediaText)).toBe(false);
    expect(tracker.observeManifest(2, child, mediaText)).toBe(true);
    tracker.clearTab(1);
    expect(tracker.observeManifest(1, child, mediaText)).toBe(false);
    now += 1000 / helper.BODY_PER_SECOND;
    expect(tracker.observeManifest(1, child, mediaText)).toBe(true);
    expect(tracker.observeManifest(1, child, mediaText)).toBe(false);
    tracker.forgetTab(1);
    expect(tracker.observeManifest(1, child, mediaText)).toBe(true);
  });

  it('keeps the newest segments of a live window longer than the budget, the first of a VOD', () => {
    const helper = core(), total = helper.MAX_REFS + 1000;
    const body = (ended) => '#EXTM3U\n' + Array.from({ length: total }, (_, i) => `#EXTINF:2,\ns${i}.ts\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : '');
    const has = (parsed, i) => parsed.media.has(new URL(`s${i}.ts`, child).href);
    const live = helper.parse(child, body(false)), ended = helper.parse(child, body(true));
    expect(live.truncated).toBe(true);
    expect(live.media.size).toBe(helper.MAX_REFS);
    expect(has(live, total - 1) && has(live, 1000) && !has(live, 999)).toBe(true);
    expect(has(ended, 0) && !has(ended, total - 1)).toBe(true);
  });

  it('keeps the master when a player preloads every variant before playing', () => {
    let now = 1000;
    const tracker = core().createTracker({ now: () => now });
    const variants = [0, 1, 2, 3].map((n) => `https://cdn.example/v${n}/index.m3u8`);
    const audio = 'https://cdn.example/audio/index.m3u8';
    tracker.observeManifest(1, master, '#EXTM3U\n' + `#EXT-X-MEDIA:TYPE=AUDIO,URI="${audio}"\n`
      + variants.map((v) => `#EXT-X-STREAM-INF:BANDWIDTH=1\n${v}\n`).join(''));
    for (const url of [...variants, audio]) {
      now += 1000;
      tracker.observeManifest(1, url, vod('s', 6000));
    }
    now += 1000;
    expect(tracker.observeRequest(1, new URL('s10.ts', variants[3]).href)).toBe(true);
    expect(tracker.observeRequest(1, new URL('s10.ts', audio).href)).toBe(true);
    expect(tracker.evidence(1, master)).toBe(now);
  });

  it('keeps a master posted once while its variant keeps refreshing', () => {
    let now = 1000;
    const tracker = core().createTracker({ now: () => now });
    const variant = 'https://cdn.example/live/v.m3u8';
    tracker.observeManifest(1, master, `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${variant}\n`);
    for (let minute = 1; minute <= 12; minute++) {
      now += 60000;
      tracker.observeManifest(1, variant, `#EXTM3U\n#EXTINF:2,\nm${minute}.ts\n`);
    }
    expect(tracker.observeRequest(1, new URL('m12.ts', variant).href)).toBe(true);
    expect(tracker.evidence(1, master)).toBe(now);
  });

  it('bounds parsing work per body when the page supplies a long base URL', () => {
    class CountingURL extends URL {
      constructor(...args) { super(...args); CountingURL.count++; }
    }
    CountingURL.count = 0;
    const helper = loadScriptIntoContext('hlsPlaybackCore.js', { URL: CountingURL }).WV2NHlsPlayback;
    const longBase = `https://cdn.example/${'p'.repeat(8000)}/index.m3u8`;
    const text = '#EXTM3U\n' + '#EXT-X-PART:DURATION=1,URI="a"\n'.repeat(40000) + '#EXT-X-ENDLIST\n';
    const parsed = helper.parse(longBase, text);
    expect(parsed.truncated).toBe(true);
    expect(CountingURL.count).toBeLessThan((8 * helper.MAX_TEXT) / 8000 + 100);
  });

  it('records init sections in a full live window, so an init request is not playback', () => {
    const helper = core(), tracker = helper.createTracker();
    const body = '#EXTM3U\n'
      + Array.from({ length: helper.MAX_REFS }, (_, i) => `#EXTINF:2,\ns${i}.ts\n`).join('')
      + '#EXT-X-MAP:URI="shared.mp4",BYTERANGE="100@0"\n#EXTINF:2,\n#EXT-X-BYTERANGE:100@100\nshared.mp4\n';
    tracker.observeManifest(1, child, body);
    expect(tracker.observeRequest(1, new URL('shared.mp4', child).href)).toBe(false);
    expect(tracker.observeRequest(1, new URL(`s${helper.MAX_REFS - 1}.ts`, child).href)).toBe(true);
  });

  it('keeps a live URL that is listed again in the newest window', () => {
    const helper = core();
    // slate.ts is listed early, again while the first listing is still kept,
    // and the first listing then slides out of the window.
    const lines = ['#EXTM3U'];
    const segment = (name) => lines.push('#EXTINF:2,', name);
    for (let i = 0; i < 100; i++) segment(`s${i}.ts`);
    segment('slate.ts');
    for (let i = 100; i < 9000; i++) segment(`s${i}.ts`);
    segment('slate.ts');
    for (let i = 9000; i < helper.MAX_REFS + 600; i++) segment(`s${i}.ts`);
    const parsed = helper.parse(child, lines.join('\n'));
    const ref = (name) => new URL(name, child).href;
    expect(parsed.media.has(ref('s200.ts'))).toBe(false);
    expect(parsed.media.has(ref('slate.ts'))).toBe(true);
    expect(parsed.media.size).toBe(helper.MAX_REFS);
    // Stored in order of newest listing: slate sits between s8999 and s9000.
    const kept = [...parsed.media];
    expect(kept[kept.indexOf(ref('slate.ts')) + 1]).toBe(ref('s9000.ts'));
  });

  it('keeps the live edge of a playlist longer than the line budget, with init sections from its top', () => {
    const helper = core(), tracker = helper.createTracker();
    const lines = ['#EXTM3U', '#EXT-X-MAP:URI="shared.mp4",BYTERANGE="100@0"'];
    for (let i = 0; i < 15000; i++) lines.push('#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z', '#EXTINF:2,', `s${i}.ts`);
    lines.push('#EXTINF:2,', '#EXT-X-BYTERANGE:100@100', 'shared.mp4');
    tracker.observeManifest(1, child, lines.join('\n'));
    const ref = (name) => new URL(name, child).href;
    expect(tracker.observeRequest(1, ref('s14999.ts'))).toBe(true);
    expect(tracker.observeRequest(1, ref('shared.mp4'))).toBe(false);
  });

  it('bounds the tail scan on bodies made of MAP tags or line breaks', () => {
    const ctx = loadScriptIntoContext('hlsPlaybackCore.js');
    ctx.bodies = {
      maps: '#EXTM3U\n' + '#EXT-X-MAP:\n'.repeat(174000),
      breaks: '#EXTM3U' + '\n'.repeat(2000000),
    };
    for (const name of ['maps', 'breaks']) {
      expect(vm.runInContext(`WV2NHlsPlayback.parse('${child}', bodies.${name}).media.size`, ctx, { timeout: 1500 })).toBe(0);
    }
  });

  it('counts whitespace-only lines the same way when keeping a live edge', () => {
    const helper = core();
    const lines = ['#EXTM3U'];
    for (let i = 0; i < 15000; i++) lines.push('#EXTINF:2,', ' \t', `s${i}.ts`);
    const parsed = helper.parse(child, lines.join('\n'));
    expect(parsed.media.has(new URL('s14999.ts', child).href)).toBe(true);
  });

  it('issues single-use, expiring body tickets from the same per-tab budget', () => {
    let now = 1000;
    const helper = core(), tracker = helper.createTracker({ now: () => now });
    const ids = Array.from({ length: helper.BODY_BURST + 1 }, () => tracker.reserveBody(1, 'frame0'));
    expect(ids.filter(Boolean)).toHaveLength(helper.BODY_BURST);
    expect(tracker.observeManifest(1, child, mediaText)).toBe(false);
    expect(tracker.observeManifest(1, child, mediaText, undefined, { id: ids[0], owner: 'frame1' })).toBe(false);
    expect(tracker.observeManifest(1, child, mediaText, undefined, { id: ids[0], owner: 'frame0' })).toBe(true);
    expect(tracker.observeManifest(1, child, mediaText, undefined, { id: ids[0], owner: 'frame0' })).toBe(false);
    expect(tracker.observeManifest(2, child, mediaText, undefined, { id: ids[1], owner: 'frame0' })).toBe(false);
    now += 10001;
    expect(tracker.observeManifest(1, child, mediaText, undefined, { id: ids[1], owner: 'frame0' })).toBe(false);
    expect(tracker.reserveBody(-1, 'frame0')).toBeNull();
  });

  it('does not refill the body budget twice when the clock steps back', () => {
    let now = 10000;
    const helper = core(), tracker = helper.createTracker({ now: () => now });
    for (let i = 0; i < helper.BODY_BURST; i++) tracker.observeManifest(1, child, mediaText);
    now -= 5000;
    expect(tracker.observeManifest(1, child, mediaText)).toBe(false);
    now += 5000;
    expect(tracker.observeManifest(1, child, mediaText)).toBe(false);
  });

  it('does not parse stored references again for each new body', () => {
    class CountingURL extends URL {
      constructor(...args) { super(...args); CountingURL.count++; }
    }
    CountingURL.count = 0;
    let now = 1000;
    const tracker = loadScriptIntoContext('hlsPlaybackCore.js', { URL: CountingURL }).WV2NHlsPlayback.createTracker({ now: () => now });
    tracker.observeManifest(1, child, vod('s', 3000));
    now += 1000;
    const before = CountingURL.count;
    tracker.observeManifest(1, 'https://cdn.example/other.m3u8', '#EXTM3U\n#EXTINF:2,\nx.ts\n');
    expect(CountingURL.count - before).toBeLessThan(10);
  });
});
