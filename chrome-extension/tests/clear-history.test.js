import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { loadScriptIntoContext } from './helpers/load-script.js';
const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
const reply = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
});
function setup(fetcher, confirm = () => true) {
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
      calls.push({ url: String(url), options });
      return fetcher(String(url), options);
    },
  });
  ctx.__eval("settings={nasEndpoint:'http://nas-a:52052',apiKey:'key-a'};");
  ctx.__eval("jobs = ['a','b','c'].map(id => withJobTarget({id,status:'completed'}, currentNasTarget())); jobsTarget = currentNasTarget();");
  ctx.showToast = (m) => toasts.push(m);
  ctx.renderJobs = () => {};
  ctx.refreshOnboardingCoach = () => {};
  return { ctx, doc, calls, toasts, confirmations, language };
}
it('wires the actual button, confirms the displayed snapshot, binds auth and refreshes', async () => {
  const h = setup((u) => reply(u.endsWith('/clear') ? { cleared: 3 } : []));
  h.ctx.setupEventListeners();
  h.doc.getElementById('clearHistoryBtn').click();
  await settle();
  expect(h.confirmations[0]).toContain('finished entries currently shown');
  expect(h.confirmations[0]).toContain('http://nas-a:52052');
  expect(h.confirmations[0]).toContain('entries that finish later');
  expect(JSON.parse(h.calls[0].options.body)).toEqual({job_ids:['a','b','c']});
  expect(h.calls[0].options.method).toBe('POST');
  expect(h.calls[0].options.headers.Authorization).toBe('Bearer key-a');
  expect(h.calls[1].url).toContain('/api/jobs?');
  expect(h.toasts.at(-1)).toContain('Cleared 3');
  expect(h.doc.getElementById('clearHistoryBtn').disabled).toBe(false);
});
it('does nothing when confirmation is declined', async () => {
  const h = setup(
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
  const h = setup(() => reply({}, status));
  await h.ctx.clearDownloadHistory();
  expect(h.calls).toHaveLength(1);
  expect(h.toasts).toHaveLength(1);
  expect(h.toasts[0]).not.toContain('Cleared');
  if (message) expect(h.toasts[0]).toContain(message);
});
it('localizes network errors and handles an idempotent empty response', async () => {
  const h = setup(() => {
    throw new TypeError('Failed to fetch');
  });
  await h.ctx.clearDownloadHistory();
  expect(h.toasts[0]).toBe(h.language.t('history.networkError'));
  const e = setup((u) => reply(u.endsWith('/clear') ? { cleared: 0 } : []));
  await e.ctx.clearDownloadHistory();
  expect(e.toasts.at(-1)).toBe(e.language.t('history.empty'));
});
it('rejects malformed responses and suppresses duplicate clicks', async () => {
  let resolve;
  const h = setup(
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
  const h = setup((u) => {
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
  const h = setup(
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
it('has strings for every supported locale', () => {
  const h = setup(() => reply([]));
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

it('does not include a job that finishes while confirmation is open', async () => {
  const h = setup(u => reply(u.endsWith('/clear') ? {cleared:3}:[]), () => {
    h.ctx.__eval("jobs.push(withJobTarget({id:'new-failure',status:'failed'},currentNasTarget()))");
    return true;
  });
  await h.ctx.clearDownloadHistory();
  expect(JSON.parse(h.calls[0].options.body).job_ids).toEqual(['a','b','c']);
});
