// Background Service Worker for Video Detection and Download Management

if (typeof importScripts === 'function') {
  importScripts('nasIdentity.js');
  importScripts('browserPipelineCore.js');
  importScripts('updateCheckCore.js');
  importScripts('hlsPlaybackCore.js');
}
const _wv2nasGlobalRoot = (typeof globalThis !== 'undefined' && globalThis) || this;
const _wv2nasBrowserPipelineCore = _wv2nasGlobalRoot.WV2NASBrowserPipeline;
if (!_wv2nasBrowserPipelineCore) {
  throw new Error('WV2NASBrowserPipeline core failed to load');
}
const _wv2nasUpdateCheckCore = _wv2nasGlobalRoot.WV2NUpdateCheckCore;
if (!_wv2nasUpdateCheckCore) {
  throw new Error('WV2NUpdateCheckCore failed to load');
}

// Store detected video URLs (m3u8, mpd, mp4)
let detectedUrls = new Set();
let currentTabUrls = {};
let currentTabUrlKeys = {};
const hlsPlaybackTracker = _wv2nasGlobalRoot.WV2NHlsPlayback.createTracker();

const hlsRowsByTab = new Map();
// Keep the text out of the panel and storage. Dropping a tab's rows
// also releases its playlists, even if the page has already revoked the URL.
const browserPlaylists = new WeakMap();

