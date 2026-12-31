// Sidepanel Script for WebVideo2NAS — Thumbnail Grid design.
// Adapts from few (2-up + per-tile send) to many (3-up + multi-select + bulk bar).
// UX animations: tile enter (staggered), pulse on new detection, hover lift,
// flight ghost on send, checkbox bounce, bulk bar slide, smooth ring tween.

if (typeof importScripts === 'function') {
  importScripts('nasIdentity.js');
  importScripts('sidepanelCore.js');
}
const _sidepanelGlobalRoot = (typeof globalThis !== 'undefined' && globalThis)
  || (typeof window !== 'undefined' && window)
  || this;
const sidepanelCore = _sidepanelGlobalRoot.WV2NSidepanelCore
  || (typeof window !== 'undefined' && window.WV2NSidepanelCore);
if (!sidepanelCore) {
  throw new Error('WV2NSidepanelCore failed to load');
}
const nasIdentity = _sidepanelGlobalRoot.WV2NNasIdentity
  || (typeof window !== 'undefined' && window.WV2NNasIdentity);
if (!nasIdentity) {
  throw new Error('WV2NNasIdentity failed to load');
}

let settings = {};
let profileSwitchPending = false;
let detectedUrls = [];
let deepHits = [];
let jobs = [];
// Browser-side jobs: live segment-upload progress pushed from the
// offscreen document via the SW (BROWSER_JOB_PROGRESS → action:
// 'browserJobProgress'). The NAS API doesn't track upload-phase
// progress for browser-side jobs, so we keep our own map here and
// re-apply it after every loadRecentJobs() poll (which would
// otherwise overwrite job.progress with the API's stale 0).
const liveBrowserProgress = new Map();  // jobId → progress + CDN/NAS transfer timings
const BROWSER_TRANSFER_SNAPSHOT_KEY = 'wv2nasBrowserTransferSnapshots';
// Mirrors ACTIVE_SEGMENT_WINDOW_MS in background.js, which already answers
// "was a segment seen recently" — the question the ACTIVE badge is asking.
const ACTIVE_SEGMENT_WINDOW_MS = 30_000;
const LIVE_BROWSER_PROGRESS_TTL_MS = 5 * 60 * 1000;
const TERMINAL_BROWSER_TRANSFER_TTL_MS = 24 * 60 * 60 * 1000;
const BROWSER_LIVE_RETAIN_STATUSES = new Set([
  'browser_pending', 'browser_uploading', 'browser_finalizing', 'pending',
]);
const BROWSER_JOB_PHASE = {
  browser_pending: 0,
  browser_uploading: 1,
  browser_finalizing: 2,
  // After browser finalize succeeds the API queues the NAS worker as pending.
  pending: 3,
};
let expandedErrorIds = new Set();
let activeTabId = null;
let validateUnmatchedManifests = false;
let loadDetectedUrlsSeq = 0;
// Every NAS request goes through these. See sidepanelCore for the reasoning:
// nine review passes found the same defect — a mutable settings object read
// again when a response landed — in five separate places, and two of the
// individual patches introduced the next one. The point of the guard is that
// a response cannot be applied without naming which NAS it was for.
const requestGuard = sidepanelCore.createRequestGuard();

function nasTargetOf(endpoint, apiKey) {
  return sidepanelCore.nasTarget(endpoint, apiKey);
}

// The NAS as currently configured. Read at the moment it is needed and never
// stored: what must not drift is the target a request was issued against, and
// that is captured by value at request time.
function currentNasTarget() {
  return nasTargetOf(settings.nasEndpoint, settings.apiKey);
}

// Design state
let theme = 'dark';
let selected = new Set();         // selected detected-URL ids (URL strings)
let sentUrls = new Set();         // URLs that have been sent at least once (visual feedback)
let qualityFilter = 'all';
let searchQuery = '';
let prevDetectedIds = new Set();  // tracks which URLs were rendered last frame, for pulse-new
let firstRenderDone = false;
let jobSort = 'failed';           // 'failed' | 'active' — recent jobs sort mode (failed-first by default so token-expiry/abort jobs surface immediately)

const JOB_SORT_CYCLE = ['failed', 'active'];

// browser-side states sit in the same priority class as their
// NAS-direct counterparts so they share rank with active in-flight
// work instead of falling through to the `?? 99` fallback (which put
// them at the bottom of the list mid-upload). browser_uploading
// mirrors downloading (actively transferring bytes); browser_finalizing
// mirrors merging (server is muxing); browser_pending mirrors pending.
const STATUS_RANK_ACTIVE = {
  downloading: 0, browser_uploading: 0,
  processing: 1, merging: 1, browser_finalizing: 1,
  pending: 2, browser_pending: 2,
  completed: 3,
  failed: 4, cancelled: 5,
};
const STATUS_RANK_FAILED = {
  failed: 0,
  downloading: 1, processing: 1, merging: 1,
  browser_uploading: 1, browser_finalizing: 1,
  pending: 2, browser_pending: 2,
  completed: 3,
  cancelled: 4,
};

function sortJobs(list, mode) {
  if (mode === 'time' || !mode) return list.slice();
  const rank = mode === 'failed' ? STATUS_RANK_FAILED : STATUS_RANK_ACTIVE;
  return list.map((j, i) => ({ j, i }))
    .sort((a, b) => {
      const ra = rank[a.j.status] ?? 99;
      const rb = rank[b.j.status] ?? 99;
      if (ra !== rb) return ra - rb;
      return a.i - b.i; // stable within same rank
    })
    .map(x => x.j);
}

// Per-job tween bookkeeping (RAF for smooth ring + bar fill)
const jobTweens = new Map();      // id -> { shown, raf, last }

// Many-mode threshold (matches the design)
const MANY_THRESHOLD = 6;

const i18n = (typeof window !== 'undefined' && window.WV2N_I18N) ? window.WV2N_I18N : null;
function t(key, vars) {
  if (!i18n) return key;
  return i18n.t(key, vars);
}
function tHtml(key, vars) {
  if (!i18n) return t(key, vars);
  return i18n.tHtml(key, vars);
}

// Reads settings and returns them; the caller decides whether to install them.
//
// Assigning the global here meant a stale invocation still reverted the
// effective NAS even when its result was refused for painting: the connection
// chip stayed correct while the next jobs poll quietly queried the old NAS.
// Guarding the paint was never enough — the mutation had to be gated too.
async function readSettingsFromStorage() {
  return chrome.storage.sync.get([
    'nasEndpoint', 'apiKey', 'nasOutputSubdir', 'nasProfiles', 'activeProfileId',
    'uiLanguage', 'uiTheme', 'jobSort',
    'hiddenMode', 'hiddenModeUrlTemplate',
    'trustedCdnSuffixes',
    // useBrowserSide drives the play-first lock, the bulk-skip
    // filter, and the mode-badge in the header. Was missing
    // from this list — references treated it as undefined, which
    // happens to coincide with the default-on semantics, so the
    // bug stayed dormant unless the user turned the option off
    // (in which case sidepanel kept hiding non-playing tiles
    // even though NAS-direct doesn't need play-first).
    'useBrowserSide',
  ]);
}

// Installs a snapshot as the current settings. Separated from the read so a
// caller that has been superseded can drop its result instead of applying it.
function applySettingsSnapshot(snapshot) {
  settings = snapshot || {};
  if (settings.jobSort && JOB_SORT_CYCLE.includes(settings.jobSort)) {
    jobSort = settings.jobSort;
  } else {
    // Migrate stale value (e.g., legacy 'time' mode) → default 'failed' so failed jobs sort first.
    jobSort = 'failed';
  }
  applyHiddenModeVisibility();
  renderProfileSwitcher();
  return settings;
}

async function loadSettingsFromStorage() {
  return applySettingsSnapshot(await readSettingsFromStorage());
}

// connection.toml can be edited without updating a saved profile. Do not
// label custom credentials or a different output folder as that saved NAS.
function profileMatchesSettings(profile, snapshot) {
  return profile && profile.id === snapshot.activeProfileId
    && (profile.endpoint || '') === (snapshot.nasEndpoint || '')
    && (profile.apiKey || '') === (snapshot.apiKey || '')
    && (profile.subdir || '') === (snapshot.nasOutputSubdir || '');
}

function renderProfileSwitcher() {
  const select = document.getElementById('profileSelect');
  if (!select) return;
  const profiles = Array.isArray(settings.nasProfiles)
    ? settings.nasProfiles.filter(p => p && typeof p.id === 'string' && p.id) : [];
  const active = profiles.find(p => profileMatchesSettings(p, settings));
  const options = profiles.map(p => {
    const option = document.createElement('option');
    option.value = p.id;
    option.textContent = p.name || shortHost(p.endpoint || '') || p.id;
    return option;
  });
  if (!active) {
    const current = document.createElement('option');
    current.value = '';
    current.textContent = t(settings.nasEndpoint ? 'profile.custom' : 'profile.empty');
    current.disabled = true;
    options.unshift(current);
  }
  select.replaceChildren(...options);
  select.value = active ? active.id : '';
  select.disabled = profileSwitchPending || profiles.length === 0;
  select.setAttribute('aria-busy', String(profileSwitchPending));
  select.title = select.selectedOptions[0]?.textContent || '';
  const label = document.getElementById('profileLabel');
  if (label) label.textContent = t('profile.label');
  const manage = document.getElementById('manageProfilesBtn');
  if (manage) manage.textContent = t(profiles.length ? 'profile.manage' : 'profile.add');
  const folder = document.getElementById('profileFolder');
  if (folder) {
    folder.textContent = settings.nasEndpoint
      ? t('profile.folder', { path: '/downloads' + (settings.nasOutputSubdir ? '/' + settings.nasOutputSubdir : '') })
      : t('profile.setupHint');
    folder.title = folder.textContent;
  }
  renderDestinationSummary();
}

function renderDestinationSummary() {
  const details = document.getElementById('destinationDetails');
  const summary = document.getElementById('destinationSummary');
  if (details && summary) summary.title = t(details.open ? 'profile.collapse' : 'profile.expand');
  const toggleText = document.getElementById('destinationToggleText');
  if (details && toggleText) toggleText.textContent = t(details.open ? 'profile.collapseShort' : 'profile.expandShort');
  const name = document.getElementById('profileCompactName');
  const select = document.getElementById('profileSelect');
  if (name && select) {
    name.textContent = select.selectedOptions[0]?.textContent || '';
    name.title = name.textContent;
  }
  const compactStatus = document.getElementById('profileCompactStatus');
  const connection = document.getElementById('connectionStatus');
  if (compactStatus && connection) {
    const state = ['connected', 'disconnected', 'checking'].find(s => connection.classList.contains(s)) || 'checking';
    compactStatus.dataset.state = state;
    compactStatus.textContent = t(`status.${state}`);
    compactStatus.title = connection.title || '';
  }
}

// This preference belongs to the local panel layout, not to a NAS profile.
function initDestinationDisclosure() {
  const details = document.getElementById('destinationDetails');
  if (!details) return Promise.resolve();
  const key = 'destinationCollapsed';
  let collapsed = !details.open;
  let userChanged = false;
  let saveQueue = Promise.resolve();
  const initiallyOpen = details.open;
  details.addEventListener('toggle', () => {
    renderDestinationSummary();
    if (collapsed === !details.open) return;
    collapsed = !details.open;
    userChanged = true;
    const value = collapsed;
    // Serialize rapid toggles so an older write cannot win on reopening.
    saveQueue = saveQueue.then(() => chrome.storage.local.set({ [key]: value }))
      .catch(() => { /* The current panel still works when storage is unavailable. */ });
  });
  return chrome.storage.local.get(key).then(stored => {
    // A slow startup read must not undo a click that already changed the UI.
    if (userChanged || details.open !== initiallyOpen) return;
    collapsed = stored[key] !== false;
    details.open = !collapsed;
    renderDestinationSummary();
  }).catch(() => { /* Default to the current expanded/collapsed state. */ });
}

function setProfileFeedback(message, isError = false) {
  const feedback = document.getElementById('profileFeedback');
  if (!feedback) return;
  feedback.textContent = message;
  feedback.hidden = !message;
  feedback.classList.toggle('error', isError);
}

async function switchProfile(profileId) {
  if (profileSwitchPending || !profileId) return false;
  profileSwitchPending = true;
  // Keep showing the actual destination until storage confirms the change.
  renderProfileSwitcher();
  setProfileFeedback(t('profile.switching'));
  try {
    // Another options page may have edited or removed this profile since
    // the dropdown was populated. Resolve its current data before writing.
    const snapshot = await readSettingsFromStorage();
    const profile = Array.isArray(snapshot.nasProfiles)
      ? snapshot.nasProfiles.find(p => p && p.id === profileId) : null;
    if (!profile) throw new Error('profile unavailable');
    if (!profileMatchesSettings(profile, snapshot)) {
      // Same atomic mirror contract as the options page, consumed by the SW.
      await chrome.storage.sync.set({
        nasEndpoint: profile.endpoint || '',
        apiKey: profile.apiKey || '',
        nasOutputSubdir: profile.subdir || '',
        activeProfileId: profile.id,
      });
    }
    setProfileFeedback(t('profile.switched', { name: profile.name || shortHost(profile.endpoint || '') }));
    return true;
  } catch (_) {
    setProfileFeedback(t('profile.failed'), true);
    return false;
  } finally {
    profileSwitchPending = false;
    renderProfileSwitcher();
    // Reconcile deleted profiles and failed writes through the guarded read.
    checkConnection().catch(() => {});
  }
}


// Parse the comma- or newline-separated trustedCdnSuffixes input
// into a clean string[]. The strict matcher in background.js trims,
// lowercases, and strips leading dots at match time, so this is
// mainly for storage hygiene + dedup, plus pulling the hostname out
// when the user pastes a full URL.
function parseTrustedCdnSuffixesInput(raw) {
  return sidepanelCore.parseTrustedCdnSuffixesInput(raw);
}

function applyModeBadge() {
  const badge = document.getElementById('modeBadge');
  if (!badge) return;
  const on = !settings || settings.useBrowserSide !== false;
  badge.hidden = !on;
  // Title (tooltip) stays static — set in HTML — so no need to
  // localize per render. The visible text key is fixed and short
  // enough that running it through t() each time is a no-op
  // unless the user changes locale.
  const txt = document.getElementById('modeBadgeText');
  if (txt) txt.textContent = t('header.browserMode');
}

function populateTrustedCdnInput() {
  const input = document.getElementById('trustedCdnSuffixes');
  if (!input) return;
  const list = settings && settings.trustedCdnSuffixes;
  input.value = Array.isArray(list) ? list.join(', ') : '';
}

function updateTrustedCdnCount() {
  const el = document.getElementById('trustedCdnCount');
  if (!el) return;
  const list = settings && settings.trustedCdnSuffixes;
  const n = Array.isArray(list) ? list.length : 0;
  el.textContent = n > 0 ? `(${n})` : '';
}

async function saveTrustedCdnInput() {
  const input = document.getElementById('trustedCdnSuffixes');
  if (!input) return;
  const trustedCdnSuffixes = parseTrustedCdnSuffixesInput(input.value || '');
  settings.trustedCdnSuffixes = trustedCdnSuffixes;
  await chrome.storage.sync.set({ trustedCdnSuffixes });
  updateTrustedCdnCount();
  // Re-render detected tiles so per-tile trust badges update.
  if (typeof renderDetectedUrls === 'function') {
    renderDetectedUrls({ keepPulse: false });
  }
}

// Derive the exact hostname from a URL for the per-tile "+" trust
// button. We intentionally store the full host rather than guessing
// an eTLD+1 from the last two labels: without a Public Suffix List,
// hosts like `cdn.example.co.uk` would collapse to the dangerously
// broad `co.uk`. The matcher still treats entries as suffixes, so a
// user can manually widen the trust boundary in the textbox when they
// really mean to trust a whole CDN suffix.
//
// Returns null when "+" trust would be meaningless: malformed URL,
// IP literal (gate rejects regardless of trust list), single-label
// host (e.g. localhost — also rejected by gate).
function deriveTrustedCdnSuffix(urlOrHost) {
  return sidepanelCore.deriveTrustedCdnSuffix(urlOrHost);
}

// Pure JS twin of background.js's `_wv2nasMatchesTrustedCdnSuffix`.
// Sidepanel can't call into the SW directly, so we duplicate the
// strict-suffix matcher here for "is this host already covered?"
// rendering decisions. Both helpers MUST stay in lockstep — same
// rules (exact-or-dotted-suffix, lowercase, leading-dot tolerant).
function hostMatchesAnyTrustedSuffix(host, suffixes) {
  return sidepanelCore.hostMatchesAnyTrustedSuffix(host, suffixes);
}

