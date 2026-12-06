// Match playback to resources explicitly declared by observed HLS playlists.
// No fetches, cookies, DNS changes, or CDN trust decisions happen here.
(function (root) {
  'use strict';
  const MAX_TEXT = 2 * 1024 * 1024;
  const MAX_URL = 8192;
  const MAX_REFS = 20000;
  function key(raw, base) {
    try {
      if (typeof raw !== 'string' || raw.length > MAX_URL) return null;
      const u = new URL(raw, base);
      if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
      u.hash = '';
      return u.href.length <= MAX_URL ? u.href : null;
    } catch (_) {
      return null;
    }
  }
  function parse(url, text) {
    const base = key(url);
    if (
      !base ||
      typeof text !== 'string' ||
      text.length > MAX_TEXT ||
      !text.trimStart().startsWith('#EXTM3U')
    )
      return null;
    const media = new Set(),
      children = new Set(),
      initialization = new Set();
    let next = null,
      referenceChars = 0,
      lines = 0,
      truncated = false;
    function add(target, raw) {
      const value = key(raw, base);
      if (!value || target.has(value)) return;
      if (media.size + children.size + initialization.size >= MAX_REFS || referenceChars + value.length > MAX_TEXT) {
        truncated = true;
        return;
      }
      target.add(value);
      referenceChars += value.length;
    }
    // Iterate lazily so newline-heavy input does not allocate millions of rows.
    for (const matchLine of text.matchAll(/[^\r\n]+/g)) {
      if (++lines > 40000 || truncated) {
        truncated = true;
        break;
      }
      const s = matchLine[0].trim();
      if (!s) continue;
      if (s.startsWith('#EXT-X-STREAM-INF:')) {
        next = children;
        continue;
      }
      if (s.startsWith('#EXTINF:')) {
        next = media;
        continue;
      }
      if (s.startsWith('#EXT-X-MAP:')) {
        const map = s.match(/(?:^|[:,])\s*URI="([^"]+)"/);
        if (map) add(initialization, map[1]);
        continue;
      }
      // Initialization sections, encryption keys, and preload hints are not
      // proof of playback. Only actual media parts count for low-latency HLS.
      const target =
        s.startsWith('#EXT-X-MEDIA:') && /(?:[:,])\s*TYPE=(?:AUDIO|VIDEO)(?:,|$)/.test(s)
          ? children
          : s.startsWith('#EXT-X-PART:')
            ? media
            : null;
      if (target) {
        const match = s.match(/(?:^|[:,])\s*URI="([^"]+)"/);
        if (match) add(target, match[1]);
      } else if (!s.startsWith('#')) {
        if (next) add(next, s);
        next = null;
      }
    }
    // Shared init/media URLs need byte-range evidence we do not have here.
    // Do not let an initialization request alone unlock such a playlist.
    for (const url of initialization) media.delete(url);
    return { url: base, media, children, truncated };
  }
  // Each XML prolog/comment is consumed once; fetched text cannot trigger backtracking.
  function isDashManifest(text) {
    let at = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
    function whitespace() { while (at < text.length && /\s/.test(text[at])) at++; }
    whitespace();
    if (text.startsWith('<?xml', at)) {
      const end = text.indexOf('?>', at + 5);
      if (end < 0) return false;
      at = end + 2; whitespace();
    }
    while (text.startsWith('<!--', at)) {
      const end = text.indexOf('-->', at + 4);
      if (end < 0) return false;
      at = end + 3; whitespace();
    }
    const tag = /<(?:[A-Za-z_][\w.-]*:)?MPD(?:\s|>)/y;
    tag.lastIndex = at;
    return tag.test(text);
  }
  function createTracker(options = {}) {
    const tabs = new Map();
    const ttl = options.ttl || 120000;
    const clock = options.now || Date.now;
    function canonical(s, url) {
      let k = key(url);
      for (let i = 0; k && s.aliases.has(k) && i < 8; i++) k = s.aliases.get(k);
      return k;
    }
    function index(s) {
      s.mediaOwners.clear(); s.parents.clear();
      for (const row of s.manifests.values()) {
        for (const [values, target] of [[row.media, s.mediaOwners], [row.children, s.parents]]) {
          for (const value of values) {
            const url = canonical(s, value);
            if (!target.has(url)) target.set(url, new Set());
            target.get(url).add(row);
          }
        }
      }
    }
    function state(tabId) {
      if (!Number.isInteger(tabId) || tabId < 0) return null;
      if (!tabs.has(tabId)) tabs.set(tabId, {
        manifests:new Map(), recent:new Map(), aliases:new Map(),
        mediaOwners:new Map(), parents:new Map(), affected:new Set(),
      });
      const s = tabs.get(tabId);
      for (const [url, at] of s.recent) if (clock() - at > ttl) s.recent.delete(url);
      let expired = false;
      for (const [url, row] of s.manifests) {
        if (clock() - Math.max(row.seenAt,row.lastMediaAt) > 10*60000) {
          s.manifests.delete(url); expired = true;
        }
      }
      if (expired) index(s);
      return s;
    }
    function propagate(s, initial) {
      const queue = [...initial];
      for (let i = 0; i < queue.length; i++) {
        const row = queue[i];
        if (row.lastMediaAt) s.affected.add(row.url);
        for (const parent of s.parents.get(row.url) || []) {
          if (parent.lastMediaAt < row.lastMediaAt) {
            parent.lastMediaAt = row.lastMediaAt;
            queue.push(parent);
          }
        }
      }
    }
    function trim(s) {
      while (s.manifests.size > 64) {
        const victim = [...s.manifests.values()].find(row => !row.children.size) || s.manifests.values().next().value;
        s.manifests.delete(victim.url);
      }
      let count = [...s.manifests.values()].reduce((n,row) => n + row.media.size + row.children.size,0);
      // Keep master links and share the media budget across separate tracks.
      for (const row of s.manifests.values()) {
        for (const url of row.media) {
          if (count <= 4096) break;
          row.media.delete(url); count--;
        }
      }
      while (count > 4096) {
        const row = s.manifests.values().next().value;
        count -= row.children.size;
        s.manifests.delete(row.url);
      }
    }
    return {
      observeManifest(tabId,url,text,requestedUrl) {
        const parsed = parse(url,text), s = state(tabId);
        if (!parsed || !s) return false;
        const alias = key(requestedUrl);
        if (alias && alias !== parsed.url) {
          s.aliases.set(alias,parsed.url);
          while (s.aliases.size > 128) s.aliases.delete(s.aliases.keys().next().value);
        }
        const old = s.manifests.get(parsed.url);
        if (old) for (const resource of old.media) {
          if (parsed.media.size >= 2048) break;
          parsed.media.add(resource);
        }
        parsed.media = new Set([...parsed.media].slice(0,2048));
        const row = {...parsed,seenAt:clock(),lastMediaAt:old?.lastMediaAt || 0};
        for (const resource of row.media) row.lastMediaAt = Math.max(row.lastMediaAt,s.recent.get(resource) || 0);
        s.manifests.delete(parsed.url); s.manifests.set(parsed.url,row);
        trim(s); index(s); s.affected.clear();
        propagate(s,s.manifests.values());
        return true;
      },
      observeRequest(tabId,rawUrl) {
        const s = state(tabId), url = key(rawUrl);
        if (!s || !url) return false;
        s.affected.clear();
        s.recent.delete(url); s.recent.set(url,clock());
        while (s.recent.size > 256) s.recent.delete(s.recent.keys().next().value);
        const owners = s.mediaOwners.get(url);
        if (!owners) return false;
        for (const row of owners) row.lastMediaAt = clock();
        propagate(s,owners);
        return true;
      },
      affectedPlaylists(tabId) {
        const s = state(tabId);
        if (!s) return [];
        const urls = new Set(s.affected);
        for (const alias of s.aliases.keys()) if (s.affected.has(canonical(s,alias))) urls.add(alias);
        return [...urls];
      },
      evidence(tabId,url) {
        const s = state(tabId);
        return s ? s.manifests.get(canonical(s,url))?.lastMediaAt || 0 : 0;
      },
      isMedia(tabId,url) {
        const s = state(tabId);
        return !!s && s.mediaOwners.has(key(url));
      },
      clearTab(tabId) { tabs.delete(tabId); },
    };
  }
  root.WV2NHlsPlayback = { parse, createTracker, isDashManifest, MAX_TEXT };
})(typeof globalThis !== 'undefined' ? globalThis : this);