function registerBrowserPlaylist(sender, url, text) {
  const tabId = sender.tab.id;
  const page = tryGetUrl(sender.tab.url);
  if (!page || page.protocol !== 'https:' || page.username || page.password) return;
  page.hash = '';

  // No network base exists. Only handle standalone, unencrypted VOD
  // playlists with absolute HTTPS segments. Reject nested requests.
  const summary = summarizeM3u8(text);
  if (!summary?.duration || summary.isLive || /<MPD/i.test(text) || !/^#EXT-X-ENDLIST[ \t]*$/m.test(text)) return;
  let first = null;
  let count = 0;
  let needsUri = false;
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    const ref = line.trim();
    if (ref.startsWith('#EXTINF:')) {
      if (needsUri) return;
      needsUri = true;
    }
    if (!ref || ref.startsWith('#')) {
      if (/^#EXT-X-(KEY|SESSION-KEY|STREAM-INF|I-FRAME-STREAM-INF|MEDIA:|PART:|PRELOAD-HINT|MAP:|DEFINE:)/i.test(ref)) return;
      continue;
    }
    if (!needsUri || ref.length > 8192 || !/^https:\/\//i.test(ref)) return;
    const media = tryGetUrl(ref);
    if (!media || media.username || media.password || ++count > _wv2nasGlobalRoot.WV2NHlsPlayback.MAX_REFS) return;
    if (!first) first = media;
    needsUri = false;
  }
  if (!first || needsUri) return;

  const list = currentTabUrls[tabId] ||= [];
  const inline = list.filter(row => browserPlaylists.has(row));
  if (inline.length >= 2) {
    list.splice(list.indexOf(inline[0]), 1);
    hlsRowsByTab.get(tabId)?.delete(inline[0].url);
  }
  const row = {
    url, tabId, frameId: sender.frameId, timestamp: Date.now(),
    pageUrl: page.href, pageTitle: sender.tab.title || '', detectedFormat: 'm3u8',
    duration: summary.duration, browserPlaylist: true, mediaOrigin: first.origin,
  };
  browserPlaylists.set(row, { text, referer: new URL(sender.url).origin + '/' });
  list.push(row);
  if (!hlsRowsByTab.has(tabId)) hlsRowsByTab.set(tabId, new Map());
  hlsRowsByTab.get(tabId).set(url, row);
  updateBadge(tabId);
  notifyDetectedUrlsUpdated(tabId);
}

// A body ticket belongs to the frame that offered the body, for that URL.
function hlsBodyOwner(sender, url) {
  return `${sender.frameId ?? 0}\n${url}`;
}
function hlsRowKey(raw) {
  try { const url = new URL(raw); url.hash = ''; return url.href; }
  catch (_) { return raw; }
}
function applyObservedHlsPlayback(tabId, urls) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  let changed = false;
  const rows = urls ? urls.map(url => hlsRowsByTab.get(tabId)?.get(hlsRowKey(url))).filter(Boolean) : currentTabUrls[tabId] || [];
  for (const row of rows) {
    const at = hlsPlaybackTracker.evidence(tabId, row.url);
    if (at && (!row.playbackObserved || at > (row.lastSegmentAt || 0))) {
      row.playbackObserved = true; row.lastSegmentAt = at; changed = true;
    }
  }
  // Page-supplied playlist bodies are advisory. Keep every detected row,
  // even when a body claims it is a fragment; never suppress future capture.
  for (const row of rows) {
    const hint = !row.directDash && hlsPlaybackTracker.isMedia(tabId, row.url);
    if (!!row.hlsSegmentHint !== hint) { row.hlsSegmentHint = hint; changed = true; }
  }
  if (changed) notifyDetectedUrlsUpdated(tabId);
}
let lastNotifyAtByTab = {};
let deepHitsByTab = {};

// Some sites fetch media via Service Worker / browser context where tabId is -1.
// Keep these "orphan" detections and later attach them to the active tab by initiator/documentUrl.
let orphanUrlInfos = [];
let orphanUrlKeys = new Set();

// Store captured request headers for m3u8 URLs
let capturedHeaders = {};

// Track user-clicked video per tab (for accurate "Now Playing" detection)
// Key: tabId, Value: { videoSrc, videoIndex, videoCount, pageUrl, timestamp, matchedUrl }
let userClickedVideoByTab = {};

// Authoritative DOM playback state from content.js. Segment requests may
// continue briefly after pause because players buffer ahead; a known paused
// state must therefore override request-based "Now Playing" heuristics.
// Key: tabId, Value: { isPlaying, timestamp, media: { targetKey: state } }
let videoPlaybackStateByTab = {};
const MAX_TRACKED_MEDIA_PER_TAB = 32;

// JSON DASH discovery and the first .m4s request race each other. The page
// can start the selected track while inject.js is still cloning/parsing the
// play-info response, so there may be no registered direct-DASH row when
// onBeforeRequest first sees the media request. Retain a small, tab-scoped
// window of those requests and backfill playback evidence when the JSON row
// arrives a moment later.
let recentDirectDashTrackRequestsByTab = {};
const DIRECT_DASH_TRACK_REQUEST_WINDOW_MS = 2 * 60_000;
const MAX_RECENT_DIRECT_DASH_TRACK_REQUESTS_PER_TAB = 64;

// Cached thumbnails per tab from content.js
// Key: tabId, Value: { pageUrl, pageThumbnail, posters: [{ poster, src, index }] }
let pageThumbnailsByTab = {};

// Cached video duration / live status per URL
// Key: url, Value: { duration: number|null, isLive: bool, ts: number }
let videoMetaByUrl = {};
let videoMetaProbing = new Set();
const VIDEO_META_MAX_ENTRIES = 500;
// Segment traffic is the authoritative signal for the rendition currently
// consumed by a MediaSource player. Keep the badge active across normal HLS
// buffering gaps, but let it expire shortly after playback pauses or switches.
const ACTIVE_SEGMENT_WINDOW_MS = 30_000;

// Hidden-mode AV-task pipeline: tabs we opened on the user's behalf so the
// site's own JS can produce a fresh m3u8. Keyed by tabId; expires after the
// timeout regardless of outcome so the user gets feedback.
// Value: { code, requestedAt, fired: bool, timeoutHandle, historyId }
let avPendingTabs = {};
const AV_TASK_TIMEOUT_MS = 60_000; // 60s for the page to load + emit a manifest
const AV_TASK_AUTOCLOSE_DELAY_MS = 4_000; // give the worker a chance to grab fresh cookies
const AV_HISTORY_MAX = 200; // bounded history kept in chrome.storage.local.avTaskHistory

// User settings
let userSettings = {
  autoDetect: true,
  showNotifications: true
};

function scoreUrlInfo(info) {
  const now = Date.now();
  const ts = Number(info?.timestamp) || 0;
  const ageMs = now - ts;

  let score = 0;

  const rawUrl = String(info?.url || '');
  const urlLower = rawUrl.toLowerCase();

  // Strongly prefer very recent URLs (what the player is actively fetching).
  if (ageMs < 10_000) score += 10;
  else if (ageMs < 30_000) score += 8;
  else if (ageMs < 120_000) score += 4;

  // Prefer manifests / single-file videos over segments.
  if (urlLower.includes('.m3u8')) score += 4;
  if (urlLower.includes('.mpd')) score += 4;
  if (urlLower.includes('.mp4')) score += 1;
  if (urlLower.includes('.mov')) score += 1;
  const fmt = String(info?.detectedFormat || '').toLowerCase();
  if (fmt === 'mpd' || fmt === 'm3u8') score += 4;

  // Request type hint (Chrome categorizes actual playback as "media" on many sites).
  const rt = String(info?.requestType || '').toLowerCase();
  if (rt === 'media') score += 6;

  // MP4 playback often uses Range requests. If we saw any, it's a strong signal.
  const rangeHits = Number(info?.rangeHitCount) || 0;
  if (rangeHits > 0) score += 12;

  // Repeated hits usually means the player is actively using this URL.
  const hits = Number(info?.hitCount) || 0;
  if (hits >= 3) score += 2;
  if (hits >= 10) score += 2;

  return score;
}

// Check if a detected URL matches user-clicked video
function matchesUserClickedVideo(detectedUrl, clickedInfo) {
  if (!clickedInfo || !clickedInfo.videoSrc) return false;

  const detected = String(detectedUrl || '').toLowerCase();
  const clicked = String(clickedInfo.videoSrc || '').toLowerCase();

  // Direct match
  if (detected === clicked) return true;

  // For blob: URLs, we can't match directly. The user clicked a video
  // using MediaSource/blob, so we need to rely on page URL + timing.
  // This case is handled by the caller checking if ANY video was clicked on this page.

  // Partial match: check if the detected URL's path is contained in clicked or vice versa
  try {
    const detectedPath = new URL(detectedUrl).pathname;
    const clickedPath = new URL(clickedInfo.videoSrc).pathname;
    // Check if they share the same base filename (common for adaptive streaming)
    const detectedFile = detectedPath.split('/').pop()?.split('?')[0] || '';
    const clickedFile = clickedPath.split('/').pop()?.split('?')[0] || '';
    if (detectedFile && clickedFile && detectedFile === clickedFile) return true;
  } catch (_) {
    // URL parsing failed, skip partial matching
  }

  return false;
}

function markFreshSegmentNowPlaying(scored, now = Date.now(), playbackState = null) {
  if (playbackState && playbackState.isPlaying === false) return false;

  // After a pause/resume transition, ignore segment requests left over from
  // the paused buffering period. A new request after play() will identify the
  // active rendition again.
  const playingSince = playbackState && playbackState.isPlaying === true
    ? (Number(playbackState.timestamp) || 0)
    : 0;
  let freshest = null;
  let freshestAt = -1;
  for (const item of scored || []) {
    const at = Number(item && item.lastSegmentAt) || 0;
    const age = now - at;
    if (at <= 0 || age < 0 || age > ACTIVE_SEGMENT_WINDOW_MS) continue;
    if (playingSince > 0 && at < playingSince) continue;
    if (at > freshestAt) {
      freshest = item;
      freshestAt = at;
    }
  }
  if (!freshest) return false;
  freshest.isNowPlaying = true;
  return true;
}

function playbackTargetKey(request, sender) {
  const frameId = Number.isInteger(sender && sender.frameId) ? sender.frameId : 0;
  const elementPart = request && request.videoElementId
    ? `element:${String(request.videoElementId)}`
    : `index:${Number.isInteger(request && request.videoIndex) ? request.videoIndex : -1}`;
  return `${frameId}:${elementPart}`;
}

function updateTabPlaybackState(tabId, request, sender, isPlaying) {
  const timestamp = Number(request && request.timestamp) || Date.now();
  const frameId = Number.isInteger(sender && sender.frameId) ? sender.frameId : 0;
  const targetKey = playbackTargetKey(request, sender);
  const tabState = videoPlaybackStateByTab[tabId] || { media: {} };
  if (!tabState.media || typeof tabState.media !== 'object') tabState.media = {};

  tabState.media[targetKey] = {
    isPlaying: !!isPlaying,
    timestamp,
    frameId,
    videoElementId: request && request.videoElementId || null,
    videoIndex: request && request.videoIndex,
  };

  // SPAs may replace media elements repeatedly. Retain every active element,
  // but bound stopped history so a long-lived tab cannot grow this map forever.
  const mediaEntries = Object.entries(tabState.media);
  if (mediaEntries.length > MAX_TRACKED_MEDIA_PER_TAB) {
    const stoppedOldestFirst = mediaEntries
      .filter(([, state]) => !state || state.isPlaying !== true)
      .sort(([, a], [, b]) => (Number(a && a.timestamp) || 0) - (Number(b && b.timestamp) || 0));
    let excess = mediaEntries.length - MAX_TRACKED_MEDIA_PER_TAB;
    for (const [key] of stoppedOldestFirst) {
      if (excess <= 0) break;
      if (key === targetKey) continue;
      delete tabState.media[key];
      excess -= 1;
    }
  }

  const active = Object.values(tabState.media)
    .filter(state => state && state.isPlaying === true)
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
  const representative = active[0] || tabState.media[targetKey];
  tabState.isPlaying = active.length > 0;
  tabState.timestamp = Number(representative && representative.timestamp) || timestamp;
  tabState.frameId = representative && representative.frameId;
  tabState.videoElementId = representative && representative.videoElementId;
  tabState.videoIndex = representative && representative.videoIndex;
  videoPlaybackStateByTab[tabId] = tabState;
  return tabState;
}

function getSortedUrlsForTab(tabId) {
  const list = Array.isArray(currentTabUrls[tabId]) ? currentTabUrls[tabId] : [];
  const scored = list.map((u) => {
    const score = scoreUrlInfo(u);
    return { ...u, score, isNowPlaying: false };
  });

  scored.sort((a, b) => (b.score - a.score) || ((b.timestamp || 0) - (a.timestamp || 0)));

  const playbackState = videoPlaybackStateByTab[tabId] || null;
  if (playbackState && playbackState.isPlaying === false) return scored;

  // A fresh segment request identifies the exact active rendition and is more
  // reliable than DOM play events whose currentSrc is often only a blob: URL.
  if (markFreshSegmentNowPlaying(scored, Date.now(), playbackState)) return scored;

  // Check for user-clicked video first (most accurate signal)
  const clickedInfo = userClickedVideoByTab[tabId];
  const clickAge = clickedInfo ? (Date.now() - (clickedInfo.timestamp || 0)) : Infinity;
  const isClickRecent = clickAge <= 10 * 60_000; // Click valid for 10 minutes

  if (isClickRecent && clickedInfo) {
    // Method 1: Use matchedUrl if we already associated a URL with this click
    if (clickedInfo.matchedUrl) {
      for (const item of scored) {
        if (item.url === clickedInfo.matchedUrl) {
          item.isNowPlaying = true;
          return scored;
        }
      }
    }

    // Fallback: Direct src matching (for videos with direct mp4/m3u8 src)
    if (clickedInfo.videoSrc && !clickedInfo.videoSrc.startsWith('blob:')) {
      for (const item of scored) {
        if (matchesUserClickedVideo(item.url, clickedInfo)) {
          item.isNowPlaying = true;
          return scored;
        }
      }
    }

    // Last resort: if only one URL, mark it
    if (scored.length === 1) {
      scored[0].isNowPlaying = true;
      return scored;
    }
  }

  // No user click info or no match = no "Now Playing" badge
  return scored;
}

function safeOrigin(u) {
  try {
    return new URL(u).origin;
  } catch (_) {
    return null;
  }
}

function tryGetUrl(u) {
  try { return new URL(u); } catch (_) { return null; }
}

function hasCookieHeader(headers) {
  if (!headers) return false;
  for (const k of Object.keys(headers)) {
    if (typeof k === 'string' && k.toLowerCase() === 'cookie') return true;
  }
  return false;
}

function hasQueryString(url) {
  const u = tryGetUrl(url);
  return !!(u && u.search && u.search.length > 1);
}

function shouldKeepClickedDetectedSignedUrl(targetUrl, targetInfo, best) {
  if (!targetInfo || !targetInfo.detectedFormat || !best || best.url === targetUrl) return false;
  if (!hasQueryString(targetUrl)) return false;

  const targetTs = Number(targetInfo.timestamp) || 0;
  const bestTs = Number(best.entry && best.entry.timestamp) || 0;
  if (!targetTs) return false;

  return !bestTs || targetTs >= bestTs;
}

const _WV2NAS_SIGNED_REFRESH_QUERY_KEYS = [
  'v', 'exp', 'expires', 'auth', 'token', 'signature', 'sig',
];
const _WV2NAS_SIGNED_EXP_QUERY_KEYS = ['exp', 'expires'];
const _WV2NAS_SIGNED_AUTH_QUERY_KEYS = ['auth', 'token', 'signature', 'sig'];

function _wv2nasUrlDir(u) {
  return u.pathname.replace(/[^/]*$/, '');
}

function _wv2nasQueryNumber(u, keys) {
  for (const key of keys) {
    if (!u.searchParams.has(key)) continue;
    const n = Number(u.searchParams.get(key));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function _wv2nasHasAnyQueryKey(u, keys) {
  return keys.some((key) => u.searchParams.has(key));
}

function _wv2nasRefreshSignedUrlFromAnchor(url, anchorUrl) {
  const target = tryGetUrl(url);
  const anchor = tryGetUrl(anchorUrl);
  if (!target || !anchor) return url;
  if (!_wv2nasHasAnyQueryKey(target, _WV2NAS_SIGNED_EXP_QUERY_KEYS)) return url;
  if (!_wv2nasHasAnyQueryKey(target, _WV2NAS_SIGNED_AUTH_QUERY_KEYS)) return url;
  if (!_wv2nasHasAnyQueryKey(anchor, _WV2NAS_SIGNED_EXP_QUERY_KEYS)) return url;
  if (!_wv2nasHasAnyQueryKey(anchor, _WV2NAS_SIGNED_AUTH_QUERY_KEYS)) return url;
  if (_wv2nasUrlDir(target) !== _wv2nasUrlDir(anchor)) return url;

  const targetExp = _wv2nasQueryNumber(target, _WV2NAS_SIGNED_EXP_QUERY_KEYS);
  const anchorExp = _wv2nasQueryNumber(anchor, _WV2NAS_SIGNED_EXP_QUERY_KEYS);
  if (targetExp == null || anchorExp == null || targetExp >= anchorExp) return url;

  let changed = false;
  for (const key of _WV2NAS_SIGNED_REFRESH_QUERY_KEYS) {
    if (!target.searchParams.has(key) || !anchor.searchParams.has(key)) continue;
    const nextValue = anchor.searchParams.get(key);
    if (target.searchParams.get(key) !== nextValue) {
      target.searchParams.set(key, nextValue);
      changed = true;
    }
  }
  return changed ? target.href : url;
}

function _wv2nasRefreshSignedUrlFromAnchors(url, anchors) {
  let out = url;
  for (const anchor of anchors || []) {
    out = _wv2nasRefreshSignedUrlFromAnchor(out, anchor);
  }
  return out;
}

function _wv2nasRefreshSignedPlanUrls(plan, anchors) {
  if (!plan || !anchors || anchors.length === 0) return plan;
  const refresh = (url) => (
    typeof url === 'string' ? _wv2nasRefreshSignedUrlFromAnchors(url, anchors) : url
  );

  plan.source_url = refresh(plan.source_url);
  plan.selected_variant_url = refresh(plan.selected_variant_url);
  plan.init_segment_url = refresh(plan.init_segment_url);

  for (const track of Object.values(plan.tracks || {})) {
    if (!track) continue;
    track.init_segment_url = refresh(track.init_segment_url);
    for (const segment of track.segments || []) {
      if (!segment) continue;
      segment.url = refresh(segment.url);
      if (segment.key && segment.key.uri) {
        segment.key.uri = refresh(segment.key.uri);
      }
    }
  }

  return plan;
}

// One tab can play multiple videos. Keep every non-auth parameter
// (including v and repeated keys) when comparing playlist identities.
function manifestIdentity(url) {
  const copy = new URL(url.href);
  for (const key of _WV2NAS_SIGNED_AUTH_QUERY_KEYS) copy.searchParams.delete(key);
  for (const key of _WV2NAS_SIGNED_EXP_QUERY_KEYS) copy.searchParams.delete(key);
  copy.searchParams.sort();
  return copy.href;
}

// Pick the best captured-headers entry to substitute in for `targetUrl`
// when sending to NAS. The substitute lets us re-key from a "clean" URL the
// user clicked to the tokenized URL the player actually fetched (with the
// matching cookies/Referer captured at fetch time).
//
// Same-tab hard filter — the substitute MUST come from the same tab that
// the user clicked Send from. Without this, when tabs A/B/C are all on the
// same site, every capture matches the origin prefix and the
// most-recent-timestamp tie-breaker silently swaps in another tab's video
// URL — so sending from tab B/C ends up downloading tab A's video.
//
// `sourceTabId` is the tab the user clicked Send from. When unknown
// (orphan/service-worker capture path), fall back to strict initiator
// equality, which is still tighter than the old origin-prefix scoring
// because a full URL doesn't match a different page on the same origin.
function findBestCapturedEntry(targetUrl, sourcePageUrl, sourceTabId) {
  const t = tryGetUrl(targetUrl);
  if (!t) return null;

  const identity = manifestIdentity(t);
  const signed = _wv2nasHasAnyQueryKey(t, _WV2NAS_SIGNED_AUTH_QUERY_KEYS);
  const expiry = _wv2nasQueryNumber(t, _WV2NAS_SIGNED_EXP_QUERY_KEYS);
  let best = null;
  const hasSourceTab = (typeof sourceTabId === 'number' && sourceTabId >= 0);

  for (const [k, entry] of Object.entries(capturedHeaders)) {
    const ku = tryGetUrl(k);
    if (!ku || !entry) continue;

    // Only consider manifest captures (m3u8/mpd or Content-Type detected)
    const kl = k.toLowerCase();
    const isManifestByExt = kl.includes('.m3u8') || kl.includes('.mpd');
    const detectedInfo = getDetectedUrlInfo(
      k,
      hasSourceTab ? sourceTabId : undefined,
    );
    // JSON DASH uses detectedFormat='mpd' for UI/routing, but this key is a
    // complete binary track, never a manifest substitute for another tile.
    if (detectedInfo && detectedInfo.directDash) continue;
    const isManifestByFormat = !!(detectedInfo && detectedInfo.detectedFormat);
    if (!isManifestByExt && !isManifestByFormat) continue;

    if (hasSourceTab) {
      if (entry.tabId !== sourceTabId) continue;
    } else {
      if (!sourcePageUrl) continue;
      if (entry.initiator !== sourcePageUrl) continue;
    }

    if (k !== targetUrl) {
      if (ku.origin !== t.origin || ku.pathname !== t.pathname) continue;
      if (!_wv2nasHasAnyQueryKey(ku, _WV2NAS_SIGNED_AUTH_QUERY_KEYS)) continue;
      if (manifestIdentity(ku) !== identity) continue;
      // Never trade an already signed selection for an unproven refresh.
      if (signed || expiry != null) {
        const nextExpiry = _wv2nasQueryNumber(ku, _WV2NAS_SIGNED_EXP_QUERY_KEYS);
        if (expiry == null || nextExpiry == null || nextExpiry <= expiry) continue;
      }
    }

    let score = 10; // anchor (same-tab or same-page confirmed by hard filter)
    if (ku.origin === t.origin) score += 5;
    if (ku.pathname === t.pathname) score += 2;
    // Prefer tokenized URLs (query params) as they often map to full playlists
    if (ku.search && ku.search.length > 1) score += 3;
    // Prefer captured requests that already carried Cookie headers
    if (hasCookieHeader(entry.headers)) score += 3;
    if (entry.timestamp && (Date.now() - entry.timestamp) < 60_000) score += 1;

    if (!best || score > best.score ||
        (score === best.score && (entry.timestamp || 0) > (best.entry.timestamp || 0))) {
      best = { url: k, entry, score };
    }
  }
  return best;
}

// Attach a thumbnail (poster match → page og:image) to each URL row.
function enrichWithThumbnails(rows, tabId) {
  const cache = pageThumbnailsByTab[tabId];
  const posters = (cache && Array.isArray(cache.posters)) ? cache.posters : [];
  const fallback = (cache && cache.pageThumbnail) || null;
  return rows.map((row) => {
    if (!row || !row.url) return row;
    let next = row;

    // --- thumbnail ---
    if (cache) {
      let thumb = null;
      for (const p of posters) {
        if (!p || !p.poster) continue;
        if (p.src && p.src === row.url) { thumb = p.poster; break; }
      }
      if (!thumb && fallback) thumb = fallback;
      if (thumb) next = { ...next, thumbnail: thumb };
    }

    // --- duration / live ---
    const meta = knownVideoMeta(tabId, row.url);
    if (meta) {
      if (meta.isLive) next = { ...next, isLive: true };
      else if (meta.duration != null) next = { ...next, duration: meta.duration };
    }
    return next;
  });
}

// ---- Duration / live probe (m3u8 + mpd) ----
function rememberVideoMeta(url, value, tabId) {
  videoMetaByUrl[url] = { ...value, ts: Date.now() };
  // Bound the cache: simple FIFO trim by insertion order.
  const keys = Object.keys(videoMetaByUrl);
  if (keys.length > VIDEO_META_MAX_ENTRIES) {
    const drop = keys.slice(0, keys.length - VIDEO_META_MAX_ENTRIES);
    for (const k of drop) delete videoMetaByUrl[k];
  }
  if (tabId != null && tabId >= 0) {
    notifyDetectedUrlsUpdated(tabId);
  }
}

function parseISO8601Duration(s) {
  // Subset: PT[H][M][S], floats allowed on seconds.
  const m = /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(String(s || ''));
  if (!m) return null;
  return (parseFloat(m[1] || 0) * 3600) + (parseFloat(m[2] || 0) * 60) + parseFloat(m[3] || 0);
}

// Display facts from one HLS playlist text: a master's variant URIs (at most
// 16, in order), or a media playlist's #EXTINF total. A media playlist without
// #EXT-X-ENDLIST is live. Linear in the text; it never splits it into lines.
function summarizeM3u8(text) {
  if (typeof text !== 'string') return null;
  if (/^#EXT-X-STREAM-INF/m.test(text)) {
    const variants = [];
    for (const m of text.matchAll(/^#EXT-X-STREAM-INF[^\r\n]*\r?\n([^\r\n]*)/gm)) {
      const uri = m[1].trim();
      if (uri && !uri.startsWith('#')) variants.push(uri);
      if (variants.length >= 16) break;
    }
    return { variants };
  }
  if (!/^#EXT-X-ENDLIST/m.test(text)) return { duration: null, isLive: true };
  let total = 0;
  for (const m of text.matchAll(/^#EXTINF:([0-9]+(?:\.[0-9]+)?)/gm)) total += parseFloat(m[1]);
  return Number.isFinite(total) && total > 0 ? { duration: total, isLive: false } : null;
}

async function probeM3u8(url, depth) {
  if (depth > 1) return null;
  let res;
  try { res = await fetch(url, { credentials: 'omit', cache: 'no-store' }); }
  catch (_) { return null; }
  if (!res.ok) return null;
  const meta = summarizeM3u8(await res.text());
  // Master playlist — descend into the first variant.
  if (meta && meta.variants) {
    if (!meta.variants.length) return null;
    let absolute;
    try { absolute = new URL(meta.variants[0], url).href; } catch (_) { return null; }
    return probeM3u8(absolute, depth + 1);
  }
  return meta;
}

// The panel's lengths come from probeVideoMeta(), which fetches the playlist
// again from the extension. Some CDNs refuse that request (it carries the
// extension's Origin), so their rows showed no length. A ticketed body the
// page itself fetched carries the same facts, but they are the page's claims:
// they stay with that tab's rows, never replace a probed value, and are
// dropped with the tab's rows.
const pageVideoMetaByTab = new Map();
const PAGE_VIDEO_META_MAX_PER_TAB = 256;

function knownVideoMeta(tabId, url) {
  const meta = videoMetaByUrl[url];
  if (meta && (meta.isLive || meta.duration != null)) return meta;
  return pageVideoMetaByTab.get(tabId)?.get(url) || null;
}

function rememberPageManifestMeta(tabId, urls, text) {
  const rowsByKey = hlsRowsByTab.get(tabId);
  if (!rowsByKey) return;
  if (!pageVideoMetaByTab.has(tabId)) pageVideoMetaByTab.set(tabId, new Map());
  const pageMeta = pageVideoMetaByTab.get(tabId);
  let changed = false;
  const remember = (url, meta) => {
    pageMeta.delete(url);
    pageMeta.set(url, { duration: meta.duration, isLive: !!meta.isLive });
    while (pageMeta.size > PAGE_VIDEO_META_MAX_PER_TAB) pageMeta.delete(pageMeta.keys().next().value);
    changed = true;
  };
  const summary = summarizeM3u8(text);
  if (summary && !summary.variants) {
    for (const url of urls) {
      const row = typeof url === 'string' ? rowsByKey.get(hlsRowKey(url)) : null;
      if (row && !knownVideoMeta(tabId, row.url)) remember(row.url, summary);
    }
  }
  // A master has no length of its own; it takes the first known one among the
  // playlists it lists. Its body can arrive before or after theirs.
  for (const row of rowsByKey.values()) {
    if (knownVideoMeta(tabId, row.url)) continue;
    for (const child of hlsPlaybackTracker.childrenOf(tabId, row.url)) {
      const childRow = rowsByKey.get(child);
      const childMeta = childRow && knownVideoMeta(tabId, childRow.url);
      if (childMeta) { remember(row.url, childMeta); break; }
    }
  }
  if (changed) notifyDetectedUrlsUpdated(tabId);
}

async function probeMpd(url) {
  let res;
  try { res = await fetch(url, { credentials: 'omit', cache: 'no-store' }); }
  catch (_) { return null; }
  if (!res.ok) return null;
  const text = await res.text();
  // Live profile? Most live MPDs have type="dynamic".
  const isLive = /\btype\s*=\s*["']dynamic["']/.test(text);
  if (isLive) return { duration: null, isLive: true };
  const m = /\bmediaPresentationDuration\s*=\s*["']([^"']+)["']/.exec(text);
  if (!m) return null;
  const d = parseISO8601Duration(m[1]);
  if (d == null || d <= 0) return null;
  return { duration: d, isLive: false };
}

async function probeVideoMeta(row, tabId) {
  if (!row || !row.url) return;
  const url = row.url;
  // hasOwnProperty so a stored "failed" entry still counts as cached.
  if (Object.prototype.hasOwnProperty.call(videoMetaByUrl, url)) return;
  if (videoMetaProbing.has(url)) return;

  // A manifest-less DASH candidate points at the complete binary video track,
  // not MPD XML. Never feed that URL to probeMpd(). Besides returning nonsense,
  // res.text() would buffer the entire .m4s file in the service worker. The JSON
  // payload already gave us its duration when available.
  if (row.directDash) {
    const duration = Number(row.duration);
    videoMetaByUrl[url] = {
      duration: Number.isFinite(duration) && duration > 0 ? duration : null,
      isLive: false,
      ts: Date.now(),
    };
    return;
  }

  const lower = url.toLowerCase();
  const fmt = String(row.detectedFormat || '').toLowerCase();
  let probeFn = null;
  if (lower.includes('.m3u8') || fmt === 'm3u8') probeFn = () => probeM3u8(url, 0);
  else if (lower.includes('.mpd') || fmt === 'mpd') probeFn = () => probeMpd(url);
  else return; // mp4 etc. — no cheap probe

  videoMetaProbing.add(url);
  try {
    const result = await probeFn();
    if (result) {
      console.log('[WV2N probe] duration =', result.duration, 'live =', result.isLive, '←', url);
      rememberVideoMeta(url, result, tabId);
    } else {
      console.log('[WV2N probe] no duration found ←', url);
      // Negative cache so we don't refetch on every refresh.
      videoMetaByUrl[url] = { duration: null, isLive: false, ts: Date.now() };
    }
  } catch (e) {
    console.log('[WV2N probe] failed:', e && e.message, '←', url);
    videoMetaByUrl[url] = { duration: null, isLive: false, ts: Date.now() };
  } finally {
    videoMetaProbing.delete(url);
  }
}

function scheduleProbesForRows(rows, tabId) {
  for (const row of rows) {
    if (row && row.url && !row.browserPlaylist) probeVideoMeta(row, tabId);
  }
}

function pruneOrphans() {
  // Keep this list bounded to avoid unbounded growth.
  const MAX = 200;
  const MAX_AGE_MS = 5 * 60_000;
  const now = Date.now();

  orphanUrlInfos = orphanUrlInfos
    .filter(x => x && typeof x.url === 'string' && x.url && (now - (Number(x.timestamp) || 0)) <= MAX_AGE_MS)
    .slice(-MAX);

  orphanUrlKeys = new Set(orphanUrlInfos.map(x => x.dedupeKey || x.url));
}

function getSortedUrlsForTabWithOrphans(tabId, tabUrl) {
  pruneOrphans();

  const tabList = Array.isArray(currentTabUrls[tabId]) ? currentTabUrls[tabId] : [];

  const merged = tabList.slice();
  const seen = new Set(merged.map(x => x && x.url).filter(Boolean));

  // Orphans (service-worker / no-tabId requests) attach to a tab ONLY when
  // the orphan's recorded page URL exactly matches this tab's current URL.
  // The previous code matched by origin — which leaked across tabs whenever
  // the user had two pages of the same site open (the canonical multi-tab
  // bulk-send case for this extension). Switching from Tab 1 to Tab 2 still
  // showed Tab 1's video URLs because both tabs shared an origin and both
  // pulled the same orphans from the global store. Strict per-tab now: if
  // the orphan can't be tied to a *specific* tab via its pageUrl, it stays
  // invisible (acceptable trade-off — orphans are rare; PWAs that capture a
  // pageUrl still attach to exactly one tab; sites without a captured
  // pageUrl simply don't get detection through this path).
  if (tabUrl) {
    for (const info of orphanUrlInfos) {
      if (!info || !info.url) continue;
      if (seen.has(info.url)) continue;
      if (info.pageUrl && info.pageUrl === tabUrl) {
        merged.push(info);
        seen.add(info.url);
      }
    }
  }

  const scored = merged.map((u) => {
    const score = scoreUrlInfo(u);
    return { ...u, score, isNowPlaying: false };
  });

  scored.sort((a, b) => (b.score - a.score) || ((b.timestamp || 0) - (a.timestamp || 0)));

  const playbackState = videoPlaybackStateByTab[tabId] || null;
  if (playbackState && playbackState.isPlaying === false) return scored;

  if (markFreshSegmentNowPlaying(scored, Date.now(), playbackState)) return scored;

  // Check for user-clicked video first (most accurate signal)
  const clickedInfo = userClickedVideoByTab[tabId];
  const clickAge = clickedInfo ? (Date.now() - (clickedInfo.timestamp || 0)) : Infinity;
  const isClickRecent = clickAge <= 10 * 60_000; // Click valid for 10 minutes

  if (isClickRecent && clickedInfo) {
    // Method 1: Use matchedUrl if we already associated a URL with this click
    if (clickedInfo.matchedUrl) {
      for (const item of scored) {
        if (item.url === clickedInfo.matchedUrl) {
          item.isNowPlaying = true;
          return scored;
        }
      }
    }

    // Fallback: Direct src matching (for videos with direct mp4/m3u8 src)
    if (clickedInfo.videoSrc && !clickedInfo.videoSrc.startsWith('blob:')) {
      for (const item of scored) {
        if (matchesUserClickedVideo(item.url, clickedInfo)) {
          item.isNowPlaying = true;
          return scored;
        }
      }
    }

    // Last resort: if only one URL, mark it
    if (scored.length === 1) {
      scored[0].isNowPlaying = true;
      return scored;
    }
  }

  // No user click info or no match = no "Now Playing" badge
  return scored;
}

function notifyDetectedUrlsUpdated(tabId) {
  if (tabId == null || typeof tabId !== 'number' || tabId < 0) return;
  const now = Date.now();
  const last = Number(lastNotifyAtByTab[tabId]) || 0;
  if (now - last < 1000) return; // throttle to avoid spamming UI
  lastNotifyAtByTab[tabId] = now;

  try {
    chrome.runtime.sendMessage({ action: 'detectedUrlsUpdated', tabId }, () => {
      // Ignore "no receiver" errors when sidepanel isn't open.
      void chrome.runtime.lastError;
    });
  } catch (_) {
    // Ignore (service worker may be shutting down)
  }
}

function pruneDeepHitsForTab(tabId) {
  const MAX = 20;
  const MAX_AGE_MS = 10 * 60_000;
  const now = Date.now();
  const list = Array.isArray(deepHitsByTab[tabId]) ? deepHitsByTab[tabId] : [];
  deepHitsByTab[tabId] = list
    .filter(x => x && (now - (Number(x.timestamp) || 0)) <= MAX_AGE_MS)
    .slice(-MAX);
  return deepHitsByTab[tabId];
}

function registerDeepHit(tabId, payload) {
  if (tabId == null || typeof tabId !== 'number' || tabId < 0) return;
  const list = pruneDeepHitsForTab(tabId);
  const key = [
    payload.kind || 'unknown',
    payload.format || '',
    payload.source || '',
    payload.url || '',
    payload.mime || '',
  ].join('|');
  const now = Date.now();
  const existing = list.find(x => x && x.key === key);
  if (existing) {
    existing.timestamp = now;
    existing.hitCount = (Number(existing.hitCount) || 0) + 1;
    existing.pageUrl = payload.pageUrl || existing.pageUrl || '';
  } else {
    list.push({
      key,
      kind: payload.kind || 'unknown',
      format: payload.format || null,
      source: payload.source || 'deepsearch',
      url: payload.url || null,
      mime: payload.mime || null,
      pageUrl: payload.pageUrl || '',
      timestamp: Number(payload.timestamp) || now,
      hitCount: 1,
    });
  }
  pruneDeepHitsForTab(tabId);
  notifyDetectedUrlsUpdated(tabId);
}

function getDeepHitsForTab(tabId) {
  return pruneDeepHitsForTab(tabId)
    .slice()
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
    .map(({ key, ...rest }) => rest);
}

// Load settings on startup
chrome.storage.sync.get(['autoDetect', 'showNotifications'], (result) => {
  if (result.autoDetect !== undefined) userSettings.autoDetect = result.autoDetect;
  if (result.showNotifications !== undefined) userSettings.showNotifications = result.showNotifications;
});

// Listen for settings changes
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'sync') {
    if (changes.autoDetect !== undefined) userSettings.autoDetect = changes.autoDetect.newValue;
    if (changes.showNotifications !== undefined) userSettings.showNotifications = changes.showNotifications.newValue;
  }
});

function isCandidateVideoUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;

  const urlLower = rawUrl.toLowerCase();
  if (!(urlLower.includes('.m3u8') || urlLower.includes('.mpd') || urlLower.includes('.mp4') || urlLower.includes('.mov'))) return false;

  // Reject obvious non-video resources even if they contain ".mp4" or ".m3u8" in the name.
  // Example: "preview_720p.mp4.jpg" is an image, not a real mp4.
  const nonVideoFinalExts = [
    '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp', '.ico',
    '.css', '.js', '.mjs',
    '.html', '.htm',
    '.json', '.txt',
    // HLS AES key resources may contain ".m3u8" in both the filename and
    // an encoded ACL path, but they are binary keys rather than manifests.
    '.m3u8key', '.m3u8.key'
  ];

  let pathnameLower = '';
  try {
    const u = new URL(rawUrl);
    pathnameLower = (u.pathname || '').toLowerCase();
  } catch (_) {
    // Fallback: strip query/fragment and treat it as a path-like string
    pathnameLower = rawUrl.split(/[?#]/)[0].toLowerCase();
  }

  const lastSegment = pathnameLower.split('/').pop() || '';
  // Filter out streaming segments. They create lots of "similar" URLs and are not
  // what users want to send to NAS (they are only small chunks).
  if (lastSegment.endsWith('.ts') || lastSegment.endsWith('.m4s')) return false;
  if (nonVideoFinalExts.some(ext => lastSegment.endsWith(ext))) return false;

  return true;
}

function sanitizeDirectDashTrack(raw, kind) {
  if (!raw || typeof raw !== 'object') return null;
  let parsed;
  try { parsed = new URL(String(raw.url || '')); } catch (_) { return null; }
  // Browser-side plans require HTTPS so DNS-rebinding protection can remain
  // fail-closed between API validation and the extension's later fetch.
  if (parsed.protocol !== 'https:') return null;

  const mimeType = String(raw.mimeType || raw.mime_type || '').toLowerCase().slice(0, 200);
  if (mimeType && !mimeType.startsWith(`${kind}/`)) return null;
  if (!/\.m4s$/i.test(parsed.pathname) && !mimeType.startsWith(`${kind}/`)) return null;

  const positiveNumber = (value, max = Number.MAX_SAFE_INTEGER) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 && n <= max ? n : null;
  };
  const backupUrls = [];
  for (const candidate of Array.isArray(raw.backupUrls) ? raw.backupUrls.slice(0, 3) : []) {
    try {
      const backup = new URL(String(candidate));
      if (backup.protocol === 'https:') backupUrls.push(backup.href);
    } catch (_) { /* ignore malformed backup */ }
  }

  return {
    url: parsed.href,
    backupUrls,
    mimeType: mimeType || null,
    codecs: raw.codecs == null ? null : String(raw.codecs).slice(0, 200),
    width: positiveNumber(raw.width, 32768),
    height: positiveNumber(raw.height, 32768),
    bandwidth: positiveNumber(raw.bandwidth),
    contentLength: positiveNumber(raw.contentLength),
    representationId: raw.representationId == null
      ? null : String(raw.representationId).slice(0, 100),
  };
}

function directDashResourceKey(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch (_) {
    return null;
  }
}

function directDashExactResourceKey(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    // Fragments never reach the network. Preserve the query because some
    // players distinguish representations only by query parameters.
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch (_) {
    return null;
  }
}

function pruneRecentDirectDashTrackRequests(tabId, now = Date.now()) {
  const rows = Array.isArray(recentDirectDashTrackRequestsByTab[tabId])
    ? recentDirectDashTrackRequestsByTab[tabId]
    : [];
  const fresh = rows
    .filter((row) => {
      const timestamp = Number(row && row.timestamp) || 0;
      const age = now - timestamp;
      return row && row.resourceKey && row.exactKey && timestamp > 0 && age >= 0
        && age <= DIRECT_DASH_TRACK_REQUEST_WINDOW_MS;
    })
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-MAX_RECENT_DIRECT_DASH_TRACK_REQUESTS_PER_TAB);
  if (fresh.length > 0) {
    recentDirectDashTrackRequestsByTab[tabId] = fresh;
  } else {
    delete recentDirectDashTrackRequestsByTab[tabId];
  }
  return fresh;
}

function rememberRecentDirectDashTrackRequest(details, now = Date.now()) {
  const tabId = details && details.tabId;
  if (tabId == null || typeof tabId !== 'number' || tabId < 0) return null;
  const rawUrl = details && details.url;
  if (!/\.m4s(?:[?#]|$)/i.test(String(rawUrl || ''))) return null;
  const resourceKey = directDashResourceKey(rawUrl);
  const exactKey = directDashExactResourceKey(rawUrl);
  if (!resourceKey || !exactKey) return null;

  const rows = pruneRecentDirectDashTrackRequests(tabId, now);
  const existing = rows.find((row) => row.exactKey === exactKey);
  if (existing) {
    existing.url = rawUrl;
    existing.resourceKey = resourceKey;
    existing.timestamp = now;
  } else {
    rows.push({ resourceKey, exactKey, url: rawUrl, timestamp: now });
  }
  recentDirectDashTrackRequestsByTab[tabId] = rows
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-MAX_RECENT_DIRECT_DASH_TRACK_REQUESTS_PER_TAB);
  return existing || recentDirectDashTrackRequestsByTab[tabId]
    .find((row) => row.exactKey === exactKey) || null;
}

function uniqueDirectDashCandidates(tabId, extraDirectDash = null) {
  const candidates = (currentTabUrls[tabId] || [])
    .filter((item) => item && item.directDash);
  if (extraDirectDash) candidates.push({ directDash: extraDirectDash });
  const unique = new Map();
  for (const item of candidates) {
    const video = item.directDash && item.directDash.video;
    const key = directDashDedupeKey(video)
      || directDashExactResourceKey(video && video.url);
    if (key && !unique.has(key)) unique.set(key, item);
  }
  return Array.from(unique.values());
}

function findRecentDirectDashTrackRequest(tabId, directDash, now = Date.now()) {
  if (tabId == null || typeof tabId !== 'number' || tabId < 0) return null;
  const candidate = { directDash };
  const videoKeys = directDashTrackResourceKeys(candidate, 'video');
  if (videoKeys.size === 0) return null;

  const recentRequests = pruneRecentDirectDashTrackRequests(tabId, now);
  const newestMatching = (resourceKeys, field) => {
    let newest = null;
    for (const row of recentRequests) {
      if (!resourceKeys.has(row[field])) continue;
      if (!newest || row.timestamp > newest.timestamp) newest = row;
    }
    return newest;
  };

  // Only a video-track request identifies a representation/quality strongly.
  const videoExactKeys = directDashTrackExactResourceKeys(candidate, 'video');
  const videoMatch = newestMatching(videoExactKeys, 'exactKey');
  if (videoMatch) return { ...videoMatch, evidenceKind: 'video' };

  // Signed query tokens may refresh between the request and JSON parsing. A
  // path-only fallback remains safe when exactly one logical representation
  // in the tab uses that video path.
  const allCandidates = uniqueDirectDashCandidates(tabId, directDash);
  const videoPathMatch = newestMatching(videoKeys, 'resourceKey');
  if (videoPathMatch) {
    const pathOwners = allCandidates.filter((item) => (
      directDashTrackResourceKeys(item, 'video').has(videoPathMatch.resourceKey)
    ));
    if (pathOwners.length === 1) {
      return { ...videoPathMatch, evidenceKind: 'video-path' };
    }
  }

  // Audio is commonly shared by every quality. Treat it as weak evidence only
  // when this tab has exactly one logical direct-DASH video candidate,
  // including the candidate currently being registered.
  // In particular, an audio request that races ahead of a multi-quality JSON
  // response must not select whichever representation happens to register first.
  if (allCandidates.length !== 1) return null;

  const audioKeys = directDashTrackResourceKeys(candidate, 'audio');
  const audioExactKeys = directDashTrackExactResourceKeys(candidate, 'audio');
  if (audioKeys.size === 0 || audioExactKeys.size === 0) return null;
  const audioMatch = newestMatching(audioExactKeys, 'exactKey')
    || newestMatching(audioKeys, 'resourceKey');
  return audioMatch ? { ...audioMatch, evidenceKind: 'audio' } : null;
}

function directDashTrackResourceKeys(item, kind) {
  const direct = item && item.directDash;
  const track = direct && direct[kind];
  const keys = new Set();
  if (!track) return keys;
  for (const rawUrl of [track.url, ...(track.backupUrls || [])]) {
    const resourceKey = directDashResourceKey(rawUrl);
    if (resourceKey) keys.add(resourceKey);
  }
  return keys;
}

function directDashTrackExactResourceKeys(item, kind) {
  const direct = item && item.directDash;
  const track = direct && direct[kind];
  const keys = new Set();
  if (!track) return keys;
  for (const rawUrl of [track.url, ...(track.backupUrls || [])]) {
    const resourceKey = directDashExactResourceKey(rawUrl);
    if (resourceKey) keys.add(resourceKey);
  }
  return keys;
}

function directDashDedupeKey(track) {
  const resource = directDashResourceKey(track && track.url);
  if (!resource) return null;
  return `direct-dash|${resource}|${track.height || ''}|${track.representationId || ''}`;
}

function directDashTrackUrls(item) {
  const direct = item && item.directDash;
  if (!direct) return [];
  const out = [];
  for (const track of [direct.video, direct.audio]) {
    if (!track) continue;
    if (track.url) out.push(track.url);
    for (const backup of track.backupUrls || []) out.push(backup);
  }
  return out;
}

function findDirectDashCandidatesForTrack(tabId, rawUrl) {
  if (tabId == null || typeof tabId !== 'number' || tabId < 0) return [];
  const requestKey = directDashResourceKey(rawUrl);
  if (!requestKey) return [];
  return (currentTabUrls[tabId] || []).filter((item) => (
    item && item.directDash && directDashTrackUrls(item)
      .some((url) => directDashResourceKey(url) === requestKey)
  ));
}

function resolveDirectDashPlaybackForTrack(tabId, rawUrl) {
  if (tabId == null || typeof tabId !== 'number' || tabId < 0) {
    return { matches: [], evidenceKind: null };
  }
  const requestKey = directDashResourceKey(rawUrl);
  const exactKey = directDashExactResourceKey(rawUrl);
  if (!requestKey || !exactKey) return { matches: [], evidenceKind: null };
  const candidates = (currentTabUrls[tabId] || [])
    .filter((item) => item && item.directDash);

  const exactVideoMatches = candidates.filter((item) => (
    directDashTrackExactResourceKeys(item, 'video').has(exactKey)
  ));
  if (exactVideoMatches.length > 0) {
    return { matches: exactVideoMatches, evidenceKind: 'video' };
  }

  // Exact audio wins over the path fallback: a rare CDN may reuse one path
  // for audio/video and distinguish them in the query string.
  if (candidates.length === 1
      && directDashTrackExactResourceKeys(candidates[0], 'audio').has(exactKey)) {
    return { matches: candidates, evidenceKind: 'audio' };
  }

  const pathVideoMatches = candidates.filter((item) => (
    directDashTrackResourceKeys(item, 'video').has(requestKey)
  ));
  if (pathVideoMatches.length === 1) {
    return { matches: pathVideoMatches, evidenceKind: 'video-path' };
  }

  // A shared audio track cannot identify a quality. It is usable only as weak
  // playback evidence when the tab has a single direct-DASH video candidate.
  if (candidates.length === 1
      && directDashTrackResourceKeys(candidates[0], 'audio').has(requestKey)) {
    return { matches: candidates, evidenceKind: 'audio' };
  }
  return { matches: [], evidenceKind: null };
}

function findDirectDashPlaybackCandidatesForTrack(tabId, rawUrl) {
  return resolveDirectDashPlaybackForTrack(tabId, rawUrl).matches;
}

function markExistingDirectDashPlaybackFromTrack(details) {
  const resolution = resolveDirectDashPlaybackForTrack(
    details && details.tabId,
    details && details.url,
  );
  const matches = resolution.matches;
  if (matches.length === 0) return [];
  const now = Date.now();
  for (const item of matches) {
    item.playbackObserved = true;
    if (
      resolution.evidenceKind === 'video'
      || item.directDashPlaybackEvidence !== 'video'
    ) {
      item.directDashPlaybackEvidence = resolution.evidenceKind;
    }
    item.lastSegmentAt = now;
    item.timestamp = now;
  }
  notifyDetectedUrlsUpdated(details.tabId);
  return matches;
}

function revokeAmbiguousDirectDashPlayback(tabId) {
  const candidates = (currentTabUrls[tabId] || [])
    .filter((item) => item && item.directDash);
  if (candidates.length <= 1) return false;

  let changed = false;
  for (const item of candidates) {
    const evidence = item.directDashPlaybackEvidence;
    let ambiguous = evidence === 'audio';
    if (evidence === 'video-path') {
      const itemPaths = directDashTrackResourceKeys(item, 'video');
      const owners = candidates.filter((candidate) => (
        [...directDashTrackResourceKeys(candidate, 'video')]
          .some((key) => itemPaths.has(key))
      ));
      ambiguous = owners.length > 1;
    }
    if (!ambiguous) continue;
    delete item.playbackObserved;
    delete item.directDashPlaybackEvidence;
    item.lastSegmentAt = 0;
    changed = true;
  }
  if (changed) notifyDetectedUrlsUpdated(tabId);
  return changed;
}

function registerDirectDashDetection(tabId, request) {
  if (tabId == null || typeof tabId !== 'number' || tabId < 0) return false;
  const video = sanitizeDirectDashTrack(request && request.video, 'video');
  const audio = sanitizeDirectDashTrack(request && request.audio, 'audio');
  if (!video || !audio) return false;

  const dedupeKey = directDashDedupeKey(video);
  if (!dedupeKey) return false;
  const tabRows = currentTabUrls[tabId] || [];
  const alreadyKnown = findExistingDetectedUrlInfo(tabRows, dedupeKey, video.url);
  if (!alreadyKnown && tabRows.filter((row) => row && row.directDash).length >= 32) {
    return false;
  }

  const duration = Number(request && request.duration);
  const recentPlayback = findRecentDirectDashTrackRequest(
    tabId,
    { video, audio },
  );
  registerDetectedUrl({
    url: video.url,
    tabId,
    initiator: request.pageUrl,
    documentUrl: request.pageUrl,
    type: 'xmlhttprequest',
    frameId: 0,
    method: 'GET',
  }, {
    detectedFormat: 'mpd',
    dedupeKey,
    qualityHeight: video.height || null,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    directDash: { video, audio },
    playbackObserved: !!recentPlayback,
    directDashPlaybackEvidence: recentPlayback
      ? recentPlayback.evidenceKind
      : null,
    lastSegmentAt: recentPlayback ? recentPlayback.timestamp : 0,
  });
  // A sole candidate may temporarily use audio as weak evidence. If another
  // quality registers later, that evidence is no longer unambiguous.
  revokeAmbiguousDirectDashPlayback(tabId);
  return true;
}

function inferHlsManifestFromSegmentUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;

  let u;
  try {
    u = new URL(rawUrl);
  } catch (_) {
    return null;
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const pathParts = u.pathname.split('/');
  const last = pathParts[pathParts.length - 1] || '';
  const indexedSegment = /^seg-\d+-(v\d+)(?:-(a\d+))?\.ts$/i.exec(last);
  const bitrateSegment = /^media_(b\d+)_\d+\.ts$/i.exec(last);
  if (!indexedSegment && !bitrateSegment) return null;

  // Support both common deterministic HLS layouts:
  //   seg-13-v1-a1.ts       -> index-v1-a1.m3u8
  //   media_b5000000_42.ts  -> chunklist_b5000000.m3u8
  // The latter is frequently paired with an auth token embedded as a path
  // segment. Replacing only the final filename preserves that token exactly.
  pathParts[pathParts.length - 1] = indexedSegment
    ? `index-${indexedSegment[1]}${indexedSegment[2] ? '-' + indexedSegment[2] : ''}.m3u8`
    : `chunklist_${bitrateSegment[1]}.m3u8`;
  u.pathname = pathParts.join('/');
  u.hash = '';

  const stable = new URL(u.href);
  stable.search = '';
  stable.hash = '';
  return {
    url: u.href,
    dedupeKey: stable.href,
  };
}

// A media-segment request is stronger playback evidence than a DOM <video>
// event: MediaSource players expose only a blob: URL, while the request tells
// us which concrete HLS rendition is actually being consumed. For segment
// naming schemes that cannot be deterministically reversed into a manifest,
// associate the request with the closest already-detected manifest directory.
// Exact-directory matches win over parent manifests (for example a master
// playlist one directory above the active rendition).
function markExistingHlsPlaybackFromSegment(details) {
  const tabId = details && details.tabId;
  if (tabId == null || typeof tabId !== 'number' || tabId < 0) return null;

  let segment;
  try {
    segment = new URL(details.url);
  } catch (_) {
    return null;
  }
  if (segment.protocol !== 'http:' && segment.protocol !== 'https:') return null;
  if (!/\.(?:ts|m4s)$/i.test(segment.pathname)) return null;

  const segmentSlash = segment.pathname.lastIndexOf('/');
  const segmentDir = segment.pathname.slice(0, segmentSlash + 1);
  let best = null;
  let bestScore = -1;
  let bestTimestamp = -1;

  for (const item of currentTabUrls[tabId] || []) {
    if (!item || !item.url) continue;
    const format = String(item.detectedFormat || '').toLowerCase();
    if (format !== 'm3u8' && !/\.m3u8(?:[?#]|$)/i.test(String(item.url))) continue;

    let manifest;
    try {
      manifest = new URL(item.url);
    } catch (_) {
      continue;
    }
    if (manifest.origin !== segment.origin) continue;

    const manifestSlash = manifest.pathname.lastIndexOf('/');
    const manifestDir = manifest.pathname.slice(0, manifestSlash + 1);
    let score = -1;
    if (segmentDir === manifestDir) {
      score = 1_000_000 + manifestDir.length;
    } else if (segmentDir.startsWith(manifestDir)) {
      score = manifestDir.length;
    }
    if (score < 0) continue;

    const timestamp = Number(item.timestamp) || 0;
    if (score > bestScore || (score === bestScore && timestamp > bestTimestamp)) {
      best = item;
      bestScore = score;
      bestTimestamp = timestamp;
    }
  }

  if (!best) return null;

  best.playbackObserved = true;
  best.lastSegmentAt = Date.now();
  // notifyDetectedUrlsUpdated is throttled, so calling it for every segment
  // keeps LIVE responsive without spamming the side panel.
  notifyDetectedUrlsUpdated(tabId);
  return best;
}

function mergeDetectedUrlExtra(existing, extra) {
  if (!existing || !extra) return;
  if (extra.detectedFormat && !existing.detectedFormat) {
    existing.detectedFormat = extra.detectedFormat;
  }
  if (extra.playbackObserved) {
    existing.playbackObserved = true;
  }
  if (
    extra.directDashPlaybackEvidence === 'video'
    || (
      (extra.directDashPlaybackEvidence === 'audio'
        || extra.directDashPlaybackEvidence === 'video-path')
      && existing.directDashPlaybackEvidence !== 'video'
    )
  ) {
    existing.directDashPlaybackEvidence = extra.directDashPlaybackEvidence;
  }
  const lastSegmentAt = Number(extra.lastSegmentAt) || 0;
  if (lastSegmentAt > (Number(existing.lastSegmentAt) || 0)) {
    existing.lastSegmentAt = lastSegmentAt;
  }
  if (extra.directDash) existing.directDash = extra.directDash;
  if (extra.qualityHeight) existing.qualityHeight = extra.qualityHeight;
  if (extra.duration) existing.duration = extra.duration;
}

function findExistingDetectedUrlInfo(list, detectionKey, url) {
  if (!Array.isArray(list)) return null;
  return list.find(item => item && (
    ((item.dedupeKey || item.url) === detectionKey) || item.url === url
  )) || null;
}

function chooseMergedDedupeKey(existing, incoming) {
  const incomingKey = incoming && incoming.dedupeKey;
  if (incomingKey && incomingKey !== incoming.url) return incomingKey;
  if (existing && existing.dedupeKey && existing.dedupeKey !== existing.url) {
    return existing.dedupeKey;
  }
  return incomingKey || (existing && existing.dedupeKey) || (incoming && incoming.url);
}

function updateDetectedUrlInfo(existing, urlInfo, extra) {
  if (!existing || !urlInfo) return;
  existing.url = urlInfo.url;
  existing.dedupeKey = chooseMergedDedupeKey(existing, urlInfo);
  existing.timestamp = urlInfo.timestamp;
  existing.pageUrl = urlInfo.pageUrl;
  existing.requestType = urlInfo.requestType;
  existing.frameId = urlInfo.frameId;
  existing.method = urlInfo.method;
  existing.hitCount = (Number(existing.hitCount) || 0) + 1;
  mergeDetectedUrlExtra(existing, extra);
}

// Capture the tab's current title and stamp it onto the urlInfo. Async because
// chrome.tabs.get is async — by the time we resolve, the urlInfo is already in
// the store, so we mutate the live object. Best-effort; missing title is OK.
function attachTabTitle(urlInfo, tabId) {
  if (tabId == null || tabId < 0) return;
  try {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) return;
      const title = tab.title;
      // Only overwrite if we got a real title — keeps a previously-captured
      // good title if a later fetch races with a transient empty state.
      if (title && title.trim()) urlInfo.pageTitle = title;
    });
  } catch (_) { /* ignore */ }
}

// Register a detected video URL into per-tab and orphan stores.
// `extra` may carry additional fields like `detectedFormat`.
function registerDetectedUrl(details, extra) {
  const isRealTab = (details.tabId != null && typeof details.tabId === 'number' && details.tabId >= 0);
  const detectionKey = (extra && extra.dedupeKey) || details.url;

  const urlInfo = {
    url: details.url,
    dedupeKey: detectionKey,
    tabId: isRealTab ? details.tabId : -1,
    timestamp: Date.now(),
    pageUrl: details.initiator || details.documentUrl,
    pageTitle: '',  // populated async by attachTabTitle below
    requestType: details.type,
    frameId: details.frameId,
    method: details.method,
    hitCount: 1,
    rangeHitCount: 0,
    ...(extra || {})
  };

  detectedUrls.add(detectionKey);

  if (isRealTab) {
    if (!currentTabUrls[details.tabId]) {
      currentTabUrls[details.tabId] = [];
    }
    if (!currentTabUrlKeys[details.tabId]) {
      currentTabUrlKeys[details.tabId] = new Set();
    }

    const existing = findExistingDetectedUrlInfo(
      currentTabUrls[details.tabId],
      detectionKey,
      details.url
    );
    if (!hlsRowsByTab.has(details.tabId)) hlsRowsByTab.set(details.tabId,new Map());
    const rowIndex = hlsRowsByTab.get(details.tabId);
    if (existing && existing.url !== details.url) rowIndex.delete(hlsRowKey(existing.url));
    rowIndex.set(hlsRowKey(details.url), existing || urlInfo);

    if (!existing) {
      currentTabUrlKeys[details.tabId].add(detectionKey);
      currentTabUrls[details.tabId].push(urlInfo);
      attachTabTitle(urlInfo, details.tabId);
      // If this tab was opened by the hidden-mode AV-task pipeline, this
      // is the fresh manifest we were waiting for — auto-send it once
      // (only the FIRST eligible URL, to avoid firing on every quality
      // variant the player probes).
      maybeFireAvTaskAutoSend(details.tabId, details.url);
    } else {
      currentTabUrlKeys[details.tabId].add(detectionKey);
      updateDetectedUrlInfo(existing, urlInfo, extra);
      // Refresh title in case the first capture raced with a transient
      // empty-title state (loading SPA, etc).
      if (!existing.pageTitle) attachTabTitle(existing, details.tabId);
      notifyDetectedUrlsUpdated(details.tabId);
    }
  } else {
    const existing = findExistingDetectedUrlInfo(orphanUrlInfos, detectionKey, details.url);
    if (!existing) {
      orphanUrlKeys.add(detectionKey);
      orphanUrlInfos.push(urlInfo);
      pruneOrphans();
    } else {
      orphanUrlKeys.add(detectionKey);
      updateDetectedUrlInfo(existing, urlInfo, extra);
      pruneOrphans();
    }
  }

  if (isRealTab) updateBadge(details.tabId);
  chrome.storage.local.set({ detectedUrls: Array.from(detectedUrls) });
}

// Listen for web requests to detect video URLs by extension (m3u8, mpd, mp4)
chrome.webRequest.onBeforeRequest.addListener(
  function(details) {
    if (!userSettings.autoDetect) return;

    // Match every actual resource request before extension-based detection:
    // HLS media may use .mp4, an unrelated directory/CDN, or no extension.
    if (hlsPlaybackTracker.observeRequest(details.tabId, details.url)) {
      applyObservedHlsPlayback(details.tabId, hlsPlaybackTracker.affectedPlaylists(details.tabId));
    }

    if (isCandidateVideoUrl(details.url)) {
      console.log('Detected video URL:', details.url);
      registerDetectedUrl(details);
      applyObservedHlsPlayback(details.tabId, [details.url]);
      return;
    }

    const inferredManifest = inferHlsManifestFromSegmentUrl(details.url);
    if (inferredManifest) {
      console.log('Inferred HLS manifest from segment:', details.url, '->', inferredManifest.url);
      registerDetectedUrl(
        { ...details, url: inferredManifest.url },
        {
          detectedFormat: 'm3u8',
          playbackObserved: true,
          lastSegmentAt: Date.now(),
          dedupeKey: inferredManifest.dedupeKey,
        }
      );
    } else if (/\.m4s(?:[?#]|$)/i.test(details.url)) {
      // Manifest-less DASH JSON exposes complete video/audio .m4s tracks.
      // A matching request proves the player has started and the signed URLs
      // belong to this tab; it must never create a standalone .m4s tile.
      // Remember the request first: inject.js may not finish registering its
      // JSON candidates until after this one-shot request has already begun.
      rememberRecentDirectDashTrackRequest(details);
      markExistingDirectDashPlaybackFromTrack(details);
      markExistingHlsPlaybackFromSegment(details);
    } else if (/\.ts(?:[?#]|$)/i.test(details.url)) {
      // Generic fallback for HLS layouts whose segment filename does not
      // encode the playlist name. Never creates a guessed URL; it only marks
      // the closest manifest that was already observed in this tab.
      markExistingHlsPlaybackFromSegment(details);
    }
  },
  { urls: ["<all_urls>"] }
);

// Detect video manifests by response Content-Type header.
// Catches DASH/HLS manifests served from URLs without .mpd/.m3u8 extensions
// (e.g. API endpoints like /api/video/xxx that return MPD XML).
const MANIFEST_CONTENT_TYPES = {
  'application/dash+xml': 'mpd',
  'video/vnd.mpeg.dash.mpd': 'mpd',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'audio/mpegurl': 'm3u8',
  'audio/x-mpegurl': 'm3u8',
};

chrome.webRequest.onHeadersReceived.addListener(
  function(details) {
    if (!userSettings.autoDetect) return;
    if (isCandidateVideoUrl(details.url)) return;

    const ctHeader = (details.responseHeaders || [])
      .find(h => h.name.toLowerCase() === 'content-type');
    if (!ctHeader || !ctHeader.value) return;

    const ct = ctHeader.value.toLowerCase().split(';')[0].trim();
    const format = MANIFEST_CONTENT_TYPES[ct];
    if (!format) return;

    console.log('Detected video manifest by Content-Type:', details.url, '->', format);
    registerDetectedUrl(details, { detectedFormat: format });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// Capture actual request headers sent by the browser for video URLs
// This includes cookies that Chrome would send to the video domain
chrome.webRequest.onSendHeaders.addListener(
  function(details) {
    const urlLower = details.url.toLowerCase();
    const directDashMatches = findDirectDashCandidatesForTrack(details.tabId, details.url);
    
    // Capture headers for video URLs (by extension or Content-Type detection)
    if (isCandidateVideoUrl(details.url) || getDetectedFormat(details.url) || directDashMatches.length > 0) {
      // Convert headers array to object
      const headersObj = {};
      const SINGLETON_HEADERS = new Set(['User-Agent', 'Referer', 'Origin']);

      function mergeHeaderValue(existing, incoming, joiner) {
        const a = (existing ?? '').toString().trim();
        const b = (incoming ?? '').toString().trim();
        if (!a) return b;
        if (!b) return a;
        if (a === b) return a;
        return `${a}${joiner}${b}`;
      }

      if (details.requestHeaders) {
        for (const header of details.requestHeaders) {
          // Skip some internal headers
          if (!header.name.toLowerCase().startsWith(':')) {
            // Normalize common header casing so later lookups are reliable
            const nameLower = header.name.toLowerCase();
            let key = header.name;
            if (nameLower === 'cookie') key = 'Cookie';
            if (nameLower === 'referer') key = 'Referer';
            if (nameLower === 'origin') key = 'Origin';
            if (nameLower === 'user-agent') key = 'User-Agent';

            // Avoid data loss if Chrome ever sends duplicated headers with different casing.
            // Merge where it is safe/expected; otherwise keep the first seen value.
            if (headersObj[key] === undefined) {
              headersObj[key] = header.value;
            } else if (key === 'Cookie') {
              headersObj[key] = mergeHeaderValue(headersObj[key], header.value, '; ');
            } else if (!SINGLETON_HEADERS.has(key)) {
              headersObj[key] = mergeHeaderValue(headersObj[key], header.value, ', ');
            }
          }
        }
      }

      // Mark MP4 Range requests as a strong "actively playing" signal.
      const hasRange = Object.keys(headersObj).some(k => typeof k === 'string' && k.toLowerCase() === 'range');
      if (hasRange && details.tabId != null && typeof details.tabId === 'number' && details.tabId >= 0) {
        const tabList = currentTabUrls[details.tabId];
        if (Array.isArray(tabList)) {
          const item = tabList.find(x => x && x.url === details.url);
          if (item) {
            item.rangeHitCount = (Number(item.rangeHitCount) || 0) + 1;
            item.timestamp = Date.now();
            item.requestType = item.requestType || details.type;
            notifyDetectedUrlsUpdated(details.tabId);
          }
        }
      }
      if (directDashMatches.length > 0) {
        markExistingDirectDashPlaybackFromTrack(details);
      }
      
      // Store headers keyed by URL
      const capturedEntry = {
        headers: headersObj,
        timestamp: Date.now(),
        initiator: details.initiator || details.documentUrl,
        tabId: details.tabId
      };
      capturedHeaders[details.url] = capturedEntry;
      // A player may choose a backup CDN URL while the JSON candidate keeps
      // the primary URL. Reuse the observed same-tab headers for each paired
      // primary track so clicking any quality does not lose Referer/auth.
      for (const item of directDashMatches) {
        for (const track of [item.directDash.video, item.directDash.audio]) {
          if (track && track.url) capturedHeaders[track.url] = capturedEntry;
        }
      }
      
      console.log('Captured headers for:', details.url);
      const loggedHeaders = { ...headersObj };
      for (const key of Object.keys(loggedHeaders)) {
        if (['cookie', 'authorization'].includes(String(key).toLowerCase())) {
          loggedHeaders[key] = `[redacted ${String(loggedHeaders[key]).length} bytes]`;
        }
      }
      console.log('Headers:', loggedHeaders);
      console.log('Has Cookie header:', !!headersObj['Cookie']);
      if (headersObj['Cookie']) {
        console.log('Cookie header length:', String(headersObj['Cookie']).length);
      }
      
      // Clean up old entries (keep only last 100)
      const keys = Object.keys(capturedHeaders);
      if (keys.length > 100) {
        const oldest = keys.sort((a, b) => 
          capturedHeaders[a].timestamp - capturedHeaders[b].timestamp
        ).slice(0, keys.length - 100);
        oldest.forEach(k => delete capturedHeaders[k]);
      }
    }
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

// Update badge with count of detected URLs
function updateBadge(tabId) {
  const count = currentTabUrls[tabId]?.length || 0;
  if (count > 0) {
    chrome.action.setBadgeText({ text: count.toString(), tabId: tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#4CAF50', tabId: tabId });
  }
}

// Clean up when tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  hlsPlaybackTracker.forgetTab(tabId);
  hlsRowsByTab.delete(tabId);
  pageVideoMetaByTab.delete(tabId);
  delete currentTabUrls[tabId];
  delete currentTabUrlKeys[tabId];
  delete deepHitsByTab[tabId];
  delete userClickedVideoByTab[tabId];
  delete videoPlaybackStateByTab[tabId];
  delete recentDirectDashTrackRequestsByTab[tabId];
  delete pageThumbnailsByTab[tabId];
});

// Clear detected URLs when page navigates or reloads
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) { // Only for main frame
    hlsPlaybackTracker.clearTab(details.tabId);
    hlsRowsByTab.delete(details.tabId);
    pageVideoMetaByTab.delete(details.tabId);
    // Clear URLs for this tab on navigation/reload
    currentTabUrls[details.tabId] = [];
    currentTabUrlKeys[details.tabId] = new Set();
    deepHitsByTab[details.tabId] = [];
    delete userClickedVideoByTab[details.tabId];
    delete videoPlaybackStateByTab[details.tabId];
    delete recentDirectDashTrackRequestsByTab[details.tabId];
    delete pageThumbnailsByTab[details.tabId];
    updateBadge(details.tabId);
    chrome.storage.local.set({ detectedUrls: Array.from(detectedUrls) });
  }
});

// Create context menu
chrome.runtime.onInstalled.addListener((details) => {
  chrome.contextMenus.create({
    id: "sendToNAS",
    title: "Send to NAS",
    contexts: ["link", "page"]
  });
  maybeCheckExtensionUpdate().catch(() => {});
  maybeOpenOnboarding(details).catch(() => {});
});

// ---------------------------------------------------------------------------
// First-run onboarding.
//
// Opens the options page once, on the first install that has not been through
// onboarding yet. Two things shape this:
//
//   * chrome.sidePanel.open() requires a user gesture and onInstalled has
//     none, so onboarding cannot start by revealing the side panel. The
//     options page is the only surface reachable from here.
//   * The extension is sideloaded from GitHub Release zips, so a fresh
//     unpacked load fires reason === 'install' every time. Gating on reason
//     alone would reopen the tab on every developer reload, so the persisted
//     flag is the real gate and reason only keeps version bumps quiet.
//
// The flag is also set by the options page and by the side-panel coach strip;
// all three surfaces share this one key.

const ONBOARDING_FLAG = 'onboardingCompleted';

async function maybeOpenOnboarding(details) {
  if (!details) return;

  let stored;
  try {
    stored = await chrome.storage.local.get([ONBOARDING_FLAG]);
  } catch (_) {
    // Storage unavailable — stay quiet rather than acting on a guess.
    return;
  }
  const recorded = !!stored && Object.prototype.hasOwnProperty.call(stored, ONBOARDING_FLAG);

  if (details.reason !== 'install') {
    // Upgrading an install that predates onboarding. Write the flag now so the
    // absence of it never has to be interpreted later: without this, the side
    // panel reads "no flag" as "first run" and coaches a long-time user, and
    // whether they see it would depend on whether the NAS happens to return
    // job history — remote state deciding a local first-run question.
    if (!recorded) {
      try { await chrome.storage.local.set({ [ONBOARDING_FLAG]: true }); } catch (_) { /* ignore */ }
    }
    return;
  }

  if (recorded && stored[ONBOARDING_FLAG]) return;
  chrome.runtime.openOptionsPage();
}

// ---------------------------------------------------------------------------
// Extension update check.
//
// The extension is sideloaded from GitHub Release zips, so Chrome never
// auto-updates it. Poll the GitHub "latest release" API — throttled through
// chrome.storage.local so service-worker restarts don't refetch — and let the
// sidepanel ask for the result via the 'getUpdateStatus' message. No alarms
// permission needed: onInstalled/onStartup plus every sidepanel open give
// plenty of chances to land inside the check window.

const UPDATE_CHECK_API_URL = 'https://api.github.com/repos/asdfghj1237890/WebVideo2NAS/releases/latest';
const UPDATE_RELEASE_URL_PREFIX = 'https://github.com/asdfghj1237890/WebVideo2NAS/';
const UPDATE_RELEASES_PAGE_URL = 'https://github.com/asdfghj1237890/WebVideo2NAS/releases/latest';
const UPDATE_CHECK_STORAGE_KEY = 'extUpdateCheck';
const UPDATE_CHECK_OK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const UPDATE_CHECK_ERROR_RETRY_MS = 60 * 60 * 1000;
const UPDATE_CHECK_TIMEOUT_MS = 10_000;

// Single-flight so a burst of triggers (sidepanel reopen spam) shares one
// storage read + at most one API call.
let _updateCheckInflight = null;
function maybeCheckExtensionUpdate() {
  if (_updateCheckInflight) return _updateCheckInflight;
  _updateCheckInflight = _runUpdateCheck().finally(() => { _updateCheckInflight = null; });
  return _updateCheckInflight;
}

async function _runUpdateCheck() {
  const stored = await chrome.storage.local.get([UPDATE_CHECK_STORAGE_KEY]);
  const prev = stored[UPDATE_CHECK_STORAGE_KEY] || null;
  const now = Date.now();
  if (!_wv2nasUpdateCheckCore.shouldCheckForUpdate(prev, now, {
    okIntervalMs: UPDATE_CHECK_OK_INTERVAL_MS,
    errorIntervalMs: UPDATE_CHECK_ERROR_RETRY_MS,
  })) {
    return prev;
  }

  let next;
  try {
    const signal = (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
      ? AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS)
      : undefined;
    const response = await fetch(UPDATE_CHECK_API_URL, {
      headers: { 'Accept': 'application/vnd.github+json' },
      cache: 'no-store',
      signal,
    });
    if (!response || !response.ok) {
      throw new Error(`GitHub API HTTP ${response && response.status}`);
    }
    const data = await response.json();
    const info = _wv2nasUpdateCheckCore.normalizeReleaseInfo({
      tagName: data && data.tag_name,
      htmlUrl: data && data.html_url,
      allowedUrlPrefix: UPDATE_RELEASE_URL_PREFIX,
      fallbackUrl: UPDATE_RELEASES_PAGE_URL,
    });
    if (!info) throw new Error(`unrecognized release tag: ${data && data.tag_name}`);
    next = { ...info, lastResult: 'ok', lastCheckedAt: now };
  } catch (err) {
    console.warn('Extension update check failed:', err && err.message);
    // Keep the last known-good latestVersion/releaseUrl so a flaky network
    // doesn't clear an already-surfaced reminder.
    next = { ...(prev || {}), lastResult: 'error', lastCheckedAt: now };
  }
  await chrome.storage.local.set({ [UPDATE_CHECK_STORAGE_KEY]: next });
  return next;
}

chrome.runtime.onStartup.addListener(() => {
  maybeCheckExtensionUpdate().catch(() => {});
});

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener((info, tab) => {
  let url = info.linkUrl || info.pageUrl;
  
  // Check if it's a video URL (m3u8, mpd, or mp4)
  const urlLower = url ? url.toLowerCase() : '';
  const isVideoUrl = url && isCandidateVideoUrl(url);
  if (isVideoUrl) {
    sendToNAS(url, tab.title, tab.url, tab && tab.id != null ? tab.id : null);
  } else {
    // Try to find video URL in current tab
    const tabUrls = currentTabUrls[tab.id];
    if (tabUrls && tabUrls.length > 0) {
      // Send the best candidate (prefer "now playing" heuristics)
      const best = getSortedUrlsForTab(tab.id).find(row => !row.browserPlaylist);
      if (!best) {
        showNotification('Browser playlist', 'Select this stream in the extension panel.');
        return;
      }
      sendToNAS(best.url, tab.title, tab.url, tab.id);
    } else {
      showNotification('Error', 'No video URL found on this page');
    }
  }
});

function getDetectedUrlInfo(url, preferredTabId) {
  if (typeof preferredTabId === 'number' && preferredTabId >= 0) {
    const scopedList = currentTabUrls[preferredTabId];
    if (!Array.isArray(scopedList)) return null;
    return scopedList.find(x => x && x.url === url) || null;
  }
  for (const tabId of Object.keys(currentTabUrls)) {
    const list = currentTabUrls[tabId];
    if (!Array.isArray(list)) continue;
    const item = list.find(x => x && x.url === url);
    if (item) return item;
  }
  for (const item of orphanUrlInfos) {
    if (item && item.url === url) return item;
  }
  return null;
}

// Check if a URL was detected via Content-Type (stored in per-tab or orphan lists)
function getDetectedFormat(url, preferredTabId) {
  const item = getDetectedUrlInfo(url, preferredTabId);
  return (item && item.detectedFormat) ? item.detectedFormat : null;
}

// Find the page title that was captured when a URL was first detected.
// This is the source of truth for "what tab/page this URL came from" — using
// it avoids the multi-tab bug where the active tab at click-time could be
// different from the tab the URL was actually detected on.
function getStoredPageTitle(url, preferredTabId) {
  if (typeof preferredTabId === 'number' && preferredTabId >= 0) {
    const scopedList = currentTabUrls[preferredTabId];
    if (!Array.isArray(scopedList)) return null;
    const scopedItem = scopedList.find(x => x && x.url === url);
    return scopedItem && scopedItem.pageTitle ? scopedItem.pageTitle : null;
  }
  for (const tabId of Object.keys(currentTabUrls)) {
    const list = currentTabUrls[tabId];
    if (!Array.isArray(list)) continue;
    const item = list.find(x => x && x.url === url);
    if (item && item.pageTitle) return item.pageTitle;
  }
  for (const item of orphanUrlInfos) {
    if (item && item.url === url && item.pageTitle) return item.pageTitle;
  }
  return null;
}

// Format a FastAPI error response (`{detail: ...}`) into a readable string.
// `detail` may be a string (HTTPException) or an array of {loc, msg, type}
// validator errors (422). Without this, Array→Error stringifies to
// "[object Object]" and the user sees nothing useful.
function formatApiErrorDetail(errorJson, httpStatus) {
  const detail = errorJson && errorJson.detail;
  if (typeof detail === 'string' && detail) return detail;
  if (Array.isArray(detail) && detail.length) {
    return detail
      .map(err => {
        const loc = Array.isArray(err.loc) ? err.loc.filter(p => p !== 'body').join('.') : '';
        const msg = err.msg || err.message || JSON.stringify(err);
        return loc ? `${loc}: ${msg}` : msg;
      })
      .join('; ');
  }
  if (detail && typeof detail === 'object') {
    try { return JSON.stringify(detail); } catch (_) { /* fall through */ }
  }
  return `HTTP ${httpStatus || 'error'} from NAS`;
}

// ---------- Hidden-mode AV-task pipeline ----------

// Persistent task history. Single source of truth for both the side panel's
// "recent tasks" list and the options page's full table. Lives in
// chrome.storage.local (per-device — avTaskHistory can grow large with URLs,
// stays out of the 100KB chrome.storage.sync ceiling).
//
// Row shape: { id, code, url, status, message?, submittedAt, sentAt?,
//              manifestUrl?, jobId?, jobTitle? }
// Newest first. Bounded to AV_HISTORY_MAX so the table stays snappy.
//
// Serialised through a single-slot promise chain so concurrent
// fetch+update bursts (user mashing Enter on different codes) don't lose
// rows the way a naive read-modify-write would.
let _avHistoryChain = Promise.resolve();
function _avHistoryDo(work) {
  const next = _avHistoryChain.then(work);
  _avHistoryChain = next.catch((err) => {
    console.error('avTaskHistory mutation failed:', err);
  });
  return next;
}

function avHistoryAppend(entry) {
  return _avHistoryDo(async () => {
    const stored = await chrome.storage.local.get(['avTaskHistory']);
    const list = Array.isArray(stored.avTaskHistory) ? stored.avTaskHistory : [];
    list.unshift(entry);
    if (list.length > AV_HISTORY_MAX) list.length = AV_HISTORY_MAX;
    await chrome.storage.local.set({ avTaskHistory: list });
    return entry;
  });
}

function avHistoryUpdate(historyId, patch) {
  return _avHistoryDo(async () => {
    const stored = await chrome.storage.local.get(['avTaskHistory']);
    const list = Array.isArray(stored.avTaskHistory) ? stored.avTaskHistory : [];
    const idx = list.findIndex(x => x && x.id === historyId);
    if (idx === -1) return null;
    list[idx] = { ...list[idx], ...patch };
    await chrome.storage.local.set({ avTaskHistory: list });
    return list[idx];
  });
}

function _newHistoryId() {
  // Crypto-strong random suffix; avoids collisions when the user fires
  // tasks faster than ms-resolution timestamps.
  return `av_${Date.now()}_${Math.floor(Math.random() * 1e6).toString(36)}`;
}

// Two-phase AV-task pipeline:
//   Phase 1 — missav template (`hidden_mode.url_template`, default
//     `https://missav.ws/dm18/{code}`) in an INACTIVE background tab. Fully
//     automatic: the site's JS produces a fresh signed m3u8 under a real
//     Chrome browsing context and the existing detection pipeline
//     (registerDetectedUrl → maybeFireAvTaskAutoSend) ships it to NAS
//     without bothering the user. This is the v2.2.0 behaviour — most
//     codes resolve here.
//   Phase 2 — jav101 search page in an ACTIVE (foreground) tab. Only
//     reached if phase 1 doesn't produce a manifest inside
//     AV_TASK_TIMEOUT_MS. The user manually clicks the download button and
//     solves the reCAPTCHA; the unblocked request to
//     dl*.jav101.com/<file>.mp4 is picked up by the same pipeline and
//     shipped as a single direct mp4 (no HLS, no segment auth). Foreground
//     because captcha solve requires user interaction.
// The history row stays `pending` across the transition; its `url` field
// updates from missav → jav101 so the table reflects which site is
// currently being attempted.
async function handleAvTaskFetch(request) {
  const missavUrl = request && request.url;
  const code = request && request.code;
  if (!missavUrl || !code) {
    return { error: 'avTaskFetch missing url/code' };
  }
  const historyId = _newHistoryId();
  await avHistoryAppend({
    id: historyId,
    code,
    url: missavUrl,
    status: 'pending',
    submittedAt: Date.now(),
  });

  try {
    const tab = await chrome.tabs.create({ url: missavUrl, active: false });
    if (!tab || tab.id == null) {
      return launchAvTaskJav101Fallback(historyId, code);
    }
    setupAvPendingTab(tab.id, {
      code,
      historyId,
      phase: 'missav',
      onTimeout: () => {
        console.warn('AV task missav phase timed out, falling back to jav101:', code);
        // Remove the helper tab BEFORE opening jav101. cleanupAvTask (called
        // inside setupAvPendingTab's timeout wrapper) already deleted the
        // pending entry, so chrome.tabs.onRemoved sees nothing and won't
        // mark the row as failed mid-transition.
        try { chrome.tabs.remove(tab.id, () => void chrome.runtime.lastError); } catch (_) {}
        launchAvTaskJav101Fallback(historyId, code);
      },
    });
    return { success: true, tabId: tab.id, historyId };
  } catch (e) {
    return launchAvTaskJav101Fallback(historyId, code);
  }
}

async function launchAvTaskJav101Fallback(historyId, code) {
  const jav101Url = `https://jav101.com/search/${encodeURIComponent(code)}`;
  await avHistoryUpdate(historyId, { url: jav101Url });
  try {
    // Active tab — the user needs to see the page to solve the reCAPTCHA
    // and click the download button. If they're elsewhere, the tab pops to
    // the front to flag that the task needs their attention.
    const tab = await chrome.tabs.create({ url: jav101Url, active: true });
    if (!tab || tab.id == null) {
      const msg = 'failed to open fallback tab';
      await avHistoryUpdate(historyId, { status: 'failed', message: msg });
      broadcastAvTaskUpdate(code, 'failed', msg);
      return { error: msg };
    }
    setupAvPendingTab(tab.id, {
      code,
      historyId,
      phase: 'jav101',
      onTimeout: () => {
        console.warn('AV task jav101 fallback timed out:', code, jav101Url);
        const msg = 'Timed out on missav + jav101 — no manifest detected.';
        avHistoryUpdate(historyId, { status: 'failed', message: msg });
        broadcastAvTaskUpdate(code, 'failed', msg);
      },
    });
    return { success: true, tabId: tab.id, historyId };
  } catch (e) {
    const msg = (e && e.message) || 'tabs.create threw on jav101 fallback';
    await avHistoryUpdate(historyId, { status: 'failed', message: msg });
    broadcastAvTaskUpdate(code, 'failed', msg);
    return { error: msg };
  }
}

function setupAvPendingTab(tabId, { code, historyId, phase, onTimeout }) {
  const handle = setTimeout(() => {
    const pending = avPendingTabs[tabId];
    if (!pending || pending.fired) return;
    cleanupAvTask(tabId);
    onTimeout();
  }, AV_TASK_TIMEOUT_MS);
  avPendingTabs[tabId] = {
    code,
    requestedAt: Date.now(),
    fired: false,
    timeoutHandle: handle,
    historyId,
    phase,
  };
}

// jav101 play pages fire several .mp4 requests on load (preview clips,
// thumbnails, ads). Only the post-captcha SIGNED download lives on a
// dl*.jav101.com subdomain — restrict the auto-send to those so we don't
// accidentally ship a 30-second preview to the NAS.
function isJav101DownloadUrl(url) {
  try {
    const u = new URL(url);
    // .endsWith('.jav101.com') matches dl3.jav101.com etc. but not the
    // apex jav101.com itself, which is what serves the page chrome.
    return u.hostname.endsWith('.jav101.com');
  } catch (_) {
    return false;
  }
}

// Fast-fail the missav phase when it's clearly never going to produce a
// manifest: HTTP 4xx/5xx on the main_frame response (e.g.
// https://missav.ws/dm18/orecz-214 returns 404 because the code path
// doesn't exist on missav). Without this, the user waits the full 60s
// timeout for a page that's already declared "not found" in <100ms.
// Filter to type:'main_frame' so that ad subframes / API errors don't
// trigger spurious failovers. jav101 phase isn't included — its search
// page returns 200 with empty results when a code is unknown, so HTTP
// status alone can't classify success/failure there.
chrome.webRequest.onHeadersReceived.addListener(
  function(details) {
    if (details.type !== 'main_frame') return;
    const pending = avPendingTabs[details.tabId];
    if (!pending || pending.fired) return;
    if (pending.phase !== 'missav') return;
    const status = details.statusCode || 0;
    if (status < 400) return;  // 2xx success or 3xx redirect — let it ride

    console.warn(
      'AV task missav phase got HTTP', status,
      '— failing over to jav101 immediately:', pending.code
    );
    const { historyId, code } = pending;
    cleanupAvTask(details.tabId);
    try { chrome.tabs.remove(details.tabId, () => void chrome.runtime.lastError); } catch (_) {}
    launchAvTaskJav101Fallback(historyId, code);
  },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

// Called from registerDetectedUrl when a NEW (not duplicate) manifest is
// captured for a tab. If that tab is one we opened for an AV task, fire
// sendToNAS for that exact URL — same path the user-clicked Send takes.
function maybeFireAvTaskAutoSend(tabId, manifestUrl) {
  const pending = avPendingTabs[tabId];
  if (!pending || pending.fired) return;

  // Only trigger on URLs we'd accept from a normal Send — avoids firing on
  // every byte-range probe or unrelated subresource.
  if (!isCandidateVideoUrl(manifestUrl) && !getDetectedFormat(manifestUrl)) return;

  // Phase-specific filter: jav101 pages emit preview .mp4s on page load
  // (and possibly ad mp4s); we only want the signed dl*.jav101.com download
  // that fires after the user solves the captcha. Anything else on the
  // jav101 phase is ignored — the timeout will fall back to missav if the
  // user never reaches the download.
  if (pending.phase === 'jav101' && !isJav101DownloadUrl(manifestUrl)) return;

  pending.fired = true;
  if (pending.timeoutHandle) clearTimeout(pending.timeoutHandle);

  // The capture pipeline writes capturedHeaders[manifestUrl] just before
  // emitting registerDetectedUrl, but on some sites the headers race lands
  // immediately after; sendToNAS()'s findBestCapturedEntry() handles either
  // ordering, so we can fire right away.
  //
  // Title resolution priority (best → worst):
  //   1. tab.title at THIS moment — set by the page's <title> by the time
  //      the player JS has fired the m3u8 request; on missav this is the
  //      full video name (e.g. "NTTR-015 - 寝取られ NTR... - MissAV").
  //   2. getStoredPageTitle() cache — earlier registerDetectedUrl invocation
  //      may have populated this via attachTabTitle's async tabs.get.
  //   3. `[code]` placeholder — last resort so the job is at least
  //      identifiable in /api/jobs.
  // We deliberately prefer (1) over (2) because the cached title might
  // have been captured during initial loading (before the SPA's title
  // update) whereas the at-send-time read reflects the page's settled state.
  chrome.tabs.get(tabId, (tab) => {
    const pageUrl = tab && tab.url ? tab.url : '';
    const liveTitle = (tab && tab.title) ? String(tab.title).trim() : '';
    const cachedTitle = getStoredPageTitle(manifestUrl);
    const title = liveTitle || cachedTitle || `[${pending.code}]`;
    sendToNAS(manifestUrl, title, pageUrl, tabId)
      .then((result) => {
        if (!result || result.success !== true) {
          throw new Error((result && result.error) || 'sendToNAS failed');
        }
        avHistoryUpdate(pending.historyId, {
          status: 'sent',
          sentAt: Date.now(),
          manifestUrl,
          jobTitle: title,
        });
        broadcastAvTaskUpdate(pending.code, 'sent');
        // Auto-close the helper tab a few seconds after Send so any
        // late header captures (cookies refreshed by player JS) still
        // land. Best-effort — survive errors silently.
        setTimeout(() => {
          try { chrome.tabs.remove(tabId, () => void chrome.runtime.lastError); } catch (_) {}
          cleanupAvTask(tabId);
        }, AV_TASK_AUTOCLOSE_DELAY_MS);
      })
      .catch((err) => {
        const msg = (err && err.message) || 'sendToNAS failed';
        avHistoryUpdate(pending.historyId, { status: 'failed', message: msg });
        broadcastAvTaskUpdate(pending.code, 'failed', msg);
        cleanupAvTask(tabId);
      });
  });
}

function cleanupAvTask(tabId) {
  const pending = avPendingTabs[tabId];
  if (pending && pending.timeoutHandle) clearTimeout(pending.timeoutHandle);
  delete avPendingTabs[tabId];
}

// Notify any listening sidepanel about the task's progress. Use sendMessage;
// missing-listener errors are expected (sidepanel may be closed) and silenced.
function broadcastAvTaskUpdate(code, status, message) {
  try {
    chrome.runtime.sendMessage(
      { action: 'avTaskUpdate', code, status, message },
      () => void chrome.runtime.lastError  // silence "no receivers" complaint
    );
  } catch (_) { /* ignore */ }
}

// If the user closes the helper tab manually, clean up our tracking.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (avPendingTabs[tabId]) {
    const pending = avPendingTabs[tabId];
    if (!pending.fired) {
      const msg = 'Tab closed before manifest detected.';
      avHistoryUpdate(pending.historyId, { status: 'failed', message: msg });
      broadcastAvTaskUpdate(pending.code, 'failed', msg);
    }
    cleanupAvTask(tabId);
  }
});

// Send URL to NAS. `sourceTabId` is the tab the user clicked Send from
// (sidepanel passes its activeTabId; context-menu passes tab.id; AV-task
// auto-send passes the helper tab id). It anchors the captured-header
// substitution to that exact tab so multi-tab same-site sessions don't leak
// each other's video URLs through findBestCapturedEntry. Optional — when
// missing, substitution falls back to strict initiator equality.
async function sendToNAS(url, pageTitle, pageUrl, sourceTabId, options = {}) {
  try {
    const targetInfo = getDetectedUrlInfo(url, sourceTabId);
    // Codex review (P1): `getDetectedFormat()` only returns a value
    // when the URL was detected via Content-Type sniffing. Most
    // streams are detected via URL-pattern matching in
    // onBeforeRequest, where `detectedFormat` stays unset → null.
    // The browser-side router below then keeps `useBrowserSide`
    // false and the cookie/IP-bound streams this whole feature
    // exists for fall back to NAS-direct.
    //
    // Fall back to URL-suffix sniffing for the common .m3u8 / .mpd
    // case so the routing decision matches user intent. Same
    // pattern as `probeVideoMeta`, which already does this.
    let formatHint = String(getDetectedFormat(url, sourceTabId) || '').toLowerCase();
    if (!formatHint) {
      const lower = url.toLowerCase();
      if (lower.includes('.m3u8')) formatHint = 'm3u8';
      else if (lower.includes('.mpd')) formatHint = 'mpd';
    }
    if (!isCandidateVideoUrl(url) && !formatHint) {
      const message = 'Not a valid video URL';
      showNotification('Error', message);
      return { success: false, error: message };
    }

    // Get settings
    const settings = await chrome.storage.sync.get([
      'nasEndpoint', 'apiKey', 'nasOutputSubdir', 'useBrowserSide',
      'trustedCdnSuffixes',
    ]);

    if (!settings.nasEndpoint || !settings.apiKey) {
      const message = 'Please configure NAS settings in extension options';
      showNotification('Configuration Required', message);
      chrome.runtime.openOptionsPage();
      return { success: false, error: message };
    }
    
    // Extract title from page title or URL
    let title = pageTitle || 'Untitled Video';
    // Clean up title
    title = title.replace(/[<>:"/\\|?*]/g, '').substring(0, 100);
    
    if (url.startsWith('blob:')) {
      const playlist = browserPlaylists.get(targetInfo);
      if (!playlist || !Number.isInteger(sourceTabId) || sourceTabId < 0 ||
          targetInfo.pageUrl !== pageUrl || getDetectedUrlInfo(url, sourceTabId) !== targetInfo) {
        throw new Error('Playlist expired. Reload the video page.');
      }
      if (!targetInfo.playbackObserved) throw new Error('Play the video to confirm this browser playlist.');
      if (settings.useBrowserSide === false) throw new Error('Enable browser-side mode for this playlist.');

      // The page URL supplies job history and the trust anchor only. Never
      // probe the blob, collect page cookies, or fall back to NAS-direct.
      const requestBody = {
        url: pageUrl, source_page: pageUrl, referer: playlist.referer,
        headers: {}, title, output_subdir: settings.nasOutputSubdir?.trim() || undefined,
      };
      await runBrowserSideJob({
        nasEndpoint: settings.nasEndpoint, apiKey: settings.apiKey,
        requestBody, title, pageUrl, formatHint: 'm3u8',
        trustedCdnSuffixes: settings.trustedCdnSuffixes, playlistText: playlist.text,
      });
      return { success: true, mode: 'browser' };
    }

    let finalHeaders = {};
    let urlToSend = url;

    let captured = capturedHeaders[url];
    const best = findBestCapturedEntry(url, pageUrl, sourceTabId);
    const keepClickedDetectedSignedUrl = shouldKeepClickedDetectedSignedUrl(url, targetInfo, best);

    // Only same-resource signed variants can replace the clicked URL.
    const shouldUseBest =
      !!best &&
      !(targetInfo && targetInfo.directDash) &&
      !keepClickedDetectedSignedUrl &&
      (captured == null || best.score >= 15 || (best.entry && best.entry.timestamp && captured.timestamp && best.entry.timestamp > captured.timestamp));

    if (shouldUseBest) {
      captured = best.entry;
      urlToSend = best.url;
      console.log('Using best captured manifest for this URL\'s source tab:', urlToSend);
    } else if (keepClickedDetectedSignedUrl) {
      console.log('Keeping clicked detected signed manifest over older captured entry:', urlToSend);
    }
    
    if (captured && captured.headers) {
      console.log('Using captured browser headers for:', urlToSend);
      finalHeaders = { ...captured.headers };
      
      // Remove headers that shouldn't be forwarded
      // (Handle common case variants because captured headers aren't guaranteed casing)
      delete finalHeaders['Host'];
      delete finalHeaders['host'];
      delete finalHeaders['Connection'];
      delete finalHeaders['connection'];
      delete finalHeaders['Content-Length'];
      delete finalHeaders['content-length'];
      delete finalHeaders['Accept-Encoding']; // Let the worker handle compression
      delete finalHeaders['accept-encoding'];
    }
    
    // Also get cookies for the source page domain (fallback)
    try {
      const pageUrlObj = new URL(pageUrl);
      const pageCookies = await chrome.cookies.getAll({ url: pageUrl });
      
      console.log(`Getting cookies for source page: ${pageUrl}`);
      console.log(`Found ${pageCookies.length} cookies`);
      
      // If we don't have captured cookies, use page cookies
      if (!finalHeaders['Cookie'] && pageCookies.length > 0) {
        finalHeaders['Cookie'] = pageCookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
        console.log('Using source page cookies as fallback');
      }
    } catch (error) {
      console.error('Failed to get page cookies:', error);
    }
    
    // Also get cookies for the m3u8 URL domain
    try {
      const m3u8UrlObj = new URL(urlToSend);
      const topLevelSite = (() => {
        try {
          return new URL(pageUrl).origin;
        } catch (_) {
          return null;
        }
      })();

      // Note: Some sites use partitioned cookies (CHIPS). In that case, getAll({url})
      // can return 0 even though Chrome will send cookies during playback.
      let m3u8Cookies = await chrome.cookies.getAll({ url: urlToSend });
      if (m3u8Cookies.length === 0 && topLevelSite) {
        try {
          const partitioned = await chrome.cookies.getAll({
            url: urlToSend,
            partitionKey: { topLevelSite }
          });
          if (partitioned && partitioned.length > 0) {
            m3u8Cookies = partitioned;
            console.log('Found partitioned cookies for m3u8 domain');
          }
        } catch (e) {
          console.warn('Failed to get partitioned cookies:', e);
        }
      }
      
      console.log(`Getting cookies for m3u8 URL: ${urlToSend}`);
      console.log(`Found ${m3u8Cookies.length} cookies for m3u8 domain`);
      
      if (m3u8Cookies.length > 0) {
        const m3u8CookieStr = m3u8Cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
        // Merge with existing cookies if any
        if (finalHeaders['Cookie']) {
          // Combine both, avoiding duplicates
          const existingCookies = new Set(finalHeaders['Cookie'].split('; '));
          m3u8CookieStr.split('; ').forEach(c => existingCookies.add(c));
          finalHeaders['Cookie'] = Array.from(existingCookies).join('; ');
        } else {
          finalHeaders['Cookie'] = m3u8CookieStr;
        }
        console.log('Added m3u8 domain cookies');
      }
    } catch (error) {
      console.error('Failed to get m3u8 domain cookies:', error);
    }
    
    // Prepare request body
    const requestBody = {
      url: urlToSend,
      title: title,
      source_page: pageUrl,
      referer: pageUrl,
      headers: finalHeaders
    };
    if (targetInfo && targetInfo.directDash) {
      requestBody.direct_dash = targetInfo.directDash;
      const directDuration = Number(targetInfo.duration);
      if (Number.isFinite(directDuration) && directDuration > 0) {
        requestBody.direct_dash.duration = directDuration;
      }
    }
    if (formatHint) {
      requestBody.format = formatHint;
    }
    if (settings.nasOutputSubdir && settings.nasOutputSubdir.trim()) {
      requestBody.output_subdir = settings.nasOutputSubdir.trim();
    }
    
    console.log('Sending to NAS:');
    console.log('  URL:', requestBody.url);
    console.log('  Title:', requestBody.title);
    console.log('  Referer:', requestBody.referer);
    console.log('  Headers keys:', Object.keys(requestBody.headers));
    console.log('  Has Cookie:', !!requestBody.headers.Cookie);
    if (requestBody.headers.Cookie) {
      console.log('  Cookie header length:', String(requestBody.headers.Cookie).length);
    }
    
    // v2.5: route HLS/DASH through browser-side path when the user has it
    // enabled (default on for hls/dash). The browser-side path fetches
    // segments in this extension's session — solves expired-token / IP-bound
    // / cookie-bound URLs that nas-direct can't reach. MP4 still goes
    // through nas-direct: it's a single GET, the NAS pipeline already
    // handles range requests, and there's no payoff in browser-side fetch.
    let useBrowserSide =
      (settings.useBrowserSide !== false) &&
      (formatHint === 'm3u8' || formatHint === 'mpd');
    if (requestBody.direct_dash && settings.useBrowserSide === false) {
      throw new Error('JSON DASH video/audio tracks require browser-side mode');
    }

    // Pre-check the master URL against the browser-side safety gate
    // before attempting browser-side mode. Private/metadata/local or
    // split-horizon-looking rejections are terminal: silently sending
    // them to /api/download would bypass the always-on browser-side
    // gate because the legacy NAS SSRF guard is environment-gated.
    // The only compatibility fallback we keep is a public-looking
    // same-site plain-HTTP legacy stream, which browser-side rejects
    // solely because it cannot use HTTPS DNS-rebinding protection.
    if (useBrowserSide && requestBody && requestBody.url) {
      const masterSafety = _wv2nasIsManifestUrlSafeForBrowser(
        requestBody.url,
        pageUrl || requestBody.source_page || null,
        settings.trustedCdnSuffixes,
      );
      if (!masterSafety.safe) {
        if (_wv2nasCanUseNasDirectForBrowserUnsafeUrl(
          requestBody.url,
          pageUrl || requestBody.source_page || null,
        )) {
          console.log(
            `[wv2nas] Browser-side skipped for ${requestBody.url} `
            + `(${masterSafety.reason}); routing HTTP legacy stream to NAS-direct`,
          );
          useBrowserSide = false;
        } else {
          throw new Error(
            `Unsafe browser-side manifest URL refused: ${masterSafety.reason}`,
          );
        }
      }
    }

    const requireExplicitValidation = options.validateUnmatchedManifest === true
      && (formatHint === 'm3u8' || formatHint === 'mpd')
      && !requestBody.direct_dash && !targetInfo?.playbackObserved;
    if (requireExplicitValidation && !useBrowserSide) {
      throw new Error('Browser validation is unavailable for this send. Keep browser mode enabled and choose a supported HTTPS playlist.');
    }

    if (useBrowserSide) {
      let browserSideErr = null;
      try {
        await runBrowserSideJob({
          nasEndpoint: settings.nasEndpoint,
          apiKey: settings.apiKey,
          requestBody,
          title,
          pageUrl,
          formatHint,
          trustedCdnSuffixes: settings.trustedCdnSuffixes,
          // Only the explicit side-panel option changes preflight behavior.
          // Unknown rows are validated too; other send paths keep their fallback.
          requireManifestValidation: requireExplicitValidation,
        });
        return { success: true, mode: 'browser' };
      } catch (err) {
        browserSideErr = err;
      }
      // A locally-reloaded extension can be newer than the deployed NAS
      // container. The pre-direct-DASH API ignores the unknown field and its
      // old validator reports that url/manifest_text is missing. Surface that
      // as an explicit deployment mismatch instead of a generic 422 that the
      // sidepanel previously swallowed as a successful submission.
      if (
        requestBody.direct_dash
        && (browserSideErr.fallbackable || browserSideErr.directDashUnsupported)
      ) {
        const message = 'The NAS API does not support JSON DASH yet. Update/redeploy the NAS service, then retry.';
        showNotification('NAS update required', message, { requireInteraction: true, priority: 2 });
        return { success: false, error: message, code: 'direct_dash_api_unsupported' };
      }
      // Codex adversarial-review: legacy compat fallback is now
      // gated to 404 only (legacy NAS without /api/jobs/init). Other
      // 4xx — especially 422 from the URL safety gate — are TERMINAL
      // because /api/download's SSRF guard is env-gated and would
      // re-open the exact intranet/metadata access the gate blocks.
      // The proactive master-URL pre-check above already handles
      // legitimate HTTP-only streams without going through 422.
      if (!browserSideErr.fallbackable) {
        console.error('Browser-side job failed:', browserSideErr);
        const message = browserSideErr.message || String(browserSideErr);
        showNotification(
          'Browser-side job failed',
          message,
        );
        return { success: false, error: message };
      }
      console.warn(
        '[wv2nas] Browser-side init returned 404 (legacy NAS?); '
        + 'falling back to NAS-direct:',
        browserSideErr.message,
      );
      // Fall through to the NAS-direct submission below.
    }

    // Send to NAS API
    const response = await fetch(`${settings.nasEndpoint}/api/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${settings.apiKey}`
      },
      body: JSON.stringify(requestBody)
    });
    
    if (!response.ok) {
      // FastAPI returns `detail` either as a plain string (HTTPException) or as
      // a list of validator-error objects (422 Pydantic errors). Naively passing
      // the latter to `new Error()` produced "[object Object]" notifications.
      const errorJson = await response.json().catch(() => ({}));
      const detail = formatApiErrorDetail(errorJson, response.status);
      const err = new Error(detail);
      // Tag rate-limit errors so the catch can use a more visible notification.
      // Easy to miss "Error: Rate limit exceeded ..." among 10+ stacked
      // system notifications during a bulk send — the user just sees clicks
      // disappearing into the void.
      if (response.status === 429) err.isRateLimit = true;
      throw err;
    }
    
    const result = await response.json();
    console.log('Download submitted:', result);
    
    // Show success notification
    if (userSettings.showNotifications) {
      showNotification(
        'Download Submitted',
        `"${title}" has been sent to NAS\nJob ID: ${result.id.substring(0, 8)}...`
      );
    }
    
    // Store job info
    storeJob(result);
    return { success: true, mode: 'nas_direct', jobId: result.id };
    
  } catch (error) {
    console.error('Error sending to NAS:', error);
    if (error && error.isRateLimit) {
      // Hard-to-miss notification for rate-limit hits — the underlying API
      // message already names the env var to raise (RATE_LIMIT_PER_MINUTE).
      // requireInteraction keeps it on screen until the user dismisses it,
      // priority 2 floats it above other notifications, and we use a
      // dedicated id so multiple 429s in a burst collapse into one card
      // instead of stacking 10+ identical toasts.
      showNotification('NAS rate limit hit', error.message, {
        id: 'wv2nas-rate-limit',
        priority: 2,
        requireInteraction: true,
      });
    } else {
      showNotification('Error', error.message);
    }
    return { success: false, error: error && error.message ? error.message : String(error) };
  }
}

// Show notification. `opts` lets specific call sites override the defaults
// (id for collapsing duplicate cards, priority/requireInteraction for the
// must-not-miss case like rate-limit hits).
function showNotification(title, message, opts) {
  const o = opts || {};
  const options = {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: title,
    message: message,
    priority: typeof o.priority === 'number' ? o.priority : 0,
    requireInteraction: !!o.requireInteraction,
  };
  if (o.id) {
    chrome.notifications.create(o.id, options);
  } else {
    chrome.notifications.create(options);
  }
}

// Store job information.
// Serialised through a single-slot promise queue so concurrent sendToNAS
// completions don't overlap their read-modify-write of `jobs`. Without the
// queue, two parallel storeJob() calls each read the same snapshot, append
// their job, and the second write clobbers the first — so when several tabs
// finished submitting at once, only one of their jobs survived the local
// list. (Local storage is internal bookkeeping today, but the symptom would
// resurface the moment any UI starts reading from it.)
let _storeJobChain = Promise.resolve();
function storeJob(job) {
  const next = _storeJobChain.then(async () => {
    const jobs = await chrome.storage.local.get(['jobs']);
    const jobList = jobs.jobs || [];

    jobList.unshift({
      id: job.id,
      title: job.title,
      url: job.url,
      status: job.status,
      progress: job.progress,
      created_at: new Date().toISOString()
    });

    // Keep only last 50 jobs
    if (jobList.length > 50) {
      jobList.pop();
    }

    await chrome.storage.local.set({ jobs: jobList });
  });
  // Don't let one failure poison the chain — log and continue.
  _storeJobChain = next.catch((err) => {
    console.error('storeJob failed:', err);
  });
  return next;
}

// Listen for action clicks to open sidepanel
chrome.action.onClicked.addListener(async (tab) => {
  // Open sidepanel when extension icon is clicked
  await chrome.sidePanel.open({ tabId: tab.id });
});

// Listen for messages from sidepanel and content scripts
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Handle thumbnails scraped from the page (og:image + <video poster>)
  if (request.action === 'pageThumbnails') {
    const tabId = sender.tab?.id;
    if (tabId != null && tabId >= 0) {
      pageThumbnailsByTab[tabId] = {
        pageUrl: request.pageUrl || '',
        pageThumbnail: request.pageThumbnail || null,
        posters: Array.isArray(request.videoPosters) ? request.videoPosters : [],
      };
    }
    sendResponse({ success: true });
    return;
  }

  // Handle manifest detected by inject.js (fetch/XHR interception)
  if (request.action === 'manifestDetected') {
    const tabId = sender.tab?.id;
    const url = request.url;
    const format = String(request.format || '').toLowerCase();
    let bodyTicket = null;
    if (typeof url === 'string' && url.startsWith('blob:')) {
      if (userSettings.autoDetect && url.length <= 8192 && url.startsWith('blob:https://')
          && !/[?#]/.test(url) && format === 'm3u8' && request.bodyOffered === true
          && sender.url?.startsWith('https://') && safeOrigin(url) === safeOrigin(sender.url)) {
        bodyTicket = hlsPlaybackTracker.reserveBody(tabId, hlsBodyOwner(sender, url));
      }
      sendResponse({ success: true, bodyTicket });
      return;
    }
    if (url && format) {
      console.log('Manifest detected by content interception:', url, '->', format);
      const details = {
        url: url,
        tabId: (tabId != null && tabId >= 0) ? tabId : -1,
        initiator: request.pageUrl,
        documentUrl: request.pageUrl,
        type: 'xmlhttprequest',
        frameId: 0,
        method: 'GET'
      };
      registerDetectedUrl(details, { detectedFormat: format });
      // The playlist body comes in a second message, and only with a ticket
      // from this tab's body budget, so bodies over the budget are never sent.
      if (format === 'm3u8' && request.bodyOffered === true && typeof url === 'string') {
        bodyTicket = hlsPlaybackTracker.reserveBody(tabId, hlsBodyOwner(sender, url));
      }
    }
    sendResponse({ success: true, bodyTicket });
    return;
  }

  if (request.action === 'manifestBody') {
    const tabId = sender.tab?.id;
    const url = request.url;
    const inline = typeof url === 'string' && url.startsWith('blob:');
    if (
      typeof url === 'string'
      // Never change the observed segments underneath a stored playlist.
      && (!inline || (!getDetectedUrlInfo(url, tabId) && safeOrigin(url) === safeOrigin(sender.url)))
      && typeof request.ticket === 'string'
      && typeof request.manifestText === 'string'
      && hlsPlaybackTracker.observeManifest(
        tabId, url, request.manifestText, inline ? undefined : request.requestedUrl,
        { id: request.ticket, owner: hlsBodyOwner(sender, url) },
      )
    ) {
      if (inline) registerBrowserPlaylist(sender, url, request.manifestText);
      applyObservedHlsPlayback(tabId);
      if (!inline) rememberPageManifestMeta(tabId, [url, request.requestedUrl], request.manifestText);
    }
    sendResponse({ success: true });
    return;
  }

  if (request.action === 'directDashDetected') {
    const tabId = sender.tab?.id;
    const accepted = registerDirectDashDetection(tabId, request);
    sendResponse({ success: accepted });
    return;
  }

  if (request.action === 'deepDetected') {
    const tabId = sender.tab?.id;
    registerDeepHit(tabId, {
      kind: request.kind,
      format: request.format,
      source: request.source,
      url: request.url,
      mime: request.mime,
      pageUrl: request.pageUrl,
      timestamp: request.timestamp,
    });
    sendResponse({ success: true });
    return;
  }

  // A pause/ended event is authoritative. Players often keep requesting
  // buffered segments for a short time after pause, so request traffic alone
  // must not keep (or later resurrect) the LIVE badge.
  if (request.action === 'videoPaused' || request.action === 'videoEnded') {
    const tabId = sender.tab?.id;
    if (tabId != null && tabId >= 0) {
      updateTabPlaybackState(tabId, request, sender, false);
      notifyDetectedUrlsUpdated(tabId);
    }
    sendResponse({ success: true });
    return;
  }

  // Handle user clicking on or starting a video element (from content script)
  if (request.action === 'userClickedVideo' || request.action === 'videoStartedPlaying') {
    const tabId = sender.tab?.id;
    if (tabId != null && tabId >= 0) {
      const videoIndex = request.videoIndex;

      if (request.action === 'videoStartedPlaying') {
        updateTabPlaybackState(tabId, request, sender, true);
      }
      
      // Try to immediately associate only through the concrete media src.
      // DOM video order has no relationship to network request order; using
      // index 0 => first detected M3U8 incorrectly selects preload/ad streams.
      let matchedUrl = null;
      
      // First, try direct src matching
      if (request.videoSrc && !request.videoSrc.startsWith('blob:')) {
        const list = currentTabUrls[tabId] || [];
        for (const item of list) {
          if (item.url === request.videoSrc) {
            matchedUrl = item.url;
            break;
          }
        }
      }
      
      userClickedVideoByTab[tabId] = {
        videoSrc: request.videoSrc,
        videoIndex: request.videoIndex,
        videoCount: request.videoCount,
        pageUrl: request.pageUrl,
        timestamp: request.timestamp || Date.now(),
        matchedUrl: matchedUrl
      };
      
      console.log('User interacted with video in tab', tabId, 
        '- index:', request.videoIndex, 'of', request.videoCount,
        '- src:', request.videoSrc || '(blob/MediaSource)',
        '- matchedUrl:', matchedUrl || '(none)');
      notifyDetectedUrlsUpdated(tabId);
    }
    sendResponse({ success: true });
    return;
  }

  if (request.action === 'getDetectedUrls') {
    const requestedTabId = (request && typeof request.tabId === 'number') ? request.tabId : null;

    // If caller provided tabId, return that tab's URLs deterministically.
    if (requestedTabId != null && requestedTabId >= 0) {
      chrome.tabs.get(requestedTabId, (tab) => {
        // If the tab no longer exists, fall back to per-tab list only.
        const tabUrl = tab && tab.url ? tab.url : '';
        const urls = enrichWithThumbnails(
          getSortedUrlsForTabWithOrphans(requestedTabId, tabUrl),
          requestedTabId
        );
        scheduleProbesForRows(urls, requestedTabId);
        sendResponse({ urls, deepHits: getDeepHitsForTab(requestedTabId) });
      });
      return true;
    }

    // Fallback: Return URLs for current active tab
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]) {
        chrome.tabs.get(tabs[0].id, (tab) => {
          const tabUrl = tab && tab.url ? tab.url : (tabs[0].url || '');
          const urls = enrichWithThumbnails(
            getSortedUrlsForTabWithOrphans(tabs[0].id, tabUrl),
            tabs[0].id
          );
          scheduleProbesForRows(urls, tabs[0].id);
          sendResponse({ urls, deepHits: getDeepHitsForTab(tabs[0].id) });
        });
      } else {
        sendResponse({ urls: [], deepHits: [] });
      }
    });
    return true; // Keep channel open for async response
  }

  if (request.action === 'sendToNAS') {
    // Anchor every URL-derived lookup to the tab that issued the send. The
    // same signed URL can appear in multiple tabs with different paired DASH
    // audio tracks, titles, cookies, or expiry state; a global first-match
    // lookup can silently build a cross-tab payload.
    const sourceTabId = (typeof request.tabId === 'number' && request.tabId >= 0)
      ? request.tabId : null;
    // Prefer the title that was captured when this URL was first detected —
    // that pins the title to the URL's source tab and survives the user
    // switching tabs before clicking Send. Fall back to whatever the caller
    // sent (right-click context menu provides the correct tab.title), then
    // to a generic placeholder.
    const titleToUse =
      getStoredPageTitle(request.url, sourceTabId) || request.title || 'Untitled Video';
    // Anchor the captured-header substitution to the tab the user clicked
    // Send from. Without this, same-site multi-tab sessions leak each
    // other's URLs through findBestCapturedEntry's origin scoring (see the
    // hard filter there for the full story).
    // Hold the message channel open until sendToNAS settles. Without `return
    // true` + a deferred sendResponse, Chrome considers this handler done the
    // moment we return synchronously, and the MV3 service worker becomes
    // eligible for shutdown between the awaits inside sendToNAS (storage.get
    // → cookies.getAll → fetch). When the user fires Send across multiple
    // tabs in quick succession, the first 1–2 land but the later ones lose
    // their in-flight chains to SW termination and never reach the NAS.
    const sidepanelUrl = chrome.runtime.getURL
      ? chrome.runtime.getURL('sidepanel.html') : null;
    const fromPanel = !!sidepanelUrl && sender.id === chrome.runtime.id && sender.url === sidepanelUrl;
    const explicitValidation = request.validateUnmatchedManifest === true && fromPanel;
    if (typeof request.url === 'string' && request.url.startsWith('blob:') && !fromPanel) {
      sendResponse({ success: false, error: 'Choose this browser playlist in the extension panel.' });
      return;
    }
    if (request.validateUnmatchedManifest === true && !explicitValidation) {
      sendResponse({success:false,error:'Playlist validation must be requested from this extension side panel.'});
      return;
    }
    sendToNAS(request.url, titleToUse, request.pageUrl, sourceTabId, {
      validateUnmatchedManifest: explicitValidation,
    })
      .then((result) => sendResponse(result || { success: true }))
      .catch((err) => {
        console.error('sendToNAS failed:', err);
        sendResponse({ success: false, error: err && err.message });
      });
    return true;
  }

  if (request.action === 'avTaskFetch') {
    // Hidden-mode quick-input: try the user's missav template first
    // (background tab, fully automatic — most codes resolve here), then
    // fall back to jav101 (foreground tab — user solves reCAPTCHA, signed
    // dl*.jav101.com mp4 fires) on timeout. Both phases feed the same
    // registerDetectedUrl → maybeFireAvTaskAutoSend pipeline.
    handleAvTaskFetch(request)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ error: err && err.message }));
    return true;
  }

  if (request.action === 'getUpdateStatus') {
    // updateAvailable is recomputed against the live manifest version on
    // every read, so a cached "3.3.0 is out" entry stops nagging the moment
    // the user actually installs 3.3.0 — no waiting for the next API poll.
    maybeCheckExtensionUpdate()
      .then((state) => {
        const currentVersion = chrome.runtime.getManifest().version;
        const updateAvailable = !!(state && state.latestVersion
          && _wv2nasUpdateCheckCore.isNewerVersion(state.latestVersion, currentVersion));
        sendResponse({ status: state ? { ...state, currentVersion, updateAvailable } : null });
      })
      .catch((err) => sendResponse({ status: null, error: err && err.message }));
    return true;
  }

  if (request.action === 'clearDetected') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]) {
        currentTabUrls[tabs[0].id] = [];
        hlsRowsByTab.delete(tabs[0].id);
        pageVideoMetaByTab.delete(tabs[0].id);
        updateBadge(tabs[0].id);
      }
    });
    sendResponse({ success: true });
  }

});

