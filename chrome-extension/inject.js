// Runs in the MAIN world (page context) to intercept fetch/XHR responses
// and detect HLS/DASH manifests by inspecting response content.
// This catches manifests served from arbitrary URLs without standard
// extensions or Content-Type headers (e.g. sites that disguise segments as .jpg).

(function() {
  'use strict';

  // Avoid double-injection
  if (window.__wv2nas_injected) return;
  window.__wv2nas_injected = true;

  function detectFormat(text) {
    if (!text || typeof text !== 'string') return null;
    var trimmed = text.trimStart();
    if (trimmed.startsWith('#EXTM3U')) return 'm3u8';
    if (trimmed.startsWith('<MPD') || (trimmed.startsWith('<?xml') && trimmed.includes('<MPD'))) return 'mpd';
    return null;
  }

  // Buffer detected manifests so content.js can read them even if it loads late
  if (!window.__wv2nas_manifests) window.__wv2nas_manifests = [];

  var HLS_CAPTURE_MAX_BYTES = 10 * 1024 * 1024;

  function bufferDetection(data) {
    var buf = window.__wv2nas_manifests;
    buf.push(data);
    var chars = buf.reduce(function(n, item) { return n + (item.manifestText || '').length; }, 0);
    // Strip expensive advisory bodies first; never lose a URL just because
    // another playlist is large. One JSON parse can emit 256 notifications.
    for (var i = 0; chars > HLS_CAPTURE_MAX_BYTES && i < buf.length; i++) {
      chars -= (buf[i].manifestText || '').length;
      delete buf[i].manifestText;
    }
    while (buf.length > 1024) buf.shift();
  }

  function notify(url, format, manifestText, requestedUrl) {
    var data = { type: 'WV2NAS_MANIFEST_DETECTED', url: url, format: format };
    if (format === 'm3u8' && typeof manifestText === 'string' && manifestText.length <= HLS_CAPTURE_MAX_BYTES) {
      data.manifestText = manifestText;
      try { data.requestedUrl = new URL(requestedUrl, window.location.href).href; }
      catch (_) { data.requestedUrl = requestedUrl; }
    }
    bufferDetection(data);
    try {
      window.postMessage(data, '*');
    } catch (_) {}
  }

  function notifyDirectDash(video, audio, duration) {
    var data = {
      type: 'WV2NAS_DIRECT_DASH_DETECTED',
      video: video,
      audio: audio,
      duration: duration
    };
    bufferDetection(data);
    try {
      window.postMessage(data, '*');
    } catch (_) {}
  }

  // Skip URLs that definitely can't be manifests.
  // We intentionally do NOT filter by Content-Type because some sites
  // disguise manifests as image/jpeg or other non-standard types.
  function shouldInspect(url) {
    if (!url || typeof url !== 'string') return false;
    if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('chrome')) return false;
    return true;
  }

  // Sniff the same response the player consumed. Capture bounded HLS bodies
  // so the background can match declared segments even across CDN paths.
  // Never fetch a playlist or a media resource on the page's behalf.
  async function inspectFetchManifest(response, requestedUrl) {
    var cloned = response.clone();
    if (!cloned.body || typeof cloned.body.getReader !== 'function') return;
    var reader = cloned.body.getReader();
    var chunks = [], total = 0, prefix = '', format = null;
    try {
      for (var reads = 0; reads < 100000; reads++) {
        var part = await reader.read();
        if (part.value) {
          if (prefix.length < 500) prefix += new TextDecoder().decode(part.value.slice(0, 500 - prefix.length));
          if (!format && (prefix.length >= 500 || part.done)) {
            format = detectFormat(prefix);
            if (!format) return;
            notify(response.url || requestedUrl, format);
            if (format !== 'm3u8') return;
          }
          total += part.value.byteLength;
          if (total > HLS_CAPTURE_MAX_BYTES) return;
          chunks.push(part.value);
        }
        if (part.done) {
          if (!format) {
            format = detectFormat(prefix);
            if (!format) return;
            notify(response.url || requestedUrl, format);
          }
          if (format === 'm3u8') {
            var all = new Uint8Array(total), offset = 0;
            for (var i = 0; i < chunks.length; i++) { all.set(chunks[i], offset); offset += chunks[i].byteLength; }
            notify(response.url || requestedUrl, format, new TextDecoder().decode(all), requestedUrl);
          }
          return;
        }
      }
    } finally {
      try { reader.cancel(); } catch (_) {}
      try { reader.releaseLock(); } catch (_) {}
    }
  }

  // Read a cloned JSON response without trusting Content-Length. HTTP/2 and
  // chunked responses often omit it, but clone().json() would buffer an
  // unbounded body. Stop as soon as the same 4 MiB deep-scan budget is
  // crossed, then parse with the page's original JSON.parse implementation.
  async function scanFetchJsonResponseBounded(response, maxBytes) {
    var cloned = response.clone();
    if (!cloned.body || typeof cloned.body.getReader !== 'function') return;
    var reader = cloned.body.getReader();
    var chunks = [];
    var total = 0;
    try {
      while (true) {
        var result = await reader.read();
        if (result.done) break;
        if (!result.value) continue;
        if (total + result.value.byteLength > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          return;
        }
        chunks.push(result.value);
        total += result.value.byteLength;
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    if (total === 0) return;
    var merged = new Uint8Array(total);
    var offset = 0;
    for (var i = 0; i < chunks.length; i++) {
      merged.set(chunks[i], offset);
      offset += chunks[i].byteLength;
    }
    var parsed = origJsonParse(new TextDecoder().decode(merged));
    scanParsedValueForDirectDash(parsed);
  }

  // When content.js signals it's ready, replay any buffered manifests
  window.addEventListener('message', function(event) {
    if (event.data && event.data.type === 'WV2NAS_CONTENT_READY') {
      var buf = window.__wv2nas_manifests || [];
      for (var i = 0; i < buf.length; i++) {
        try { window.postMessage(buf[i], '*'); } catch (_) {}
      }
    }
  });

  // --- Patch fetch ---
  var origFetch = window.fetch;
  window.fetch = function() {
    var args = arguments;
    var url = null;
    try {
      var input = args[0];
      url = (typeof input === 'string') ? input
        : (input && typeof input === 'object' && input.url) ? input.url
        : null;
    } catch (_) {}

    var promise = origFetch.apply(this, args);

    if (url) {
      promise.then(function(response) {
        try {
          if (!shouldInspect(url)) return;

          var cl = parseInt(response.headers.get('content-length') || '0', 10);

          var contentType = String(response.headers.get('content-type') || '').toLowerCase();
          if (contentType.indexOf('json') !== -1 && (!cl || cl <= SCAN_MAX_RAW_BYTES)) {
            scanFetchJsonResponseBounded(response, SCAN_MAX_RAW_BYTES)
              .catch(function() {});
          }

          inspectFetchManifest(response, url).catch(function() {});
        } catch (_) {}
      }).catch(function() {});
    }

    return promise;
  };

  // --- Patch XMLHttpRequest ---
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    this._wv2nas_url = url;
    return origOpen.apply(this, arguments);
  };

  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function() {
    var xhr = this;
    xhr.addEventListener('load', function() {
      try {
        var url = xhr._wv2nas_url;
        if (!url) return;
        if (!shouldInspect(url)) return;
        var text = null;
        if (xhr.responseType === '' || xhr.responseType === 'text') {
          text = (xhr.responseText || '').substring(0, HLS_CAPTURE_MAX_BYTES + 1);
        } else if (xhr.responseType === 'json' && xhr.response) {
          scanParsedValueForDirectDash(xhr.response);
        } else if (xhr.responseType === 'arraybuffer' && xhr.response) {
          try {
            var bytes = new Uint8Array(xhr.response);
            // Binary media responses are common. Sniff before decoding any body.
            var prefix = new TextDecoder().decode(bytes.subarray(0, 500));
            var binaryFormat = detectFormat(prefix);
            if (binaryFormat) {
              notify(xhr.responseURL || url, binaryFormat);
              if (binaryFormat === 'm3u8' && bytes.byteLength <= HLS_CAPTURE_MAX_BYTES) {
                text = new TextDecoder().decode(bytes);
              }
            }
          } catch (_) {}
        }
        if (text) {
          var fmt = detectFormat(text);
          if (fmt) {
            var finalUrl = xhr.responseURL || url;
            notify(finalUrl, fmt, text.length <= HLS_CAPTURE_MAX_BYTES ? text : undefined, url);
          }
        }
      } catch (_) {}
    });
    return origSend.apply(this, arguments);
  };

  // --- Patch JSON.parse (v2.3.18 deepsearch hook) ---
  // The fetch/XHR scans above only look at the first 500 bytes of a
  // response and only fire when the body STARTS with #EXTM3U or <MPD.
  // Many sites wrap the manifest URL inside a JSON API response, e.g.
  //   {"video": {"hls": "https://cdn.example.com/.../master.m3u8"}}
  // — those URLs never appear at byte 0 of the response, so they're
  // missed. We hook JSON.parse and walk every parsed object looking
  // for m3u8/mpd URLs in any string field. Worker / AES-key hooks are
  // intentionally NOT installed (Worker injection is fragile across
  // origins; AES keys are usually fetched via #EXT-X-KEY URI which
  // we already capture).
  var MEDIA_URL_RE = /https?:\/\/[^\s"'<>\\]+\.(m3u8|mpd)(\?[^\s"'<>\\]*)?/gi;
  // Variant for raw-source-text scans (oversized JSON fallback). JSON
  // encoders emit \/ for forward slashes and \uXXXX for many other
  // characters that commonly appear in signed URLs. The structural
  // regex rejects all backslashes, so this variant explicitly accepts
  // both forms at every position where a literal char would otherwise
  // anchor the match. Matches must be decoded before notify() — see
  // decodeJsonEscapesInUrl + scanRawTextForMediaUrls.
  //
  // Audit of literal positions (kept in lock-step with PREFILTER_MARKER_RE):
  //   - protocol separator `:`  → also accept \u003[aA]   (round 13)
  //   - slashes `//`             → also accept \u002[fF]   (round 10)
  //   - URL body chars           → accept any \uXXXX        (round 10)
  //   - extension dot `.`        → also accept \u002[eE]   (round 12)
  //   - query delimiter `?`      → also accept \u003[fF]   (round 13, Codex)
  //   - query body chars         → accept any \uXXXX        (round 10)
  // Extension chars (m3u8/mpd) and protocol letters (https) intentionally
  // stay literal — escaping alphanumerics is not a realistic encoder
  // behavior and tightening here would let the regex match arbitrary
  // hex sequences.
  var RAW_MEDIA_URL_RE = /https?(?::|\\u003[aA])(?:\\?\/|\\u002[fF]){2}(?:[^\s"'<>\\]|\\\/|\\u[0-9a-fA-F]{4})+(?:\.|\\u002[eE])(m3u8|mpd)(?:(?:\?|\\u003[fF])(?:[^\s"'<>\\]|\\\/|\\u[0-9a-fA-F]{4})*)?/gi;
  var SCAN_MAX_DEPTH = 10;
  // v2.4.1 (Codex adversarial review): bound the structural walk so a
  // pathological API payload (huge benign object) cannot dominate the
  // page's main thread. Numbers are conservative — small enough that even
  // worst-case scan completes in single-digit ms, large enough to cover
  // realistic playlist payloads (a few hundred qualities × a few fields).
  var SCAN_MAX_NODES = 5000;
  // Per-string scan budget. Large embedded blobs (player config, HTML
  // snippets, etc.) routinely run into the tens of KB and legitimately
  // contain manifest URLs, so we MUST scan them — but we window the scan
  // to STRING_SCAN_MAX_BYTES (regex.exec is single-pass O(n) so this only
  // matters for pathological multi-MB single strings) and cap matches per
  // string to avoid notify amplification.
  var STRING_SCAN_MAX_BYTES = 1 * 1024 * 1024;
  var STRING_SCAN_MAX_MATCHES = 8;
  var SCAN_MAX_RAW_BYTES = 4 * 1024 * 1024;
  // Above SCAN_MAX_RAW_BYTES we don't do a structural recursive walk
  // (that's the page-jank risk we want to avoid), but we DO run a single
  // bounded regex pass over the raw string up to RAW_REGEX_MAX_BYTES so
  // payloads that legitimately embed a manifest URL aren't silently
  // dropped (Codex adversarial review #2). Beyond RAW_REGEX_MAX_BYTES
  // we give up entirely — at that scale even a single regex pass is
  // user-visible work on the main thread.
  var RAW_REGEX_MAX_BYTES = 16 * 1024 * 1024;
  // Global cap on emitted notifications per JSON.parse call. Per-string
  // (8) × node-budget (5000) was a theoretical 40k notify ceiling — bound
  // it globally too. (Codex adversarial review #6.) Originally 32 — raised
  // to 256 in round 7 because real player bootstraps with multi-CDN and
  // multi-quality variants legitimately have ~50–100 unique URLs and the
  // playable master often comes after the alternates. 256 stays well
  // bounded for postMessage cost while covering realistic payloads;
  // truncation telemetry surfaces the rare cases where it isn't enough.
  var TOTAL_EMIT_BUDGET = 256;
  // CPU bound for the raw-text fallback loop. Counts ALL regex iterations
  // (including dedup hits where emit returns true without notifying), so
  // it should be much larger than TOTAL_EMIT_BUDGET — otherwise a payload
  // with many duplicate URLs would starve later unique URLs (Codex
  // adversarial review #9). Set to 10× the emit budget: gives ample
  // headroom for dedup-heavy payloads while still capping CPU well below
  // user-visible levels (regex.exec on 16MB is single-pass O(n) so even
  // 10000 invocations stay tens of ms at most).
  var RAW_REGEX_MAX_ITERATIONS = TOTAL_EMIT_BUDGET * 10;
  // Case-insensitive marker — must match MEDIA_URL_RE's /gi semantics so a
  // .M3U8 / .Mpd extension on the wire still triggers the structural scan.
  // Single-pass test, no per-call string allocation (raw text can be MBs).
  // Also accepts the JSON Unicode-escaped dot form `.` — some
  // serializers escape punctuation, and missing this prefilter case
  // silently drops the structural scan even though the parsed value would
  // contain a normal `.m3u8`. (Codex adversarial review #11.)
  var PREFILTER_MARKER_RE = /(?:\.|\\u002[eE])(?:m3u8|mpd|m4s)/i;

  // Stats counter — closure-local so the MAIN-world page cannot disable
  // the scan by pre-locking, freezing, or replacing the stats slot
  // (Codex adversarial review #5). Exposed for tests and live triage via
  // a read-only snapshot getter installed below; actual mutations always
  // target this private object.
  var _stats = {
    calls: 0,
    prefilter_skips: 0,
    raw_scans: 0,
    nodes_walked: 0,
    budget_aborts: 0,
    // truncated counts emit attempts dropped because the per-parse global
    // cap (TOTAL_EMIT_BUDGET) was already exhausted. Non-zero means at
    // least one URL was found by scanning but never forwarded — surface
    // this so triage doesn't silently miss "we capped early" cases.
    truncated: 0
  };
  // Best-effort exposure for triage. If the page already locked the slot
  // with a non-configurable descriptor, swallow the error — the scan
  // still works against _stats either way; we just lose telemetry.
  try {
    Object.defineProperty(window, '__wv2nas_scan_stats', {
      configurable: false,
      enumerable: false,
      get: function () {
        // Return a fresh shallow snapshot so the page can't mutate our
        // counters by writing through the returned object.
        return {
          calls: _stats.calls,
          prefilter_skips: _stats.prefilter_skips,
          raw_scans: _stats.raw_scans,
          nodes_walked: _stats.nodes_walked,
          budget_aborts: _stats.budget_aborts,
          truncated: _stats.truncated
        };
      }
    });
  } catch (_) {
    // Page locked the slot first — fine, scan continues without telemetry.
  }

  function rawTextHasMediaMarker(raw) {
    return PREFILTER_MARKER_RE.test(raw);
  }

  // Decode the subset of JSON string escapes that legitimately appear in
  // URLs: \/ → /, and \uXXXX → BMP char. Other JSON escapes (\\ \" \b
  // \f \n \r \t) don't appear in valid URLs and are deliberately left
  // alone (if seen, the URL is malformed anyway). Fast path returns the
  // input unchanged when there are no backslashes.
  function decodeJsonEscapesInUrl(s) {
    if (s.indexOf('\\') === -1) return s;
    return s
      .replace(/\\u([0-9a-fA-F]{4})/g, function (_match, hex) {
        return String.fromCharCode(parseInt(hex, 16));
      })
      .replace(/\\\//g, '/');
  }

  // Gated notify(): per-parse dedup + global emit budget. Returns false
  // when the global budget is exhausted so callers stop scanning. Dedup
  // is intentionally per-parse only — across parses the downstream layer
  // already handles duplicate URLs from fetch/XHR observers.
  // When the budget is exhausted, _stats.truncated is incremented so
  // triage can tell "we never forwarded this URL" apart from "we never
  // saw a URL".
  function emit(ctx, url, format) {
    if (ctx.emitted >= TOTAL_EMIT_BUDGET) {
      ctx.aborted = true;
      _stats.truncated++;
      return false;
    }
    if (ctx.seen[url]) return true;
    ctx.seen[url] = true;
    ctx.emitted++;
    notify(url, format);
    return true;
  }

  function firstTrackUrl(row) {
    if (!row || typeof row !== 'object') return null;
    var value = row.baseUrl || row.base_url || row.url;
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
    return value;
  }

  function boundedBackupUrls(row) {
    var raw = row && (row.backupUrl || row.backup_url || row.backupUrls || row.backup_urls);
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var i = 0; i < raw.length && out.length < 3; i++) {
      if (typeof raw[i] === 'string' && /^https?:\/\//i.test(raw[i])) out.push(raw[i]);
    }
    return out;
  }

  function finitePositive(value) {
    var n = Number(value);
    return isFinite(n) && n > 0 ? n : null;
  }

  function normalizeDirectDashTrack(row, kind) {
    var url = firstTrackUrl(row);
    if (!url) return null;
    var mime = String(row.mimeType || row.mime_type || row.mime || '').toLowerCase();
    var urlLooksFmp4 = /\.m4s(?:[?#]|$)/i.test(url);
    if (kind === 'video' && mime && mime.indexOf('video/') !== 0) return null;
    if (kind === 'audio' && mime && mime.indexOf('audio/') !== 0) return null;
    if (!urlLooksFmp4 && mime.indexOf(kind + '/') !== 0) return null;

    var width = finitePositive(row.width);
    var height = finitePositive(row.height);
    var bandwidth = finitePositive(row.bandwidth || row.bandWidth);
    var size = finitePositive(row.size || row.contentLength || row.content_length);
    var codecs = row.codecs == null ? null : String(row.codecs).substring(0, 200);
    return {
      url: url,
      backupUrls: boundedBackupUrls(row),
      mimeType: mime ? mime.substring(0, 200) : null,
      codecs: codecs,
      width: width,
      height: height,
      bandwidth: bandwidth,
      contentLength: size,
      representationId: row.id == null ? null : String(row.id).substring(0, 100)
    };
  }

  function directDashCodecScore(track) {
    var codecs = String(track && track.codecs || '').toLowerCase();
    if (/avc1|avc3|h264/.test(codecs)) return 40;
    if (/hev1|hvc1|h265/.test(codecs)) return 30;
    if (/av01/.test(codecs)) return 20;
    if (/vp0?9/.test(codecs)) return 10;
    return 0;
  }

  function chooseDirectDashAudio(rows) {
    var best = null;
    for (var i = 0; i < rows.length; i++) {
      var track = normalizeDirectDashTrack(rows[i], 'audio');
      if (!track) continue;
      var codec = String(track.codecs || '').toLowerCase();
      var score = (/mp4a|aac/.test(codec) ? 1000000000 : 0) + (track.bandwidth || 0);
      if (!best || score > best.score) best = { score: score, track: track };
    }
    return best && best.track;
  }

  function directDashUrlHost(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
  }

  function directDashHostTail(host) {
    var parts = String(host || '').split('.').filter(Boolean);
    return parts.length >= 2 ? parts.slice(-2).join('.') : host;
  }

  function directDashTrackWithPrimary(track, primaryUrl) {
    var sources = [track.url].concat(track.backupUrls || []);
    var backups = [];
    for (var i = 0; i < sources.length && backups.length < 3; i++) {
      if (sources[i] !== primaryUrl && backups.indexOf(sources[i]) === -1) backups.push(sources[i]);
    }
    var out = {};
    for (var key in track) {
      if (Object.prototype.hasOwnProperty.call(track, key)) out[key] = track[key];
    }
    out.url = primaryUrl;
    out.backupUrls = backups;
    return out;
  }

  function pairDirectDashTrackHosts(video, audio) {
    var videoSources = [video.url].concat(video.backupUrls || []);
    var audioSources = [audio.url].concat(audio.backupUrls || []);
    var best = null;
    for (var vi = 0; vi < videoSources.length; vi++) {
      var videoHost = directDashUrlHost(videoSources[vi]);
      if (!videoHost) continue;
      for (var ai = 0; ai < audioSources.length; ai++) {
        var audioHost = directDashUrlHost(audioSources[ai]);
        if (!audioHost) continue;
        var sameHost = videoHost === audioHost;
        var sameTail = directDashHostTail(videoHost) === directDashHostTail(audioHost);
        var score = (sameHost ? 10000 : (sameTail ? 1000 : 0)) - (vi * 10) - ai;
        if (!best || score > best.score) {
          best = { score: score, videoUrl: videoSources[vi], audioUrl: audioSources[ai] };
        }
      }
    }
    if (!best) return { video: video, audio: audio };
    return {
      video: directDashTrackWithPrimary(video, best.videoUrl),
      audio: directDashTrackWithPrimary(audio, best.audioUrl)
    };
  }

  function maybeEmitDirectDash(value, ctx) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    if (!Array.isArray(value.video) || !Array.isArray(value.audio)) return;

    var audio = chooseDirectDashAudio(value.audio);
    if (!audio) return;

    // Emit at most one codec per height. Prefer AVC for broad ffmpeg/player
    // compatibility, then bandwidth. Distinct heights remain separate tiles.
    var byQuality = Object.create(null);
    for (var i = 0; i < value.video.length; i++) {
      var video = normalizeDirectDashTrack(value.video[i], 'video');
      if (!video) continue;
      var key = video.height
        ? 'h:' + video.height
        : 'id:' + (video.representationId || video.url.split('?')[0]);
      var score = directDashCodecScore(video) * 1000000000000 + (video.bandwidth || 0);
      if (!byQuality[key] || score > byQuality[key].score) {
        byQuality[key] = { score: score, track: video };
      }
    }

    var duration = finitePositive(value.duration);
    var emitted = 0;
    for (var quality in byQuality) {
      if (!Object.prototype.hasOwnProperty.call(byQuality, quality)) continue;
      if (emitted >= 16 || ctx.emitted >= TOTAL_EMIT_BUDGET) break;
      var paired = pairDirectDashTrackHosts(byQuality[quality].track, audio);
      var selected = paired.video;
      var selectedAudio = paired.audio;
      var stableKey = quality + '|' + selected.url.split('?')[0]
        + '|' + selectedAudio.url.split('?')[0];
      if (ctx.dash_seen[stableKey]) continue;
      ctx.dash_seen[stableKey] = true;
      ctx.emitted++;
      emitted++;
      notifyDirectDash(selected, selectedAudio, duration);
    }
  }

  function scanParsedValueForDirectDash(value) {
    var ctx = {
      nodes: 0,
      emitted: 0,
      dash_seen: Object.create(null)
    };
    function walk(node, depth) {
      if (depth > SCAN_MAX_DEPTH || ctx.nodes >= SCAN_MAX_NODES) return;
      if (!node || typeof node !== 'object') return;
      ctx.nodes++;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      maybeEmitDirectDash(node, ctx);
      for (var key in node) {
        if (Object.prototype.hasOwnProperty.call(node, key)) walk(node[key], depth + 1);
      }
    }
    try { walk(value, 0); } catch (_) {}
  }

  // Bounded fallback for oversized JSON: regex once over the raw string,
  // capped by total matches. NO recursive walk, NO substring allocation —
  // just a single pass through the source text. Backstop the page-jank
  // protection without silently dropping legitimate detections.
  // Uses RAW_MEDIA_URL_RE which tolerates JSON-escaped slashes (\/) and
  // unescapes them before notify so consumers receive a usable URL.
  function scanRawTextForMediaUrls(raw, ctx) {
    var iterations = 0;
    var m;
    RAW_MEDIA_URL_RE.lastIndex = 0;
    while ((m = RAW_MEDIA_URL_RE.exec(raw)) !== null) {
      var url = decodeJsonEscapesInUrl(m[0]);
      if (!emit(ctx, url, m[1].toLowerCase())) return;
      // Bound CPU per call. emit() handles unique-emission cap; this
      // guard only fires for pathologically dup-heavy payloads so we
      // don't spin the regex through millions of duplicate matches.
      if (++iterations >= RAW_REGEX_MAX_ITERATIONS) break;
    }
  }

  function scanForMediaUrls(value, depth, ctx) {
    if (ctx.aborted) return;
    if (depth > SCAN_MAX_DEPTH) return;
    ctx.nodes++;
    if (ctx.nodes > SCAN_MAX_NODES) {
      ctx.aborted = true;
      return;
    }
    if (typeof value === 'string') {
      // Window very large strings (1MB+) to bound worst-case scan time;
      // most player-config blobs are well under this and realistic embedded
      // URLs appear early in the payload. Cap matches per string so a
      // degenerate match-everywhere blob can't flood postMessage.
      // When we DO truncate, mark ctx so the post-walk path runs the
      // raw-text fallback over the original raw JSON (which contains the
      // full string content) — otherwise URLs past byte 1MB would be
      // silently dropped (Codex adversarial review #9).
      var view;
      if (value.length > STRING_SCAN_MAX_BYTES) {
        view = value.substring(0, STRING_SCAN_MAX_BYTES);
        ctx.string_truncated = true;
      } else {
        view = value;
      }
      var found = 0;
      var m;
      MEDIA_URL_RE.lastIndex = 0;  // global regex — reset state per call
      while ((m = MEDIA_URL_RE.exec(view)) !== null) {
        if (!emit(ctx, m[0], m[1].toLowerCase())) return;
        found++;
        if (found >= STRING_SCAN_MAX_MATCHES) break;
      }
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) {
        if (ctx.aborted) return;
        scanForMediaUrls(value[i], depth + 1, ctx);
      }
      return;
    }
    maybeEmitDirectDash(value, ctx);
    for (var key in value) {
      if (ctx.aborted) return;
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        scanForMediaUrls(value[key], depth + 1, ctx);
      }
    }
  }

  var origJsonParse = JSON.parse;
  JSON.parse = function() {
    var result = origJsonParse.apply(this, arguments);
    try {
      _stats.calls++;
      // Cheap raw-text prefilter. Most JSON.parse calls a page makes have
      // nothing to do with media; skipping the recursive walk for them is
      // the difference between "passive observer" and "page-wide jank".
      var raw = arguments[0];
      if (typeof raw === 'string' && !rawTextHasMediaMarker(raw)) {
        _stats.prefilter_skips++;
        return result;
      }
      // One ctx per parse — drives node budget, abort, per-parse URL
      // dedup, and global emit budget. seen uses a null-prototype object
      // so user-controlled URL strings can't collide with Object.prototype.
      // string_truncated tracks whether any individual string field was
      // larger than STRING_SCAN_MAX_BYTES and got windowed — if so, the
      // post-walk path runs raw fallback to catch URLs past the window.
      var ctx = {
        nodes: 0,
        aborted: false,
        emitted: 0,
        seen: Object.create(null),
        dash_seen: Object.create(null),
        string_truncated: false
      };
      if (typeof raw === 'string' && raw.length > SCAN_MAX_RAW_BYTES) {
        // Oversized but a marker is present → bounded raw-regex fallback
        // (no structural walk). Beyond the hard ceiling, give up.
        if (raw.length <= RAW_REGEX_MAX_BYTES) {
          scanRawTextForMediaUrls(raw, ctx);
          _stats.raw_scans++;
        } else {
          _stats.prefilter_skips++;
        }
        return result;
      }
      scanForMediaUrls(result, 0, ctx);
      _stats.nodes_walked += ctx.nodes;
      if (ctx.aborted) _stats.budget_aborts++;
      // Run raw fallback when:
      //   - structural walk aborted on node/emit budget (Codex review #4)
      //   - any string field was windowed at STRING_SCAN_MAX_BYTES so
      //     URLs past byte 1MB inside that string need re-scanning over
      //     the full raw JSON text (Codex review #9)
      // emit() short-circuits cleanly if the budget is already exhausted,
      // and seen[] prevents double-notify of URLs the structural walk
      // already found.
      if ((ctx.aborted || ctx.string_truncated) &&
          typeof raw === 'string' &&
          raw.length <= RAW_REGEX_MAX_BYTES) {
        scanRawTextForMediaUrls(raw, ctx);
        _stats.raw_scans++;
      }
    } catch (_) {
      // Never break the page on scan errors — this is a passive observer.
    }
    return result;
  };
})();
