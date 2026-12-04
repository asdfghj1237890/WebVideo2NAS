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
});