// ---------------------------------------------------------------------------
// v2.5 browser-side job orchestrator.
//
// SW-side responsibility:
//   1. POST /api/jobs/init with manifest URL or text + headers we captured
//      → server returns the segment plan (URLs + AES key URI + IV).
//   2. Build DNR session rules so segment fetches in offscreen carry the
//      Referer/Origin/UA we recorded from the player.
//   3. Open offscreen.html and post START_BROWSER_JOB with the plan.
//   4. Wait for BROWSER_JOB_DONE / BROWSER_JOB_FAILED — clean up DNR rules
//      and close the offscreen document either way.
//
// dnrRules.js / segmentDownloader.js are full ES modules with their own
// vitest coverage; we don't import them here because background.js is a
// classic service worker. The DNR helpers below mirror dnrRules.js's
// shape — keep them in sync if the ruleset evolves.
// ---------------------------------------------------------------------------

// DNR ID allocation strategy (post-Codex review): each concurrent
// browser-side job claims a unique slot in the rule ID space. The pure
// rule/trust helpers live in browserPipelineCore.js so background.js and
// dnrRules.js cannot drift apart.
const _BROWSER_DNR_BASE_ID = _wv2nasBrowserPipelineCore.RULE_ID_BASE;
const _BROWSER_DNR_PER_JOB_RANGE = _wv2nasBrowserPipelineCore.DNR_PER_JOB_RANGE;
const _BROWSER_DNR_MAX_SLOTS = _wv2nasBrowserPipelineCore.DNR_MAX_SLOTS;
const _wv2nasUsedDnrSlots = new Set();

