import { expect, it } from 'vitest';
import '../browserPipelineCore.js';
const core = globalThis.WV2NASBrowserPipeline;
it('keeps 501 long signed directories literal, scoped and collision-free', () => {
  const prefix = 'https://cdn.example/' + 'token'.repeat(100) + '/';
  const urls = Array.from({ length: 501 }, (_, i) => prefix + i + '/seg.mp4');
  const { rules, ruleIds } = core.buildHeaderRules({
    segmentUrls: urls,
    referer: 'https://page.example/',
    initiatorDomain: 'extension-id',
  });
  expect(rules).toHaveLength(1002);
  expect(new Set(ruleIds).size).toBe(1002);
  expect(rules.every((r) => r.condition.urlFilter && !r.condition.regexFilter)).toBe(true);
  expect(rules.every((r) => r.condition.initiatorDomains[0] === 'extension-id')).toBe(true);
  expect(core.buildHeaderRules({ segmentUrls: urls, trustedSegmentUrls: [] }).rules).toEqual([]);
});
it('does not interpret literal filter metacharacters or broaden host and directory boundaries', () => {
  for (const path of ['a*b', 'a^b', 'a|b']) {
    const { rules } = core.buildHeaderRules({
      segmentUrls: ['https://cdn.example/' + path + '/x.ts'],
    });
    const condition = rules[0].condition;
    if (path.includes('*') || path.includes('|')) {
      expect(condition.regexFilter).toBeTypeOf('string');
      expect(condition.urlFilter).toBeUndefined();
    }
    const expected = new URL('https://cdn.example/' + path + '/x.ts').href;
    const matches = (url) =>
      condition.urlFilter
        ? url.startsWith(condition.urlFilter.slice(1))
        : new RegExp(condition.regexFilter).test(url);
    expect(matches(expected)).toBe(true);
    expect(matches('https://cdn.example/other/x.ts')).toBe(false);
  }
  const { rules } = core.buildHeaderRules({ segmentUrls: ['https://cdn.example/secure/x.ts'] });
  const prefix = rules[0].condition.urlFilter.slice(1);
  for (const url of [
    'https://evil.example/?u=' + prefix,
    'https://cdn.example.evil/secure/x.ts',
    'https://cdn.example/secure-other/x.ts',
  ])
    expect(url.startsWith(prefix)).toBe(false);
});
it('reserves rule capacity for concurrent downloads', () => {
  const urls = Array.from({ length: 1001 }, (_, i) => 'https://cdn.example/' + i + '/x.ts');
  expect(() => core.buildHeaderRules({ segmentUrls: urls, referer: 'test' })).toThrow(/2000.*concurrent downloads/);
});
it('allocates new-layout rule IDs outside every legacy job range', () => {
  expect(core.RULE_ID_BASE).toBeGreaterThan(10000 + 50 * 1000);
  const a = core.buildHeaderRules({
    segmentUrls: ['https://cdn.example/a/x.ts'],
    referer: 'x',
  }).ruleIds;
  const b = core.buildHeaderRules({
    segmentUrls: ['https://cdn.example/b/x.ts'],
    referer: 'x',
    idBase: core.RULE_ID_BASE + core.DNR_PER_JOB_RANGE,
  }).ruleIds;
  expect(a.some((id) => b.includes(id))).toBe(false);
});