async function trustCdnFromUrl(url) {
  const suffix = deriveTrustedCdnSuffix(url);
  if (!suffix) return false;
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return false; }
  const current = Array.isArray(settings.trustedCdnSuffixes)
    ? settings.trustedCdnSuffixes.slice()
    : [];
  if (hostMatchesAnyTrustedSuffix(host, current)) return false; // already covered
  current.push(suffix);
  settings.trustedCdnSuffixes = current;
  await chrome.storage.sync.set({ trustedCdnSuffixes: current });
  populateTrustedCdnInput();
  updateTrustedCdnCount();
  return true;
}

function applyJobSortLabel() {
  const labelEl = document.getElementById('sortBtnLabel');
  const btn = document.getElementById('sortBtn');
  const key = `sort.${jobSort}`;
  if (labelEl) labelEl.textContent = t(key);
  if (btn) btn.setAttribute('title', t('sort.tooltip'));
}

async function cycleJobSort() {
  const idx = JOB_SORT_CYCLE.indexOf(jobSort);
  jobSort = JOB_SORT_CYCLE[(idx + 1) % JOB_SORT_CYCLE.length];
  applyJobSortLabel();
  // Force re-render with new order: clear list so renderJobs rebuilds in sort order.
  const listElement = document.getElementById('recentJobsList');
  if (listElement) listElement.innerHTML = '';
  renderJobs();
  try { await chrome.storage.sync.set({ jobSort }); } catch (_) {}
}

function applyUiLanguage() {
  if (i18n) {
    i18n.setLanguage((settings.uiLanguage || '').trim());
  }
  localizeStaticText();
}

function localizeStaticText() {
  const validationLabel = document.getElementById('validateUnmatchedLabel');
  if (validationLabel) validationLabel.textContent = t('validation.label');
  const validationOption = document.getElementById('validateUnmatchedOption');
  if (validationOption) validationOption.title = t('validation.help');
  renderProfileSwitcher();
  const refreshBtn = document.getElementById('refreshBtn');
  if (refreshBtn) refreshBtn.setAttribute('title', t('btn.refresh.title'));
  const settingsBtn = document.getElementById('settingsBtn');
  if (settingsBtn) settingsBtn.setAttribute('title', t('btn.settings.title'));
  const themeBtn = document.getElementById('themeToggleBtn');
  if (themeBtn) themeBtn.setAttribute('title', t('btn.theme.title'));

  const detectedTitle = document.getElementById('detectedVideosTitle');
  if (detectedTitle) detectedTitle.textContent = t('section.detectedVideos');
  const clearHistoryBtn = document.getElementById('clearHistoryBtn');
  if (clearHistoryBtn) {
    clearHistoryBtn.textContent = t('history.clear');
    clearHistoryBtn.setAttribute('title', t('history.tooltip'));
  }
  const recentTitle = document.getElementById('recentDownloadsTitle');
  if (recentTitle) recentTitle.textContent = t('section.recentDownloads');

  const searchInput = document.getElementById('searchInput');
  if (searchInput) searchInput.setAttribute('placeholder', t('toolbar.filter'));

  applyJobSortLabel();

  const statusText = document.getElementById('statusText');
  if (statusText && (statusText.textContent === 'Checking...' || statusText.textContent === '')) {
    statusText.textContent = t('status.checking');
  }

  // Empty states (initial render of either list)
  const detectedList = document.getElementById('detectedUrlsList');
  if (detectedList && detectedList.querySelector('.empty-state') && detectedUrls.length === 0) {
    renderDetectedUrls();
  }
  const jobsList = document.getElementById('recentJobsList');
  if (jobsList && jobsList.querySelector('.empty-state') && jobs.length === 0) {
    renderJobs();
  }
}

// ---------- Theme ----------
function applyTheme(next) {
  theme = next === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
}

async function setTheme(next) {
  applyTheme(next);
  try {
    await chrome.storage.sync.set({ uiTheme: theme });
  } catch (_) { /* ignore */ }
}

// ---------- Update banner ----------
// The extension is sideloaded (GitHub Release zip), so Chrome never
// auto-updates it. background.js polls GitHub's latest-release API on a
// throttle; asking for the status here is what actually triggers a check
// when the window has elapsed, and we surface a dismissable reminder when
// the installed version is behind.
function initUpdateBanner() {
  chrome.runtime.sendMessage({ action: 'getUpdateStatus' }, (response) => {
    if (chrome.runtime.lastError) return;
    const status = response && response.status;
    if (!status || !status.updateAvailable || !status.latestVersion) return;
    showUpdateBannerFor(status).catch(() => {});
  });
}

async function showUpdateBannerFor(status) {
  const banner = document.getElementById('updateBanner');
  const text = document.getElementById('updateBannerText');
  const link = document.getElementById('updateBannerLink');
  const dismissBtn = document.getElementById('updateBannerDismiss');
  if (!banner || !text || !link || !dismissBtn) return;

  let dismissedVersion = null;
  try {
    const stored = await chrome.storage.local.get(['updateBannerDismissedVersion']);
    dismissedVersion = stored.updateBannerDismissedVersion || null;
  } catch (_) { /* ignore */ }
  if (dismissedVersion === status.latestVersion) return;

  text.textContent = t('update.banner.text', { version: `v${status.latestVersion}` });
  link.textContent = t('update.banner.download');
  link.href = status.releaseUrl || 'https://github.com/asdfghj1237890/WebVideo2NAS/releases/latest';
  dismissBtn.setAttribute('title', t('update.banner.dismiss'));
  // onclick (not addEventListener) so a re-shown banner doesn't stack handlers.
  dismissBtn.onclick = async () => {
    banner.hidden = true;
    try {
      await chrome.storage.local.set({ updateBannerDismissedVersion: status.latestVersion });
    } catch (_) { /* ignore */ }
  };
  banner.hidden = false;
}

// ---------- First-run coach strip ----------
// Shares chrome.storage.local's 'onboardingCompleted' with the options page:
// one onboarding, three surfaces. Every step is read off state that is
// already rendered, so the strip keeps no bookkeeping of its own.
const ONBOARDING_FLAG = 'onboardingCompleted';
// Steps 3 and 4 of the options checklist happen here, not there. They were
// labelled "tracked in the side panel" while nothing was actually tracked, so
// they could never leave that state — a checklist with two steps permanently
// unfinishable. These record them.
//
// Separate from ONBOARDING_FLAG on purpose: that one conflates "the user
// dismissed onboarding" with "the user finished it", which is fine for
// deciding whether to show the strip and useless for saying whether a step
// was done.
const SIDE_PANEL_OPENED_FLAG = 'onboardingSidePanelOpened';
const FIRST_SEND_FLAG = 'onboardingFirstSendDone';
// Assume finished until storage says otherwise, so a storage failure stays
// quiet instead of coaching a user who has been here for months.
let onboardingDone = true;
// Whether the first-send flag is already on disk, so a send does not rewrite
// it every time.
let firstSendRecorded = false;

async function initOnboardingCoach() {
  try {
    const stored = await chrome.storage.local.get([ONBOARDING_FLAG, FIRST_SEND_FLAG]);
    onboardingDone = !!(stored && stored[ONBOARDING_FLAG]);
    firstSendRecorded = !!(stored && stored[FIRST_SEND_FLAG]);
  } catch (_) {
    onboardingDone = true;
  }
  // Opening the panel is step 3. Written once — a repeat write on every open
  // would be noise, and storage.onChanged fires for it.
  try {
    const seen = await chrome.storage.local.get([SIDE_PANEL_OPENED_FLAG]);
    if (!(seen && seen[SIDE_PANEL_OPENED_FLAG])) {
      await chrome.storage.local.set({ [SIDE_PANEL_OPENED_FLAG]: true });
    }
  } catch (_) { /* the strip still works without it */ }

  const dismiss = document.getElementById('onbCoachDismiss');
  // onclick, not addEventListener — a re-init must not stack handlers.
  if (dismiss) dismiss.onclick = () => { finishOnboarding({ completed: false }); };
  const action = document.getElementById('onbCoachAction');
  if (action) action.onclick = () => { chrome.runtime.openOptionsPage(); };
  refreshOnboardingCoach();
}

// The flag is shared with the options page, and both pages are routinely open
// at once: install opens options, and step 3 sends the user to this panel. A
// value read only at init means dismissing onboarding in one page leaves the
// other still coaching, which is exactly what the dismiss button promises not
// to do. Named rather than inlined in the listener so a test can drive it.
function applyOnboardingFlagChange(areaName, changes) {
  if (areaName !== 'local' || !changes || !changes.onboardingCompleted) return false;
  onboardingDone = !!changes.onboardingCompleted.newValue;
  refreshOnboardingCoach();
  return true;
}

// completed:true means the user actually sent something; false means they
// dismissed the strip. Both hide it, only one is evidence that step 4 happened.
// Records the first confirmed send.
//
// This is a fact about what the user did, so it is written where the send is
// confirmed — not inside refreshOnboardingCoach, which returns early once
// onboarding is marked done. Hanging it there made the flag unwritable for
// anyone who had dismissed the strip or completed onboarding once, leaving
// checklist step 4 permanently unfinishable. A fact must not be conditional on
// the UI that happens to display it.
async function recordFirstSend() {
  if (firstSendRecorded) return;
  firstSendRecorded = true;
  try {
    await chrome.storage.local.set({ [FIRST_SEND_FLAG]: true });
  } catch (_) {
    // Allow a retry on the next send rather than swallowing it for good.
    firstSendRecorded = false;
  }
}

async function finishOnboarding({ completed = false } = {}) {
  onboardingDone = true;
  const el = document.getElementById('onbCoach');
  if (el) el.hidden = true;
  const patch = { [ONBOARDING_FLAG]: true };
  if (completed) patch[FIRST_SEND_FLAG] = true;
  try { await chrome.storage.local.set(patch); } catch (_) { /* ignore */ }
}

function refreshOnboardingCoach() {
  const el = document.getElementById('onbCoach');
  if (!el) return;
  if (onboardingDone) { el.hidden = true; return; }

  // Completion means this user drove a send from this panel. jobs[] is the
  // NAS's history, which a fresh install pointed at an existing NAS would
  // inherit — that is remote state, not evidence the user did the thing.
  if (sentUrls.size > 0) { finishOnboarding({ completed: true }); return; }

  const chip = document.getElementById('connectionStatus');
  const connected = !!chip && chip.classList.contains('connected');
  let key = 'onboarding.coach.step3';
  let showAction = false;
  if (!connected) {
    key = 'onboarding.coach.step1';
    showAction = true;
  } else if (detectedUrls.length === 0) {
    key = 'onboarding.coach.step2';
  }

  const textEl = document.getElementById('onbCoachText');
  if (textEl) textEl.textContent = t(key);
  const actionEl = document.getElementById('onbCoachAction');
  if (actionEl) {
    actionEl.textContent = t('onboarding.coach.step1.action');
    actionEl.hidden = !showAction;
  }
  const dismiss = document.getElementById('onbCoachDismiss');
  if (dismiss) dismiss.title = t('onboarding.coach.dismiss');
  el.hidden = false;
}

// ---------- Init ----------
document.addEventListener('DOMContentLoaded', async () => {
  await loadSettingsFromStorage();
  applyTheme(settings.uiTheme || 'dark');
  applyUiLanguage();
  populateTrustedCdnInput();
  updateTrustedCdnCount();
  applyModeBadge();

  // Wire everything the user needs when the NAS is unreachable *before* the
  // first network wait. The coach strip exists for exactly the user whose NAS
  // is not answering yet, so gating its handlers behind a jobs fetch inverted
  // the feature: the worse the connection, the less likely the guidance
  // appeared. A hung /api/jobs used to stall DOMContentLoaded here, leaving
  // the strip hidden with no dismiss or settings handler attached — and
  // onboardingDone defaults to true, so nothing later could reveal it either.
  setupEventListeners();
  initDestinationDisclosure();
  initUpdateBanner();
  initOnboardingCoach();

  checkConnection();
  loadDetectedUrls();
  // Not awaited: the list renders empty until it lands, and the poll retries.
  loadRecentJobs().catch(() => { /* surfaced by the connection chip */ });

  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.action === 'detectedUrlsUpdated') {
      if (activeTabId != null && message.tabId === activeTabId) {
        loadDetectedUrls();
      }
    } else if (message && message.action === 'browserJobProgress') {
      handleBrowserJobProgress(message);
    }
  });
});

function handleBrowserJobProgress(message) {
  const idStr = String(message.jobId || '');
  if (!idStr) return;
  // Progress is only meaningful against the NAS that produced it. Without the
  // scope, one NAS's counters land on the other's row whenever both were
  // restored from the same database backup.
  const key = nasIdentity.browserJobKey(message.nasScope, idStr);
  if (!key) return;
  const total = Number(message.total) || 0;
  const done = Number(message.done) || 0;
  const percent = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  const transferTimings = normalizeBrowserTransferTimings(message.transferTimings);
  const concurrency = Number.isInteger(Number(message.concurrency))
    ? Number(message.concurrency)
    : null;
  const live = mergeLiveBrowserProgress(liveBrowserProgress.get(key), {
    done, total, percent, transferTimings, concurrency,
  });
  liveBrowserProgress.set(key, live);

  const job = jobs.find((j) => String(j.id) === idStr && jobKeyFor(j) === key);
  if (!job) return;
  const acceptsLiveProgress = BROWSER_LIVE_RETAIN_STATUSES.has(job.status);
  if (acceptsLiveProgress) {
    // Promote browser_pending → browser_uploading once the first segment
    // lands. Later browser/finalize/pending phases remain monotonic.
    if (job.status === 'browser_pending') job.status = 'browser_uploading';
    job.progress = Math.max(Number(job.progress) || 0, live.percent);
  } else {
    // A late runtime event may arrive after the API poll painted a worker or
    // terminal state. Keep diagnostics, but never overwrite API progress.
    live.terminal = true;
  }
  if (live.transferTimings) job.browserTransferTimings = live.transferTimings;
  if (live.concurrency) job.browserConcurrency = live.concurrency;

  const itemEl = document.getElementById(rowDomId(job));
  if (!itemEl) return;
  const oldStatus = itemEl.dataset.status;
  itemEl.dataset.status = job.status;
  itemEl.dataset.progress = String(job.progress);
  const needsTransferRender = !!browserTransferMeta(job)
    !== !!itemEl.querySelector('[data-browser-transfer]');
  if (shouldFullRender(oldStatus, job.status) || needsTransferRender) {
    itemEl.innerHTML = getJobInnerHtml(job);
    bindJobEvents(itemEl, job);
  } else {
    updateJobElement(itemEl, job);
  }
  if (isActiveStatus(job.status) && !jobProgressIsStale(job)) startTween(itemEl, key, job.progress);
  else {
    stopTween(key);
    if (isActiveStatus(job.status)) applyRing(itemEl, key, job.progress);
  }
}

function normalizeBrowserTransferTimings(value) {
  if (!value || typeof value !== 'object') return null;
  const normalizeStage = (stage) => {
    if (!stage || typeof stage !== 'object') return null;
    const number = (key) => {
      const parsed = Number(stage[key]);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    };
    return {
      bytes: number('bytes'),
      attemptedBytes: number('attemptedBytes'),
      requests: number('requests'),
      failures: number('failures'),
      cancelled: number('cancelled'),
      inFlight: number('inFlight'),
      requestMs: number('requestMs'),
      activeMs: number('activeMs'),
      mbPerSecond: number('mbPerSecond'),
    };
  };
  const cdn = normalizeStage(value.cdn);
  const nas = normalizeStage(value.nas);
  return cdn && nas ? { cdn, nas } : null;
}

function mergeTransferStage(previous, incoming) {
  if (!previous) return incoming;
  if (!incoming) return previous;
  const cumulativeKeys = [
    'bytes', 'attemptedBytes', 'requests', 'failures', 'cancelled',
    'requestMs', 'activeMs',
  ];
  const merged = {};
  for (const key of cumulativeKeys) {
    merged[key] = Math.max(Number(previous[key]) || 0, Number(incoming[key]) || 0);
  }
  // inFlight may legitimately fall. Only accept it from a snapshot whose
  // cumulative counters dominate the previous one; stale events cannot make
  // a finished transfer look active again.
  const incomingIsFresh = cumulativeKeys.every(
    (key) => (Number(incoming[key]) || 0) >= (Number(previous[key]) || 0),
  );
  merged.inFlight = incomingIsFresh
    ? Number(incoming.inFlight) || 0
    : Number(previous.inFlight) || 0;
  merged.mbPerSecond = merged.activeMs > 0
    ? (merged.bytes / (1024 * 1024)) / (merged.activeMs / 1000)
    : 0;
  return merged;
}