// Per-job runtime state (Codex review #2): registered when a job starts,
// deleted in cleanup. Used to ref-count the offscreen document so a
// finishing job doesn't close offscreen out from under another that's
// still mid-segment.
const _wv2nasActiveBrowserJobs = new Map(); // jobId -> { dnrSlot, ruleIds }

function _wv2nasAllocateDnrSlot() {
  return _wv2nasBrowserPipelineCore.allocateDnrSlot(
    _wv2nasUsedDnrSlots,
    _BROWSER_DNR_MAX_SLOTS,
  );
}

function _wv2nasReleaseDnrSlot(slot) {
  _wv2nasBrowserPipelineCore.releaseDnrSlot(_wv2nasUsedDnrSlots, slot);
}

// Adding header rules: Chrome rejects the whole update when a session-rule
// quota is full and reports only a generic message. Say which limit was hit.
async function _wv2nasUpdateSessionRules(update) {
  try {
    await chrome.declarativeNetRequest.updateSessionRules(update);
  } catch (err) {
    throw await _wv2nasExplainDnrQuotaError(err, update);
  }
}

async function _wv2nasExplainDnrQuotaError(err, update) {
  const text = String((err && err.message) || err);
  const addRules = update.addRules || [];
  let existing = null;
  try {
    existing = await chrome.declarativeNetRequest.getSessionRules();
  } catch (_e) {
    existing = null;
  }
  const removing = new Set(update.removeRuleIds || []);
  const others = Array.isArray(existing)
    ? existing.filter((r) => !removing.has(r.id)).length
    : null;
  const limit = _wv2nasBrowserPipelineCore.DNR_MAX_SESSION_RULES;
  const reportedQuota = /rule count/i.test(text) && /exceed/i.test(text);
  if (!reportedQuota && !(others !== null && others + addRules.length > limit)) return err;
  let message;
  if (reportedQuota && /regex/i.test(text)) {
    const patterns = addRules.filter((r) => r.condition && r.condition.regexFilter).length;
    message = `Chrome's limit on pattern-matched header rules is full; this download needs ${patterns} `
      + '(CDN paths containing *, ^, | or non-ASCII characters need them). '
      + 'Wait for other browser-side downloads to finish, then retry; '
      + 'if none are running, this stream has too many such paths for a browser-side download.';
  } else {
    const used = others === null ? 'the rest' : others.toLocaleString('en-US');
    message = `Chrome's limit of ${limit.toLocaleString('en-US')} header rules is full: `
      + `this download needs ${addRules.length.toLocaleString('en-US')}, and other browser-side downloads are using ${used}. `
      + 'Wait for one to finish, then retry.';
  }
  const explained = new Error(message);
  explained.cause = err;
  explained.dnrQuotaExceeded = true;
  return explained;
}

