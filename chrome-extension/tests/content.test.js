import { JSDOM } from 'jsdom';
import { TextEncoder } from 'node:util';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTENT_SRC = readFileSync(join(__dirname, '..', 'content.js'), 'utf8');

function loadContent(sendMessage) {
  const chrome = {
    runtime: {
      sendMessage,
    },
  };
  window.chrome = chrome;
  globalThis.chrome = chrome;

  const eval0 = (0, eval);
  eval0(CONTENT_SRC);
}

describe('content.js MAIN-world detection bridge', () => {
  it('offers bounded HLS content and sends it, with the original request URL, only with a ticket', () => {
    const sendMessage = vi.fn((message, callback) => {
      if (message.action === 'manifestDetected' && callback) callback({ success: true, bodyTicket: '7' });
    });
    loadContent(sendMessage);
    window.dispatchEvent(new MessageEvent('message', { source: window, data: {
      type: 'WV2NAS_MANIFEST_DETECTED', url: 'https://cdn.example/media.m3u8', format: 'm3u8',
      manifestText: '#EXTM3U\n#EXTINF:4,\npart.mp4\n', requestedUrl: 'https://redirect.example/list',
    } }));
    const [offer, body] = sendMessage.mock.calls.map(([message]) => message);
    expect(offer).toMatchObject({ action: 'manifestDetected', url: 'https://cdn.example/media.m3u8', bodyOffered: true });
    expect(offer.manifestText).toBeUndefined();
    expect(body).toEqual({
      action: 'manifestBody', url: 'https://cdn.example/media.m3u8', ticket: '7',
      manifestText: '#EXTM3U\n#EXTINF:4,\npart.mp4\n', requestedUrl: 'https://redirect.example/list',
    });
  });

  it('never sends a body that the background did not ask for', () => {
    const sendMessage = vi.fn((message, callback) => {
      if (callback) callback({ success: true, bodyTicket: null });
    });
    loadContent(sendMessage);
    window.dispatchEvent(new MessageEvent('message', { source: window, data: {
      type: 'WV2NAS_MANIFEST_DETECTED', url: 'https://cdn.example/media.m3u8', format: 'm3u8',
      manifestText: '#EXTM3U\n#EXTINF:4,\npart.mp4\n',
    } }));
    const sent = sendMessage.mock.calls.map(([message]) => message);
    // Earlier tests left their content.js listeners on this window too.
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((m) => m.action === 'manifestDetected')).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('part.mp4');
  });
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('forwards deepsearch deep-hit messages to the extension runtime', async () => {
    const sendMessage = vi.fn();
    loadContent(sendMessage);

    window.dispatchEvent(new MessageEvent('message', {
      source: window,
      data: {
        type: 'WV2NAS_DEEP_DETECTED',
        kind: 'manifest-text-no-url',
        format: 'm3u8',
        source: 'atob',
      },
    }));

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'deepDetected',
      kind: 'manifest-text-no-url',
      format: 'm3u8',
      source: 'atob',
      pageUrl: window.location.href,
    }));
  });

  it('forwards paired JSON DASH tracks without exposing extension credentials', async () => {
    const sendMessage = vi.fn();
    loadContent(sendMessage);
    window.dispatchEvent(new MessageEvent('message', {
      source: window,
      data: {
        type: 'WV2NAS_DIRECT_DASH_DETECTED',
        video: { url: 'https://cdn.example.com/video.m4s', height: 1080 },
        audio: { url: 'https://cdn.example.com/audio.m4s' },
        duration: 120,
      },
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'directDashDetected',
      video: expect.objectContaining({ url: 'https://cdn.example.com/video.m4s' }),
      audio: expect.objectContaining({ url: 'https://cdn.example.com/audio.m4s' }),
      duration: 120,
      pageUrl: window.location.href,
    }));
  });

  it('reports video play, pause, and ended lifecycle events', () => {
    const sendMessage = vi.fn();
    const video = document.createElement('video');
    video.src = 'https://cdn.example.com/video.mp4';
    document.body.appendChild(video);
    loadContent(sendMessage);

    video.dispatchEvent(new Event('play'));
    video.dispatchEvent(new Event('pause'));
    video.dispatchEvent(new Event('ended'));

    const actions = sendMessage.mock.calls.map(([message]) => message.action);
    expect(actions).toContain('videoStartedPlaying');
    expect(actions).toContain('videoPaused');
    expect(actions).toContain('videoEnded');

    const lifecycle = sendMessage.mock.calls
      .map(([message]) => message)
      .filter(message => ['videoStartedPlaying', 'videoPaused', 'videoEnded'].includes(message.action));
    expect(new Set(lifecycle.map(message => message.videoElementId)).size).toBe(1);
  });
});

it('limits advisory bodies per frame without dropping URL detections', () => {
  const dom=new JSDOM('',{runScripts:'outside-only',url:'https://page.example/'});
  const win=dom.window, send=vi.fn(); win.chrome={runtime:{sendMessage:send}}; win.TextEncoder=TextEncoder;
  let now=1000; win.Date.now=()=>now; win.eval(CONTENT_SRC);
  function emit(url,text) {win.dispatchEvent(new win.MessageEvent('message',{source:win,data:{type:'WV2NAS_MANIFEST_DETECTED',url,format:'M3U8',manifestText:text}}));}
  for(let i=0;i<6;i++) emit('https://cdn.example/'+i,'#EXTM3U\n');
  let messages=send.mock.calls.map(([m])=>m).filter(m=>m.action==='manifestDetected');
  expect(messages).toHaveLength(6); expect(messages.filter(m=>m.bodyOffered)).toHaveLength(4);
  expect(messages.every(m=>m.format==='m3u8' && m.manifestText===undefined)).toBe(true);
  now+=1000; emit('https://cdn.example/later','#EXTM3U\n');
  expect(send.mock.calls.at(-1)[0].bodyOffered).toBe(true);
  now+=1000; emit('https://cdn.example/large','漢'.repeat(800000));
  expect(send.mock.calls.at(-1)[0].bodyOffered).toBe(false);
  dom.window.close();
});