function mergeLiveBrowserProgress(previous, incoming) {
  const normalizedIncoming = normalizeBrowserTransferTimings(incoming && incoming.transferTimings);
  if (!previous) {
    return {
      done: Number(incoming && incoming.done) || 0,
      total: Number(incoming && incoming.total) || 0,
      percent: Number(incoming && incoming.percent) || 0,
      transferTimings: normalizedIncoming,
      concurrency: Number(incoming && incoming.concurrency) || null,
      updatedAt: Number(incoming && (incoming.updatedAt || incoming.ts)) || Date.now(),
      terminal: !!(incoming && incoming.terminal),
      failed: !!(incoming && incoming.failed),
    };
  }
  const previousTimings = normalizeBrowserTransferTimings(previous.transferTimings);
  const done = Math.max(Number(previous.done) || 0, Number(incoming && incoming.done) || 0);
  const total = Math.max(Number(previous.total) || 0, Number(incoming && incoming.total) || 0);
  const computedPercent = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  const transferTimings = previousTimings && normalizedIncoming
    ? {
        cdn: mergeTransferStage(previousTimings.cdn, normalizedIncoming.cdn),
        nas: mergeTransferStage(previousTimings.nas, normalizedIncoming.nas),
      }
    : (normalizedIncoming || previousTimings);
  return {
    done,
    total,
    percent: Math.max(Number(previous.percent) || 0, Number(incoming && incoming.percent) || 0, computedPercent),
    transferTimings,
    concurrency: Math.max(
      Number(previous.concurrency) || 0,
      Number(incoming && incoming.concurrency) || 0,
    ) || null,
    updatedAt: Math.max(
      Number(previous.updatedAt) || 0,
      Number(incoming && (incoming.updatedAt || incoming.ts)) || Date.now(),
    ),
    terminal: !!(previous.terminal || (incoming && incoming.terminal)),
    // Terminal failure is sticky. A delayed PROGRESS event carries no failed
    // bit and must not turn a completed failure back into an active transfer.
    failed: !!(previous.failed || (incoming && incoming.failed)),
  };
}

async function mergePersistedBrowserTransferSnapshots() {
  const sessionStorage = typeof chrome !== 'undefined'
    && chrome.storage
    && chrome.storage.session;
  if (!sessionStorage || typeof sessionStorage.get !== 'function') return;
  try {
    const stored = await sessionStorage.get(BROWSER_TRANSFER_SNAPSHOT_KEY);
    const snapshots = stored && stored[BROWSER_TRANSFER_SNAPSHOT_KEY];
    if (!snapshots || typeof snapshots !== 'object') return;
    for (const [storedKey, snapshot] of Object.entries(snapshots)) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      // Entries written before identity carried a NAS name none, so there is
      // no honest way to attribute them. Dropping beats guessing the current
      // scope and reviving the contamination this key exists to prevent.
      if (nasIdentity.isLegacyBrowserJobKey(storedKey)) continue;
      const snapshotTs = Number(snapshot.ts) || 0;
      const snapshotTtl = snapshot.terminal
        ? TERMINAL_BROWSER_TRANSFER_TTL_MS
        : LIVE_BROWSER_PROGRESS_TTL_MS;
      if (snapshotTs > 0 && Date.now() - snapshotTs > snapshotTtl) {
        continue;
      }
      // storedKey is already NAS-qualified; the map uses the same shape.
      const current = liveBrowserProgress.get(storedKey);
      liveBrowserProgress.set(storedKey, mergeLiveBrowserProgress(current, {
        done: snapshot.done,
        total: snapshot.total,
        percent: snapshot.percent,
        concurrency: snapshot.concurrency,
        transferTimings: snapshot.transferTimings,
        ts: snapshotTs,
        terminal: snapshot.terminal,
        failed: snapshot.failed,
      }));
    }
  } catch (error) {
    // storage.session is unavailable in some test/older browser contexts;
    // live runtime messages still provide progress in that case.
    console.warn('Failed to load browser transfer snapshots:', error);
  }
}

function mergeBrowserJobWithLive(apiJob, live, previousJob) {
  if (!live) return apiJob;
  const merged = { ...apiJob };
  const apiStillInBrowserTransfer = apiJob.status === 'browser_pending'
    || apiJob.status === 'browser_uploading'
    || apiJob.status === 'browser_finalizing';
  if (live.terminal && live.failed && apiStillInBrowserTransfer) {
    // The offscreen transfer has definitively stopped. The abort request may
    // be waiting for NAS connectivity, so its API row can temporarily remain
    // in a browser_* state; do not render that terminal snapshot as uploading.
    merged.status = 'failed';
  } else {
    const candidates = [apiJob.status, previousJob && previousJob.status, 'browser_uploading']
      .filter((status) => Object.prototype.hasOwnProperty.call(BROWSER_JOB_PHASE, status));
    if (candidates.length > 0) {
      merged.status = candidates.reduce((latest, status) => (
        BROWSER_JOB_PHASE[status] > BROWSER_JOB_PHASE[latest] ? status : latest
      ));
    }
  }
  merged.progress = Math.max(
    Number(apiJob.progress) || 0,
    Number(previousJob && previousJob.progress) || 0,
    Number(live.percent) || 0,
  );
  if (live.transferTimings) merged.browserTransferTimings = live.transferTimings;
  if (live.concurrency) merged.browserConcurrency = live.concurrency;
  return merged;
}

function mergeBrowserTransferOnly(apiJob, live) {
  const merged = { ...apiJob };
  if (live && live.transferTimings) merged.browserTransferTimings = live.transferTimings;
  if (live && live.concurrency) merged.browserConcurrency = live.concurrency;
  return merged;
}

function compactTransferRate(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0) return '0';
  return rate < 10 ? rate.toFixed(2) : rate.toFixed(1);
}

function browserTransferMeta(job) {
  const timings = normalizeBrowserTransferTimings(job && job.browserTransferTimings);
  const hasActivity = (stage) => (
    stage.bytes > 0
    || stage.attemptedBytes > 0
    || stage.requests > 0
    || stage.failures > 0
    || stage.cancelled > 0
    || stage.inFlight > 0
  );
  if (!timings || (!hasActivity(timings.cdn) && !hasActivity(timings.nas))) return null;
  const toMb = (bytes) => (bytes / (1024 * 1024)).toFixed(1);
  const toSeconds = (ms) => (ms / 1000).toFixed(1);
  const concurrency = Number(job && job.browserConcurrency) || 0;
  const stageTitle = (stageKey, stage) => t('job.transfer.detail', {
    stage: t(`job.transfer.stage.${stageKey}`),
    mb: toMb(stage.bytes),
    attemptedMb: toMb(stage.attemptedBytes),
    active: toSeconds(stage.activeMs),
    request: toSeconds(stage.requestMs),
    requests: stage.requests,
    failures: stage.failures,
    cancelled: stage.cancelled,
    inFlight: stage.inFlight,
  });
  const cdnLabel = t('job.transfer.stage.cdn');
  const nasLabel = t('job.transfer.stage.nas');
  const stages = [['cdn', cdnLabel], ['nas', nasLabel]].map(([key, label]) => ({
    label,
    // No timing sample is unknown, rather than a measured zero rate.
    rate: timings[key].activeMs > 0 ? `${compactTransferRate(timings[key].mbPerSecond)} MB/s` : '—',
    elapsed: `${toSeconds(timings[key].activeMs)}s`,
  }));
  return {
    stages,
    // Keep the two wall clocks visible instead of hiding them in the hover /
    // expanded diagnostics. `activeMs` measures elapsed wall time with at
    // least one request in that stage, so parallel requests are not summed.
    label: `${cdnLabel} ${compactTransferRate(timings.cdn.mbPerSecond)} MB/s · ${toSeconds(timings.cdn.activeMs)}s | ${nasLabel} ${compactTransferRate(timings.nas.mbPerSecond)} MB/s · ${toSeconds(timings.nas.activeMs)}s`,
    title: [
      t('job.transfer.averageHint'),
      stageTitle('cdn', timings.cdn),
      stageTitle('nas', timings.nas),
      concurrency > 0 ? t('job.transfer.concurrency', { concurrency }) : null,
      t('job.transfer.retryHint'),
    ].filter(Boolean).join(' · '),
  };
}

function transferSummaryHtml(transfer) {
  return `<span class="job-transfer-heading">${escapeHtml(t('job.transfer.average'))}</span>`
    + transfer.stages.map(stage => `<span class="job-transfer-stage">
      <span>${escapeHtml(stage.label)}</span>
      <span class="job-transfer-reading"><strong>${escapeHtml(stage.rate)}</strong><span>${escapeHtml(stage.elapsed)}</span></span>
    </span>`).join('');
}

function setupEventListeners() {
  document.getElementById('validateUnmatchedManifests')?.addEventListener('change', (event) => {
    validateUnmatchedManifests = event.target.checked === true;
    renderDetectedUrls({ keepPulse: false });
  });
  document.getElementById('settingsBtn').addEventListener('click', openSettings);
  document.getElementById('manageProfilesBtn')?.addEventListener('click', openSettings);
  document.getElementById('profileSelect')?.addEventListener('change', (event) => {
    switchProfile(event.target.value);
  });
  document.getElementById('refreshBtn').addEventListener('click', () => {
    checkConnection();
    loadDetectedUrls();
    loadRecentJobs();
  });

  // Trusted CDN suffixes — save on blur (avoid spamming chrome.storage.sync
  // writes per keystroke; sync has per-item byte quota and write rate limits).
  const trustedCdnInput = document.getElementById('trustedCdnSuffixes');
  if (trustedCdnInput) {
    trustedCdnInput.addEventListener('blur', () => {
      saveTrustedCdnInput().catch((e) =>
        console.warn('[wv2nas] failed to persist trustedCdnSuffixes:', e)
      );
    });
  }

  const themeBtn = document.getElementById('themeToggleBtn');
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      setTheme(theme === 'light' ? 'dark' : 'light');
    });
  }

  const searchInput = document.getElementById('searchInput');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      searchQuery = (e.target.value || '').toLowerCase();
      renderDetectedUrls({ keepPulse: false });
    });
  }

  const bulkBtn = document.getElementById('bulkBtn');
  if (bulkBtn) {
    bulkBtn.addEventListener('click', () => {
      // Send is now strictly "send what's selected". The Select-all toggle is
      // the only path to a bulk send, so an accidental tap can't fan out an
      // 8-job NAS submit.
      if (selected.size === 0) return;
      const items = visibleDetectedUrls();
      const target = items.filter(it => selected.has(it.url));
      bulkSend(target);
    });
  }

  const bulkSelectBtn = document.getElementById('bulkSelectBtn');
  if (bulkSelectBtn) {
    bulkSelectBtn.addEventListener('click', () => {
      const items = visibleDetectedUrls();
      if (items.length === 0) return;
      const targets = bulkSelectTargets(items);
      const allSelected = targets.every(it => selected.has(it.url));
      if (allSelected) {
        // Deselect all visible
        for (const it of items) selected.delete(it.url);
      } else {
        // Select all visible
        for (const it of targets) selected.add(it.url);
      }
      // Re-render so per-tile checkboxes / selected state visually update
      renderDetectedUrls({ keepPulse: false });
      updateBulkBar();
    });
  }

  const sortBtn = document.getElementById('sortBtn');
  if (sortBtn) {
    sortBtn.addEventListener('click', cycleJobSort);
  }
  applyJobSortLabel();

  const clearHistoryBtn = document.getElementById('clearHistoryBtn');
  if (clearHistoryBtn) clearHistoryBtn.addEventListener('click', clearDownloadHistory);

  const avSubmitBtn = document.getElementById('avSubmitBtn');
  const avInput = document.getElementById('avCodeInput');
  if (avSubmitBtn && avInput) {
    avSubmitBtn.addEventListener('click', () => submitAvTask(avInput.value));
    avInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitAvTask(avInput.value);
      }
    });
  }

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (tabId === activeTabId && changeInfo.status === 'loading') {
      resetManifestValidation();
      renderDetectedUrls({ keepPulse: false });
    }
    if (changeInfo.status === 'complete') {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0] && tabs[0].id === tabId) {
          loadDetectedUrls();
        }
      });
    }
  });

  chrome.tabs.onActivated.addListener(() => {
    loadDetectedUrls();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.detectedUrls) {
      loadDetectedUrls();
    }
    applyOnboardingFlagChange(areaName, changes);
    if (areaName === 'sync') {
      const needsUiUpdate = !!changes.uiLanguage;
      const needsConnUpdate = !!changes.nasEndpoint || !!changes.apiKey;
      const needsProfileUpdate = needsConnUpdate || !!changes.nasProfiles
        || !!changes.activeProfileId || !!changes.nasOutputSubdir;
      const needsThemeUpdate = !!changes.uiTheme;

      if (needsProfileUpdate) {
        resetManifestValidation();
        if (!profileSwitchPending) setProfileFeedback('');
        for (const key of ['nasEndpoint', 'apiKey', 'nasOutputSubdir', 'nasProfiles', 'activeProfileId']) {
          if (changes[key]) settings[key] = changes[key].newValue;
        }
        renderProfileSwitcher();
        renderDetectedUrls({ keepPulse: false });
      }

      if (needsUiUpdate) {
        settings.uiLanguage = changes.uiLanguage.newValue || '';
        applyUiLanguage();
        applyModeBadge();   // re-localize "BROWSER" label
        renderDetectedUrls({ keepPulse: false });
        const listElement = document.getElementById('recentJobsList');
        if (listElement) listElement.innerHTML = '';
        renderJobs();
      }

      if (changes.useBrowserSide) {
        // Toggling browser-side flips the play-first hide AND the
        // mode badge. Update settings cache, badge, and re-render
        // detected tiles so previously-hidden ones (or vice versa)
        // pop in/out without waiting for the next detection event.
        settings.useBrowserSide = changes.useBrowserSide.newValue;
        resetManifestValidation();
        applyModeBadge();
        renderDetectedUrls({ keepPulse: false });
      }

      if (needsThemeUpdate) {
        applyTheme(changes.uiTheme.newValue || 'dark');
      }

      if (needsConnUpdate) {
        if (changes.nasEndpoint) settings.nasEndpoint = changes.nasEndpoint.newValue || '';
        if (changes.apiKey) settings.apiKey = changes.apiKey.newValue || '';
      }

      if (needsUiUpdate || needsProfileUpdate) {
        checkConnection();
        loadRecentJobs();
      }

      if (changes.hiddenMode || changes.hiddenModeUrlTemplate) {
        if (changes.hiddenMode) settings.hiddenMode = changes.hiddenMode.newValue;
        if (changes.hiddenModeUrlTemplate) settings.hiddenModeUrlTemplate = changes.hiddenModeUrlTemplate.newValue;
        applyHiddenModeVisibility();
      }

      if (changes.trustedCdnSuffixes) {
        settings.trustedCdnSuffixes = changes.trustedCdnSuffixes.newValue;
        updateTrustedCdnCount();
        // Don't clobber a field the user is currently editing.
        const input = document.getElementById('trustedCdnSuffixes');
        if (input && document.activeElement !== input) {
          populateTrustedCdnInput();
        }
        // Refresh tile trust badges (a "+" elsewhere may have just
        // covered some of the visible tiles).
        if (typeof renderDetectedUrls === 'function') {
          renderDetectedUrls({ keepPulse: false });
        }
      }
    }
  });
}

function openSettings() {
  chrome.runtime.openOptionsPage();
}

// ---------- Connection ----------
function connectionReasonFromResponse(response) {
  if (!response) return '';
  if (response.status === 401) return t('options.status.invalidApiKey');
  if (response.status === 404) return t('options.status.apiNotFound');
  return `HTTP ${response.status}${response.statusText ? `: ${response.statusText}` : ''}`;
}

function connectionReasonFromError(error) {
  if (!error) return '';
  if (error.name === 'AbortError') return t('error.timeout.type');
  const msg = (error && error.message) ? String(error.message) : String(error);
  if (msg.includes('Failed to fetch') || msg.includes('NetworkError')) {
    return t('options.status.cannotReach');
  }
  return msg;
}

// /api/health already had a 5s bound; the job endpoints did not, so an
// unresponsive NAS left those requests outstanding for as long as the socket
// stayed open. Longer than the health check because a job list is real work,
// short enough that a dead NAS surfaces as an error instead of silence.
const NAS_JOBS_TIMEOUT_MS = 10_000;

