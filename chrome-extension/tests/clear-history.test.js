import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { loadScriptIntoContext } from './helpers/load-script.js';
const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
const reply = (body, status = 200, complete = true) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: name => complete && name === 'X-WV2N-Active-Jobs' ? 'complete' : null },
  json: async () => structuredClone(body),
});
const newest = '2026-11-01T12:00:00.123456';
const initialJobs = [
  { id: 'done', status: 'completed', created_at: '2026-11-01T12:00:00.123400' },
  { id: 'queued', status: 'pending', created_at: newest },
  { id: 'failed', status: 'failed', created_at: '2026-11-01T11:00:00' },
  { id: 'downloading', status: 'downloading', created_at: '2026-11-01T10:00:00' },
];
const expectedSnapshot = {
  created_through: newest,
  unfinished_job_ids: ['queued', 'downloading'],
  failed_job_ids: ['failed'],
};

async function setup(fetcher, confirm = () => true, firstReply = reply(initialJobs)) {
  const doc = new JSDOM(fs.readFileSync('sidepanel.html', 'utf8')).window.document;
  const calls = [],
    toasts = [],
    confirmations = [];
  const language = loadScriptIntoContext('i18n.js', {
    window: {},
    document: doc,
    navigator: { language: 'en' },
  }).window.WV2N_I18N;
  const ctx = loadScriptIntoContext('sidepanel.js', {
    chrome: {
      storage: {
        sync: { get: async () => ({}), set: async () => {} },
        local: { get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}) },
        onChanged: { addListener() {} },
      },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async () => {},
        openOptionsPage() {},
      },
      tabs: {
        query: (_q, cb) => cb([]),
        onUpdated: { addListener() {} },
        onActivated: { addListener() {} },
      },
    },
    document: {
      addEventListener() {},
      getElementById: doc.getElementById.bind(doc),
      querySelector: doc.querySelector.bind(doc),
      querySelectorAll: doc.querySelectorAll.bind(doc),
      createElement: doc.createElement.bind(doc),
      documentElement: doc.documentElement,
      body: doc.body,
    },
    window: {
      WV2N_I18N: language,
      confirm: (m) => {
        confirmations.push(m);
        return confirm();
      },
    },
    navigator: { clipboard: {} },
    fetch: async (url, options) => {
      if (firstReply) {
        const initial = firstReply;
        firstReply = null;
        return initial;
      }
      calls.push({ url: String(url), options });
      return fetcher(String(url), options);
    },
  });
  ctx.__eval("settings={nasEndpoint:'http://nas-a:52052',apiKey:'key-a'};");
  ctx.showToast = (m) => toasts.push(m);
  ctx.renderJobs = () => {};
  ctx.refreshOnboardingCoach = () => {};
  await ctx.loadRecentJobs();
  return { ctx, doc, calls, toasts, confirmations, language };
}
it('wires the button, confirms older history, and uses only the current NAS snapshot', async () => {
  const h = await setup((u) => reply(u.endsWith('/clear') ? { cleared: 3 } : []));
  h.ctx.__eval(`
    const otherNas = { ...currentNasTarget(), id: 'nas-b' };
    jobs.push(withJobTarget({id:'other', status:'downloading', created_at:'2026-12-01T00:00:00'}, otherNas));
    jobs.find(job => job.id === 'downloading').status = 'failed';
  `);
  h.ctx.setupEventListeners();
  h.doc.getElementById('clearHistoryBtn').click();
  await settle();
  expect(h.confirmations[0]).toContain('all finished history');
  expect(h.confirmations[0]).toContain('http://nas-a:52052');
  expect(h.confirmations[0]).toContain('entries that finish later');
  expect(JSON.parse(h.calls[0].options.body)).toEqual(expectedSnapshot);
  expect(h.calls[0].options.method).toBe('POST');
  expect(h.calls[0].options.headers.Authorization).toBe('Bearer key-a');
  expect(h.calls[1].url).toContain('/api/jobs?');
  expect(h.toasts.at(-1)).toContain('Cleared 3');
  expect(h.doc.getElementById('clearHistoryBtn').disabled).toBe(false);
});
it('does nothing when confirmation is declined', async () => {
  const h = await setup(
    () => {
      throw Error('unexpected');
    },
    () => false
  );
  await h.ctx.clearDownloadHistory();
  expect(h.calls).toHaveLength(0);
  expect(h.doc.getElementById('clearHistoryBtn').disabled).toBe(false);
});
it.each([
  [404, 'does not support'],
  [401, ''],
])('reports HTTP %s without refreshing', async (status, message) => {
  const h = await setup(() => reply({}, status));
  await h.ctx.clearDownloadHistory();
  expect(h.calls).toHaveLength(1);
  expect(h.toasts).toHaveLength(1);
  expect(h.toasts[0]).not.toContain('Cleared');
  if (message) expect(h.toasts[0]).toContain(message);
});
it('localizes network errors and handles an idempotent empty response', async () => {
  const h = await setup(() => {
    throw new TypeError('Failed to fetch');
  });
  await h.ctx.clearDownloadHistory();
  expect(h.toasts[0]).toBe(h.language.t('history.networkError'));
  const e = await setup((u) => reply(u.endsWith('/clear') ? { cleared: 0 } : []));
  await e.ctx.clearDownloadHistory();
  expect(e.toasts.at(-1)).toBe(e.language.t('history.empty'));
});
it('rejects malformed responses and suppresses duplicate clicks', async () => {
  let resolve;
  const h = await setup(
    () =>
      new Promise((r) => {
        resolve = r;
      })
  );
  const pending = h.ctx.clearDownloadHistory();
  await settle();
  await h.ctx.clearDownloadHistory();
  expect(h.calls).toHaveLength(1);
  expect(h.doc.getElementById('clearHistoryBtn').disabled).toBe(true);
  resolve(reply({ cleared: '3' }));
  await pending;
  expect(h.toasts[0]).toBe(h.language.t('history.invalidResponse'));
});
it('uses the real request guard to stop an older poll repainting cleared rows', async () => {
  let oldReply, freshReply,
    reads = 0;
  const h = await setup((u) => {
    if (u.endsWith('/clear')) return reply({ cleared: 1 });
    if (reads++ === 0)
      return new Promise((r) => {
        oldReply = r;
      });
    return new Promise(r => { freshReply = r; });
  });
  const old = h.ctx.pollRecentJobs();
  await settle();
  const clear = h.ctx.clearDownloadHistory();
  await settle();
  oldReply(reply([{ id: 'old', status: 'completed', title: 'old row' }]));
  await old;
  await settle();
  expect(h.ctx.__eval('jobs.map(job => job.id)')).not.toContain('old');
  freshReply(reply([]));
  await clear;
  expect(h.ctx.__eval('jobs')).toEqual([]);
  expect(reads).toBe(2);
});
it('does not refresh another NAS after a profile switch', async () => {
  let resolve;
  const h = await setup(
    () =>
      new Promise((r) => {
        resolve = r;
      })
  );
  const pending = h.ctx.clearDownloadHistory();
  await settle();
  h.ctx.__eval("settings={nasEndpoint:'http://nas-b:52052',apiKey:'key-b'};");
  resolve(reply({ cleared: 1 }));
  await pending;
  expect(h.calls).toHaveLength(1);
  expect(h.toasts).toEqual([]);
});
it('has strings for every supported locale', async () => {
  const h = await setup(() => reply([]));
  const english = {};
  for (const k of ['clear','tooltip','confirm','unsupported','invalidResponse','cleared','empty','networkError']) english[k] = h.language.t('history.'+k,{nas:'NAS',count:2});
  for (const lang of h.language.SUPPORTED_LANGS) {
    h.language.setLanguage(lang);
    for (const k of [
      'clear',
      'tooltip',
      'confirm',
      'unsupported',
      'invalidResponse',
      'cleared',
      'empty',
      'networkError',
    ])
      { const value = h.language.t('history.' + k, { nas: 'NAS', count: 2 });
        expect(value).not.toBe('history.' + k);
        if (lang !== 'en') expect(value).not.toBe(english[k]); }
    if (lang !== 'en') expect(h.language.t('history.clear')).not.toBe('Clear history');
  }
});

it('keeps the original cutoff and exclusions if the snapshot changes during confirmation', async () => {
  const h = await setup(u => reply(u.endsWith('/clear') ? { cleared: 3 } : []), () => {
    h.ctx.__eval(`recentJobsState.clearSnapshot = buildHistoryClearSnapshot([
      { id: 'downloading', status: 'failed', created_at: '2026-11-01T10:00:00' },
      { id: 'new', status: 'completed', created_at: '2026-11-01T13:00:00' },
    ])`);
    return true;
  });
  await h.ctx.clearDownloadHistory();
  expect(JSON.parse(h.calls[0].options.body)).toEqual(expectedSnapshot);
});

it('does not clear with a truncated active list or a snapshot from another NAS', async () => {
  const h = await setup(() => reply([]), () => true, reply(initialJobs, 200, false));
  await h.ctx.clearDownloadHistory();
  expect(h.toasts.at(-1)).toBe(h.language.t('history.unsupported'));
  h.ctx.__eval("settings={nasEndpoint:'http://nas-b:52052',apiKey:'key-b'};");
  await h.ctx.clearDownloadHistory();
  expect(h.toasts.at(-1)).toBe(h.language.t('jobs.unavailable.short'));
  expect(h.calls).toEqual([]);
});