var _wv2nasBuildDnrRules = _wv2nasBrowserPipelineCore.buildDnrRules;
var _wv2nasIsTrustedDnrUrl = _wv2nasBrowserPipelineCore.isTrustedDnrUrl;
var _wv2nasIsTrustedSegmentDnrUrl = _wv2nasBrowserPipelineCore.isTrustedSegmentDnrUrl;
var _wv2nasPlanSegmentUrls = _wv2nasBrowserPipelineCore.planSegmentUrls;

let _browserOffscreenCreating = null;
// Codex adversarial-review (high): the offscreen document's
// chrome.runtime.onMessage listener registers asynchronously when the
// document loads — `chrome.offscreen.createDocument` resolves as soon
// as the document is created, NOT once its listener is ready. Without
// a handshake, the very next chrome.runtime.sendMessage with
// target:'offscreen' can race the listener registration and fail with
// "Could not establish connection. Receiving end does not exist." On
// cold offscreen creation the SW would then bail out of the job after
// /api/jobs/init has already allocated server staging + DNR rules.
// `_browserOffscreenReady` is set whenever a creation is in flight and
// resolves when offscreen.js's OFFSCREEN_READY ping reaches the SW.
// Existing-doc fast path resolves immediately (the listener was
// registered when the doc loaded earlier).
let _browserOffscreenReady = null;
let _browserOffscreenReadyResolve = null;
const _BROWSER_OFFSCREEN_READY_TIMEOUT_MS = 10_000;

