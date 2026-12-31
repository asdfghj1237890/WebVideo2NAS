// Match playback to resources explicitly declared by observed HLS playlists.
// No fetches, cookies, DNS changes, or CDN trust decisions happen here.
(function (root) {
  'use strict';
  const MAX_TEXT = 2 * 1024 * 1024;
  const MAX_URL = 8192;
  // About 5.5 hours of 2 s segments, so a long VOD stays matchable end to end.
  const MAX_REFS = 10000;
  // Per-tab budgets. One stored playlist never exceeds MAX_REFS references or
  // MAX_TEXT characters, so the newest one always fits. Two full-length tracks
  // plus their masters fit by count; by characters, two playlists at the
  // MAX_TEXT limit fill the tab.
  const TAB_MAX_REFS = 2 * MAX_REFS + 4000;
  // Per body: URL parses, and the characters they handle (base plus
  // reference), so a long page-chosen base URL cannot make each parse costly.
  const MAX_PARSES = 2 * MAX_REFS;
  const MAX_PARSE_CHARS = 8 * MAX_TEXT;
  const MAX_LINES = 40000;
  const URI_ATTR = /(?:^|[:,])\s*URI="([^"]+)"/;
  const TAB_MAX_CHARS = 2 * MAX_TEXT;
  const TAB_MAX_MANIFESTS = 64;
  // A live playlist keeps this many recently listed segments across refreshes,
  // so a request that lags a refresh still matches.
  const LIVE_MEDIA_KEEP = 2048;
  // Page-supplied bodies per tab, across all frames: a start-up burst, then a
  // steady rate. Parsing is the expensive step, so every body takes a token.
  const BODY_BURST = 8;
  const BODY_PER_SECOND = 2;
  const MAX_BUDGET_TABS = 1024;
  // A frame offers a body first and sends it only with a ticket, which takes
  // a token when issued, so bodies over the budget never reach the worker.
  const TICKET_TTL = 10000;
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
  // A live playlist lists its oldest segments first. When one is longer than
  // the per-body parse budget, return where the newest part that fits begins,
  // counting lines, URL parses and their characters the way parse() does.
  function tailStart(text, baseLength) {
    let lines = 0, steps = 0, attempts = 0, work = 0, end = text.length, start = text.length;
    // Previous line breaks, found with native searches and only moved back.
    let lf = text.lastIndexOf('\n'), cr = text.lastIndexOf('\r');
    while (end > 0) {
      while (lf >= end) lf = lf > 0 ? text.lastIndexOf('\n', lf - 1) : -1;
      while (cr >= end) cr = cr > 0 ? text.lastIndexOf('\r', cr - 1) : -1;
      const i = Math.max(lf, cr);
      // Runs of line breaks count toward no line limit, so bound the walk.
      if (++steps > 2 * MAX_LINES) return start;
      if (i + 1 === end) {
        end = i < 0 ? 0 : i;
        continue;
      }
      // Count lines as scan() does: every non-empty run between breaks,
      // whitespace-only ones included.
      const s = text.slice(i + 1, end).trim();
      end = i < 0 ? 0 : i;
      if (s && (!s.startsWith('#') || s.includes('URI="'))) {
        attempts++;
        work += baseLength + s.length;
      }
      if (++lines > MAX_LINES || attempts > MAX_PARSES || work > MAX_PARSE_CHARS) return start;
      start = i + 1;
    }
    return 0;
  }
  // Init sections declared before `start` still apply after it.
  // Every step is bounded: at most 64 candidates, each read within one
  // MAP-line length.
  function mapsBefore(text, start) {
    const uris = [];
    let at = start;
    for (let seen = 0; seen < 64 && uris.length < 16; seen++) {
      at = at > 0 ? text.lastIndexOf('#EXT-X-MAP:', at - 1) : -1;
      if (at < 0) break;
      if (at > 0 && !/[\r\n \t]/.test(text[at - 1])) continue;
      const line = text.slice(at, at + MAX_URL + 256);
      const lineEnd = line.search(/[\r\n]/);
      if (lineEnd < 0 && at + line.length < text.length) continue;
      const map = (lineEnd < 0 ? line : line.slice(0, lineEnd)).match(URI_ATTR);
      if (map) uris.push(map[1]);
    }
    return uris.reverse();
  }
  // A blob is a tab-local playlist ID only. Media requests and aliases
  // still require HTTP(S), and a blob cannot resolve relative paths.
  function playlistKey(raw) {
    if (typeof raw === 'string' && raw.length <= MAX_URL && raw.startsWith('blob:https://')) return raw;
    return key(raw);
  }
  function parse(url, text) {
    const base = playlistKey(url);
    if (
      !base ||
      typeof text !== 'string' ||
      text.length > MAX_TEXT ||
      !text.trimStart().startsWith('#EXTM3U')
    )
      return null;
    // A live playlist lists its oldest segments first. When one is longer
    // than the budget, keep its newest segments; a VOD keeps its first ones.
    const live = !text.includes('#EXT-X-ENDLIST') && !/#EXT-X-PLAYLIST-TYPE:\s*VOD/.test(text);
    const result = scan(base, text, live, live ? tailStart(text, base.length) : 0);
    return { url: base, media: result.media, children: result.children, truncated: result.truncated };
  }
  function scan(base, text, live, start) {
    const media = new Set(),
      children = new Set(),
      initialization = new Set();
    // Live media refs in listing order; entries before `head` were dropped.
    // An array, because repeatedly taking the first entry of a Set that is
    // being deleted from the front is slow. lastAt holds each URL's newest
    // position: a URL listed again moves there instead of keeping its first.
    const order = [], lastAt = new Map();
    let head = 0,
      next = null,
      referenceChars = 0,
      lines = 0,
      attempts = 0,
      work = 0,
      truncated = false;
    function full(length) {
      return media.size + children.size + initialization.size >= MAX_REFS || referenceChars + length > MAX_TEXT;
    }
    function exhausted() {
      return attempts > MAX_PARSES || work > MAX_PARSE_CHARS;
    }
    function add(target, raw) {
      // In a full live window, media and init sections make room by dropping
      // the oldest media refs; init sections must be recorded so a request
      // for one is never taken as playback.
      const sliding = live && target !== children;
      if (!sliding && full(0)) {
        truncated = true;
        return;
      }
      // URL parsing is the costly step, and its cost grows with the length
      // of the resolved URL: bound both the count and the size per body.
      attempts++;
      work += base.length + raw.length;
      if (exhausted()) {
        truncated = true;
        return;
      }
      const value = key(raw, base);
      if (!value) return;
      if (target.has(value)) {
        if (live && target === media) {
          lastAt.set(value, order.length);
          order.push(value);
        }
        return;
      }
      while (sliding && head < order.length && full(value.length)) {
        const at = head, oldest = order[head];
        order[head++] = undefined;
        // An earlier listing of a URL that is listed again later.
        if (lastAt.get(oldest) !== at) continue;
        lastAt.delete(oldest);
        media.delete(oldest);
        referenceChars -= oldest.length;
        truncated = true;
      }
      if (full(value.length)) {
        truncated = true;
        return;
      }
      target.add(value);
      if (live && target === media) {
        lastAt.set(value, order.length);
        order.push(value);
      }
      referenceChars += value.length;
    }
    if (start > 0) {
      truncated = true;
      for (const uri of mapsBefore(text, start)) {
        const value = key(uri, base);
        if (value && !initialization.has(value) && !full(value.length)) {
          initialization.add(value);
          referenceChars += value.length;
        }
      }
    }
    // Iterate lazily so newline-heavy input does not allocate millions of rows.
    for (const matchLine of (start > 0 ? text.slice(start) : text).matchAll(/[^\r\n]+/g)) {
      if (++lines > MAX_LINES || exhausted() || (truncated && !live)) {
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
        const map = s.match(URI_ATTR);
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
        const match = s.match(URI_ATTR);
        if (match) add(target, match[1]);
      } else if (!s.startsWith('#')) {
        if (next) add(next, s);
        next = null;
      }
    }
    // Store live media in order of each URL's newest listing.
    let kept = media;
    if (order.length) {
      kept = new Set();
      for (let i = head; i < order.length; i++) {
        if (lastAt.get(order[i]) === i) kept.add(order[i]);
      }
    }
    // Shared init/media URLs need byte-range evidence we do not have here.
    // Do not let an initialization request alone unlock such a playlist.
    for (const url of initialization) kept.delete(url);
    return { media: kept, children, truncated };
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
    const budgets = new Map();
    let ticketSeq = 0;
    const ttl = options.ttl || 120000;
    const clock = options.now || Date.now;
    // The body budget runs on a monotonic clock, so wall-clock steps can
    // neither refill it nor freeze it.
    const bodyClock = options.now
      || (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? () => performance.now() : Date.now);
    function resolve(s, k) {
      for (let i = 0; k && s.aliases.has(k) && i < 8; i++) k = s.aliases.get(k);
      return k;
    }
    function canonical(s, url) {
      return resolve(s, playlistKey(url));
    }
    function takeBodyToken(tabId) {
      const now = bodyClock();
      let b = budgets.get(tabId);
      if (!b) {
        b = { tokens: BODY_BURST, at: now };
        budgets.set(tabId, b);
        while (budgets.size > MAX_BUDGET_TABS) budgets.delete(budgets.keys().next().value);
      }
      // A clock that steps back must not refill the bucket twice.
      b.tokens = Math.min(BODY_BURST, b.tokens + (Math.max(0, now - b.at) * BODY_PER_SECOND) / 1000);
      b.at = Math.max(b.at, now);
      if (b.tokens < 1) return false;
      b.tokens -= 1;
      return true;
    }
    // Tickets are bound to a tab and to an owner string chosen by the caller
    // (the frame and playlist URL), are used once, and expire.
    function reserveBody(tabId, owner) {
      if (!Number.isInteger(tabId) || tabId < 0 || typeof owner !== 'string' || !takeBodyToken(tabId)) return null;
      const b = budgets.get(tabId), now = bodyClock();
      if (!b.tickets) b.tickets = new Map();
      for (const [id, t] of b.tickets) if (now - t.at > TICKET_TTL) b.tickets.delete(id);
      while (b.tickets.size >= BODY_BURST) b.tickets.delete(b.tickets.keys().next().value);
      // The owner check binds a ticket to its frame and URL; the id only has
      // to be unique, random where available.
      const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID() : String(++ticketSeq);
      b.tickets.set(id, { owner, at: now });
      return id;
    }
    function redeemBody(tabId, ticket) {
      const tickets = budgets.get(tabId)?.tickets;
      const t = ticket && tickets?.get(ticket.id);
      if (!t || t.owner !== ticket.owner) return false;
      tickets.delete(ticket.id);
      return bodyClock() - t.at <= TICKET_TTL;
    }
    function index(s) {
      s.mediaOwners.clear(); s.parents.clear();
      for (const row of s.manifests.values()) {
        for (const [values, target] of [[row.media, s.mediaOwners], [row.children, s.parents]]) {
          for (const value of values) {
            // Stored references are already normalised by parse(); only
            // aliases can change, so no URL is parsed again here.
            const url = resolve(s, value);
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
        if (clock() - activity(row) > 10*60000) {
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
    // childSeenAt: a master is posted before its variants and gets evidence
    // only once a segment plays, and a VOD master is posted only once. It
    // counts as seen whenever one of its child playlists is, so trimming and
    // expiry do not drop it ahead of the variants it lists.
    function activity(row) {
      return Math.max(row.seenAt, row.lastMediaAt, row.childSeenAt);
    }
    // Evict whole playlists, least recently active first (media playlists
    // before masters on a tie), until the tab is within budget. References
    // inside a playlist are never thinned, so a kept playlist matches fully.
    function trim(s, keep) {
      let refs = 0, chars = 0;
      for (const row of s.manifests.values()) {
        refs += row.media.size + row.children.size;
        chars += row.chars;
      }
      while (s.manifests.size > TAB_MAX_MANIFESTS || refs > TAB_MAX_REFS || chars > TAB_MAX_CHARS) {
        let victim = null;
        for (const row of s.manifests.values()) {
          if (row === keep) continue;
          if (!victim || activity(row) < activity(victim)
              || (activity(row) === activity(victim) && victim.children.size && !row.children.size)) victim = row;
        }
        if (!victim) break;
        s.manifests.delete(victim.url);
        refs -= victim.media.size + victim.children.size;
        chars -= victim.chars;
      }
    }
    return {
      // Without a ticket the body takes a token here; with one, the token was
      // taken when the ticket was issued.
      observeManifest(tabId,url,text,requestedUrl,ticket) {
        const s = state(tabId);
        if (!s || !(ticket === undefined ? takeBodyToken(tabId) : redeemBody(tabId, ticket))) return false;
        const parsed = parse(url,text);
        if (!parsed) return false;
        const alias = key(requestedUrl);
        if (alias && alias !== parsed.url) {
          s.aliases.set(alias,parsed.url);
          while (s.aliases.size > 128) s.aliases.delete(s.aliases.keys().next().value);
        }
        let chars = 0;
        for (const ref of parsed.media) chars += ref.length;
        for (const ref of parsed.children) chars += ref.length;
        const old = s.manifests.get(parsed.url);
        if (old) {
          // Media sets are stored oldest first. Carry the newest refs that a
          // live refresh dropped, ahead of the new list, within the row limits.
          const carried = [], previous = [...old.media];
          const room = Math.max(LIVE_MEDIA_KEEP, parsed.media.size) - parsed.media.size;
          for (let i = previous.length - 1; i >= 0 && carried.length < room; i--) {
            const ref = previous[i];
            if (parsed.media.has(ref)) continue;
            if (parsed.media.size + parsed.children.size + carried.length >= MAX_REFS
                || chars + ref.length > MAX_TEXT) break;
            carried.push(ref);
            chars += ref.length;
          }
          if (carried.length) parsed.media = new Set([...carried.reverse(), ...parsed.media]);
        }
        const row = {...parsed,chars,seenAt:clock(),lastMediaAt:old?.lastMediaAt || 0,childSeenAt:old?.childSeenAt || 0};
        for (const resource of row.media) row.lastMediaAt = Math.max(row.lastMediaAt,s.recent.get(resource) || 0);
        // The index still predates this body, so an aliased child is keyed by
        // the URL its master listed.
        for (const k of [parsed.url, alias]) {
          for (const parent of (k && s.parents.get(k)) || []) {
            if (parent !== old) parent.childSeenAt = row.seenAt;
          }
        }
        s.manifests.delete(parsed.url); s.manifests.set(parsed.url,row);
        trim(s,row); index(s); s.affected.clear();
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
      // The playlists a master lists, for display only: a master has no
      // length of its own, so the side panel shows its variants'.
      childrenOf(tabId,url) {
        const s = state(tabId);
        const row = s && s.manifests.get(canonical(s,url));
        return row ? [...row.children] : [];
      },
      usage(tabId) {
        const s = tabs.get(tabId);
        let refs = 0, chars = 0;
        for (const row of s ? s.manifests.values() : []) {
          refs += row.media.size + row.children.size;
          chars += row.chars;
        }
        return { manifests: s ? s.manifests.size : 0, refs, chars };
      },
      reserveBody,
      // Navigation keeps the body budget, so reloading cannot refill it, but
      // drops tickets issued for the previous page.
      clearTab(tabId) {
        tabs.delete(tabId);
        const b = budgets.get(tabId);
        if (b) b.tickets = null;
      },
      forgetTab(tabId) { tabs.delete(tabId); budgets.delete(tabId); },
    };
  }
  root.WV2NHlsPlayback = {
    parse, createTracker, isDashManifest, MAX_TEXT, MAX_REFS,
    TAB_MAX_REFS, TAB_MAX_CHARS, LIVE_MEDIA_KEEP, BODY_BURST, BODY_PER_SECOND,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