// Bounds the *headers* only. fetch() resolves as soon as the response head
// arrives, so the timer is cleared before any body is read. Fine for callers
// that only look at response.ok / status; anyone reading a body must use
// fetchJsonWithTimeout below.
async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Bounds headers *and* body under one controller. A NAS or proxy that answers
// 200 and then stalls the stream would otherwise hang the caller forever:
// fetchWithTimeout has already cleared its timer by the time .json() is
// awaited, so nothing is left to abort the read. The jobs poll runs every 2s,
// so a single stalled body would sit there while new requests stacked up
// behind it and the list never updated again.
async function fetchJsonWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    // Still inside the timer: an abort rejects the body read too. Error
    // responses are parsed as well — their detail is what gets shown to the
    // user — but a body that simply is not JSON must not mask the status.
    let data = null;
    try {
      data = await response.json();
    } catch (err) {
      // An abort is the timeout firing, not a malformed payload. Propagate it
      // so the caller sees a timed-out request rather than an empty success.
      if (controller.signal.aborted) throw err;
      data = null;
    }
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

function setConnectionState(state, label, tooltip) {
  // A successful health check does not make a failing jobs API current.
  // Only a successful jobs response clears this error.
  if (state === 'connected' && recentJobsState.error
      && recentJobsState.targetId === currentNasTarget()?.id) {
    state = 'disconnected';
    label = t('jobs.connectionFailed');
    tooltip = recentJobsState.error;
  }
  const el = document.getElementById('connectionStatus');
  const txt = document.getElementById('statusText');
  if (!el || !txt) return;
  el.classList.remove('connected', 'disconnected', 'checking');
  el.classList.add(state);
  el.title = tooltip || '';
  txt.textContent = label;
  renderDestinationSummary();
  refreshOnboardingCoach();
}