function _markOffscreenReady() {
  if (_browserOffscreenReadyResolve) {
    _browserOffscreenReadyResolve();
    _browserOffscreenReadyResolve = null;
  } else {
    // No creation in flight (existing doc just sent a duplicate ping,
    // or a stale ack arrived after closeDocument). Pre-resolve so the
    // next _ensureOffscreenDocument call returns immediately.
    _browserOffscreenReady = Promise.resolve();
  }
}

async function _ensureOffscreenDocument() {
  const url = chrome.runtime.getURL('offscreen.html');
  if (chrome.offscreen.hasDocument) {
    const exists = await chrome.offscreen.hasDocument();
    if (exists) {
      // Document already alive (e.g. concurrent job kept it open, or
      // SW restarted with offscreen still up). Its listener has been
      // registered since the original load — safe to send immediately.
      if (!_browserOffscreenReady) _browserOffscreenReady = Promise.resolve();
      return _browserOffscreenReady;
    }
  }
  // Coalesce concurrent calls so we don't race two creations.
  if (_browserOffscreenCreating) {
    await _browserOffscreenCreating;
    return _browserOffscreenReady || Promise.resolve();
  }
  _browserOffscreenReady = new Promise((resolve, reject) => {
    _browserOffscreenReadyResolve = resolve;
    setTimeout(() => {
      if (_browserOffscreenReadyResolve) {
        _browserOffscreenReadyResolve = null;
        reject(new Error(
          `offscreen document did not signal ready within ` +
          `${_BROWSER_OFFSCREEN_READY_TIMEOUT_MS}ms`
        ));
      }
    }, _BROWSER_OFFSCREEN_READY_TIMEOUT_MS);
  });
  _browserOffscreenCreating = chrome.offscreen.createDocument({
    url,
    reasons: ['BLOBS', 'WORKERS'],
    justification: 'Run long-form HLS/DASH segment downloader for browser-side jobs',
  }).finally(() => { _browserOffscreenCreating = null; });
  await _browserOffscreenCreating;
  return _browserOffscreenReady;
}

async function _closeOffscreenDocument() {
  try {
    if (chrome.offscreen.hasDocument) {
      const exists = await chrome.offscreen.hasDocument();
      if (!exists) return;
    }
    await chrome.offscreen.closeDocument();
  } catch (e) {
    console.warn('[wv2nas] closeOffscreenDocument failed:', e);
  } finally {
    // Reset the readiness gate so the NEXT createDocument waits for
    // a fresh OFFSCREEN_READY ack (the new document re-registers its
    // listener from scratch).
    _browserOffscreenReady = null;
    _browserOffscreenReadyResolve = null;
  }
}

// Pick the highest-BANDWIDTH variant URL from an HLS master playlist.
// Mirrors `_plan_hls_from_text`'s server-side variant pick so the extension
// and server agree on which media playlist gets used. Returns null when no
// parsable variants are found.
function _wv2nasPickBestHlsVariant(masterText, masterUrl) {
  return _wv2nasBrowserPipelineCore.pickBestHlsVariant(masterText, masterUrl);
}

// Fetch the manifest in browser context (with credentials, so cookies +
// session ride along) and resolve HLS master → variant ourselves so the
// server never has to retry the fetch from its IP. Returns
// {manifest_text, base_url} on success, null when browser fetch fails
// (caller falls back to NAS-side URL fetch). Codex review #1: this is
// the critical path — without it, /api/jobs/init still relies on the
// NAS being able to reach the manifest, defeating the whole browser-side
// design for IP-bound / short-TTL / session-bound playlists.
// Codex review: filter captured request headers down to a set safe for
// `fetch(url, { headers })`. Forbidden headers (Cookie, Origin, Referer,
// User-Agent, Host, etc.) are either silently dropped by fetch or are
// already handled by DNR / credentials: 'include'. Authorization,
// X-* auth tokens, and similar custom headers DO ride along — without
// this filtering pass the manifest fetch would 401/403 on protected
// streams that need a header token, even though the legacy NAS-direct
// path passes the same headers via the requestBody.
function _wv2nasFilterFetchHeaders(rawHeaders) {
  return _wv2nasBrowserPipelineCore.filterFetchHeaders(rawHeaders);
}


// Codex review (P2): bound manifest body reads. Server-side cap on
// `manifest_text` is 10 MB (api/main.py JobInitRequest); align the
// client cap so an oversize misdetected URL or a hostile manifest
// can't fill SW memory before the server-side rejection. Streaming
// read with mid-stream abort, mirroring readBodyWithCap in
// segmentDownloader.js (which exists in the offscreen document — we
// can't share helpers across SW and offscreen).
const _WV2NAS_MAX_MANIFEST_BYTES = 10 * 1024 * 1024;


async function _wv2nasReadManifestText(response, maxBytes, label) {
  // Upfront content-length gate — saves the wire bytes when the
  // server is honest about its size.
  const cl = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-length')
    : null;
  if (cl) {
    const n = parseInt(cl, 10);
    if (Number.isFinite(n) && n > maxBytes) {
      try {
        if (response.body && typeof response.body.cancel === 'function') {
          response.body.cancel();
        }
      } catch (_) { /* best-effort */ }
      throw new Error(
        `${label}: Content-Length ${n} exceeds cap ${maxBytes}`,
      );
    }
  }

  // Streaming path — production Chrome always exposes resp.body.
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let text = '';
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try { reader.cancel(); } catch (_) { /* best-effort */ }
          throw new Error(
            `${label}: response exceeded cap ${maxBytes} bytes mid-stream`,
          );
        }
        text += decoder.decode(value, { stream: true });
      }
      // Flush any trailing pending bytes from the decoder.
      text += decoder.decode();
    } catch (err) {
      try { reader.cancel(); } catch (_) { /* best-effort */ }
      throw err;
    }
    return text;
  }

  // Fallback for test mocks without a streaming body. Still post-
  // checks size to bound memory at one full response.
  const fallback = await response.text();
  if (fallback.length > maxBytes) {
    throw new Error(
      `${label}: response size ${fallback.length} exceeds cap ${maxBytes}`,
    );
  }
  return fallback;
}


function _wv2nasClassifyIpv4Literal(host) {
  return _wv2nasBrowserPipelineCore.classifyIpv4Literal(host);
}


function _wv2nasParseIpv4Octets(raw) {
  return _wv2nasBrowserPipelineCore.parseIpv4Octets(raw);
}


function _wv2nasExpandIpv6Literal(inner) {
  return _wv2nasBrowserPipelineCore.expandIpv6Literal(inner);
}


function _wv2nasClassifyIpv6Literal(inner) {
  return _wv2nasBrowserPipelineCore.classifyIpv6Literal(inner);
}


// User-configured cross-site CDN trust list. Strict suffix match on
// the dotted hostname — a configured `phncdn.com` matches `phncdn.com`
// and `kv-h.phncdn.com` but NOT `evilphncdn.com` (substring matches
// would expose typosquats). Empty / missing list → no host matches,
// behavior unchanged from the strict same-site policy.
function _wv2nasMatchesTrustedCdnSuffix(host, suffixes) {
  return _wv2nasBrowserPipelineCore.matchesTrustedCdnSuffix(host, suffixes);
}


// Codex adversarial-review (high): pre-validate any URL we're about
// to fetch in the extension context with credentials. The server's
// _enforce_plan_url_safety only runs AFTER `manifest_text` has been
// posted from the browser, so a forged or misdetected manifest URL
// could otherwise drive a credentialed fetch to localhost / private
// IPs / metadata services on the user's machine and forward the
// response to the NAS API. Mirror the server policy here:
//   - HTTPS only (DNS rebinding mitigation rides on cert-name mismatch)
//   - reject localhost / IP literals in private / loopback / link-local
//     / shared-CGN / TEST-NET / reserved ranges
//   - DNS-resolvable hostnames are accepted (we can't do DNS lookups
//     client-side; the HTTPS gate is the safety net)
function _wv2nasIsManifestUrlSafeForBrowser(url, pageUrl, trustedCdnSuffixes) {
  return _wv2nasBrowserPipelineCore.isManifestUrlSafeForBrowser(
    url,
    pageUrl,
    trustedCdnSuffixes,
  );
}


function _wv2nasHttpsEquivalent(rawUrl) {
  return _wv2nasBrowserPipelineCore.httpsEquivalent(rawUrl);
}


function _wv2nasCanUseNasDirectForBrowserUnsafeUrl(url, pageUrl) {
  return _wv2nasBrowserPipelineCore.canUseNasDirectForBrowserUnsafeUrl(url, pageUrl);
}


async function _wv2nasProbeDirectDashLength(track, requestHeaders) {
  if (!track || !track.url) throw new Error('Direct DASH track URL is missing');
  const headers = _wv2nasFilterFetchHeaders(requestHeaders || {});
  headers.Range = 'bytes=0-0';
  const response = await fetch(track.url, {
    credentials: 'include',
    headers,
    cache: 'no-store',
    redirect: 'error',
  });
  if (response.status !== 206) {
    try { if (response.body) await response.body.cancel(); } catch (_) {}
    throw new Error(`Direct DASH range probe returned HTTP ${response.status}`);
  }

  const declared = Number(response.headers && response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > 1) {
    try { if (response.body) await response.body.cancel(); } catch (_) {}
    throw new Error(`Direct DASH range probe returned ${declared} bytes instead of 1`);
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== 1) {
    throw new Error(`Direct DASH range probe body was ${bytes.byteLength} bytes instead of 1`);
  }

  const contentRange = response.headers && response.headers.get('content-range');
  const match = /^bytes\s+0-0\/(\d+)$/i.exec(String(contentRange || '').trim());
  const total = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(total) || total <= 0) {
    throw new Error('Direct DASH range probe did not expose a valid Content-Range total');
  }
  return total;
}


async function _wv2nasPrepareDirectDashPayload(directDash, requestHeaders) {
  if (!directDash || !directDash.video || !directDash.audio) {
    throw new Error('Direct DASH requires paired video and audio tracks');
  }
  const toApiTrack = async (track) => ({
    url: track.url,
    content_length: await _wv2nasProbeDirectDashLength(track, requestHeaders),
    mime_type: track.mimeType || null,
    codecs: track.codecs || null,
    width: track.width || null,
    height: track.height || null,
    bandwidth: track.bandwidth || null,
  });
  const [video, audio] = await Promise.all([
    toApiTrack(directDash.video),
    toApiTrack(directDash.audio),
  ]);
  const duration = Number(directDash.duration);
  return {
    video,
    audio,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
  };
}


