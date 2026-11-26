/* notebook.js - the Notebook tab of the page (index.html)
 *
 * Copyright (c) 2026, The CHICKEN Team
 * All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following
 * conditions are met:
 *
 *   Redistributions of source code must retain the above copyright notice, this list of conditions and the following
 *     disclaimer.
 *   Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
 *     disclaimer in the documentation and/or other materials provided with the distribution.
 *   Neither the name of the author nor the names of its contributors may be used to endorse or promote
 *     products derived from this software without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS
 * OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY
 * AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDERS OR
 * CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
 * CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
 * THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
 * OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
 * POSSIBILITY OF SUCH DAMAGE.
 */

/* The Notebook tab: cells of code and Markdown, run by a second
 * instance of the engine (the notebook kernel, nb-kernel.js), separate
 * from the REPL's.  No dependencies.
 *
 * - repl.js provides WasmWeb.page (settings, storage, the compiled
 *   .wasm, uploads, ARCH: the architecture of the build running, and
 *   unavailable(): why nothing can run in this page, or null), and
 *   engine-page.js WasmWeb.plugin (the engine: the kernel's arguments
 *   and init, the names and texts that are the engine's, the example
 *   notebook, the format of the .json with the endings of a run that
 *   are no failure, and the languages of the cells, LANGS: their
 *   colors, brackets and names, the first's file format (in the percent
 *   format of percent-format.js) and the texts of the notebook a
 *   language gives, as lang-*.js describe them);
 *   notebook-lib.js the markdown renderer, the markup sanitizer and the
 *   .json format; nb-kernel.js the kernel client; states.js the most of
 *   a display's data shown (DISPLAY_MAX).
 * - The kernel starts on the first visit to the tab (or the first run).
 * - Kernel output is queued per cell and rendered once per animation
 *   frame (while the page is hidden and gets none, as a task: a cell
 *   printing in a background tab goes on); while a cell runs, its
 *   outputs keep their first and last 512 KB of streams and 500 outputs
 *   (a note says how much was left out).
 * - A value that is a lazy stream is shown as its elements arrive, each
 *   as a value is (text, a rich output, or a stream in turn), keeping
 *   the first and last 1000 elements of each stream and 20000 in all;
 *   while it runs, it can be paused, stepped and resumed.
 * - Code cells are colored by their language's highlighter, in an
 *   overlay behind each editor, painted as cells come into view.
 * - A code cell's language is one of LANGS (its lang; the key l or its
 *   badge switches it), whose colors, brackets and indents its editor
 *   has; the kernel runs it in that language.  What a cell left to run
 *   in the kernel (a timer, a procedure it gave another language) writes
 *   in it later, after its outputs (in the newest cell that ran when it
 *   is gone); while such a callback runs and no cell does, the status
 *   says "running callback" and Stop ends it.
 * - Rich outputs (HTML, SVG, Markdown) are rebuilt from an allowlist by
 *   notebook-lib.js; no untrusted string ever reaches innerHTML.
 * - The notebook is saved to localStorage (debounced), outputs capped at
 *   64 KB per cell; it can be exported as the first language's file
 *   (FORMAT, in the percent format), .json (with outputs) or .html (a
 *   static page of what the notebook shows).
 *   Named copies are kept in IndexedDB by sessions.js; this autosave
 *   stays the current notebook (ORIGIN_KEY remembers which copy it came
 *   from). */