async function checkConnection() {
  // Claim the generation BEFORE the first await. loadSettingsFromStorage()
  // rewrites the shared settings object, so an older invocation whose read
  // resolves late would revert settings to its own NAS and only then open a
  // generation — arriving last would make it the newest and the guard would
  // wave it through. Ordering, not the guard, is what closes that.
  const isNewest = requestGuard.open('connection');
  const snapshot = await readSettingsFromStorage();
  // Superseded while the read was out: drop it rather than installing a NAS
  // the user has already navigated away from.
  if (!isNewest()) return;
  applySettingsSnapshot(snapshot);

  // Generation + target guard.
  //
  // Two checks can be in flight at once — the 2s job poll, the refresh button
  // and storage.onChanged all trigger one — and every line below used to read
  // the mutable global settings at *response* time. An A check finishing after
  // a switch to B therefore painted A's verdict onto B, and the reverse order
  // marked an already-verified B as unreachable.
  //
  // That is not only a cosmetic chip: the onboarding coach strip decides which
  // step to show by reading this chip's class, so a stale verdict advanced
  // onboarding for a NAS that had never answered.
  const target = currentNasTarget();
  // Layer the target check onto the generation already claimed above, rather
  // than opening a second one.
  const isCurrent = (currentTarget) =>
    isNewest() && sidepanelCore.sameNasTarget(target, currentTarget);

  if (!target) {
    setConnectionState('disconnected', t('status.notConfigured'), '');
    return;
  }

  setConnectionState('checking', t('status.checking'), target.endpoint);

  try {
    const response = await fetchWithTimeout(`${target.endpoint}/api/health`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${target.apiKey}` }
    }, 5000);

    if (!isCurrent(currentNasTarget())) return;

    if (response.ok) {
      setConnectionState('connected', shortHost(target.endpoint),
        `${target.endpoint}\n/api/health: OK`);
    } else {
      const reason = connectionReasonFromResponse(response);
      setConnectionState('disconnected',
        reason ? `${t('status.disconnected')} - ${reason}` : t('status.disconnected'),
        `${target.endpoint}\n/api/health: ${reason}`);
    }
  } catch (error) {
    if (!isCurrent(currentNasTarget())) return;
    const reason = connectionReasonFromError(error);
    setConnectionState('disconnected',
      reason ? `${t('status.disconnected')} - ${reason}` : t('status.disconnected'),
      `${target.endpoint}\n/api/health: ${reason || t('status.disconnected')}`);
  }
}

function shortHost(endpoint) {
  try {
    return new URL(endpoint).host;
  } catch (_) {
    return endpoint;
  }
}

// ---------- Detected URLs ----------
function loadDetectedUrls() {
  const seq = ++loadDetectedUrlsSeq;

  // Don't clear-and-render before the async tabs.query/sendMessage
  // round-trip — that path made the grid flash to the empty state
  // EVERY time a new URL was detected (background notifies us at
  // most once a second, but the user still saw a brief blank gap).
  // Only clear when the active tab actually changed; for same-tab
  // updates keep the existing list visible and let renderDetectedUrls
  // do an in-place swap when the response lands.
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (seq !== loadDetectedUrlsSeq) return;

    const newTabId = (tabs && tabs[0]) ? tabs[0].id : null;
    const tabChanged = newTabId !== activeTabId;
    activeTabId = newTabId;

    if (tabChanged) {
      resetManifestValidation();
      detectedUrls = [];
      deepHits = [];
      renderDetectedUrls({ keepPulse: false });
    }

    chrome.runtime.sendMessage({ action: 'getDetectedUrls', tabId: activeTabId }, (response) => {
      if (seq !== loadDetectedUrlsSeq) return;

      if (chrome.runtime.lastError) {
        detectedUrls = [];
        renderDetectedUrls({ keepPulse: false });
        return;
      }

      detectedUrls = (response && response.urls) ? response.urls : [];
      deepHits = (response && Array.isArray(response.deepHits)) ? response.deepHits : [];
      renderDetectedUrls({ keepPulse: true });
    });
  });
}

// Select-all leaves short clips out when the page also has a long video; each
// stays one tap away. A page of nothing but short clips selects them all.
function bulkSelectTargets(items) {
  const shortClips = sidepanelCore.shortClipUrls(detectedUrls);
  const wanted = items.filter(it => !shortClips.has(it.url));
  return wanted.length ? wanted : items;
}

function sortedDetectedUrls() {
  // Short clips (bumpers, adverts) go last when the page has a long video.
  const shortClips = sidepanelCore.shortClipUrls(detectedUrls);
  return detectedUrls.slice().sort((a, b) => {
    const aShort = shortClips.has(a && a.url);
    const bShort = shortClips.has(b && b.url);
    if (aShort !== bShort) return aShort ? 1 : -1;
    const aQ = getDetectedQualityNumber(a);
    const bQ = getDetectedQualityNumber(b);
    if (aQ !== bQ) return bQ - aQ;
    const aScore = Number(a && a.score) || 0;
    const bScore = Number(b && b.score) || 0;
    if (aScore !== bScore) return bScore - aScore;
    const aTs = Number(a && a.timestamp) || 0;
    const bTs = Number(b && b.timestamp) || 0;
    return bTs - aTs;
  });
}

function classifyVideoType(url) {
  const lower = String(url || '').toLowerCase();
  if (!lower) return 'VIDEO';

  // Direct extension match (most reliable).
  if (lower.includes('.m3u8')) return 'M3U8';
  if (lower.includes('.mpd')) return 'MPD';
  if (lower.includes('.mp4')) return 'MP4';
  if (lower.includes('.mov')) return 'MOV';
  if (lower.includes('.webm')) return 'WEBM';
  if (/\.ts(?:[?#/]|$)/.test(lower)) return 'TS';

  // Substring fallback (URLs may have format hints without dot).
  if (lower.includes('m3u8') || lower.includes('/hls/') || lower.includes('hls=')) return 'M3U8';
  if (lower.includes('mpd') || lower.includes('/dash/') || lower.includes('dash=')) return 'MPD';

  // Path keywords commonly used by HLS players.
  if (/\/(playlist|master|index)(?:\.|\?|$)/.test(lower)) return 'M3U8';
  if (/\/(manifest)(?:\.|\?|$)/.test(lower)) return 'MPD';

  // Query format hint.
  const m = /[?&](?:format|type|kind)=([a-z0-9]+)/.exec(lower);
  if (m) {
    const v = m[1];
    if (v === 'hls' || v === 'm3u8') return 'M3U8';
    if (v === 'dash' || v === 'mpd') return 'MPD';
    if (v === 'mp4') return 'MP4';
  }

  return 'VIDEO';
}

function deriveTitle(urlInfo, idx) {
  const videoType = (urlInfo.detectedFormat || classifyVideoType(urlInfo.url)).toUpperCase();
  // Prefer page title if NAS-side hasn't normalized; otherwise just videoType + idx.
  // Keep behavior consistent with previous "VIDEO #N" pattern.
  if (urlInfo.browserPlaylist) {
    return 'M3U8 · ' + t(settings.useBrowserSide === false ? 'url.enableBrowser' : 'url.browserOnly');
  }
  return `${videoType} #${idx + 1}`;
}

// Format → hue mapping. Jobs/tiles of the same format share a colour
// so the user can scan by type at a glance.
const FORMAT_HUE = {
  M3U8: 155,   // mint — HLS, most common
  MPD:  240,   // blue — DASH
  MP4:  30,    // orange — direct file
  MOV:  15,    // warm orange — direct QuickTime file (close to MP4 since both are progressive single-file)
  TS:   280,   // purple — transport stream
  WEBM: 320,   // magenta
};

// Stable hue from string → fallback for unknown / non-URL inputs.
function hashHue(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h) % 360;
}

function thumbColorForUrl(url, detectedFormat) {
  const fmt = String(detectedFormat || classifyVideoType(url)).toUpperCase();
  const isLight = theme === 'light';
  if (FORMAT_HUE[fmt] != null) {
    const hue = FORMAT_HUE[fmt];
    return isLight ? `oklch(78% 0.08 ${hue})` : `oklch(35% 0.07 ${hue})`;
  }
  // Unknown format → neutral grey so it clearly reads as "unidentified".
  return isLight ? 'oklch(80% 0.005 250)' : 'oklch(32% 0.005 250)';
}

function getDetectedQualityNumber(item) {
  const explicit = Number(item && item.qualityHeight);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return getMaxQualityNumber(item && item.url);
}

function topQualityLabel(item) {
  const explicit = Number(item && item.qualityHeight);
  const qs = Number.isFinite(explicit) && explicit > 0
    ? [`${Math.round(explicit)}p`]
    : extractQualitiesFromUrl(item && item.url);
  if (!qs.length) return null;
  const top = qs[0]; // sorted desc
  if (top === '2160p') return '4K';
  return top;
}

function uniqueQualityLabels(items) {
  const set = new Set();
  for (const it of items) {
    const top = topQualityLabel(it);
    if (top) set.add(top);
  }
  // Stable order: 4K, 1440p, 1080p, 720p, others
  const order = ['4K', '1440p', '1080p', '720p', '540p', '480p', '360p', '240p'];
  return order.filter(q => set.has(q));
}

function shouldShowDetectedToolbar(items, activeSearch = '') {
  const rows = Array.isArray(items) ? items : [];
  return !!String(activeSearch || '').trim() ||
    rows.length > MANY_THRESHOLD ||
    uniqueQualityLabels(rows).length > 1;
}

function normalizeQualityFilter() {
  if (qualityFilter === 'all') return;
  const qualities = uniqueQualityLabels(detectedUrls);
  if (!qualities.includes(qualityFilter)) {
    qualityFilter = 'all';
  }
}

// Browser-side play-first gate. HLS / DASH manifest downloads need the
// browser session's just-issued (often IP-bound, expiring-in-
// minutes) token; the page's player typically only requests it
// at the moment it calls play(). Sending before that gives the
// extension a stale URL and the segments 403. Doesn't apply to
// complete JSON DASH track pairs (their intercepted URLs are the
// auth material), MP4 (NAS-direct), or when the user has explicitly
// disabled useBrowserSide.
function shouldOfferManifestValidation() {
  return (!settings || settings.useBrowserSide !== false) && detectedUrls.some(item => {
    const format = (item.detectedFormat || classifyVideoType(item.url) || '').toUpperCase();
    return !item.directDash && !item.browserPlaylist && !item.playbackObserved && (format === 'M3U8' || format === 'MPD');
  });
}

function resetManifestValidation() {
  validateUnmatchedManifests = false;
  const input = document.getElementById('validateUnmatchedManifests');
  if (input) input.checked = false;
}

function urlInfoRequiresPlayFirst(urlInfo) {
  if (!urlInfo || !urlInfo.url) return false;
  if (urlInfo.browserPlaylist) return !urlInfo.playbackObserved;
  const browserSideOn = !settings || settings.useBrowserSide !== false;
  if (!browserSideOn) return false;
  // Manifest-less JSON DASH rows already contain the complete, freshly
  // signed video/audio URLs intercepted from the page's play-info response.
  // They are labelled MPD only for UI/routing compatibility; waiting for a
  // second matching .m4s request can deadlock after the player has buffered
  // or when Chrome attributes that request outside the tab. The play-first
  // gate is only needed for actual manifest URLs that may still be stale.
  if (urlInfo.directDash) return false;
  const fmt = (urlInfo.detectedFormat || classifyVideoType(urlInfo.url) || '').toUpperCase();
  if (fmt !== 'M3U8' && fmt !== 'MPD') return false;
  // This is an explicit, temporary side-panel choice, not a page play event.
  // The background validates the selected manifest before creating a NAS job.
  if (validateUnmatchedManifests) return false;
  // Otherwise only observed playback lifts the gate.
  //
  // It used to also lift for isNowPlaying — a click-match heuristic — and for
  // isLive. Neither is evidence a token was minted. The gate exists precisely
  // because IP- and cookie-bound CDN tokens are issued when the page's player
  // starts, so unlocking on "the user clicked something that looks like this"
  // let a send go out against a URL that was never made fetchable. isLive is a
  // property of the stream, not of playback, and a live manifest needs the
  // same token as any other.
  return !urlInfo.playbackObserved;
}

function visibleDetectedUrls() {
  normalizeQualityFilter();
  let items = sortedDetectedUrls();
  if (qualityFilter !== 'all') {
    items = items.filter(it => topQualityLabel(it) === qualityFilter);
  }
  if (searchQuery) {
    items = items.filter(it => String(it.url || '').toLowerCase().includes(searchQuery));
  }
  // Keep play-first-gated HLS/DASH candidates visible. The send action
  // stays locked until playback starts, but hiding the tiles made the UI
  // look contradictory ("4 on this page" while the section showed 0).
  return items;
}

function renderDetectedUrls(opts) {
  opts = opts || {};
  const listElement = document.getElementById('detectedUrlsList');
  if (!listElement) return;
  refreshOnboardingCoach();
  // Reconcile a disappeared resolution before painting its selected chip.
  normalizeQualityFilter();

  const total = detectedUrls.length;
  const isMany = total > MANY_THRESHOLD;
  const showToolbar = shouldShowDetectedToolbar(detectedUrls, searchQuery);

  // Pane ratio: dynamic based on detected count.
  //   0       → empty-state height only
  //   1-3     → 35% (recent dominates)
  //   4-6     → 50% (default split)
  //   7+      → 60% (more grid space)
  const body = document.querySelector('.body');
  if (body) {
    body.classList.toggle('detected-empty', total === 0);
    body.classList.toggle('detected-few',   total >= 1 && total <= 3);
    body.classList.toggle('detected-many',  total >= 7);
  }

  // Header count badge
  const countBadge = document.getElementById('detectedCountBadge');
  const countText = document.getElementById('detectedCountText');
  if (countBadge && countText) {
    if (total > 0) {
      countBadge.hidden = false;
      countText.textContent = t('header.onPage', { n: total });
    } else {
      countBadge.hidden = true;
    }
  }

  // Toolbar visibility + chips
  const toolbar = document.getElementById('toolbar');
  if (toolbar) toolbar.hidden = !showToolbar;
  if (showToolbar) renderQualityChips();

  // Grid density
  listElement.classList.toggle('dense', isMany);

  // Browser mode holds streams until the page's player has started. That was
  // only ever said in a tooltip on a disabled button, which is exactly where a
  // user who does not know the rule will not look. Say it in the pane, and
  // only while it is actually blocking something.
  const validationOption = document.getElementById('validateUnmatchedOption');
  if (validationOption) validationOption.hidden = !shouldOfferManifestValidation();
  const playFirstHint = document.getElementById('playFirstHint');
  if (playFirstHint) {
    const blocked = detectedUrls.some((u) => urlInfoRequiresPlayFirst(u));
    playFirstHint.hidden = !blocked;
    if (blocked) {
      // The short line. empty.playFirst.title was written for exactly this
      // surface and never wired up; the long version stays on the send
      // button's tooltip, where explaining why belongs.
      const text = document.getElementById('playFirstHintText');
      if (text) text.textContent = t('empty.playFirst.title');
    }
  }

  // Section count suffix
  const visible = visibleDetectedUrls();
  const suffix = document.getElementById('detectedCountSuffix');
  if (suffix) {
    let s = String(visible.length);
    if (qualityFilter !== 'all') s += ' · ' + qualityFilter;
    suffix.textContent = s;
  }

  // Empty state
  if (total === 0) {
    const hasDeepHits = Array.isArray(deepHits) && deepHits.length > 0;
    listElement.innerHTML = `
      <div class="empty-state">
        <p>${escapeHtml(t(hasDeepHits ? 'empty.deepDetected.title' : 'empty.noVideos.title'))}</p>
        <p class="hint">${escapeHtml(t(hasDeepHits ? 'empty.deepDetected.hint' : 'empty.noVideos.hint'))}</p>
      </div>
    `;
    selected.clear();
    updateBulkBar();
    prevDetectedIds = new Set();
    return;
  }

  // total > 0 but `visible` is empty — search/quality filter ate
  // everything. Leave the grid blank; the toolbar chip + search box
  // show why.
  if (visible.length === 0) {
    listElement.innerHTML = '';
  }

  // Prune selected/sent entries that no longer exist
  const allIds = new Set(detectedUrls.map(d => d.url));
  for (const id of Array.from(selected)) {
    if (!allIds.has(id)) selected.delete(id);
  }
  for (const id of Array.from(sentUrls)) {
    if (!allIds.has(id)) sentUrls.delete(id);
  }

  // Determine which IDs are "new" since last render — they get pulse animation
  const seenIds = new Set(visible.map(it => it.url));
  const isNew = (url) => firstRenderDone && opts.keepPulse !== false && !prevDetectedIds.has(url);

  // Build tile HTML
  const focusedTileUrl = document.activeElement?.classList?.contains('tile')
    ? document.activeElement.dataset.url : null;
  const shortClips = sidepanelCore.shortClipUrls(detectedUrls);
  const html = visible.map((urlInfo, index) => {
    const url = urlInfo.url;
    const hasIp = containsIpAddress(url);
    const videoType = (urlInfo.detectedFormat || classifyVideoType(url)).toUpperCase();
    const isSel = selected.has(url);
    const isSent = sentUrls.has(url);
    const isShortClip = shortClips.has(url);
    const newClass = isNew(url) ? ' pulse' : '';
    const selClass = isSel ? ' selected' : '';
    const sentClass = isSent ? ' sent' : '';
    const interactClass = isMany ? ' selectable' : '';
    const shortClass = isShortClip ? ' short-clip' : '';
    const title = deriveTitle(urlInfo, index)
      + (urlInfo.hlsSegmentHint ? ` · ${t('validation.fragment')}` : '')
      + (isShortClip ? ` · ${t('url.shortClip')}` : '');
    const tone = thumbColorForUrl(url, urlInfo.detectedFormat);
    const top = topQualityLabel(urlInfo);
    // Two different facts, and they had been sharing one badge that said LIVE.
    //
    // isLive means the manifest has no ENDLIST — an actual live stream.
    // isNowPlaying is a click-match heuristic with a ten-minute window: the
    // user clicked something whose URL resembles this one. It is not evidence
    // that anything is playing, so a 7-second VOD ad on a page still showing
    // its age gate was being labelled LIVE.
    //
    // ACTIVE means segments are arriving now, so it reads lastSegmentAt rather
    // than playbackObserved.
    //
    // playbackObserved is set on the first matching segment and never cleared,
    // which makes it "was ever fetched" — an advert that preloaded once and
    // stopped kept the badge lit indefinitely. The timestamp was already being
    // recorded, and background.js already uses a 30s window under the name
    // ACTIVE_SEGMENT_WINDOW_MS for exactly this question.
    //
    // The play-first gate deliberately keeps using playbackObserved: it asks
    // whether a token was ever minted for this URL, and a token does not
    // un-mint when the stream goes quiet.
    const isLiveStream = !!urlInfo.isLive;
    const lastSegmentAt = Number(urlInfo.lastSegmentAt) || 0;
    const segmentAge = lastSegmentAt > 0 ? Date.now() - lastSegmentAt : Infinity;
    const isStreamActive = !isLiveStream
      && segmentAge >= 0
      && segmentAge <= ACTIVE_SEGMENT_WINDOW_MS;

    // Browser-side play-first gate: keep the candidate visible, but
    // lock sending until the page's player has started and issued the
    // fresh per-session token.
    const requiresPlayFirst = urlInfoRequiresPlayFirst(urlInfo);
    const playFirstClass = requiresPlayFirst ? ' play-first-blocked' : '';

    const thumbnail = urlInfo.thumbnail || null;
    // Trust-CDN button state. Hide entirely when the URL host is an
    // IP literal / single-label / unparseable (gate rejects regardless,
    // so a "trust" action would do nothing useful).
    const trustUrl = urlInfo.mediaOrigin || url;
    const trustSuffix = deriveTrustedCdnSuffix(trustUrl);
    let trustHostLower = null;
    if (trustSuffix) {
      try { trustHostLower = new URL(trustUrl).hostname.toLowerCase(); } catch (_) {}
    }
    const trustAlreadyCovered = trustHostLower && hostMatchesAnyTrustedSuffix(
      trustHostLower, settings && settings.trustedCdnSuffixes,
    );
    return `
      <div class="tile${newClass}${selClass}${sentClass}${interactClass}${playFirstClass}${shortClass}"
           ${isMany ? `tabindex="0" role="checkbox" aria-checked="${isSel}" aria-label="${escapeHtml(title)}"` : ''}
           data-url="${escapeHtml(url)}"
           data-page="${escapeHtml(urlInfo.pageUrl || '')}"
           style="--idx:${index}">
        <div class="thumb-wrap">
          <div class="thumb" style="background:${tone}">
            ${thumbnail ? `<img class="thumb-img" src="${escapeHtml(thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
            <span class="thumb-label">${escapeHtml(videoType)}</span>
            ${top ? `<span class="thumb-quality">${escapeHtml(top)}</span>` : ''}
            ${(isLiveStream || isStreamActive) ? `
              <span class="thumb-live">
                <span class="live-dot"></span>
                <span class="live-text">${isLiveStream ? 'LIVE' : 'ACTIVE'}</span>
              </span>
            ` : ''}
            ${isMany && requiresPlayFirst ? `
              <span class="thumb-play-first"
                    title="${escapeHtml(t('url.playFirst.tooltip'))}"
                    aria-label="${escapeHtml(t('url.playFirst.tooltip'))}">
                <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M5 3l9 5-9 5V3z" fill="currentColor"/>
                </svg>
              </span>
            ` : ''}
          </div>
          ${isMany ? `
            <span class="sel-dot" aria-hidden="true">
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                   stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 8.5l3.5 3.5L13 5"/>
              </svg>
            </span>
          ` : `
            <button class="send-btn${requiresPlayFirst ? ' play-first-blocked' : ''}" type="button"
                    title="${escapeHtml(requiresPlayFirst
                      ? t('url.playFirst.tooltip')
                      : (isSent ? t('url.sentResend') : t('url.sendToNas')))}"
                    ${requiresPlayFirst ? 'disabled aria-disabled="true"' : 'data-action="send"'}
                    data-url="${escapeHtml(url)}"
                    data-page="${escapeHtml(urlInfo.pageUrl || '')}">
              <span class="send-icon icon-arrow" aria-hidden="true">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                     stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                  ${requiresPlayFirst
                    /* Play-triangle icon when blocked, so the disabled state
                       reads as "press play first" instead of a generic ban. */
                    ? '<path d="M5 3l9 5-9 5V3z" fill="currentColor" stroke="none"/>'
                    : '<path d="M3 8h10M9 4l4 4-4 4"/>'}
                </svg>
              </span>
              <span class="send-icon icon-check" aria-hidden="true">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                     stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M3 8.5l3.5 3.5L13 5"/>
                </svg>
              </span>
            </button>
          `}
          ${trustSuffix ? `
            <button class="trust-cdn-btn${trustAlreadyCovered ? ' is-trusted' : ''}"
                    type="button"
                    ${trustAlreadyCovered ? 'disabled aria-pressed="true"' : 'data-action="trust-cdn"'}
                    data-url="${escapeHtml(trustUrl)}"
                    data-suffix="${escapeHtml(trustSuffix)}"
                    aria-label="${escapeHtml(trustAlreadyCovered
                      ? `${trustSuffix} is already in trusted CDNs`
                      : `Add ${trustSuffix} to trusted CDNs`)}"
                    title="${escapeHtml(trustAlreadyCovered
                      ? `trusted: ${trustSuffix}`
                      : `+ trust ${trustSuffix} (browser-side cross-site)`)}">
              ${trustAlreadyCovered ? '✓' : '+'}
            </button>
          ` : ''}
        </div>
        ${hasIp ? `
          <details class="ip-warn">
            <summary class="ip-warn-summary">
              <span class="ip-warn-icon" aria-hidden="true">!</span>
              <span class="ip-warn-title">${escapeHtml(t('url.ipWarning.title'))}</span>
              <span class="ip-warn-expand" aria-hidden="true">▶</span>
            </summary>
            <div class="ip-warn-body">${tHtml('url.ipWarning.body')}</div>
          </details>
        ` : ''}
        <div class="tile-body">
          <div class="tile-title" title="${escapeHtml(url)}">${escapeHtml(title)}</div>
          <div class="tile-meta" title="${escapeHtml(url)}">${buildMetaLine(urlInfo)}</div>
        </div>
      </div>
    `;
  }).join('');

  listElement.innerHTML = html;

  // Tile interactions
  listElement.querySelectorAll('.tile').forEach(tile => {
    if (isMany) {
      tile.addEventListener('keydown', (e) => {
        if (e.target !== tile || (e.key !== ' ' && e.key !== 'Enter')) return;
        e.preventDefault();
        toggleSelect(tile.dataset.url, tile);
      });
      tile.addEventListener('click', (e) => {
        // Allow clicks on internal buttons to pass through (we have none in many-mode)
        if (e.target.closest('button')) return;
        const url = tile.dataset.url;
        toggleSelect(url, tile);
      });
      // The detection poll replaces tiles every five seconds. Keep keyboard
      // focus on the same video so a refresh does not interrupt selection.
      if (tile.dataset.url === focusedTileUrl) tile.focus({ preventScroll: true });
    }
  });

  listElement.querySelectorAll('[data-action="send"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const url = btn.dataset.url;
      const pageUrl = btn.dataset.page;
      const tile = btn.closest('.tile');
      flyToNAS(tile, url, pageUrl);
    });
  });

  listElement.querySelectorAll('[data-action="trust-cdn"]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const url = btn.dataset.url;
      if (!url) return;
      const added = await trustCdnFromUrl(url);
      if (added) {
        // Re-render so the clicked tile (and any siblings on the same
        // suffix) flip to the "already trusted" state.
        renderDetectedUrls({ keepPulse: false });
      }
    });
  });

  // Hide broken thumbnail images so the placeholder color/label shows through.
  listElement.querySelectorAll('.thumb-img').forEach(img => {
    img.addEventListener('error', () => img.remove(), { once: true });
  });

  // Strip pulse class after animation so future re-renders don't re-trigger it
  setTimeout(() => {
    listElement.querySelectorAll('.tile.pulse').forEach(el => el.classList.remove('pulse'));
  }, 2400);

  prevDetectedIds = seenIds;
  firstRenderDone = true;
  updateBulkBar();
}

function renderQualityChips() {
  const el = document.getElementById('qualityChips');
  if (!el) return;
  el.setAttribute('aria-label', t('toolbar.quality'));
  const focusedQuality = document.activeElement?.closest?.('#qualityChips .chip')?.dataset.q;

  const qualities = uniqueQualityLabels(detectedUrls);
  const all = ['all', ...qualities];

  el.innerHTML = all.map(q => {
    const count = q === 'all' ? detectedUrls.length :
      detectedUrls.filter(d => topQualityLabel(d) === q).length;
    const active = qualityFilter === q ? ' active' : '';
    const label = q === 'all' ? t('chip.all') : q;
    const countMarkup = q === 'all' ? '' : `<span class="chip-count">${count}</span>`;
    return `<button class="chip${active}" data-q="${escapeHtml(q)}" type="button" aria-pressed="${qualityFilter === q}">${escapeHtml(label)}${countMarkup}</button>`;
  }).join('');

  el.querySelectorAll('.chip').forEach(c => {
    c.addEventListener('click', () => {
      qualityFilter = c.dataset.q;
      renderDetectedUrls({ keepPulse: false });
    });
    if (c.dataset.q === focusedQuality) c.focus({ preventScroll: true });
  });
}

function toggleSelect(url, tileEl) {
  if (selected.has(url)) {
    selected.delete(url);
    if (tileEl) tileEl.classList.remove('selected');
  } else {
    selected.add(url);
    if (tileEl) tileEl.classList.add('selected');
  }
  if (tileEl) tileEl.setAttribute('aria-checked', String(selected.has(url)));
  updateBulkBar();
}

function updateBulkBar() {
  const bar = document.getElementById('bulkBar');
  const line1 = document.getElementById('bulkLine1');
  const line2 = document.getElementById('bulkLine2');
  const btn = document.getElementById('bulkBtn');
  const btnText = document.getElementById('bulkBtnText');
  const selBtn = document.getElementById('bulkSelectBtn');
  const selBtnText = document.getElementById('bulkSelectBtnText');
  if (!bar) return;

  const total = detectedUrls.length;
  const isMany = total > MANY_THRESHOLD;
  bar.hidden = !isMany;
  if (!isMany) return;

  const selCount = selected.size;
  const visible = visibleDetectedUrls();
  const allVisibleSelected = visible.length > 0 && visible.every(it => selected.has(it.url));

  if (line1) {
    line1.textContent = selCount > 0
      ? t('bulk.selected', { n: selCount })
      : t('bulk.detected', { n: total });
  }
  if (line2) {
    if (qualityFilter !== 'all' && selCount === 0) {
      line2.textContent = `${visible.length} · ${qualityFilter}`;
    } else {
      line2.textContent = '';
    }
  }
  // Send button: only active when something is selected. No more "send all N"
  // shortcut — bulk send requires explicit Select-all click first.
  if (btn) btn.disabled = selCount === 0;
  if (btnText) {
    btnText.textContent = selCount > 0
      ? t('bulk.sendSelected', { n: selCount })
      : t('bulk.sendDisabled');
  }
  // Toggle: "Select all" → "Clear" once everything visible is selected.
  if (selBtnText) {
    selBtnText.textContent = allVisibleSelected
      ? t('bulk.clearAll')
      : t('bulk.selectAll', { n: visible.length });
  }
  if (selBtn) selBtn.disabled = visible.length === 0;
}

// ---------- Send to NAS (single + bulk + flight ghost) ----------
async function flyToNAS(tileEl, url, pageUrl, sendContext) {
  // Fire the actual NAS submission FIRST, before any visuals. Previously
  // sendToNAS lived inside a 700 ms setTimeout (the fly-ghost animation),
  // which created a window where the request could be lost: if the user
  // closed the sidepanel during the animation, Chrome killed the JS context
  // and the queued setTimeout never fired → silent drop. Same for the
  // bulkSend path where the LAST tile's real send was ~1.4 s after the
  // click. Fire-then-animate guarantees the request is in flight by the
  // time the animation even starts. Do not mark the URL as sent until the
  // background confirms that NAS accepted it: submission errors used to
  // leave a permanent green/sent tile even though no task existed.
  const sendPromise = sendToNAS(url, pageUrl, sendContext);
  selected.delete(url);
  updateBulkBar();

  if (!tileEl) {
    const result = await sendPromise;
    if (result && result.success) {
      sentUrls.add(url);
      recordFirstSend();
      refreshOnboardingCoach();
    } else {
      sentUrls.delete(url);
      selected.add(url);
      updateBulkBar();
    }
    return result;
  }

  const target = document.getElementById('recentHeader');
  const a = tileEl.getBoundingClientRect();
  const b = target ? target.getBoundingClientRect() : null;

  const ghost = document.createElement('div');
  ghost.className = 'flight-ghost';
  ghost.style.left = a.left + 'px';
  ghost.style.top = a.top + 'px';
  ghost.style.width = a.width + 'px';
  ghost.style.height = a.height + 'px';
  const tone = thumbColorForUrl(url);
  ghost.style.background = tone;
  document.body.appendChild(ghost);

  // Hide the original immediately for the shrink-out illusion.
  tileEl.classList.add('sending');

  if (b) {
    const dx = (b.left + 18) - a.left;
    const dy = (b.top + 14) - a.top;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        ghost.style.transform = `translate(${dx}px, ${dy}px) scale(0.15)`;
        ghost.style.opacity = '0';
      });
    });
  } else {
    ghost.style.opacity = '0';
  }

  const animationDone = new Promise((resolve) => {
    setTimeout(() => {
      ghost.remove();
      resolve();
    }, 700);
  });

  const result = await sendPromise;
  await animationDone;
  if (result && result.success) {
    sentUrls.add(url);
    recordFirstSend();
    refreshOnboardingCoach();
    if (tileEl && tileEl.parentNode) {
      tileEl.classList.remove('sending');
      tileEl.classList.add('sent');
    }
  } else {
    sentUrls.delete(url);
    selected.add(url);
    if (tileEl && tileEl.parentNode) {
      tileEl.classList.remove('sending');
      tileEl.classList.remove('sent');
    }
    updateBulkBar();
  }
  return result;
}

function bulkSend(items) {
  if (!items || items.length === 0) return;
  // Filter out HLS / DASH items that haven't been played yet — same
  // gate as the per-tile send button. Many-mode users can still
  // SELECT them (so the count badge reflects everything), but the
  // bulk send skips the not-ready ones and toasts how many were
  // skipped so the user knows to press play and retry.
  const ready = [];
  let skipped = 0;
  for (const it of items) {
    if (urlInfoRequiresPlayFirst(it)) skipped += 1;
    else ready.push(it);
  }
  if (skipped > 0) {
    showToast(t('url.playFirst.bulkSkipped', { n: skipped }));
  }
  if (ready.length === 0) {
    selected.clear();
    setTimeout(updateBulkBar, 50);
    return;
  }
  // Stagger the visual sends so each tile gets its own flight; cap concurrency.
  const list = ready.slice();
  const sendContext = { tabId: activeTabId, validateUnmatchedManifest: validateUnmatchedManifests };
  const step = Math.max(40, Math.min(120, Math.floor(800 / list.length)));
  list.forEach((it, i) => {
    setTimeout(() => {
      const tile = document.querySelector(`.tile[data-url="${cssEscape(it.url)}"]`);
      if (tile) {
        flyToNAS(tile, it.url, it.pageUrl, sendContext);
      } else {
        sendToNAS(it.url, it.pageUrl, sendContext);
      }
    }, i * step);
  });
  selected.clear();
  setTimeout(updateBulkBar, 50);
}

function cssEscape(s) {
  if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
  return String(s).replace(/["\\]/g, '\\$&');
}

// Send a message to the background SW with retry on transient MV3 errors.
// "Receiving end does not exist" → SW listener not yet registered (cold start
// race after Chrome unloads the SW). "The message port closed before a
// response was received" → SW died mid-handler. Both are recoverable by
// resending after a brief delay; without retry, bulk sends from multiple
// tabs silently dropped 1–2 of N requests because the first message arrived
// during SW boot.
async function sendMessageWithRetry(payload, maxAttempts = 4) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch (err) {
      lastErr = err;
      const msg = (err && err.message) || String(err);
      const transient =
        msg.includes('Receiving end does not exist') ||
        msg.includes('message port closed') ||
        msg.includes('Extension context invalidated');
      if (!transient || attempt === maxAttempts) throw err;
      // Exponential backoff: 50, 150, 350 ms — total ≤ 550 ms before giving up.
      await new Promise(r => setTimeout(r, 50 * (2 ** (attempt - 1)) + Math.floor(Math.random() * 50)));
    }
  }
  throw lastErr;
}

async function sendToNAS(url, pageUrl, context) {
  // Preserve the user's explicit choice and source tab across storage awaits,
  // bulk staggering, navigation and settings changes.
  const intent = context || { tabId: activeTabId, validateUnmatchedManifest: validateUnmatchedManifests };
  const validationRequested = intent.validateUnmatchedManifest === true;
  const sourceTabId = intent.tabId;
  await loadSettingsFromStorage();

  if (!settings.nasEndpoint || !settings.apiKey) {
    showToast(t('alert.configureFirst'));
    chrome.runtime.openOptionsPage();
    return { success: false, error: t('alert.configureFirst') };
  }

  try {
    // Immediate feedback: browser-side JSON DASH first installs DNR rules,
    // probes both track lengths, initializes NAS staging, and may then upload
    // for minutes. Waiting for the background response before showing any UI
    // made a valid click look dead.
    showToast(t('toast.sending'));
    // Don't pass the active tab's title — in a multi-tab session the active
    // tab may not be the tab this URL came from, leading to mismatched titles.
    // Background looks up the title that was captured when this URL was first
    // detected (getStoredPageTitle) and falls back to a placeholder if
    // missing. We still pass i18n-aware fallback so the language matches.
    //
    // tabId anchors the captured-header substitution to this exact tab.
    // Without it, sending from tab B/C in a same-site multi-tab session
    // could rewrite the URL to tab A's video (origin-prefix scoring leak).
    const response = await sendMessageWithRetry({
      action: 'sendToNAS',
      url: url,
      title: t('video.untitled'),
      pageUrl: pageUrl || '',
      tabId: sourceTabId,
      validateUnmatchedManifest: validationRequested,
    });
    if (!response || response.success !== true) {
      throw new Error((response && response.error) || t('toast.failedToSend'));
    }
    setTimeout(loadRecentJobs, 2000);
    return { success: true, response };
  } catch (error) {
    console.error('sendToNAS message failed after retries:', error);
    const detail = error && error.message && error.message !== t('toast.failedToSend')
      ? `: ${error.message}` : '';
    showToast(`${t('toast.failedToSend')}${detail}`);
    return {
      success: false,
      error: error && error.message ? error.message : String(error),
    };
  }
}

// ---------- Jobs ----------

// Single-flight guard for the periodic poll.
//
// Every loadRecentJobs() call opens a new generation on the 'jobs' stream, and
// the response checks it to discard an older overlapping poll. Driving that from an
// unconditional 2s interval turned it against itself: a NAS answering slower
// than the interval had its in-flight request superseded by the very next
// tick, so each response arrived to find the sequence moved on and was dropped
// as stale. The list then stopped updating entirely — the slower the NAS, the
// more certainly nothing rendered — while the 10s bound let roughly five
// requests pile up at once and add to the load.
//
// A tick that lands while a request is still out is now skipped. Explicit
// callers (the refresh button, a profile change, post-cancel) keep calling
// loadRecentJobs directly: those genuinely mean "replace what is in flight",
// which is what opening a new generation is for.
let recentJobsInFlight = null;
let recentJobsState = { targetId: null, lastSuccessAt: null, error: null };

function jobProgressIsStale(job) {
  return !!recentJobsState.error && jobTargetOf(job)?.id === recentJobsState.targetId;
}

function renderJobsUpdateNotice() {
  const failed = !!recentJobsState.error
    && recentJobsState.targetId === currentNasTarget()?.id;
  const notice = document.getElementById('jobsUpdateNotice');
  if (notice) {
    notice.hidden = !failed;
    if (failed) {
      const time = recentJobsState.lastSuccessAt == null ? ''
        : new Date(recentJobsState.lastSuccessAt).toLocaleTimeString();
      notice.textContent = t(time ? 'jobs.stale' : 'jobs.unavailable', { time });
      notice.title = recentJobsState.error;
    }
  }
  const list = document.getElementById('recentJobsList');
  if (list) list.classList.toggle('jobs-stale', failed);
}

// The NAS that served the most recent jobs list. Only a fallback for a row
// that somehow carries no target of its own.
let jobsTarget = null;

// Which NAS served a given row.
//
// Pinning settings at click time was too late: storage.onChanged rewrites
// settings the moment a profile changes, while old rows stay rendered and
// clickable until a new list loads. But a single snapshot-wide source is not
// enough either, because the merge below deliberately retains a previous
// snapshot's active browser rows for up to the live-progress TTL. After
// switching A to B, the list holds B's rows *and* retained A rows, and one
// shared source silently re-attributed the retained ones to B.
//
// Stamp each row instead. Retained rows keep the source they were fetched
// with, so a row always cancels against the NAS that actually owns it —
// otherwise the DELETE either does nothing or, when both NAS were restored
// from the same database backup, irreversibly cancels the wrong job.
// A row's identity, namespaced by the NAS that owns it. Rows retained across
// a profile switch keep their own target, so this stays correct even when the
// list holds two NAS at once.
function jobKeyFor(job) {
  const target = jobTargetOf(job);
  return target ? nasIdentity.browserJobKey(target.scope, job.id) : null;
}

// A row's DOM id.
//
// Two NAS restored from the same database backup produce rows with the same
// job id, and the merge can render both at once. Sharing one DOM node makes
// them fight over it — and the cancel button bound to that node then acts on
// whichever row happened to be found first. Encoded because the composite key
// contains characters that are not valid raw in an id.
function rowDomId(job) {
  return 'job-' + encodeURIComponent(jobKeyFor(job) || String(job.id));
}

function withJobTarget(job, target) {
  if (job && target) job.__nasTarget = target;
  return job;
}

function jobTargetOf(job) {
  return (job && job.__nasTarget && job.__nasTarget.id) ? job.__nasTarget : null;
}

let historyClearInFlight = false;

function buildHistoryClearSnapshot(apiJobs) {
  const snapshot = { created_through: '', unfinished_job_ids: [], failed_job_ids: [] };
  for (const job of apiJobs) {
    // The API emits naive UTC ISO timestamps. Preserve microseconds when
    // finding and returning the newest created_at, without converting to Date.
    if (typeof job.created_at === 'string' && job.created_at > snapshot.created_through) {
      snapshot.created_through = job.created_at;
    }
    if (!['completed', 'failed', 'cancelled'].includes(job.status)) {
      snapshot.unfinished_job_ids.push(String(job.id));
    } else if (job.status === 'failed') {
      snapshot.failed_job_ids.push(String(job.id));
    }
  }
  return snapshot;
}

async function clearDownloadHistory() {
  if (historyClearInFlight) return;
  const target = currentNasTarget();
  if (!target) {
    showToast(t('toast.nasNotConfigured'));
    return;
  }
  if (recentJobsState.targetId !== target.id || recentJobsState.lastSuccessAt == null) {
    showToast(t('jobs.unavailable.short'));
    return;
  }
  // Bind confirmation to the last complete snapshot for this NAS.
  const snapshot = recentJobsState.clearSnapshot;
  if (!snapshot) { showToast(t('history.unsupported')); return; }
  if (!snapshot.created_through) { showToast(t('history.empty')); return; }
  const button = document.getElementById('clearHistoryBtn');
  historyClearInFlight = true;
  if (button) button.disabled = true;
  try {
    if (!window.confirm(t('history.confirm', { nas: target.endpoint }))) return;
    if (currentNasTarget()?.id !== target.id) return;
    const { response, data } = await fetchJsonWithTimeout(
      `${target.endpoint}/api/history/clear`,
      { method: 'POST', headers: { 'Authorization': `Bearer ${target.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(snapshot) },
      NAS_JOBS_TIMEOUT_MS,
    ).catch(() => { throw new Error(t('history.networkError')); });
    if (!response.ok) {
      throw new Error(response.status === 404
        ? t('history.unsupported')
        : connectionReasonFromResponse(response));
    }
    if (!Number.isInteger(data?.cleared) || data.cleared < 0) {
      throw new Error(t('history.invalidResponse'));
    }
    if (currentNasTarget()?.id !== target.id) return;
    // Invalidate an older poll before refreshing so it cannot repaint cleared rows.
    requestGuard.open('jobs');
    if (recentJobsInFlight) await recentJobsInFlight;
    if (currentNasTarget()?.id !== target.id) return;
    await pollRecentJobs();
    if (currentNasTarget()?.id !== target.id) return;
    showToast(data.cleared ? t('history.cleared', { count: data.cleared }) : t('history.empty'));
  } catch (error) {
    if (currentNasTarget()?.id === target.id) showToast(error.message || t('history.networkError'));
  } finally {
    historyClearInFlight = false;
    if (button) button.disabled = false;
  }
}

function pollRecentJobs() {
  if (recentJobsInFlight) return recentJobsInFlight;
  recentJobsInFlight = loadRecentJobs()
    .catch(() => { /* failures surface through the connection chip */ })
    .finally(() => { recentJobsInFlight = null; });
  return recentJobsInFlight;
}

async function loadRecentJobs() {
  const target = currentNasTarget();
  const isCurrent = requestGuard.begin('jobs', target);
  await mergePersistedBrowserTransferSnapshots();
  if (!target) {
    // A configuration removed during this await must not clear a newer NAS.
    if (currentNasTarget()) return;
    recentJobsState = { targetId: null, lastSuccessAt: null, error: null };
    jobs = [];
    jobsTarget = null;
    renderJobs();
    return;
  }
  if (!isCurrent(currentNasTarget())) return;
  if (recentJobsState.targetId !== target.id) {
    recentJobsState = { targetId: target.id, lastSuccessAt: null, error: null };
    renderJobsUpdateNotice();
  }

  try {
    const { response, data: apiJobs } = await fetchJsonWithTimeout(
      `${target.endpoint}/api/jobs?limit=20&include_active=true`,
      { headers: { 'Authorization': `Bearer ${target.apiKey}` } },
      NAS_JOBS_TIMEOUT_MS,
    );

    if (!response.ok) throw new Error(connectionReasonFromResponse(response));
    if (!Array.isArray(apiJobs) || apiJobs.some(job => !job || job.id == null || typeof job.status !== 'string')) {
      throw new Error(t('jobs.invalidResponse'));
    }
    // Newest poll only, and only while it still describes the current NAS.
    if (isCurrent(currentNasTarget())) {
      jobsTarget = target;
      // A transfer may advance while the API request is in flight. Merge the
      // SW-persisted snapshot again so this poll cannot paint an older value.
      await mergePersistedBrowserTransferSnapshots();
      if (!isCurrent(currentNasTarget())) return;

      const previousJobs = jobs;
      // Indexed by NAS + id. With bare ids, B's rows suppressed retention of
      // A's still-active ones, and a B row could pick up A's previous state as
      // its own — undoing the isolation the rest of this keying provides.
      const previousByKey = new Map(previousJobs.map(
        (job) => [jobKeyFor(job) || String(job.id), job]));
      const apiKeys = new Set(apiJobs.map(
        (job) => nasIdentity.browserJobKey(target.scope, String(job.id))));
      const now = Date.now();
      // Polling is not liveness. Drop stale client-only overlays before they
      // can promote an API browser_pending row or revive old progress.
      for (const [id, live] of Array.from(liveBrowserProgress.entries())) {
        const ttl = live.terminal
          ? TERMINAL_BROWSER_TRANSFER_TTL_MS
          : LIVE_BROWSER_PROGRESS_TTL_MS;
        if (now - (Number(live.updatedAt) || 0) > ttl) {
          liveBrowserProgress.delete(id);
        }
      }
      const mergedJobs = [];
      for (const apiJob of apiJobs) {
        let job = apiJob;
        const idStr = String(job.id);
        // This response came from `target`, so its rows own that NAS's
        // progress entries and no others.
        const apiKey = nasIdentity.browserJobKey(target.scope, idStr);
        const live = liveBrowserProgress.get(apiKey);
        if (live && BROWSER_LIVE_RETAIN_STATUSES.has(apiJob.status)) {
          job = mergeBrowserJobWithLive(apiJob, live, previousByKey.get(apiKey));
        } else if (live) {
          // Keep final transfer diagnostics on downstream/terminal API rows,
          // but never let the browser snapshot override their status/progress.
          job = mergeBrowserTransferOnly(apiJob, live);
          if (!live.terminal) {
            live.terminal = true;
            live.updatedAt = now;
          }
        }
        mergedJobs.push(withJobTarget(job, target));
      }

      // Older servers may still truncate active rows. Retain their live
      // overlays briefly, but trust a complete active snapshot: an absent
      // row on this NAS is no longer unfinished (possibly outside history).
      const completeActiveSnapshot = response.headers?.get('X-WV2N-Active-Jobs') === 'complete';
      for (const previousJob of previousJobs) {
        const previousKey = jobKeyFor(previousJob) || String(previousJob.id);
        if (apiKeys.has(previousKey)) continue;
        if (completeActiveSnapshot && jobTargetOf(previousJob)?.scope === target.scope) continue;
        // A retained row belongs to whichever NAS served it, which after a
        // profile switch is not the one this poll asked.
        const live = liveBrowserProgress.get(jobKeyFor(previousJob));
        if (!live) continue;
        if (now - (Number(live.updatedAt) || 0) <= LIVE_BROWSER_PROGRESS_TTL_MS
            && BROWSER_LIVE_RETAIN_STATUSES.has(previousJob.status)) {
          // Read the target before merging: the merge builds a new object, and
          // this row is NOT from the response we just received.
          const retainedTarget = jobTargetOf(previousJob) || target;
          mergedJobs.push(withJobTarget(
            mergeBrowserJobWithLive(previousJob, live, previousJob),
            retainedTarget,
          ));
        }
      }
      for (const [id, live] of Array.from(liveBrowserProgress.entries())) {
        const ttl = live.terminal
          ? TERMINAL_BROWSER_TRANSFER_TTL_MS
          : LIVE_BROWSER_PROGRESS_TTL_MS;
        if (now - (Number(live.updatedAt) || 0) > ttl) {
          liveBrowserProgress.delete(id);
        }
      }
      jobs = mergedJobs;
      recentJobsState = {
        targetId: target.id, lastSuccessAt: Date.now(), error: null,
        // Use NAS rows directly. Retained rows from other profiles and
        // offscreen progress can differ from this NAS's actual job states.
        clearSnapshot: completeActiveSnapshot ? buildHistoryClearSnapshot(apiJobs) : null,
      };
      renderJobs();
      // This authenticated response is newer connectivity evidence than an
      // outstanding health check (including its pending settings read).
      requestGuard.open('connection');
      setConnectionState('connected', shortHost(target.endpoint), `${target.endpoint}\n/api/jobs: OK`);
    }
  } catch (error) {
    console.error('Failed to load jobs:', error);
    if (!isCurrent(currentNasTarget())) return;
    recentJobsState.error = connectionReasonFromError(error) || t('jobs.connectionFailed');
    renderJobs();
    requestGuard.open('connection');
    setConnectionState('disconnected', t('jobs.connectionFailed'), recentJobsState.error);
  }
}

function renderJobs() {
  const listElement = document.getElementById('recentJobsList');
  if (!listElement) return;
  refreshOnboardingCoach();
  renderJobsUpdateNotice();

  // Apply sort mode (time keeps NAS order; active/failed groups by status rank).
  const sortedJobs = sortJobs(jobs, jobSort);
  // Keyed the same way as the rows themselves, and read back from the element
  // rather than reconstructed from its id.
  const currentJobKeys = new Set(sortedJobs.map((j) => jobKeyFor(j) || String(j.id)));

  if (sortedJobs.length === 0) {
    if (!listElement.querySelector('.empty-state')) {
      listElement.innerHTML = `
        <div class="empty-state">
          <p>${escapeHtml(t(recentJobsState.error ? 'jobs.unavailable.short' : 'empty.noJobs.short'))}</p>
        </div>
      `;
    } else {
      // Update existing empty-state translation (in case language changed)
      const p = listElement.querySelector('.empty-state p');
      if (p) p.textContent = t(recentJobsState.error ? 'jobs.unavailable.short' : 'empty.noJobs.short');
    }
    // Stop tweens on missing jobs
    for (const id of Array.from(jobTweens.keys())) {
      if (!currentJobKeys.has(id)) stopTween(id);
    }
    return;
  }

  const emptyState = listElement.querySelector('.empty-state');
  if (emptyState) emptyState.remove();

  sortedJobs.forEach((job, index) => {
    const jobId = String(job.id);
    const jobKey = jobKeyFor(job) || jobId;
    const domId = rowDomId(job);
    let itemEl = document.getElementById(domId);

    if (!itemEl) {
      itemEl = document.createElement('div');
      itemEl.className = 'job-row';
      itemEl.id = domId;
      itemEl.dataset.jobKey = jobKey;
      itemEl.dataset.status = job.status;
      itemEl.dataset.progress = job.progress;

      const nextSibling = listElement.children[index];
      if (nextSibling) listElement.insertBefore(itemEl, nextSibling);
      else listElement.appendChild(itemEl);

      itemEl.innerHTML = getJobInnerHtml(job);
      bindJobEvents(itemEl, job);
      // Initialize tween state to current progress (no animation on first paint)
      if (isActiveStatus(job.status)) {
        // A sort/language change can replace the node while its RAF is live.
        stopTween(jobKey);
        jobTweens.set(jobKey, { shown: Number(job.progress) || 0, raf: 0 });
        applyRing(itemEl, jobKey, Number(job.progress) || 0);
      }
    } else {
      const oldStatus = itemEl.dataset.status;
      itemEl.dataset.status = job.status;
      itemEl.dataset.progress = job.progress;

      const needsTransferRender = !!browserTransferMeta(job)
        !== !!itemEl.querySelector('[data-browser-transfer]');
      if (shouldFullRender(oldStatus, job.status) || needsTransferRender) {
        itemEl.innerHTML = getJobInnerHtml(job);
        bindJobEvents(itemEl, job);
      } else {
        updateJobElement(itemEl, job);
      }

      const currentIdx = Array.from(listElement.children).indexOf(itemEl);
      if (currentIdx !== index) {
        const nextSibling = listElement.children[index];
        if (nextSibling) listElement.insertBefore(itemEl, nextSibling);
        else listElement.appendChild(itemEl);
      }

      // Smoothly tween the ring/bar to the new value
      if (isActiveStatus(job.status) && !jobProgressIsStale(job)) {
        startTween(itemEl, jobKey, Number(job.progress) || 0);
      } else {
        stopTween(jobKey);
        if (isActiveStatus(job.status)) applyRing(itemEl, jobKey, Number(job.progress) || 0);
      }
    }
  });

  // Remove vanished jobs
  Array.from(listElement.children).forEach(child => {
    const key = child.dataset && child.dataset.jobKey;
    if (!key) return;
    if (!currentJobKeys.has(key)) {
      stopTween(key);
      child.remove();
    }
  });
}

// Codex review (P3): the v2.5 browser-side states (browser_pending,
// browser_uploading, browser_finalizing) are ACTIVE for display
// purposes — they hold staging disk and progress towards completion,
// so the sidepanel must render them as in-flight rather than as an
// "unknown inactive status".
//
// Codex adversarial-review (medium): all three browser_* states are
// ALSO cancellable. browser_pending: DELETE handles CAS + staging
// cleanup atomically (extension never started uploading). browser_
// uploading: cancelJob() fires CANCEL_BROWSER_JOB to offscreen first
// so the AbortController halts in-flight PUTs, then DELETE flips the
// row and rmtrees staging. browser_finalizing: brief window before the
// API flips to 'pending'; treated the same as pending by DELETE. This
// closes the gap where a long HLS/DASH browser-side job had no user-
// visible stop path even while consuming bandwidth + staging quota.
function isActiveStatus(s) {
  return (
    s === 'downloading'
    || s === 'processing'
    || s === 'merging'
    || s === 'browser_pending'
    || s === 'browser_uploading'
    || s === 'browser_finalizing'
  );
}

function nasTransferText(job) {
  if (job.mode === 'browser') return '';
  const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const size = bytes => {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let unit = 0;
    while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
    return `${bytes.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`;
  };
  const parts = [];
  if (job.status === 'downloading' && valid(job.speed) && !jobProgressIsStale(job)) {
    parts.push(`${t('job.nas.speed')}: ${job.speed.toFixed(2)} MB/s`);
  } else if (job.status === 'completed' && valid(job.download_bytes)
      && valid(job.download_seconds) && job.download_seconds > 0) {
    parts.push(`${t('job.transfer.average')}: ${(job.download_bytes / job.download_seconds / 1048576).toFixed(2)} MB/s`);
  }
  if (valid(job.file_size)) parts.push(`${t('job.nas.fileSize')}: ${size(job.file_size)}`);
  return parts.join(' · ');
}

function getJobInnerHtml(job) {
  const canCancel = [
    'pending', 'downloading', 'processing',
    'browser_pending', 'browser_uploading', 'browser_finalizing',
  ].includes(job.status);
  const showProgress = isActiveStatus(job.status);
  const isFailed = job.status === 'failed';
  const errorInfo = isFailed ? getErrorInfo(job.error_message) : null;
  // Suspect = worker (or backfill) flagged the merged file as probably-wrong
  // (actual duration << declared, or implausible bitrate). Only relevant
  // for completed jobs, and only useful when we have a source_page to
  // re-open in the browser so the user can capture a fresh m3u8 token.
  const isSuspect = job.status === 'completed' && !!job.suspect_reason;
  // Hotlink-fail = worker aborted mid-download because the CDN started
  // serving anti-hotlink PNGs (token expired / session invalidated). Same
  // recovery as suspect: re-open source_page so the extension grabs fresh
  // m3u8/segment tokens, then user resends. The error_message above
  // already shows the failure reason, so the suspect-block here just
  // surfaces the action button.
  const isHotlinkFail = isFailed && !!job.error_message && (() => {
    const m = job.error_message.toLowerCase();
    return m.includes('anti-hotlinking') || m.includes('download aborted');
  })();
  const canRefetch = !!job.source_page && (isSuspect || isHotlinkFail);
  const statusTooltip = (job.status === 'completed' && typeof job.duration === 'number')
    ? t('job.duration', { duration: formatDuration(job.duration) })
    : '';
  const browserTransfer = browserTransferMeta(job);
  // Colour by source URL format (m3u8/mp4/mpd…) so jobs of the same
   // type share a colour — see FORMAT_HUE.
  const tone = thumbColorForUrl(job.url || job.title || String(job.id));
  const ringMarkup = showProgress ? `
    <div class="mini-ring" data-job-ring>
      <svg viewBox="0 0 32 32" width="32" height="32">
        <circle cx="16" cy="16" r="13" fill="none" stroke="var(--glass-border)" stroke-width="2.2"/>
        <circle data-ring-arc cx="16" cy="16" r="13" fill="none"
                stroke="${ringStrokeForStatus(job.status)}"
                stroke-width="2.2" stroke-linecap="round"
                stroke-dasharray="0 81.68" transform="rotate(-90 16 16)"/>
      </svg>
      <span class="ring-pct" data-ring-pct>${Math.round(job.progress || 0)}</span>
    </div>
  ` : '';

  return `
    <div class="job-thumb" style="background:${tone}"></div>
    <div class="job-body">
      <div class="job-title" title="${escapeHtml(job.title)}"${statusTooltip ? ` data-tip="${escapeHtml(statusTooltip)}"` : ''}>${
        job.mode === 'browser' ? `<span class="mode-badge mode-browser" title="${escapeHtml(t('job.browserMode.title'))}">browser</span>` : ''
      }${escapeHtml(job.title)}</div>
      <div class="job-meta status-${escapeHtml(job.status)}">
        <span class="status-text" data-status-text>${escapeHtml(jobStatusLabel(job))}</span>
        ${job.size ? `<span class="meta-sep"> · </span><span>${escapeHtml(String(job.size))}</span>` : ''}
        ${job.when ? `<span class="meta-sep"> · </span><span>${escapeHtml(String(job.when))}</span>` : ''}
      </div>
      ${job.mode !== 'browser' ? `<div class="job-transfer" data-nas-transfer${nasTransferText(job) ? '' : ' hidden'}>${escapeHtml(nasTransferText(job))}</div>` : ''}
      ${browserTransfer ? `<details class="job-transfer" data-browser-transfer><summary data-transfer-label title="${escapeHtml(browserTransfer.title)}">${transferSummaryHtml(browserTransfer)}</summary><div class="job-transfer-detail" data-transfer-detail>${escapeHtml(browserTransfer.title)}</div></details>` : ''}
      ${showProgress ? `
        <div class="job-bar" data-job-bar>
          <div class="job-bar-fill" data-bar-fill style="width:${Number(job.progress)||0}%; background:${ringStrokeForStatus(job.status)}"></div>
          <div class="job-bar-shimmer" data-bar-shimmer style="left:${Math.max(0, (Number(job.progress)||0) - 12)}%"></div>
        </div>
      ` : ''}
      ${isFailed && errorInfo ? `
        <details class="error-details" data-job-id="${escapeHtml(String(job.id))}" ${expandedErrorIds.has(String(job.id)) ? 'open' : ''}>
          <summary class="error-summary">
            <span class="error-icon">!</span>
            <span class="error-type">${escapeHtml(errorInfo.type)}</span>
            <span class="error-expand-icon">▶</span>
          </summary>
          <div class="error-content">
            <div class="error-message">${escapeHtml(errorInfo.message)}</div>
            <div class="error-solution">
              <div class="error-solution-title">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 2a6 6 0 0 1 6 6c0 7-3 9-3 9h-6s-3-2-3-9a6 6 0 0 1 6-6Z"/>
                  <path d="M9 18h6"/><path d="M10 22h4"/>
                </svg>
                ${escapeHtml(t('job.solution'))}
              </div>
              <div>${errorInfo.solution}</div>
            </div>
          </div>
        </details>
      ` : ''}
      ${(isSuspect || isHotlinkFail) ? `
        <div class="suspect-block">
          <div class="suspect-summary">
            <span class="suspect-icon" aria-hidden="true">!</span>
            <span class="suspect-label">${escapeHtml(t(isHotlinkFail ? 'suspect.label.refetch' : 'suspect.label'))}</span>
          </div>
          ${isSuspect ? `<div class="suspect-reason">${escapeHtml(job.suspect_reason)}</div>` : ''}
          ${canRefetch ? `
            <button class="suspect-refetch-btn" type="button"
                    data-refetch
                    data-job-id="${escapeHtml(String(job.id))}"
                    data-source-page="${escapeHtml(job.source_page)}"
                    title="${escapeHtml(t('suspect.refetch.title'))}">
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 8a5 5 0 0 1 9-3l1.5 1.5"/>
                <path d="M13 3v3.5h-3.5"/>
                <path d="M13 8a5 5 0 0 1-9 3L2.5 9.5"/>
                <path d="M3 13v-3.5h3.5"/>
              </svg>
              ${escapeHtml(t('suspect.refetch'))}
            </button>
          ` : ''}
        </div>
      ` : ''}
    </div>
    ${showProgress ? ringMarkup : ''}
    ${canCancel ? `
      <button class="cancel-btn" type="button" data-cancel data-job-id="${escapeHtml(String(job.id))}" title="${escapeHtml(t('job.cancel.title'))}">
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 4l8 8M12 4l-8 8"/>
        </svg>
      </button>
    ` : ''}
  `;
}

function ringStrokeForStatus(status) {
  if (status === 'downloading' || status === 'browser_uploading') return 'var(--accent)';
  if (
    status === 'processing'
    || status === 'merging'
    || status === 'browser_pending'
    || status === 'browser_finalizing'
  ) return 'var(--warn)';
  if (status === 'failed') return 'var(--err)';
  return 'var(--text-mid)';
}

function jobStatusLabel(job) {
  const pct = Number(job.progress) || 0;
  if (job.status === 'downloading') return `${getStatusLabel(job.status)} ${pct.toFixed(2)}%`;
  if (job.status === 'processing' || job.status === 'merging') return `${getStatusLabel(job.status)} ${pct.toFixed(2)}%`;
  // Browser-side upload: the NAS API doesn't track upload-phase progress;
  // the extension pushes per-segment progress via BROWSER_JOB_PROGRESS,
  // which `handleBrowserJobProgress` writes onto job.progress. Show the
  // percentage when we have a non-zero value; otherwise fall back to the
  // bare state label (covers the brief gap before the first segment lands).
  if (job.status === 'browser_uploading') {
    if (pct > 0) return `${getStatusLabel(job.status)} ${pct.toFixed(2)}%`;
    return getStatusLabel(job.status);
  }
  if (
    job.status === 'browser_pending'
    || job.status === 'browser_finalizing'
  ) {
    return getStatusLabel(job.status);
  }
  if (job.status === 'completed') return getStatusLabel(job.status);
  if (job.status === 'failed') return job.error_message ? getStatusLabel(job.status) : getStatusLabel(job.status);
  return getStatusLabel(job.status);
}

function shouldFullRender(oldStatus, newStatus) {
  const hasProgress = s => isActiveStatus(s);
  const isFailed = s => s === 'failed';
  if (oldStatus !== newStatus) {
    if (hasProgress(oldStatus) !== hasProgress(newStatus)) return true;
    if (isFailed(oldStatus) !== isFailed(newStatus)) return true;
    if (['pending', 'completed', 'cancelled'].includes(newStatus)) return true;
  }
  return false;
}

function updateJobElement(el, job) {
  const meta = el.querySelector('.job-meta');
  if (meta) {
    meta.className = `job-meta status-${job.status}`;
    const statusEl = meta.querySelector('[data-status-text]');
    if (statusEl) statusEl.textContent = jobStatusLabel(job);
  }
  const nasTransferEl = el.querySelector('[data-nas-transfer]');
  if (nasTransferEl) {
    const text = nasTransferText(job);
    nasTransferEl.textContent = text;
    nasTransferEl.hidden = !text;
  }
  const transferEl = el.querySelector('[data-browser-transfer]');
  const transfer = browserTransferMeta(job);
  if (transferEl && transfer) {
    const transferLabel = transferEl.querySelector('[data-transfer-label]');
    const transferDetail = transferEl.querySelector('[data-transfer-detail]');
    if (transferLabel) {
      const html = transferSummaryHtml(transfer);
      if (transferLabel.innerHTML !== html) transferLabel.innerHTML = html;
      transferLabel.title = transfer.title;
    }
    if (transferDetail) transferDetail.textContent = transfer.title;
  }
  // Progress color tracks status, so a transition between two
  // ACTIVE statuses (e.g. browser_pending → browser_uploading,
  // browser_uploading → browser_finalizing) needs an explicit
  // attribute write here. shouldFullRender() returns false for
  // active→active to preserve the smooth dasharray tween — without
  // this, the SVG stroke attribute keeps whatever value the FIRST
  // render baked in, leaving (e.g.) a job that started as
  // browser_pending stuck on the warn (orange) ring color even after
  // it's been uploading for a while.
  const progressColor = ringStrokeForStatus(job.status);
  const arc = el.querySelector('[data-ring-arc]');
  if (arc) arc.setAttribute('stroke', progressColor);
  const fill = el.querySelector('[data-bar-fill]');
  if (fill) fill.style.background = progressColor;
}

function startTween(el, jobId, target) {
  const state = jobTweens.get(jobId) || { shown: target, raf: 0 };
  if (state.raf) cancelAnimationFrame(state.raf);
  state.raf = 0;
  const from = state.shown;
  const to = target;
  if (from === to) {
    applyRing(el, jobId, to);
    state.shown = to;
    jobTweens.set(jobId, state);
    return;
  }
  const start = performance.now();
  const dur = 600;
  const tick = (now) => {
    const k = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - k, 3);
    const cur = from + (to - from) * eased;
    applyRing(el, jobId, cur);
    state.shown = cur;
    if (k < 1) {
      state.raf = requestAnimationFrame(tick);
      jobTweens.set(jobId, state);
    } else {
      state.raf = 0;
      state.shown = to;
      jobTweens.set(jobId, state);
    }
  };
  state.raf = requestAnimationFrame(tick);
  jobTweens.set(jobId, state);
}

