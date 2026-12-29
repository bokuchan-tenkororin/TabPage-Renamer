/* TabPage Renamer v1.5.0 - application logic */
(function () {
  'use strict';

  const I18N = window.TPR_I18N;
  const t = I18N.t, setLang = I18N.setLang, applyI18n = I18N.apply;
  const IC = window.TPR_ICONS;
  const API = window.TPR_API;

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  const uid = () => 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  /* ---------------- state ---------------- */
  const S = {
    mode: 'seq', target: 'file', part: 'name',
    seq: { prefix: '', suffix: '', start: 1, digits: 3, step: 1 },
    rep: { before: '', after: '' },
    items: [],                 // { id, name, path, isDir }
    selected: new Set(),
    baseDir: null,
    split: 50,                  // left pane width (%) in the rename box
    zoom: 100,                  // rename list zoom (50-150%)
    sidebarOpen: true,
    sidebarWidth: 180,          // sidebar width in pixels
    theme: 'light',
    history: { undo: [], redo: [] },
    treeExpanded: new Set(),
    treeCache: new Map(),
    treeSelection: new Set(),
    autoRefresh: { enabled: false, intervalSec: 30 },
    info: { home: '/', roots: [] },
  };
  const SETTINGS_KEY = 'tpr.settings.v1';

  function loadSettings() {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null'); } catch { /* ignore */ }
    if (!raw || typeof raw !== 'object') return;
    if (['seq', 'replace'].includes(raw.mode)) S.mode = raw.mode;
    if (['file', 'folder'].includes(raw.target)) S.target = raw.target;
    if (['name', 'ext', 'both'].includes(raw.part)) S.part = raw.part;
    if (raw.seq) {
      for (const k of ['prefix', 'suffix']) if (typeof raw.seq[k] === 'string') S.seq[k] = raw.seq[k];
      for (const k of ['start', 'digits', 'step']) if (Number.isFinite(raw.seq[k])) S.seq[k] = raw.seq[k];
    }
    if (raw.rep) {
      for (const k of ['before', 'after']) if (typeof raw.rep[k] === 'string') S.rep[k] = raw.rep[k];
    }
    if (typeof raw.baseDir === 'string' && raw.baseDir) S.baseDir = raw.baseDir;
    if (Number.isFinite(raw.split)) S.split = raw.split;
    if (Number.isFinite(raw.zoom)) S.zoom = Math.min(150, Math.max(50, raw.zoom));
    if (Number.isFinite(raw.sidebarWidth)) S.sidebarWidth = Math.min(520, Math.max(140, raw.sidebarWidth));
    if (typeof raw.sidebarOpen === 'boolean') S.sidebarOpen = raw.sidebarOpen;
    if (raw.theme === 'dark' || raw.theme === 'light') S.theme = raw.theme;
    if (raw.autoRefresh && typeof raw.autoRefresh === 'object') {
      if (typeof raw.autoRefresh.enabled === 'boolean') S.autoRefresh.enabled = raw.autoRefresh.enabled;
      if (Number.isFinite(raw.autoRefresh.intervalSec) && raw.autoRefresh.intervalSec >= 1) {
        S.autoRefresh.intervalSec = Math.floor(raw.autoRefresh.intervalSec);
      }
    }
  }
  function saveSettingsNow() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        mode: S.mode, target: S.target, part: S.part,
        seq: S.seq, rep: S.rep, baseDir: S.baseDir, split: S.split,
        zoom: S.zoom, sidebarOpen: S.sidebarOpen, sidebarWidth: S.sidebarWidth, theme: S.theme,
        autoRefresh: { enabled: S.autoRefresh.enabled, intervalSec: S.autoRefresh.intervalSec },
      }));
    } catch { /* ignore */ }
  }
  // localStorage writes are synchronous; coalesce bursts (keystrokes, drags)
  // into one write, and flush any pending write when the page goes away.
  let saveTimer = null;
  function saveSettings() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = null; saveSettingsNow(); }, 200);
  }
  window.addEventListener('beforeunload', () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; saveSettingsNow(); }
  });

  /* ---------------- helpers ---------------- */
  function toast(msg, kind) {
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    $('#toast-root').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateY(6px)'; }, 3800);
    setTimeout(() => el.remove(), 4300);
  }
  function joinPath(base, rel) {
    const sep = String(base).includes('\\') && !String(base).includes('/') ? '\\' : '/';
    const b = String(base).replace(/[\\/]+$/, '');
    const r = String(rel).replace(/^[\\/]+/, '');
    return b + sep + r;
  }
  function baseOf(p) {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    return i >= 0 ? p.slice(i + 1) : p;
  }
  function dirOf(p) {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    if (i < 0) return p;
    if (i === 0) return p.slice(0, 1);                 // "/foo" -> "/"
    if (i === 2 && p[1] === ':') return p.slice(0, 3);  // "C:\foo" -> "C:\"
    return p.slice(0, i);
  }
  function splitName(name) {
    const i = name.lastIndexOf('.');
    if (i > 0) return { base: name.slice(0, i), ext: name.slice(i + 1), hasDot: true };
    return { base: name, ext: '', hasDot: false };
  }
  function replaceAll(s, from, to) { return s.split(from).join(to); }
  const utf8Encoder = new TextEncoder();

  /* ---------------- rename preview ---------------- */
  function preview(item, index) {
    const { base, ext, hasDot } = splitName(item.name);
    if (S.mode === 'seq') {
      const num = String(S.seq.start + index * S.seq.step).padStart(Math.max(1, S.seq.digits), '0');
      const gen = S.seq.prefix + num + S.seq.suffix;
      if (S.part === 'name') return hasDot ? gen + '.' + ext : gen;
      if (S.part === 'ext') return base + '.' + gen;
      return gen;                                   // name & extension
    }
    const from = S.rep.before, to = S.rep.after;
    if (!from) return item.name;
    if (S.part === 'name') return hasDot ? replaceAll(base, from, to) + '.' + ext : replaceAll(base, from, to);
    if (S.part === 'ext') return hasDot ? base + '.' + replaceAll(ext, from, to) : base + '.' + replaceAll('', from, to);
    return replaceAll(item.name, from, to);           // name & extension
  }

  /* ---------------- rendering ---------------- */
  const listBefore = $('#list-before');
  const listAfter = $('#list-after');

  // Keep the before/after panes scrolled together.
  let syncingScroll = false;
  [listBefore, listAfter].forEach((list) => {
    list.addEventListener('scroll', () => {
      if (syncingScroll) return;
      const other = list === listBefore ? listAfter : listBefore;
      if (other.scrollTop === list.scrollTop && other.scrollLeft === list.scrollLeft) return;
      syncingScroll = true;
      other.scrollTop = list.scrollTop;
      other.scrollLeft = list.scrollLeft;
      requestAnimationFrame(() => { syncingScroll = false; });
    });
  });

  function emptyHtml(which) {
    return '<div class="empty-state"><div class="big">' + (which === 'before' ? '＋' : '→') + '</div>' +
      '<div>' + esc(t(which === 'before' ? 'box.emptyBefore' : 'box.emptyAfter')) + '</div>' +
      // The registration hint belongs to the "before" pane only.
      (which === 'before' ? '<div class="sub">' + esc(t('box.emptySub')) + '</div>' : '') + '</div>';
  }
  function rowHtml(item, display) {
    const sel = S.selected.has(item.id) ? ' selected' : '';
    const shown = esc(display);
    return '<div class="row' + sel + '" draggable="true" data-id="' + esc(item.id) + '" title="' + esc(item.path) + '">' +
      '<span class="handle">⠿</span>' + (item.isDir ? IC.folder : IC.file) +
      '<span class="name">' + shown + '</span>' +
      '<button type="button" class="row-del" data-act="del" data-id="' + esc(item.id) + '" title="' + esc(t('btn.remove')) + '">×</button>' +
      '</div>';
  }
  // Rebuilding both panes is the expensive part of every keystroke/click,
  // so coalesce bursts of render requests into one repaint per frame.
  let renderQueued = false;
  let lastZoomApplied = null;
  function render() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; renderNow(); });
  }
  function renderNow() {
    const n = S.items.length;
    $('#count-before').textContent = String(n);
    $('#count-after').textContent = String(n);
    listBefore.innerHTML = n ? S.items.map((it) => rowHtml(it, it.name)).join('') : emptyHtml('before');
    listAfter.innerHTML = n ? S.items.map((it, i) => rowHtml(it, preview(it, i))).join('') : emptyHtml('after');
    if (lastZoomApplied !== S.zoom) {
      lastZoomApplied = S.zoom;
      [listBefore, listAfter].forEach((el) => { el.style.zoom = String(S.zoom / 100); });
    }
    $('#target-hint').textContent = t(S.target === 'file' ? 'target.hint.file' : 'target.hint.folder');
  }

  /* ---------------- selection / internal drag ---------------- */
  let lastSelId = null;
  let dragIds = [];
  let picking = false;
  let treeDrag = null;
  let treeAnchor = null;

  function onRowClick(e, id) {
    if (e.metaKey || e.ctrlKey) {
      if (S.selected.has(id)) S.selected.delete(id); else S.selected.add(id);
      lastSelId = id;
    } else if (e.shiftKey && lastSelId && S.selected.has(lastSelId)) {
      const a = S.items.findIndex((x) => x.id === lastSelId);
      const b = S.items.findIndex((x) => x.id === id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        for (let i = lo; i <= hi; i++) S.selected.add(S.items[i].id);
      }
    } else {
      S.selected = new Set([id]);
      lastSelId = id;
    }
    render();
  }
  let indicatorKey = '';
  function clearInsertIndicators() {
    indicatorKey = '';
    $$('.row.insert-before, .row.insert-after').forEach((r) =>
      r.classList.remove('insert-before', 'insert-after'));
  }
  function clearIndicators() {
    clearInsertIndicators();
    $$('.row.dragging').forEach((r) => r.classList.remove('dragging'));
  }
  function hasExternalFiles(e) {
    const types = e.dataTransfer && e.dataTransfer.types ? Array.from(e.dataTransfer.types) : [];
    return types.includes('Files');
  }
  // Move the dragged group (preserving its internal order) to the
  // insertion point next to toId in the remaining items.
  function reorder(fromIds, toId, before) {
    const dragged = S.items.filter((x) => fromIds.includes(x.id));
    if (!dragged.length) return;
    if (toId && fromIds.includes(toId)) return;   // dropped onto the group itself
    const rest = S.items.filter((x) => !fromIds.includes(x.id));
    let to = toId ? rest.findIndex((x) => x.id === toId) : -1;
    if (to < 0) to = rest.length;
    else if (!before) to++;
    rest.splice(to, 0, ...dragged);
    S.items = rest;
    render();
  }

  [listBefore, listAfter].forEach((list) => {
    list.addEventListener('click', (e) => {
      const del = e.target.closest('.row-del');
      if (del) {
        e.stopPropagation();
        const id = del.dataset.id;
        S.items = S.items.filter((x) => x.id !== id);
        S.selected.delete(id);
        render();
        return;
      }
      const row = e.target.closest('.row');
      if (row) onRowClick(e, row.dataset.id);
    });
    list.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.row');
      if (!row) return;
      const id = row.dataset.id;
      // Dragging an unselected row selects it alone (Finder-style);
      // dragging a selected row moves the whole selection together.
      // Update classes in place instead of re-rendering: rebuilding the
      // row's DOM mid-dragstart can abort the drag in some browsers.
      if (!S.selected.has(id)) {
        S.selected = new Set([id]);
        lastSelId = id;
        $$('.row.selected').forEach((r) => r.classList.remove('selected'));
      }
      dragIds = S.items.filter((x) => S.selected.has(x.id)).map((x) => x.id);
      if (!dragIds.includes(id)) dragIds = [id];
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', 'tpr:' + dragIds.join(',')); } catch { /* ignore */ }
      $$('.row').forEach((r) => {
        if (dragIds.includes(r.dataset.id)) { r.classList.add('dragging'); r.classList.add('selected'); }
      });
    });
    list.addEventListener('dragover', (e) => {
      if (dragIds.length) {
        e.preventDefault();
        e.stopPropagation();
        const row = e.target.closest('.row');
        if (row && !dragIds.includes(row.dataset.id)) {
          const r = row.getBoundingClientRect();
          const before = e.clientY < r.top + r.height / 2;
          // dragover fires continuously: only touch the DOM when the
          // insertion point actually changes.
          const key = row.dataset.id + (before ? ':b' : ':a');
          if (key !== indicatorKey) {
            clearInsertIndicators();
            indicatorKey = key;
            $$('.row[data-id="' + CSS.escape(row.dataset.id) + '"]').forEach((el) =>
              el.classList.add(before ? 'insert-before' : 'insert-after'));
          }
        } else if (indicatorKey) {
          clearInsertIndicators();
        }
      } else if (treeDrag) {
        e.preventDefault();
        e.stopPropagation();
        $('#rename-box').classList.add('drop-active');
      }
    });
    list.addEventListener('dragleave', (e) => {
      if (!list.contains(e.relatedTarget)) $('#rename-box').classList.remove('drop-active');
    });
    list.addEventListener('drop', (e) => {
      if (dragIds.length) {
        e.preventDefault();
        e.stopPropagation();
        const row = e.target.closest('.row');
        const ids = dragIds;
        if (row && ids.includes(row.dataset.id)) {
          // Dropped back onto the dragged group: leave the order unchanged.
        } else if (row) {
          const r = row.getBoundingClientRect();
          reorder(ids, row.dataset.id, e.clientY < r.top + r.height / 2);
        } else {
          reorder(ids, null, false);
        }
        dragIds = [];
        clearIndicators();
        $('#rename-box').classList.remove('drop-active');
      }
    });
  });
  document.addEventListener('dragend', () => {
    dragIds = [];
    clearIndicators();
    $('#rename-box').classList.remove('drop-active');
  });

  /* ---------------- item add / remove / clear ---------------- */
  function addItems(incoming) {
    if (!incoming || !incoming.length) return;
    const dirFlags = new Set([...S.items, ...incoming].map((x) => !!x.isDir));
    if (dirFlags.size > 1) { toast(t('toast.mixed'), 'err'); return; }
    const wantedDir = S.target === 'folder';
    if (incoming.some((x) => !!x.isDir !== wantedDir)) { toast(t('toast.wrongType'), 'err'); return; }
    const seen = new Set(S.items.map((x) => x.path));
    let added = 0;
    for (const it of incoming) {
      if (seen.has(it.path)) continue;
      seen.add(it.path);
      S.items.push({ id: uid(), name: it.name, path: it.path, isDir: !!it.isDir });
      added++;
    }
    if (added) toast(t('toast.added', { n: added }), 'ok');
    render();
  }
  function removeSelected() {
    if (!S.selected.size) { toast(t('toast.noSelection'), 'warn'); return; }
    const n = S.selected.size;
    S.items = S.items.filter((x) => !S.selected.has(x.id));
    S.selected.clear();
    lastSelId = null;
    toast(t('toast.removed', { n }), 'ok');
    render();
  }
  function clearItems() {
    S.items = [];
    S.selected.clear();
    lastSelId = null;
    render();
  }

  /* ---------------- picker modal ---------------- */
  const pickerRoot = $('#picker-root');
  let pickerResolve = null;
  let P = null;

  function openPicker(opts) {
    return new Promise((resolve) => {
      if (pickerResolve) pickerResolve(null);
      pickerResolve = resolve;
      P = {
        type: opts.type || S.target,
        single: !!opts.single,
        allowCurrent: !!opts.allowCurrent,
        checked: new Set(),
        path: opts.startPath || S.baseDir || S.info.home || '/',
        entries: [],
      };
      pickerRoot.innerHTML =
        '<div class="overlay"><div class="modal" role="dialog" aria-modal="true">' +
        '<div class="modal-head"><span data-i18n="picker.title"></span><button type="button" class="modal-close" data-act="close">×</button></div>' +
        '<div class="picker-bar"><input type="text" id="pk-path" spellcheck="false" autocomplete="off">' +
        '<button type="button" class="btn" id="pk-go" data-i18n="picker.go"></button>' +
        '<button type="button" class="btn" id="pk-up" data-i18n="picker.up"></button></div>' +
        '<div class="picker-roots" id="pk-roots"></div>' +
        '<div class="picker-list" id="pk-list"></div>' +
        '<div class="picker-foot"><span class="picker-status" id="pk-status"></span>' +
        '<div class="toolbar-right">' +
        (P.allowCurrent ? '<button type="button" class="btn" id="pk-current" data-i18n="picker.selectFolder"></button>' : '') +
        '<button type="button" class="btn" data-act="close" data-i18n="picker.cancel"></button>' +
        '<button type="button" class="btn primary" id="pk-ok"></button></div></div>' +
        '</div></div>';
      applyI18n(pickerRoot);
      $('#pk-ok', pickerRoot).textContent = t('picker.select');
      const roots = S.info.roots || [];
      $('#pk-roots', pickerRoot).innerHTML = roots.map((r, i) =>
        '<button type="button" class="root-btn" data-path="' + esc(r.path) + '">' + esc(r.name || ('root' + i)) + '</button>').join('');
      $('#pk-roots', pickerRoot).addEventListener('click', (e) => {
        const b = e.target.closest('.root-btn');
        if (b) navigate(b.dataset.path);
      });
      $('#pk-go', pickerRoot).addEventListener('click', () => navigate($('#pk-path', pickerRoot).value.trim()));
      $('#pk-path', pickerRoot).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') navigate($('#pk-path', pickerRoot).value.trim());
      });
      $('#pk-up', pickerRoot).addEventListener('click', () => {
        const p = P.path.replace(/[\\/]+$/, '');
        const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
        if (i > 0) navigate(p.slice(0, i) || '/');
      });
      $('#pk-current', pickerRoot) && $('#pk-current', pickerRoot).addEventListener('click', () => {
        closePicker([{ name: P.path.split(/[\\/]/).filter(Boolean).pop() || P.path, path: P.path, isDir: true }]);
      });
      $('#pk-ok', pickerRoot).addEventListener('click', confirmPicker);
      pickerRoot.onclick = (e) => {
        if (e.target.classList.contains('overlay') || e.target.closest('[data-act="close"]')) closePicker(null);
      };
      $('#pk-list', pickerRoot).addEventListener('change', (e) => {
        const box = e.target.closest('input[type="checkbox"]');
        if (!box || !P) return;
        // Update only the toggled row instead of rebuilding the whole list
        // (scroll position and focus survive, and big folders stay snappy).
        if (P.single && box.checked) {
          P.checked.clear();
          $$('input[type="checkbox"]', $('#pk-list', pickerRoot)).forEach((b) => {
            if (b === box) return;
            b.checked = false;
            const r = b.closest('.pick-row');
            if (r) r.classList.remove('checked');
          });
        }
        if (box.checked) P.checked.add(box.dataset.path); else P.checked.delete(box.dataset.path);
        const row = box.closest('.pick-row');
        if (row) row.classList.toggle('checked', box.checked);
        const status = $('#pk-status', pickerRoot);
        if (status) status.textContent = P.checked.size ? t('picker.selected', { n: P.checked.size }) : t('picker.empty');
      });
      $('#pk-list', pickerRoot).addEventListener('dblclick', (e) => {
        const row = e.target.closest('.pick-row.isdir');
        if (row && !e.target.closest('input')) navigate(row.dataset.path);
      });
      navigate(P.path);
    });
  }
  function closePicker(result) {
    const resolve = pickerResolve;
    pickerResolve = null;
    pickerRoot.innerHTML = '';
    P = null;
    if (resolve) resolve(result);
  }
  async function navigate(p) {
    if (!p) return;
    toast(t('toast.load'));
    try {
      const data = await API.list(p);
      if (!P) return;
      P.path = data.path;
      P.entries = data.entries;
      P.checked.clear();
      S.baseDir = data.path;
      saveSettings();
      $('#pk-path', pickerRoot).value = data.path;
      P.entries = P.entries.filter((x) => !!x.isDir === (P.type === 'folder'));
      renderPickerList();
    } catch (e) {
      toast(t('toast.err', { msg: e.message }), 'err');
    }
  }
  function renderPickerList() {
    if (!P) return;
    const list = $('#pk-list', pickerRoot);
    if (!list) return;
    list.innerHTML = P.entries.length ? P.entries.map((en) => {
      const checked = P.checked.has(en.path);
      return '<label class="pick-row' + (en.isDir ? ' isdir' : '') + (checked ? ' checked' : '') + '" data-path="' + esc(en.path) + '">' +
        '<input type="checkbox" data-path="' + esc(en.path) + '"' + (checked ? ' checked' : '') + '>' +
        (en.isDir ? IC.folder : IC.file) +
        '<span class="pname">' + esc(en.name) + '</span>' +
        '<span class="psize">' + (en.isDir ? '' : esc(String(en.size || 0)) + ' B') + '</span></label>';
    }).join('') : '<div class="empty-state"><div>' + esc(t('picker.none')) + '</div><div class="sub">' +
      esc(t(P.type === 'folder' ? 'picker.filterFolder' : 'picker.filterFile')) + '</div></div>';
    const status = $('#pk-status', pickerRoot);
    status.textContent = P.checked.size ? t('picker.selected', { n: P.checked.size }) : t('picker.empty');
  }
  function confirmPicker() {
    if (!P) return;
    const chosen = P.entries.filter((en) => P.checked.has(en.path));
    if (!chosen.length) { toast(t('picker.empty'), 'warn'); return; }
    closePicker(chosen.map((en) => ({ name: en.name, path: en.path, isDir: en.isDir })));
  }

  /* ---------------- native OS file browser ---------------- */
  async function pickFromOS(type) {
    try {
      const res = await API.pick(type);
      if (res.canceled || !res.items.length) return null;
      const first = res.items[0].path;
      const i = Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\'));
      if (i > 0) { S.baseDir = first.slice(0, i); saveSettings(); }
      return res.items;
    } catch (e) {
      toast(t('toast.err', { msg: e.message }), 'err');
      const picked = await openPicker({ type, allowCurrent: type === 'folder' });
      return picked && picked.length ? picked : null;
    }
  }

  /* ---------------- sidebar drag & drop ---------------- */
  // Registration drags come only from the left sidebar tree (treeDrag);
  // dragging files/folders in from Finder/Explorer is not accepted.
  $('#rename-box').addEventListener('dragover', (e) => {
    if (!dragIds.length && treeDrag) {
      e.preventDefault(); $('#rename-box').classList.add('drop-active');
    }
  });
  $('#rename-box').addEventListener('drop', (e) => {
    if (dragIds.length) return;
    if (treeDrag) {
      e.preventDefault(); e.stopPropagation();
      addItems(treeDrag); treeDrag = null;
      $('#rename-box').classList.remove('drop-active');
    }
  });
  // Reject external file drags everywhere: no drop cursor over the app,
  // and stop the browser from navigating to a file dropped outside the box.
  document.addEventListener('dragover', (e) => {
    if (hasExternalFiles(e)) {
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'none'; } catch { /* ignore */ }
    }
  });
  document.addEventListener('drop', (e) => {
    if (hasExternalFiles(e)) e.preventDefault();
  });

  /* ---------------- process ---------------- */
  function validateSettings() {
    const { start, digits, step } = S.seq;
    if (S.mode === 'seq') {
      if (![start, digits, step].every((v) => Number.isFinite(v) && Math.round(v) === v)) {
        toast(t('toast.invalidNumber'), 'err'); return false;
      }
      if (digits < 1 || digits > 10) { toast(t('toast.invalidDigits'), 'err'); return false; }
    } else if (!S.rep.before) {
      toast(t('toast.noChange'), 'warn');   // no-op is allowed, just inform
    }
    const names = S.items.map((it, i) => preview(it, i));
    if (names.some((n) => !n)) { toast(t('toast.emptyName'), 'err'); return false; }
    if (names.some((n) => n === '.' || n === '..' || /[\u0000-\u001f\u007f/\\]/.test(n) ||
      utf8Encoder.encode(n).length > 255)) {
      toast(t('toast.invalidName'), 'err'); return false;
    }
    const seen = new Set();
    for (const n of names) {
      if (seen.has(n)) { toast(t('toast.duplicate', { name: n }), 'err'); return false; }
      seen.add(n);
    }
    return true;
  }
  async function startProcess() {
    if (!S.items.length) { toast(t('toast.noItems'), 'warn'); return; }
    if (!validateSettings()) return;
    const items = S.items.map((it, i) => ({ path: it.path, newName: preview(it, i) }));
    const btn = $('#btn-start');
    btn.disabled = true;
    try {
      const res = await API.rename(items);
      toast(t('toast.done', { n: res.count != null ? res.count : items.length }), 'ok');
      if (res.renamed) pushUndo(res.renamed.map((x) => ({ from: x.from, to: x.to })));
      clearItems();                    // settings are preserved
    } catch (e) {
      toast(t('toast.err', { msg: e.message }), 'err');
    } finally {
      btn.disabled = false;
    }
  }
  /* ---------------- zoom / sidebar ---------------- */
  function applyZoom() {
    $('#zoom-label').textContent = S.zoom + '%';
    $('#zoom-out').disabled = S.zoom <= 50;
    $('#zoom-in').disabled = S.zoom >= 150;
  }
  function syncSidebar() {
    const collapsed = !S.sidebarOpen;
    $('#workspace').classList.toggle('sidebar-collapsed', collapsed);
    const sb = $('#sidebar');
    // inline width from the resizer would otherwise override the CSS collapse rule
    if (collapsed) { sb.style.flexBasis = '0px'; sb.style.width = '0px'; }
    else applySidebarWidth();
  }
  function bindZoom() {
    applyZoom(); syncSidebar();
    $('#zoom-out').addEventListener('click', () => {
      S.zoom = Math.max(50, S.zoom - 5); saveSettings(); applyZoom(); render();
    });
    $('#zoom-in').addEventListener('click', () => {
      S.zoom = Math.min(150, S.zoom + 5); saveSettings(); applyZoom(); render();
    });
  }

  /* ---------------- resizable sidebar ---------------- */
  function applySidebarWidth() {
    const w = Math.min(520, Math.max(140, Number(S.sidebarWidth) || 240));
    $('#sidebar').style.flexBasis = w + 'px';
    $('#sidebar').style.width = w + 'px';
  }
  function bindSideResizer() {
    const rz = $('#side-resizer');
    applySidebarWidth();
    rz.addEventListener('pointerdown', (e) => {
      e.preventDefault(); rz.focus();
      rz.setPointerCapture(e.pointerId);
      rz.classList.add('dragging'); document.body.classList.add('resizing');
    });
    rz.addEventListener('pointermove', (e) => {
      if (!rz.hasPointerCapture(e.pointerId)) return;
      S.sidebarWidth = Math.min(520, Math.max(140, e.clientX));
      applySidebarWidth();
    });
    const end = (e) => {
      if (!rz.hasPointerCapture(e.pointerId)) return;
      rz.releasePointerCapture(e.pointerId);
      rz.classList.remove('dragging'); document.body.classList.remove('resizing');
      saveSettings();
    };
    rz.addEventListener('pointerup', end);
    rz.addEventListener('pointercancel', end);
    rz.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      S.sidebarWidth = Math.min(520, Math.max(140, S.sidebarWidth + (e.key === 'ArrowRight' ? 10 : -10)));
      applySidebarWidth(); saveSettings();
    });
  }

  /* ---------------- folder tree ---------------- */
  function treeNodeHtml(path, label, depth, isDir) {
    const dir = isDir !== false;
    const expanded = S.treeExpanded.has(path);
    const hasChildren = S.treeCache.has(path) ? S.treeCache.get(path).length > 0 : true;
    return '<div><div class="tree-node' + (S.baseDir === path ? ' active' : '') + '" draggable="true" tabindex="0" role="option" title="' + esc(label) + '" data-path="' + esc(path) + '" data-name="' + esc(label) + '" data-isdir="' + (dir ? '1' : '0') + '" data-depth="' + depth + '" style="padding-left:' + (4 + depth * 12) + 'px">' +
      '<button type="button" class="tree-toggle' + (expanded ? ' open' : '') + (!dir || !hasChildren ? ' empty' : '') + '" data-act="toggle" data-path="' + esc(path) + '">▶</button>' +
      (dir ? IC.folder : IC.file) + '<span class="tree-label">' + esc(label) + '</span></div>' +
      (dir ? '<div class="tree-children" data-parent="' + esc(path) + '"' + (expanded ? '' : ' hidden') + '></div>' : '') + '</div>';
  }
  function applyTreeSelection() {
    $$('#tree .tree-node:not(.loading)').forEach((n) => {
      const on = S.treeSelection.has(n.dataset.path);
      n.classList.toggle('selected', on);
      n.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }
  function renderTree() {
    $('#tree').innerHTML = (S.info.roots || []).map((r) =>
      treeNodeHtml(r.path, r.name || baseOf(r.path) || r.path, 0)).join('');
    applyTreeSelection();
  }
  // Each tree node is wrapped as <div><div class="tree-node">…</div><div class="tree-children">…</div></div>,
  // so the child container is always the node's next sibling (never a global lookup by path,
  // which breaks when the same path appears in several branches, e.g. through symlinks).
  function childContainerOf(node) {
    const el = node && node.nextElementSibling;
    return el && el.classList.contains('tree-children') ? el : null;
  }
  function collapseSiblings(node) {
    const wrapper = node.parentElement;
    const parent = wrapper && wrapper.parentElement;
    if (!parent) return;
    for (const sib of parent.children) {
      if (sib === wrapper) continue;
      const sibNode = sib.querySelector(':scope > .tree-node');
      if (!sibNode) continue;
      const sibPath = sibNode.dataset.path;
      if (!S.treeExpanded.has(sibPath)) continue;
      S.treeExpanded.delete(sibPath);
      const sibChildren = sib.querySelector(':scope > .tree-children');
      if (sibChildren) sibChildren.hidden = true;
      const sibToggle = sibNode.querySelector('.tree-toggle');
      if (sibToggle) sibToggle.classList.remove('open');
    }
  }
  function fillChildren(container, dirs, depth) {
    container.innerHTML = dirs.map((d) => treeNodeHtml(d.path, d.name, depth, d.isDir)).join('');
    // Re-open cached descendants that were expanded before this (sub)tree was re-rendered.
    for (const wrap of Array.from(container.children)) {
      const node = wrap.querySelector(':scope > .tree-node');
      if (!node || node.dataset.isdir !== '1') continue;
      const path = node.dataset.path;
      if (!S.treeExpanded.has(path) || !S.treeCache.has(path)) continue;
      const child = wrap.querySelector(':scope > .tree-children');
      if (!child) continue;
      child.hidden = false;
      const toggle = node.querySelector('.tree-toggle');
      if (toggle) toggle.classList.add('open');
      fillChildren(child, S.treeCache.get(path), depth + 1);
    }
    // Selection styling is applied once by the caller (toggleNode) after the
    // whole subtree is filled, not once per recursion level.
  }
  // Open a folder (idempotent): used both by the ▶ toggle and by
  // double-clicking a folder row. Opening is not a toggle-off.
  async function expandNode(path, node) {
    const container = childContainerOf(node);
    if (!container) return false;
    const btn = node.querySelector('.tree-toggle');
    const depth = Number(node.dataset.depth || 0) + 1;
    if (S.treeExpanded.has(path)) return true;
    collapseSiblings(node);               // only one folder open per level
    S.treeExpanded.add(path); container.hidden = false;
    if (btn) btn.classList.add('open');
    if (S.treeCache.has(path)) { fillChildren(container, S.treeCache.get(path), depth); applyTreeSelection(); return true; }
    container.innerHTML = '<div class="tree-node loading" style="padding-left:' + (4 + depth * 12) + 'px">' + esc(t('toast.load')) + '</div>';
    try {
      const data = await API.list(path);
      S.treeCache.set(path, data.entries);
      if (!S.treeExpanded.has(path)) return false;   // collapsed while loading
      fillChildren(container, data.entries, depth);
      applyTreeSelection();
      if (btn) btn.classList.toggle('empty', data.entries.length === 0);
      return data.entries.length > 0;
    } catch (e) {
      S.treeExpanded.delete(path);
      container.hidden = true;
      container.innerHTML = '';
      if (btn) btn.classList.remove('open');
      toast(t('toast.err', { msg: e.message }), 'err');
      return false;
    }
  }
  async function toggleNode(path, btn) {
    const node = btn.closest('.tree-node');
    if (!node) return;
    const container = childContainerOf(node);
    if (!container) return;
    if (S.treeExpanded.has(path)) {
      S.treeExpanded.delete(path); container.hidden = true; btn.classList.remove('open'); return;
    }
    await expandNode(path, node);
  }
  let treeRefreshing = false;
  // Re-list every expanded folder from disk while keeping the user's
  // place: tree selection, range anchor, base folder, expanded folders,
  // and scroll position all survive a refresh (the selection set is
  // kept as-is, so items under a collapsed folder stay selected too).
  // The rename-box items and their selection are not touched at all.
  //
  // No flicker: fresh listings are fetched into a side cache while the
  // current tree stays on screen untouched. Only once every fetch has
  // settled is the tree rebuilt — synchronously, in a single task — so
  // the browser never paints an intermediate (collapsed / loading)
  // state in between. A folder whose fetch failed keeps its previous
  // listing instead of vanishing from the tree.
  async function refreshTree(opts) {
    if (treeRefreshing) return;
    const silent = !!(opts && opts.silent);
    if (treeDrag) return;                  // never swap the DOM mid-drag
    const byDepth = (a, b) => {
      const da = String(a).split(/[\\/]/).filter(Boolean).length;
      const db = String(b).split(/[\\/]/).filter(Boolean).length;
      return da - db;
    };
    const expandedAtStart = Array.from(S.treeExpanded).sort(byDepth);
    treeRefreshing = true;
    try {
      const fresh = new Map();
      for (const path of expandedAtStart) {
        try {
          const data = await API.list(path);
          fresh.set(path, data.entries);
        } catch {
          continue;                        // keep the previous listing below
        }
      }
      // --- atomic swap: no await from here to the repaint, so no
      // intermediate frame can be painted. ---
      const treeEl = $('#tree');
      const scrollTop = treeEl ? treeEl.scrollTop : 0;
      const scrollLeft = treeEl ? treeEl.scrollLeft : 0;
      const expandedNow = Array.from(S.treeExpanded).sort(byDepth);
      const merged = new Map(S.treeCache); // previous listings as fallback
      for (const [path, entries] of fresh) merged.set(path, entries);
      S.treeCache = merged;
      S.treeExpanded = new Set(expandedNow.filter((p) => merged.has(p) && merged.get(p).length > 0));
      renderTree();
      for (const path of expandedNow) {
        if (!S.treeExpanded.has(path)) continue;
        const node = $$('#tree .tree-node').find((n) => n.dataset.path === path && n.dataset.isdir === '1');
        if (!node) continue;
        const container = childContainerOf(node);
        if (!container) continue;
        const btn = node.querySelector('.tree-toggle');
        const depth = Number(node.dataset.depth || 0) + 1;
        container.hidden = false;
        if (btn) btn.classList.add('open');
        fillChildren(container, merged.get(path), depth);
      }
      applyTreeSelection();
      if (treeEl) { treeEl.scrollTop = scrollTop; treeEl.scrollLeft = scrollLeft; }
      if (!silent) toast(t('toast.updated'), 'ok');
    } finally {
      treeRefreshing = false;
    }
  }
  /* ---------------- auto refresh of the folder tree ---------------- */
  const AUTO_REFRESH_PRESETS = [1, 2, 5, 10, 15, 30, 60, 180, 300];
  let autoRefreshTimer = null;
  function autoRefreshIntervalSec() {
    const v = Math.floor(Number(S.autoRefresh.intervalSec));
    return Number.isFinite(v) && v >= 1 ? v : 30;
  }
  function updateAutoRefreshBtn() {
    const btn = $('#mb-auto-refresh');
    if (!btn) return;
    btn.classList.toggle('on', !!S.autoRefresh.enabled);
    const dot = $('#mb-auto-refresh-dot');
    if (dot) dot.hidden = !S.autoRefresh.enabled;
  }
  function restartAutoRefreshTimer() {
    if (autoRefreshTimer) { clearTimeout(autoRefreshTimer); autoRefreshTimer = null; }
    updateAutoRefreshBtn();
    if (!S.autoRefresh.enabled) return;
    // Recurse with setTimeout (scheduled after each refresh finishes)
    // so a slow listing can never overlap the next tick.
    autoRefreshTimer = setTimeout(async () => {
      autoRefreshTimer = null;
      await refreshTree({ silent: true });
      restartAutoRefreshTimer();
    }, autoRefreshIntervalSec() * 1000);
  }
  function populateAutoRefreshDialog() {
    const sel = $('#ar-interval');
    if (!sel) return;
    const current = sel.value;
    sel.innerHTML = AUTO_REFRESH_PRESETS.map((n) =>
      '<option value="' + n + '">' + esc(t('autoRefresh.sec', { n })) + '</option>').join('') +
      '<option value="custom">' + esc(t('autoRefresh.custom')) + '</option>';
    if (current) sel.value = current;
  }
  function syncAutoRefreshCustomRow() {
    const row = $('#ar-custom-row');
    const sel = $('#ar-interval');
    if (row && sel) row.hidden = sel.value !== 'custom';
  }
  function openAutoRefreshDialog() {
    const overlay = $('#autorefresh-overlay');
    if (!overlay) return;
    populateAutoRefreshDialog();
    $('#ar-enabled').value = S.autoRefresh.enabled ? 'on' : 'off';
    const sec = autoRefreshIntervalSec();
    if (AUTO_REFRESH_PRESETS.includes(sec)) {
      $('#ar-interval').value = String(sec);
    } else {
      $('#ar-interval').value = 'custom';
      $('#ar-custom').value = String(sec);
    }
    syncAutoRefreshCustomRow();
    overlay.hidden = false;
    $('#ar-enabled').focus();
  }
  function closeAutoRefreshDialog() {
    const overlay = $('#autorefresh-overlay');
    if (overlay) overlay.hidden = true;
  }
  function applyAutoRefreshDialog() {
    const intervalSel = $('#ar-interval');
    let sec;
    if (intervalSel.value === 'custom') {
      const v = Number($('#ar-custom').value);
      if (!Number.isFinite(v) || Math.round(v) !== v || v < 1) {
        toast(t('autoRefresh.invalidCustom'), 'err');
        return;
      }
      sec = v;
    } else {
      sec = Number(intervalSel.value);
    }
    S.autoRefresh.enabled = $('#ar-enabled').value === 'on';
    S.autoRefresh.intervalSec = sec;
    saveSettings();
    closeAutoRefreshDialog();
    restartAutoRefreshTimer();
    toast(t('autoRefresh.saved'), 'ok');
  }
  function bindAutoRefresh() {
    populateAutoRefreshDialog();
    updateAutoRefreshBtn();
    const btn = $('#mb-auto-refresh');
    if (btn) btn.addEventListener('click', openAutoRefreshDialog);
    const overlay = $('#autorefresh-overlay');
    if (!overlay) return;
    $('#ar-interval').addEventListener('change', syncAutoRefreshCustomRow);
    $('#ar-ok').addEventListener('click', applyAutoRefreshDialog);
    $('#ar-cancel').addEventListener('click', closeAutoRefreshDialog);
    $('#ar-close').addEventListener('click', closeAutoRefreshDialog);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAutoRefreshDialog(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !overlay.hidden) closeAutoRefreshDialog();
    });
  }
  function treeItem(node) {
    return { name: node.dataset.name, path: node.dataset.path, isDir: node.dataset.isdir === '1' };
  }
  function selectedTreeItems(node) {
    const paths = S.treeSelection.size ? Array.from(S.treeSelection) : [node.dataset.path];
    const byPath = new Map();
    for (const n of $$('#tree .tree-node')) {
      if (n.classList.contains('loading') || byPath.has(n.dataset.path)) continue;
      byPath.set(n.dataset.path, n);
    }
    return paths.map((p) => {
      const n = byPath.get(p);
      return n ? treeItem(n) : null;
    }).filter(Boolean);
  }
  function bindTree() {
    const tree = $('#tree');
    tree.addEventListener('click', async (e) => {
      const tgl = e.target.closest('.tree-toggle');
      if (tgl && !tgl.classList.contains('empty')) {
        e.stopPropagation(); await toggleNode(tgl.dataset.path, tgl); return;
      }
      const node = e.target.closest('.tree-node');
      if (!node || node.classList.contains('loading')) return;
      const path = node.dataset.path;
      if (e.shiftKey && treeAnchor) {
        const nodes = $$('#tree .tree-node:not(.loading)');
        const a = nodes.findIndex((n) => n.dataset.path === treeAnchor);
        // Range-select within the anchor's own listing when both ends are
        // siblings. The flattened tree also contains the anchor folder's
        // expanded children (and descendants of collapsed subtrees that are
        // still in the DOM), which would otherwise be swept into the range
        // invisibly: selecting sibling folders A..C also selected A's files,
        // and dropping them then failed with "files and folders cannot be
        // mixed" even though only folders appeared selected.
        const containerOf = (n) => n.parentElement && n.parentElement.parentElement;
        const siblings = a >= 0 ? nodes.filter((n) => containerOf(n) === containerOf(nodes[a])) : [];
        const sa = siblings.indexOf(nodes[a]);
        const sb = siblings.indexOf(node);
        if (sa >= 0 && sb >= 0) {
          const [lo, hi] = sa < sb ? [sa, sb] : [sb, sa];
          S.treeSelection = new Set(siblings.slice(lo, hi + 1).map((n) => n.dataset.path));
        } else if (a >= 0 && nodes.indexOf(node) >= 0) {
          // Cross-folder range: visible rows only, so collapsed subtrees
          // (present in the DOM but hidden) are not selected invisibly.
          const visible = nodes.filter((n) => !n.closest('.tree-children[hidden]'));
          const va = visible.findIndex((n) => n.dataset.path === treeAnchor);
          const vb = visible.indexOf(node);
          if (va >= 0 && vb >= 0) {
            const [lo, hi] = va < vb ? [va, vb] : [vb, va];
            S.treeSelection = new Set(visible.slice(lo, hi + 1).map((n) => n.dataset.path));
          } else {
            S.treeSelection = new Set([path]);
          }
        } else {
          S.treeSelection = new Set([path]);
        }
      } else if (e.metaKey || e.ctrlKey) {
        if (S.treeSelection.has(path)) S.treeSelection.delete(path);
        else S.treeSelection.add(path);
        treeAnchor = path;
      } else {
        S.treeSelection = new Set([path]);
        treeAnchor = path;
      }
      const isDir = node.dataset.isdir === '1';
      // A file cannot be a base folder: use the folder that contains it.
      S.baseDir = isDir ? path : dirOf(path);
      saveSettings();
      // 'active' marks the base folder (see treeNodeHtml, which derives
      // it from S.baseDir on every render). For a file that is its
      // containing folder — not the file itself. Putting 'active' on
      // the clicked file instead made a refresh move the highlight to
      // the parent folder, as if the parent had become selected.
      let activeNode = node;
      if (!isDir) {
        const children = node.closest('.tree-children');
        const parentNode = children && children.parentElement &&
          children.parentElement.querySelector(':scope > .tree-node');
        activeNode = parentNode && parentNode.dataset.path === S.baseDir ? parentNode :
          $$('#tree .tree-node').find((n) => n.dataset.isdir === '1' && n.dataset.path === S.baseDir) || null;
      }
      $$('#tree .tree-node.active').forEach((n) => n.classList.remove('active'));
      if (activeNode) activeNode.classList.add('active');
      applyTreeSelection();
      toast(t('toast.baseSet', { path: S.baseDir }));
      // Clicking the row only selects / sets the base folder; folders open
      // solely via their ▶ toggle button.
    });
    tree.addEventListener('dblclick', async (e) => {
      const node = e.target.closest('.tree-node');
      if (!node || node.classList.contains('loading')) return;
      if (node.dataset.isdir === '1') {
        // Double-clicking a folder opens it (instead of adding it to
        // the rename box). Files keep the add-on-double-click behavior.
        // The two preceding clicks have already selected the folder;
        // make sure a multi-selection not containing it cannot sneak in.
        if (!S.treeSelection.has(node.dataset.path)) {
          S.treeSelection = new Set([node.dataset.path]);
          treeAnchor = node.dataset.path;
          applyTreeSelection();
        }
        const btn = node.querySelector('.tree-toggle');
        if (btn && btn.classList.contains('empty')) return;
        await expandNode(node.dataset.path, node);
        return;
      }
      addItems(selectedTreeItems(node));
    });
    tree.addEventListener('dragstart', (e) => {
      const node = e.target.closest('.tree-node');
      if (!node || node.classList.contains('loading')) return;
      if (!S.treeSelection.has(node.dataset.path)) {
        S.treeSelection = new Set([node.dataset.path]);
        treeAnchor = node.dataset.path;
        applyTreeSelection();
      }
      treeDrag = selectedTreeItems(node);
      e.dataTransfer.effectAllowed = 'copy';
      try { e.dataTransfer.setData('text/plain', treeDrag.map((x) => x.path).join('\n')); } catch { /* ignore */ }
    });
    tree.addEventListener('dragend', () => { treeDrag = null; $('#rename-box').classList.remove('drop-active'); });
    $('#mb-refresh').addEventListener('click', () => refreshTree());
  }

  /* ---------------- undo / redo ---------------- */
  function updateHistoryButtons() {
    $('#mb-undo').disabled = !S.history.undo.length;
    $('#mb-redo').disabled = !S.history.redo.length;
  }
  function pushUndo(batch) {
    if (!batch.length) return;
    S.history.undo.push(batch);
    S.history.redo = [];
    updateHistoryButtons();
  }
  async function undo() {
    if (!S.history.undo.length) return;
    const batch = S.history.undo.pop();
    const items = batch.map((x) => ({ path: x.to, newName: baseOf(x.from) }));
    try {
      await API.rename(items); S.history.redo.push(batch);
      toast(t('toast.undone'), 'ok');
    } catch (e) {
      S.history.undo.push(batch); toast(t('toast.err', { msg: e.message }), 'err');
    }
    updateHistoryButtons();
  }
  async function redo() {
    if (!S.history.redo.length) return;
    const batch = S.history.redo.pop();
    const items = batch.map((x) => ({ path: x.from, newName: baseOf(x.to) }));
    try {
      await API.rename(items); S.history.undo.push(batch);
      toast(t('toast.redone'), 'ok');
    } catch (e) {
      S.history.redo.push(batch); toast(t('toast.err', { msg: e.message }), 'err');
    }
    updateHistoryButtons();
  }
  function bindMenu() {
    $('#mb-sidebar').addEventListener('click', () => {
      S.sidebarOpen = !S.sidebarOpen; saveSettings(); syncSidebar();
    });
    $('#mb-undo').addEventListener('click', undo);
    $('#mb-redo').addEventListener('click', redo);
    updateHistoryButtons();
  }

  /* ---------------- resizable divider ---------------- */
  function applySplit() {
    const p = Math.min(85, Math.max(15, Number(S.split) || 50));
    $('#rename-box .pane').style.flex = '0 0 ' + p + '%';
  }
  function bindDivider() {
    const divider = $('#pane-divider');
    const box = $('#rename-box');
    applySplit();
    divider.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      divider.focus();
      divider.setPointerCapture(e.pointerId);
      divider.classList.add('dragging');
      document.body.classList.add('resizing');
    });
    divider.addEventListener('pointermove', (e) => {
      if (!divider.hasPointerCapture(e.pointerId)) return;
      const r = box.getBoundingClientRect();
      S.split = Math.min(85, Math.max(15, ((e.clientX - r.left) / r.width) * 100));
      applySplit();
    });
    const end = (e) => {
      if (!divider.hasPointerCapture(e.pointerId)) return;
      divider.releasePointerCapture(e.pointerId);
      divider.classList.remove('dragging');
      document.body.classList.remove('resizing');
      saveSettings();
    };
    divider.addEventListener('pointerup', end);
    divider.addEventListener('pointercancel', end);
    divider.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      S.split = Math.min(85, Math.max(15, S.split + (e.key === 'ArrowRight' ? 2 : -2)));
      applySplit(); saveSettings();
    });
  }

  /* ---------------- settings bindings ---------------- */
  function syncRadios() {
    $$('input[name="mode"]').forEach((r) => { r.checked = r.value === S.mode; });
    $$('input[name="target"]').forEach((r) => { r.checked = r.value === S.target; });
    $$('input[name="part"]').forEach((r) => { r.checked = r.value === S.part; });
    $('#target-hint').textContent = t(S.target === 'file' ? 'target.hint.file' : 'target.hint.folder');
  }
  function syncDetail() {
    const seq = S.mode === 'seq';
    $('#panel-seq1').hidden = !seq;
    $('#panel-replace').hidden = seq;
    const title = $('#detail-title');
    title.dataset.i18n = seq ? 'seq.title' : 'rep.title';
    title.textContent = t(title.dataset.i18n);
  }
  function syncInputs() {
    $('#seq-prefix').value = S.seq.prefix;
    $('#seq-suffix').value = S.seq.suffix;
    $('#seq-start').value = S.seq.start;
    $('#seq-digits').value = S.seq.digits;
    $('#seq-step').value = S.seq.step;
    $('#rep-before').value = S.rep.before;
    $('#rep-after').value = S.rep.after;
  }
  function bindSettings() {
    $$('input[name="mode"]').forEach((r) => r.addEventListener('change', () => {
      if (!r.checked) return;
      S.mode = r.value; saveSettings(); syncDetail(); render();
    }));
    $$('input[name="target"]').forEach((r) => r.addEventListener('change', () => {
      if (!r.checked) return;
      const next = r.value;
      if (S.items.length && S.items.some((x) => !!x.isDir !== (next === 'folder'))) {
        clearItems();
        toast(t('toast.wrongType'), 'warn');
      }
      S.target = next; saveSettings(); syncRadios(); render();
    }));
    $$('input[name="part"]').forEach((r) => r.addEventListener('change', () => {
      if (!r.checked) return;
      S.part = r.value; saveSettings(); render();
    }));
    const str = (sel, key) => $(sel).addEventListener('input', () => {
      S.seq[key] = $(sel).value; saveSettings(); render();
    });
    const num = (sel, key) => $(sel).addEventListener('input', () => {
      const v = $(sel).value;
      S.seq[key] = v === '' ? NaN : Number(v);
      saveSettings(); render();
    });
    str('#seq-prefix', 'prefix'); str('#seq-suffix', 'suffix');
    num('#seq-start', 'start'); num('#seq-digits', 'digits'); num('#seq-step', 'step');
    const repStr = (sel, key) => $(sel).addEventListener('input', () => {
      S.rep[key] = $(sel).value; saveSettings(); render();
    });
    repStr('#rep-before', 'before'); repStr('#rep-after', 'after');

    $('#btn-add').addEventListener('click', async () => {
      if (picking) return;
      picking = true;
      const btn = $('#btn-add');
      btn.disabled = true;
      try {
        const picked = await pickFromOS(S.target);
        if (picked && picked.length) addItems(picked);
      } finally {
        picking = false;
        btn.disabled = false;
      }
    });
    $('#btn-remove').addEventListener('click', removeSelected);
    $('#btn-clear').addEventListener('click', () => {
      if (!S.items.length) return;
      clearItems(); toast(t('toast.cleared'));
    });
    $('#btn-start').addEventListener('click', startProcess);
  }
  function bindChrome() {
    const themeBtn = $('#theme-btn');
    function applyTheme() {
      document.documentElement.dataset.theme = S.theme;
      themeBtn.textContent = S.theme === 'dark' ? '☀' : '☾';
      themeBtn.title = t('tb.theme');
    }
    themeBtn.addEventListener('click', () => {
      S.theme = S.theme === 'dark' ? 'light' : 'dark';
      saveSettings(); applyTheme();
    });
    applyTheme();

    $$('#lang-seg button').forEach((b) => b.addEventListener('click', () => {
      setLang(b.dataset.lang);
      $$('#lang-seg button').forEach((x) => x.classList.toggle('on', x.dataset.lang === I18N.lang));
      applyI18n();
      populateAutoRefreshDialog(); syncAutoRefreshCustomRow();
      syncDetail(); syncRadios(); render(); refreshUpdateBanner();
      if (P) { applyI18n(pickerRoot); $('#pk-ok', pickerRoot) && ($('#pk-ok', pickerRoot).textContent = t('picker.select')); }
    }));
    $$('#lang-seg button').forEach((x) => x.classList.toggle('on', x.dataset.lang === I18N.lang));
  }

  /* ---------------- online update ---------------- */
  const UPDATE_DISMISSED_KEY = 'tpr.updateDismissed';
  let pendingUpdate = null;   // { version, tag } while the banner is shown

  function refreshUpdateBanner() {
    const banner = $('#update-banner');
    if (!banner || !pendingUpdate) return;
    $('#update-btn').textContent = t('update.applyNow');
    $('#update-banner-text').textContent = t('update.available', { version: pendingUpdate.version });
    banner.hidden = false;
  }

  // Automatic checks stay silent (and respect "Later"); manual checks
  // (manual=true) force a fresh server-side lookup, re-show the banner for
  // a previously dismissed version, and report the outcome via toast.
  async function checkForUpdate(manual) {
    let info;
    try { info = await API.updateCheck(!!manual); }
    catch (e) {
      if (manual) toast(t('toast.err', { msg: e.message }), 'err');
      return null;
    }
    if (!info) return null;
    if (info.disabled) {
      if (manual) toast(t('update.disabled'), 'warn');
      return info;
    }
    if (info.error) {
      if (manual) toast(t('toast.err', { msg: info.error }), 'err');
      return info;
    }
    if (!info.hasUpdate || !info.latestVersion) {
      if (manual) toast(t('update.latest', { version: info.currentVersion }), 'ok');
      return info;
    }
    if (manual) {
      try { localStorage.removeItem(UPDATE_DISMISSED_KEY); } catch { /* ignore */ }
    } else {
      let dismissed = null;
      try { dismissed = localStorage.getItem(UPDATE_DISMISSED_KEY); } catch { /* ignore */ }
      if (dismissed === info.tag) return info;
    }
    pendingUpdate = { version: info.latestVersion, tag: info.tag };
    refreshUpdateBanner();
    return info;
  }

  async function pollRestarted(toVersion) {
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const info = await API.info();
        if (info && info.version === toVersion) return true;
      } catch { /* server restarting / unreachable */ }
    }
    return false;
  }

  function bindUpdate() {
    const manualBtn = $('#mb-update-check');
    if (manualBtn) {
      manualBtn.addEventListener('click', async () => {
        manualBtn.disabled = true;
        try { await checkForUpdate(true); }
        finally { manualBtn.disabled = false; }
      });
    }
    const btn = $('#update-btn');
    const later = $('#update-later');
    if (!btn || !later) return;
    later.addEventListener('click', () => {
      if (pendingUpdate) {
        try { localStorage.setItem(UPDATE_DISMISSED_KEY, pendingUpdate.tag); } catch { /* ignore */ }
      }
      pendingUpdate = null;
      $('#update-banner').hidden = true;
    });
    btn.addEventListener('click', async () => {
      if (!pendingUpdate) return;
      const target = pendingUpdate.version;
      if (!window.confirm(t('update.confirm', { version: target }))) return;
      btn.disabled = true;
      later.disabled = true;
      btn.textContent = t('update.applying');
      try {
        await API.updateApply();
      } catch (e) {
        toast(t('toast.err', { msg: e.message }), 'err');
        btn.disabled = false;
        later.disabled = false;
        refreshUpdateBanner();
        return;
      }
      if (await pollRestarted(target)) {
        try { localStorage.removeItem(UPDATE_DISMISSED_KEY); } catch { /* ignore */ }
        toast(t('update.done', { version: target }), 'ok');
        setTimeout(() => window.location.reload(), 600);
      } else {
        toast(t('update.failed'), 'warn');
      }
    });
  }

  /* ---------------- init ---------------- */
  (async function init() {
    loadSettings();
    bindChrome();
    syncRadios(); syncDetail(); syncInputs(); bindSettings(); bindDivider(); bindUpdate();
    bindZoom(); bindSideResizer(); bindMenu(); bindTree(); bindAutoRefresh();
    render();
    try {
      S.info = await API.info();
      if (!S.baseDir) S.baseDir = S.info.home || '/';
      renderTree();
      restartAutoRefreshTimer();
      checkForUpdate();
    } catch (e) {
      toast(t('toast.err', { msg: e.message }), 'err');
      restartAutoRefreshTimer();
    }
  })();
})();
