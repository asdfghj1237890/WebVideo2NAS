/* Manual, network-free Chrome acceptance check. IDs in this range belong to this test. */
const output = document.getElementById('results');
const button = document.getElementById('run');
const base = 1_800_000_000;
const dnr = chrome.declarativeNetRequest;
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key,canonical(value[key])]));
  return value;
}
async function cleanup() {
  // Retry leftovers from a failed earlier cleanup, including after a page reload.
  const ids = (await dnr.getSessionRules()).filter(r => r.id >= base && r.id < base + 10000).map(r => r.id);
  if (ids.length) await dnr.updateSessionRules({removeRuleIds: ids});
  if ((await dnr.getSessionRules()).some(r => r.id >= base && r.id < base + 10000))
    throw Error('Temporary rules remain. Run this check again to retry cleanup.');
}
button.addEventListener('click', async () => {
  button.disabled = true;
  const lines = [];
  const log = line => { lines.push(line); output.textContent = lines.join('\n'); };
  try {
    await cleanup();
    const urls = Array.from({length:501}, (_,i) => `https://cdn.example/${'token'.repeat(100)}/${i}/segment.mp4`);
    const rules = globalThis.WV2NASBrowserPipeline.buildHeaderRules({
      segmentUrls: urls, referer:'https://dnr-test.invalid/', initiatorDomain:chrome.runtime.id, idBase:base,
    }).rules;
    if (rules.length !== 1002) throw Error('Expected 1002 rules');
    const existing = await dnr.getSessionRules();
    if (existing.length + rules.length > (dnr.MAX_NUMBER_OF_SESSION_RULES || 5000))
      throw Error('Wait for active downloads to finish: session rule quota is occupied.');
    await dnr.updateSessionRules({addRules:rules});
    const installed = new Map((await dnr.getSessionRules()).map(r => [r.id,r]));
    for (const rule of rules) {
      const actual = installed.get(rule.id);
      if (!actual || actual.condition.urlFilter !== rule.condition.urlFilter
          || actual.condition.regexFilter
          || JSON.stringify(actual.condition.initiatorDomains) !== JSON.stringify(rule.condition.initiatorDomains)
          || JSON.stringify(actual.condition.resourceTypes.slice().sort()) !== JSON.stringify(rule.condition.resourceTypes.slice().sort())
          || JSON.stringify(canonical(actual.action)) !== JSON.stringify(canonical(rule.action)))
        throw Error(`Rule ${rule.id} did not retain its scope and header actions`);
    }
    log('PASS: Chrome accepted 1002 long literal rules with the expected prefixes, initiators, resource types and header actions.');
  } catch (error) {
    log('FAIL: '+error.message);
  } finally {
    try { await cleanup(); log('PASS: all temporary test rules removed.'); }
    catch (error) { log('CLEANUP FAILED: '+error.message); }
    button.disabled = false;
  }
});