function stopTween(jobId) {
  const s = jobTweens.get(jobId);
  if (s && s.raf) cancelAnimationFrame(s.raf);
  jobTweens.delete(jobId);
}

function applyRing(el, jobId, value) {
  if (!el) return;
  const arc = el.querySelector('[data-ring-arc]');
  const pct = el.querySelector('[data-ring-pct]');
  const fill = el.querySelector('[data-bar-fill]');
  const shimmer = el.querySelector('[data-bar-shimmer]');
  const C = 81.68; // 2 * pi * 13
  const len = (Math.max(0, Math.min(100, value)) / 100) * C;
  if (arc) arc.setAttribute('stroke-dasharray', `${len} ${C}`);
  if (pct) pct.textContent = String(Math.round(value));
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, value))}%`;
  if (shimmer) shimmer.style.left = `${Math.max(0, Math.min(100, value) - 12)}%`;
}

// The row is passed rather than an id so the cancel handler addresses the NAS
// that owns it. Looking the row back up by bare id would pick whichever of two
// same-numbered jobs came first in the array.
function bindJobEvents(el, job) {
  const jobId = String(job && job.id != null ? job.id : job);
  const cancelBtn = el.querySelector('[data-cancel]');
  if (cancelBtn) {
    const key = (job && job.id != null) ? (jobKeyFor(job) || jobId) : jobId;
    cancelBtn.addEventListener('click', () => cancelJob(key));
  }
  const details = el.querySelector('.error-details');
  if (details) {
    details.addEventListener('toggle', (e) => {
      if (e.target.open) expandedErrorIds.add(jobId);
      else expandedErrorIds.delete(jobId);
    });
  }
  const refetchBtn = el.querySelector('[data-refetch]');
  if (refetchBtn) {
    refetchBtn.addEventListener('click', () => {
      const sourcePage = refetchBtn.dataset.sourcePage;
      if (!sourcePage) {
        showToast(t('suspect.toast.noSource'));
        return;
      }
      // Open the original video page in a new active tab so the site's JS
      // re-runs, the player triggers a fresh m3u8 request, and the
      // background SW captures a usable token + cookies. The user then
      // clicks Send normally on that tab — no auto-Send here on purpose
      // (avoids racing the player's load).
      try {
        chrome.tabs.create({ url: sourcePage, active: true });
        showToast(t('suspect.toast.opened'));
      } catch (_) {
        showToast(t('suspect.toast.noSource'));
      }
    });
  }
}

// ---- Cancel ---------------------------------------------------------------
//
// Cancel is a three-state machine, not a success/failure pair. The NAS commits
// the cancel before it answers, so neither a non-2xx response nor a request
// that never came back proves it did not happen. The transition table lives in
// sidepanelCore so it can be reasoned about without a DOM; this function is
// the plumbing around it.
//
// Only a confirmed cancellation stops the browser-side upload. Claiming one
// that did not happen would strand a job the NAS is still running, which is
// the mirror of the bug that started this: not claiming one that did happen
// left the upload running against a job already cancelled.
async function cancelJob(jobKeyOrId) {
  // The NAS that served *this row*. The list can hold rows from two different
  // NAS at once, because the merge retains a previous snapshot's active
  // browser rows across a profile switch — so resolve by the composite key
  // first. The by-id fallback covers a row with no target stamp, which is the
  // pre-identity shape and cannot be attributed any better than this.
  const row = jobs.find((job) => jobKeyFor(job) === jobKeyOrId)
    || jobs.find((job) => String(job.id) === String(jobKeyOrId));
  const jobId = row ? String(row.id) : String(jobKeyOrId);
  const target = jobTargetOf(row) || jobsTarget || currentNasTarget();
  if (!target) {
    showToast(t('toast.nasNotConfigured'));
    return;
  }

  const { CANCEL_OUTCOME, classifyCancelResponse, classifyCancelFailure,
          resolveCancelAction } = sidepanelCore;

  let outcome;
  let detail = null;
  try {
    const { response, data } = await fetchJsonWithTimeout(
      `${target.endpoint}/api/jobs/${jobId}`,
      { method: 'DELETE', headers: { 'Authorization': `Bearer ${target.apiKey}` } },
      NAS_JOBS_TIMEOUT_MS,
    );
    outcome = classifyCancelResponse(response.status);
    detail = data && data.detail;
  } catch (error) {
    console.error('Error cancelling job:', error);
    outcome = classifyCancelFailure();
  }

  // Ask only when the answer would change what we do.
  const reconciled = outcome === CANCEL_OUTCOME.UNKNOWN
    ? await jobIsCancelled(jobId, target)
    : null;

  if (resolveCancelAction(outcome, reconciled) === 'apply') {
    await applyCancelledJob(jobId, target);
    return;
  }
  showToast(`${detail || t('toast.failedToCancel')}`);
}

// Everything that follows an accepted cancel. Shared by the direct path and
// the reconcile path, so a cancel whose response was lost still stops the
// browser-side upload instead of leaving it running.
async function applyCancelledJob(jobId, target) {
  // DELETE is the authoritative user-cancel transition. Only once the NAS has
  // accepted it do we stop any browser-mode offscreen upload, marking the
  // resulting FAILED message as user-cancelled so background cleanup does not
  // race DELETE with /abort.
  try {
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'CANCEL_BROWSER_JOB',
      // Scope-qualified: a bare id could abort the other NAS's upload when
      // both were restored from the same database backup.
      payload: {
        jobId,
        nasScope: target ? target.scope : undefined,
        userCancelled: true,
      },
    });
  } catch (_) {
    // No offscreen receiver (most jobs aren't browser-mode) — ignore.
  }
  showToast(t('toast.jobCancelled'));
  await loadRecentJobs();
}

// true / false / null, where null means the question could not be answered.
// Distinguishing "not cancelled" from "could not ask" matters: only the former
// is evidence, and resolveCancelAction treats both as "do not claim success"
// while keeping the distinction available.
async function jobIsCancelled(jobId, target) {
  if (!target) return null;
  try {
    const { response, data } = await fetchJsonWithTimeout(
      `${target.endpoint}/api/jobs/${jobId}`,
      { headers: { 'Authorization': `Bearer ${target.apiKey}` } },
      NAS_JOBS_TIMEOUT_MS,
    );
    if (!response.ok) return null;
    return !!(data && data.status === 'cancelled');
  } catch (_) {
    return null;
  }
}

// ---------- Hidden mode (AV-task quick-input) ----------
// Shared persistence: chrome.storage.local.avTaskHistory is the single
// source of truth for both this side panel and the options page's
// hidden_mode.toml table. Background.js writes; we just render the
// most-recent slice and listen for changes.
const AV_TASKS_VISIBLE = 8;

function applyHiddenModeVisibility() {
  const block = document.getElementById('avTaskBlock');
  if (!block) return;
  const enabled = !!(settings && settings.hiddenMode);
  if (enabled) {
    block.removeAttribute('hidden');
    const titleEl = document.getElementById('avTaskTitle');
    const labelEl = document.getElementById('avSubmitLabel');
    if (titleEl) titleEl.textContent = t('av.title');
    if (labelEl) labelEl.textContent = t('av.submit');
    const input = document.getElementById('avCodeInput');
    if (input) input.placeholder = t('av.placeholder');
    refreshAvTasksFromStorage();
  } else {
    block.setAttribute('hidden', '');
  }
}

async function refreshAvTasksFromStorage() {
  try {
    const stored = await chrome.storage.local.get(['avTaskHistory']);
    const list = Array.isArray(stored.avTaskHistory) ? stored.avTaskHistory : [];
    renderAvTasks(list.slice(0, AV_TASKS_VISIBLE));
  } catch (_) {
    renderAvTasks([]);
  }
}

function submitAvTask(rawCode) {
  const code = (rawCode || '').trim();
  if (!code) return;

  const template = (settings && settings.hiddenModeUrlTemplate) || 'https://missav.ws/dm18/{code}';
  if (!template.includes('{code}')) {
    showToast(t('av.toast.invalidTemplate'));
    return;
  }
  // Sanitize the code: only printable URL-safe chars. Strips spaces and
  // any path-injection attempts like "foo/bar"; the template is supposed
  // to substitute a single segment.
  const safeCode = code.replace(/[^A-Za-z0-9._-]/g, '');
  if (!safeCode) {
    showToast(t('av.toast.invalidCode'));
    return;
  }
  const url = template.replace('{code}', encodeURIComponent(safeCode));

  // Clear input immediately for the next code.
  const input = document.getElementById('avCodeInput');
  if (input) input.value = '';

  // Background.js writes the history row (status='pending') before
  // chrome.tabs.create returns; the storage.onChanged listener below
  // re-renders us. We don't need an optimistic local insert.
  chrome.runtime.sendMessage(
    { action: 'avTaskFetch', code: safeCode, url },
    () => {
      // Acks are best-effort; lastError fires when sidepanel was the only
      // listener and the SW restarted. The history row in storage is the
      // authoritative state, so we ignore the ack content here.
      void chrome.runtime.lastError;
    }
  );
}

function renderAvTasks(rows) {
  const list = document.getElementById('avTasksList');
  if (!list) return;
  if (!rows || rows.length === 0) {
    list.innerHTML = '';
    return;
  }
  list.innerHTML = rows.map(task => `
    <div class="av-task-row is-${escapeHtml(task.status || 'unknown')}">
      <span class="av-task-code">${escapeHtml(task.code || '?')}</span>
      <span class="av-task-status">${escapeHtml(avStatusLabel(task))}</span>
    </div>
  `).join('');
}

function avStatusLabel(task) {
  if (task.status === 'pending') return t('av.status.pending');
  if (task.status === 'sent')    return t('av.status.sent');
  if (task.status === 'failed')  return task.message || t('av.status.failed');
  return task.status || '';
}

// Live updates: the options-page table + this list both refresh whenever
// background.js writes to avTaskHistory. No need for the old code-keyed
// `avTaskUpdate` runtime broadcast (still fired for backwards compat
// inside background, but not consumed here anymore).
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.avTaskHistory) return;
  const list = changes.avTaskHistory.newValue;
  if (Array.isArray(list)) {
    renderAvTasks(list.slice(0, AV_TASKS_VISIBLE));
  }
});

// ---------- Toast ----------
function showToast(message) {
  const toast = document.createElement('div');
  toast.className = 'wv-toast';
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 2000);
}

// ---------- Helpers (preserved for tests) ----------
function truncateUrl(url, maxLength = 60) {
  if (url.length <= maxLength) return url;
  return url.substring(0, maxLength) + '...';
}

function truncateMid(s, max) {
  const str = String(s || '');
  if (str.length <= max) return str;
  const half = Math.floor((max - 1) / 2);
  return str.slice(0, half) + '…' + str.slice(str.length - (max - half - 1));
}

function urlHost(url) {
  try { return new URL(url).host; } catch (_) { return ''; }
}

// Meta line: `{duration|LIVE} · {host}` — gracefully drops parts that are missing.
function buildMetaLine(urlInfo) {
  const parts = [];
  if (urlInfo.isLive) {
    parts.push('LIVE');
  } else if (typeof urlInfo.duration === 'number' && urlInfo.duration > 0) {
    parts.push(formatDuration(urlInfo.duration));
  }
  const host = urlHost(urlInfo.mediaOrigin || urlInfo.url);
  if (host) parts.push(host);
  if (!parts.length) return escapeHtml(truncateMid(urlInfo.url, 28));
  return parts.map(p => `<span>${escapeHtml(p)}</span>`)
    .join('<span class="meta-sep"> · </span>');
}

function extractQualitiesFromUrl(url) {
  return sidepanelCore.extractQualitiesFromUrl(url);
}

function getMaxQualityNumber(url) {
  return sidepanelCore.getMaxQualityNumber(url);
}

function getStatusLabel(status) {
  switch (status) {
    case 'pending': return t('jobStatus.pending');
    case 'downloading': return t('jobStatus.downloading');
    case 'processing': return t('jobStatus.processing');
    case 'merging': return t('jobStatus.processing');
    case 'completed': return t('jobStatus.completed');
    case 'failed': return t('jobStatus.failed');
    case 'cancelled': return t('jobStatus.cancelled');
    // v2.5 browser-side states (Codex P3 review).
    case 'browser_pending': return t('jobStatus.browser_pending');
    case 'browser_uploading': return t('jobStatus.browser_uploading');
    case 'browser_finalizing': return t('jobStatus.browser_finalizing');
    default: return status;
  }
}

function getErrorInfo(errorMessage) {
  if (!errorMessage) {
    return {
      type: t('error.unknown.type'),
      message: t('error.unknown.message'),
      solution: t('error.unknown.solution')
    };
  }
  const msg = errorMessage.toLowerCase();
  // CDN signed-token expiry: short-lived ?auth=...&exp=... URLs that 401 mid-download.
  // Worker raises this either via the abort guard ("HTTP 401/403/474 errors") or the
  // sub-threshold success ratio guard ("Likely expired CDN auth token"). Match before
  // the generic 403 branch so 401-dominated aborts don't get classified as IP auth.
  if (
    msg.includes('401') ||
    msg.includes('expired cdn auth token') ||
    msg.includes('url/token expired') ||
    msg.includes('anti-hotlinking') ||
    (msg.includes('download aborted') && msg.includes('only ') && msg.includes('segments succeeded'))
  ) {
    return { type: t('error.tokenExpired.type'), message: errorMessage, solution: t('error.tokenExpired.solution') };
  }
  if (msg.includes('403') || msg.includes('forbidden')) {
    return { type: t('error.403.type'), message: errorMessage, solution: t('error.403.solution') };
  }
  if (msg.includes('404') || msg.includes('not found')) {
    return { type: t('error.404.type'), message: errorMessage, solution: t('error.404.solution') };
  }
  if (msg.includes('timeout') || msg.includes('timed out')) {
    return { type: t('error.timeout.type'), message: errorMessage, solution: t('error.timeout.solution') };
  }
  if (msg.includes('ssl') || msg.includes('certificate') || msg.includes('tls')) {
    return { type: t('error.ssl.type'), message: errorMessage, solution: t('error.ssl.solution') };
  }
  if (msg.includes('connection') || msg.includes('network') || msg.includes('unreachable')) {
    return { type: t('error.connection.type'), message: errorMessage, solution: t('error.connection.solution') };
  }
  if (msg.includes('no segments') || msg.includes('empty playlist')) {
    return { type: t('error.invalidPlaylist.type'), message: errorMessage, solution: t('error.invalidPlaylist.solution') };
  }
  return { type: t('error.generic.type'), message: errorMessage, solution: t('error.generic.solution') };
}

function escapeHtml(text) {
  return sidepanelCore.escapeHtml(text);
}

function formatDuration(totalSeconds) {
  return sidepanelCore.formatDuration(totalSeconds);
}

function containsIpAddress(url) {
  return sidepanelCore.containsIpAddress(url);
}

// Auto-refresh jobs every 2 seconds. Detected URLs use a slower poll so a
// segment-derived LIVE badge also expires after playback pauses; push updates
// from background.js still make active playback appear immediately.
setInterval(pollRecentJobs, 2000);
setInterval(loadDetectedUrls, 5000);
