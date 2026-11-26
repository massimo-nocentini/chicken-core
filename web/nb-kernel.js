/* nb-kernel.js - the page's client of the notebook kernel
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

/* UMD: a CommonJS module in node (tests), WasmWeb.NotebookKernel in the
 * page (after states.js), also as the global ChickenNotebookKernel, its
 * old name.  No DOM: it only needs a Worker-like object running
 * repl-worker.js.
 *
 *   const k = WasmWeb.NotebookKernel.create({
 *     createWorker,   () => Worker-like (postMessage, terminate, onmessage, onerror,
 *                     onmessageerror)
 *     getModule,      () => Promise<WebAssembly.Module> (optional)
 *     init,           () => the engine's fields of the worker's init
 *                     message (engine-page.js's kernel.initFields)
 *     files,          () => [{path, data}] written before the kernel starts
 *     sliceMs,        () => time slice in ms (optional)
 *     languages,      the languages of the cells (plugin.languages, or
 *                     their ids): a cell keeps its lang when it is one
 *                     of them, else it has the first (none without
 *                     them)
 *     encodeRequest,  req => the text of the worker's request message
 *                     for req, {op: 'run', rid, name, code, lang} (the
 *                     default: req as JSON)
 *     benignStatuses, the statuses a cell ends with and the queue goes
 *                     on (['ok', 'reset'])
 *     stopOnError,    a cell that ends with another status cancels the
 *                     queue (true)
 *     startupEvent,   {EV: {ok, errorText, logKind}}: the kernel's events
 *                     EV that report how the engine's startup went (its
 *                     init file, say), with a status, ok or not, and
 *                     the error; each is logged as logKind, with the
 *                     text ok, or the error's (errorText without one)
 *                     (none)
 *     doneExtras,     fields => the engine's own fields of a done, from
 *                     those of the kernel's (none)
 *     watchdogMs,     what a Stop is for must end within this long, or the
 *                     kernel is killed (3000)
 *     watchdogCapMs,  output extends that, up to this long after the
 *                     Stop (10000)
 *     schedule,       f => run f soon; acks are batched per call (default
 *                     the next animation frame while the page is
 *                     visible, or 250 ms should none come, else
 *                     setTimeout 0)
 *     onCell(cellId, ev), onState(state, info), onLog(kind, text) });
 *
 * The kernel is an instance of the engine of its own (engine-page.js
 * says how it starts; init gives the arguments), started lazily, one
 * cell at a time: run() queues, and the next cell is sent only after
 * the kernel reported "done" for the last.
 * run(cellId, source, lang) runs a cell in the language lang (see
 * languages); runMany(cells) takes {cellId, source, lang} each.
 *
 * Per run(), onCell gets, in this order,
 *   queued {position} -> start {count, name} ->
 *     (stream {name, text} | display {mime, data, id, size} | clear | input {waiting} |
 *      lazy {op, sid, parent, mime, data, size, dot, how})*
 *     -> done {status, count, ms, wallMs, values, error, (doneExtras'), code, reason, message}
 * or queued -> cancelled {reason}; run() resolves with the done or
 * cancelled event and never rejects.
 *
 * Later, what the cell left to run (the engine's callbacks: a timer,
 * say; engine-page.js says which) is attributed to it: each such
 * callback that runs after the cell's done (or while another cell
 * waits for a promise) gives the cell, in this order,
 *   async {op: 'start'} -> (stream | display | clear, with async: true)*
 *     -> async {op: 'done', status, error}
 * where status is ok, error (error as a done's), interrupted, another
 * of the engine's, or killed (the kernel went away meanwhile).  They
 * never change the cell's status or count, never resolve run() and
 * never cancel the queue.  A display has a size when its data was too
 * large to send (the page shows no more than 4 MB, states.js's
 * DISPLAY_MAX): the number of characters, and data is empty.
 * done.status is ok, error, incomplete, interrupted or another of the
 * engine's (from the kernel), or killed (reason: unresponsive, restart
 * or disposed), exited (code) or crashed (message), when the kernel
 * went away; its other fields are those above, of the types above
 * (doneExtras gives the engine's own), whatever else the kernel's done
 * has.
 *
 * Every event is untrusted (a cell can write them too): one that is no
 * object with a string "ev" is logged, and events are routed strictly
 * by rid.  A display or clear event reaches the current cell only when
 * the rid is its own and its start came, or the cell of the innermost
 * attributed call running (below) when the rid is that call's; a
 * display of a null rid or of rid 0 (the startup's) is logged, and any
 * other is a protocol error.  Output of the worker on a descriptor
 * other than 1, 2 (stdout, stderr) and 3 (the events) is dropped.  A
 * lazy event reaches only the current cell, when the rid is its own
 * and its start came, and is a protocol error otherwise
 * (a callback's too).  A done of another rid than the current cell's
 * is logged and ignored: it does not end the cell.  What the client
 * logs of an event is clipped to 200 characters.
 *
 * A value of the cell that is a lazy stream (when the engine has them)
 * is shown as it arrives: lazy events with op "open" (a stream begins,
 * sid, an element of the stream parent, or the value itself when
 * parent is null), "item" (an element of sid, as a display: mime,
 * data, size; dot when it ends an improper one) and "end" (how: "end",
 * or "stopped" by Stop, after which the cell ends "ok").  A stream still
 * open when the cell is done was ended by an error.
 *
 * onState(state, {queued, current, version, reason, lazy, callback}):
 * off, starting, idle, busy, sleeping, input (the cell reads stdin),
 * paused (a lazy stream waits for lazy()), awaiting (the cell waits for
 * a promise; Stop interrupts it), dead (exited, crashed or killed;
 * the next run() respawns it) or unavailable (the kernel could not
 * start: no module, or the worker failed or crashed before it was
 * ready; a cell in flight ends crashed); lazy is whether a lazy
 * stream is being shown (also lazyShown); callback (also the getter)
 * is whether a callback runs while no cell does: the state is then
 * busy, sleeping or awaiting, and Stop interrupts it, with the watchdog
 * as for a cell.  The cells run() meanwhile wait ("queued") until the
 * attributed call running then ends, which Stop cancels, and no
 * longer: the kernel takes a request before its next callback, so
 * callbacks that come faster than they end (a busy setInterval) cannot
 * keep a cell, such as one that clears the interval, from running.
 * lazy(cmd) pauses the lazy stream (LAZY_PAUSE), or, when paused, gets
 * its next element (LAZY_NEXT) or lets it go on (LAZY_GO).
 *
 * Stop posts the worker's interrupt and arms a hard deadline: what it
 * is for (the cell, or the callback) must end within watchdogMs.  The
 * worker's state messages do not extend it (a kernel that catches the
 * interrupt goes on slicing, and reports each slice); output does, by
 * watchdogMs each time, up to watchdogCapMs after the Stop, so that
 * what the cell does on its way out can print.  A second Stop does not
 * extend it.  Then the worker is terminated, the cell ends killed
 * (reason: unresponsive), the callbacks running get async done killed,
 * and a fresh kernel is started.
 *
 * Output is credit based (repl-worker.js): the client acks what it
 * receives once per schedule() call; the acks of a kernel that was
 * killed meanwhile are dropped, and the next kernel's are its own.
 * The worker's messages are handled in the order they came, and its
 * error after those that came before it.
 *
 * writeFile(path, data) and writeFiles([{path, data}]) write into the
 * running kernel's file system (creating directories), if there is
 * one: files() gives those of the next kernel.
 *
 * onLog(kind, text): stdout and stderr outside any cell (the engine's
 * startup, whose text displays are logged as stdout, and others as
 * display; the callbacks attributed to no cell), a startup event's
 * logKind (how the startup went), kernel (restarts and exits) and
 * protocol (anything the kernel sent that makes no sense). */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./states.js'));
  else {
    const W = root.WasmWeb || (root.WasmWeb = {});
    W.NotebookKernel = root.ChickenNotebookKernel = factory(W.States);
  }
})(typeof self !== 'undefined' ? self : this, function (States) {
  'use strict';

  // the worker's states, and lazy()'s commands
  const { WAITING, SLEEPING, IDLE, PAUSED, AWAITING, LAZY_NEXT, LAZY_GO, LAZY_PAUSE } = States;
  // after input, how long the stdin box waits for the kernel to read again
  const INPUT_HIDE_MS = 250;

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const reasonOf = e => String((e && (e.reason || e.message)) || e || 'unknown error');
  // (a fresh one each time: the page may change what it gets)
  const noErrorResult = () => ({
    text: 'Error: the cell ended without reporting a result',
    kind: [], location: null, form: null, line: null, chain: [],
  });
  const isCount = n => Number.isInteger(n) && n >= 0;
  const clip = (s, n) => (s.length > n ? s.slice(0, n) + '...' : s);
  const own = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
  // a cell's request, without the engine's encodeRequest
  const jsonRequest = req => JSON.stringify(req);
  // the statuses a cell ends with and the queue goes on, without the
  // engine's benignStatuses
  const BENIGN = ['ok', 'reset'];

  // Run f soon: at the next animation frame while the page is visible
  // (also when it goes hidden before that frame), else at once
  function defaultSchedule(f) {
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (hidden || typeof requestAnimationFrame !== 'function') { setTimeout(f, 0); return; }
    let done = false;
    const once = () => { if (!done) { done = true; f(); } };
    requestAnimationFrame(once);
    setTimeout(once, 250);
  }

  function create(opts) {
    const o = Object.assign({ watchdogMs: 3000, watchdogCapMs: 10000, stopOnError: true }, opts);
    const schedule = o.schedule || defaultSchedule;
    const call = (f, ...a) => { try { if (f) f(...a); } catch (e) { console.error(e); } };
    const onCell = (id, ev) => call(o.onCell, id, ev);
    const log = (kind, text) => call(o.onLog, kind, text);
    const get = (f, dflt) => { if (!f) return dflt; const v = f(); return v === undefined ? dflt : v; };
    // the engine's: the ids of the languages, requests, statuses and
    // startup events
    const langs = (o.languages || []).map(l => (l && typeof l === 'object' ? l.id : l));
    const encodeRequest = o.encodeRequest || jsonRequest;
    const benign = new Set(o.benignStatuses || BENIGN);
    const startup = o.startupEvent || {};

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
    // the worker's messages in order, each run once the one before is done
    let tasks = [], running = false;
    // the Stop watchdog: when the Stop was, the deadline, and the cell
    // it was for (null: a callback, then stopDepth is the number of
    // callbacks running at the Stop)
    let watchdog = null, stopAt = 0, deadline = 0, stopFor = null, stopDepth = 0;
    let disposed = false;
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
      w = null; ready = false; hello = false; carry = ''; ackBytes = 0; ackPending = false; lazy = false;
      tasks = [];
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
    // (only those of a done are taken, of their types)
    function finish(fields, fromKernel) {
      const cur = current;
      current = null;
      disarm();
      showInput(cur, false);
      const ev = { type: 'done', status: String(fields.status), count: cur.count, ms: null,
                   wallMs: Math.round(now() - cur.t0), values: null, error: null };
      // (the kernel's time of the cell, in ms: whole, or not)
      if (typeof fields.ms === 'number' && isFinite(fields.ms) && fields.ms >= 0) ev.ms = fields.ms;
      if (Array.isArray(fields.values)) ev.values = fields.values.map(String);
      if (fields.error && typeof fields.error === 'object') ev.error = fields.error;
      // (the engine's own fields come after these, which they never replace)
      if (o.doneExtras) {
        const extra = o.doneExtras(fields) || {};
        for (const k of Object.keys(extra)) if (!own(ev, k)) ev[k] = extra[k];
      }
      for (const k of ['code', 'reason', 'message']) if (fields[k] !== undefined) ev[k] = fields[k];
      onCell(cur.cellId, ev);
      cur.resolve(ev);
      if (fromKernel && !benign.has(ev.status) && o.stopOnError)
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
          worker.onmessage = e => { if (g === gen) receive(e.data, g); };
          worker.onerror = e => {
            if (g !== gen) return;
            if (e && e.preventDefault) e.preventDefault();
            const why = reasonOf(e);
            order(g, () => { if (ready) gone('crashed', why); else unavailable(why); });
          };
          worker.onmessageerror = () => { if (g === gen) log('protocol', 'a message of the worker could not be decoded'); };
          worker.postMessage(Object.assign({}, get(o.init, null), {
            type: 'init', files: get(o.files, []), sliceMs: get(o.sliceMs, undefined), wasmModule,
          }));
        })
        .catch(e => { if (g === gen) unavailable(reasonOf(e)); });
      return p;
    }

    // (also a cell in flight ends, and the callbacks running, as in gone)
    function unavailable(why) {
      closeFrames('killed');
      kill();
      if (current) finish({ status: 'crashed', message: why });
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

    // A message of the worker: its output is acked and extends the
    // watchdog at once, and everything is then handled in order
    function receive(m, g) {
      if (!m || typeof m !== 'object') return;
      if (m.type === 'output') {
        ack(String(m.text || '').length, g);
        if (watchdog) extend();
      }
      order(g, () => message(m));
    }

    function ack(n, g) {
      ackBytes += n;
      if (ackPending) return;
      ackPending = true;
      schedule(() => {
        if (g !== gen) return;          // (kill() forgot them)
        ackPending = false;
        if (ackBytes) post({ type: 'ack', bytes: ackBytes });
        ackBytes = 0;
      });
    }

    // Run f after the tasks before it, of the worker of generation g
    // (a page's callback may make the worker report while one runs)
    function order(g, f) {
      tasks.push(() => { if (g === gen) f(); });
      if (running) return;
      running = true;
      while (tasks.length) {
        const t = tasks.shift();
        try { t(); } catch (e) { console.error(e); }
      }
      running = false;
    }

    function message(m) {
      switch (m.type) {
      case 'ready': ready = true; break;
      case 'output':
        if (m.fd === 3) events(m.text);
        // (an engine may write elsewhere, its prompt say, which is no
        // output of a cell's)
        else if (m.fd === 1 || m.fd === 2) {
          const name = m.fd === 2 ? 'stderr' : 'stdout', top = frames[frames.length - 1];
          if (top) {
            if (top.cellId != null) onCell(top.cellId, { type: 'stream', name, text: m.text, async: true });
            else log(name, m.text);
          }
          // (before its start: a callback the idle kernel ran)
          else if (current && current.started) onCell(current.cellId, { type: 'stream', name, text: m.text });
          else log(name, m.text);
        }
        break;
      case 'state': lazy = !!m.lazy && !!current; workerState(m.state); break;
      case 'exit': gone('exited', m.code); break;
      // (before ready: the kernel could not start, as for a worker error)
      case 'crash': if (ready) gone('crashed', m.message); else unavailable(String(m.message)); break;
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
          disarmIfIdle();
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
        finish({ status: 'error', error: noErrorResult() }, true);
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

    // (an event is an object, not an array, with a string "ev")
    function events(text) {
      const lines = (carry + text).split('\n');
      carry = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch (e) { log('protocol', 'not JSON: ' + clip(line, 200)); continue; }
        if (ev && typeof ev === 'object' && !Array.isArray(ev) && typeof ev.ev === 'string') event(ev);
        else log('protocol', 'not an event: ' + clip(line, 200));
      }
    }

    function display(ev) {
      const d = { type: 'display', mime: String(ev.mime), data: ev.data == null ? '' : String(ev.data),
                  id: ev.id == null ? null : String(ev.id) };
      if (isCount(ev.size)) d.size = ev.size;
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

    const ridText = ev => clip(String(ev.rid), 40) + ', current ' + (current ? current.rid : 'none');
    function checkRid(ev) {
      if (!current || ev.rid !== current.rid) log('protocol', ev.ev + ' for rid ' + ridText(ev));
    }
    // whether EV is the current cell's, which started
    const ofCurrent = ev => !!current && ev.rid === current.rid && current.started;

    function event(ev) {
      switch (ev.ev) {
      case 'hello':
        if (hello && current) {         // the kernel started over under a cell
          log('protocol', 'hello during a cell');
          finish({ status: 'error', error: noErrorResult() }, true);
        }
        hello = true;
        info = { proto: ev.proto, version: ev.version, arch: ev.arch == null ? null : clip(String(ev.arch), 40) };
        setState('idle');
        settleStart();
        pump();
        break;
      case 'start':
        checkRid(ev);
        if (current && ev.rid === current.rid) {
          current.started = true;
          // (the kernel took the request: a callback a Stop was for ended)
          if (stopFor !== current) disarm();
        }
        break;
      case 'display':
      case 'clear': {
        const top = frames[frames.length - 1];
        if (top && ev.rid === top.rid) {          // a callback's
          if (top.cellId != null)
            onCell(top.cellId, ev.ev === 'clear' ? { type: 'clear', async: true } : Object.assign(display(ev), { async: true }));
          else if (ev.ev !== 'clear') logDisplay(ev);
        } else if (ofCurrent(ev)) {
          onCell(current.cellId, ev.ev === 'clear' ? { type: 'clear' } : display(ev));
        } else if (ev.rid == null || ev.rid === 0) {    // the startup's: no cell to show it in
          if (ev.ev !== 'clear') logDisplay(ev);
        } else if (!current) {
          log('protocol', ev.ev + ' outside a cell' + (ev.mime != null ? ' (' + clip(String(ev.mime), 100) + ')' : ''));
        } else log('protocol', ev.ev + ' for rid ' + ridText(ev) + (current.started ? '' : ' (not started)'));
        break;
      }
      case 'async-start': {
        const cellId = ridCell.has(ev.rid) ? ridCell.get(ev.rid) : null;
        frames.push({ rid: ev.rid, cellId });
        if (cellId === null) log('protocol', 'async-start for unknown rid ' + clip(String(ev.rid), 40));
        else onCell(cellId, { type: 'async', op: 'start' });
        emitState();
        break;
      }
      case 'async-done': {
        const rid = clip(String(ev.rid), 40);
        if (!frames.some(f => f.rid === ev.rid)) { log('protocol', 'async-done for rid ' + rid + ' without its start'); break; }
        let f;
        while ((f = frames.pop()).rid !== ev.rid) log('protocol', 'async-done for rid ' + rid + ' inside rid ' + clip(String(f.rid), 40));
        const status = String(ev.status), error = ev.error && typeof ev.error === 'object' ? ev.error : null;
        if (f.cellId !== null) onCell(f.cellId, { type: 'async', op: 'done', status, error });
        else if (status === 'error' && error) log('stderr', String(error.text || 'Error') + '\n');
        disarmIfEnded();
        emitState();
        pump();
        break;
      }
      case 'lazy-open':
      case 'lazy-item':
      case 'lazy-end':
        if (!current) { log('protocol', ev.ev + ' outside a cell'); break; }
        if (!ofCurrent(ev)) { log('protocol', ev.ev + ' for rid ' + ridText(ev)); break; }
        onCell(current.cellId, lazyEvent(ev));
        break;
      case 'done':
        if (!current) { log('protocol', 'done for rid ' + clip(String(ev.rid), 40) + ' without a current cell'); break; }
        // A done of another rid (one a cell forged, or a stale one)
        // must not end the cell in flight with someone else's result
        if (ev.rid !== current.rid) { log('protocol', 'done for rid ' + ridText(ev)); break; }
        lazy = false;
        finish(ev, true);
        setState('idle');
        pump();
        break;
      case 'pong': break;
      case 'bad-request':
        log('protocol', 'bad request: ' + clip(String(ev.text), 200));
        if (current && !current.started) {      // the cell never starts
          finish({ status: 'error', error: noErrorResult() }, true);
          setState('idle');
          pump();
        }
        break;
      default: if (!startupEvent(ev)) log('protocol', clip(JSON.stringify(ev), 200));
      }
    }

    // an event of the engine's startup (startupEvent): how it went
    function startupEvent(ev) {
      const s = own(startup, ev.ev) ? startup[ev.ev] : null;
      if (!s) return false;
      log(s.logKind, ev.status === 'ok' ? s.ok : (ev.error && ev.error.text) || s.errorText);
      return true;
    }

    // (held while an attributed callback runs, so that Stop can cancel
    // the queue, until its async-done: the kernel then takes the
    // request before its next callback)
    function pump() {
      if (!hello || current || !queue.length || disposed || frames.length) return;
      const q = queue.shift();
      const count = ++execCount, rid = count, name = 'In[' + count + ']';
      current = { cellId: q.cellId, rid, count, resolve: q.resolve, t0: now(), waiting: false,
                  shown: false, hideTimer: null, started: false };
      ridCell.set(rid, q.cellId);
      const code = typeof q.source.toWellFormed === 'function' ? q.source.toWellFormed() : q.source;
      post({ type: 'request', text: encodeRequest({ op: 'run', rid, name, code, lang: q.lang }) });
      onCell(q.cellId, { type: 'start', count, name });
      setState('busy');
    }

    function spawnIfNeeded() {
      if (state === 'dead') log('kernel', 'kernel restarted');
      if (state === 'off' || state === 'unavailable' || state === 'dead') return spawn();
      return startP || Promise.resolve();
    }

    // ---- the Stop watchdog

    // Armed by stop(): the current cell, or the callback running, must
    // end by the deadline, whatever the states the worker reports
    // meanwhile (a kernel that catches the interrupt goes on slicing;
    // the slice that wakes up from a sleep or gets the input may run
    // into a long primitive and report nothing).  Only output extends
    // it, up to watchdogCapMs after the Stop.  The cell ends (finish),
    // the callback with its async-done (the kernel may go straight on
    // to the next callback), with the IDLE that follows it (one
    // attributed to nothing has no async-done), or with the start of a
    // cell, which the kernel reads only once the callback ended.
    function disarm() { if (watchdog) { clearTimeout(watchdog); watchdog = null; } }
    function arm() {
      stopFor = current;
      if (watchdog) return;             // a second Stop does not extend it
      stopDepth = frames.length;
      stopAt = now();
      deadline = stopAt + o.watchdogMs;
      wait();
    }
    function extend() { deadline = Math.min(Math.max(deadline, now() + o.watchdogMs), stopAt + o.watchdogCapMs); }
    function wait() {
      watchdog = setTimeout(() => {
        watchdog = null;
        if (!current && !callbackRunning()) return;
        if (now() < deadline) wait(); else expire();
      }, Math.max(1, Math.ceil(deadline - now())));
    }
    // a callback that ended disarms the watchdog that no cell needs
    function disarmIfIdle() { if (!current && !callbackRunning()) disarm(); }
    // as does the end of the attributed call running at the Stop
    function disarmIfEnded() { if (!current && !stopFor && frames.length < stopDepth) disarm(); }
    function expire() {
      const why = 'kernel did not respond to Stop and was restarted';
      disarm();
      closeFrames('killed');
      kill();
      if (current) finish({ status: 'killed', reason: 'unresponsive' });
      cancelQueue('stopped');
      log('kernel', why);
      spawn();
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
          queue.push({ cellId, source: String(source), lang: langs.includes(lang) ? lang : langs[0], resolve });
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

  return { create, LAZY_NEXT, LAZY_GO, LAZY_PAUSE };
});