async function _wv2nasFetchManifestInBrowser(url, dnrContext = null) {
  // Codex adversarial-review: gate the credentialed fetch on the same
  // URL safety policy the server runs on plan URLs. Without this, a
  // forged manifest URL pointing at intranet/metadata hosts gets
  // fetched with the user's cookies before any server check runs.
  // Pass dnrContext.pageUrl so the gate can also reject DNS hostnames
  // that aren't same-site with the page (split-horizon mitigation),
  // plus dnrContext.trustedCdnSuffixes for user-allowlisted cross-site
  // CDN bypass (option E — opt-in per host suffix).
  const safety = _wv2nasIsManifestUrlSafeForBrowser(
    url,
    dnrContext && dnrContext.pageUrl,
    dnrContext && dnrContext.trustedCdnSuffixes,
  );
  if (!safety.safe) {
    console.warn(
      `[wv2nas] Refusing browser-side manifest fetch for ${url}: ${safety.reason}`,
    );
    return { safetyRejected: true, reason: safety.reason, url };
  }
  // Codex review: a manifest gated on Authorization or X-* auth tokens
  // would 401/403 here without the captured headers. DNR can only
  // spoof Referer/Origin/UA; everything else has to ride the fetch
  // call directly. Filter forbidden ones so fetch doesn't reject.
  const fetchHeaders = dnrContext
    ? _wv2nasFilterFetchHeaders(dnrContext.headers)
    : {};

  let response;
  try {
    response = await fetch(url, {
      credentials: 'include',
      headers: fetchHeaders,
      // Codex review (P1): refuse to follow redirects on browser-side
      // manifest fetches. The safety gate only validates the
      // ORIGINAL URL — a 30x to a different origin or to an
      // intranet/metadata host would otherwise be followed
      // automatically with `credentials: 'include'`, leaking cookies
      // to the redirect target and pulling its response body back
      // for upload to /api/jobs/init as `manifest_text`.
      // `redirect: 'error'` causes fetch to throw TypeError on any
      // 30x; caller catches and falls back to NAS-side planning
      // where _safe_fetch performs per-hop SSRF revalidation.
      redirect: 'error',
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
  } catch (e) {
    console.warn('[wv2nas] In-browser manifest fetch failed; will fall back to NAS-fetch:', e);
    return null;
  }

  let text;
  try {
    text = await _wv2nasReadManifestText(
      response, _WV2NAS_MAX_MANIFEST_BYTES, `manifest ${url}`,
    );
  } catch (e) {
    console.warn('[wv2nas] manifest body read failed:', e);
    return null;
  }

  // HLS master playlist: resolve to the chosen variant + fetch its body
  // too, so the server only sees a media playlist (no further fetches
  // needed on its side).
  if (text.includes('#EXT-X-STREAM-INF')) {
    const variantUrl = _wv2nasPickBestHlsVariant(text, url);
    if (variantUrl && variantUrl !== url) {
      // Codex adversarial-review (high): the variant URL came from
      // server-controlled master playlist text — apply the same
      // pre-fetch safety gate as the master to refuse credentialed
      // requests against intranet/metadata hosts. The variant URL
      // is already exercised by the server-side
      // _enforce_plan_url_safety after init, but only if init RUNS;
      // we never want a malicious master to drive a private-IP
      // browser fetch BEFORE the server sees the plan. The pageUrl
      // anchor is the master URL itself (we already accepted it
      // above) — variant must stay within master's trust boundary.
      const variantSafety = _wv2nasIsManifestUrlSafeForBrowser(
        variantUrl, url,
      );
      if (!variantSafety.safe) {
        console.warn(
          `[wv2nas] Refusing variant fetch for ${variantUrl}: ${variantSafety.reason}`,
        );
        return {
          safetyRejected: true,
          reason: variantSafety.reason,
          url: variantUrl,
        };
      }
      // Codex adversarial-review: scope cookies AND captured auth
      // headers to the master URL's trust boundary. A malicious or
      // misdetected master could point its highest-bandwidth variant
      // at attacker-controlled `evil.com`; without scoping, the
      // captured Authorization / X-* tokens (and session cookies)
      // would leak to that host. `_wv2nasIsTrustedDnrUrl` matches
      // the offscreen-side `isTrustedForCredentials` semantics —
      // same-origin or deeper-subdomain only.
      const variantTrusted = _wv2nasIsTrustedDnrUrl(variantUrl, url);
      // Codex review: the variant URL may sit on a different directory
      // or origin from the master, so the phase-1 DNR rule (built
      // from the master URL only) won't match the variant fetch. Sites
      // that gate variant playlists on Referer/Origin/UA would 403
      // here. Install a complementary header-spoof rule for the
      // variant URL before fetching. New rule IDs are appended to
      // `dnrContext.ruleIds` so the caller's phase-2 swap removes
      // them atomically alongside the phase-1 rules.
      //
      // Codex adversarial-review (high): pass the trust flag through
      // to the rule builder. CORS-relax must NOT fire for an
      // untrusted variant — otherwise the extension could read the
      // variant body cross-origin and exfiltrate it as manifest_text.
      if (dnrContext) {
        try {
          await _wv2nasInstallVariantDnrRule(variantUrl, dnrContext, variantTrusted);
        } catch (e) {
          console.warn('[wv2nas] Variant DNR install failed:', e);
        }
      }
      try {
        const variantResp = await fetch(variantUrl, {
          credentials: variantTrusted ? 'include' : 'omit',
          headers: variantTrusted ? fetchHeaders : {},
          // Codex review (P1): same redirect gate as the master
          // fetch. A trusted variant URL that 30x's to a foreign /
          // private host would otherwise leak credentials and pull
          // back arbitrary content for upload as manifest_text.
          redirect: 'error',
        });
        if (!variantResp.ok) {
          throw new Error(`HTTP ${variantResp.status}`);
        }
        // Codex review (P2): same size-capped streaming read as the
        // master — variant URL might be on a different origin and
        // could also be misdetected/hostile.
        const variantText = await _wv2nasReadManifestText(
          variantResp, _WV2NAS_MAX_MANIFEST_BYTES, `variant ${variantUrl}`,
        );
        return { manifest_text: variantText, base_url: variantUrl };
      } catch (e) {
        console.warn(
          '[wv2nas] Variant fetch failed; submitting master text + URL:', e
        );
        // Fall through with master text — server's plan_from_text will
        // try to fetch the variant itself; that may also fail but at
        // least we surfaced the master.
      }
    }
  }

  return { manifest_text: text, base_url: url };
}


// Codex review: extend phase-1 DNR coverage to a variant URL whose
// origin/path falls outside the master URL's filter. Reuses the same
// per-job slot (id range [idBase, idBase+10000)) — phase-1 used
// idBase+0 (request) and idBase+5000 (response). We use idBase+1 and
// idBase+5001 for the variant pair, leaving 4998 free slots in the same
// per-job range. Phase-2's removeRuleIds covers the full ruleIds
// list, so the variant rules get cleaned up atomically with phase-1
// when full segment coverage replaces them.
async function _wv2nasInstallVariantDnrRule(variantUrl, dnrContext, trusted = false) {
  const { referer, origin, userAgent, idBase, ruleIds } = dnrContext;
  const variantIdBase = idBase + 1;
  const variantRules = _wv2nasBuildDnrRules({
    segmentUrls: [variantUrl],
    // Codex adversarial-review: explicit trusted set. When the
    // variant isn't same-site with master, neither header-spoof
    // nor CORS-relax should emit — header leaks Referer signed
    // tokens, CORS-relax lets the extension read response body
    // cross-origin (exfiltration channel).
    trustedSegmentUrls: trusted ? [variantUrl] : [],
    referer,
    origin,
    userAgent,
    idBase: variantIdBase,
    initiatorDomain: chrome.runtime.id,
  });
  if (variantRules.length === 0) return;
  const variantRuleIds = variantRules.map((r) => r.id);
  await _wv2nasUpdateSessionRules({
    removeRuleIds: variantRuleIds,
    addRules: variantRules,
  });
  // Caller's `ruleIds` is the same array that the phase-2 swap will
  // pass as removeRuleIds. Mutate in place so our IDs are part of
  // that atomic remove-then-add.
  ruleIds.push(...variantRuleIds);
}

// ---------------------------------------------------------------------------
// Codex review #12: browser-job persistence for SW-restart resilience.
//
// MV3 service workers are evicted aggressively (after ~30s of inactivity)
// and can be cold-started by the browser at any time. Without persistence:
//   - Long downloads (multi-minute HLS/DASH) outlive the SW
//   - The runBrowserSideJob in-memory promise dies with the SW
//   - DNR session rules survive (browser-session-scoped) but nothing in
//     this extension knows about them anymore
//   - Server-side staging stays allocated; only the worker's startup
//     stale reaper eventually cleans it up (6h)
//
// Fix: persist {jobId, ruleIds, dnrSlot, startedAt, ...} to
// chrome.storage.local at every meaningful transition. On SW boot,
// `_wv2nasRecoverStaleBrowserJobs` walks persisted entries; any older
// than the watchdog threshold is treated as orphaned and cleaned up
// (DNR remove + abort POST + slot release + entry delete).
// ---------------------------------------------------------------------------

const _BROWSER_JOB_PERSIST_KEY = 'wv2nasBrowserJobs';

// Job ids are unique per NAS, not globally — see nasIdentity.js. Everything
// the service worker tracks per job is therefore keyed by NAS + id: the
// persisted store, the active-job map, heartbeats, completion matching and
// recovery. Two NAS restored from the same database backup otherwise overwrite
// each other's records, and a single DONE can retire both waiters — closing
// offscreen early, removing the wrong DNR rules, or aborting the other NAS's
// staging with credentials that were overwritten.
//
// Migration happens here, in the one read path, so no caller has to think
// about it. Unlike the session snapshots, these records already carry their
// own nasEndpoint, so a pre-identity entry can be re-keyed losslessly instead
// of dropped — this store lives in storage.local and survives restarts, so
// discarding it would strand recovery for a job that was in flight during the
// upgrade. A record with no endpoint is unusable anyway (abort needs it).
function _wv2nasMigratePersistedBrowserJobs(jobs) {
  if (!jobs || typeof jobs !== 'object') return {};
  const identity = globalThis.WV2NNasIdentity;
  const out = {};
  for (const [key, data] of Object.entries(jobs)) {
    if (!data || typeof data !== 'object') continue;
    if (!identity.isLegacyBrowserJobKey(key)) {
      out[key] = data;
      continue;
    }
    const migrated = identity.browserJobKey(data.nasEndpoint, data.jobId || key);
    if (!migrated) continue;
    out[migrated] = { ...data, jobId: String(data.jobId || key), nasScope: data.nasEndpoint };
  }
  return out;
}
// Live browser-transfer counters belong to the browser session rather than
// durable job recovery. Keeping a small, bounded snapshot map in
// storage.session lets a reopened sidepanel (or a restarted MV3 service
// worker) restore both transfer-stage timers without writing high-frequency
// progress events to disk-backed storage.local.
const _BROWSER_TRANSFER_SNAPSHOT_KEY = 'wv2nasBrowserTransferSnapshots';
const _BROWSER_TRANSFER_SNAPSHOT_MAX = 30;
const _BROWSER_TRANSFER_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
const _BROWSER_JOB_ABORT_TIMEOUT_MS = 15_000;
// Codex review #16: jobs are only reaped if their last liveness signal
// is older than this. With heartbeats from offscreen at 10s cadence,
// a 5-minute miss is a strong "offscreen is dead" signal. The previous
// design used `startedAt` age alone (1h) as the liveness signal — which
// destroyed legitimate long downloads (slow 4-hour movies) where the
// SW restarted past 1h while offscreen was still actively uploading.
const _BROWSER_JOB_HEARTBEAT_TIMEOUT_MS = 5 * 60 * 1000;
// Fallback for jobs that NEVER heartbeated (legacy persisted entries
// from before this fix, or jobs whose offscreen died before sending
// the first heartbeat). 1h is long enough that a normal start-of-job
// stall doesn't trip it.
const _BROWSER_JOB_STALE_MS = 60 * 60 * 1000;

async function _wv2nasReadPersistedBrowserJobs() {
  try {
    const cur = await chrome.storage.local.get(_BROWSER_JOB_PERSIST_KEY);
    return _wv2nasMigratePersistedBrowserJobs(cur[_BROWSER_JOB_PERSIST_KEY] || {});
  } catch (e) {
    console.warn('[wv2nas] read persisted browser jobs failed:', e);
    return {};
  }
}

async function _wv2nasWritePersistedBrowserJobs(jobs) {
  try {
    await chrome.storage.local.set({ [_BROWSER_JOB_PERSIST_KEY]: jobs });
  } catch (e) {
    console.warn('[wv2nas] write persisted browser jobs failed:', e);
  }
}

// Codex adversarial-review: persistence is a whole-object R-M-W on a
// single chrome.storage.local key. Two concurrent jobs (or one job's
// heartbeat racing another job's state transition) can each read the
// same snapshot, then each write back a different object — losing the
// other's entry. If the SW restarts after a lost entry, recovery
// can't remove the dropped job's DNR rules or abort its server-side
// staging, which defeats the whole restart-safety mechanism.
//
// Fix: serialize all MUTATIONS through a chained promise. Reads stay
// unsynchronized — they observe whatever state is committed at the
// time, which is fine because the only consumer (recovery sweep)
// resolves any ambiguity by deleting per-job through the serialized
// unpersist path. What we cannot allow is two writers concurrently
// overwriting the whole map.
let _wv2nasPersistMutex = Promise.resolve();
let _wv2nasTransferSnapshotMutex = Promise.resolve();

function _wv2nasWithPersistLock(fn) {
  // Chain after any in-flight work; failures don't poison subsequent
  // callers (each branch falls through to fn()).
  const next = _wv2nasPersistMutex.then(fn, fn);
  _wv2nasPersistMutex = next.then(() => undefined, () => undefined);
  return next;
}

function _wv2nasWithTransferSnapshotLock(fn) {
  const next = _wv2nasTransferSnapshotMutex.then(fn, fn);
  _wv2nasTransferSnapshotMutex = next.then(() => undefined, () => undefined);
  return next;
}

async function _wv2nasReadBrowserTransferSnapshots() {
  const area = chrome.storage && chrome.storage.session;
  if (!area || typeof area.get !== 'function') return {};
  try {
    const cur = await area.get(_BROWSER_TRANSFER_SNAPSHOT_KEY);
    const value = cur && cur[_BROWSER_TRANSFER_SNAPSHOT_KEY];
    return value && typeof value === 'object' ? value : {};
  } catch (e) {
    console.warn('[wv2nas] read browser-transfer snapshots failed:', e);
    return {};
  }
}

async function _wv2nasWriteBrowserTransferSnapshots(snapshots) {
  const area = chrome.storage && chrome.storage.session;
  if (!area || typeof area.set !== 'function') return false;
  try {
    await area.set({ [_BROWSER_TRANSFER_SNAPSHOT_KEY]: snapshots });
    return true;
  } catch (e) {
    console.warn('[wv2nas] write browser-transfer snapshots failed:', e);
    return false;
  }
}

function _wv2nasTransferSnapshotPatch(msg) {
  const payload = msg && msg.payload;
  const jobId = payload && payload.jobId;
  if (!jobId) return null;

  const patch = {
    jobId: String(jobId),
    nasScope: typeof payload.nasScope === 'string' ? payload.nasScope : '',
    ts: Number(payload.ts) || Date.now(),
  };
  const copyNumber = (targetKey, value) => {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) patch[targetKey] = parsed;
  };

  if (msg.type === 'BROWSER_JOB_PROGRESS') {
    copyNumber('done', payload.done);
    copyNumber('total', payload.total);
    copyNumber('concurrency', payload.concurrency);
    if (payload.transferTimings && typeof payload.transferTimings === 'object') {
      patch.transferTimings = payload.transferTimings;
    }
  } else if (msg.type === 'BROWSER_JOB_DONE') {
    const summary = payload.summary && typeof payload.summary === 'object'
      ? payload.summary
      : {};
    copyNumber('done', summary.totalSegments);
    copyNumber('total', summary.totalSegments);
    copyNumber('concurrency', summary.concurrency);
    if (summary.transferTimings && typeof summary.transferTimings === 'object') {
      patch.transferTimings = summary.transferTimings;
    }
    patch.terminal = true;
    patch.failed = false;
  } else if (msg.type === 'BROWSER_JOB_FAILED') {
    copyNumber('done', payload.done);
    copyNumber('total', payload.total);
    copyNumber('concurrency', payload.concurrency);
    if (payload.transferTimings && typeof payload.transferTimings === 'object') {
      patch.transferTimings = payload.transferTimings;
    }
    patch.terminal = true;
    patch.failed = true;
  } else {
    return null;
  }
  return patch;
}

function _wv2nasMergeTransferTimings(previous, incoming, incomingIsNewer) {
  if (!previous || typeof previous !== 'object') return incoming;
  if (!incoming || typeof incoming !== 'object') return previous;
  const cumulativeKeys = [
    'bytes', 'attemptedBytes', 'requests', 'failures', 'cancelled',
    'requestMs', 'activeMs',
  ];
  const mergeStage = (oldStage, newStage) => {
    if (!oldStage || typeof oldStage !== 'object') return newStage;
    if (!newStage || typeof newStage !== 'object') return oldStage;
    const stage = {};
    for (const key of cumulativeKeys) {
      stage[key] = Math.max(Number(oldStage[key]) || 0, Number(newStage[key]) || 0);
    }
    stage.inFlight = incomingIsNewer
      ? Number(newStage.inFlight) || 0
      : Number(oldStage.inFlight) || 0;
    stage.mbPerSecond = stage.activeMs > 0
      ? (stage.bytes / (1024 * 1024)) / (stage.activeMs / 1000)
      : 0;
    return stage;
  };
  return {
    cdn: mergeStage(previous.cdn, incoming.cdn),
    nas: mergeStage(previous.nas, incoming.nas),
  };
}

async function _wv2nasPersistBrowserTransferSnapshot(msg) {
  const patch = _wv2nasTransferSnapshotPatch(msg);
  if (!patch) return false;
  // An entry that names no NAS cannot be attributed later, and guessing would
  // reintroduce exactly the contamination the composite key prevents.
  const snapshotKey = globalThis.WV2NNasIdentity.browserJobKey(patch.nasScope, patch.jobId);
  if (!snapshotKey) return false;
  return _wv2nasWithTransferSnapshotLock(async () => {
    const now = Date.now();
    const snapshots = await _wv2nasReadBrowserTransferSnapshots();
    const previous = snapshots[snapshotKey] && typeof snapshots[snapshotKey] === 'object'
      ? snapshots[snapshotKey]
      : {};
    // Completion is sticky. A throttled PROGRESS sendMessage can arrive after
    // DONE because progress delivery is intentionally fire-and-forget; it must
    // not replace the final counters or make the stored row live again.
    const patchIsTerminal = patch.terminal === true;
    const previousIsTerminal = previous.terminal === true;
    const incomingIsNewer = (Number(patch.ts) || 0) >= (Number(previous.ts) || 0);
    const merged = previousIsTerminal && !patchIsTerminal
      ? { ...previous }
      : {
          ...previous,
          ...patch,
          done: Math.max(Number(previous.done) || 0, Number(patch.done) || 0),
          total: Math.max(Number(previous.total) || 0, Number(patch.total) || 0),
          ts: Math.max(Number(previous.ts) || 0, Number(patch.ts) || 0),
          transferTimings: _wv2nasMergeTransferTimings(
            previous.transferTimings,
            patch.transferTimings,
            incomingIsNewer || patchIsTerminal,
          ),
        };
    const total = Number(merged.total) || 0;
    const done = Number(merged.done) || 0;
    merged.percent = total > 0 ? Math.min(100, (done / total) * 100) : 0;
    snapshots[snapshotKey] = merged;

    const kept = Object.entries(snapshots)
      .filter(([, snapshot]) => {
        const ts = Number(snapshot && snapshot.ts) || 0;
        return ts > 0 && now - ts <= _BROWSER_TRANSFER_SNAPSHOT_TTL_MS;
      })
      .sort((a, b) => (Number(b[1].ts) || 0) - (Number(a[1].ts) || 0))
      .slice(0, _BROWSER_TRANSFER_SNAPSHOT_MAX);
    return _wv2nasWriteBrowserTransferSnapshots(Object.fromEntries(kept));
  });
}

async function _wv2nasPersistBrowserJob(jobKey, data) {
  return _wv2nasWithPersistLock(async () => {
    const jobs = await _wv2nasReadPersistedBrowserJobs();
    jobs[jobKey] = { ...(jobs[jobKey] || {}), ...data };
    await _wv2nasWritePersistedBrowserJobs(jobs);
  });
}

async function _wv2nasPersistBrowserJobHeartbeat(jobKey, ts) {
  return _wv2nasWithPersistLock(async () => {
    const jobs = await _wv2nasReadPersistedBrowserJobs();
    if (!jobs[jobKey]) return false;
    jobs[jobKey] = {
      ...jobs[jobKey],
      lastHeartbeat: Number(ts) || Date.now(),
    };
    await _wv2nasWritePersistedBrowserJobs(jobs);
    return true;
  });
}

async function _wv2nasUnpersistBrowserJob(jobKey) {
  return _wv2nasWithPersistLock(async () => {
    const jobs = await _wv2nasReadPersistedBrowserJobs();
    if (jobs[jobKey]) {
      delete jobs[jobKey];
      await _wv2nasWritePersistedBrowserJobs(jobs);
    }
  });
}

async function _wv2nasPersistAbortRetry(jobKey, reason, { dnrCleaned = false } = {}) {
  const patch = {
    abortPending: true,
    abortReason: (reason || 'Browser-side job failed before finalize').slice(0, 500),
    abortRequestedAt: Date.now(),
    // The offscreen job is done; do not let a recent heartbeat make boot
    // recovery preserve this entry as alive instead of retrying abort.
    lastHeartbeat: 0,
  };
  if (dnrCleaned) {
    // DNR rules were already removed and the slot may be reused. Keeping
    // old rule ids would let a later abort retry remove a new job's rules.
    patch.ruleIds = [];
    patch.dnrSlot = null;
  }
  await _wv2nasPersistBrowserJob(jobKey, patch);
}

// Codex review #15: durable completion handler. Registered at SW
// boot (via the top-level chrome.runtime.onMessage at the bottom of
// this file), this handles BROWSER_JOB_DONE / BROWSER_JOB_FAILED
// messages for ANY persisted job — including ones whose
// per-runBrowserSideJob in-memory listener died with a previous SW
// instance. Without this, an offscreen completion that arrives after
// a SW restart was silently dropped, leaving DNR rules + slot
// reservations + persisted entries to leak indefinitely (until the
// 1h boot watchdog noticed).
//
// Coordination with the per-job in-memory listener: in the SW-alive
// case both fire. All cleanup operations are idempotent (DNR remove
// of already-removed IDs is a no-op; Set.delete of missing slot is
// a no-op; chrome.storage.local entry already missing is a no-op).
// Worst case: cleanup runs twice. Cheap.
async function _wv2nasHandleDurableCompletion(msg) {
  const jobId = msg && msg.payload && msg.payload.jobId;
  // A DONE from one NAS must not retire an identically numbered job on
  // another. Without the scope, either message ends both waiters.
  const jobKey = globalThis.WV2NNasIdentity.browserJobKey(
    msg && msg.payload && msg.payload.nasScope, jobId);
  if (!jobKey) return;
  if (!jobId) return;
  // Capture final counters before cleanup removes the durable job entry. This
  // also preserves a failed transfer's partial CDN/NAS timings for the next
  // sidepanel render.
  await _wv2nasPersistBrowserTransferSnapshot(msg);
  // Codex review #19a: block until the SW-boot recovery finishes
  // populating `_wv2nasActiveBrowserJobs` so the offscreen-close
  // decision below sees ALL alive jobs, not just the one we're
  // completing now. Without this, a second concurrent job that's
  // still mid-download can be silently torn down because its
  // recovery hasn't run yet.
  await _wv2nasInitRecovery();
  const jobs = await _wv2nasReadPersistedBrowserJobs();
  const data = jobs[jobKey];
  if (!data) {
    // In-memory listener already cleaned up (normal path) — nothing
    // to do. Or the job_id is bogus; either way safe to ignore.
    return;
  }

  let dnrCleanupOk = true;
  if (Array.isArray(data.ruleIds) && data.ruleIds.length > 0) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: data.ruleIds,
      });
    } catch (e) {
      dnrCleanupOk = false;
      console.warn(`[wv2nas] durable DNR cleanup for ${jobId} failed:`, e);
    }
  }

  if (typeof data.dnrSlot === 'number' && dnrCleanupOk) {
    _wv2nasUsedDnrSlots.delete(data.dnrSlot);
  }
  _wv2nasActiveBrowserJobs.delete(jobKey);

  if (_wv2nasActiveBrowserJobs.size === 0) {
    await _closeOffscreenDocument();
  }

  // For FAILED with no finalize attempt, tell the server to clean
  // staging. (For DONE, server already received finalize and cleanup
  // happens worker-side; for FAILED-after-finalize-attempt, the
  // server may have committed already — Codex #4.)
  const userCancelled = !!(msg.payload && msg.payload.userCancelled);
  const needsAbort = msg.type === 'BROWSER_JOB_FAILED'
    && !msg.payload.finalizeAttempted
    && !userCancelled
    && data.nasEndpoint && data.apiKey;
  if (needsAbort) {
    const reason = msg.payload.error || 'Durable handler abort';
    await _wv2nasPersistAbortRetry(jobKey, reason, { dnrCleaned: dnrCleanupOk });
    const abortOk = await _wv2nasAbortBrowserJob(
      data.nasEndpoint, data.apiKey, jobId, reason,
    );
    if (abortOk) {
      await _wv2nasUnpersistBrowserJob(jobKey);
    }
  } else {
    await _wv2nasUnpersistBrowserJob(jobKey);
  }
}


// Codex review #19a: gate durable completion handling on recovery
// finishing first.
//
// At SW boot, two things race:
//   1. _wv2nasRecoverStaleBrowserJobs walks chrome.storage.local and
//      repopulates the in-memory `_wv2nasActiveBrowserJobs` map with
//      survivor jobs (so the offscreen-close decision can see them).
//   2. The runtime.onMessage listener immediately starts handling
//      BROWSER_JOB_DONE / BROWSER_JOB_FAILED via the durable handler.
//
// If a completion message lands BEFORE recovery has populated the
// map, the durable handler sees `_wv2nasActiveBrowserJobs.size === 0`
// and closes the offscreen document — even though OTHER recovered
// jobs are about to be added to the map and are still actively
// downloading via the same offscreen. The torn-down jobs then get
// reaped by the watchdog hours later.
//
// Fix: capture the recovery promise once at SW boot and have the
// durable handler `await` it before reading the map. The promise's
// catch() converts errors to resolutions so a failed recovery
// doesn't deadlock subsequent completions.
let _wv2nasRecoveryComplete = null;

function _wv2nasInitRecovery() {
  if (_wv2nasRecoveryComplete === null) {
    _wv2nasRecoveryComplete = _wv2nasRecoverStaleBrowserJobs().catch((e) => {
      console.warn('[wv2nas] stale browser-job recovery at SW boot failed:', e);
    });
  }
  return _wv2nasRecoveryComplete;
}


// Top-level call (runs on every SW boot, including cold-starts after
// MV3 eviction). Reads persisted jobs, recovers anything stranded.
async function _wv2nasRecoverStaleBrowserJobs() {
  const jobs = await _wv2nasReadPersistedBrowserJobs();
  const now = Date.now();
  // Codex adversarial-review: track stale job ids and delete per-job
  // through the serialized unpersist path. The previous version wrote
  // a `survivors` map back wholesale, which raced with concurrent
  // heartbeat/persist calls (possible during boot if a queued
  // BROWSER_JOB_DONE/FAILED message wakes the SW alongside this
  // sweep) and dropped their entries.
  // Composite keys, since that is what the store is keyed by.
  const staleJobKeys = [];
  let recovered = 0;

  for (const [jobKey, data] of Object.entries(jobs)) {
    // The store is keyed by NAS + id; the NAS API is addressed by id alone.
    const jobId = String(data.jobId || '');
    const startedAt = Number(data.startedAt) || 0;
    const lastHeartbeat = Number(data.lastHeartbeat) || 0;
    const now2 = now;  // local alias for clarity below

    // Codex review #16: prefer heartbeat-based liveness when available.
    // A job that's actively heartbeating is alive regardless of how
    // old startedAt is. Without this, legitimate slow downloads
    // (multi-hour 4K movies) get reaped after 1h while still uploading.
    const abortPending = data.abortPending === true;
    let isAlive;
    if (abortPending) {
      isAlive = false;
    } else if (lastHeartbeat > 0) {
      isAlive = (now2 - lastHeartbeat) < _BROWSER_JOB_HEARTBEAT_TIMEOUT_MS;
    } else {
      // No heartbeat yet — either pre-fix legacy entry or offscreen
      // died before sending one. Fall back to startedAt age.
      isAlive = (now2 - startedAt) < _BROWSER_JOB_STALE_MS;
    }
    const age = now - startedAt;

    if (isAlive) {
      // Recent job — could still be in-flight on offscreen. Leave it
      // for the in-memory listener (or a later boot) to handle.
      // Note: if SW restart happened, the in-memory listener is gone;
      // the next boot's stale-recovery sweep catches it eventually.
      // Codex review #14: SW restart leaves _wv2nasUsedDnrSlots empty.
      // If we don't re-reserve the survivor's slot, a brand-new job
      // can allocate the SAME slot — its updateSessionRules call would
      // overwrite the in-flight survivor's DNR rules, breaking the
      // running download. Restore the reservation so allocation
      // skips this slot. Same with the active-jobs map for offscreen
      // ref-counting.
      if (typeof data.dnrSlot === 'number') {
        _wv2nasUsedDnrSlots.add(data.dnrSlot);
      }
      _wv2nasActiveBrowserJobs.set(jobKey, {
        dnrSlot: data.dnrSlot,
        ruleIds: Array.isArray(data.ruleIds) ? data.ruleIds : [],
      });
      continue;
    }

    recovered += 1;
    console.warn(
      `[wv2nas] recovering stale browser job ${jobId} (age ${Math.round(age / 60000)}min)`
    );

    // Remove DNR rules (idempotent — stale IDs are silently skipped).
    let dnrCleanupOk = true;
    if (Array.isArray(data.ruleIds) && data.ruleIds.length > 0) {
      try {
        await chrome.declarativeNetRequest.updateSessionRules({
          removeRuleIds: data.ruleIds,
        });
      } catch (e) {
        dnrCleanupOk = false;
        console.warn(`[wv2nas] DNR cleanup for stale ${jobId} failed:`, e);
      }
    }

    // Abort the server-side job + wipe staging.
    let abortOk = true;
    if (data.nasEndpoint && data.apiKey) {
      abortOk = await _wv2nasAbortBrowserJob(
        data.nasEndpoint, data.apiKey, jobId,
        data.abortReason || 'Stale browser job recovered at SW boot',
      );
    }

    // Release the slot so the next boot doesn't see it as taken.
    if (typeof data.dnrSlot === 'number' && dnrCleanupOk) {
      _wv2nasUsedDnrSlots.delete(data.dnrSlot);
    }
    if (abortOk) {
      staleJobKeys.push(jobKey);
    } else {
      await _wv2nasPersistAbortRetry(
        jobKey,
        data.abortReason || 'Stale browser job recovered at SW boot',
        { dnrCleaned: dnrCleanupOk },
      );
    }
  }

  // Per-job deletion through the mutex — survivors and any concurrently
  // added entries (e.g. a heartbeat that arrived during the sweep)
  // are preserved. Each unpersist re-reads the latest state under the
  // lock, so we never accidentally resurrect an entry that was being
  // added concurrently.
  for (const staleKey of staleJobKeys) {
    await _wv2nasUnpersistBrowserJob(staleKey);
  }
  if (recovered > 0) {
    console.warn(`[wv2nas] recovered ${recovered} stale browser job(s) at SW boot`);
  }
}

