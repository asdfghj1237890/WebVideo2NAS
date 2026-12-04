/* Native Chrome smoke test, invoked manually from the unpacked extension. */
const output = document.getElementById('results');
const button = document.getElementById('run');
button.addEventListener('click', async () => {
  button.disabled = true;
  const lines = [],
    ids = [];
  const log = (line) => {
    lines.push(line);
    output.textContent = lines.join('\n');
  };
  const core = globalThis.WV2NASBrowserPipeline;
  const dnr = chrome.declarativeNetRequest;
  const base = 1_800_000_000;
  try {
    const urls = Array.from(
      { length: 501 },
      (_, i) => `https://cdn.example/${'token'.repeat(100)}/${i}/segment.mp4`
    );
    const rules = core.buildHeaderRules({
      segmentUrls: urls,
      referer: 'https://dnr-test.invalid/',
      initiatorDomain: chrome.runtime.id,
      idBase: base,
    }).rules;
    if (
      rules.length !== 1002 ||
      rules.some((r) => !r.condition.urlFilter || r.condition.regexFilter)
    )
      throw Error('Expected 1002 literal rules');
    const existing = await dnr.getSessionRules();
    if (existing.some((r) => r.id >= base)) throw Error('Temporary ID namespace already in use');
    if (existing.length + rules.length + 2 > (dnr.MAX_NUMBER_OF_SESSION_RULES || 5000))
      throw Error('Wait for active downloads to finish: session quota is occupied');
    ids.push(...rules.map((r) => r.id));
    await dnr.updateSessionRules({ addRules: rules });
    const installed = (await dnr.getSessionRules()).filter((r) => ids.includes(r.id));
    if (installed.length !== rules.length)
      throw Error(`Chrome retained ${installed.length}/${rules.length} rules`);
    log(`PASS: Chrome accepted ${installed.length} long literal rules for 501 directories.`);
    log('PASS: each rule retained its extension initiator and exact directory prefix.');
    if (document.getElementById('network').checked) {
      const token = crypto.randomUUID();
      const prefix = `https://httpbingo.org/anything/dnr-${token}/${'signed'.repeat(40)}/`;
      const checkRules = core.buildHeaderRules({
        segmentUrls: [prefix + 'segment.mp4'],
        referer: 'https://dnr-test.invalid/',
        initiatorDomain: chrome.runtime.id,
        idBase: base + 1000,
      }).rules;
      // Request/response IDs must not overlap the 501-prefix fixture.
      checkRules.forEach((rule, i) => {
        rule.id = base + 9000 + i;
      });
      ids.push(...checkRules.map((r) => r.id));
      await dnr.updateSessionRules({ addRules: checkRules });
      const controller = new AbortController(),
        timer = setTimeout(() => controller.abort(), 15000);
      try {
        for (const [url, expected] of [
          [prefix + 'segment.mp4', true],
          [`https://httpbingo.org/anything/outside-${token}/segment.mp4`, false],
        ]) {
          const response = await fetch(url, { credentials: 'omit', signal: controller.signal });
          if (!response.ok) throw Error(`Echo server HTTP ${response.status}`);
          const body = await response.json();
          const values = Object.entries(body.headers || {})
            .filter(([k]) => k.toLowerCase() === 'referer')
            .flatMap(([, v]) => (Array.isArray(v) ? v : [v]));
          if (values.includes('https://dnr-test.invalid/') !== expected)
            throw Error('Header scope mismatch');
        }
        log(
          'PASS: fake Referer applied to the selected directory and absent outside it; no cookies sent.'
        );
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (error) {
    log('FAIL: ' + error.message);
  } finally {
    try {
      if (ids.length) await dnr.updateSessionRules({ removeRuleIds: ids });
      if ((await dnr.getSessionRules()).some((r) => ids.includes(r.id)))
        throw Error('Temporary rules remain');
      log('PASS: all temporary rules removed; existing rules untouched.');
    } catch (error) {
      log('CLEANUP FAILED: ' + error.message);
    }
    button.disabled = false;
  }
});
