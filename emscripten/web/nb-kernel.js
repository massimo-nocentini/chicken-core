/* nb-kernel.js - the page's client of the notebook kernel (webnb.scm)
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

/* UMD: a CommonJS module in node (tests), the global ChickenNotebookKernel
 * in the page (after states.js).  No DOM: it only needs a Worker-like
 * object running repl-worker.js.
 *
 *   const k = ChickenNotebookKernel.create({
 *     createWorker,   () => Worker-like (postMessage, terminate, onmessage, onerror)
 *     getModule,      () => Promise<WebAssembly.Module> (optional)
 *     args,           () => the settings' csi arguments (filtered by kernelArgs)
 *     csirc,          () => text for ~/.csirc, or null
 *     files,          () => [{path, data}] written before the kernel starts
 *     sliceMs,        () => time slice in ms (optional)
 *     watchdogMs,     a Stop not answered for this long kills the kernel (3000)
 *     stopOnError,    a cell that does not end "ok" or "reset" cancels the
 *                     queue (true)
 *     schedule,       f => run f soon; acks are batched per call (default
 *                     requestAnimationFrame, else setTimeout 0)
 *     onCell(cellId, ev), onState(state, info), onLog(kind, text) });
 *
 * The kernel is a csi of its own, "csi -n -e (##webnb#kernel)" (see
 * webnb.scm), started lazily, one cell at a time: run() queues, and the
 * next cell is sent only after the kernel reported "done" for the last.
 * run(cellId, source, lang) runs a JavaScript cell when lang is 'js'
 * (in the kernel's worker: webjs.scm), a Scheme one otherwise;
 * runMany(cells) takes {cellId, source, lang} each.
 *
 * Per run(), onCell gets, in this order,
 *   queued {position} -> start {count, name} ->
 *     (stream {name, text} | display {mime, data, id, size} | clear | input {waiting} |
 *      lazy {op, sid, parent, mime, data, size, dot, how})*
 *     -> done {status, count, ms, wallMs, values, error, module, code, reason, message}
 * or queued -> cancelled {reason}; run() resolves with the done or
 * cancelled event and never rejects.
 *
 * Later, what the cell left to run (a Scheme procedure it gave
 * JavaScript, a timer or a promise reaction of a JavaScript cell) is
 * attributed to it: each such callback that runs after the cell's done
 * (or inside another cell's js-await) gives the cell, in this order,
 *   async {op: 'start'} -> (stream | display | clear, with async: true)*
 *     -> async {op: 'done', status, error}
 * where status is ok, error (error as a done's), interrupted, reset or
 * killed (the kernel went away meanwhile).  They never change the
 * cell's status or count, never resolve run() and never cancel the
 * queue.  A display has a size when its data was too large to send
 * (the page shows no more than 4 MB, states.js's DISPLAY_MAX): the
 * number of characters, and data is empty.  done.status is ok, error,
 * incomplete, interrupted or reset (from the kernel), or killed, exited
 * or crashed (the kernel went away).
 *
 * A value of the cell that is a lazy stream is shown as it arrives
 * (webnb.scm): lazy events with op "open" (a stream begins, sid, an
 * element of the stream parent, or the value itself when parent is
 * null), "item" (an element of sid, as a display: mime, data, size;
 * dot when it ends an improper one) and "end" (how: "end", or
 * "stopped" by Stop, after which the cell ends "ok").  A stream still
 * open when the cell is done was ended by an error.
 *
 * onState(state, {queued, current, version, reason, lazy, callback}):
 * off, starting, idle, busy, sleeping, input (the cell reads stdin),
 * paused (a lazy stream waits for lazy()), awaiting (js-await waits for
 * a promise; Stop interrupts it), dead (exited, crashed or killed;
 * the next run() respawns it) or unavailable; lazy is whether a lazy
 * stream is being shown (also lazyShown); callback (also the getter)
 * is whether a callback runs while no cell does: the state is then
 * busy, sleeping or awaiting, and Stop interrupts it, with the watchdog
 * as for a cell.  The cells run() meanwhile wait ("queued") until the
 * attributed call running then ends, which Stop cancels, and no
 * longer: the kernel takes a request before its next call from
 * JavaScript, so callbacks that come faster than they end (a busy
 * setInterval) cannot keep a cell, such as one that clears the
 * interval, from running.  lazy(cmd) pauses the lazy stream
 * (LAZY_PAUSE), or, when paused, gets its next element (LAZY_NEXT) or
 * lets it go on (LAZY_GO).
 *
 * writeFile(path, data) and writeFiles([{path, data}]) write into the
 * running kernel's file system (creating directories), if there is
 * one: files() gives those of the next kernel.
 *
 * onLog(kind, text): stdout and stderr outside any cell (.csirc, whose
 * text displays are logged as stdout, and others as display; the
 * callbacks attributed to no cell: JavaScript functions registered
 * while no cell ran, event listeners, the continuations of a native
 * await after their cell ended), csirc (its result), kernel (restarts
 * and exits) and protocol (anything the kernel sent that makes no
 * sense). */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./states.js'));
  else root.ChickenNotebookKernel = factory(root.ChickenWebStates);
})(typeof self !== 'undefined' ? self : this, function (States) {
  'use strict';

  // the worker's states, and lazy()'s commands
  const { WAITING, SLEEPING, IDLE, PAUSED, AWAITING, LAZY_NEXT, LAZY_GO, LAZY_PAUSE } = States;
  // after input, how long the stdin box waits for the kernel to read again
  const INPUT_HIDE_MS = 250;

  // csi options that make sense for the kernel: an option of the list
  // ARG takes an argument (one that does not look like an option)
  const ARG = new Set(['-R', '-require-extension', '-I', '-include-path', '-K', '-keyword-style',
                       '-D', '-feature', '-no-feature']);
  const FLAG = new Set(['-w', '-no-warnings', '-i', '-case-insensitive', '-r7rs-syntax',
                        '-no-parentheses-synonyms']);

  function kernelArgs(s) {
    const a = String(s == null ? '' : s).split(/\s+/).filter(Boolean);
    const runtime = [], kept = [];
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      if (x.startsWith('-:')) runtime.push(x);
      else if (ARG.has(x)) {
        if (i + 1 < a.length && !a[i + 1].startsWith('-')) kept.push(x, a[++i]);
      } else if (FLAG.has(x)) kept.push(x);
    }
    return [...runtime, ...kept, '-n', '-e', '(##webnb#kernel)'];
  }

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const reasonOf = e => String((e && (e.reason || e.message)) || e || 'unknown error');
  const noErrorResult = {
    text: 'Error: the cell ended without reporting a result',
    kind: [], location: null, form: null, line: null, chain: [],
  };

  function create(opts) {
    const o = Object.assign({ watchdogMs: 3000, stopOnError: true }, opts);
    const schedule = o.schedule ||
      (typeof requestAnimationFrame === 'function' ? f => requestAnimationFrame(() => f())
                                                   : f => setTimeout(f, 0));
    const call = (f, ...a) => { try { if (f) f(...a); } catch (e) { console.error(e); } };
    const onCell = (id, ev) => call(o.onCell, id, ev);
    const log = (kind, text) => call(o.onLog, kind, text);
    const get = (f, dflt) => { if (!f) return dflt; const v = f(); return v === undefined ? dflt : v; };

    let w = null, gen = 0, ready = false, hello = false, info = null;
    let state = 'off', reason = null, lastState = '', lazy = false;
    let queue = [], current = null, execCount = 0;
    // start()'s promise: one per startup, kept across a respawn before hello
    let startP = null, startRes = null, startRej = null;
    function settleStart(err) {
      const f = err ? startRej : startRes;
      startP = startRes = startRej = null;
      if (f) f(err);
    }
    let carry = '', ackBytes = 0, ackPending = false;
    let watchdog = null, disposed = false;
    // the cell of each rid sent to this kernel; the callbacks running
    // ({rid, cellId}, innermost last); a callback runs (a state other
    // than IDLE with no cell)
    let ridCell = new Map(), frames = [], idleBusy = false;
    const callbackRunning = () => !current && (idleBusy || frames.length > 0);

    function emitState() {
      const cb = callbackRunning();
      const key = state + '|' + queue.length + '|' + (current ? current.cellId : '') + '|' + reason + '|' + lazy +
            '|' + cb;
      if (key === lastState) return;
      lastState = key;
      call(o.onState, state, { queued: queue.length, current: current ? current.cellId : null,
                               version: info ? info.version : null, reason, lazy, callback: cb });
    }
    function setState(s, why) { state = s; reason = why || null; emitState(); }

    function post(m) { if (w) w.postMessage(m); }
    function kill() {
      gen++;                            // later messages of this worker are ignored
      if (w) { try { w.terminate(); } catch (e) { /* gone */ } }
      w = null; ready = false; hello = false; carry = ''; ackBytes = 0; lazy = false;
      ridCell = new Map(); frames = []; idleBusy = false;
      disarm();
    }

    // the callbacks still running end so (the kernel went away)
    function closeFrames(status) {
      for (let i = frames.length - 1; i >= 0; i--)
        if (frames[i].cellId != null) onCell(frames[i].cellId, { type: 'async', op: 'done', status, error: null });
      frames = [];
    }

    // ---- terminal events

    function cancelQueue(why) {
      const q = queue;
      queue = [];
      for (const e of q) {
        const ev = { type: 'cancelled', reason: why };
        onCell(e.cellId, ev);
        e.resolve(ev);
      }
      emitState();
    }

    // the current cell ends; FIELDS from the kernel's done or synthesized
    function finish(fields, fromKernel) {
      const cur = current;
      current = null;
      disarm();
      showInput(cur, false);
      const ev = Object.assign({ type: 'done', count: cur.count, ms: null,
                                 wallMs: Math.round(now() - cur.t0), values: null,
                                 error: null, module: null }, fields);
      delete ev.ev; delete ev.rid;
      onCell(cur.cellId, ev);
      cur.resolve(ev);
      if (fromKernel && ev.status !== 'ok' && ev.status !== 'reset' && o.stopOnError)
        cancelQueue('previous cell failed');
      return ev;
    }

    // ---- the worker

    function spawn() {
      kill();
      const g = gen;
      execCount = 0;
      info = null;
      if (!startP) {
        startP = new Promise((res, rej) => { startRes = res; startRej = rej; });
        startP.catch(() => {});         // run() does not need it
      }
      const p = startP;
      setState('starting');
      Promise.resolve()
        .then(() => (o.getModule ? o.getModule() : undefined))
        .then(wasmModule => {
          if (g !== gen || disposed) return;
          const worker = o.createWorker();
          w = worker;
          worker.onmessage = e => { if (g === gen) message(e.data); };
          worker.onerror = e => {
            if (g !== gen) return;
            if (e && e.preventDefault) e.preventDefault();
            const why = reasonOf(e);
            if (ready) gone('crashed', why); else unavailable(why);
          };
          worker.postMessage({ type: 'init', args: kernelArgs(get(o.args, '')),
                               csirc: get(o.csirc, null), files: get(o.files, []),
                               sliceMs: get(o.sliceMs, undefined), wasmModule });
        })
        .catch(e => { if (g === gen) unavailable(reasonOf(e)); });
      return p;
    }

    function unavailable(why) {
      kill();
      setState('unavailable', why);
      cancelQueue('kernel unavailable');
      settleStart({ reason: why });
    }

    // exit or crash (or a worker error after ready)
    function gone(how, detail) {
      const wasHello = hello;
      closeFrames('killed');
      kill();
      const why = how === 'exited' ? 'kernel exited (code ' + detail + ')' : 'kernel crashed: ' + detail;
      if (current) finish(how === 'exited' ? { status: 'exited', code: detail }
                                           : { status: 'crashed', message: String(detail) });
      cancelQueue(how === 'exited' ? 'kernel exited' : 'kernel crashed');
      setState('dead', why);
      log('kernel', why);
      if (!wasHello) settleStart({ reason: why });
    }

    function message(m) {
      if (watchdog) arm();              // any sign of life
      switch (m.type) {
      case 'ready': ready = true; break;
      case 'output':
        ackBytes += m.text.length;
        if (!ackPending) {
          ackPending = true;
          const g = gen;
          schedule(() => {
            ackPending = false;
            if (g === gen && ackBytes) post({ type: 'ack', bytes: ackBytes });
            ackBytes = 0;
          });
        }
        if (m.fd === 3) events(m.text);
        else {
          const name = m.fd === 2 ? 'stderr' : 'stdout', top = frames[frames.length - 1];
          if (top) {
            if (top.cellId != null) onCell(top.cellId, { type: 'stream', name, text: m.text, async: true });
            else log(name, m.text);
          }
          // (before its start: a call from JavaScript the idle kernel ran)
          else if (current && current.started) onCell(current.cellId, { type: 'stream', name, text: m.text });
          else log(name, m.text);
        }
        break;
      case 'state': lazy = !!m.lazy && !!current; workerState(m.state); break;
      case 'exit': gone('exited', m.code); break;
      case 'crash': gone('crashed', m.message); break;
      }
    }

    // A state message reports the end of a slice, and the worker sends
    // one after every slice, also one that ran nothing (input or Stop
    // that reached a kernel at IDLE).  States that come before the
    // current cell's "start" event are those of earlier slices: the
    // kernel has not read the cell's request yet.  (The worker flushes
    // the output of a slice before its state, so "start" comes first.)
    function workerState(st) {
      if (!hello) return;               // startup: stays "starting"
      if (!current) {                   // a callback runs, until IDLE
        if (st === IDLE) {
          idleBusy = false;
          setState('idle');
          pump();
        } else {
          idleBusy = true;
          setState(st === AWAITING ? 'awaiting' : st === SLEEPING ? 'sleeping' : 'busy');
        }
        return;
      }
      if (!current.started) return;
      if (st === IDLE) {                // impossible: done precedes IDLE
        log('protocol', 'the kernel went idle without reporting the end of the cell');
        finish({ status: 'error', error: noErrorResult }, true);
        setState('idle');
        pump();
        return;
      }
      const waiting = st === WAITING;
      current.waiting = waiting;
      // just after input() the box stays up while the kernel may read again
      if (waiting || !current.hideTimer) showInput(current, waiting);
      setState(waiting ? 'input' : st === SLEEPING ? 'sleeping' : st === PAUSED ? 'paused' :
               st === AWAITING ? 'awaiting' : 'busy');
    }

    // the cell's stdin box: CUR.shown is what onCell was last told
    function showInput(cur, on) {
      if (cur.hideTimer) { clearTimeout(cur.hideTimer); cur.hideTimer = null; }
      if (cur.shown === on) return;
      cur.shown = on;
      onCell(cur.cellId, { type: 'input', waiting: on });
    }

    function events(text) {
      const lines = (carry + text).split('\n');
      carry = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch (e) { log('protocol', line); continue; }
        if (ev && typeof ev === 'object') event(ev); else log('protocol', line);
      }
    }

    function display(ev) {
      const d = { type: 'display', mime: String(ev.mime), data: String(ev.data),
                  id: ev.id == null ? null : String(ev.id) };
      if (Number.isInteger(ev.size) && ev.size >= 0) d.size = ev.size;
      return d;
    }

    // a display with no cell to show it in: text as stdout
    function logDisplay(ev) {
      const d = display(ev);
      if (d.mime === 'text/plain' && d.size == null) log('stdout', d.data + '\n');
      else log('display', d.mime + ' output not shown (' + (d.size != null ? d.size : d.data.length) + ' characters)');
    }

    function lazyEvent(ev) {
      const op = ev.ev.slice(5), l = { type: 'lazy', op, sid: ev.sid };
      if (op === 'open') l.parent = ev.parent == null ? null : ev.parent;
      else if (op === 'end') l.how = ev.how === 'stopped' ? 'stopped' : 'end';
      else {
        const d = display(ev);
        l.mime = d.mime;
        l.data = d.data;
        if (d.size != null) l.size = d.size;
        l.dot = ev.dot === true;
      }
      return l;
    }

    function checkRid(ev) {
      if (!current || ev.rid !== current.rid)
        log('protocol', ev.ev + ' for rid ' + ev.rid + ', current ' + (current ? current.rid : 'none'));
    }

    function event(ev) {
      switch (ev.ev) {
      case 'hello':
        if (hello && current) {         // the kernel started over under a cell
          log('protocol', 'hello during a cell');
          finish({ status: 'error', error: noErrorResult }, true);
        }
        hello = true;
        info = { proto: ev.proto, version: ev.version };
        setState('idle');
        settleStart();
        pump();
        break;
      case 'csirc':
        log('csirc', ev.status === 'ok' ? '~/.csirc loaded'
                                        : (ev.error && ev.error.text) || 'Error in ~/.csirc');
        break;
      case 'start':
        checkRid(ev);
        if (current && ev.rid === current.rid) current.started = true;
        break;
      case 'display':
      case 'clear': {
        const top = frames[frames.length - 1];
        if (top && ev.rid === top.rid) {          // a callback's
          if (top.cellId != null)
            onCell(top.cellId, ev.ev === 'clear' ? { type: 'clear', async: true } : Object.assign(display(ev), { async: true }));
          else if (ev.ev !== 'clear') logDisplay(ev);
        } else if (current) {
          if (ev.rid !== current.rid) checkRid(ev);
          onCell(current.cellId, ev.ev === 'clear' ? { type: 'clear' } : display(ev));
        } else if (ev.rid == null) {    // .csirc: no cell to show it in
          if (ev.ev !== 'clear') logDisplay(ev);
        } else log('protocol', ev.ev + ' outside a cell' + (ev.mime ? ' (' + ev.mime + ')' : ''));
        break;
      }
      case 'async-start': {
        const cellId = ridCell.has(ev.rid) ? ridCell.get(ev.rid) : null;
        frames.push({ rid: ev.rid, cellId });
        if (cellId === null) log('protocol', 'async-start for unknown rid ' + ev.rid);
        else onCell(cellId, { type: 'async', op: 'start' });
        emitState();
        break;
      }
      case 'async-done': {
        if (!frames.some(f => f.rid === ev.rid)) { log('protocol', 'async-done for rid ' + ev.rid + ' without its start'); break; }
        let f;
        while ((f = frames.pop()).rid !== ev.rid) log('protocol', 'async-done for rid ' + ev.rid + ' inside rid ' + f.rid);
        const status = String(ev.status), error = ev.error || null;
        if (f.cellId !== null) onCell(f.cellId, { type: 'async', op: 'done', status, error });
        else if (status === 'error' && error) log('stderr', String(error.text) + '\n');
        emitState();
        pump();
        break;
      }
      case 'lazy-open':
      case 'lazy-item':
      case 'lazy-end':
        if (!current) { log('protocol', ev.ev + ' outside a cell'); break; }
        if (ev.rid !== current.rid) checkRid(ev);
        onCell(current.cellId, lazyEvent(ev));
        break;
      case 'done':
        if (!current) { log('protocol', 'done for rid ' + ev.rid + ' without a current cell'); break; }
        lazy = false;
        checkRidDone(ev);
        finish(ev, true);
        setState('idle');
        pump();
        break;
      case 'pong': break;
      case 'bad-request':
        log('protocol', 'bad request: ' + ev.text);
        if (current && !current.started) {      // the cell never starts
          finish({ status: 'error', error: noErrorResult }, true);
          setState('idle');
          pump();
        }
        break;
      default: log('protocol', JSON.stringify(ev));
      }
    }
    function checkRidDone(ev) { if (ev.rid !== current.rid) checkRid(ev); }

    // (held while an attributed callback runs, so that Stop can cancel
    // the queue, until its async-done: the kernel then takes the
    // request before its next call from JavaScript)
    function pump() {
      if (!hello || current || !queue.length || disposed || frames.length) return;
      const q = queue.shift();
      const count = ++execCount, rid = count, name = 'In[' + count + ']';
      current = { cellId: q.cellId, rid, count, resolve: q.resolve, t0: now(), waiting: false,
                  shown: false, hideTimer: null, started: false };
      ridCell.set(rid, q.cellId);
      const src = typeof q.source.toWellFormed === 'function' ? q.source.toWellFormed() : q.source;
      post({ type: 'request', text: (q.lang === 'js' ? 'js ' : 'run ') + rid + ' ' + name + '\n' + src });
      onCell(q.cellId, { type: 'start', count, name });
      setState('busy');
    }

    function spawnIfNeeded() {
      if (state === 'dead') log('kernel', 'kernel restarted');
      if (state === 'off' || state === 'unavailable' || state === 'dead') return spawn();
      return startP || Promise.resolve();
    }

    // ---- the Stop watchdog

    // Armed by stop() and again by every message: it fires when the
    // worker sent nothing for watchdogMs, whatever the last state it
    // reported (a cell's, or a callback's).  A kernel that sleeps reports every 50 ms at least, one
    // that waits for input answers the interrupt at once, but the slice
    // that wakes up or gets the input may run into a long primitive
    // without reporting anything.
    function disarm() { if (watchdog) { clearTimeout(watchdog); watchdog = null; } }
    function arm() {
      disarm();
      watchdog = setTimeout(() => {
        watchdog = null;
        if (!current && !callbackRunning()) return;
        const why = 'kernel did not respond to Stop and was restarted';
        closeFrames('killed');
        kill();
        if (current) finish({ status: 'killed', reason: 'unresponsive' });
        cancelQueue('stopped');
        log('kernel', why);
        spawn();
      }, o.watchdogMs);
    }

    // ---- the API

    const api = {
      start() {
        if (disposed) return Promise.reject({ reason: 'disposed' });
        if (hello) return Promise.resolve();
        if (state === 'starting' && startP) return startP;
        return spawnIfNeeded();
      },
      run(cellId, source, lang) {
        return new Promise(resolve => {
          if (disposed) {
            const ev = { type: 'cancelled', reason: 'disposed' };
            onCell(cellId, ev);
            resolve(ev);
            return;
          }
          queue.push({ cellId, source: String(source), lang: lang === 'js' ? 'js' : 'scheme', resolve });
          onCell(cellId, { type: 'queued', position: queue.length });
          spawnIfNeeded();
          emitState();
          pump();
        });
      },
      runMany(cells) { return Promise.all(cells.map(c => api.run(c.cellId, c.source, c.lang))); },
      cancel(cellId) {
        const keep = [];
        for (const e of queue) {
          if (e.cellId === cellId) {
            const ev = { type: 'cancelled', reason: 'removed' };
            onCell(e.cellId, ev);
            e.resolve(ev);
          } else keep.push(e);
        }
        queue = keep;
        emitState();
      },
      stop() {
        if ((current || callbackRunning()) && w) {
          post({ type: 'interrupt' });
          arm();
        }
        cancelQueue('stopped');
      },
      // While the kernel reads, and just after (more input may follow
      // before it reads again).  The cell is busy until the kernel says
      // otherwise, which may be never: the slice that gets the input may
      // run into a long primitive.  The stdin box goes unless the kernel
      // waits again soon.
      input(text, eof = false) {
        const cur = current;
        if (!cur || !(cur.waiting || cur.shown)) return;
        post({ type: 'input', text: String(text), eof: !!eof });
        if (!cur.waiting) return;
        cur.waiting = false;
        setState('busy');
        if (!cur.hideTimer && cur.shown)
          cur.hideTimer = setTimeout(() => { cur.hideTimer = null; if (current === cur && !cur.waiting) showInput(cur, false); },
                                     INPUT_HIDE_MS);
      },
      // the lazy stream being shown, if any: LAZY_PAUSE, LAZY_NEXT, LAZY_GO
      lazy(cmd) {
        // (also before a state said that one is: a command no stream
        // takes is dropped when the cell is done)
        if (!current || !w || ![LAZY_NEXT, LAZY_GO, LAZY_PAUSE].includes(cmd)) return;
        post({ type: 'lazy', cmd });
        if (state === 'paused' && cmd !== LAZY_PAUSE) setState('busy');
      },
      restart() {
        if (disposed) return Promise.reject({ reason: 'disposed' });
        const was = state;
        closeFrames('killed');
        kill();
        if (current) finish({ status: 'killed', reason: 'restart' });
        cancelQueue('restart');
        if (was !== 'off' && was !== 'unavailable') log('kernel', 'kernel restarted');
        return spawn();
      },
      // (the worker queues it until it is ready)
      writeFile(path, data) { post({ type: 'writeFile', id: 0, path, data }); },
      // several at once, such as the files of a package under /packages
      writeFiles(files) { post({ type: 'writeFiles', id: 0, files }); },
      dispose() {
        if (disposed) return;
        disposed = true;
        closeFrames('killed');
        kill();
        if (current) finish({ status: 'killed', reason: 'disposed' });
        cancelQueue('disposed');
        settleStart({ reason: 'disposed' });
        setState('off');
      },
      get state() { return state; },
      get current() { return current ? current.cellId : null; },
      get queueLength() { return queue.length; },
      get execCount() { return execCount; },
      get info() { return info; },
      get lazyShown() { return lazy; },
      get callback() { return callbackRunning(); },
    };
    return api;
  }

  return { create, kernelArgs, LAZY_NEXT, LAZY_GO, LAZY_PAUSE };
});
