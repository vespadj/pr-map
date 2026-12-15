'use strict';

/*
 * PR Map front end.
 *
 * Reads one analysis from the server and draws the metro map, the PR table
 * and the file table from it. All overlap math comes from /shared/overlap.js,
 * which is the same file the server and the unit tests use.
 */
(function () {
  const O = window.PROverlap;
  const I = window.PRIgnore;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const COLOR_PRESET = {
    main: '#6d4aff',
    master: '#6d4aff',
    trunk: '#6d4aff',
    '2.6': '#2f81f7',
    '2.5': '#2ea043'
  };
  // Stable palette for any other branch: the same name always gets the same colour.
  const PALETTE = ['#6d4aff', '#2f81f7', '#2ea043', '#db61a2', '#e3b341', '#1f9ea8', '#a371f7', '#f0883e', '#58a6ff', '#ff7b72'];

  const MAX_GRAPH_FILES = 30;
  const MAX_GRAPH_PRS = 30;
  const OVERLAP_CONTEXT = 3;
  const MAX_ZOOM_SCALE = 4;
  const VIEW_PAD = 24;
  const ZOOM_STEP = 1.4;

  const RAIL_TOP = 110;
  const RAIL_GAP = 150;
  const PR_STEP = 132;
  const STOP_X0 = 275;
  const FILE_STEP = 150;

  const el = {
    form: document.getElementById('form'),
    repo: document.getElementById('repo'),
    repoList: document.getElementById('repoList'),
    tagIn: document.getElementById('tagIn'),
    tagChips: document.getElementById('tagChips'),
    ignoreIn: document.getElementById('ignoreIn'),
    ignoreCount: document.getElementById('ignoreCount'),
    ignoreClear: document.getElementById('ignoreClear'),
    start: document.getElementById('startIn'),
    inLabel: document.getElementById('inLbl'),
    btnPr: document.getElementById('btnPr'),
    btnFile: document.getElementById('btnFile'),
    analyze: document.getElementById('analyze'),
    navBack: document.getElementById('navBack'),
    navForward: document.getElementById('navForward'),
    cache: document.getElementById('cacheBtn'),
    hint: document.getElementById('hint'),
    banners: document.getElementById('banners'),
    branchChips: document.getElementById('branchChips'),
    branchLegend: document.getElementById('branchLegend'),
    chipDrafts: document.getElementById('chipDrafts'),
    chipOverlap: document.getElementById('chipOverlap'),
    kRel: document.getElementById('kRel'),
    kFiles: document.getElementById('kFiles'),
    kHot: document.getElementById('kHot'),
    kBp: document.getElementById('kBp'),
    graphTitle: document.getElementById('graphTitle'),
    graphStatus: document.getElementById('graphStatus'),
    stage: document.getElementById('stage'),
    graph: document.getElementById('graph'),
    zoomCtl: document.getElementById('zoomCtl'),
    zoomIn: document.getElementById('zoomIn'),
    zoomOut: document.getElementById('zoomOut'),
    zoom100: document.getElementById('zoom100'),
    zoomFit: document.getElementById('zoomFit'),
    prBody: document.getElementById('prBody'),
    fileBody: document.getElementById('fileBody')
  };

  const state = {
    meta: null,
    mode: 'pr',
    data: null,
    branches: [],
    excludeDrafts: false,
    onlyOverlapping: false,
    tags: '',
    tagPicks: [],
    ignoreText: '',
    busy: false,
    hover: null,
    selectedPr: null,
    history: [],
    historyIndex: -1,
    navigating: false,
    view: null,
    graphBox: null,
    viewMode: 'fit'
  };

  const TAG_PICKS_KEY = 'pr-map:tagPicks';
  const IGNORED_KEY = 'pr-map:ignoredFiles';

  function loadTagPicks() {
    try {
      const raw = window.localStorage.getItem(TAG_PICKS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((pick) =>
        pick && typeof pick.name === 'string' &&
        (pick.mode === 'on' || pick.mode === 'neg')
      );
    } catch (err) {
      return [];
    }
  }

  function saveTagPicks() {
    try {
      window.localStorage.setItem(TAG_PICKS_KEY, JSON.stringify(state.tagPicks));
    } catch (err) {
      // Storage may be unavailable; keep going without persistence.
    }
  }

  function loadIgnoredText() {
    try {
      const raw = window.localStorage.getItem(IGNORED_KEY);
      return typeof raw === 'string' ? raw : '';
    } catch (err) {
      return '';
    }
  }

  function saveIgnoredText() {
    try {
      window.localStorage.setItem(IGNORED_KEY, state.ignoreText);
    } catch (err) {
      // Storage may be unavailable; keep going without persistence.
    }
  }

  // ------------------------------------------------------------------ utils

  function colorFor(branch) {
    if (COLOR_PRESET[branch]) return COLOR_PRESET[branch];
    let hash = 0;
    for (let i = 0; i < branch.length; i += 1) hash = (hash * 31 + branch.charCodeAt(i)) >>> 0;
    return PALETTE[hash % PALETTE.length];
  }

  function hexAlpha(hex, alpha) {
    const value = hex.replace('#', '');
    const r = Number.parseInt(value.slice(0, 2), 16);
    const g = Number.parseInt(value.slice(2, 4), 16);
    const b = Number.parseInt(value.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function formatCount(value) {
    return Number(value || 0).toLocaleString();
  }

  /** One "+added -deleted" line for a table cell. */
  function changeLine(additions, deletions, className) {
    const line = document.createElement('span');
    line.className = className || 'chg';
    const add = document.createElement('span');
    add.className = 'add';
    add.textContent = `+${formatCount(additions)}`;
    const del = document.createElement('span');
    del.className = 'del';
    del.textContent = `-${formatCount(deletions)}`;
    line.appendChild(add);
    line.appendChild(document.createTextNode(' '));
    line.appendChild(del);
    return line;
  }

  function truncate(text, max) {
    const value = String(text || '');
    if (value.length <= max) return value;
    return `${value.slice(0, max - 1)}…`;
  }

  function basename(path) {
    const parts = String(path || '').split('/');
    return parts[parts.length - 1] || path;
  }

  /** Short, stable date for a table cell. */
  function formatDay(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function dateNode(value) {
    const span = document.createElement('span');
    span.className = value ? 'date' : 'date muted';
    span.textContent = formatDay(value);
    if (value) span.title = new Date(value).toLocaleString();
    return span;
  }

  function formatRanges(ranges, max) {
    const limit = max || 2;
    if (!ranges || ranges.length === 0) return 'no line data';
    const parts = ranges.slice(0, limit).map((range) => (range[0] === range[1] ? `L${range[0]}` : `L${range[0]}-${range[1]}`));
    if (ranges.length > limit) parts.push(`+${ranges.length - limit}`);
    return parts.join(', ');
  }

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        if (attrs[key] === undefined || attrs[key] === null) continue;
        node.setAttribute(key, attrs[key]);
      }
    }
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function badge(text, color) {
    const span = document.createElement('span');
    span.className = 'badge';
    span.textContent = text;
    if (color) {
      span.style.background = hexAlpha(color, 0.2);
      span.style.color = color;
    }
    return span;
  }

  function cell(...children) {
    const td = document.createElement('td');
    for (const child of children) {
      if (child === null || child === undefined) continue;
      td.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return td;
  }

  // ----------------------------------------------------------------- banners

  function hideBanners() {
    clear(el.banners);
  }

  function showBanner(level, message, hint) {
    const div = document.createElement('div');
    div.className = `banner ${level}`;
    const text = document.createElement('span');
    text.textContent = message;
    div.appendChild(text);
    if (hint) {
      const small = document.createElement('div');
      small.style.marginTop = '4px';
      small.textContent = hint;
      div.appendChild(small);
    }
    el.banners.appendChild(div);
  }

  function showError(err) {
    const message = err && err.message ? err.message : 'The analysis failed.';
    const hint = err && err.hint ? err.hint : '';
    showBanner('err', message, hint);
    setStatus(message, false);
    if (state.meta && state.meta.tokenSet === false && err && err.kind === 'rate-limit') {
      showBanner('warn', 'This tool works without a token, but only for 60 GitHub requests per hour.',
        'Add GITHUB_TOKEN to the .env file in the project folder and restart the server.');
    }
  }

  function setStatus(text, busy) {
    el.graphStatus.textContent = text || '';
    el.graphStatus.classList.toggle('busy', Boolean(busy));
  }

  // ------------------------------------------------------------------- boot

  function setMode(mode, focusField) {
    state.mode = mode;
    const isPr = mode === 'pr';
    el.btnPr.classList.toggle('on', isPr);
    el.btnFile.classList.toggle('on', !isPr);
    el.btnPr.setAttribute('aria-selected', String(isPr));
    el.btnFile.setAttribute('aria-selected', String(!isPr));
    el.inLabel.textContent = isPr ? 'PR' : 'File path';
    el.start.placeholder = isPr ? '14210' : 'src/engine/bpm/bpmtap.cpp';
    el.start.size = isPr ? 8 : 26;
    if (!el.start.value.trim()) el.start.value = isPr ? '' : '';
    // A click on the mode button moves the cursor to the field it describes.
    if (focusField) {
      el.start.focus();
      el.start.select();
    }
  }

  /** Fill the repository suggestions from REPOS in .env. */
  function fillRepoList(repos) {
    clear(el.repoList);
    for (const repo of repos || []) {
      const option = document.createElement('option');
      option.value = repo;
      el.repoList.appendChild(option);
    }
  }

  async function boot() {
    setMode('pr');
    state.tagPicks = loadTagPicks();
    state.ignoreText = loadIgnoredText();
    if (el.ignoreIn) el.ignoreIn.value = state.ignoreText;
    el.chipDrafts.classList.toggle('on', state.excludeDrafts);
    el.chipOverlap.classList.toggle('on', state.onlyOverlapping);

    el.btnPr.addEventListener('click', () => setMode('pr', true));
    el.btnFile.addEventListener('click', () => setMode('file', true));
    el.form.addEventListener('submit', (event) => {
      event.preventDefault();
      runAnalysis();
    });
    el.chipDrafts.addEventListener('click', () => {
      state.excludeDrafts = !state.excludeDrafts;
      el.chipDrafts.classList.toggle('on', state.excludeDrafts);
      render();
    });
    el.chipOverlap.addEventListener('click', () => {
      state.onlyOverlapping = !state.onlyOverlapping;
      el.chipOverlap.classList.toggle('on', state.onlyOverlapping);
      render();
    });
    el.tagIn.addEventListener('input', () => {
      state.tags = el.tagIn.value;
      render();
    });
    if (el.ignoreIn) el.ignoreIn.addEventListener('input', () => {
      state.ignoreText = el.ignoreIn.value;
      saveIgnoredText();
      render();
    });
    if (el.ignoreClear) el.ignoreClear.addEventListener('click', () => {
      state.ignoreText = '';
      if (el.ignoreIn) el.ignoreIn.value = '';
      saveIgnoredText();
      render();
    });
    el.cache.addEventListener('click', clearCache);
    if (el.navBack) el.navBack.addEventListener('click', navigateBack);
    if (el.navForward) el.navForward.addEventListener('click', navigateForward);
    bindMapControls();

    try {
      const response = await fetch('/api/meta');
      state.meta = await response.json();
    } catch (err) {
      state.meta = { defaultRepo: 'mixxxdj/mixxx', tokenSet: false };
      showBanner('err', 'Cannot reach the PR Map server.', 'Start it with "npm start" and reload this page.');
    }
    describeCache();

    fillRepoList(state.meta.repos);
    if (state.meta.defaultRepo) el.repo.value = state.meta.defaultRepo;
    if (state.meta.tokenSet) {
      el.hint.textContent = 'GitHub token loaded · reads only public data';
    } else {
      el.hint.textContent = 'No token · anonymous limit 60 requests/hour';
      showBanner('warn',
        'No GITHUB_TOKEN set. Anonymous GitHub access allows 60 requests per hour, so a scan of a busy repository may stop early.',
        'Create a personal access token with the "public_repo" scope, put GITHUB_TOKEN=... in the .env file next to server.js, then restart the server.');
    }

    renderTagChips();
    render();
    updateNavButtons();
  }

  async function clearCache() {
    el.cache.disabled = true;
    try {
      const response = await fetch('/api/cache/clear', { method: 'POST' });
      const body = await response.json();
      if (!response.ok) throw new Error((body.error && body.error.message) || 'Cannot clear the cache.');
      if (state.meta) state.meta.cacheEntries = 0;
      describeCache();
      const count = Number(body.cleared) || 0;
      setStatus(`Cache cleared: ${count} page${count === 1 ? '' : 's'} removed. The next scan reads GitHub again.`, false);
    } catch (err) {
      showBanner('err', err.message || 'Cannot clear the cache.', 'Check that the PR Map server is running.');
    } finally {
      el.cache.disabled = false;
    }
  }

  function describeCache() {
    if (!state.meta) return;
    const minutes = Math.round((state.meta.cacheTtlSeconds || 0) / 60);
    const cached = state.meta.cacheEntries;
    let text = `Clear the cache. GitHub data stays in memory for ${minutes} minute${minutes === 1 ? '' : 's'}.`;
    if (typeof cached === 'number') text += ` ${cached} page${cached === 1 ? '' : 's'} cached now.`;
    el.cache.title = text;
  }

  // --------------------------------------------------------------- fetch run

  async function runAnalysis() {
    if (state.busy) return;
    const repo = el.repo.value.trim();
    const query = el.start.value.trim();
    if (!repo) {
      showBanner('err', 'Enter a repository as owner/name, for example mixxxdj/mixxx.');
      return;
    }
    if (!query) {
      showBanner('err', state.mode === 'pr' ? 'Enter a pull request number, for example 14210.' : 'Enter a file path, for example src/engine/bpm/bpmtap.cpp.');
      return;
    }

    const mode = state.mode;
    // Record this start in the navigation history, unless we are replaying it.
    if (!state.navigating) {
      if (state.historyIndex < state.history.length - 1) {
        state.history = state.history.slice(0, state.historyIndex + 1);
      }
      const last = state.history[state.history.length - 1];
      if (!last || last.repo !== repo || last.mode !== mode || last.query !== query) {
        state.history.push({ repo, mode, query });
      }
      state.historyIndex = state.history.length - 1;
      updateNavButtons();
    }

    hideBanners();
    state.busy = true;
    el.analyze.disabled = true;
    setStatus('Starting the scan…', true);

    const url = `/api/analyze?repo=${encodeURIComponent(repo)}&mode=${state.mode}&q=${encodeURIComponent(query)}&stream=1`;

    try {
      const response = await fetch(url, { headers: { Accept: 'application/x-ndjson, application/json' } });
      const type = response.headers.get('content-type') || '';

      if (!type.includes('ndjson')) {
        const body = await response.json();
        if (body.error) throw body.error;
        acceptResult(body);
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let gotResult = false;

      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            const event = JSON.parse(line);
            if (event.type === 'progress') {
              if (event.phase === 'scan') {
                setStatus(`Scanning open pull requests… ${event.done || 0}/${event.total || 0}`, true);
              } else {
                setStatus(event.message || 'Working…', true);
              }
            } else if (event.type === 'result') {
              gotResult = true;
              acceptResult(event.data);
            } else if (event.type === 'error') {
              throw event.error;
            }
          }
          newline = buffer.indexOf('\n');
        }
      }
      if (!gotResult) throw { message: 'The scan ended without a result. Check the server output.' };
    } catch (err) {
      showError(err);
    } finally {
      state.busy = false;
      el.analyze.disabled = false;
      state.navigating = false;
    }
  }

  function acceptResult(data) {
    state.data = data;
    if (data && data.start && Number.isFinite(data.start.number)) {
      state.selectedPr = data.start.number;
    }
    state.branches = (data.branches || []).map((name) => ({ name, color: colorFor(name), enabled: true }));
    const names = new Set(tagStats().map(([name]) => name));
    state.tagPicks = state.tagPicks.filter((pick) => names.has(pick.name));
    saveTagPicks();
    renderChips();
    renderLegend();
    renderTagChips();

    hideBanners();
    if (!data.notice && state.meta && state.meta.tokenSet === false) {
      showBanner('warn',
        'No GITHUB_TOKEN set. Anonymous GitHub access allows 60 requests per hour, so results can be incomplete.',
        'Create a personal access token with the "public_repo" scope, put GITHUB_TOKEN=... in .env, then restart the server.');
    }
    if (data.notice) {
      showBanner('err', data.notice.message, data.notice.hint);
    } else if (data.rateLimit && typeof data.rateLimit.remaining === 'number' && data.rateLimit.remaining < 100) {
      showBanner('warn', `Only ${data.rateLimit.remaining} GitHub API requests left in this hour.`,
        data.rateLimit.reset ? `The quota resets at ${new Date(data.rateLimit.reset * 1000).toLocaleTimeString()}.` : '');
    }

    if (el.hint && data.rateLimit && typeof data.rateLimit.remaining === 'number') {
      const tokenPart = data.rateLimit.authenticated ? 'token' : 'anonymous';
      el.hint.textContent = `GitHub API (${tokenPart}) · ${data.rateLimit.remaining}/${data.rateLimit.limit || '?'} requests left`;
    }

    state.statusText = buildStatusLine(data);
    render();
    updateNavButtons();
  }

  function buildStatusLine(data) {
    const parts = [];
    const what = data.mode === 'file' ? 'touch this file' : 'touch the same files';
    parts.push(`${data.stats.matched} of ${data.stats.openPulls} open PRs ${what}`);
    if (data.stats.failed > 0) parts.push(`${data.stats.failed} could not be read`);
    if (data.warnings && data.warnings.length) parts.push(...data.warnings);
    return parts.join(' · ');
  }

  // -------------------------------------------------------------- visibility

  function branchEnabled(name) {
    const entry = state.branches.find((branch) => branch.name === name);
    return !entry || entry.enabled;
  }

  /** Split the tag box on commas and spaces. */
  function tagTerms() {
    return String(state.tags || '').trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
  }

  /** Free-text terms plus the terms of the tag chips in the sidebar. */
  function tagQueryTerms() {
    const terms = tagTerms();
    for (const pick of state.tagPicks) {
      const name = String(pick.name).toLowerCase();
      terms.push(pick.mode === 'neg' ? `-${name}` : name);
    }
    return terms;
  }

  /**
   * One term must match one tag. A term with the prefix "-" or "!" excludes
   * every PR that has that tag.
   */
  function matchTags(pr, terms) {
    if (terms.length === 0) return true;
    const labels = (pr.labels || []).map((label) => String(label).toLowerCase());
    for (const term of terms) {
      const negated = term.startsWith('-') || term.startsWith('!');
      const needle = negated ? term.slice(1) : term;
      if (!needle) continue;
      const found = labels.some((label) => label.includes(needle));
      if (negated ? found : !found) return false;
    }
    return true;
  }

  // ------------------------------------------------------------ ignored files

  let ignoreCache = { text: null, patterns: [] };

  /** Patterns of the "Ignore files" box, parsed once per change. */
  function ignorePatterns() {
    if (!I) return [];
    if (ignoreCache.text !== state.ignoreText) {
      ignoreCache = { text: state.ignoreText, patterns: I.parsePatterns(state.ignoreText) };
    }
    return ignoreCache.patterns;
  }

  /** Copy each PR with the ignored files removed; the PR itself stays. */
  function applyIgnoredFiles(prs) {
    const patterns = ignorePatterns();
    if (patterns.length === 0) return prs;
    let changed = false;
    const out = prs.map((pr) => {
      const files = pr.files || [];
      const kept = files.filter((file) => !I.isIgnored(file.filename, patterns));
      if (kept.length === files.length) return pr;
      changed = true;
      return Object.assign({}, pr, { files: kept });
    });
    return changed ? out : prs;
  }

  /** Hide one file: add it to the box and redraw. */
  function addIgnoredFile(filename) {
    if (I && I.isIgnored(filename, ignorePatterns())) return;
    const current = String(state.ignoreText || '').trim();
    state.ignoreText = current ? `${current} ${filename}` : filename;
    if (el.ignoreIn) el.ignoreIn.value = state.ignoreText;
    saveIgnoredText();
    render();
  }

  /** How many distinct files of the analysis the patterns hide. */
  function ignoredFileCount() {
    const patterns = ignorePatterns();
    if (patterns.length === 0 || !state.data) return 0;
    const seen = new Set();
    for (const pr of state.data.prs || []) {
      for (const file of pr.files || []) {
        if (!seen.has(file.filename) && I.isIgnored(file.filename, patterns)) seen.add(file.filename);
      }
    }
    return seen.size;
  }

  /** Update the count and the "Show all" button under the box. */
  function renderIgnoreMeta() {
    if (!el.ignoreCount) return;
    const patterns = ignorePatterns();
    const count = ignoredFileCount();
    el.ignoreCount.textContent = patterns.length === 0
      ? 'No files hidden.'
      : `${count} file${count === 1 ? '' : 's'} hidden.`;
    if (el.ignoreClear) el.ignoreClear.hidden = patterns.length === 0;
  }

  /** Small eye-with-a-slash icon for the hide buttons. */
  function eyeOffSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const eye = document.createElementNS(SVG_NS, 'path');
    eye.setAttribute('d', 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z');
    const pupil = document.createElementNS(SVG_NS, 'circle');
    pupil.setAttribute('cx', '12');
    pupil.setAttribute('cy', '12');
    pupil.setAttribute('r', '3');
    const slash = document.createElementNS(SVG_NS, 'line');
    slash.setAttribute('x1', '3');
    slash.setAttribute('y1', '21');
    slash.setAttribute('x2', '21');
    slash.setAttribute('y2', '3');
    svg.appendChild(eye);
    svg.appendChild(pupil);
    svg.appendChild(slash);
    return svg;
  }

  /** Last cell of a file row: the button that hides that file. */
  function hideCell(filename) {
    const td = document.createElement('td');
    td.className = 'hidecell';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hidebtn';
    btn.title = `Hide ${filename} from the map, the overlap check and this table`;
    btn.setAttribute('aria-label', `Hide ${filename}`);
    btn.appendChild(eyeOffSvg());
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      addIgnoredFile(filename);
    });
    td.appendChild(btn);
    return td;
  }

  function visiblePrs() {
    if (!state.data) return [];
    const terms = tagQueryTerms();
    let list = state.data.prs.filter(
      (pr) =>
        branchEnabled(pr.baseRef) &&
        !(state.excludeDrafts && pr.isDraft) &&
        matchTags(pr, terms)
    );
    list = applyIgnoredFiles(list);
    if (state.onlyOverlapping) {
      const info = analyzeOverlaps(list);
      list = list.filter((pr) => {
        const partners = info.partners.get(pr.number);
        if (!partners) return false;
        for (const partner of partners.values()) if (partner.hotFiles.size > 0) return true;
        return false;
      });
    }
    return list;
  }

  /** Pairwise overlap of the visible PRs, per file and per PR. */
  function analyzeOverlaps(prs) {
    const result = O.computeOverlaps(prs, OVERLAP_CONTEXT);
    const hotPrFile = new Set();
    for (const [prNumber, partners] of result.byPr) {
      for (const partner of partners.values()) {
        for (const filename of partner.hotFiles) hotPrFile.add(`${prNumber}|${filename}`);
      }
    }
    return {
      byFile: result.byFile,
      partners: result.byPr,
      filePairs: result.filePairs,
      hotPrFile
    };
  }

  // ------------------------------------------------------------------- chips

  function renderChips() {
    clear(el.branchChips);
    if (state.branches.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No branches in view.';
      el.branchChips.appendChild(empty);
      return;
    }
    for (const branch of state.branches) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `chip ${branch.enabled ? 'on' : 'off'}`;
      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.background = branch.color;
      chip.appendChild(swatch);
      chip.appendChild(document.createTextNode(branch.name));
      chip.addEventListener('click', () => {
        branch.enabled = !branch.enabled;
        renderChips();
        render();
      });
      el.branchChips.appendChild(chip);
    }
  }

  /** Tags of the analysis, most used first. */
  function tagStats() {
    const counts = new Map();
    for (const pr of state.data ? state.data.prs : []) {
      for (const label of pr.labels || []) {
        const name = String(label);
        counts.set(name, (counts.get(name) || 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  /**
   * One tap includes a tag, a second tap within a short time denies it.
   * The chip stays in place, so a double tap reaches the same element.
   */
  function bindTagChip(chip, name) {
    let timer = null;
    let firstMode = null;
    chip.addEventListener('click', () => {
      const pick = state.tagPicks.find((item) => item.name === name);
      if (timer) {
        window.clearTimeout(timer);
        timer = null;
        // A double tap denies the tag, unless it was already denied: then it clears.
        setTagMode(name, firstMode === 'neg' ? null : 'neg', chip);
        firstMode = null;
        return;
      }
      firstMode = pick ? pick.mode : null;
      // A single tap toggles the tag on and off.
      if (pick && (pick.mode === 'on' || pick.mode === 'neg')) {
        setTagMode(name, null, chip);
      } else {
        setTagMode(name, 'on', chip);
      }
      timer = window.setTimeout(() => {
        timer = null;
        firstMode = null;
      }, 260);
    });
  }

  function setTagMode(name, mode, chipEl) {
    state.tagPicks = state.tagPicks.filter((item) => item.name !== name);
    if (mode) state.tagPicks.push({ name, mode });
    saveTagPicks();
    if (chipEl) applyChipState(chipEl, name);
    else renderTagChips();
    render();
  }

  function applyChipState(chip, name) {
    const pick = state.tagPicks.find((item) => item.name === name);
    const mode = pick ? pick.mode : null;
    chip.className = `chip tagchip${mode === 'on' ? ' on' : ''}${mode === 'neg' ? ' neg' : ''}`;
    chip.title = mode === 'neg'
      ? `Excluding the PRs with ${name}. Tap to clear.`
      : mode === 'on'
        ? `Only the PRs with ${name}. Tap to clear, tap twice to exclude.`
        : `Tap to include ${name}. Tap twice to exclude it.`;
  }

  function renderTagChips() {
    if (!el.tagChips) return;
    clear(el.tagChips);
    const stats = tagStats();
    if (stats.length === 0) {
      const muted = document.createElement('span');
      muted.className = 'muted';
      muted.textContent = state.data ? 'No tags in view.' : 'Tags appear after an analysis.';
      el.tagChips.appendChild(muted);
      return;
    }
    for (const [name, count] of stats.slice(0, 14)) {
      const pick = state.tagPicks.find((item) => item.name === name);
      const mode = pick ? pick.mode : null;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.dataset.tag = name;
      chip.textContent = `${name} ${count}`;
      applyChipState(chip, name);
      bindTagChip(chip, name);
      el.tagChips.appendChild(chip);
    }
  }

  function renderLegend() {
    clear(el.branchLegend);
    for (const branch of state.branches) {
      const item = document.createElement('li');
      const dot = document.createElement('span');
      dot.className = 'node';
      dot.style.background = branch.color;
      const text = document.createElement('span');
      const strong = document.createElement('b');
      strong.textContent = ` ${branch.name} `;
      text.appendChild(document.createTextNode('PR line —'));
      text.appendChild(strong);
      item.appendChild(dot);
      item.appendChild(text);
      el.branchLegend.appendChild(item);
    }
  }

  // ------------------------------------------------------------------- graph

  function clearGraph() {
    clear(el.graph);
    const empty = el.stage.querySelector('.graphempty');
    if (empty) empty.remove();
    el.stage.classList.remove('is-empty');
    el.graph.classList.remove('hidden');
    if (el.zoomCtl) el.zoomCtl.hidden = false;
  }

  function graphMessage(title, text) {
    clearGraph();
    el.graph.classList.add('hidden');
    el.stage.classList.add('is-empty');
    if (el.zoomCtl) el.zoomCtl.hidden = true;
    state.view = null;
    state.graphBox = null;
    const box = document.createElement('div');
    box.className = 'graphempty';
    const heading = document.createElement('b');
    heading.textContent = title;
    box.appendChild(heading);
    box.appendChild(document.createTextNode(text || ''));
    el.stage.appendChild(box);
  }

  // -------------------------------------------------------------------- zoom

  // The view is a centre point in map units and a scale: screen pixels per map unit.
  // 100% means a scale of 1, so the text has the same size as in a small map.

  function containerSize() {
    const rect = el.graph.getBoundingClientRect();
    return {
      left: rect.left, top: rect.top,
      w: rect.width || 1000, h: rect.height || 520
    };
  }

  /** Scale at which the whole map fits in the view, with a small margin. */
  function fitScale() {
    const box = state.graphBox;
    if (!box) return 1;
    const c = containerSize();
    return Math.min(c.w / (box.width + VIEW_PAD * 2), c.h / (box.height + VIEW_PAD * 2)) || 1;
  }

  function zoomLimits() {
    return { min: Math.min(fitScale(), 1), max: MAX_ZOOM_SCALE };
  }

  function applyView() {
    if (!state.view) return;
    const c = containerSize();
    const scale = state.view.scale;
    const w = c.w / scale;
    const h = c.h / scale;
    const x = state.view.cx - w / 2;
    const y = state.view.cy - h / 2;
    el.graph.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
    const limits = zoomLimits();
    if (el.zoomIn) el.zoomIn.disabled = scale >= limits.max - 0.001;
    if (el.zoomOut) el.zoomOut.disabled = scale <= limits.min + 0.001;
    if (el.zoom100) {
      const at100 = Math.abs(scale - 1) <= 0.001;
      el.zoom100.classList.toggle('on', at100);
      el.zoom100.setAttribute('aria-pressed', String(at100));
    }
    if (el.zoomFit) {
      const atFit = state.viewMode === 'fit';
      el.zoomFit.classList.toggle('on', atFit);
      el.zoomFit.setAttribute('aria-pressed', String(atFit));
    }
  }

  /** Show the whole map, centred, with a small margin. */
  function fitView() {
    const box = state.graphBox;
    if (!box) return;
    state.view = { cx: box.width / 2, cy: box.height / 2, scale: fitScale() };
    state.viewMode = 'fit';
    applyView();
  }

  /** Map a screen pixel to a point of the map, and return the pixel scale. */
  function clientToView(clientX, clientY) {
    const rect = el.graph.getBoundingClientRect();
    const v = state.view;
    return {
      x: v.cx + (clientX - rect.left - rect.width / 2) / v.scale,
      y: v.cy + (clientY - rect.top - rect.height / 2) / v.scale,
      scale: v.scale
    };
  }

  /** Change the zoom and keep the map point under the anchor in the same place. */
  function zoomToAnchor(scale, anchor) {
    if (!state.view) return;
    const limits = zoomLimits();
    const next = Math.min(limits.max, Math.max(limits.min, scale));
    if (Math.abs(next - state.view.scale) < 0.0001) return;
    const ratio = state.view.scale / next;
    state.view.cx = anchor.x - (anchor.x - state.view.cx) * ratio;
    state.view.cy = anchor.y - (anchor.y - state.view.cy) * ratio;
    state.view.scale = next;
    state.viewMode = 'free';
    applyView();
  }

  /** Zoom by factor and keep the point under the cursor in place. */
  function zoomAt(factor, clientX, clientY) {
    if (!state.view) return;
    zoomToAnchor(state.view.scale * factor, clientToView(clientX, clientY));
  }

  function zoomAtCenter(factor) {
    if (!state.view) return;
    const c = containerSize();
    zoomAt(factor, c.left + c.w / 2, c.top + c.h / 2);
  }

  /** 100%: one map unit is one screen pixel, the same size as on a small map. */
  function showActualSize() {
    if (!state.view) return;
    zoomToAnchor(1, { x: state.view.cx, y: state.view.cy });
  }

  /** Zoom buttons, mouse wheel, touch pinch, and drag to move the map. */
  function bindMapControls() {
    if (el.zoomIn) el.zoomIn.addEventListener('click', () => zoomAtCenter(ZOOM_STEP));
    if (el.zoomOut) el.zoomOut.addEventListener('click', () => zoomAtCenter(1 / ZOOM_STEP));
    if (el.zoom100) el.zoom100.addEventListener('click', showActualSize);
    if (el.zoomFit) el.zoomFit.addEventListener('click', () => { if (state.graphBox) fitView(); });

    el.graph.addEventListener('wheel', (event) => {
      if (!state.view) return;
      event.preventDefault();
      const step = event.deltaMode === 1 ? 0.04 : 0.002;
      zoomAt(Math.exp(-event.deltaY * step), event.clientX, event.clientY);
    }, { passive: false });

    // Every pointer that is down on the map: one moves the map, two pinch-zoom it.
    const down = new Map();
    let drag = null;
    let pinch = null;
    let moved = false;
    let suppressClick = false;
    let suppressTimer = null;

    function startDrag(pointerId, x, y) {
      drag = { id: pointerId, x, y, cx: state.view.cx, cy: state.view.cy };
    }

    el.graph.addEventListener('pointerdown', (event) => {
      if (!state.view) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (down.size === 0) moved = false;
      down.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (down.size === 1) {
        startDrag(event.pointerId, event.clientX, event.clientY);
      } else if (down.size === 2) {
        const pts = [...down.values()];
        const a = pts[0];
        const b = pts[1];
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        pinch = {
          dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          scale: state.view.scale,
          anchor: clientToView(midX, midY)
        };
        drag = null;
      }
    });

    el.graph.addEventListener('pointermove', (event) => {
      if (!state.view || !down.has(event.pointerId)) return;
      down.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (pinch && down.size >= 2) {
        const pts = [...down.values()];
        const a = pts[0];
        const b = pts[1];
        const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        if (!moved) {
          moved = true;
          el.graph.classList.add('panning');
        }
        const limits = zoomLimits();
        const next = Math.min(limits.max, Math.max(limits.min, pinch.scale * dist / pinch.dist));
        const c = containerSize();
        state.view.scale = next;
        state.view.cx = pinch.anchor.x - (midX - c.left - c.w / 2) / next;
        state.view.cy = pinch.anchor.y - (midY - c.top - c.h / 2) / next;
        state.viewMode = 'free';
        applyView();
        return;
      }

      if (!drag || drag.id !== event.pointerId) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!moved) {
        if (Math.hypot(dx, dy) < 4) return;
        moved = true;
        el.graph.classList.add('panning');
        try { el.graph.setPointerCapture(event.pointerId); } catch (err) { /* ignore */ }
      }
      const scale = state.view.scale;
      state.view.cx = drag.cx - dx / scale;
      state.view.cy = drag.cy - dy / scale;
      state.viewMode = 'free';
      applyView();
    });

    function endPointer(event) {
      if (!down.has(event.pointerId)) return;
      down.delete(event.pointerId);
      if (drag && drag.id === event.pointerId) drag = null;
      if (down.size < 2) pinch = null;
      if (down.size === 1 && state.view) {
        // One finger stays down after a pinch: keep moving the map with it.
        const entry = [...down.entries()][0];
        startDrag(entry[0], entry[1].x, entry[1].y);
      }
      if (down.size === 0) {
        drag = null;
        pinch = null;
        el.graph.classList.remove('panning');
        if (moved) {
          // A drag or a pinch must not count as a click on a station under the pointer.
          suppressClick = true;
          window.clearTimeout(suppressTimer);
          suppressTimer = window.setTimeout(() => { suppressClick = false; }, 0);
        }
        moved = false;
      }
    }
    el.graph.addEventListener('pointerup', endPointer);
    el.graph.addEventListener('pointercancel', endPointer);
    el.graph.addEventListener('click', (event) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.stopPropagation();
      event.preventDefault();
    }, true);

    let resizeTimer = null;
    window.addEventListener('resize', () => {
      if (!state.graphBox) return;
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!state.graphBox) return;
        if (state.viewMode === 'fit') fitView();
        else if (state.view) applyView();
      }, 100);
    });
  }

  function render() {
    renderIgnoreMeta();
    if (!state.data) {
      el.graphTitle.textContent = 'Metro map';
      renderChips();
      renderLegend();
      graphMessage('No analysis yet', 'Enter a repository and a pull request number, then press Analyze. Use "Start from a file" to look up open PRs by path.');
      clear(el.prBody);
      const prRow = document.createElement('tr');
      const prCell = document.createElement('td');
      prCell.colSpan = 9;
      prCell.className = 'emptyrow';
      prCell.textContent = 'No analysis yet.';
      prRow.appendChild(prCell);
      el.prBody.appendChild(prRow);
      clear(el.fileBody);
      const fileRow = document.createElement('tr');
      const fileCell = document.createElement('td');
      fileCell.colSpan = 6;
      fileCell.className = 'emptyrow';
      fileCell.textContent = 'No analysis yet.';
      fileRow.appendChild(fileCell);
      el.fileBody.appendChild(fileRow);
      el.kRel.textContent = '0';
      el.kFiles.textContent = '0';
      el.kHot.textContent = '0';
      el.kBp.textContent = '0';
      setStatus('', false);
      return;
    }

    setStatus(state.statusText || '', false);

    const visible = visiblePrs();
    const info = analyzeOverlaps(visible);
    renderGraph(visible, info);
    renderPrTable(visible, info);
    renderFileTable(visible, info);
    renderKpis(visible, info);
  }

  function renderGraph(visible, info) {
    clearGraph();
    const data = state.data;

    if (data.mode === 'pr' && data.start && data.start.number) {
      el.graphTitle.textContent = `Metro map — neighborhood of #${data.start.number} “${truncate(data.start.title, 80)}” (targeting ${data.start.baseRef})`;
    } else if (data.start && data.start.path) {
      el.graphTitle.textContent = `Metro map — open PRs touching ${data.start.path}`;
    } else {
      el.graphTitle.textContent = 'Metro map';
    }

    if (visible.length === 0) {
      const why = state.excludeDrafts || state.onlyOverlapping || state.branches.some((b) => !b.enabled)
        ? 'Every pull request is hidden by the current filters.'
        : data.mode === 'file'
          ? 'No open pull request touches this file right now.'
          : 'This pull request has no related open pull requests.';
      graphMessage('Nothing to draw', why);
      return;
    }

    // Cap what the map draws; the tables always show every visible PR.
    let graphPrs = visible.slice();
    if (graphPrs.length > MAX_GRAPH_PRS) {
      const startPr = graphPrs.find((pr) => pr.isStart);
      const rest = graphPrs
        .filter((pr) => !pr.isStart)
        .sort((a, b) => partnerScore(b, info) - partnerScore(a, info) || a.number - b.number)
        .slice(0, MAX_GRAPH_PRS - (startPr ? 1 : 0));
      graphPrs = startPr ? [startPr, ...rest] : rest;
    }

    const branchNames = state.branches
      .map((branch) => branch.name)
      .filter((name) => graphPrs.some((pr) => pr.baseRef === name));
    if (branchNames.length === 0) {
      graphMessage('Nothing to draw', 'No branch of the visible pull requests is enabled.');
      return;
    }

    // File stations: the files of the visible PRs, hottest first.
    const fileCounts = new Map();
    for (const pr of graphPrs) {
      for (const file of pr.files) {
        fileCounts.set(file.filename, (fileCounts.get(file.filename) || 0) + 1);
      }
    }
    const allFiles = [...fileCounts.keys()].sort(
      (a, b) => fileCounts.get(b) - fileCounts.get(a) || a.localeCompare(b)
    );
    const files = allFiles.slice(0, MAX_GRAPH_FILES);

    // Rails.
    const railY = new Map();
    branchNames.forEach((name, index) => railY.set(name, RAIL_TOP + index * RAIL_GAP));

    // One band of file stations above the first rail and one between every two rails.
    const rows = branchNames.length + 1;
    const rowY = [RAIL_TOP - 72];
    for (let i = 1; i < branchNames.length; i += 1) rowY.push(RAIL_TOP + (i - 0.5) * RAIL_GAP);
    rowY.push(RAIL_TOP + (branchNames.length - 1) * RAIL_GAP + 125);

    const rowFiles = Array.from({ length: rows }, () => []);
    files.forEach((filename, index) => rowFiles[index % rows].push(filename));
    const maxPerRow = Math.max(1, ...rowFiles.map((row) => row.length));

    const groups = new Map(branchNames.map((name) => [name, []]));
    const orderedPrs = graphPrs
      .slice()
      .sort((a, b) => (b.isStart ? 1 : 0) - (a.isStart ? 1 : 0) || a.number - b.number);
    for (const pr of orderedPrs) {
      if (!groups.has(pr.baseRef)) groups.set(pr.baseRef, []);
      groups.get(pr.baseRef).push(pr);
    }
    const maxGroup = Math.max(1, ...[...groups.values()].map((group) => group.length));

    const width = Math.max(
      880,
      STOP_X0 + Math.max(0, maxGroup - 1) * PR_STEP + 110,
      210 + Math.max(0, maxPerRow - 1) * FILE_STEP + 130
    );
    const height = rowY[rowY.length - 1] + 95;

    // The map is zoomed and moved with its viewBox; start from the whole map.
    state.graphBox = { width, height };
    state.view = null;

    const linkEls = [];
    const bpEls = [];
    const prEls = new Map();
    const fileEls = new Map();

    // --- rails
    for (const name of branchNames) {
      const y = railY.get(name);
      const color = colorFor(name);
      const count = groups.get(name) ? groups.get(name).length : 0;
      const group = svgEl('g', { 'data-rail': name });
      group.appendChild(svgEl('line', { class: 'rail', x1: 60, y1: y, x2: width - 40, y2: y, stroke: color }));
      const pillWidth = Math.max(92, name.length * 8 + 58);
      group.appendChild(svgEl('rect', { x: 60, y: y - 14, width: pillWidth, height: 28, rx: 14, fill: color }));
      group.appendChild(
        svgEl('text', {
          x: 60 + pillWidth / 2, y: y + 4, 'text-anchor': 'middle',
          'font-size': 12, 'font-weight': 700, fill: '#fff'
        }, `${name} · ${count}`)
      );
      el.graph.appendChild(group);
    }

    // --- PR stop positions
    const stopPos = new Map();
    for (const name of branchNames) {
      const group = groups.get(name) || [];
      const span = Math.max(0, group.length - 1) * PR_STEP;
      const left = Math.max(STOP_X0, STOP_X0 + (Math.max(0, maxGroup - 1) * PR_STEP - span) / 2);
      group.forEach((pr, index) => {
        stopPos.set(pr.number, { x: left + index * PR_STEP, y: railY.get(name) });
      });
    }

    // --- file station positions
    const filePos = new Map();
    rowFiles.forEach((row, rowIndex) => {
      const span = Math.max(0, row.length - 1) * FILE_STEP;
      const left = Math.max(210, (width - span) / 2);
      row.forEach((filename, index) => {
        filePos.set(filename, { x: left + index * FILE_STEP, y: rowY[rowIndex] });
      });
    });

    // --- connectors (below the stations)
    for (const pr of graphPrs) {
      const from = stopPos.get(pr.number);
      if (!from) continue;
      const color = colorFor(pr.baseRef);
      for (const file of pr.files) {
        const to = filePos.get(file.filename);
        if (!to) continue;
        const hot = info.hotPrFile.has(`${pr.number}|${file.filename}`);
        const line = svgEl('line', {
          x1: from.x, y1: from.y, x2: to.x, y2: to.y,
          stroke: hot ? '#d29922' : '#4a5578',
          'stroke-width': hot ? 4 : 3,
          'stroke-linecap': 'round',
          'stroke-opacity': pr.isStart ? 0.95 : 0.75,
          class: 'lk'
        });
        el.graph.appendChild(line);
        linkEls.push({ el: line, pr: pr.number, file: file.filename });
      }
      // Small coloured tick so a line keeps its branch colour near the stop.
      const tick = svgEl('circle', { cx: from.x, cy: from.y, r: 4.5, fill: color });
      el.graph.appendChild(tick);
    }

    // --- backport links
    const backports = data.backports || [];
    for (const link of backports) {
      const a = stopPos.get(link.from);
      const b = stopPos.get(link.to);
      if (!a || !b) continue;
      const midX = (a.x + b.x) / 2 + 26;
      const midY = (a.y + b.y) / 2;
      const path = svgEl('path', {
        d: `M${a.x},${a.y} Q${midX},${midY} ${b.x},${b.y}`,
        class: 'lkbp'
      });
      el.graph.appendChild(path);
      bpEls.push({ el: path, from: link.from, to: link.to });
    }

    // --- file stations
    for (const filename of files) {
      const pos = filePos.get(filename);
      const prsHere = graphPrs.filter((pr) => pr.files.some((file) => file.filename === filename));
      const hot = prsHere.length > 1;
      const radius = hot ? 17 : 13;
      const group = svgEl('g', { class: 'node', 'data-file': filename });
      group.appendChild(
        svgEl('circle', {
          cx: pos.x, cy: pos.y, r: radius,
          fill: '#232b42',
          stroke: hot ? '#e3b341' : '#7d8bb0',
          'stroke-width': hot ? 2.5 : 2
        })
      );
      const labelAbove = pos.y < RAIL_TOP;
      const labelY = labelAbove ? pos.y - radius - 9 : pos.y + radius + 16;
      group.appendChild(
        svgEl('text', {
          class: 'lblFile', x: pos.x, y: labelY, 'text-anchor': 'middle'
        }, truncate(basename(filename), 20))
      );
      if (hot) {
        const entries = info.byFile.get(filename) || [];
        const merged = O.mergeFileRanges(entries);
        group.appendChild(
          svgEl('text', {
            class: 'lblMuted', x: pos.x, y: labelY + 13, 'text-anchor': 'middle'
          }, `${prsHere.length} PRs · ${formatRanges(merged, 1)}`)
        );
      }
      const title = svgEl('title');
      title.textContent = `${filename}\n${prsHere.length} visible PR(s)`;
      group.appendChild(title);
      const hide = svgEl('g', {
        class: 'filehide',
        transform: `translate(${pos.x + radius - 1},${pos.y - radius + 1})`
      });
      hide.appendChild(svgEl('circle', { class: 'eyebg', cx: 0, cy: 0, r: 9 }));
      const hideIcon = svgEl('g', { transform: 'scale(0.52) translate(-12,-12)' });
      hideIcon.appendChild(svgEl('path', { class: 'eyeline', d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z' }));
      hideIcon.appendChild(svgEl('circle', { class: 'eyeline', cx: 12, cy: 12, r: 3 }));
      hideIcon.appendChild(svgEl('line', { class: 'eyeslash', x1: 3, y1: 21, x2: 21, y2: 3 }));
      hide.appendChild(hideIcon);
      hide.appendChild(svgEl('title', {}, `Hide ${filename} from the map, the overlap check and the file table`));
      hide.addEventListener('click', (event) => {
        event.stopPropagation();
        addIgnoredFile(filename);
      });
      group.appendChild(hide);
      group.addEventListener('pointerenter', () => hoverFile(filename));
      group.addEventListener('pointerleave', clearHover);
      group.addEventListener('click', () => focusFileRow(filename));
      el.graph.appendChild(group);
      fileEls.set(filename, group);
    }

    // --- PR stops
    for (const pr of graphPrs) {
      const pos = stopPos.get(pr.number);
      if (!pos) continue;
      const color = colorFor(pr.baseRef);
      const radius = pr.isStart ? 26 : 18;
      const group = svgEl('g', { class: 'node', 'data-pr': pr.number });
      if (pr.isStart) {
        group.appendChild(svgEl('circle', { class: 'startring', cx: pos.x, cy: pos.y, r: radius + 6 }));
      }
      group.appendChild(svgEl('circle', { cx: pos.x, cy: pos.y, r: radius, fill: color }));
      if (pr.isDraft) {
        group.appendChild(svgEl('circle', { class: 'draftring', cx: pos.x, cy: pos.y, r: radius + 6 }));
      }
      group.appendChild(
        svgEl('text', {
          class: 'lblPR', x: pos.x, y: pos.y + 4, 'text-anchor': 'middle',
          'font-size': pr.isStart ? 13 : 11
        }, `#${pr.number}`)
      );
      const subtitle = pr.isStart ? `START · ${truncate(pr.title, 22)}` : truncate(pr.title, 16);
      group.appendChild(
        svgEl('text', { class: 'lblSub', x: pos.x, y: pos.y + radius + 16, 'text-anchor': 'middle' }, subtitle)
      );
      const title = svgEl('title');
      title.textContent = `#${pr.number} ${pr.title}\nby @${pr.author} → ${pr.baseRef}${pr.isDraft ? ' (draft)' : ''}\n${pr.files.length} file(s) in view`;
      group.appendChild(title);
      group.addEventListener('pointerenter', () => hoverPr(pr.number));
      group.addEventListener('pointerleave', clearHover);
      group.addEventListener('click', () => jumpToPr(pr.number));
      el.graph.appendChild(group);
      prEls.set(pr.number, group);
    }

    state.hover = { linkEls, bpEls, prEls, fileEls, filePrs: new Map() };
    for (const pr of graphPrs) {
      for (const file of pr.files) {
        if (!filePos.has(file.filename)) continue;
        if (!state.hover.filePrs.has(file.filename)) state.hover.filePrs.set(file.filename, new Set());
        state.hover.filePrs.get(file.filename).add(pr.number);
      }
    }

    // Tell the user when the map shows fewer stations than the tables.
    const notes = [];
    if (allFiles.length > files.length) notes.push(`map shows ${files.length} of ${allFiles.length} files`);
    if (visible.length > graphPrs.length) notes.push(`map shows ${graphPrs.length} of ${visible.length} PRs`);
    if (notes.length) {
      const current = el.graphStatus.textContent;
      setStatus(`${current}${current ? ' · ' : ''}${notes.join(' · ')}`, false);
    }

    fitView();
  }

  function partnerScore(pr, info) {
    const partners = info.partners.get(pr.number);
    if (!partners) return 0;
    let score = 0;
    for (const partner of partners.values()) score += partner.hotFiles.size * 2 + 1;
    return score;
  }

  // -------------------------------------------------------------------- hover

  function allGraphNodes() {
    if (!state.hover) return [];
    return [
      ...state.hover.prEls.values(),
      ...state.hover.fileEls.values(),
      ...state.hover.linkEls.map((link) => link.el),
      ...state.hover.bpEls.map((link) => link.el)
    ];
  }

  function hoverPr(number) {
    if (!state.hover) return;
    const nodes = allGraphNodes();
    for (const node of nodes) node.classList.add('dim');
    const prNode = state.hover.prEls.get(number);
    if (prNode) prNode.classList.remove('dim');
    for (const link of state.hover.linkEls) {
      if (link.pr !== number) continue;
      link.el.classList.remove('dim');
      const fileNode = state.hover.fileEls.get(link.file);
      if (fileNode) fileNode.classList.remove('dim');
    }
    for (const link of state.hover.bpEls) {
      if (link.from === number || link.to === number) link.el.classList.remove('dim');
    }
  }

  function hoverFile(filename) {
    if (!state.hover) return;
    const nodes = allGraphNodes();
    for (const node of nodes) node.classList.add('dim');
    const fileNode = state.hover.fileEls.get(filename);
    if (fileNode) fileNode.classList.remove('dim');
    const prs = state.hover.filePrs.get(filename) || new Set();
    for (const number of prs) {
      const prNode = state.hover.prEls.get(number);
      if (prNode) prNode.classList.remove('dim');
    }
    for (const link of state.hover.linkEls) {
      if (link.file === filename) link.el.classList.remove('dim');
    }
    for (const link of state.hover.bpEls) {
      if (prs.has(link.from) && prs.has(link.to)) link.el.classList.remove('dim');
    }
  }

  function clearHover() {
    for (const node of allGraphNodes()) node.classList.remove('dim');
  }

  // ------------------------------------------------------------------- tables

  function workOrder(prs) {
    const sources = new Set((state.data.backports || []).map((link) => link.from));
    const targets = new Set((state.data.backports || []).map((link) => link.to));
    const rank = (pr) => {
      if (pr.isDraft) return 3;
      if (sources.has(pr.number)) return 0;
      if (targets.has(pr.number)) return 2;
      return 1;
    };
    return prs.slice().sort((a, b) => rank(a) - rank(b) || a.number - b.number);
  }

  function renderPrTable(visible, info) {
    clear(el.prBody);
    if (visible.length === 0) {
      const row = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 9;
      td.className = 'emptyrow';
      td.textContent = 'No pull request to show.';
      row.appendChild(td);
      el.prBody.appendChild(row);
      return;
    }

    const backports = state.data.backports || [];
    const ordered = workOrder(visible);
    ordered.forEach((pr, index) => {
      const row = document.createElement('tr');
      row.id = `pr-row-${pr.number}`;
      row.dataset.url = pr.url;
      if (index === 0) row.classList.add('primary');
      if (state.selectedPr === pr.number) row.classList.add('selected');

      // PR number + GitHub link icon.
      const prCell = cell();
      const link = document.createElement('a');
      link.className = 'prlink mono';
      link.href = pr.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = 'Open this pull request on GitHub';
      link.textContent = `#${pr.number}`;
      const icon = document.createElement('span');
      icon.className = 'ghicon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = '↗';
      link.appendChild(icon);
      prCell.appendChild(link);
      row.appendChild(prCell);

      // Title (with status inline).
      const titleCell = cell();
      const titleText = document.createElement('span');
      titleText.textContent = pr.isStart ? `${truncate(pr.title, 90)} (start)` : truncate(pr.title, 110);
      titleCell.appendChild(titleText);
      if (pr.isDraft) {
        titleCell.appendChild(document.createTextNode(' '));
        titleCell.appendChild(badge('Draft', '#d29922'));
      } else if (pr.state && pr.state !== 'open') {
        titleCell.appendChild(document.createTextNode(' '));
        titleCell.appendChild(badge(pr.state, '#8b93a7'));
      }
      row.appendChild(titleCell);

      // Target branch + author, stacked.
      const targetCell = cell();
      targetCell.appendChild(badge(pr.baseRef, colorFor(pr.baseRef)));
      const author = document.createElement('div');
      author.className = 'muted';
      author.style.fontSize = '11px';
      author.style.marginTop = '3px';
      author.textContent = `@${pr.author}`;
      targetCell.appendChild(author);
      row.appendChild(targetCell);

      // Dates: opened and last activity, stacked.
      const datesCell = cell();
      const opened = document.createElement('div');
      opened.appendChild(document.createTextNode('opened '));
      opened.appendChild(dateNode(pr.createdAt));
      datesCell.appendChild(opened);
      const activity = document.createElement('div');
      activity.style.marginTop = '3px';
      activity.appendChild(document.createTextNode('active '));
      activity.appendChild(dateNode(pr.updatedAt));
      datesCell.appendChild(activity);
      row.appendChild(datesCell);

      // Comments: conversation plus review, total first.
      const commentsCell = cell();
      const hasCounts = Number.isFinite(pr.comments) || Number.isFinite(pr.reviewComments);
      if (!hasCounts) {
        commentsCell.appendChild(document.createTextNode('—'));
      } else {
        const talk = Number(pr.comments) || 0;
        const review = Number(pr.reviewComments) || 0;
        const wrap = document.createElement('span');
        wrap.className = 'cmts';
        wrap.appendChild(document.createTextNode(String(talk + review)));
        const sub = document.createElement('span');
        sub.className = 'sub';
        sub.textContent = `${talk} + ${review} rev`;
        sub.title = `${talk} conversation comment(s), ${review} review comment(s)`;
        wrap.appendChild(sub);
        commentsCell.appendChild(wrap);
        commentsCell.title = sub.title;
      }
      row.appendChild(commentsCell);

      // Tags: the labels of the PR, three at most.
      const tagsCell = cell();
      tagsCell.className = 'tagcell';
      const labels = pr.labels || [];
      if (labels.length === 0) {
        tagsCell.appendChild(document.createTextNode('—'));
      } else {
        for (const name of labels.slice(0, 3)) {
          const tag = badge(name, '#8b93a7');
          tag.className = 'badge tag';
          tag.title = name;
          tagsCell.appendChild(tag);
        }
        if (labels.length > 3) {
          const more = document.createElement('span');
          more.className = 'muted mono';
          more.textContent = ` +${labels.length - 3}`;
          more.title = labels.slice(3).join(', ');
          tagsCell.appendChild(more);
        }
      }
      row.appendChild(tagsCell);

      // Changes: hunks count on the first line, lines on the second.
      const changesCell = cell();
      const hunkCount = Number.isFinite(pr.hunks) ? pr.hunks : 0;
      const hunkText = document.createElement('span');
      hunkText.className = hunkCount > 0 ? 'mono' : 'mono muted';
      hunkText.textContent = `${hunkCount} hunk${hunkCount === 1 ? '' : 's'}`;
      hunkText.title = `${hunkCount} diff hunk(s) across all changed files`;
      changesCell.appendChild(hunkText);
      const fileAdd = (pr.files || []).reduce((sum, file) => sum + (Number(file.additions) || 0), 0);
      const fileDel = (pr.files || []).reduce((sum, file) => sum + (Number(file.deletions) || 0), 0);
      const prAdd = Number.isFinite(pr.additions) ? pr.additions : null;
      const prDel = Number.isFinite(pr.deletions) ? pr.deletions : null;
      if ((pr.files || []).length > 0) {
        const line = changeLine(fileAdd, fileDel, 'chg');
        line.title = 'Files in view';
        changesCell.appendChild(line);
      }
      if (prAdd !== null || prDel !== null) {
        const whole = changeLine(prAdd || 0, prDel || 0, 'chg total');
        whole.title = 'The whole pull request, all changed files';
        changesCell.appendChild(whole);
      }
      changesCell.title = 'First line: the files in view. Second line: the whole pull request.';
      row.appendChild(changesCell);

      // Relation: overlap + backport links, stacked.
      const partners = info.partners.get(pr.number) || new Map();
      const hotFiles = new Set();
      for (const partner of partners.values()) for (const file of partner.hotFiles) hotFiles.add(file);
      const asTarget = backports.find((link) => link.to === pr.number);
      const asSource = backports.find((link) => link.from === pr.number);
      const relationCell = cell();
      if (hotFiles.size > 0) {
        const first = [...hotFiles][0];
        const file = pr.files.find((item) => item.filename === first);
        const label = `Overlap · ${basename(first)} ${formatRanges(file ? file.addedLines : [], 1)}${hotFiles.size > 1 ? ` +${hotFiles.size - 1}` : ''}`;
        const overlapBadge = badge(label, '#d29922');
        overlapBadge.title = [...hotFiles]
          .map((filename) => {
            const entry = pr.files.find((item) => item.filename === filename);
            return `${filename} ${formatRanges(entry ? entry.addedLines : [], 2)}`;
          })
          .join('\n');
        relationCell.appendChild(overlapBadge);
      } else if (partners.size > 0) {
        relationCell.appendChild(badge('Same files · no line overlap', '#8b93a7'));
      } else {
        const none = document.createElement('span');
        none.className = 'muted';
        none.textContent = 'No overlap';
        relationCell.appendChild(none);
      }
      if (asTarget || asSource) {
        const br = document.createElement('br');
        relationCell.appendChild(br);
        if (asTarget) {
          const text = document.createElement('span');
          text.textContent = `Backport of #${asTarget.from} → ${pr.baseRef}`;
          relationCell.appendChild(text);
          const reason = document.createElement('div');
          reason.className = 'muted';
          reason.style.fontSize = '11px';
          reason.textContent = asTarget.reasons.join('; ');
          relationCell.appendChild(reason);
        } else {
          const text = document.createElement('span');
          text.textContent = `Source of backport #${asSource.to} → ${asSource.branchTo}`;
          relationCell.appendChild(text);
        }
      } else if (visible.length <= 1) {
        const note = document.createElement('div');
        note.className = 'muted';
        note.style.fontSize = '11px';
        note.textContent = 'No related PR';
        relationCell.appendChild(note);
      }
      row.appendChild(relationCell);

      // Suggested action
      row.appendChild(cell(actionFor(pr, info, asTarget, asSource)));

      // Row click loads this PR number and restarts the analysis, so you can
      // move from one PR to another. The GitHub link is the ↗ icon next to the number.
      row.addEventListener('click', (event) => {
        if (event.target.closest('a')) return;
        if (state.busy) return;
        const repo = (state.data && state.data.repo) ? state.data.repo : el.repo.value.trim();
        jumpToPr(pr.number);
        el.repo.value = repo;
        setMode('pr', false);
        el.start.value = String(pr.number);
        runAnalysis();
      });
      row.addEventListener('pointerenter', () => hoverPr(pr.number));
      row.addEventListener('pointerleave', clearHover);

      el.prBody.appendChild(row);
    });
  }

  function actionFor(pr, info, asTarget, asSource) {
    const action = document.createElement('span');
    action.className = 'action';
    const partners = info.partners.get(pr.number) || new Map();
    let firstHotPartner = null;
    for (const partner of partners.values()) {
      if (partner.hotFiles.size > 0) {
        firstHotPartner = partner;
        break;
      }
    }
    if (pr.isDraft) {
      action.classList.add('warn');
      action.textContent = asTarget ? `Draft backport — send after #${asTarget.from} lands` : 'Draft — wait for the author';
      return action;
    }
    if (asSource) {
      action.classList.add('ok');
      action.textContent = `Review first: source of #${asSource.to}`;
      return action;
    }
    if (asTarget) {
      action.classList.add('warn');
      action.textContent = `Land #${asTarget.from} first, then rebase`;
      return action;
    }
    if (firstHotPartner) {
      action.classList.add('warn');
      action.textContent = `Overlaps #${firstHotPartner.partner} — rebase the later one`;
      return action;
    }
    if (partners.size > 0) {
      action.textContent = 'Same files, no rebase needed';
      return action;
    }
    action.classList.add('ok');
    action.textContent = 'No conflicts found';
    return action;
  }

  function renderFileTable(visible, info) {
    clear(el.fileBody);
    const rows = new Map();
    for (const [filename, entries] of info.byFile) {
      const prs = [...new Set(entries.map((entry) => entry.pr))];
      rows.set(filename, prs);
    }
    if (rows.size === 0) {
      const row = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'emptyrow';
      td.textContent = 'No files in view.';
      row.appendChild(td);
      el.fileBody.appendChild(row);
      return;
    }

    const sorted = [...rows.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
    );

    sorted.forEach(([filename, prs], index) => {
      const row = document.createElement('tr');
      row.id = `file-row-${index}`;
      row.dataset.file = filename;
      row.appendChild(cell(filename));

      const prCell = cell();
      const numbers = prs.map((pr) => pr.number).sort((a, b) => a - b);
      prCell.appendChild(document.createTextNode(numbers.slice(0, 6).map((n) => `#${n}`).join(', ')));
      if (numbers.length > 6) prCell.appendChild(document.createTextNode(` +${numbers.length - 6}`));
      row.appendChild(prCell);

      const entries = info.byFile.get(filename) || [];
      row.appendChild(cell(formatRanges(O.mergeFileRanges(entries), 2)));

      const branchCell = cell();
      const branches = [...new Set(prs.map((pr) => pr.baseRef))].sort();
      for (const name of branches) {
        branchCell.appendChild(badge(name, colorFor(name)));
        branchCell.appendChild(document.createTextNode(' '));
      }
      row.appendChild(branchCell);

      const pairs = info.filePairs.get(filename) || [];
      const riskCell = cell();
      if (pairs.length === 0) {
        riskCell.appendChild(document.createTextNode('—'));
      } else {
        const hot = pairs.filter((pair) => pair.intersects).length;
        const percent = Math.round((hot / pairs.length) * 100);
        const bar = document.createElement('span');
        bar.className = 'bar';
        const fill = document.createElement('i');
        fill.style.width = `${percent}%`;
        bar.appendChild(fill);
        riskCell.appendChild(bar);
        riskCell.appendChild(document.createTextNode(` ${percent}%`));
      }
      row.appendChild(riskCell);
      row.appendChild(hideCell(filename));

      el.fileBody.appendChild(row);
    });

    state.fileRows = new Map(sorted.map(([filename], index) => [filename, `file-row-${index}`]));
  }

  function renderKpis(visible, info) {
    const startVisible = visible.some((pr) => pr.isStart);
    el.kRel.textContent = String(Math.max(0, visible.length - (startVisible ? 1 : 0)));

    let files = 0;
    let hot = 0;
    for (const [, entries] of info.byFile) {
      const count = new Set(entries.map((entry) => entry.pr.number)).size;
      files += 1;
      if (count >= 2) hot += 1;
    }
    el.kFiles.textContent = String(files);
    el.kHot.textContent = String(hot);

    const visibleNumbers = new Set(visible.map((pr) => pr.number));
    const links = (state.data.backports || []).filter(
      (link) => visibleNumbers.has(link.from) && visibleNumbers.has(link.to)
    );
    el.kBp.textContent = String(links.length);
  }

  // --------------------------------------------------------------- row jumps

  function focusPrRow(number) {
    const row = document.getElementById(`pr-row-${number}`);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('flash');
    window.setTimeout(() => row.classList.remove('flash'), 1400);
  }

  /** Jump to a pull request inside the app: select it, focus its table row and
   *  its stop on the metro map, and scroll the map into view. */
  function jumpToPr(number) {
    state.selectedPr = number;
    // Keep the selected highlight in sync across re-renders.
    for (const row of document.querySelectorAll('#prBody tr.selected')) row.classList.remove('selected');
    const row = document.getElementById(`pr-row-${number}`);
    if (row) {
      row.classList.add('selected');
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      row.classList.add('flash');
      window.setTimeout(() => row.classList.remove('flash'), 1400);
    }
    // Highlight the matching stop on the metro map and bring the map into view.
    if (state.hover && state.hover.prEls) {
      for (const node of state.hover.prEls.values()) node.classList.remove('selected');
      const node = state.hover.prEls.get(number);
      if (node) {
        node.classList.add('selected');
        try { el.stage.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (err) { /* ignore */ }
      }
    }
  }

  /** Move one step back in the navigation history. */
  function navigateBack() {
    if (state.busy) return;
    if (state.historyIndex <= 0) return;
    state.historyIndex -= 1;
    const entry = state.history[state.historyIndex];
    if (!entry) return;
    state.navigating = true;
    el.repo.value = entry.repo;
    setMode(entry.mode, false);
    el.start.value = entry.query;
    updateNavButtons();
    runAnalysis();
  }

  /** Move one step forward in the navigation history. */
  function navigateForward() {
    if (state.busy) return;
    if (state.historyIndex >= state.history.length - 1) return;
    state.historyIndex += 1;
    const entry = state.history[state.historyIndex];
    if (!entry) return;
    state.navigating = true;
    el.repo.value = entry.repo;
    setMode(entry.mode, false);
    el.start.value = entry.query;
    updateNavButtons();
    runAnalysis();
  }

  function updateNavButtons() {
    if (el.navBack) el.navBack.disabled = state.historyIndex <= 0;
    if (el.navForward) el.navForward.disabled = state.historyIndex >= state.history.length - 1 || state.history.length === 0;
  }

  function focusFileRow(filename) {
    const id = state.fileRows ? state.fileRows.get(filename) : null;
    if (!id) return;
    const row = document.getElementById(id);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('flash');
    window.setTimeout(() => row.classList.remove('flash'), 1400);
  }

  boot();
})();