(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const panel = $('panel-notebook');
  if (!panel) return;
  const W = window.WasmWeb || {};
  const P = W.page, L = W.NotebookLib, K = W.NotebookKernel;
  const States = W.States || {};
  // the engine (engine-page.js)
  const E = W.plugin;
  // its saved states (session-store.js; none when it has no sessions),
  // and the format of its .json (toJson and fromJson)
  const SS = W.SessionStore && E && E.sessions ? W.SessionStore.create(E.sessions) : null;
  const NBF = E ? E.notebook : null;
  // an extension of an optional script (WasmWeb.extensions), or null:
  // sessions.js's saves load after this script
  const extension = name => (W.extensions && W.extensions[name]) || null;
  // the languages of the code cells, by lang (the first is that of a
  // cell without one), which are those of the Markdown code blocks too;
  // the file of the source (Export, Import) is the first's
  const LANGS = E ? E.languages : [];
  const FORMAT = LANGS[0] && LANGS[0].fileFormat;

  const STREAM_HEAD = 512 * 1024, STREAM_TAIL = 512 * 1024, OUT_HEAD = 500, OUT_TAIL = 500;
  const VALUE_MAX = 64 * 1024, VALUE_LINES = 30;
  const DISPLAY_MAX = States.DISPLAY_MAX;
  const SAVE_OUT_MAX = 64 * 1024, SAVE_MAX = 2 * 1024 * 1024;
  const NB_OUT_MAX = 1024 * 1024;       // outputs per cell in a named copy
  const TRASH_MAX = 20, LOG_LINES = 500;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const LAZY_HEAD = 1000, LAZY_TAIL = 1000, LAZY_CELL_MAX = 20000;

  const cellsEl = $('nb-cells');
  const statusEl = $('nb-status'), statusText = $('nb-status-text');

  function fail(msg) {
    $('nb-notice-text').textContent = msg;
    $('nb-notice').hidden = false;
    for (const id of ['nb-run-all', 'nb-stop', 'nb-restart']) { const b = $(id); if (b) b.disabled = true; }
    const rr = document.querySelector('#nb-menu [data-act="restart-run"]');
    if (rr) rr.setAttribute('aria-disabled', 'true');
    statusEl.dataset.state = 'error';
    statusText.textContent = 'unavailable';
  }
  if (!P || !E || !L || !DISPLAY_MAX || !LANGS.every(Boolean) || !FORMAT) {
    fail('The notebook could not start: a page script did not load. Reload the page.');
    return;
  }
  // the autosave, in localStorage; and the named copy (sessions.js) it
  // came from: {id, rev, name, fp}
  const SAVE_KEY = E.storagePrefix + 'notebook', ORIGIN_KEY = SAVE_KEY + '.origin';
  // why nothing can run in this page (repl.js), or null; and the same
  // with what to do about it
  const unavailable = () => P.unavailable(), unavailableDetail = () => P.unavailableDetail();
  // the statuses of a done that are no failure but ok, with their notes
  // (the engine's okEndings); okEnding(status) is that of one, or null
  const OK_ENDINGS = (NBF && NBF.okEndings) || {};
  const okEnding = status => (Object.prototype.hasOwnProperty.call(OK_ENDINGS, status) ? OK_ENDINGS[status] : null);
  // the kernel messages of the engine's startup (the logKinds of its
  // startupEvent): one that says error opens them
  const STARTUP_KINDS = new Set(Object.values((E.kernel && E.kernel.startupEvent) || {}).map(ev => ev.logKind));
  // the frames of a call history shown only on asking: the first
  // language that hides some hides them in every cell's (an error may
  // cross from one language into another), or none does; its
  // hideFramesText is the button's that hides them again
  const FRAMES = LANGS.find(l => typeof l.frameHidden === 'function') || null;
  const HIDE_FRAMES = (FRAMES && FRAMES.hideFramesText) || 'Hide extra frames';
  // the menu's act of the Export of the source file, by its extension
  // (export-EXT for .EXT)
  const EXPORT_SOURCE = 'export-' + FORMAT.ext.replace(/^\./, '');

  // ---- small DOM helpers

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids) if (c != null) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return el;
  }
  const ICONS = {
    run: ['M8 5.5v13a1 1 0 0 0 1.53.85l10.4-6.5a1 1 0 0 0 0-1.7L9.53 4.65A1 1 0 0 0 8 5.5z', true],
    up: ['M6 15l6-6 6 6'],
    down: ['M6 9l6 6 6-6'],
    code: ['M9 7l-5 5 5 5M15 7l5 5-5 5'],
    text: ['M5 6h14M5 11h14M5 16h9'],
    del: ['M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3'],
  };
  function icon(name) {
    const [d, filled] = ICONS[name];
    const s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('aria-hidden', 'true');
    if (filled) s.setAttribute('fill', 'currentColor');
    else {
      s.setAttribute('fill', 'none');
      s.setAttribute('stroke', 'currentColor');
      s.setAttribute('stroke-width', '2');
      s.setAttribute('stroke-linecap', 'round');
      s.setAttribute('stroke-linejoin', 'round');
    }
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    s.appendChild(p);
    return s;
  }
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const fmtNum = n => n.toLocaleString('en-US');
  const isTouch = !!P.touch;
  // soon: at the next animation frame, or, while the page is hidden and
  // gets none, as a task.  What waits for a frame when the page goes
  // hidden runs then (the frame asked for would not come): the kernel's
  // acks are among it, so a cell printing in a background tab goes on.
  const waitingFrame = new Set();
  function later(f) {
    if (document.hidden) return setTimeout(f, 0);
    const g = () => { if (waitingFrame.delete(g)) f(); };
    waitingFrame.add(g);
    return requestAnimationFrame(g);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) for (const g of [...waitingFrame]) g(); });

  // ---- the notebook model

  // cell: {id, type: 'code'|'markdown', lang: a language's id, source,
  //        count, outputs, status, stale, ranSource, ranLang, editing,
  //        collapsed, callbacks}; outputs are the saved
  //        kinds ({k:'stream'|'value'|'display'|'error'|'note', ...}),
  //        with their DOM nodes in the views map
  // packages: the URLs of the packages of the notebook loaded (its
  // meta.packages), kept in its saves with those loaded since
  const nb = { title: 'Untitled', created: null, modified: null, cells: [], packages: [] };
  const views = new Map();              // cell id -> view
  let selectedId = null;
  const trash = [];
  let outSeq = 0;

  const byId = id => nb.cells.find(c => c.id === id);
  const indexOf = cell => nb.cells.indexOf(cell);
  const langOf = cell => LANGS.find(l => l.id === cell.lang) || LANGS[0];
  // the language l (or the badge) switches a cell to
  const nextLang = cell => LANGS[(LANGS.indexOf(langOf(cell)) + 1) % LANGS.length];
  // the highlighter of the code blocks of Markdown marked data-syn SYN
  const synHighlight = syn => (LANGS.find(l => l.syn === syn) || {}).highlight;

  // (lang matters for code cells only; a cell made text keeps it)
  function newCell(type, source, lang) {
    return { id: L.newId(), type, lang: LANGS.some(l => l.id === lang) ? lang : LANGS[0].id, source: source || '', count: null, outputs: [],
             status: 'idle', stale: false, ranSource: null, ranLang: null, editing: type === 'markdown' && !source,
             collapsed: false, sources: [], rt: null, callbacks: 0 };
  }

  // ---- the kernel

  let kernel = null, kernelState = 'off', kernelUsed = false, pendingNoted = false;
  // the kernels started so far: a cell's runCount is that of its run in
  // kernel runKernel
  let kernelRuns = 0;

  function ensureKernel() {
    if (kernel) return kernel;
    if (unavailable() || !K) return null;
    kernel = K.create({
      createWorker: () => new Worker(P.workerUrl(E.workerScript)),   // the REPL's build
      // (waiting a while for the packages being loaded: a package loaded
      // later goes into the running kernel)
      getModule: () => Promise.all([P.replModule(), P.packages && P.packages.ready(P.PACKAGE_WAIT_MS)]).then(([m]) => m),
      // the settings the kernel can use: its arguments, its init
      init: () => E.kernel.initFields(P.settings),
      // the packages' files under /packages (once those loading are)
      files: () => [...(P.packages ? (P.packages.applied('notebook'), P.packages.files()) : []),
                    ...[...P.uploads].map(([n, d]) => ({ path: P.HOME + n, data: d }))],
      sliceMs: () => P.settings.sliceMs,
      // the engine's requests, statuses and events, and the languages
      // of the cells
      languages: LANGS, encodeRequest: E.kernel.encodeRequest, benignStatuses: E.kernel.benignStatuses,
      startupEvent: E.kernel.startupEvent, doneExtras: E.kernel.doneExtras,
      watchdogMs: 3000,
      stopOnError: true,
      schedule: later,
      onCell, onState, onLog,
    });
    return kernel;
  }
  function startKernel() {
    const k = ensureKernel();
    if (!k) return;
    k.start().catch(e => {
      // the first line: a crash's stack is in the kernel messages
      const why = String((e && (e.reason || e.message)) || e).split('\n')[0];
      showNotice('kernel', 'The notebook kernel is unavailable: ' + clip(why, 400));
    });
  }

  const STATES = {
    off: ['off', 'kernel not started'], starting: ['loading', 'starting kernel'], idle: ['ready', 'idle'],
    busy: ['running', 'running'], sleeping: ['sleeping', 'sleeping'], input: ['waiting', 'waiting for input'],
    paused: ['waiting', 'paused'], awaiting: ['sleeping', 'awaiting'],
    dead: ['exited', 'kernel stopped'], unavailable: ['error', 'unavailable'],
  };
  const CALLBACK_STATES = { busy: 'running callback', sleeping: 'callback sleeping', awaiting: 'callback awaiting' };
  function setStatus(key, text) {
    statusEl.dataset.state = key;
    if (statusText.textContent !== text) statusText.textContent = text;
  }
  function onState(state, info) {
    kernelState = state;
    const [key, label] = STATES[state] || ['loading', state];
    let text = label;
    // a callback of a cell runs (a timer's, say), and no cell does
    if (info && info.callback && CALLBACK_STATES[state]) text = CALLBACK_STATES[state];
    if ((state === 'busy' || state === 'sleeping' || state === 'input' || state === 'paused' || state === 'awaiting') &&
        info && info.queued)
      text += ' · ' + info.queued + ' queued';
    if (state === 'dead' && info && info.reason) text = clip(String(info.reason), 60);
    setStatus(key, text);
    if (state === 'unavailable')
      showNotice('kernel', 'The notebook kernel is unavailable: ' + ((info && info.reason) || 'it could not be loaded') +
                 (P.HTTP_HINT && !/HTTP/.test((info && info.reason) || '') ? ' ' + P.HTTP_HINT : ''));
    if (state === 'idle' && P.packages) {
      for (const f of P.packages.failures('notebook')) log('kernel', 'package ' + f.name + ' not loaded: ' + f.reason);
      if (!pendingNoted) {
        pendingNoted = true;
        for (const n of P.packages.pending()) log('kernel', 'package ' + n + ' is still loading: the kernel gets it when it is ready');
      }
    }
    if (state === 'starting') { pendingNoted = false; kernelRuns++; }
    if (state === 'idle' && kernel && kernel.info) {
      $('nb-info').textContent = E.notebook.kernelInfo ? E.notebook.kernelInfo(kernel.info, P.ARCH)
        : E.brand.name + ' ' + kernel.info.version + ' · ' + P.ARCH;
      nb.engineVersion = kernel.info.version;
    }
    lazyControls();
    updateToolbar();
  }
  function onLog(kind, text) {
    log(kind, text);
    if (kind === 'kernel') announce(text.replace(/^./, c => c.toUpperCase()));
  }

  // ---- cell events from the kernel (batched per frame, see later)

  const dirty = new Set();
  let frame = 0;
  function queueOp(cell, op) {
    (cell.ops || (cell.ops = [])).push(op);
    dirty.add(cell);
    if (!frame) frame = later(flush);
  }
  function flush() {
    frame = 0;
    for (const cell of dirty) flushCell(cell);
    dirty.clear();
  }
  function flushCell(cell) {
    const ops = cell.ops;
    if (!ops || !ops.length) return;
    cell.ops = [];
    dirty.delete(cell);
    if (!views.has(cell.id)) return;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.type === 'stream') {
        let text = op.text;
        while (i + 1 < ops.length && ops[i + 1].type === 'stream' && ops[i + 1].name === op.name &&
               text.length < STREAM_TAIL) text += ops[++i].text;
        appendStream(cell, op.name, text);
      } else if (op.type === 'display') addDisplay(cell, op);
      else if (op.type === 'lazy') applyLazy(cell, op);
      else if (op.type === 'clear') clearOutputs(cell);
    }
  }

  // the cell whose run the kernel started last, until its done: a
  // cell with its id that is another object (a notebook loaded, a
  // deletion undone) gets none of that run's events
  let startedCell = null;
  function onCell(id, ev) {
    if (ev.type === 'async' || ev.async === true) { asyncEvent(id, ev); return; }
    const cell = byId(id);
    const started = startedCell && startedCell.id === id ? startedCell : null;
    if (ev.type === 'start') startedCell = cell;
    else if (ev.type === 'done' && started) startedCell = null;
    if (!cell) return;                  // deleted meanwhile
    if (started && started !== cell && ev.type !== 'queued' && ev.type !== 'cancelled' && ev.type !== 'start') return;
    switch (ev.type) {
    case 'queued':
      if (cell.status !== 'running' && cell.status !== 'waiting') cell.status = 'queued';
      chrome(cell);
      break;
    case 'start':
      flushCell(cell);
      cell.ops = [];
      clearOutputs(cell);
      clearHighlight(cell);
      cell.status = 'running';
      cell.runCount = ev.count;
      cell.runKernel = kernelRuns;
      cell.ranSource = cell.sources.length ? cell.sources.shift() : cell.source;
      cell.ranLang = cell.lang;
      cell.stale = false;
      kernelUsed = true;
      chrome(cell);
      break;
    case 'stream': case 'display': case 'clear': case 'lazy':
      queueOp(cell, ev);
      break;
    case 'input':
      flushCell(cell);
      showStdin(cell, ev.waiting);
      break;
    case 'done':
      flushCell(cell);
      finish(cell, ev);
      break;
    case 'cancelled':
      cell.sources.shift();
      // a cell also running (or just ended) keeps its status: only its
      // extra run is dropped
      if (cell.status === 'queued') {
        if (ev.reason === 'removed') cell.status = cell.prevStatus || 'idle';
        else {
          cell.status = 'cancelled';
          setNote(cell, CANCEL[ev.reason] || 'Not run (' + ev.reason + ').', true);
        }
      }
      chrome(cell);
      break;
    }
    updateToolbar();
  }

  // A callback of the cell ID (nb-kernel.js's async events) writes after
  // its outputs, also once it ran again; when it is gone (or a text cell
  // now), in the code cell that ran last in this kernel, and with none
  // in the kernel messages, but its clears are dropped then: they are
  // its own cell's.  Its error is an error box, without the line marked
  // (the source may have changed), and marked as a callback's, which
  // leaves the cell's status as it was, also once loaded again.  The
  // callbacks running are counted in the cell their start went to.
  const callbackFrames = [];            // [{id, cell}], innermost last
  function asyncEvent(id, ev) {
    let cell = byId(id);
    const own = !!cell && cell.type === 'code' && views.has(cell.id);
    if (!own) cell = newestRun();
    if (ev.type === 'async' && ev.op === 'done') {
      const i = callbackFrames.map(f => f.id).lastIndexOf(id);
      const f = i >= 0 ? callbackFrames.splice(i)[0] : null;
      const counted = f ? f.cell : cell;
      if (counted) {
        counted.callbacks = Math.max(0, counted.callbacks - 1);
        if (byId(counted.id) === counted) chrome(counted);  // (not a copy a deletion undone replaced)
      }
    }
    if (!cell) {
      if (ev.type === 'stream') log(ev.name, ev.text);
      else if (ev.type === 'display') log('display', ev.mime + ' output not shown');
      else if (ev.type === 'async' && ev.op === 'done' && ev.status === 'error' && ev.error) log('stderr', errorOf(ev.error).text);
      else if (ev.type === 'async' && ev.op === 'start') callbackFrames.push({ id, cell: null });
      return;
    }
    if (ev.type !== 'async') {
      if (ev.type !== 'clear' || own) queueOp(cell, ev);
      return;
    }
    if (ev.op === 'start') { callbackFrames.push({ id, cell }); cell.callbacks++; chrome(cell); return; }
    if (ev.op !== 'done') return;
    flushCell(cell);
    const n = indexOf(cell) + 1;
    switch (ev.status) {
    case 'error': {
      const e = errorOf(ev.error);
      addOutput(cell, { k: 'error', error: e, callback: true });
      announce(clip('A callback of cell ' + n + ' failed: ' + e.text, 120));
      break;
    }
    case 'interrupted': addOutput(cell, { k: 'note', text: 'Callback interrupted.', callback: true }); break;
    case 'killed':
      addOutput(cell, { k: 'note', text: 'The kernel stopped while a callback of this cell ran.', bad: true, callback: true });
      break;
    default: {                          // an ending that is ok (reset), with its note
      const end = okEnding(ev.status);
      if (end) addOutput(cell, { k: 'note', text: end.callbackNote, callback: true });
    }
    }
    chrome(cell);
    scheduleSave();
  }
  // the code cell with the highest run count in this kernel
  function newestRun() {
    let best = null;
    for (const c of nb.cells)
      if (c.type === 'code' && c.runCount != null && c.runKernel === kernelRuns &&
          (!best || c.runCount > best.runCount)) best = c;
    return best;
  }

  const CANCEL = {
    stopped: 'Not run: stopped.',
    'previous cell failed': 'Not run: a previous cell failed.',
    restart: 'Not run: the kernel was restarted.',
    'kernel exited': 'Not run: the kernel exited.',
    'kernel crashed': 'Not run: the kernel crashed.',
    'kernel unavailable': 'Not run: the kernel is unavailable.',
    disposed: 'Not run.',
  };
  // the ErrorObj of a done event, with every field (none, or not an
  // object: an error that says nothing more)
  const errorOf = e => Object.assign({ text: 'Error', kind: [], chain: [], line: null, form: null },
                                     e && typeof e === 'object' ? e : null);

  function finish(cell, ev) {
    showStdin(cell, false);
    endLazy(cell, ev.status);
    if (ev.count != null) cell.count = ev.count;
    else if (cell.runCount != null) cell.count = cell.runCount;
    const n = indexOf(cell) + 1;
    let said = null;
    switch (ev.status) {
    case 'ok':
      cell.status = 'ok';
      addValues(cell, ev.values);
      said = 'Cell ' + n + ' finished' + (Array.isArray(ev.values) && ev.values.length ? ': ' + ev.values.join(' ') : '');
      break;
    case 'error':
    case 'incomplete': {
      cell.status = 'error';
      const e = errorOf(ev.error);
      if (ev.status === 'incomplete')
        e.text = 'Incomplete input: ' + String(e.text).replace(/^Error:\s*/, '') + ' — nothing was evaluated';
      addOutput(cell, { k: 'error', error: e });
      if (e.line) highlightLine(cell, e.line);
      said = 'Cell ' + n + ' failed: ' + e.text;
      break;
    }
    case 'interrupted':
      cell.status = 'interrupted';
      addOutput(cell, { k: 'note', text: 'Interrupted.' });
      said = 'Cell ' + n + ' interrupted';
      break;
    default: {                          // an ending that is ok (reset); killed, exited, crashed
      const end = okEnding(ev.status);
      if (end) {
        cell.status = 'ok';
        addOutput(cell, { k: 'note', text: end.note });
        said = 'Cell ' + n + ' finished';
        break;
      }
      cell.status = 'error';
      let msg;
      if (ev.status === 'exited') msg = 'Kernel exited (code ' + ev.code + '). Its state was lost; the next run starts a fresh kernel.';
      else if (ev.status === 'crashed') msg = 'Kernel crashed: ' + clip(String(ev.message || 'unknown error'), 400);
      else if (ev.reason === 'unresponsive') msg = 'The kernel did not respond to Stop and was restarted. Its state was lost.';
      else msg = 'The kernel was restarted while this cell ran.';
      addOutput(cell, { k: 'note', text: msg, bad: true });
      markStale(cell);
      said = 'Cell ' + n + ': ' + msg;
    }
    }
    chrome(cell);
    if (said) announce(clip(said, 120));
    scheduleSave();
  }

  // ---- outputs

  function clearOutputs(cell) {
    cell.outputs = [];
    cell.rt = null;
    if (cell.lz) cell.lz.nodes.clear();
    const v = views.get(cell.id);
    if (v) v.out.textContent = '';
  }
  function addOutput(cell, o, at) {
    const v = views.get(cell.id);
    if (at != null) cell.outputs.splice(at, 0, o); else cell.outputs.push(o);
    if (!v) return o;
    const el = renderOutput(cell, o);
    els.set(o, el);
    if (at != null && at < cell.outputs.length - 1) {
      const next = els.get(cell.outputs[at + 1]);
      v.out.insertBefore(el, next || null);
    } else v.out.appendChild(el);
    return o;
  }
  const els = new WeakMap();            // output -> element
  function removeOutput(cell, o) {
    const i = cell.outputs.indexOf(o);
    if (i >= 0) cell.outputs.splice(i, 1);
    const el = els.get(o);
    if (el) el.remove();
  }
  function setNote(cell, text, transient) {
    for (const o of cell.outputs.filter(o => o.k === 'note' && o.transient)) removeOutput(cell, o);
    if (text) addOutput(cell, { k: 'note', text, transient });
  }

  function renderOutput(cell, o) {
    switch (o.k) {
    case 'stream': {
      const pre = h('pre', { class: 'nb-stream ' + o.name });
      const t = document.createTextNode(o.text);
      pre.appendChild(t);
      o._t = t;
      return pre;
    }
    case 'value': return renderValue(cell, o.text);
    case 'note': return h('p', { class: 'nb-note' + (o.bad ? ' bad' : ''), text: o.text, hidden: o.text ? null : '' });
    case 'error': return renderError(cell, o.error);
    case 'display': return renderDisplay(cell, o);
    case 'lazy': return renderLazy(cell, o);
    }
    return h('p', { class: 'nb-note', text: 'unsupported output' });
  }

  // While a cell runs, its outputs are its first STREAM_HEAD characters
  // of streams and OUT_HEAD outputs, a note, and then its last
  // STREAM_TAIL characters and OUT_TAIL outputs: a flood of output, or
  // of shows, would swamp the page.  (Values and errors come after.)
  function runState(cell) {
    return cell.rt || (cell.rt = { head: 0, headN: 0, tail: 0, tailN: 0, omitted: 0, omittedN: 0, note: null });
  }
  const continues = (cell, name) => {
    const last = cell.outputs[cell.outputs.length - 1];
    return !!last && last.k === 'stream' && last.name === name;
  };
  function appendRaw(cell, name, text) {
    const last = cell.outputs[cell.outputs.length - 1];
    if (continues(cell, name)) {
      last.text += text;
      if (last._t) last._t.appendData(text);
      return;
    }
    addOutput(cell, { k: 'stream', name, text });
  }
  function appendStream(cell, name, text) {
    const rt = runState(cell);
    if (!rt.note) {
      const fits = continues(cell, name) || rt.headN < OUT_HEAD;
      const room = fits ? Math.min(text.length, STREAM_HEAD - rt.head) : 0;
      if (room > 0) {
        if (!continues(cell, name)) rt.headN++;
        rt.head += room;
        appendRaw(cell, name, room < text.length ? text.slice(0, room) : text);
      }
      if (room === text.length) return;
      text = text.slice(room);
      openNote(cell, rt);
    }
    if (text.length > STREAM_TAIL) {    // never more than the tail in the page
      rt.omitted += text.length - STREAM_TAIL;
      text = text.slice(-STREAM_TAIL);
    }
    if (!continues(cell, name)) rt.tailN++;
    appendRaw(cell, name, text);
    rt.tail += text.length;
    trimTail(cell, rt);
  }
  function openNote(cell, rt) {
    rt.note = addOutput(cell, { k: 'note', text: '' });      // hidden while empty
  }
  // a display (or the note of one too large, which has an id, maybe null)
  const shown = o => o.k === 'display' || o.k === 'note' && o.id !== undefined;
  // drops what is over the tail's budgets, from the start of the tail
  function trimTail(cell, rt) {
    let excess = rt.tail - STREAM_TAIL;
    const outs = cell.outputs;
    const i = excess > 0 || rt.tailN > OUT_TAIL ? outs.indexOf(rt.note) : -1;
    while (i >= 0 && (rt.tailN > OUT_TAIL || excess > 0)) {
      // too many outputs: the first one goes; too many characters: the
      // first stream, or its start
      const count = rt.tailN > OUT_TAIL;
      let j = i + 1;
      while (j < outs.length && !(outs[j].k === 'stream' || count && shown(outs[j]))) j++;
      const o = outs[j];
      if (!o) break;
      if (o.k === 'stream' && !count && o.text.length > excess) {
        o.text = o.text.slice(excess);
        if (o._t) o._t.deleteData(0, excess);
        rt.tail -= excess; rt.omitted += excess;
        break;
      }
      if (o.k === 'stream') { rt.tail -= o.text.length; rt.omitted += o.text.length; excess -= o.text.length; }
      else rt.omittedN++;
      rt.tailN--;
      removeOutput(cell, o);
    }
    const parts = [];
    if (rt.omitted) parts.push(fmtNum(rt.omitted) + ' characters');
    if (rt.omittedN) parts.push(fmtNum(rt.omittedN) + (rt.omittedN === 1 ? ' output' : ' outputs'));
    const text = parts.length ? '… ' + parts.join(' and ') + ' omitted …' : '';
    if (text === rt.note.text) return;
    rt.note.text = text;
    const el = els.get(rt.note);
    if (el) { el.textContent = text; el.hidden = !text; }
  }

  // a value; text null: no values, which the cell's language says (one
  // without valueStyle as the first language does), or nothing shows
  function renderValue(cell, text) {
    if (text === null) {
      const none = (langOf(cell).valueStyle || LANGS[0].valueStyle || {}).noValuesText;
      return h('pre', { class: 'nb-value none', text: none, hidden: none ? null : '' });
    }
    let t = String(text), extra = null;
    if (t.length > VALUE_MAX) {
      extra = h('p', { class: 'nb-note', text: '… value clipped: ' + fmtNum(t.length - VALUE_MAX) + ' more characters' });
      t = t.slice(0, VALUE_MAX);
    }
    const pre = h('pre', { class: 'nb-value', tabindex: '-1', text: t });
    const lines = P.countLines(t) + 1;
    if (lines <= VALUE_LINES && !extra) return pre;
    const box = h('div', { class: 'nb-valuebox' }, pre);
    if (lines > VALUE_LINES) {
      pre.classList.add('clamped');
      const more = h('button', { class: 'btn nb-more', type: 'button', 'aria-expanded': 'false', text: 'Show all ' + fmtNum(lines) + ' lines' });
      more.addEventListener('click', () => {
        const open = pre.classList.toggle('clamped');
        more.setAttribute('aria-expanded', String(!open));
        more.textContent = open ? 'Show all ' + fmtNum(lines) + ' lines' : 'Show less';
      });
      box.appendChild(more);
    }
    if (extra) box.appendChild(extra);
    return box;
  }
  function addValues(cell, values) {
    if (!Array.isArray(values)) return;           // null: nothing to show
    if (!values.length) { addOutput(cell, { k: 'value', text: null }); return; }
    for (const v of values) addOutput(cell, { k: 'value', text: String(v) });
  }

  // the call history of an error, as the engine names it
  const TRACE_LABEL = (E && E.notebook && E.notebook.traceLabel) || 'Call history';
  // the code cell that ran as In[N] in kernel K
  const ranAs = (n, k) => nb.cells.find(c => c.type === 'code' && c.runCount === n && c.runKernel === k) || null;
  function renderError(cell, e) {
    const box = h('div', { class: 'nb-error' });
    const incomplete = /^Incomplete input:/.test(e.text);
    const msg = h('p', { class: 'nb-error-msg' }, h('span', { class: 'tag', text: incomplete ? 'Incomplete' : 'Error' }),
                  String(e.text).replace(/^Error:\s*/, '').replace(/\s+$/, ''));
    box.appendChild(msg);
    // (form "print": the error came from showing the cell's values)
    if (e.form === 'print') box.appendChild(h('p', { class: 'nb-error-form', text: 'while showing the cell\'s values' }));
    // (a frame as the kernel sent it: any of its fields may be missing,
    // or it may be no object at all)
    const chain = Array.isArray(e.chain) ? e.chain.map(f => (f && typeof f === 'object' ? f : {})) : [];
    if (chain.length) {
      const det = h('details', { class: 'nb-trace' }, h('summary', { text: TRACE_LABEL + ' (' + chain.length + ')' }));
      const ol = h('ol');
      const hide = f => !!FRAMES && !!FRAMES.frameHidden(f);
      const hidden = chain.filter(hide).length;
      const fill = all => {
        ol.textContent = '';
        chain.forEach((f, i) => {
          const last = i === chain.length - 1;
          if (!all && !last && hide(f)) return;
          const at = String(f.where || ''), m = /^In\[(\d+)\]:(\d+)$/.exec(at);
          let where;
          if (m && Number(m[1]) === cell.count) {
            where = h('button', { class: 'where', type: 'button', title: 'Show line ' + m[2], text: at });
            where.addEventListener('click', () => selectLine(cell, Number(m[2])));
          } else if (m && cell.runKernel != null) {
            // another cell's line, of the kernel this cell ran in
            where = h('button', { class: 'where', type: 'button', title: 'Show line ' + m[2] + ' of In[' + m[1] + ']', text: at });
            where.addEventListener('click', () => {
              const target = ranAs(Number(m[1]), cell.runKernel);
              if (target) selectLine(target, Number(m[2]));
              else announce('In[' + m[1] + '] is not in the notebook any more');
            });
          } else where = h('span', { class: 'where', text: at });
          // (the frames of the cell's own code, marked as such)
          const own = 'In[' + cell.count + ']', here = cell.count != null && (at === own || at.startsWith(own + ':'));
          ol.appendChild(h('li', { class: [last && 'last', here && 'here'].filter(Boolean).join(' ') || null }, where,
                           h('span', { class: 'form', text: String(f.form || f.proc || '') + (last ? '   <--' : '') })));
        });
      };
      fill(false);
      det.appendChild(ol);
      if (hidden) {
        let all = false;
        const b = h('button', { class: 'btn ghost all', type: 'button', text: 'Show all ' + chain.length + ' frames' });
        b.addEventListener('click', () => {
          all = !all;
          fill(all);
          b.textContent = all ? HIDE_FRAMES : 'Show all ' + chain.length + ' frames';
        });
        det.appendChild(b);
      }
      box.appendChild(det);
    }
    return box;
  }

  function renderDisplay(cell, o) {
    const n = indexOf(cell) + 1;
    const div = h('div', { class: 'nb-rich', 'data-mime': o.mime });
    const data = String(o.data);
    if (data.length > DISPLAY_MAX) return h('p', { class: 'nb-note', text: tooLarge(o.mime, data.length) });
    const prefix = 'o' + (++outSeq) + '-';
    try {
      switch (o.mime) {
      case 'text/plain': div.appendChild(h('pre', { text: data })); break;
      case 'text/html': div.appendChild(L.sanitizeMarkup(data, 'html', prefix)); break;
      case 'image/svg+xml': div.appendChild(L.sanitizeMarkup(data, 'svg', prefix)); break;
      case 'text/markdown': div.appendChild(L.renderMarkdown(data, document, prefix, { langs: LANGS })); break;
      case 'image/png': case 'image/jpeg': case 'image/gif': case 'image/webp': {
        const b64 = data.replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new Error('the image data is not base64');
        div.appendChild(h('img', { src: 'data:' + o.mime + ';base64,' + b64, alt: 'Image output of cell ' + n }));
        break;
      }
      default:
        return h('p', { class: 'nb-note', text: 'unsupported output type ' + clip(String(o.mime), 60) });
      }
    } catch (e) {
      return h('p', { class: 'nb-note bad', text: 'Could not show the ' + o.mime + ' output: ' + ((e && e.message) || e) });
    }
    return div;
  }
  // (a size of 0 is an output with nothing in it)
  const tooLarge = (mime, n) => n > 0 ? 'Output too large to show (' + (n / 1048576).toFixed(1) + ' MB of ' + mime + ').'
    : 'An empty output (' + mime + ').';
  function addDisplay(cell, ev) {
    const id = ev.id == null ? null : String(ev.id);
    // data too large for the kernel to send: a note (which is saved)
    const o = ev.size != null ? { k: 'note', text: tooLarge(ev.mime, ev.size), id }
      : { k: 'display', mime: ev.mime, data: ev.data, id };
    if (id != null) {
      const prev = cell.outputs.find(x => (x.k === 'display' || x.k === 'note') && x.id === id);
      if (prev) {
        const i = cell.outputs.indexOf(prev);
        removeOutput(cell, prev);
        addOutput(cell, o, i);
        return;
      }
    }
    const rt = runState(cell);
    if (!rt.note) {
      if (rt.headN < OUT_HEAD) { rt.headN++; addOutput(cell, o); return; }
      openNote(cell, rt);
    }
    rt.tailN++;
    addOutput(cell, o);
    trimTail(cell, rt);
  }

  // ---- lazy streams
  //
  // A value that is a lazy stream (nb-kernel.js's lazy events) is the
  // output {k: 'lazy', node}; node: {items, omitted, tail, end}, items
  // the first elements and tail the last ones (omitted those between),
  // end null while it runs, then 'end', 'stopped' or 'error'.  An
  // element is {t: 'text', text}, {t: 'display', mime, data}, {t:
  // 'note', text} (too large to show) or {t: 'lazy', node}, with dot
  // true when it ends an improper stream.  While the cell runs, cell.lz
  // has the nodes by the kernel's sid and the count of elements kept.

  const lazyEls = new WeakMap();        // node -> {items, gap, tail, close}; element -> its element
  const lazyCtl = new WeakMap();        // output -> its controls
  const liveLazy = new Set();           // outputs of streams still running

  const lazyNode = () => ({ items: [], omitted: 0, tail: [], end: null });
  const omittedText = n => '… ' + fmtNum(n) + (n === 1 ? ' element' : ' elements') + ' …';
  const CLOSE = { end: ')', stopped: ' …)', error: ' …' };

  // (SEP: the element follows another one, or the note of those
  // omitted: a space before it, which a copy of the output keeps)
  function renderLazyItem(cell, it, sep) {
    let c;
    if (it.t === 'lazy') c = renderLazyNode(cell, it.node);
    else if (it.t === 'display') c = h('span', { class: 'nb-lazy-rich' }, renderDisplay(cell, it));
    else if (it.t === 'note') c = h('span', { class: 'nb-lazy-note', text: it.text });
    else c = it.text;
    const el = h('span', { class: 'nb-lazy-item' }, sep ? ' ' : null, it.dot ? h('span', { class: 'nb-lazy-dot', text: '. ' }) : null, c);
    lazyEls.set(it, el);
    return el;
  }
  function renderLazyNode(cell, node) {
    const items = h('span', { class: 'nb-lazy-items' }), tail = h('span', { class: 'nb-lazy-items' });
    node.items.forEach((it, i) => items.appendChild(renderLazyItem(cell, it, i > 0)));
    for (const it of node.tail) tail.appendChild(renderLazyItem(cell, it, true));
    const gap = h('span', { class: 'nb-lazy-gap' });
    setGap(gap, node.omitted);
    const close = h('span', { class: 'nb-lazy-close' });
    const el = h('span', { class: 'nb-lazy' }, h('span', { class: 'nb-lazy-paren', text: '(' }), items, gap, tail, close);
    lazyEls.set(node, { items, gap, tail, close });
    setLazyEnd(node);
    return el;
  }
  // (no text while there is none: a copy of the output has no space for it)
  function setGap(gap, n) {
    if (!n) gap.replaceChildren();
    else if (gap.lastChild) gap.lastChild.textContent = omittedText(n);
    else gap.replaceChildren(' ', h('span', { text: omittedText(n) }));
  }
  function setLazyEnd(node) {
    const e = lazyEls.get(node);
    if (!e) return;
    e.close.textContent = node.end ? CLOSE[node.end] || ')' : ' …';
    e.close.className = 'nb-lazy-close' + (node.end ? (node.end === 'end' ? '' : ' ' + node.end) : ' open');
  }
  function renderLazy(cell, o) {
    const box = h('div', { class: 'nb-lazybox' }, renderLazyNode(cell, o.node));
    if (!o.node.end && (cell.status === 'running' || cell.status === 'waiting')) {
      const n = indexOf(cell) + 1;
      const btn = (text, title, cmd) => {
        const b = h('button', { class: 'btn ghost', type: 'button', text, title });
        b.addEventListener('click', () => { if (kernel) kernel.lazy(cmd); });
        return b;
      };
      const ctl = {
        pause: btn('Pause', 'Stop forcing elements after the next one', K.LAZY_PAUSE),
        next: btn('Next', 'Force one more element', K.LAZY_NEXT),
        go: btn('Go on', 'Keep forcing elements until the stream ends or Stop', K.LAZY_GO),
      };
      ctl.box = h('span', { class: 'nb-lazy-ctl', role: 'group', 'aria-label': 'Stream of cell ' + n }, ctl.pause, ctl.next, ctl.go);
      box.appendChild(ctl.box);
      lazyCtl.set(o, ctl);
      liveLazy.add(o);
      lazyControls();
    }
    return box;
  }
  // the controls of the streams running follow the kernel's state
  function lazyControls() {
    const paused = kernelState === 'paused';
    for (const o of liveLazy) {
      const c = lazyCtl.get(o);
      if (!c) continue;
      c.pause.hidden = paused;
      c.next.hidden = c.go.hidden = !paused;
    }
  }
  // the elements kept of NODE (with those of the streams in it)
  function lazyWeight(it) {
    if (it.t !== 'lazy') return 1;
    let n = 1;
    for (const x of it.node.items) n += lazyWeight(x);
    for (const x of it.node.tail) n += lazyWeight(x);
    return n;
  }
  function lazyAdd(cell, node, it) {
    const lz = cell.lz, e = lazyEls.get(node);
    if (node.detached) return;
    if (!node.omitted && !node.tail.length && node.items.length < LAZY_HEAD && lz.count < LAZY_CELL_MAX) {
      node.items.push(it);
      lz.count++;
      if (e) e.items.appendChild(renderLazyItem(cell, it, node.items.length > 1));
      return;
    }
    if (lz.count >= LAZY_CELL_MAX && !node.tail.length) {
      node.omitted++;
      if (it.t === 'lazy') it.node.detached = true;
    } else {
      node.tail.push(it);
      lz.count++;
      if (e) e.tail.appendChild(renderLazyItem(cell, it, true));
      while (node.tail.length && (node.tail.length > LAZY_TAIL || lz.count > LAZY_CELL_MAX)) {
        const old = node.tail.shift();
        node.omitted++;
        lz.count -= lazyWeight(old);
        const el = lazyEls.get(old);
        if (el) el.remove();
      }
    }
    if (e) setGap(e.gap, node.omitted);
  }
  function applyLazy(cell, op) {
    const lz = cell.lz || (cell.lz = { nodes: new Map(), count: 0 });
    if (op.op === 'open') {
      const node = lazyNode();
      lz.nodes.set(op.sid, node);
      const parent = op.parent == null ? null : lz.nodes.get(op.parent);
      if (parent) lazyAdd(cell, parent, { t: 'lazy', node });
      else if (op.parent == null) addOutput(cell, { k: 'lazy', node });
      else node.detached = true;
      return;
    }
    const node = lz.nodes.get(op.sid);
    if (!node) return;                  // (outputs cleared meanwhile)
    if (op.op === 'end') {
      node.end = op.how === 'stopped' ? 'stopped' : 'end';
      lz.nodes.delete(op.sid);
      setLazyEnd(node);
      if (!lz.nodes.size) endLazy(cell, null);
      return;
    }
    const it = op.size != null ? { t: 'note', text: tooLarge(op.mime, op.size) }
      : op.mime === 'text/plain' ? { t: 'text', text: op.data } : { t: 'display', mime: op.mime, data: op.data };
    if (op.dot) it.dot = true;
    lazyAdd(cell, node, it);
  }
  // the cell is done (STATUS, or null when its streams ended): those
  // still open ended with it, and none can be paused any more
  function endLazy(cell, status) {
    if (cell.lz) {
      for (const node of cell.lz.nodes.values()) {
        if (node.end) continue;
        node.end = status === 'error' || status === 'incomplete' ? 'error' : 'stopped';
        setLazyEnd(node);
      }
      cell.lz.nodes.clear();
    }
    for (const o of cell.outputs) {
      if (o.k !== 'lazy' || !liveLazy.has(o)) continue;
      liveLazy.delete(o);
      const c = lazyCtl.get(o);
      if (c) c.box.remove();
      lazyCtl.delete(o);
      if (!o.node.end) { o.node.end = 'stopped'; setLazyEnd(o.node); }
    }
    if (status != null) cell.lz = null;
  }
  // NODE written as the REPL prints it, at most MAX characters
  function lazyText(node, max) {
    let s = '(';
    const put = it => {
      if (s.length > max) return;
      if (s.length > 1) s += ' ';
      if (it.dot) s += '. ';
      s += it.t === 'lazy' ? lazyText(it.node, max - s.length)
        : it.t === 'display' ? '#<' + it.mime + '>' : it.text;
    };
    node.items.forEach(put);
    if (node.omitted) { if (s.length > 1) s += ' '; s += '...'; }
    node.tail.forEach(put);
    s += node.end === 'end' ? ')' : ' ...)';
    return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s;
  }

  // ---- stdin

  function showStdin(cell, on) {
    const v = views.get(cell.id);
    if (!v) return;
    if (cell.status === 'running' || cell.status === 'waiting') cell.status = on ? 'waiting' : 'running';
    chrome(cell);
    if (!on) {
      if (v.stdin) {
        // the cell, not <body>, keeps the focus of its input
        const had = v.stdin.contains(document.activeElement);
        v.stdin.hidden = true;
        if (had) select(cell.id, { focus: 'cell' });
      }
      return;
    }
    const f = stdinForm(cell, v);
    f.hidden = false;
    const n = indexOf(cell) + 1;
    announce('Cell ' + n + ' is waiting for input');
    v.stdinText.focus({ preventScroll: true });
    f.scrollIntoView({ block: 'nearest' });
  }
  function stdinForm(cell, v) {
    if (v.stdin) return v.stdin;
    const n = indexOf(cell) + 1;
    const id = 'nb-in-' + cell.id;
    const text = h('input', { class: 'nb-stdin-text', id, enterkeyhint: 'send', autocomplete: 'off', autocapitalize: 'off',
                              autocorrect: 'off', spellcheck: 'false', 'aria-label': 'Input for cell ' + n });
    const send = h('button', { class: 'btn primary', type: 'submit', text: 'Send' });
    const eof = h('button', { class: 'btn ghost nb-eof', type: 'button', title: 'End of input (Ctrl+D)', text: 'EOF' });
    const f = h('form', { class: 'nb-stdin', hidden: true, autocomplete: 'off' }, h('label', { for: id, text: 'stdin' }), text, send, eof);
    f.addEventListener('submit', e => {
      e.preventDefault();
      if (!kernel) return;
      const s = text.value;
      text.value = '';
      queueOp(cell, { type: 'stream', name: 'stdin', text: s + '\n' });
      kernel.input(s + '\n');
    });
    const sendEof = () => { if (kernel) kernel.input('', true); text.value = ''; };
    eof.addEventListener('click', sendEof);
    text.addEventListener('keydown', e => {
      if (e.key === 'd' && (e.ctrlKey || e.metaKey) && !text.value) { e.preventDefault(); sendEof(); }
      else if (e.key === 'Escape') { e.preventDefault(); stop(); }
    });
    v.body.appendChild(f);
    v.stdin = f;
    v.stdinText = text;
    return f;
  }

  // ---- cell views

  function makeView(cell) {
    const li = h('li', { class: 'nb-cell', 'data-id': cell.id, 'data-type': cell.type, 'data-lang': cell.lang, tabindex: '-1' });
    const run = h('button', { class: 'nb-run btn ghost', type: 'button' }, icon('run'));
    const count = h('span', { class: 'nb-count', 'aria-hidden': 'true' });
    const lang = h('button', { class: 'nb-lang btn ghost', type: 'button' });
    const src = h('textarea', { class: 'nb-src', rows: '1', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off',
                                autocorrect: 'off', wrap: 'soft' });
    src.value = cell.source;
    const hl = h('div', { class: 'nb-hl', 'aria-hidden': 'true', inert: true });
    const bal = h('span', { class: 'nb-bal', 'aria-hidden': 'true', hidden: true });
    const editor = h('div', { class: 'nb-editor' }, hl, src, bal);
    const md = h('div', { class: 'nb-md' });
    const out = h('div', { class: 'nb-out', role: 'group' });
    const showOut = h('button', { class: 'btn ghost nb-hidden-out', type: 'button', hidden: true, text: 'Output hidden — show it' });
    const body = h('div', { class: 'nb-body' }, editor, md, out, showOut);
    const up = h('button', { class: 'btn ghost', type: 'button', 'data-act': 'up' }, icon('up'));
    const down = h('button', { class: 'btn ghost', type: 'button', 'data-act': 'down' }, icon('down'));
    const kind = h('button', { class: 'btn ghost', type: 'button', 'data-act': 'type' }, icon(cell.type === 'code' ? 'text' : 'code'));
    const del = h('button', { class: 'btn ghost del', type: 'button', 'data-act': 'del' }, icon('del'));
    const tools = h('div', { class: 'nb-tools', role: 'toolbar' }, up, down, kind, del);
    // the tools come before the editor, which keeps Tab for indenting
    li.append(h('div', { class: 'nb-gutter' }, run, count, lang), tools, body);
    const v = { li, run, count, lang, src, hl, bal, editor, md, out, showOut, body, tools, up, down, kind, del, stdin: null, stdinText: null,
                near: false, dirty: false, mark: 0, keys: null, mdSyn: false };
    views.set(cell.id, v);
    if (nearby) nearby.observe(li);

    run.addEventListener('click', () => { select(cell.id); runOne(cell, cell.type === 'markdown' ? 'cell' : null); });
    lang.addEventListener('click', () => setLang(cell, nextLang(cell).id));
    up.addEventListener('click', () => moveCell(cell, -1, 'button'));
    down.addEventListener('click', () => moveCell(cell, 1, 'button'));
    kind.addEventListener('click', () => setType(cell, cell.type === 'code' ? 'markdown' : 'code'));
    del.addEventListener('click', () => deleteCell(cell));
    showOut.addEventListener('click', () => toggleOutput(cell));
    src.addEventListener('input', e => onEdit(cell, e));
    // while an IME composes, the editor shows its own text: the browser
    // draws the composition in the text's color, over the overlay
    src.addEventListener('compositionstart', () => editor.classList.add('ime'));
    src.addEventListener('compositionend', () => { editor.classList.remove('ime'); paint(cell, true); });
    md.addEventListener('dblclick', () => editCell(cell));
    for (const o of cell.outputs) { const el = renderOutput(cell, o); els.set(o, el); out.appendChild(el); }
    if (cell.type === 'markdown') renderMd(cell);
    paint(cell);
    chrome(cell);
    return li;
  }

  // heading ids of the markdown cells, unique in the notebook
  const mdIds = new Set(), mdIdsOf = new Map();
  function releaseMdIds(cell) {
    for (const id of mdIdsOf.get(cell.id) || []) mdIds.delete(id);
    mdIdsOf.delete(cell.id);
  }
  function renderMd(cell) {
    const v = views.get(cell.id);
    if (!v) return;
    releaseMdIds(cell);
    const frag = L.renderMarkdown(cell.source, document, 'nb-h-', { ids: mdIds, langs: LANGS, lazy: true });
    mdIdsOf.set(cell.id, Array.from(frag.querySelectorAll('[id]'), el => el.id));
    v.md.replaceChildren(frag);
    v.md.classList.toggle('empty', !cell.source.trim());
    v.mdSyn = !!v.md.querySelector('code[data-syn]');
    if (v.mdSyn) paint(cell);
  }

  const STATUS_WORDS = {
    idle: null, queued: 'queued', running: 'running', waiting: 'waiting for input', ok: 'succeeded',
    error: 'failed', interrupted: 'interrupted', cancelled: 'not run',
  };
  // count, data-* attributes and labels
  function chrome(cell) {
    const v = views.get(cell.id);
    if (!v) return;
    const n = indexOf(cell) + 1, code = cell.type === 'code', lang = langOf(cell);
    const li = v.li;
    li.dataset.type = cell.type;
    li.dataset.lang = cell.lang;
    li.dataset.status = cell.status;
    const edited = code && cell.count != null && (cell.ranSource != null && cell.ranSource !== cell.source ||
                                                  cell.ranLang != null && cell.ranLang !== cell.lang);
    if (cell.callbacks > 0) li.dataset.callback = 'true'; else delete li.dataset.callback;
    if (cell.stale) li.dataset.stale = 'true'; else delete li.dataset.stale;
    if (edited) li.dataset.edited = 'true'; else delete li.dataset.edited;
    li.classList.toggle('is-editing', !!cell.editing);
    if (cell.status === 'running' || cell.status === 'waiting') li.setAttribute('aria-busy', 'true');
    else li.removeAttribute('aria-busy');
    const c = cell.status === 'running' || cell.status === 'waiting' ? '[*]' : cell.status === 'queued' ? '[…]'
      : cell.count != null ? '[' + cell.count + ']' : '[ ]';
    if (v.count.textContent !== c) v.count.textContent = c;
    let label = (code ? 'Code' : 'Text') + ' cell ' + n;
    if (code && lang !== LANGS[0]) label += ', ' + lang.label;
    if (code && cell.count != null) label += ', run [' + cell.count + ']';
    const w = code && STATUS_WORDS[cell.status];
    if (w) label += ', ' + w;
    if (cell.stale) label += ', from an earlier session';
    if (edited) label += ', edited since it ran';
    li.setAttribute('aria-label', label);
    v.run.setAttribute('aria-label', (code ? 'Run cell ' : 'Render cell ') + n);
    v.run.title = code ? 'Run (Shift+Enter)' : 'Render (Shift+Enter)';
    v.src.setAttribute('aria-label', code ? 'Cell ' + n + ' source (' + lang.label + ')' : 'Cell ' + n + ' text (Markdown)');
    v.src.placeholder = code ? lang.label + ' code' : 'Markdown text';
    if (v.lang.textContent !== lang.short) v.lang.textContent = lang.short;
    v.lang.setAttribute('aria-label', 'Cell ' + n + ' is ' + lang.label + ': switch to ' + nextLang(cell).label + ' (l)');
    v.lang.title = 'Language (l)';
    v.lang.hidden = !code;
    v.out.setAttribute('aria-label', 'Output of cell ' + n);
    v.tools.setAttribute('aria-label', 'Cell ' + n + ' actions');
    v.up.setAttribute('aria-label', 'Move cell ' + n + ' up');
    v.up.title = 'Move up (Alt+↑)';
    v.down.setAttribute('aria-label', 'Move cell ' + n + ' down');
    v.down.title = 'Move down (Alt+↓)';
    v.kind.setAttribute('aria-label', code ? 'Make cell ' + n + ' a text cell' : 'Make cell ' + n + ' a code cell');
    v.kind.title = code ? 'Make it text (m)' : 'Make it code (y)';
    v.del.setAttribute('aria-label', 'Delete cell ' + n);
    v.del.title = 'Delete (d, d)';
    v.up.disabled = n === 1;
    v.down.disabled = n === nb.cells.length;
    v.out.hidden = !!cell.collapsed;
    v.showOut.hidden = !(cell.collapsed && cell.outputs.length);
    if (v.stdinText) v.stdinText.setAttribute('aria-label', 'Input for cell ' + n);
  }
  function chromeAll() { for (const c of nb.cells) chrome(c); }

  // editors grow with their content
  function autosize(v) {
    const ta = v.src;
    if (!ta.isConnected || panel.hidden) return;
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
  }
  // all at once: the heights are written, read and written again in
  // three passes, so that the page is laid out once, not once per cell
  // (5000 cells took half a minute)
  let sizeFrame = 0;
  function resizeAll() {
    if (sizeFrame) return;
    sizeFrame = requestAnimationFrame(() => {
      sizeFrame = 0;
      if (panel.hidden) return;
      const tas = [...views.values()].map(v => v.src).filter(ta => ta.isConnected);
      for (const ta of tas) ta.style.height = 'auto';
      const hs = tas.map(ta => ta.scrollHeight);
      tas.forEach((ta, i) => { ta.style.height = hs[i] + 'px'; });
    });
  }
  addEventListener('resize', resizeAll);

  function onEdit(cell, e) {
    const v = views.get(cell.id);
    cell.source = v.src.value;
    // (a character typed: it may end a word that closes a block)
    if (!reindenting && cell.type === 'code' && e && e.inputType === 'insertText' && e.data && e.data.length === 1)
      typedDedent(cell, v.src, e.data);
    autosize(v);
    v.mark = 0;
    paint(cell, true);
    updateBalance(cell);
    chrome(cell);
    scheduleSave();
  }
  function updateBalance(cell) {
    const v = views.get(cell.id);
    if (!v) return;
    if (cell.type !== 'code') { v.bal.hidden = true; return; }
    const t = v.bal.textContent = langOf(cell).balanceText(cell.source);
    v.bal.hidden = !t;
  }

  // The overlay behind the editor mirrors its text: in colored spans for
  // a code cell (class syn: the editor's own text is transparent), and
  // with the line of an error in a <mark>.  It is inert, so that find in
  // page does not see its text a second time.  Cells are painted when
  // they come near the visible part of the notebook, so that a big one
  // loads without building the spans (or coloring the code blocks of a
  // text cell) out of sight; a source of more than SYN_MAX characters is
  // left plain.  A code cell's overlay has a block per line, and an edit
  // replaces those of the lines that changed only (v.keys: one per line
  // shown): a big cell is not laid out anew.
  const SYN_MAX = 32 * 1024;
  const nearby = typeof IntersectionObserver === 'function' ? new IntersectionObserver(es => {
    for (const e of es) {
      const v = views.get(e.target.dataset.id);
      if (!v || v.li !== e.target) continue;
      v.near = e.isIntersecting;
      if (v.near && v.dirty) paint(byId(e.target.dataset.id));
    }
  }, { root: panel, rootMargin: '1000px 0px' }) : null;
  function lineNode(line, marked) {
    const div = document.createElement('div'), to = marked ? div.appendChild(document.createElement('mark')) : div;
    for (const [k, s] of line) {
      if (!k) { to.appendChild(document.createTextNode(s)); continue; }
      const e = to.appendChild(document.createElement('span'));
      e.className = 'syn-' + k;
      e.textContent = s;
    }
    if (marked && !line.length) to.textContent = ' ';
    return div;
  }
  function paint(cell, now) {
    const v = cell && views.get(cell.id);
    if (!v) return;
    if (nearby && !v.near && !now) { v.dirty = true; return; }
    v.dirty = false;
    if (v.mdSyn) { v.mdSyn = false; L.colorCode(v.md, synHighlight); }
    // the editor's text: its line breaks are \n whatever the source had
    const text = v.src.value, syn = cell.type === 'code' && text.length <= SYN_MAX;
    v.editor.classList.toggle('syn', syn);
    if (syn) {
      const lines = L.highlightLines(text, langOf(cell).highlight);
      if (v.mark > lines.length) v.mark = 0;
      const keys = lines.map((l, k) => (k + 1 === v.mark ? '!' : '') + l.map(p => p[0] + '\u0001' + p[1]).join('\u0002'));
      const old = v.keys || [];
      if (!v.keys) v.hl.textContent = '';
      let p = 0, q = 0;
      while (p < old.length && p < keys.length && old[p] === keys[p]) p++;
      while (q < old.length - p && q < keys.length - p && old[old.length - 1 - q] === keys[keys.length - 1 - q]) q++;
      // siblings, not childNodes[k]: removing through that index is quadratic in Firefox
      let node = v.hl.childNodes[p] || null;
      for (let k = p; k < old.length - q; k++) { const next = node.nextSibling; node.remove(); node = next; }
      const frag = document.createDocumentFragment();
      for (let k = p; k < keys.length - q; k++) frag.appendChild(lineNode(lines[k], k + 1 === v.mark));
      v.hl.insertBefore(frag, node);
      v.keys = keys;
      return;
    }
    v.keys = null;
    const lines = v.mark ? text.split('\n') : [];
    if (v.mark > lines.length) v.mark = 0;
    if (!v.mark) { if (v.hl.firstChild) v.hl.textContent = ''; return; }
    const before = lines.slice(0, v.mark - 1).join('\n') + (v.mark > 1 ? '\n' : '');
    const after = (v.mark < lines.length ? '\n' : '') + lines.slice(v.mark).join('\n');
    v.hl.replaceChildren(document.createTextNode(before), h('mark', { text: lines[v.mark - 1] || ' ' }), document.createTextNode(after));
  }
  function highlightLine(cell, line) {
    const v = views.get(cell.id);
    if (!v || line < 1 || line > cell.source.split('\n').length) return;
    v.mark = line;
    paint(cell, true);
  }
  function clearHighlight(cell) {
    const v = views.get(cell.id);
    if (v && v.mark) { v.mark = 0; paint(cell); }
  }
  function selectLine(cell, line) {
    const v = views.get(cell.id);
    if (!v) return;
    const lines = cell.source.split('\n');
    if (line < 1 || line > lines.length) return;
    const start = lines.slice(0, line - 1).reduce((a, l) => a + l.length + 1, 0);
    highlightLine(cell, line);
    v.src.focus();
    v.src.setSelectionRange(start, start + lines[line - 1].length);
  }

  // ---- structure

  function insertCell(at, type, source, quiet) {
    const cell = newCell(type, source);
    at = Math.max(0, Math.min(nb.cells.length, at));
    nb.cells.splice(at, 0, cell);
    const li = makeView(cell);
    const next = nb.cells[at + 1];
    cellsEl.insertBefore(li, next ? views.get(next.id).li : null);
    autosize(views.get(cell.id));
    paint(cell, true);
    if (!quiet) { chromeAll(); scheduleSave(); }
    return cell;
  }

  function deleteCell(cell) {
    const i = indexOf(cell);
    if (i < 0) return;
    // a running cell is stopped, as by Stop: its stdin box goes with it
    if (kernel) { if (kernel.current === cell.id) kernel.stop(); else kernel.cancel(cell.id); }
    flushCell(cell);
    const snap = Object.assign({}, cell, { outputs: cell.outputs.map(stripOutput), sources: [], ops: [], rt: null, callbacks: 0,
                                           status: cell.status === 'running' || cell.status === 'waiting' || cell.status === 'queued' ? 'idle' : cell.status });
    trash.push({ cell: snap, index: i });
    if (trash.length > TRASH_MAX) trash.shift();
    const v = views.get(cell.id);
    const hadFocus = panel.contains(document.activeElement) && v.li.contains(document.activeElement);
    if (nearby) nearby.unobserve(v.li);
    v.li.remove();
    views.delete(cell.id);
    releaseMdIds(cell);
    nb.cells.splice(i, 1);
    if (!nb.cells.length) insertCell(0, 'code', '', true);
    const next = nb.cells[Math.min(i, nb.cells.length - 1)];
    chromeAll();
    select(next.id, { focus: hadFocus || selectedId === cell.id ? 'cell' : null });
    announce('Cell ' + (i + 1) + ' deleted');
    toast('Cell deleted.', 'Undo', undoDelete, 8000);
    scheduleSave();
    updateToolbar();
  }
  function undoDelete() {
    const t = trash.pop();
    if (!t) { announce('Nothing to undo'); return; }
    const cell = t.cell;
    if (byId(cell.id)) cell.id = L.newId();
    const at = Math.min(t.index, nb.cells.length);
    nb.cells.splice(at, 0, cell);
    const li = makeView(cell);
    const next = nb.cells[at + 1];
    cellsEl.insertBefore(li, next ? views.get(next.id).li : null);
    autosize(views.get(cell.id));
    paint(cell, true);
    updateBalance(cell);
    chromeAll();
    select(cell.id, { focus: 'cell' });
    hideToast();
    announce('Cell ' + (at + 1) + ' restored');
    scheduleSave();
  }

  function moveCell(cell, d, how) {
    const i = indexOf(cell), j = i + d;
    if (i < 0 || j < 0 || j >= nb.cells.length) return;
    const ae = document.activeElement;
    const sel = ae && ae.classList && ae.classList.contains('nb-src') ? [ae.selectionStart, ae.selectionEnd] : null;
    nb.cells.splice(i, 1);
    nb.cells.splice(j, 0, cell);
    const v = views.get(cell.id);
    const ref = nb.cells[j + 1];
    cellsEl.insertBefore(v.li, ref ? views.get(ref.id).li : null);
    chromeAll();
    if (sel) { ae.focus({ preventScroll: true }); ae.setSelectionRange(sel[0], sel[1]); }
    else if (how === 'button') {
      const b = d < 0 ? v.up : v.down;
      (b.disabled ? v.li : b).focus({ preventScroll: true });
    } else if (ae && v.li.contains(ae)) ae.focus({ preventScroll: true });
    v.li.scrollIntoView({ block: 'nearest' });
    announce('Cell moved to position ' + (j + 1));
    scheduleSave();
  }

  function setType(cell, type) {
    if (cell.type === type) return;
    if (kernel && cell.status === 'queued') kernel.cancel(cell.id);
    if (cell.status === 'running' || cell.status === 'waiting') return;
    const v = views.get(cell.id);
    const hadFocus = v && v.li.contains(document.activeElement);
    cell.type = type;
    releaseMdIds(cell);
    cell.outputs = [];
    cell.count = null;
    cell.status = 'idle';
    cell.stale = false;
    cell.ranSource = null;
    cell.editing = type === 'markdown' && !cell.source.trim();
    if (nearby) nearby.unobserve(v.li);
    const li = makeView(cell);
    v.li.replaceWith(li);
    autosize(views.get(cell.id));
    paint(cell, true);
    updateBalance(cell);
    chromeAll();
    select(cell.id, { focus: hadFocus ? 'cell' : null });
    announce('Cell ' + (indexOf(cell) + 1) + ' is now a ' + (type === 'code' ? 'code' : 'text') + ' cell');
    scheduleSave();
  }

  // the language of a code cell (not while it runs; a run queued is
  // cancelled): the outputs stay, and the cell is edited since it ran
  function setLang(cell, lang) {
    const n = indexOf(cell) + 1;
    if (cell.type !== 'code') { announce('Text cells have no language'); return; }
    if (cell.status === 'running' || cell.status === 'waiting') { announce('Cell ' + n + ' is running: its language stays'); return; }
    if (kernel && cell.status === 'queued') kernel.cancel(cell.id);
    if (cell.lang === lang) return;
    cell.lang = lang;
    const v = views.get(cell.id);
    if (v) v.keys = null;
    paint(cell, true);
    updateBalance(cell);
    chrome(cell);
    announce('Cell ' + n + ' is now ' + langOf(cell).label);
    scheduleSave();
  }

  function toggleOutput(cell) {
    cell.collapsed = !cell.collapsed;
    chrome(cell);
    announce(cell.collapsed ? 'Output hidden' : 'Output shown');
  }

  // ---- selection and modes

  // the cell left with Esc: Tab right after it leaves the cell (Tab in
  // its editor indents)
  let tabOut = null;

  function select(id, opt) {
    opt = opt || {};
    const prev = selectedId && views.get(selectedId);
    if (prev && selectedId !== id) { prev.li.classList.remove('is-selected'); prev.li.tabIndex = -1; }
    selectedId = id;
    const v = views.get(id);
    if (!v) return;
    v.li.classList.add('is-selected');
    v.li.tabIndex = 0;
    if (opt.focus === 'cell') { v.li.focus({ preventScroll: true }); v.li.scrollIntoView({ block: 'nearest' }); }
    else if (opt.focus === 'editor') editCell(byId(id), opt.caret);
  }
  function editCell(cell, caret) {
    const v = views.get(cell.id);
    if (!v) return;
    if (cell.type === 'markdown' && !cell.editing) { cell.editing = true; chrome(cell); }
    select(cell.id);
    autosize(v);
    v.src.focus({ preventScroll: true });
    if (caret === 'start') v.src.setSelectionRange(0, 0);
    else if (caret === 'end') v.src.setSelectionRange(v.src.value.length, v.src.value.length);
    v.editor.scrollIntoView({ block: 'nearest' });
  }
  function commandMode(cell) {
    if (cell.type === 'markdown' && cell.editing) { cell.editing = false; renderMd(cell); chrome(cell); }
    select(cell.id, { focus: 'cell' });
  }
  function selectedCell() { return byId(selectedId) || nb.cells[0]; }

  cellsEl.addEventListener('focusin', e => {
    if (tabOut && e.target !== (views.get(tabOut) || {}).li) tabOut = null;
    const li = e.target.closest && e.target.closest('.nb-cell');
    if (li && li.dataset.id !== selectedId) select(li.dataset.id);
  });
  cellsEl.addEventListener('mousedown', e => {
    const li = e.target.closest('.nb-cell');
    if (!li) return;
    if (li.dataset.id !== selectedId) select(li.dataset.id);
    // a click on the cell's chrome (not a control) gives command mode
    if (!e.target.closest('textarea, input, button, a, summary, .nb-out, .nb-md, .nb-stdin')) {
      e.preventDefault();
      li.focus({ preventScroll: true });
    }
  });

  // ---- running

  // (not in a language whose quotes are its own: a ’ in a JavaScript
  // string stays one)
  function prepSource(cell) {
    const straighten = langOf(cell).straightenQuotes;
    if (P.settings.quotes && straighten) {
      const s = straighten(cell.source);
      if (s !== cell.source) {
        cell.source = s;
        const v = views.get(cell.id);
        if (v) { const a = v.src.selectionStart; v.src.value = s; v.src.setSelectionRange(a, a); paint(cell); }
      }
    }
    return cell.source;
  }
  // why nothing runs, with what to do about it (repl.js says it in two lines)
  const unavailableText = () => String(unavailableDetail() || unavailable()).replace(/\n/g, ' ');
  // nothing can run in this page (unavailable()): the controls that
  // would are disabled, and the notice says why
  function lockOut() {
    for (const id of ['nb-run-all', 'nb-restart']) $(id).disabled = true;
    menu.querySelector('[data-act="restart-run"]').setAttribute('aria-disabled', 'true');
    $('nb-stop').setAttribute('aria-disabled', 'true');
    menu.querySelector('[data-act="upload"]').setAttribute('aria-disabled', 'true');
    setStatus('error', 'unavailable');
    showNotice('unavailable', unavailableText());
  }
  function unavailableNow() {
    if (unavailable()) {
      setStatus('error', 'unavailable');
      showNotice('unavailable', unavailableText());
      return true;
    }
    if (!K) { setStatus('error', 'kernel unavailable'); return true; }
    return false;
  }
  function runCells(list) {
    for (const c of list) if (c.type === 'markdown' && c.editing) { c.editing = false; renderMd(c); chrome(c); }
    const code = list.filter(c => c.type === 'code');
    if (!code.length || unavailableNow()) return;
    const k = ensureKernel();
    if (!k) return;
    hideNotice('restored');
    const jobs = code.map(c => {
      const source = prepSource(c);
      c.sources.push(source);
      if (c.status !== 'queued' && c.status !== 'running' && c.status !== 'waiting') c.prevStatus = c.status;
      return { cellId: c.id, source, lang: c.lang };
    });
    if (jobs.length === 1) k.run(jobs[0].cellId, jobs[0].source, jobs[0].lang);
    else k.runMany(jobs);
    updateToolbar();
  }
  function runOne(cell, then) {
    runCells([cell]);
    if (then === 'cell') select(cell.id, { focus: 'cell' });
  }
  function runAll() {
    runCells(nb.cells.slice());
  }
  async function restartKernel(andRun) {
    if (unavailableNow()) return;
    const k = ensureKernel();
    if (!k) return;
    hideNotice('settings');
    markStale(null);
    announce('Restarting the kernel');
    try { await k.restart(); } catch (e) { return; }
    announce('Kernel restarted');
    if (andRun) runAll();
  }
  function stop() {
    if (!kernel) return;
    kernel.stop();
    announce('Stopping');
  }
  function markStale(except) {
    for (const c of nb.cells) {
      if (c === except || c.type !== 'code') continue;
      if (c.count != null || c.outputs.length) { c.stale = true; chrome(c); }
    }
  }

  function runKey(e, cell, fromEdit) {
    if (e.key !== 'Enter' || e.isComposing) return false;
    const mod = e.ctrlKey || e.metaKey;
    if (e.shiftKey && !mod && !e.altKey) {
      runCells([cell]);
      let i = indexOf(cell) + 1, created = false;
      if (i >= nb.cells.length) { insertCell(i, 'code', ''); created = true; }
      const next = nb.cells[i];
      if (next.type === 'code' && (fromEdit || created)) editCell(next, 'end');
      else select(next.id, { focus: 'cell' });
    } else if (mod && !e.shiftKey && !e.altKey) {
      runCells([cell]);
      if (cell.type === 'markdown' || !fromEdit) select(cell.id, { focus: 'cell' });
    } else if (e.altKey && !mod && !e.shiftKey) {
      runCells([cell]);
      const c = insertCell(indexOf(cell) + 1, 'code', '');
      editCell(c);
    } else return false;
    e.preventDefault();
    return true;
  }

  // ---- a language's indentation (lang.indent: {opens(line) -> bool,
  // closing (a RegExp: a line, up to the caret, that starts with what
  // closes a block), typedCloser(before, ch) -> bool (the character CH
  // typed after BEFORE, the line up to the caret, ends what closes a
  // block)}), when it has one; without it a line opens when its
  // brackets do (balance), and nothing closes

  let reindenting = false;
  const indentOf = cell => langOf(cell).indent || null;
  const opensLine = (cell, line) => {
    const ind = indentOf(cell);
    return ind ? !!ind.opens(line) : langOf(cell).balance(line).depth > 0;
  };
  // The indentation of a line that closes a block: that of the line
  // before it that is not blank, one level less, unless that line opened
  // the block.
  function closingIndent(cell, text, ls) {
    for (let e = ls - 1; e >= 0;) {
      const s = text.lastIndexOf('\n', e - 1) + 1;
      const line = text.slice(s, e);
      if (line.trim()) return Math.max(0, /^[ \t]*/.exec(line)[0].length + (opensLine(cell, line) ? 2 : 0) - 2);
      e = s - 1;
    }
    return 0;
  }
  // takes the line of TA starting at LS back to its closing indentation,
  // if it is deeper; keeps the browser's undo history
  function dedentLine(cell, ta, ls) {
    const v = ta.value, a = ta.selectionStart;
    const cur = /^[ \t]*/.exec(v.slice(ls))[0].length;
    const want = closingIndent(cell, v, ls);
    if (cur <= want) return;
    reindenting = true;
    try {
      ta.setSelectionRange(ls, ls + cur);
      if (want) insertText(ta, ' '.repeat(want));
      else deleteText(ta);
    } finally { reindenting = false; }
    const pos = Math.max(ls + want, a - (cur - want));
    ta.setSelectionRange(pos, pos);
  }
  // the character that ends what closes a block, typed at the start of a
  // line, takes the line back
  function typedDedent(cell, ta, ch) {
    const ind = indentOf(cell);
    if (!ind) return;
    const v = ta.value, a = ta.selectionStart;
    if (a !== ta.selectionEnd) return;
    const ls = v.lastIndexOf('\n', a - 1) + 1;
    if (ind.typedCloser(v.slice(ls, a), ch)) {
      dedentLine(cell, ta, ls);
      cell.source = ta.value;
    }
  }

  // the text editing helpers keep the browser's undo history when they can
  function deleteText(ta) {
    if (ta.selectionStart === ta.selectionEnd) return;
    let ok = false;
    try { ok = document.execCommand('delete', false); } catch (e) { ok = false; }
    if (!ok) {
      ta.setRangeText('', ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  }
  function insertText(ta, text) {
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
    if (!ok) {
      ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  }
  function reindent(ta, f) {
    const v = ta.value, a = ta.selectionStart, b = ta.selectionEnd;
    const s = v.lastIndexOf('\n', a - 1) + 1;
    let e = v.indexOf('\n', b > a && v[b - 1] === '\n' ? b - 1 : b);
    if (e < 0) e = v.length;
    const lines = v.slice(s, e).split('\n');
    const out = lines.map(f);
    const text = out.join('\n');
    if (text === v.slice(s, e)) return;
    ta.setSelectionRange(s, e);
    insertText(ta, text);
    if (lines.length === 1 && a === b) {
      const pos = Math.max(s, a + (out[0].length - lines[0].length));
      ta.setSelectionRange(pos, pos);
    } else ta.setSelectionRange(s, s + text.length);
  }

  function editKey(e, cell) {
    const ta = e.target;
    if (runKey(e, cell, true)) return;
    const mod = e.ctrlKey || e.metaKey;
    const v = ta.value, a = ta.selectionStart, b = ta.selectionEnd;
    if (e.key === 'Escape') { e.preventDefault(); commandMode(cell); tabOut = cell.id; return; }
    if (e.key === 'Enter' && !e.shiftKey && !mod && !e.altKey && !e.isComposing && cell.type === 'code') {
      // a line that closes a block goes back first (the language's
      // indent), then the new line is indented as this one, one level
      // more if it opens one
      e.preventDefault();
      let ls = v.lastIndexOf('\n', a - 1) + 1;
      const ind = indentOf(cell);
      if (ind && a === b && ind.closing.test(v.slice(ls, a))) dedentLine(cell, ta, ls);
      const w = ta.value, c = ta.selectionStart;
      ls = w.lastIndexOf('\n', c - 1) + 1;
      const line = w.slice(ls, c);
      const indent = /^[ \t]*/.exec(line)[0];
      insertText(ta, '\n' + indent + (opensLine(cell, line) ? '  ' : ''));
      return;
    }
    if (e.key === 'Tab' && !mod && !e.altKey) {
      if (!v) return;                   // an empty cell: Tab moves focus
      e.preventDefault();
      if (e.shiftKey) reindent(ta, l => l.replace(/^ {1,2}|^\t/, ''));
      else if (a !== b && v.slice(a, b).includes('\n')) reindent(ta, l => (l ? '  ' + l : l));
      else insertText(ta, '  ');
      return;
    }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.altKey && !mod && !e.shiftKey) {
      e.preventDefault();
      moveCell(cell, e.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (e.key === 'ArrowUp' && !e.altKey && !mod && !e.shiftKey && a === b && v.lastIndexOf('\n', a - 1) < 0) {
      const prev = nb.cells[indexOf(cell) - 1];
      if (prev) {
        e.preventDefault();
        if (cell.type === 'markdown' && cell.editing && cell.source.trim()) { cell.editing = false; renderMd(cell); chrome(cell); }
        if (prev.type === 'code' || prev.editing) editCell(prev, 'end'); else select(prev.id, { focus: 'cell' });
      }
      return;
    }
    if (e.key === 'ArrowDown' && !e.altKey && !mod && !e.shiftKey && a === b && v.indexOf('\n', a) < 0) {
      const next = nb.cells[indexOf(cell) + 1];
      if (next) {
        e.preventDefault();
        if (cell.type === 'markdown' && cell.editing && cell.source.trim()) { cell.editing = false; renderMd(cell); chrome(cell); }
        if (next.type === 'code' || next.editing) editCell(next, 'start'); else select(next.id, { focus: 'cell' });
      }
    }
  }

  let lastKey = '', lastKeyAt = 0;
  function commandKey(e, cell) {
    if (/^(Shift|Control|Alt|Meta)$/.test(e.key)) return;
    const out = tabOut === cell.id;
    tabOut = null;
    if (out && e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const next = nb.cells[indexOf(cell) + 1];
      if (next) select(next.id, { focus: 'cell' }); else $('nb-end-code').focus();
      return;
    }
    if (runKey(e, cell, false)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      moveCell(cell, e.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (mod || e.altKey) return;
    const k = e.key;
    const now = performance.now();
    const twice = k === lastKey && now - lastKeyAt < 800;
    lastKey = twice ? '' : k;
    lastKeyAt = now;
    const i = indexOf(cell);
    switch (k) {
    case 'ArrowUp': case 'k': if (i > 0) select(nb.cells[i - 1].id, { focus: 'cell' }); break;
    case 'ArrowDown': case 'j': if (i < nb.cells.length - 1) select(nb.cells[i + 1].id, { focus: 'cell' }); break;
    case 'Home': select(nb.cells[0].id, { focus: 'cell' }); break;
    case 'End': select(nb.cells[nb.cells.length - 1].id, { focus: 'cell' }); break;
    case 'Enter': editCell(cell, 'end'); break;
    case 'a': select(insertCell(i, 'code', '').id, { focus: 'cell' }); announce('Cell inserted above'); break;
    case 'b': select(insertCell(i + 1, 'code', '').id, { focus: 'cell' }); announce('Cell inserted below'); break;
    case 'd': if (twice) deleteCell(cell); break;
    case 'z': undoDelete(); break;
    case 'm': setType(cell, 'markdown'); break;
    case 'y': setType(cell, 'code'); break;
    case 'l': setLang(cell, nextLang(cell).id); break;
    case 'o': toggleOutput(cell); break;
    case 'i': if (twice) stop(); break;
    case '0':
      if (twice && (!kernelUsed || confirm('Restart the kernel? Its definitions and state are lost.'))) restartKernel();
      break;
    case '?': openShortcuts(); break;
    default: return;
    }
    e.preventDefault();
  }

  cellsEl.addEventListener('keydown', e => {
    const li = e.target.closest('.nb-cell');
    if (!li) return;
    const cell = byId(li.dataset.id);
    if (!cell) return;
    if (e.target.classList.contains('nb-src')) editKey(e, cell);
    else if (e.target === li) commandKey(e, cell);
    else if (e.key === 'Escape' && !e.target.closest('.nb-stdin')) { e.preventDefault(); commandMode(cell); tabOut = cell.id; }
  });

  // anywhere on the tab: Ctrl+C stops when nothing is selected, Ctrl+S saves
  document.addEventListener('keydown', e => {
    if (panel.hidden || document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && k === 'c') {
      if (!kernel || !(kernel.current || kernel.callback)) return;
      // a selection to copy: in a text field, else in the document
      const sel = getSelection(), t = e.target;
      const field = t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement;
      if (field ? t.selectionStart !== t.selectionEnd : sel && !sel.isCollapsed) return;
      e.preventDefault();
      stop();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && k === 's') {
      e.preventDefault();
      saveNow();
      if (!saveHeld) toast(saveFailed ? 'Could not save in this browser.' : 'Saved in this browser.');
      // and the named copy it came from (quietly; its toast replaces this one)
      if (origin && extension('saves')) extension('saves').open({ kind: 'notebook', mode: 'quick' });
    }
  });

  // ---- toolbar, menu, notices

  function updateToolbar() {
    const busy = !!(kernel && (kernel.current || kernel.queueLength || kernel.callback));
    $('nb-stop').setAttribute('aria-disabled', String(!busy));
  }
  $('nb-run-all').addEventListener('click', runAll);
  $('nb-stop').addEventListener('click', () => { if ($('nb-stop').getAttribute('aria-disabled') !== 'true') stop(); });
  $('nb-restart').addEventListener('click', () => restartKernel(false));
  $('nb-add-code').addEventListener('click', () => {
    const c = selectedCell();
    editCell(insertCell(c ? indexOf(c) + 1 : nb.cells.length, 'code', ''));
  });
  $('nb-end-code').addEventListener('click', () => editCell(insertCell(nb.cells.length, 'code', '')));
  $('nb-end-text').addEventListener('click', () => editCell(insertCell(nb.cells.length, 'markdown', '')));

  const menu = $('nb-menu'), moreBtn = $('nb-more');
  // (an item hidden is not one: the arrow keys skip it)
  const items = () => [...menu.querySelectorAll('[role="menuitem"]')].filter(b => !b.hidden);
  function openMenu() {
    menu.hidden = false;
    moreBtn.setAttribute('aria-expanded', 'true');
    items()[0].focus();
  }
  function closeMenu(refocus) {
    if (menu.hidden) return;
    menu.hidden = true;
    moreBtn.setAttribute('aria-expanded', 'false');
    if (refocus) moreBtn.focus();
  }
  moreBtn.addEventListener('click', () => (menu.hidden ? openMenu() : closeMenu(true)));
  moreBtn.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); openMenu(); if (e.key === 'ArrowUp') items().at(-1).focus(); }
  });
  menu.addEventListener('keydown', e => {
    const list = items(), i = list.indexOf(document.activeElement);
    let j = null;
    if (e.key === 'ArrowDown') j = (i + 1) % list.length;
    else if (e.key === 'ArrowUp') j = (i - 1 + list.length) % list.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = list.length - 1;
    else if (e.key === 'Escape') { e.preventDefault(); closeMenu(true); return; }
    else if (e.key === 'Tab') { closeMenu(false); return; }
    if (j !== null) { e.preventDefault(); list[j].focus(); }
  });
  menu.addEventListener('click', e => {
    const b = e.target.closest('[role="menuitem"]');
    if (!b || b.getAttribute('aria-disabled') === 'true') return;   // disabled items stay focusable
    closeMenu(true);
    menuAction(b.dataset.act);
  });
  document.addEventListener('mousedown', e => {
    if (!menu.hidden && !menu.contains(e.target) && !moreBtn.contains(e.target)) closeMenu(false);
  });

  function menuAction(act) {
    switch (act) {
    case 'add-text': editCell(insertCell(indexOf(selectedCell()) + 1, 'markdown', '')); break;
    case 'restart-run': restartKernel(true); break;
    case 'clear-all':
      for (const c of nb.cells) {
        if (c.status === 'running' || c.status === 'waiting' || c.status === 'queued') continue;
        clearOutputs(c);
        c.count = null; c.status = 'idle'; c.stale = false; c.ranSource = null;
        clearHighlight(c);
        chrome(c);
      }
      announce('All outputs cleared');
      scheduleSave();
      break;
    case 'new':
      if (hasContent() && !confirm('Start a new, empty notebook? The current one is replaced; save it (More → Save in this browser…) or export it first to keep it.')) return;
      load({ title: 'Untitled', cells: [{ type: 'code', source: '' }] });
      linked(null);
      editCell(nb.cells[0]);
      break;
    case 'example':
      if (hasContent() && !confirm('Replace the current notebook with the example? Save it (More → Save in this browser…) or export it first to keep it.')) return;
      load(E.example());
      linked(null);
      break;
    case 'import': $('nb-file').click(); break;
    case 'saves-save': case 'saves-open':
      if (extension('saves')) extension('saves').open({ kind: 'notebook', mode: act === 'saves-save' ? 'save' : 'open' });
      else showNotice('save', 'Saved notebooks are not available: sessions.js did not load. Reload the page.');
      break;
    case EXPORT_SOURCE: exportSource(); break;
    case 'export-json': exportJson(); break;
    case 'export-html': exportHtml(); break;
    case 'upload':                      // (from any entry point, not the menu only)
      if (unavailable() && unavailableNow()) return;
      $('nb-upload').click();
      break;
    case 'packages': if (P.openPackages) P.openPackages(); break;
    case 'settings': P.openSettings(); break;
    case 'keys': openShortcuts(); break;
    }
  }
  const hasContent = () => nb.cells.some(c => c.source.trim());
  function fileName(ext) {
    return (L.slug(nb.title || 'notebook').replace(/^section$/, 'notebook') || 'notebook') + ext;
  }
  function download(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
    const a = h('a', { href: url, download: name, hidden: true });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    announce('Exported ' + name);
  }

  // the focus in a notice or the toast that goes moves to the selected cell
  function focusSelected() {
    if (selectedId && views.has(selectedId)) select(selectedId, { focus: 'cell' });
  }

  let noticeKind = null;
  function showNotice(kind, text, action, alt) {
    noticeKind = kind;
    $('nb-notice-text').textContent = text;
    const set = (b, a) => {
      b.hidden = !a;
      if (a) {
        b.textContent = a[0];
        b.onclick = () => {
          const had = $('nb-notice').contains(document.activeElement);
          hideNotice();
          a[1]();
          if (had) focusSelected();       // (the action may have replaced the cells)
        };
      }
    };
    set($('nb-notice-action'), action);
    set($('nb-notice-alt'), alt);
    $('nb-notice').hidden = false;
    announce(text);
  }
  function hideNotice(kind) {
    if (kind && kind !== noticeKind) return;
    const had = $('nb-notice').contains(document.activeElement);
    $('nb-notice').hidden = true;
    noticeKind = null;
    if (had) focusSelected();
  }
  $('nb-notice-close').addEventListener('click', () => hideNotice());

  // the toast stays while it has the focus or the pointer
  const toastEl = $('nb-toast');
  let toastTimer = 0, toastMs = 3000;
  const toastHeld = () => toastEl.matches(':hover') || toastEl.contains(document.activeElement);
  function armToast() {
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { if (!toastHeld()) hideToast(); }, toastMs);
  }
  for (const e of ['focusin', 'mouseenter']) toastEl.addEventListener(e, () => clearTimeout(toastTimer));
  for (const e of ['focusout', 'mouseleave'])
    toastEl.addEventListener(e, () => setTimeout(() => { if (!toastEl.hidden && !toastHeld()) armToast(); }, 0));
  function toast(text, actionLabel, action, ms) {
    const b = $('nb-toast-action');
    $('nb-toast-text').textContent = text;
    b.hidden = !action;
    if (action) { b.textContent = actionLabel; b.onclick = action; }
    toastEl.hidden = false;
    toastMs = ms || 3000;
    armToast();
  }
  function hideToast() {
    clearTimeout(toastTimer);
    const had = toastEl.contains(document.activeElement);
    toastEl.hidden = true;
    if (had) focusSelected();
  }

  let liveTimer = 0;
  function announce(text) {
    const live = $('nb-live');
    live.textContent = '';
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { live.textContent = text; }, 30);
  }

  let logLines = 0;
  function log(kind, text) {
    const pre = $('nb-log-text');
    const t = String(text).replace(/\n$/, '');
    if (!t) return;
    const line = (kind === 'stdout' || kind === 'stderr' ? '' : kind + ': ') + t + '\n';
    pre.appendChild(document.createTextNode(line));
    logLines += P.countLines(line);
    while (logLines > LOG_LINES && pre.firstChild) { logLines -= P.countLines(pre.firstChild.nodeValue); pre.firstChild.remove(); }
    $('nb-log').hidden = false;
    $('nb-log-summary').textContent = 'Kernel messages (' + logLines + ')';
    if (STARTUP_KINDS.has(kind) && /error/i.test(t)) $('nb-log').open = true;
  }

  // ---- shortcuts dialog

  const keysDlg = $('nb-shortcuts');
  let keysReturn = null;
  function openShortcuts() {
    if (keysDlg.open) return;           // (the focus to return to stays the one before it)
    keysReturn = document.activeElement;
    keysDlg.showModal();
  }
  keysDlg.addEventListener('close', () => { if (keysReturn && keysReturn.isConnected) keysReturn.focus(); });

  // ---- import, uploads

  $('nb-file').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > L.LIMITS.file) { showNotice('import', 'Could not import ' + f.name + ': the file is larger than 5 MB.'); return; }
    let res;
    try {
      const text = await f.text();
      res = /\.json$/i.test(f.name) || /^\s*\{/.test(text) ? L.fromJson(text, NBF) : FORMAT.fromText(text);
      if (res.cells.length > L.LIMITS.cells) throw new Error('more than ' + L.LIMITS.cells + ' cells');
    } catch (err) {
      showNotice('import', 'Could not import ' + f.name + ': ' + ((err && err.message) || err));
      return;
    }
    if (!res.cells.length) { showNotice('import', 'Could not import ' + f.name + ': it has no cells.'); return; }
    if (hasContent() && !confirm('Replace the current notebook with ' + f.name + '? Save it (More → Save in this browser…) or export it first to keep it.')) return;
    load({ title: res.title || f.name.replace(/\.[^.]*$/, ''), created: res.created, cells: res.cells,
           packages: res.packages }, true);
    linked(null);
    if (res.warnings && res.warnings.length) showNotice('import', res.warnings.join(' '));
    offerPackages(res.packages, f.name);
    announce('Imported ' + f.name + ': ' + res.cells.length + ' cells');
  });

  // the files uploaded are toasted (with how the first language loads
  // one), those that could not be read are in a notice
  async function upload(files) {
    if (!files.length || (unavailable() && unavailableNow())) return;
    const { names, failed } = await P.uploadFiles(files);
    if (failed.length)
      showNotice('upload', clip('Could not read ' + failed.map(f => f.name + ': ' + f.reason).join('; ') + '.', 400));
    if (names.length) {
      const hint = LANGS[0].uploadHint ? ' ' + LANGS[0].uploadHint(names[0]) : '';
      toast('Uploaded ' + clip(names.join(', '), 60) + '.' + hint, null, null, 6000);
    }
  }
  $('nb-upload').addEventListener('change', e => {
    const files = [...e.target.files];
    e.target.value = '';
    upload(files);
  });
  P.onUpload((name, data) => { if (kernel) kernel.writeFile(P.HOME + name, data); });
  // a package loaded goes into the running kernel at once; one removed
  // or replaced needs a restart
  if (P.packages) {
    P.packages.on('load', (p, files, apply) => {
      if (!kernel) return;
      if (apply('notebook')) kernel.writeFiles(files);
      else packagesChanged();
    });
    P.packages.on('change', (kind, p) => {
      // (a package removed is no longer the notebook's)
      if (kind === 'removed' && nb.packages.includes(p.url)) {
        nb.packages = nb.packages.filter(u => u !== p.url);
        scheduleSave();
      }
      packagesChanged();
    });
  }
  function packagesChanged() {
    if (kernel && kernelState !== 'off' && kernelState !== 'unavailable')
      showNotice('settings', 'Packages changed — restart the kernel to apply them.', ['Restart kernel', () => restartKernel(false)]);
  }
  // the packages of a notebook opened that are not loaded here: offered
  // in a notice (the dialog lists them), never fetched without asking
  function offerPackages(list, from) {
    if (!P.packages || !list || !list.length) return false;
    let missing;
    try { missing = P.packages.offer(list, { from }); }
    catch (e) { console.warn('packages:', e); return false; }
    if (!missing.length) return false;
    showNotice('packages', (from ? from + ' uses ' : 'This notebook uses ') +
               (missing.length === 1 ? 'a package' : 'packages') + ' not loaded here: ' +
               clip(missing.map(m => m.name).join(', '), 120) + '.', ['Packages…', () => P.openPackages()]);
    return true;
  }
  panel.addEventListener('dragover', e => {
    if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); panel.classList.add('drop'); }
  });
  panel.addEventListener('dragleave', e => { if (!panel.contains(e.relatedTarget)) panel.classList.remove('drop'); });
  panel.addEventListener('drop', e => {
    panel.classList.remove('drop');
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    upload([...e.dataTransfer.files]);
  });

  document.addEventListener(E.id + ':settings', () => {
    if (kernel && kernelState !== 'off' && kernelState !== 'unavailable')
      showNotice('settings', 'Settings changed — restart the kernel to apply them.', ['Restart kernel', () => restartKernel(false)]);
  });

  // ---- tab activation

  let visited = false;
  document.addEventListener(E.id + ':tab', e => {
    if (e.detail.id !== 'tab-notebook') { closeMenu(false); return; }
    resizeAll();
    if (!visited) {
      visited = true;
      if (!unavailable() && K) startKernel();
    }
  });

  // ---- persistence

  function stripOutput(o) {             // without the DOM text node
    const r = {};
    for (const k in o) if (k[0] !== '_') r[k] = o[k];
    return r;
  }
  // the outputs saved, up to MAX characters; never a transient note (the
  // "Not run: …" of a cell cancelled), capped or not
  function capOutputs(outs, max) {
    if (max === Infinity) return outs.filter(o => !o.transient).map(stripOutput);
    let left = max;
    const r = [];
    for (const o of outs) {
      if (o.transient) continue;
      const size = o.k === 'error' ? JSON.stringify(o.error).length : o.k === 'lazy' ? JSON.stringify(o.node).length
        : String(o.text != null ? o.text : o.data != null ? o.data : '').length;
      if (size <= left) { r.push(stripOutput(o)); left -= size; continue; }
      if ((o.k === 'stream' || o.k === 'value') && left > 200 && o.text != null) {
        r.push(Object.assign(stripOutput(o), { text: o.text.slice(0, left) }));
      } else if (o.k === 'lazy' && left > 200) {
        // as text, the elements that fit
        r.push({ k: 'value', text: lazyText(o.node, left) });
      }
      r.push({ k: 'note', text: '… more output was not saved' });
      break;
    }
    return r;
  }
  function snapshot(withOutputs, max) {
    return {
      title: nb.title, created: nb.created, modified: nb.modified, engineVersion: nb.engineVersion || null, arch: P.ARCH || null,
      packages: [...new Set([...(P.packages ? P.packages.urls() : []), ...nb.packages])],
      cells: nb.cells.map(c => {
        if (c.type !== 'code')          // (its lang: it was a JavaScript cell, and may be one again)
          return { id: c.id, type: c.type, lang: c.lang, source: c.source, count: null, status: null, outputs: [] };
        const lang = c.lang;
        const outputs = withOutputs ? capOutputs(c.outputs, max || SAVE_OUT_MAX) : [];
        // a cell still running has partial outputs: it is saved as interrupted
        if (c.status === 'running' || c.status === 'waiting') {
          if (withOutputs) outputs.push({ k: 'note', text: 'Unfinished when the notebook was saved.' });
          return { id: c.id, type: c.type, lang, source: c.source, count: c.runCount != null ? c.runCount : c.count,
                   status: 'interrupted', outputs };
        }
        return { id: c.id, type: c.type, lang, source: c.source, count: c.count,
                 status: c.status === 'queued' ? c.prevStatus : c.status, outputs };
      }),
    };
  }

  // Export .json: every output, unless the file would be larger than
  // Import accepts (L.LIMITS.file, in UTF-8 bytes as File.size counts
  // them); then the outputs are capped per cell, as little as needed.
  const EXPORT_CAPS = [Infinity, 1024 * 1024, 256 * 1024, SAVE_OUT_MAX, 16 * 1024, 4096, 0];
  // Nor more outputs per cell than Import keeps (L.LIMITS.outputs): the
  // first ones, a note and the last one, as Import would.
  const utf8Bytes = s => new TextEncoder().encode(s).length;
  // after an export: a notice if Import would refuse the file (TOOBIG,
  // the notice for a file over 5 MB, or more than 5000 CELLS); true then
  function exportRefused(tooBig, cells) {
    if (tooBig) showNotice('export', tooBig);
    else if (cells > L.LIMITS.cells)
      showNotice('export', 'This notebook has more than ' + L.LIMITS.cells + ' cells: Import cannot read the file back.');
    else return false;
    return true;
  }
  // Export of the source file: the first language's (FORMAT)
  function exportSource() {
    const s = FORMAT.toText(snapshot(false));
    download(fileName(FORMAT.ext), s, 'text/plain');
    const big = utf8Bytes(s) > L.LIMITS.file;   // else: the cells Import finds in it
    exportRefused(big && 'This notebook is larger than 5 MB: Import cannot read the file back.',
                  big ? 0 : FORMAT.fromText(s).cells.length);
  }
  function exportJson() {
    let s, cap, fits = false, cut = false;
    for (cap of EXPORT_CAPS) {
      const snap = cap ? snapshot(true, cap) : snapshot(false);
      cut = false;
      for (const c of snap.cells) {
        const outs = L.limitOutputs(c.outputs, L.LIMITS.outputs);
        if (outs !== c.outputs) { c.outputs = outs; cut = true; }
      }
      s = L.toJson(snap, NBF);
      if ((fits = utf8Bytes(s) <= L.LIMITS.file)) break;
    }
    download(fileName('.json'), s, 'application/json');
    if (exportRefused(!fits && 'This notebook is larger than 5 MB even without its outputs: Import cannot read the file back.',
                      nb.cells.length)) return;
    if (cap !== Infinity)
      toast('Some outputs were left out, to keep the file within the 5 MB that Import reads.', null, null, 6000);
    else if (cut)
      toast('Some outputs were left out: Import reads at most ' + L.LIMITS.outputs + ' per cell.', null, null, 6000);
  }

  // Export .html: the notebook as the page shows it, as a static page of
  // its own (no script, nothing loaded from elsewhere).  Its DOM is made
  // of trees the page already trusts: markdown rendered again (its code
  // blocks colored as the page colors them), the sources highlighted (up
  // to SYN_MAX characters each, as in the editor; HTML_SYN_MAX characters
  // of code in all) and copies of the output areas without their
  // buttons; it is serialized, never assembled from strings, and read
  // back before it is saved (see settle).  Its style is the page's own
  // rules for these parts, taken from the text of index.html's <style
  // id="page-style"> and of its stylesheet <link id="nb-style"> when it
  // has one (the code as the editor shows it: CSS_CODE), and a few for
  // the layout of a static page.
  const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
  const HTML_SYN_MAX = 1024 * 1024;
  // the page's rules kept: tokens, the cells, their counts and status
  // bars, markdown, outputs and colors; not those of the editor, the
  // controls or the selection
  const CSS_KEEP = /^(?::root(?::not\(\[data-theme=.light.\]\))?|code|kbd|details > summary)$|\.(?:nb-(?:cell|gutter|body|md|out|rich|stream|value|note|error|trace|count|lang|lazy)|md-|syn-)/;
  const CSS_DROP = /nb-(?:editor|src|hl|bal|run|tools|stdin|more|hidden-out|lazy-ctl)|is-selected|is-editing|:hover|button|\.empty/;
  // the exported code (.nb-code) has the frame of the editor and the text
  // of its textarea: these properties of their rules
  const CSS_CODE = { '.nb-editor': /^(?:border|border-[\w-]+|background)$/,
                     '.nb-src': /^(?:margin|padding|font|font-[\w-]+|color|white-space|overflow-wrap|tab-size|letter-spacing)$/ };
  const EXPORT_CSS = `
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 var(--sans); -webkit-text-size-adjust: 100%; }
.nbx { max-width: 1120px; margin: 0 auto; padding: 0 max(16px, env(safe-area-inset-right)) 16px max(16px, env(safe-area-inset-left)); }
.nbx-head { margin: 0 0 10px 60px; padding: 14px 0 8px; border-bottom: 1px solid var(--border); }
.nbx-title { margin: 0; color: var(--muted); font-size: 13.5px; font-weight: 600; overflow-wrap: anywhere; }
.nb-gutter { padding-top: 11px; }
.nb-code code { font: inherit; white-space: inherit; }
.nb-out { content-visibility: visible; }
.nbx-hidden > summary { margin: 4px 0 0 12px; color: var(--muted); font: 12.5px/1.6 var(--sans); }
.nbx-foot { margin: 20px 0 0 60px; padding-top: 10px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12.5px; }
@media (max-width: 640px) {
  .nbx-head, .nbx-foot { margin-left: 0; }
  .nb-gutter { padding: 0 0 2px; }
}
@media print {
  body { background: none; }
  .nbx { max-width: none; padding: 0; }
  .nb-md pre, .nb-rich pre, .nb-value { overflow: visible; white-space: pre-wrap; overflow-wrap: anywhere; }
  .nb-md pre code, .nb-rich pre code { white-space: pre-wrap; }
}`;
  // [prelude, body] of each top-level block of CSS text (the source, not
  // the CSSOM: Chrome serializes a shorthand with var() and a longhand
  // after it as empty longhands)
  function cssBlocks(t) {
    const out = [];
    let q = null, depth = 0, start = 0, open = 0;
    for (let j = 0; j < t.length; j++) {
      const c = t[j];
      if (q) { if (c === '\\') j++; else if (c === q) q = null; }
      else if (c === '"' || c === '\'') q = c;
      else if (c === '{') { if (!depth++) open = j; }
      else if (c === '}') { if (depth && !--depth) { out.push([t.slice(start, open).trim(), t.slice(open + 1, j)]); start = j + 1; } }
      else if (c === ';' && !depth) start = j + 1;
    }
    return out;
  }
  // the selectors of a list (not split at the commas of :is(a, b) or [x="a,b"])
  function selectors(t) {
    const out = [];
    let depth = 0, start = 0;
    for (let j = 0; j < t.length; j++) {
      const c = t[j];
      if (c === '(' || c === '[') depth++;
      else if ((c === ')' || c === ']') && depth) depth--;
      else if (c === ',' && !depth) { out.push(t.slice(start, j)); start = j + 1; }
    }
    out.push(t.slice(start));
    return out.map(s => s.trim().replace(/\s+/g, ' '));
  }
  // the text of the page's stylesheet (nb-style), fetched when the tab
  // loads: the source, not the CSSOM, which the rules are read as (see
  // cssBlocks); its CSSOM's rules until it came
  let sheetText = null;
  (function fetchSheet() {
    const link = $('nb-style');
    if (!link || typeof fetch !== 'function') return;
    fetch(link.href).then(r => (r.ok ? r.text() : null)).then(t => { if (t) sheetText = t; }).catch(() => {});
  })();
  function sheetCss() {
    if (sheetText) return sheetText;
    const link = $('nb-style');
    if (!link) return '';
    try { return [...link.sheet.cssRules].map(r => r.cssText).join('\n'); } catch (e) { return ''; }
  }
  function exportCss() {
    const style = document.getElementById('page-style'), light = [];
    const keep = text => {
      const out = [];
      for (const [head, body] of cssBlocks(text)) {
        const decls = body.trim().replace(/\s+/g, ' ');
        if (/^@(?:media|supports|container|layer)\b/.test(head)) {
          const inner = keep(body);
          if (inner.length) out.push(head.replace(/\s+/g, ' ') + ' {\n  ' + inner.join('\n  ') + '\n}');
        } else if (head[0] !== '@') {
          const all = selectors(head), sel = all.filter(s => CSS_KEEP.test(s) && !CSS_DROP.test(s));
          if (sel.length) out.push(sel.join(', ') + ' { ' + decls + ' }');
          for (const s of all) {
            const code = CSS_CODE[s] && decls.split(';').map(d => d.trim()).filter(d => CSS_CODE[s].test(d.slice(0, d.indexOf(':')).trim()));
            if (code && code.length) out.push('.nb-code { ' + code.join('; ') + '; }');
          }
          if (head === ':root') light.push(decls);
        }
      }
      return out;
    };
    const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '');
    const out = [...(style ? keep(strip(style.textContent)) : []), ...keep(strip(sheetCss()))];
    // printed light, whatever the color scheme: no dark page on paper
    if (light.length) out.push('@media print {\n  :root:not([data-theme="light"]) { ' + light.join(' ') + ' }\n}');
    return out.join('\n') + EXPORT_CSS + '\n';
  }
  // a copy of what an output area shows, without its controls
  function staticOutputs(cell, v) {
    const out = v.out.cloneNode(true);
    out.hidden = false;
    for (const e of out.querySelectorAll('[hidden]')) e.remove();
    for (const b of out.querySelectorAll('button.where')) b.replaceWith(h('span', { class: 'where', text: b.textContent }));
    for (const b of out.querySelectorAll('button')) b.remove();
    for (const e of out.querySelectorAll('.nb-value.clamped')) e.classList.remove('clamped');
    if (!out.firstChild) return null;
    return cell.collapsed ? h('details', { class: 'nbx-hidden' }, h('summary', { text: 'Output hidden' }), out) : out;
  }
  // the text of the page; the parser drops a newline right after <pre>,
  // so one more goes before a newline that starts one
  function pageText(doc) {
    const added = [];
    for (const p of doc.querySelectorAll('pre')) {
      const t = p.firstChild;
      if (t && t.nodeType === 3 && t.data[0] === '\n') { t.insertData(0, '\n'); added.push(t); }
    }
    const s = '<!doctype html>\n' + doc.documentElement.outerHTML + '\n';
    for (const t of added) t.deleteData(0, 1);
    return s;
  }
  // the text of DOC, made to read back as DOC.  The parser reads a CR as
  // a newline (the page shows it as a space) and drops a NUL, so they go
  // first.  And a tree built with the DOM may parse into another: an <li>
  // in a <div> in an <li>, with no list between, closes the outer <li>,
  // and its </div> then a <div> of the page.  Until the text reads back
  // the same, the first cell that does not loses its outputs (.nb-rich)
  // that do not read back alone, or else all it shows.
  function settle(doc, list) {
    doc.normalize();
    const w = doc.createTreeWalker(doc.documentElement, NodeFilter.SHOW_TEXT);
    for (let t; (t = w.nextNode());)
      if (/[\r\0]/.test(t.data)) t.data = t.data.replace(/\r\n/g, '\n').replace(/\r/g, ' ').replace(/\0/g, '');
    doc.normalize();
    const P = new DOMParser(), read = s => P.parseFromString(s, 'text/html');
    const same = (a, b) => a.head.isEqualNode(b.head) && b.body.childElementCount === 1 && a.body.firstElementChild.isEqualNode(b.body.firstElementChild);
    const alone = e => {
      const d = document.implementation.createHTMLDocument();
      d.body.appendChild(d.importNode(e, true));
      return same(d, read(pageText(d)));
    };
    const note = () => h('p', { class: 'nb-note bad', text: 'output left out: its markup does not read back the same in a static page' });
    for (let tries = 2 * list.children.length + 2; tries-- > 0;) {
      const text = pageText(doc), back = read(text);
      if (same(doc, back)) return text;
      const ours = list.children, got = (back.querySelector('.nb-cells') || back.body).children;
      let j = 0;
      while (j < ours.length && got[j] && ours[j].isEqualNode(got[j])) j++;
      if (j === ours.length) break;
      const bad = [...ours[j].querySelectorAll('.nb-rich')].filter(e => !alone(e));
      if (bad.length) for (const e of bad) e.replaceWith(note());
      else ours[j].querySelector('.nb-body').replaceChildren(note());
    }
    return pageText(doc);
  }
  function exportHtml() {
    const doc = document.implementation.createHTMLDocument('');
    const ids = new Set(), list = h('div', { class: 'nb-cells' });
    // colored while the budget lasts (a big notebook is not frozen): a
    // source is charged its length, a text cell the code it colors only
    let heading = '', syn = HTML_SYN_MAX;
    for (const cell of nb.cells) {
      const v = views.get(cell.id);
      if (!v) continue;
      // cells are not <li>: the markup of an output cannot close one
      const lang = langOf(cell), own = cell.type === 'code' && lang !== LANGS[0];
      const div = h('div', { class: 'nb-cell', 'data-type': cell.type, 'data-lang': own ? lang.id : null });
      if (cell.type === 'markdown') {
        if (!cell.source.trim()) continue;
        const md = h('div', { class: 'nb-md' }, L.renderMarkdown(cell.source, document, 'nb-h-', { ids, langs: LANGS, lazy: true }));
        // its code blocks, as a render of the page colors them (one left
        // plain is no longer marked for it)
        const most = Math.min(syn, L.HIGHLIGHT_MAX);
        syn -= most - L.colorCode(md, synHighlight, most);
        const hd = !heading && md.querySelector('h1, h2, h3, h4, h5, h6');
        if (hd) heading = hd.textContent.trim();
        div.append(h('div', { class: 'nb-body' }, md));
      } else {
        const out = staticOutputs(cell, v);
        if (!cell.source.trim() && !out) continue;
        for (const k of ['status', 'stale', 'edited']) if (v.li.dataset[k]) div.dataset[k] = v.li.dataset[k];
        const colored = cell.source.length <= SYN_MAX && cell.source.length <= syn;
        if (colored) syn -= cell.source.length;
        const code = h('code', null, colored ? L.highlightDom(document, lang.highlight(cell.source)) : cell.source);
        div.append(h('div', { class: 'nb-gutter' }, h('span', { class: 'nb-count', text: v.count.textContent }),
                     own ? h('span', { class: 'nb-lang', text: lang.short }) : null),
                   h('div', { class: 'nb-body' }, h('pre', { class: 'nb-code' }, code), out));
      }
      list.appendChild(div);
    }
    const title = heading || (nb.title.trim() && nb.title.trim() !== 'Untitled' ? nb.title.trim() : '') || E.brand.notebookTitle;
    const now = new Date();
    doc.documentElement.lang = 'en';
    doc.head.replaceChildren(h('meta', { charset: 'utf-8' }), h('meta', { 'http-equiv': 'Content-Security-Policy', content: HTML_CSP }),
                             h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
                             h('meta', { name: 'color-scheme', content: 'light dark' }),
                             h('title', { text: title }), h('style', { text: exportCss() }));
    doc.body.appendChild(h('div', { class: 'nbx' },
      h('header', { class: 'nbx-head' }, h('p', { class: 'nbx-title', text: title })),
      h('main', null, list),
      h('footer', { class: 'nbx-foot' }, E.brand.exportFooter(nb.engineVersion) + ' on ',
        h('time', { datetime: now.toISOString(), text: now.toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' }) }))));
    download(fileName('.html'), settle(doc, list), 'text/html');
  }

  let saveTimer = 0, saveFailed = false, lastSaved = null, saveHeld = false;
  // editGen counts the changes (every one schedules a save); cleanGen is
  // its value when the notebook matched its named copy (origin)
  let editGen = 0, cleanGen = -1, origin = null;
  function scheduleSave() {
    editGen++;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 600);
  }
  // A saved notebook this page cannot read (one saved by a later version
  // of the page, or damaged) would be lost to the next autosave: it is
  // copied to UNREADABLE_KEY first, which nothing else writes, and the
  // notice offers it as a file.  When that copy cannot be made (storage
  // full, or an earlier unreadable save is kept there), autosave is held
  // until the user chooses to replace the save; a save held brings that
  // notice back when another took its place (Run hides the one of a
  // restore, say).
  const UNREADABLE_KEY = 'notebook.unreadable';
  let unreadable = null;
  const getUnreadable = () => download('unreadable-notebook.json', unreadable, 'application/json');
  function keepUnreadable(text) {
    const prev = P.store.get(UNREADABLE_KEY, null);
    const kept = prev === text || (prev == null && P.store.set(UNREADABLE_KEY, text));
    unreadable = text;
    if (kept)
      showNotice('restored', 'The saved notebook could not be read, so the example was loaded. ' +
                 'A copy of the save is kept in this browser.', ['Download it', getUnreadable]);
    else {
      saveHeld = true;
      heldNotice('The saved notebook could not be read, so the example was loaded. ');
    }
  }
  function heldNotice(prefix) {
    showNotice('held', (prefix || 'Not saved: the saved notebook this page could not read is kept. ') +
               'Changes are not saved until you replace it: download it first to keep it.',
               ['Download it', () => { getUnreadable(); heldNotice(prefix); }],
               ['Replace it', () => { saveHeld = false; saveNow(); }]);
  }
  function write(s) {
    try { localStorage.setItem(SAVE_KEY, s); lastSaved = s; return true; } catch (e) { return false; }
  }
  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (saveHeld) { if (noticeKind !== 'held') heldNotice(); return; }
    nb.modified = new Date().toISOString();
    if (!nb.created) nb.created = nb.modified;
    let s = L.toJson(snapshot(true), NBF);
    let ok = s.length <= SAVE_MAX && write(s);
    if (!ok) ok = write(L.toJson(snapshot(false), NBF));
    if (!ok && !saveFailed) {
      showNotice('save', 'Autosave failed: browser storage is full or blocked. Export the notebook to keep your work.',
                 ['Export .json', () => menuAction('export-json')],
                 ['Save in this browser…', () => extension('saves') && extension('saves').open({ kind: 'notebook', mode: 'save' })]);
    } else if (ok && saveFailed) hideNotice('save');
    saveFailed = !ok;
    // the origin key describes the autosave text: written with it, or
    // another tab's key (it saved last) would name another notebook's
    // copy as this one's (its fp, from when it was linked, keeps a
    // changed notebook dirty after a reload)
    if (ok) writeOrigin();
  }
  addEventListener('pagehide', () => { if (saveTimer) saveNow(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && saveTimer) saveNow(); });
  // two saved notebooks that differ at most in when they were saved
  function sameSave(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    try {
      const x = JSON.parse(a), y = JSON.parse(b);
      if (x.meta) x.meta.modified = null;
      if (y.meta) y.meta.modified = null;
      return JSON.stringify(x) === JSON.stringify(y);
    } catch (e) { return false; }
  }
  addEventListener('storage', e => {
    if (e.key !== SAVE_KEY || !e.newValue || sameSave(e.newValue, lastSaved)) return;
    // (a save held is gone: nothing is kept from it any more)
    if (saveHeld) { saveHeld = false; hideNotice('held'); }
    // Load theirs loads what the other tab saved then, not what storage
    // holds when it is clicked: this tab's autosave may have replaced it
    // since (and the other tab may be gone), so it is saved again.
    const theirs = e.newValue;
    showNotice('storage', 'This notebook was changed in another tab.',
               ['Load theirs', () => { if (restore(theirs, false)) { write(theirs); readOrigin(theirs); } }],
               ['Keep mine', () => saveNow()]);
  });

  // {title, created, cells: [{id?, type, lang?, source, count?, status?, outputs?}]}
  function load(doc, stale) {
    if (kernel) {                       // the cells go, and their stdin boxes
      if (kernel.current && byId(kernel.current)) kernel.stop();
      for (const c of nb.cells) if (c.status === 'queued') kernel.cancel(c.id);
    }
    trash.length = 0;                   // deleted cells belong to the notebook replaced
    hideToast();
    mdIds.clear();
    mdIdsOf.clear();
    for (const v of views.values()) v.li.remove();
    views.clear();
    if (nearby) nearby.disconnect();
    dirty.clear();
    nb.title = doc.title || 'Untitled';
    nb.created = doc.created || null;
    nb.packages = Array.isArray(doc.packages) ? doc.packages.slice() : [];
    nb.cells = [];
    const seen = new Set();
    for (const d of doc.cells) {
      // as the editor has it: a lone \r would be a line break there, not in the overlay
      const c = newCell(d.type === 'markdown' ? 'markdown' : 'code', String(d.source || '').replace(/\r\n?/g, '\n'), d.lang);
      if (d.id && !seen.has(d.id)) c.id = d.id;
      seen.add(c.id);
      c.editing = c.type === 'markdown' && !c.source.trim();
      if (c.type === 'code') {
        c.count = Number.isInteger(d.count) ? d.count : null;
        c.outputs = (d.outputs || []).map(o => Object.assign({}, o));
        c.ranSource = c.count != null ? c.source : null;
        c.ranLang = c.count != null ? c.lang : null;
        c.status = d.status === 'error' || d.status === 'interrupted' ? d.status
          : c.outputs.some(o => !o.callback && (o.k === 'error' || (o.k === 'note' && o.bad))) ? 'error'
          : c.count != null ? 'ok' : 'idle';
        c.stale = !!stale && (c.count != null || c.outputs.length > 0);
      }
      nb.cells.push(c);
    }
    if (!nb.cells.length) nb.cells.push(newCell('code', ''));
    const frag = document.createDocumentFragment();
    for (const c of nb.cells) frag.appendChild(makeView(c));
    cellsEl.appendChild(frag);
    for (const c of nb.cells) updateBalance(c);
    chromeAll();
    $('nb-title').value = nb.title;
    selectedId = null;
    select(nb.cells[0].id);
    resizeAll();
    scheduleSave();
  }

  // the page's own save, which Import's size limits do not apply to
  function restore(text, first) {
    let res;
    try { res = L.fromJson(text, NBF, { limits: false }); } catch (e) { return false; }
    if (!res.cells.length) return false;
    load({ title: res.title, created: res.created, cells: res.cells, packages: res.packages }, true);
    // it is what is saved: writing it again would tell the other tabs it changed
    clearTimeout(saveTimer);
    saveTimer = 0;
    lastSaved = text;
    nb.modified = res.modified;
    // the version its outputs are from, until a kernel says its own (a
    // save made before one started keeps it then)
    if (res.engineVersion && !nb.engineVersion) nb.engineVersion = res.engineVersion;
    if (!restoredNotice('Restored from your last visit. ', res.warnings) && !first) hideNotice('storage');
    offerPackages(res.packages, null);
    return true;
  }
  // after a notebook replaced the cells: its warnings, or that its
  // outputs are stale; whether a notice is shown
  function restoredNotice(prefix, warnings) {
    if (warnings.length) showNotice('restored', prefix + warnings.join(' '));
    else if (nb.cells.some(c => c.stale)) showNotice('restored', prefix + 'Outputs are from an earlier session.', ['Run all', runAll]);
    else { hideNotice('restored'); return false; }
    return true;
  }

  // ---- named copies (sessions.js keeps them in IndexedDB)

  // a save's fingerprint, whenever it was saved
  function fpOf(text) {
    try {
      const x = JSON.parse(text);
      if (x.meta) x.meta.modified = null;
      return SS ? SS.fingerprint(JSON.stringify(x)) : null;
    } catch (e) { return null; }
  }
  function writeOrigin() {
    try {
      if (origin) localStorage.setItem(ORIGIN_KEY, JSON.stringify(origin));
      else localStorage.removeItem(ORIGIN_KEY);
    } catch (e) { /* no storage: forgotten on reload */ }
  }
  // the copy the saved notebook TEXT came from; unchanged since, it is clean
  function readOrigin(text) {
    origin = null;
    let o = null;
    try { o = JSON.parse(localStorage.getItem(ORIGIN_KEY)); } catch (e) { o = null; }
    if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(o.id) ||
        !Number.isInteger(o.rev) || o.rev < 1 || typeof o.name !== 'string' || !o.name || Array.from(o.name).length > 120 ||
        (o.fp != null && typeof o.fp !== 'string')) return;
    origin = { id: o.id, rev: o.rev, name: o.name, fp: o.fp || null };
    if (origin.fp && origin.fp === fpOf(text)) cleanGen = editGen;
  }
  // the notebook is now that copy (saved or opened), or none
  function linked(meta) {
    if (!meta) { origin = null; writeOrigin(); return; }
    origin = { id: meta.id, rev: meta.rev, name: meta.name, fp: null };
    saveNow();
    origin.fp = saveFailed ? null : fpOf(lastSaved);
    writeOrigin();
    cleanGen = editGen;
  }
  // without a copy, the autosave is its only one: changed then
  const isDirty = () => hasContent() && editGen !== cleanGen;
  const isBusy = () => !!(kernel && (kernel.current || kernel.queueLength));

  if (typeof P.provideSaves === 'function') P.provideSaves('notebook', {
    kind: 'notebook', noun: 'notebook', nounPlural: 'notebooks', current: 'the current notebook',
    // (opening only loads cells: it works where the engine cannot run)
    available: () => (SS ? null : 'The saved-sessions code (session-store.js) did not load'),
    defaultName: () => (origin ? origin.name : (nb.title || 'Untitled')),
    origin: () => origin && { id: origin.id, rev: origin.rev, name: origin.name },
    linked,
    renamed(id, name) { if (origin && origin.id === id) { origin.name = name; writeOrigin(); } },
    isDirty, isBusy,
    busyText: () => 'A cell is running; it will be stopped.',
    // level 0: outputs up to 1 MB per cell and the uploads; 1: outputs up
    // to 64 KB per cell; 2: no outputs
    capture(level) {
      nb.modified = new Date().toISOString();
      if (!nb.created) nb.created = nb.modified;
      let text, dropped = null;
      if (level === 0) {
        text = L.toJson(snapshot(true, NB_OUT_MAX), NBF);
        if (text.length > SS.LIMITS.NOTEBOOK_MAX) { text = L.toJson(snapshot(true, SAVE_OUT_MAX), NBF); dropped = 'outputs over 64 KB per cell'; }
      } else if (level === 1) {
        text = L.toJson(snapshot(true, SAVE_OUT_MAX), NBF);
        dropped = 'outputs over 64 KB per cell and the uploaded files';
      } else {
        text = L.toJson(snapshot(false), NBF);
        dropped = 'the outputs and the uploaded files';
      }
      const uploads = level === 0 ? [...P.uploads].map(([name, data]) => ({ name, data })) : [];
      const data = { format: SS.NOTEBOOK_SAVE_FORMAT, version: 1, minReader: 1, notebook: text, uploads };
      const summary = { cells: nb.cells.length, code: nb.cells.filter(c => c.type === 'code').length, files: uploads.length };
      // (a running cell is saved as interrupted, as by the autosave)
      return Promise.resolve({ data, summary, dropped, warnings: [] });
    },
    check(data) {
      const { data: d, warnings } = SS.checkNotebookSave(data);
      const res = L.fromJson(d.notebook, NBF, { limits: false });    // validates and sanitizes; throws
      if (!res.cells.length) throw new Error('it has no cells');
      return { data: { res, uploads: d.uploads }, warnings: warnings.concat(res.warnings) };
    },
    apply(meta, checked) {
      const { res, uploads } = checked.data;
      load({ title: res.title, created: res.created, cells: res.cells, packages: res.packages }, true);
      nb.modified = res.modified;
      if (meta.id) linked(meta);
      else { linked(null); saveNow(); }
      if (uploads.length) P.addUploads(uploads, meta.name);
      restoredNotice('Opened “' + meta.name + '” from this browser. ', checked.warnings);
      offerPackages(res.packages, '“' + meta.name + '”');
      announce('Opened ' + meta.name);
    },
    saved(meta, dropped, quiet) {
      toast((quiet ? 'Saved, also as “' + meta.name + '”' : 'Saved “' + meta.name + '” in this browser') +
            (dropped ? ' without ' + dropped : '') + '.');
    },
    fail(text) { showNotice('saves', text.charAt(0).toUpperCase() + text.slice(1) + (/[.!?]$/.test(text) ? '' : '.')); },
    toast,
    focus: focusSelected,
  });

  // ---- start

  $('nb-title').addEventListener('input', () => { nb.title = $('nb-title').value; scheduleSave(); });
  $('nb-title').addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); const c = selectedCell(); if (c) select(c.id, { focus: 'cell' }); }
  });
  $('nb-info').textContent = P.ARCH || '';

  let saved = null;
  try { saved = localStorage.getItem(SAVE_KEY); } catch (e) { saved = null; }
  if (saved && restore(saved, true)) readOrigin(saved);
  else {
    load(E.example());
    if (saved) keepUnreadable(saved);
    clearTimeout(saveTimer);          // nothing to save until the first change
    saveTimer = 0;
    origin = null;
    writeOrigin();                    // (a key left from another notebook)
  }

  if (unavailable()) lockOut();
  else if (!K) {
    fail('The notebook kernel (nb-kernel.js) did not load. Reload the page.');
  }
  if (!$('panel-notebook').hidden) document.dispatchEvent(new CustomEvent(E.id + ':tab', { detail: { id: 'tab-notebook' } }));
})();