// Best-effort abort helper. Tells the NAS to mark the job failed +
// wipe its staging dir (Codex review #3). Returns true only when the
// caller can safely forget its persisted abort-retry state.
async function _wv2nasAbortBrowserJob(nasEndpoint, apiKey, jobId, reason) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), _BROWSER_JOB_ABORT_TIMEOUT_MS);
  try {
    const resp = await fetch(`${nasEndpoint}/api/jobs/${encodeURIComponent(jobId)}/abort`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ reason: (reason || '').slice(0, 500) }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      console.warn(`[wv2nas] abort ${jobId} returned ${resp.status}`);
      return resp.status === 404;
    }
    return true;
  } catch (e) {
    console.warn(`[wv2nas] abort ${jobId} request failed:`, e);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function runBrowserSideJob({ nasEndpoint, apiKey, requestBody, title, pageUrl, formatHint, trustedCdnSuffixes, requireManifestValidation = false, playlistText = null }) {
  // Codex adversarial-review: SW cold-start kicks off
  // `_wv2nasInitRecovery()` which re-reserves DNR slots for surviving
  // offscreen jobs (and re-populates `_wv2nasUsedDnrSlots`). That
  // recovery is async — if a new browser-side download fires before
  // it finishes, `_wv2nasAllocateDnrSlot()` reads an empty
  // `_wv2nasUsedDnrSlots` and reuses a slot that the survivor still
  // owns. The subsequent `updateSessionRules` call then removes /
  // overwrites the survivor's DNR rules and the in-flight download
  // breaks. Waiting for recovery is cheap (single boot pass) and
  // closes the race deterministically.
  await _wv2nasInitRecovery();

  // Codex review #8: header context for both DNR phases is computed
  // up-front so the manifest fetch can also benefit from the player's
  // captured Referer/Origin/UA. Without this, sites that gate the
  // manifest itself on header checks return 403 to the browser fetch,
  // and we fall back to URL-only init where NAS also can't reach the
  // protected URL — defeating browser-side mode for a core target case.
  const referer = requestBody.referer || pageUrl;
  let originValue = null;
  try { originValue = referer ? new URL(referer).origin : null; } catch (_) {}
  const userAgent = (requestBody.headers && (requestBody.headers['User-Agent'] || requestBody.headers['user-agent'])) || null;

  // Allocate a per-job DNR slot UP-FRONT (before init, before manifest
  // fetch) so we can install header-spoof rules that cover the manifest
  // URL itself. The same slot is reused for the post-init segment+key
  // rules, so there's no double-allocation cost.
  const dnrSlot = _wv2nasAllocateDnrSlot();
  const idBase = _BROWSER_DNR_BASE_ID + dnrSlot * _BROWSER_DNR_PER_JOB_RANGE;

  let ruleIds = [];
  let jobId = null;
  // Codex review #3: track whether the happy path completed. Anything
  // less means the server has a half-staged job + partial files, which
  // the abort endpoint cleans up.
  let completionSucceeded = false;
  let abortReason = null;
  // Codex review #4: track whether finalize was attempted. After the
  // finalize POST leaves the wire, the server may have committed the
  // queue push regardless of what the client sees; calling abort then
  // would destroy a queued job's staged segments. Only safe to abort
  // when both completion failed AND finalize was never attempted.
  let finalizeAttempted = false;
  let userCancelled = false;
  const directDash = requestBody && requestBody.direct_dash;

  try {
    // Codex adversarial-review (high): determine whether the master
    // URL is same-site with the page that surfaced it. We use this
    // both to gate the browser-side manifest fetch (handled inside
    // _wv2nasFetchManifestInBrowser) and to scope phase-1 DNR rules.
    // Without explicit `trustedSegmentUrls`, _wv2nasBuildDnrRules
    // defaults to all-trusted and emits CORS-relax rules — which
    // would let the extension read a cross-origin response (e.g.
    // an internal split-horizon host) cross-origin and post it as
    // manifest_text to the NAS. Pass an explicit empty trusted set
    // for untrusted hosts so neither header-spoof nor CORS-relax
    // emits.
    const masterTrustAnchor = pageUrl || (requestBody && requestBody.source_page) || null;
    // Inline playlists have no manifest fetch. Validate the frame and
    // every destination against the real top-level tab before NAS init.
    if (playlistText) {
      const origins = new Set([masterTrustAnchor, referer]);
      for (const [line] of playlistText.matchAll(/[^\r\n]+/g)) {
        const ref = line.trim();
        if (ref && !ref.startsWith('#')) origins.add(new URL(ref).origin);
      }
      for (const origin of origins) {
        const check = _wv2nasIsManifestUrlSafeForBrowser(origin, masterTrustAnchor, trustedCdnSuffixes);
        if (!check.safe) throw new Error('Browser playlist refused: ' + check.reason);
      }
    }
    const phase1Urls = playlistText ? [] : directDash
      ? [directDash.video && directDash.video.url, directDash.audio && directDash.audio.url].filter(Boolean)
      : [requestBody.url];
    const trustedPhase1Urls = [];
    for (const phase1Url of phase1Urls) {
      const safety = _wv2nasIsManifestUrlSafeForBrowser(
        phase1Url,
        masterTrustAnchor,
        trustedCdnSuffixes,
      );
      if (!safety.safe) {
        const refusalKind = directDash ? 'media URL' : 'manifest fetch';
        throw new Error(`Browser-side ${refusalKind} refused: ${safety.reason}`);
      }
      trustedPhase1Urls.push(phase1Url);
    }

    // === Phase 1 DNR: cover the manifest URL ===
    // Codex review #8: install header-spoof rules for the manifest URL
    // BEFORE _wv2nasFetchManifestInBrowser runs. Sites that 403 on a
    // bare fetch will see Referer/Origin/UA matching what the player
    // sent and serve the manifest the same way.
    const phase1Rules = _wv2nasBuildDnrRules({
      segmentUrls: phase1Urls,
      // Codex adversarial-review: explicit trusted set — empty when
      // the master URL isn't same-site with the page so CORS-relax
      // doesn't fire on an unvalidated host.
      trustedSegmentUrls: trustedPhase1Urls,
      referer, origin: originValue, userAgent, idBase,
      initiatorDomain: chrome.runtime.id,
    });
    if (phase1Rules.length > 0) {
      const phase1Ids = phase1Rules.map((r) => r.id);
      await _wv2nasUpdateSessionRules({
        removeRuleIds: phase1Ids,
        addRules: phase1Rules,
      });
      ruleIds = phase1Ids;
    }

    // Now fetch the manifest (or probe the paired complete fMP4 tracks) with
    // DNR rules active.
    // Codex review: pass the dnrContext so the helper can (1) extend
    // DNR coverage to the variant URL when an HLS master resolves to
    // a variant on a different directory/origin, and (2) ride captured
    // auth headers (Authorization / X-* tokens) along with the fetch.
    // Without (1), variant fetches lack spoofed Referer/Origin/UA and
    // 403. Without (2), header-token-gated manifests 401 before init.
    const browserFetched = playlistText
      ? { manifest_text: playlistText, base_url: pageUrl }
      : directDash ? null : await _wv2nasFetchManifestInBrowser(
      requestBody.url,
      {
        referer,
        origin: originValue,
        userAgent,
        idBase,
        ruleIds,
        headers: requestBody.headers,
        // Codex adversarial-review: anchor for the same-site safety
        // check inside _wv2nasIsManifestUrlSafeForBrowser. The
        // master URL must be same-site with the page that surfaced
        // it, otherwise we fall through to NAS-side planning where
        // _safe_fetch's resolve+public-IP guard runs.
        pageUrl: pageUrl || requestBody.source_page || null,
        // User-allowlisted cross-site CDN suffixes (option E). When
        // the master URL host matches one, the same-site gate is
        // bypassed for THIS URL only.
        trustedCdnSuffixes,
      },
    );
    if (browserFetched && browserFetched.safetyRejected) {
      throw new Error(
        `Browser-side manifest fetch refused: ${browserFetched.reason || 'unsafe URL'}`
      );
    }
    if (requireManifestValidation) {
      const text = browserFetched?.manifest_text || '';
      const usableHls = text.trimStart().startsWith('#EXTM3U')
        && /(?:^|\n)#(?:EXTINF:|EXT-X-PART:)/.test(text);
      const usableDash = _wv2nasGlobalRoot.WV2NHlsPlayback.isDashManifest(text);
      if (!browserFetched || (!usableHls && !usableDash)) {
        throw new Error('The selected playlist could not be validated in this browser session. Reload the video page and retry, or select another stream.');
      }
    }
    const initPayload = {
      title: requestBody.title,
      referer: requestBody.referer,
      headers: requestBody.headers,
      source_page: requestBody.source_page,
      output_subdir: requestBody.output_subdir,
      container_hint: formatHint,
    };
    if (directDash) {
      initPayload.direct_dash = await _wv2nasPrepareDirectDashPayload(
        directDash,
        requestBody.headers,
      );
    } else if (browserFetched) {
      initPayload.manifest_text = browserFetched.manifest_text;
      initPayload.base_url = browserFetched.base_url;
      // base_url already pinpoints the variant; don't also send url to
      // avoid the server running a redundant fetch path.
    } else {
      initPayload.url = requestBody.url;
    }

    const initResp = await fetch(`${nasEndpoint}/api/jobs/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(initPayload),
    });
    if (!initResp.ok) {
      const errJson = await initResp.json().catch(() => ({}));
      const detail = formatApiErrorDetail(errJson, initResp.status);
      const initErr = new Error(`Init failed: ${detail}`);
      if (
        directDash
        && initResp.status === 422
        && /Either url or manifest_text(?:, or direct_dash)? is required/i.test(detail)
      ) {
        initErr.directDashUnsupported = true;
      }
      // Codex adversarial-review (high): only 404 is a clear
      // compatibility issue (the /api/jobs/init endpoint doesn't
      // exist on a legacy NAS that hasn't been upgraded to v2.5).
      //
      // Other 4xx — especially 422 — are SAFETY rejections that
      // MUST fail closed:
      //   * 422: HTTPS-required gate, non-public host (localhost /
      //     RFC 1918 / metadata IP). Falling back to /api/download
      //     would let the NAS worker fetch the rejected URL
      //     server-side. /api/download only enforces
      //     `_enforce_ssrf_guard` when SSRF_GUARD env is set
      //     (default off in shipped configs), so the fallback
      //     re-opens the exact intranet/metadata access this gate
      //     was designed to block.
      //   * 401/403: bad API key — NAS-direct uses the same key,
      //     fallback achieves nothing.
      //   * 400: malformed payload — fallback won't fix a client bug.
      //   * 429: rate limit — same NAS, same limit.
      // Keeping these terminal preserves the fail-closed boundary;
      // users running legitimate HTTP-only streams can disable the
      // browser-side mode option to use NAS-direct explicitly.
      if (initResp.status === 404) {
        initErr.fallbackable = true;
      }
      throw initErr;
    }
    const initJson = await initResp.json();
    jobId = initJson.job_id;
    const plan = initJson.plan;
    // The page is not a signing authority for an in-memory playlist.
    if (!playlistText) _wv2nasRefreshSignedPlanUrls(
      plan,
      [
        requestBody.url,
        directDash && directDash.video && directDash.video.url,
        directDash && directDash.audio && directDash.audio.url,
        browserFetched && browserFetched.base_url,
        plan && plan.source_url,
        plan && plan.selected_variant_url,
      ].filter(Boolean),
    );

    // Register active job BEFORE further side effects so the offscreen
    // ref-count guard sees this job in the map.
    const jobKey = globalThis.WV2NNasIdentity.browserJobKey(nasEndpoint, jobId);
    _wv2nasActiveBrowserJobs.set(jobKey, { dnrSlot, ruleIds });

    // Codex review #12: persist to chrome.storage.local so a SW
    // restart (MV3 evicts SWs aggressively) doesn't strand DNR rules
    // and server-side staging. The boot-time watchdog
    // _wv2nasRecoverStaleBrowserJobs walks this storage on every SW
    // init and aborts/cleans any job older than _BROWSER_JOB_STALE_MS.
    await _wv2nasPersistBrowserJob(jobKey, {
      jobId: String(jobId), nasScope: nasEndpoint,
      ruleIds, dnrSlot, startedAt: Date.now(),
      nasEndpoint, apiKey,
    });

    // === Phase 2 DNR: replace with full segment + key URI coverage ===
    // We've already used the slot for manifest rules; replace those
    // with the segment / init / AES-key URIs from the plan. Same slot
    // and same idBase, so updateSessionRules(removeRuleIds: ALL old IDs
    // + new IDs) cleans up phase 1 in one round trip.
    //
    // Codex review #10: filter URLs by trust to feed the new
    // trustedSegmentUrls parameter. CORS-relax only applies to URLs
    // sharing the manifest's trusted host boundary, or to hosts covered
    // by the user's explicit Trusted cross-site CDN suffixes. Foreign
    // origins get no DNR rule, so they don't receive captured Referer/
    // Origin/UA and their responses stay unreadable to the extension.
    const segmentUrls = _wv2nasPlanSegmentUrls(plan);
    if (playlistText) {
      for (const segment of segmentUrls) {
        const check = _wv2nasIsManifestUrlSafeForBrowser(segment, masterTrustAnchor, trustedCdnSuffixes);
        if (!check.safe) throw new Error('Browser segment refused: ' + check.reason);
      }
    }
    const trustedBaseForDnr = plan.selected_variant_url || plan.source_url || requestBody.url;
    const trustedSegmentUrls = segmentUrls.filter(
      (u) => _wv2nasIsTrustedSegmentDnrUrl(u, trustedBaseForDnr, trustedCdnSuffixes)
    );
    const rules = _wv2nasBuildDnrRules({
      segmentUrls,
      trustedSegmentUrls,
      referer, origin: originValue, userAgent, idBase,
      initiatorDomain: chrome.runtime.id,
    });
    const newIds = rules.map((r) => r.id);
    if (rules.length > 0) {
      // removeRuleIds must include both the OLD phase 1 IDs (from
      // ruleIds) and the new IDs we're about to add — DNR semantics
      // for updateSessionRules first applies removes then adds, so
      // including new IDs in removes is a defensive idempotent action.
      const idsToRemove = Array.from(new Set([...ruleIds, ...newIds]));
      // Persist the cleanup superset BEFORE the DNR mutation. If the
      // MV3 service worker is killed after updateSessionRules succeeds
      // but before the post-update persist, the boot watchdog still has
      // every rule ID it must remove.
      await _wv2nasPersistBrowserJob(jobKey, { ruleIds: idsToRemove });
      await _wv2nasUpdateSessionRules({
        removeRuleIds: idsToRemove,
        addRules: rules,
      });
    } else if (ruleIds.length > 0) {
      // No phase 2 rules but we have phase 1 rules from earlier;
      // remove them — manifest-only fetch is done.
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: ruleIds,
      });
    }
    ruleIds = newIds;
    _wv2nasActiveBrowserJobs.get(jobKey).ruleIds = ruleIds;
    // Codex review #12: keep persisted ruleIds in sync so the boot
    // watchdog removes the LATEST rule set (not the phase-1 stub).
    await _wv2nasPersistBrowserJob(jobKey, { ruleIds });

    // 3) Ensure offscreen exists. Idempotent — reuses existing doc when
    // another concurrent job already opened it.
    await _ensureOffscreenDocument();

    const completion = new Promise((resolve, reject) => {
      function onMessage(msg) {
        if (!msg || msg.target !== 'service-worker') return;
        // Match on NAS + id. With a bare id, one NAS's DONE resolved both
        // waiters when two NAS were restored from the same database backup —
        // the other job then tore down its own DNR rules, active entry and
        // persisted state, and could close the shared offscreen document out
        // from under a transfer that was still running.
        if (!msg.payload) return;
        const eventKey = globalThis.WV2NNasIdentity.browserJobKey(
          msg.payload.nasScope, msg.payload.jobId);
        if (eventKey !== jobKey) return;
        if (msg.type === 'BROWSER_JOB_DONE') {
          chrome.runtime.onMessage.removeListener(onMessage);
          resolve(msg.payload.summary || {});
        } else if (msg.type === 'BROWSER_JOB_FAILED') {
          chrome.runtime.onMessage.removeListener(onMessage);
          // Codex review #4: surface finalizeAttempted so the abort
          // decision in the catch block can skip cleanup whenever the
          // failure happened at-or-after the finalize commit boundary.
          const e = new Error(msg.payload.error || 'browser job failed');
          e.finalizeAttempted = !!msg.payload.finalizeAttempted;
          e.userCancelled = !!msg.payload.userCancelled;
          reject(e);
        }
      }
      chrome.runtime.onMessage.addListener(onMessage);
    });

    // Strip headers fetch() refuses to set before handing captured
    // auth/custom headers to the offscreen document. DNR owns
    // Referer/Origin/UA spoofing; credentials:'include' owns Cookie.
    const requestHeaders = _wv2nasFilterFetchHeaders(requestBody.headers || {});

    // Codex adversarial-review (high): offscreen.js's listener replies
    // {ok: true} synchronously on accept (and {ok: false, error: ...}
    // for "job already running"). If sendMessage throws ("Could not
    // establish connection") OR returns a non-ack response, the
    // offscreen runtime is broken — surface as a job error rather than
    // silently waiting forever on `completion`. The READY handshake
    // above SHOULD have prevented the connection-loss case; this is
    // belt-and-braces.
    const ack = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'START_BROWSER_JOB',
      payload: {
        jobId,
        // Job ids are unique per NAS, not globally — see nasIdentity.js. The
        // uploader keys its job table and every message it sends by NAS + id,
        // so it has to be told which NAS this one is for.
        nasScope: nasEndpoint,
        nasEndpoint,
        apiKey,
        plan,
        requestHeaders,
      },
    });
    if (!ack || ack.ok !== true) {
      const reason = (ack && ack.error) || 'no ack from offscreen';
      throw new Error(`offscreen rejected START_BROWSER_JOB: ${reason}`);
    }

    const summary = await completion;
    completionSucceeded = true;
    if (userSettings.showNotifications) {
      showNotification(
        'Browser-side download complete',
        `"${title}" — ${summary.totalSegments || '?'} segments staged. Worker is muxing.`
      );
    }
    storeJob({ id: jobId, url: requestBody.url, title, status: 'processing', progress: 50, mode: 'browser' });
  } catch (err) {
    abortReason = String(err && err.message || err);
    // err.finalizeAttempted is set by segmentDownloader.runJob and
    // propagated through offscreen → BROWSER_JOB_FAILED message →
    // completion promise reject.
    finalizeAttempted = !!(err && err.finalizeAttempted);
    userCancelled = !!(err && err.userCancelled);
    throw err;
  } finally {
    // Cleanup order: remove this job's rules → release slot → unregister
    // job → close offscreen ONLY IF this was the last active job.
    //
    // Codex review #8: jobId may be null (init failed before /jobs/init
    // returned a job_id, or _wv2nasFetchManifestInBrowser failed). The
    // DNR slot was allocated up-front so it always needs releasing;
    // ruleIds may have phase-1 (manifest URL) rules even without jobId.
    let dnrCleanupOk = true;
    if (ruleIds.length > 0) {
      try {
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds });
      } catch (e) {
        dnrCleanupOk = false;
        console.warn('[wv2nas] DNR cleanup failed:', e);
      }
    }
    if (dnrCleanupOk) {
      _wv2nasReleaseDnrSlot(dnrSlot);
    }
    // nasEndpoint is the NAS this listener's job belongs to, so the key it
    // built at start time is reproducible here.
    const jobKey = jobId
      ? globalThis.WV2NNasIdentity.browserJobKey(nasEndpoint, jobId)
      : null;
    if (jobKey) {
      _wv2nasActiveBrowserJobs.delete(jobKey);
    }
    if (_wv2nasActiveBrowserJobs.size === 0) {
      // Last active job — safe to free the offscreen document. If another
      // job arrived between our delete() and this check (not possible from
      // the SW's single-threaded message loop, but being explicit), the
      // ref-count check still holds because that job would have called
      // _ensureOffscreenDocument by now.
      await _closeOffscreenDocument();
    }
    // Codex review #3+#4+#8: tell the server to mark the job failed and
    // wipe its staging dir ONLY when:
    //   1. We have a jobId (init succeeded — server has staging),
    //   2. Completion did not succeed,
    //   3. Finalize was never attempted (post-finalize failures may
    //      have already committed server-side; abort would destroy
    //      a queued job's staged segments),
    //   4. The failure was not produced by an accepted user cancel
    //      (DELETE owns that state transition and staging cleanup).
    if (jobKey && !completionSucceeded && !finalizeAttempted && !userCancelled) {
      await _wv2nasPersistAbortRetry(jobKey, abortReason, { dnrCleaned: dnrCleanupOk });
      const abortOk = await _wv2nasAbortBrowserJob(nasEndpoint, apiKey, jobId, abortReason);
      if (abortOk) {
        await _wv2nasUnpersistBrowserJob(jobKey);
      }
    } else if (jobKey) {
      // Codex review #12: remove from chrome.storage so the boot
      // watchdog doesn't double-clean a job that already finished
      // normally. unpersist is idempotent (no-op if entry missing).
      await _wv2nasUnpersistBrowserJob(jobKey);
    }
  }
}

console.log('WebVideo2NAS background service worker loaded');

// Codex review #12: run the stale-job watchdog at SW boot so MV3
// evictions don't permanently strand server staging + DNR rules.
// Codex review #19a: kicks off the shared recovery promise that the
// durable completion handler awaits, so a DONE/FAILED message at boot
// can't tear down the offscreen document before recovery has
// repopulated _wv2nasActiveBrowserJobs.
_wv2nasInitRecovery();

// Codex review #15: durable completion listener. Registered at
// top-level so it survives SW restarts and handles
// BROWSER_JOB_DONE/FAILED for jobs whose per-call in-memory listener
// is gone. Coexists with the per-job listener registered inside
// runBrowserSideJob — all cleanup ops are idempotent so double-fire
// in the SW-alive case is safe.
chrome.runtime.onMessage.addListener((msg, _sender, _sendResponse) => {
  if (!msg || msg.target !== 'service-worker') return false;
  if (msg.type === 'BROWSER_JOB_DONE' || msg.type === 'BROWSER_JOB_FAILED') {
    _wv2nasHandleDurableCompletion(msg)
      .then(() => _sendResponse({ ok: true }))
      .catch((e) => {
        console.warn('[wv2nas] durable completion handler failed:', e);
        _sendResponse({ ok: false, error: String(e && e.message || e) });
      });
    // Keep the MV3 message event alive until the session snapshot and durable
    // cleanup finish. offscreen.js awaits this acknowledgement before it
    // considers completion delivered.
    return true;
  } else if (msg.type === 'BROWSER_JOB_HEARTBEAT') {
    // Codex review #16: persist the heartbeat so the next SW-boot
    // watchdog can use it as liveness signal. Fire-and-forget — a
    // missed heartbeat write isn't fatal (next one will land).
    const jobId = msg.payload && msg.payload.jobId;
    // Heartbeats refresh one NAS's record, never the other's identically
    // numbered one.
    const jobKey = globalThis.WV2NNasIdentity.browserJobKey(
      msg.payload && msg.payload.nasScope, jobId);
    if (jobKey) {
      // Only refresh known persisted jobs. A DONE/FAILED cleanup can race
      // with a queued heartbeat from the offscreen document; recreating the
      // deleted entry would make the next SW boot recover a phantom job.
      _wv2nasPersistBrowserJobHeartbeat(
        jobKey,
        msg.payload && msg.payload.ts,
      ).catch(() => {});
    }
  } else if (msg.type === 'BROWSER_JOB_PROGRESS') {
    // Forward offscreen's per-segment progress to other extension
    // contexts (sidepanel listens for `action: 'browserJobProgress'`).
    // The NAS API doesn't track upload progress for browser-side jobs
    // — the extension owns this counter, so the SW just relays it.
    // Fire-and-forget; lastError swallows "no receiver" when no
    // sidepanel/options page is open.
    const p = msg.payload || {};
    if (p.jobId) {
      _wv2nasPersistBrowserTransferSnapshot(msg).catch(() => {});
      chrome.runtime.sendMessage({
        action: 'browserJobProgress',
        jobId: p.jobId,
        nasScope: p.nasScope,
        done: p.done,
        total: p.total,
        concurrency: p.concurrency,
        transferTimings: p.transferTimings,
      }, () => { void chrome.runtime.lastError; });
    }
  } else if (msg.type === 'OFFSCREEN_READY') {
    // Codex adversarial-review (high): offscreen.js sends this once its
    // chrome.runtime.onMessage listener is registered. Resolves the
    // gate _ensureOffscreenDocument() awaits, so START_BROWSER_JOB is
    // never posted before the listener exists.
    _markOffscreenReady();
  }
  return false;
});
