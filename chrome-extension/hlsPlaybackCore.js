// Match playback to resources explicitly declared by observed HLS playlists.
// No fetches, cookies, DNS changes, or CDN trust decisions happen here.
(function (root) {
  'use strict';
  const MAX_TEXT = 10 * 1024 * 1024;
  const MAX_URL = 8192;
  const MAX_REFS = 100000;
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
      if (++lines > 200000 || truncated) {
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
  function createTracker(options = {}) {
    const tabs = new Map();
    const ttl = options.ttl || 120000;
    const clock = options.now || Date.now;
    function state(tabId) {
      if (!Number.isInteger(tabId) || tabId < 0) return null;
      if (!tabs.has(tabId)) {
        tabs.set(tabId, { manifests: new Map(), recent: new Map(), aliases: new Map() });
      }
      const s = tabs.get(tabId);
      for (const [url, at] of s.recent) if (clock() - at > ttl) s.recent.delete(url);
      for (const [url, row] of s.manifests)
        if (clock() - Math.max(row.seenAt, row.lastMediaAt) > 10 * 60000) s.manifests.delete(url);
      return s;
    }
    function canonical(s, url) {
      let k = key(url);
      for (let i = 0; k && s.aliases.has(k) && i < 8; i++) k = s.aliases.get(k);
      return k;
    }
    function propagate(s) {
      // A child rendition's observed media also proves its master is in use.
      // It never marks sibling renditions or an unrelated playlist.
      for (let pass = 0; pass < s.manifests.size; pass++) {
        let changed = false;
        for (const row of s.manifests.values()) {
          for (const child of row.children) {
            const at = s.manifests.get(canonical(s, child))?.lastMediaAt || 0;
            if (at > row.lastMediaAt) {
              row.lastMediaAt = at;
              changed = true;
            }
          }
        }
        if (!changed) break;
      }
    }
    return {
      observeManifest(tabId, url, text, requestedUrl) {
        const parsed = parse(url, text),
          s = state(tabId);
        if (!parsed || !s) return false;
        const alias = key(requestedUrl);
        if (alias && alias !== parsed.url) {
          s.aliases.set(alias, parsed.url);
          while (s.aliases.size > 128) s.aliases.delete(s.aliases.keys().next().value);
        }
        const old = s.manifests.get(parsed.url);
        // Merge bounded live playlist windows rather than losing a segment
        // that the player requested just before a playlist refresh arrived.
        if (old)
          for (const resource of old.media) {
            if (parsed.media.size + parsed.children.size >= MAX_REFS) break;
            parsed.media.add(resource);
          }
        // Deep matching is advisory. A budget limits cached references, not
        // detected URLs or sending; explicit validation remains available.
        if (parsed.media.size + parsed.children.size > 4096) {
          parsed.media = new Set(
            [...parsed.media].slice(0, Math.max(0, 4096 - parsed.children.size))
          );
          parsed.children = new Set([...parsed.children].slice(0, 4096));
        }
        const row = { ...parsed, seenAt: clock(), lastMediaAt: old?.lastMediaAt || 0 };
        for (const resource of row.media)
          row.lastMediaAt = Math.max(row.lastMediaAt, s.recent.get(resource) || 0);
        s.manifests.delete(parsed.url);
        s.manifests.set(parsed.url, row);
        while (
          s.manifests.size > 64 ||
          [...s.manifests.values()].reduce((n, r) => n + r.media.size + r.children.size, 0) > 4096
        ) {
          s.manifests.delete(s.manifests.keys().next().value);
        }
        propagate(s);
        return true;
      },
      observeRequest(tabId, rawUrl) {
        const s = state(tabId),
          url = key(rawUrl);
        if (!s || !url) return false;
        s.recent.delete(url);
        s.recent.set(url, clock());
        while (s.recent.size > 256) s.recent.delete(s.recent.keys().next().value);
        let found = false;
        for (const row of s.manifests.values())
          if (row.media.has(url)) {
            row.lastMediaAt = clock();
            found = true;
          }
        if (found) propagate(s);
        return found;
      },
      evidence(tabId, url) {
        const s = state(tabId);
        return s ? s.manifests.get(canonical(s, url))?.lastMediaAt || 0 : 0;
      },
      isMedia(tabId, rawUrl) {
        const s = state(tabId),
          url = key(rawUrl);
        return !!s && !!url && [...s.manifests.values()].some((row) => row.media.has(url));
      },
      clearTab(tabId) {
        tabs.delete(tabId);
      },
    };
  }
  root.WV2NHlsPlayback = { parse, createTracker, MAX_TEXT };
})(typeof globalThis !== 'undefined' ? globalThis : this);
