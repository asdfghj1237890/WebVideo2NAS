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
  it('forwards bounded observed HLS content and the original request URL', () => {
    const sendMessage = vi.fn(); loadContent(sendMessage);
    window.dispatchEvent(new MessageEvent('message', { source: window, data: {
      type: 'WV2NAS_MANIFEST_DETECTED', url: 'https://cdn.example/media.m3u8', format: 'm3u8',
      manifestText: '#EXTM3U\n#EXTINF:4,\npart.mp4\n', requestedUrl: 'https://redirect.example/list',
    } }));
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'manifestDetected', manifestText: '#EXTM3U\n#EXTINF:4,\npart.mp4\n', requestedUrl: 'https://redirect.example/list',
    }));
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
  expect(messages).toHaveLength(6); expect(messages.filter(m=>m.manifestText)).toHaveLength(4);
  expect(messages.every(m=>m.format==='m3u8')).toBe(true);
  now+=1000; emit('https://cdn.example/later','#EXTM3U\n');
  expect(send.mock.calls.at(-1)[0].manifestText).toBe('#EXTM3U\n');
  now+=1000; emit('https://cdn.example/large','漢'.repeat(800000));
  expect(send.mock.calls.at(-1)[0].manifestText).toBeUndefined();
  dom.window.close();
});
