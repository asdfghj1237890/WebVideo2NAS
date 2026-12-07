// Content script to detect user interaction with video elements

(function() {
  'use strict';

  // DOM order can change while a player is running (ads, SPA transitions,
  // overlays). Give each media element a stable per-frame identity so a pause
  // event always closes the same playback state that its play event opened.
  const videoElementIds = new WeakMap();
  let nextVideoElementId = 1;

  function getVideoElementId(video) {
    if (!videoElementIds.has(video)) {
      videoElementIds.set(video, `video-${nextVideoElementId++}`);
    }
    return videoElementIds.get(video);
  }

  // Get the index of a video element among all videos on the page
  function getVideoIndex(video) {
    const doc = video && video.ownerDocument;
    if (!doc) return -1;
    const allVideos = Array.from(doc.querySelectorAll('video'));
    return allVideos.indexOf(video);
  }

  // Get total number of videos on the page
  function getVideoCount(video) {
    const doc = video && video.ownerDocument;
    return doc ? doc.querySelectorAll('video').length : 0;
  }

  // Find the video element from a click target (could be the video itself or a parent/overlay)
  function findVideoElement(element) {
    if (!element) return null;

    // Direct video element
    if (element.tagName === 'VIDEO') return element;

    // Check if element contains a video
    const video = element.querySelector('video');
    if (video) return video;

    // Walk up the DOM to find a video in a parent container
    let parent = element.parentElement;
    let depth = 0;
    const maxDepth = 10;

    while (parent && depth < maxDepth) {
      if (parent.tagName === 'VIDEO') return parent;

      const video = parent.querySelector('video');
      if (video) return video;

      parent = parent.parentElement;
      depth++;
    }

    return null;
  }

  // Get the video source URL
  function getVideoSrc(video) {
    if (!video) return null;

    // Prefer currentSrc (the actual playing source after source selection)
    if (video.currentSrc) return video.currentSrc;

    // Fallback to src attribute
    if (video.src) return video.src;

    // Check source elements
    const source = video.querySelector('source');
    if (source && source.src) return source.src;

    return null;
  }

  // Send video interaction info to background
  function sendVideoInteraction(action, video) {
    const src = getVideoSrc(video);
    const videoIndex = getVideoIndex(video);
    const videoCount = getVideoCount(video);
    const pageUrl = video?.ownerDocument?.defaultView?.location?.href || '';

    try {
      chrome.runtime.sendMessage({
        action: action,
        videoSrc: src || null,
        videoElementId: getVideoElementId(video),
        videoIndex: videoIndex,
        videoCount: videoCount,
        pageUrl,
        timestamp: Date.now()
      });
    } catch (e) {
      // Extension context may be invalid (e.g., extension reloaded)
    }
  }

  // Handle click events
  function handleClick(event) {
    const video = findVideoElement(event.target);
    if (!video) return;

    sendVideoInteraction('userClickedVideo', video);
  }

  // Handle play events (when video starts playing, regardless of how it was triggered)
  function handlePlay(event) {
    const video = event.target;
    if (!video || video.tagName !== 'VIDEO') return;

    sendVideoInteraction('videoStartedPlaying', video);
  }

  function handlePause(event) {
    const video = event.target;
    if (!video || video.tagName !== 'VIDEO') return;

    sendVideoInteraction('videoPaused', video);
  }

  function handleEnded(event) {
    const video = event.target;
    if (!video || video.tagName !== 'VIDEO') return;

    sendVideoInteraction('videoEnded', video);
  }

  // Use capture phase to catch clicks before they're stopped by video player overlays
  document.addEventListener('click', handleClick, true);
  
  // Also listen for play events on video elements
  document.addEventListener('play', handlePlay, true);
  document.addEventListener('pause', handlePause, true);
  document.addEventListener('ended', handleEnded, true);
  document.addEventListener('emptied', handleEnded, true);

  // For dynamically added videos, observe DOM mutations
  const observer = new MutationObserver((mutations) => {
    let sawNewVideo = false;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue; // ELEMENT_NODE

        // Check if it's a video element or contains one
        if (node.tagName === 'VIDEO') {
          node.addEventListener('play', handlePlay);
          sawNewVideo = true;
        } else if (node.querySelectorAll) {
          const videos = node.querySelectorAll('video');
          if (videos.length > 0) {
            videos.forEach(v => v.addEventListener('play', handlePlay));
            sawNewVideo = true;
          }
        }
      }

      // A detached MediaSource video is not guaranteed to emit pause/ended.
      // Mutation callbacks run after the DOM operation, so isConnected avoids
      // treating an element that was merely moved as stopped.
      for (const node of mutation.removedNodes) {
        if (node.nodeType !== 1) continue; // ELEMENT_NODE
        const removedVideos = node.tagName === 'VIDEO'
          ? [node]
          : (node.querySelectorAll ? Array.from(node.querySelectorAll('video')) : []);
        for (const video of removedVideos) {
          if (!video.isConnected) sendVideoInteraction('videoEnded', video);
        }
      }
    }
    if (sawNewVideo) schedulePageThumbnails();
  });

  observer.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true
  });

  // Attach play listener to existing videos
  document.querySelectorAll('video').forEach(v => {
    v.addEventListener('play', handlePlay);
  });

  // ---- Page thumbnail scraping (og:image + <video poster>) ----
  function absoluteUrl(maybeRelative) {
    if (!maybeRelative) return null;
    try { return new URL(maybeRelative, location.href).href; }
    catch (_) { return maybeRelative; }
  }

  function getPageThumbnail() {
    const selectors = [
      'meta[property="og:image:secure_url"]',
      'meta[property="og:image:url"]',
      'meta[property="og:image"]',
      'meta[name="og:image"]',
      'meta[name="twitter:image"]',
      'meta[name="twitter:image:src"]',
      'meta[itemprop="thumbnailUrl"]',
      'link[rel="image_src"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const v = el.getAttribute('content') || el.getAttribute('href');
      if (v) return absoluteUrl(v);
    }
    return null;
  }

  function getVideoPosters() {
    const out = [];
    document.querySelectorAll('video').forEach((v, idx) => {
      const poster = v.getAttribute('poster');
      if (!poster) return;
      out.push({
        poster: absoluteUrl(poster),
        src: v.currentSrc || v.src || null,
        index: idx,
      });
    });
    return out;
  }

  function sendPageThumbnails() {
    const pageThumbnail = getPageThumbnail();
    const videoPosters = getVideoPosters();
    if (!pageThumbnail && videoPosters.length === 0) return;
    try {
      chrome.runtime.sendMessage({
        action: 'pageThumbnails',
        pageUrl: window.location.href,
        pageThumbnail: pageThumbnail,
        videoPosters: videoPosters,
      });
    } catch (e) {
      // Extension context may be invalid
    }
  }

  // Initial scrape — wait for head to settle
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sendPageThumbnails, { once: true });
  } else {
    sendPageThumbnails();
  }

  // Re-scrape when DOM changes (debounced) — handles SPA route changes + late-loaded posters
  let pageThumbsTimer = null;
  function schedulePageThumbnails() {
    clearTimeout(pageThumbsTimer);
    pageThumbsTimer = setTimeout(sendPageThumbnails, 600);
  }
  const headObserver = new MutationObserver(schedulePageThumbnails);
  if (document.head) {
    headObserver.observe(document.head, { childList: true, subtree: true, attributes: true });
  }

  // Forward manifest detection to background
  let manifestBodyWindowAt = 0, manifestBodiesInWindow = 0;
  function forwardManifest(data) {
    if (!data || !data.url || !data.format) return;
    const now = Date.now();
    if (now - manifestBodyWindowAt >= 1000) { manifestBodyWindowAt = now; manifestBodiesInWindow = 0; }
    const format = String(data.format).toLowerCase();
    let body;
    if (format === 'm3u8' && typeof data.manifestText === 'string' && manifestBodiesInWindow < 4) {
      manifestBodiesInWindow++;
      if (data.manifestText.length <= 2*1024*1024
          && new TextEncoder().encode(data.manifestText).byteLength <= 2*1024*1024) body = data.manifestText;
    }
    const requestedUrl = typeof data.requestedUrl === 'string' && data.requestedUrl.length <= 8192
      ? data.requestedUrl : undefined;
    // Offer the body first; the background answers with a ticket only while
    // this tab's body budget allows, and without one the body is never sent.
    const onOfferAnswered = body === undefined ? undefined : (response) => {
      void chrome.runtime.lastError;
      if (!response || typeof response.bodyTicket !== 'string') return;
      try {
        chrome.runtime.sendMessage({
          action: 'manifestBody',
          url: data.url,
          ticket: response.bodyTicket,
          manifestText: body,
          requestedUrl,
        }, () => { void chrome.runtime.lastError; });
      } catch (e) {
        // Extension context may be invalid
      }
    };
    try {
      const offer = {
        action: 'manifestDetected',
        url: data.url,
        format,
        bodyOffered: body !== undefined,
        pageUrl: window.location.href,
        timestamp: Date.now()
      };
      if (onOfferAnswered) chrome.runtime.sendMessage(offer, onOfferAnswered);
      else chrome.runtime.sendMessage(offer);
    } catch (e) {
      // Extension context may be invalid
    }
  }

  function forwardDirectDash(data) {
    if (!data || !data.video || !data.audio) return;
    try {
      chrome.runtime.sendMessage({
        action: 'directDashDetected',
        video: data.video,
        audio: data.audio,
        duration: data.duration || null,
        pageUrl: window.location.href,
        timestamp: Date.now()
      });
    } catch (e) {
      // Extension context may be invalid
    }
  }

  function forwardDeepHit(data) {
    if (!data || data.type !== 'WV2NAS_DEEP_DETECTED') return;
    try {
      chrome.runtime.sendMessage({
        action: 'deepDetected',
        kind: data.kind || 'unknown',
        format: data.format || null,
        source: data.source || 'deepsearch',
        url: data.url || null,
        mime: data.mime || null,
        pageUrl: window.location.href,
        timestamp: Date.now()
      });
    } catch (e) {
      // Extension context may be invalid
    }
  }

  // Listen for detections from inject.js / deepsearch.js (MAIN world)
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (!event.data) return;
    if (event.data.type === 'WV2NAS_MANIFEST_DETECTED') {
      forwardManifest(event.data);
    } else if (event.data.type === 'WV2NAS_DIRECT_DASH_DETECTED') {
      forwardDirectDash(event.data);
    } else if (event.data.type === 'WV2NAS_DEEP_DETECTED') {
      forwardDeepHit(event.data);
    }
  });

  // Ask inject.js to re-send any manifests detected before we were ready
  window.postMessage({ type: 'WV2NAS_CONTENT_READY' }, '*');


})();
