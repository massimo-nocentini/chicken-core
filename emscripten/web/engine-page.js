/* engine-page.js - CHICKEN, the engine of the page (index.html)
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

/* UMD: a CommonJS module in node (tests), the global ChickenEnginePage
 * in the page (after states.js, lang-scheme.js and lang-js.js, before
 * repl.js), which also gives it to WasmWeb.register.  It is what the
 * console (repl.js) and the notebook (notebook.js, and nb-kernel.js
 * through it) know of the engine: csi, its prompt, its arguments and
 * .csirc, the names and texts of the page that are CHICKEN's, and the
 * languages of the cells; repl.js passes it on as WasmWeb.page.engine.
 * No DOM, no state.
 *
 *   id 'chicken'                  the page's events are ID:tab and
 *                                   ID:settings
 *   storagePrefix 'chicken-repl.' that of the page's localStorage keys
 *   metaPrefix 'chicken-'         that of its meta tags (PREFIXbuild,
 *                                   PREFIXwasm-builds, ...)
 *   brand                         name (of the kernel's version),
 *                                   placeholder (of the console's input
 *                                   line), hints (under it: [key] is a
 *                                   key, `text` code), notebookTitle (of
 *                                   an exported notebook without one),
 *                                   exportFooter(version) (what made it),
 *                                   engineNoun 'csi' (the interpreter in
 *                                   the console's texts, as it is at the
 *                                   start of a sentence too) and
 *                                   initFileName '.csirc' (its init file
 *                                   there)
 *   ids                           consoleTab, consolePanel: the ids of
 *                                   the console's tab and panel, which
 *                                   the build rule writes for
 *                                   index.html's @CONSOLE_TAB_ID@ and
 *                                   @CONSOLE_PANEL_ID@
 *   workerScript, wasmName        the interpreter's worker and module
 *                                   (beside the page, or in the
 *                                   directory of the build chosen)
 *   settings [{id, input, def, other, version?, upgrade?}]
 *                                 the engine's settings: the key in the
 *                                   page's settings and storage, the
 *                                   input of the Settings dialog, the
 *                                   default, the setting with another
 *                                   value in a sentence ('another
 *                                   .csirc': a console session saved
 *                                   with other settings says so); a
 *                                   setting whose syntax changed has
 *                                   its version (1 at first), and
 *                                   upgrade(value, from) rewrites a
 *                                   value stored by version from
 *   console                       promptEnd (csi's prompt ending the
 *                                   output), promptSplit (its prompts as
 *                                   the one group of a split, which are
 *                                   dimmed), detectPrompt(m, tail) ->
 *                                   {up, text} or null (whether the state
 *                                   message m says csi waits at the
 *                                   prompt the output tail ends with):
 *                                   an engine without them has no
 *                                   prompt in its output, for repl.js;
 *                                   argsFor(settings) -> [arg] (the
 *                                   Arguments setting split as a shell
 *                                   would, quotes but no escapes) and
 *                                   initMessage(base, settings) (csi's
 *                                   init message), straightenQuotes(text)
 *                                   (of an input, when the setting asks),
 *                                   formatNote(text) (a note of the page
 *                                   in the console, and each line of a
 *                                   message that stops it: "; text", a
 *                                   comment of csi's), httpHint (what to
 *                                   do on a page from file://: "make
 *                                   wasm-serve"), buildHint(kind, build)
 *                                   (the make command of a build this
 *                                   browser may run, when build lacks
 *                                   feature kind: memory64, exnref or
 *                                   legacy) and uploadHint(name) (how to
 *                                   load an uploaded file: ",l name")
 *   kernel                        the notebook's kernel, a csi of its
 *                                   own, "csi -n -e (##webnb#kernel)"
 *                                   (webnb.scm), with what nb-kernel.js's
 *                                   create takes of the engine:
 *                                   kernelArgv(words) -> [arg] (the
 *                                   settings' csi options the kernel can
 *                                   use, and those making csi the
 *                                   kernel; words a list, or the setting
 *                                   split so), initFields(settings) (the
 *                                   fields of the kernel's init message
 *                                   that are csi's, {args, csirc}: the
 *                                   arguments, and the text of ~/.csirc
 *                                   or null; nb-kernel.js's init),
 *                                   encodeRequest(req) (webnb.scm's text
 *                                   request, "run RID NAME\nCODE", or "js
 *                                   ..." for a JavaScript cell, which
 *                                   runs in the kernel's worker:
 *                                   webjs.scm), benignStatuses ['ok',
 *                                   'reset'] (a cell that called reset
 *                                   ends "reset"), startupEvent (the
 *                                   event csirc, after loading .csirc,
 *                                   before hello: logged as csirc; a
 *                                   display of .csirc's has a null rid)
 *                                   and doneExtras(fields) (module: the
 *                                   module the cell ended in, or null).
 *                                   The callbacks a cell leaves to run
 *                                   are the Scheme procedures it gave
 *                                   JavaScript, and the timers and
 *                                   promise reactions of a JavaScript
 *                                   cell; those of no cell are the
 *                                   JavaScript functions registered
 *                                   while no cell ran, event listeners
 *                                   and the continuations of a native
 *                                   await after their cell ended
 *   languages [LangScheme, LangJs]
 *                                 the languages of the code cells, by
 *                                   lang (the first is that of a cell
 *                                   without one), which are those of the
 *                                   Markdown code blocks too; the .scm
 *                                   file is the first's
 *   notebook                      the format of the notebook's .json,
 *                                   which notebook-lib.js's toJson and
 *                                   fromJson take: format
 *                                   'chicken-notebook', metaKey 'chicken'
 *                                   (meta.chicken, the version of CHICKEN
 *                                   of the outputs), maxVersion 2,
 *                                   product (in its messages) and the
 *                                   languages; and okEndings (the
 *                                   statuses of a done that are no
 *                                   failure but ok, with their notes, a
 *                                   cell's and a callback's: reset)
 *   sessions                      the saved states (session-store.js's
 *                                   create, sessions.js): dbName
 *                                   'chicken-repl' (IndexedDB), channel
 *                                   and pingKey (the notices between
 *                                   tabs), consoleFormat
 *                                   'chicken-repl-session',
 *                                   notebookSaveFormat
 *                                   'chicken-notebook-save',
 *                                   notebookFormat, promptEnd (csi's
 *                                   prompt, not kept at the end of a
 *                                   transcript), formatNote(text) (a
 *                                   note in a transcript: "; text"),
 *                                   skipFiles ['.csirc'] (never a file
 *                                   of a session), settings (the ids of
 *                                   those a console session records),
 *                                   downloadSuffix
 *                                   '.chicken-session.json' (that of a
 *                                   downloaded session's file name;
 *                                   sessions.js's is '.session.json')
 *   example() -> {title, cells}   the example notebook
 *
 * The numbers of states.js are also those of webio.scm, webnb.scm and
 * webjs.scm (the states and lazy commands they use, and webnb.scm the
 * display cap), for Scheme: notebook-harness.js checks that they are
 * the same. */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    // (in node a script is beside this one, where the page is built,
    // or in the source tree's emscripten/webui)
    const near = f => require(['', '../webui/web/', '../webui/web/opt/'].map(d => __dirname + '/' + d + f)
                                .find(p => require('fs').existsSync(p)) || './' + f);
    module.exports = factory(near('states.js'), near('lang-scheme.js'), near('lang-js.js'));
  } else {
    const W = root.WasmWeb || (root.WasmWeb = {});
    const engine = factory(W.States, root.ChickenLangScheme, W.LangJs);
    root.ChickenEnginePage = engine;
    // (the page has one engine: without a front end that keeps them,
    // WasmWeb.plugin is it)
    if (typeof W.register !== 'function') W.register = p => { W.plugin = p; return p; };
    W.register(engine);
  }
})(typeof self !== 'undefined' ? self : this, function (States, LangScheme, LangJs) {
  'use strict';

  const { WAITING } = States;

  // ---- csi in the console

  // "#;3> ", in a module "#;m:3> " (csi.scm)
  const PROMPT_END = /#;(?:[^\s>]*:)?\d+> $/;
  const PROMPT_SPLIT = /(#;(?:[^\s>]*:)?\d+> )/;

  // csi waits at the prompt it just printed
  function detectPrompt(m, tail) {
    const p = m.state === WAITING && PROMPT_END.exec(tail);
    return p ? { up: true, text: p[0] } : null;
  }

  // The Arguments setting as a list: words split at white space, where
  // '…' and "…" quote (white space included) and join the word they
  // touch, as in a shell, but with no escapes: -e '(print "a b")' works.
  // A quote that is never closed is a character of its word, and the
  // words after it are split as usual (-I /home/o'brien -R srfi-1).
  // A value saved before quotes meant anything is rewritten once, when
  // it is loaded (upgradeArgs).
  function splitArgs(s) {
    const str = String(s), out = [];
    const last = { '"': str.lastIndexOf('"'), "'": str.lastIndexOf("'") };
    let cur = null, quote = null;
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      if (quote) {
        if (c === quote) quote = null; else cur += c;
      } else if ((c === '"' || c === "'") && last[c] > i) {
        quote = c;
        if (cur === null) cur = '';
      } else if (/\s/.test(c)) {
        if (cur !== null) { out.push(cur); cur = null; }
      } else cur = (cur === null ? '' : cur) + c;
    }
    if (cur !== null) out.push(cur);
    return out;
  }

  // The Arguments setting saved by a page of version 1, where words were
  // split at white space and quotes were characters like any other, in
  // the syntax of splitArgs, with the same words: a word with an
  // apostrophe is quoted with "…", one with a quote with '…', and one
  // with both has each of them quoted alone (o'b"x -> o"'"b'"'x).
  function upgradeArgs(s, from) {
    const str = String(s);
    if (from >= 2 || !/['"]/.test(str)) return str;
    const words = str.split(/\s+/).filter(w => w);
    return words.map(w => !/['"]/.test(w) ? w
      : w.indexOf('"') < 0 ? '"' + w + '"'
      : w.indexOf("'") < 0 ? "'" + w + "'"
      : [...w].map(c => (c === "'" ? '"\'"' : c === '"' ? "'\"'" : c)).join('')).join(' ');
  }

  function argsFor(s) {
    const extra = splitArgs(s.args);
    // CHICKEN_parse_command_line stops at the first non "-:" argument
    return [...extra.filter(a => a.startsWith('-:')),
            ...(s.csirc.trim() ? [] : ['-n']),
            ...extra.filter(a => !a.startsWith('-:'))];
  }
  const csirc = s => (s.csirc.trim() ? s.csirc : null);

  // base: the init message without csi's fields
  function initMessage(base, s) {
    return Object.assign(base, { args: argsFor(s), csirc: csirc(s) });
  }

  // Touch keyboards "smart quote" apostrophes and quotes; outside string
  // literals they are never what the user meant in Scheme (not
  // JavaScript: ",js 'don’t'" means what it says).
  function straightenQuotes(text) {
    if (/^\s*,js(\s|$)/.test(text) || !LangScheme) return text;
    return LangScheme.straightenQuotes(text);
  }

  // ---- csi as the notebook kernel

  // csi options that make sense for the kernel: an option of the list
  // ARG takes an argument (one that does not look like an option)
  const ARG = new Set(['-R', '-require-extension', '-I', '-include-path', '-K', '-keyword-style',
                       '-D', '-feature', '-no-feature']);
  const FLAG = new Set(['-w', '-no-warnings', '-i', '-case-insensitive', '-r7rs-syntax',
                        '-no-parentheses-synonyms']);

  // s: the Arguments setting, or its words
  function kernelArgv(s) {
    const a = Array.isArray(s) ? s.map(String) : splitArgs(s == null ? '' : s);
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

  function initFields(s) {
    return { args: kernelArgv(s.args), csirc: csirc(s) };
  }

  // a cell's request, as webnb.scm reads it: "run RID NAME\nCODE", or
  // "js RID NAME\nCODE" for a JavaScript cell
  const encodeRequest = req => (req.lang === 'js' ? 'js ' : 'run ') + req.rid + ' ' + req.name + '\n' + req.code;
  // a cell that called reset ends "reset", and the queue goes on
  const BENIGN = Object.freeze(['ok', 'reset']);
  // the kernel's event after loading ~/.csirc, before hello
  const STARTUP = Object.freeze({ csirc: Object.freeze({ ok: '~/.csirc loaded', errorText: 'Error in ~/.csirc',
                                                         logKind: 'csirc' }) });
  // the module the cell ended in (null: none)
  const doneExtras = f => ({ module: typeof f.module === 'string' ? f.module : null });

  // ---- what the page keeps

  const NAME = 'CHICKEN';
  const LANGUAGES = Object.freeze([LangScheme, LangJs]);
  const SETTINGS = Object.freeze([Object.freeze({ id: 'csirc', input: 'set-csirc', def: '', other: 'another .csirc' }),
                                  Object.freeze({ id: 'args', input: 'set-args', def: '', other: 'other csi arguments',
                                                 version: 2, upgrade: upgradeArgs })]);
  // a note of the page in the console: a comment of csi's
  const note = text => '; ' + text;

  // The make command of a build this browser may run, for build b that
  // needs a feature it lacks (kind: memory64, exnref or legacy, see
  // repl.js's PROBES): one without it
  function buildHint(kind, b) {
    if (kind === 'memory64') return 'make wasm WASM_ARCH=wasm32';
    if (kind === 'exnref') return 'make wasm ' + (b.arch === 'wasm64' ? '' : 'WASM_ARCH=wasm32 ') + 'WASM_SJLJ=wasm-legacy';
    return 'make wasm ' + (b.arch === 'wasm32' ? 'WASM_ARCH=wasm32 ' : '') + 'WASM_SJLJ=emscripten';
  }

  // the notebook's .json (notebook-lib.js's toJson and fromJson):
  // meta.chicken is the version of CHICKEN the outputs are from, and
  // version 2 has JavaScript cells.  A cell (or a callback) that called
  // reset ends "reset": the notebook says so, and it is ok
  const NOTEBOOK = Object.freeze({ format: 'chicken-notebook', metaKey: 'chicken', maxVersion: 2, product: NAME,
                                   languages: LANGUAGES,
                                   okEndings: Object.freeze({ reset: Object.freeze({ note: 'The cell called reset.',
                                                                                     callbackNote: 'A callback called reset.' }) }) });

  // the saved states (session-store.js, sessions.js): csi's prompt ends a
  // transcript, and .csirc is a setting, never a file of a session
  const SESSIONS = Object.freeze({
    dbName: 'chicken-repl', channel: 'chicken-repl.saves', pingKey: 'chicken-repl.saves.ping',
    consoleFormat: 'chicken-repl-session', notebookSaveFormat: 'chicken-notebook-save', notebookFormat: NOTEBOOK.format,
    promptEnd: PROMPT_END, formatNote: note, skipFiles: Object.freeze(['.csirc']),
    settings: Object.freeze(SETTINGS.map(f => f.id)), downloadSuffix: '.chicken-session.json',
  });

  // ---- the example notebook (sleep takes whole seconds)

  function example() {
    const md = s => ({ type: 'markdown', source: s });
    const code = s => ({ type: 'code', source: s });
    const js = s => ({ type: 'code', lang: 'js', source: s });
    return { title: 'A tour of the notebook', cells: [
      md('# CHICKEN Scheme notebook\n\n' +
         'Write Scheme in the code cells and run them with **Shift+Enter** (run and move on) or **Ctrl+Enter** ' +
         '(run in place); **Run all** runs the whole notebook from the top. Definitions persist from cell to cell, ' +
         'as in one long REPL session.\n\n' +
         '- The notebook has its own interpreter: what you define here is not visible in the **REPL** tab, and the other way round.\n' +
         '- Press **Esc** for command mode, then **?** for every shortcut.\n' +
         '- Code cells can also hold JavaScript: see the end of this notebook.\n' +
         '- The notebook is saved in this browser as you type; **More → Save in this browser…** keeps named copies, and **More → Export** keeps a file: `.scm`, `.json` (with outputs) or a `.html` page to read or print.'),
      code('(import notebook (chicken io) (chicken string))'),
      code('(define (fact n)\n  (if (= n 0) 1 (* n (fact (- n 1)))))\n\n(fact 30)'),
      code('(for-each (lambda (i) (print i " squared is " (* i i)))\n          \'(1 2 3 4 5))'),
      md('## Rich output\n\nThe `notebook` module shows values as tables, HTML, SVG or Markdown: `table`, `html`, `svg`, ' +
         '`markdown` and `show`. SXML is turned into markup, and markup is cleaned of scripts and external resources before it is shown.'),
      code('(table \'((1 "one") (2 "two") (3 "three")) \'("n" "name"))'),
      code(';; an SVG bar chart in SXML; it follows the page theme\n' +
           '(define (bar x v h top)\n' +
           '  (let ((bh (quotient (* v h) top)))\n' +
           '    `(g (rect (@ (x ,x) (y ,(- h bh)) (width 28) (height ,bh) (rx 3)\n' +
           '                 (style "fill: var(--accent)")))\n' +
           '        (text (@ (x ,(+ x 14)) (y ,(+ h 15)) (font-size 11)\n' +
           '                 (text-anchor "middle") (fill "currentColor"))\n' +
           '              ,v))))\n' +
           '\n' +
           '(define (bar-chart values)\n' +
           '  (let ((h 120) (top (apply max values)) (w (* 36 (length values))))\n' +
           '    (svg `(svg (@ (viewBox ,(conc "0 0 " w " " (+ h 20)))\n' +
           '                  (width ,w) (height ,(+ h 20)))\n' +
           '               ,@(let loop ((vs values) (x 0))\n' +
           '                   (if (null? vs)\n' +
           '                       \'()\n' +
           '                       (cons (bar x (car vs) h top)\n' +
           '                             (loop (cdr vs) (+ x 36)))))))))\n' +
           '\n' +
           '(bar-chart (map (lambda (n) (* n n)) \'(1 2 3 4 5 6 7 8)))'),
      code(';; show with an id updates an output in place\n' +
           '(do ((i 0 (+ i 1))) ((> i 3) \'done)\n' +
           '  (show (html `(progress (@ (max 3) (value ,i)))) "p")\n' +
           '  (sleep 1))'),
      code(';; errors stop "Run all"; open the call history for details\n(vector-ref (vector 1 2 3) 5)'),
      code(';; a cell can read input\n(display "Your name? ")\n(print "Hello, " (read-line) "!")'),
      md('## Lazy streams\n\n' +
         'A stream is a promise that forces to `\'()` or to a pair whose cdr is a stream again (the streams of SICP). ' +
         'A cell whose value is a stream shows its elements as they are forced, one by one. While it runs, ' +
         '**Pause** stops before the next element, **Next** forces one more, **Go on** lets it run again, and ' +
         '**Stop** ends it, keeping what was shown.'),
      code(';; a stream of the integers from a to b - 1\n' +
           '(define (range a b)\n' +
           '  (delay (if (< a b) (cons a (range (+ a 1) b)) \'())))\n' +
           '\n' +
           '(range 0 10)'),
      code(';; the elements appear as they arrive: one a second here\n' +
           '(define (countdown n)\n' +
           '  (delay (begin (sleep 1)\n' +
           '                (if (= n 0)\n' +
           '                    (list \'liftoff)\n' +
           '                    (cons n (countdown (- n 1)))))))\n' +
           '\n' +
           '(countdown 5)'),
      code(';; each element is shown as a cell value is: a nested stream,\n' +
           ';; or a chart drawn in place\n' +
           '(define (stream-map f s)\n' +
           '  (delay (let ((p (force s)))\n' +
           '           (if (null? p) \'() (cons (f (car p)) (stream-map f (cdr p)))))))\n' +
           '\n' +
           '(stream-map (lambda (n) (range 0 n)) (range 1 5))'),
      code('(define (squares n)\n' +
           '  (let loop ((i n) (l \'()))\n' +
           '    (if (= i 0) l (loop (- i 1) (cons (* i i) l)))))\n' +
           '\n' +
           '(stream-map (lambda (n) (bar-chart (squares n))) (range 2 6))'),
      code(';; an endless stream runs until Stop: try Pause, Next and Go on\n' +
           '(define (integers-from n) (delay (cons n (integers-from (+ n 1)))))\n' +
           '\n' +
           '(define (stream-filter keep? s)\n' +
           '  (delay (let loop ((p (force s)))\n' +
           '           (cond ((null? p) \'())\n' +
           '                 ((keep? (car p)) (cons (car p) (stream-filter keep? (cdr p))))\n' +
           '                 (else (loop (force (cdr p))))))))\n' +
           '\n' +
           ';; the sieve of Eratosthenes\n' +
           '(define (sieve s)\n' +
           '  (delay (let* ((p (force s)) (q (car p)))\n' +
           '           (cons q (sieve (stream-filter (lambda (n) (> (remainder n q) 0))\n' +
           '                                         (cdr p)))))))\n' +
           '\n' +
           '(sieve (integers-from 2))'),
      md('## JavaScript from Scheme\n\n' +
         '`(import js)` calls the JavaScript of the kernel\'s worker (not of the page: there is no DOM here), ' +
         'and lets it call Scheme back. Numbers, strings, booleans and vectors cross as copies, JavaScript ' +
         'objects as handles, and a Scheme procedure becomes a JavaScript function.'),
      code('(import js (chicken condition))\n\n' +
           ';; Math.max, called with three numbers\n' +
           '(js-call (js-global "Math.max") 3 1 4)'),
      code(';; an object made in Scheme: a property, and a method call\n' +
           '(define point (js-obj "x" 3 "y" 4))\n\n' +
           '(list (js-ref point "x")\n' +
           '      (js-invoke (js-global "Math") "hypot" (js-ref point "x") (js-ref point "y")))'),
      code(';; Scheme procedures as JavaScript functions: sort\'s comparator and map\n' +
           '(define numbers (vector->js (vector 5 3 8 1)))\n' +
           '(js-invoke numbers "sort" (lambda (a b) (- a b)))\n\n' +
           '(list (js->list numbers)\n' +
           '      (js->list (js-invoke numbers "map" (lambda (n) (* n n)))))'),
      code(';; js-function gives a function that stays the same, so that\n' +
           ';; removeEventListener finds the listener addEventListener got\n' +
           ';; (a procedure on its own is a new function each time it crosses)\n' +
           '(define target (js-new (js-global "EventTarget")))\n' +
           '(define heard 0)\n' +
           '(define listener (js-function (lambda (event) (set! heard (+ heard 1)))))\n' +
           '(define (ping) (js-invoke target "dispatchEvent" (js-new (js-global "Event") "ping")))\n\n' +
           '(js-invoke target "addEventListener" "ping" listener)\n' +
           '(ping)\n' +
           '(js-invoke target "removeEventListener" "ping" listener)\n' +
           '(ping)\n' +
           'heard'),
      code(';; js-await waits for a promise without blocking the page\n' +
           ';; (the status says "awaiting"; Stop interrupts it)\n' +
           '(define later (js-eval "(ms, v) => new Promise(r => setTimeout(() => r(v), ms))"))\n\n' +
           '(js-await (js-call later 500 "done"))'),
      code(';; a JavaScript exception is an (exn js) condition, and a Scheme\n' +
           ';; error thrown through JavaScript comes back as itself\n' +
           '(list (handle-exceptions e (get-condition-property e \'exn \'message)\n' +
           '        (js-eval "null.x"))\n' +
           '      (handle-exceptions e (get-condition-property e \'exn \'message)\n' +
           '        (js-call (js-eval "f => f()") (lambda () (error "from Scheme")))))'),
      md('## JavaScript cells\n\n' +
         'A code cell can hold JavaScript: press the **l** key in command mode, or click its language badge. ' +
         'It runs in the same worker as `(import js)`. Its top-level `var`, `let`, `const`, `function` and `class` ' +
         'are kept for the next cells, and the value of its last statement is shown; a promise is waited for. ' +
         'The global `scheme` reaches back: `scheme.env.name` is a Scheme definition, `scheme.eval(...)` ' +
         'evaluates Scheme, and `scheme.html`, `svg`, `markdown`, `table` and `show` give rich output. ' +
         'A timer\'s output comes to the cell that set it, even after it finished.'),
      js('// a function and a class, kept for the cells below (and for Scheme)\n' +
         'function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2) }\n\n' +
         'class Counter {\n' +
         '  constructor() { this.n = 0 }\n' +
         '  tick() { return ++this.n }\n' +
         '}\n\n' +
         'const counter = new Counter()\n' +
         'fib(20)'),
      code(';; Scheme sees them through js-global\n' +
           '(list (js-call (js-global "fib") 25)\n' +
           '      (js-invoke (js-global "counter") "tick")\n' +
           '      (js-invoke (js-global "counter") "tick"))'),
      code(';; a Scheme procedure for the JavaScript cell below\n' +
           '(define (stars n) (make-string n #\\*))'),
      js('// scheme.env reads Scheme\'s definitions while the cell runs;\n' +
         '// a Scheme list from scheme.eval becomes an Array with scheme.toArray\n' +
         '({\n' +
         '  stars: [1, 3, 5].map(n => scheme.env.stars(n)),\n' +
         '  squares: scheme.toArray(scheme.eval("(map (lambda (x) (* x x)) \'(1 2 3))")),\n' +
         '})'),
      js('// rich output from JavaScript\n' +
         'scheme.show(scheme.html(\'<b>Fibonacci numbers</b>\'))\n' +
         'scheme.table([1, 5, 10, 20].map(n => [n, fib(n)]), [\'n\', \'fib(n)\'])'),
      js('// a promise as the value: the cell waits for it, as js-await does\n' +
         'new Promise(resolve => setTimeout(() => resolve(fib(15)), 500))'),
      js('// a timer\'s output comes to this cell, also after it finished;\n' +
         '// in a timer, Scheme answers with a promise (then takes its value).\n' +
         '// In a block, let and const are this run\'s own: run it twice, and\n' +
         '// each run stops its own timer\n' +
         '{\n' +
         '  let ticks = 0\n' +
         '  const timer = setInterval(() => {\n' +
         '    console.log(\'tick\', ++ticks)\n' +
         '    if (ticks === 3) {\n' +
         '      clearInterval(timer)\n' +
         '      scheme.html(\'<i>done</i>\').then(scheme.show)\n' +
         '    }\n' +
         '  }, 300)\n' +
         '}\n' +
         '\'started\''),
      md('## Tips\n\n' +
         '- csi\'s toplevel commands work in cells: `,d x` describes a value, `,x form` shows a macro expansion.\n' +
         '- **More → Upload files** (or dropping files here) copies them into the home directory; then `(load "file.scm")`.\n' +
         '- **More → Export .scm** gives a plain Scheme file; without the `notebook` module and JavaScript it also runs with `csi -s`.\n' +
         '- **More → Export .html** gives a page of the notebook as you see it, outputs included, that opens without this site.\n' +
         '- SRFI-18 threads only make progress while some cell is running.\n' +
         '- `(import js)` and JavaScript cells reach the worker\'s JavaScript, not the page\'s DOM: `fetch` works, as far as the server allows.'),
    ] };
  }

  return Object.freeze({
    id: 'chicken',
    storagePrefix: 'chicken-repl.',
    metaPrefix: 'chicken-',
    brand: Object.freeze({
      name: NAME,
      placeholder: 'Type an expression',
      hints: '[Enter] evaluates, [Shift]+[Enter] adds a line, [Esc] or [Ctrl]+[C] stops (a lazy stream being ' +
        'printed too: [Enter] on an empty line pauses it, then gets its next element), [Ctrl]+[D] ends input, ' +
        '[↑]/[↓] recall history. Uploaded files load with `,l name`. `(import js)` calls the worker\'s ' +
        'JavaScript, as in `(js-call (js-global "Math.max") 1 2)`; `,js 1 + 2` evaluates a line of JavaScript. ' +
        '[Ctrl]+[S] saves the session in this browser (Saved).',
      notebookTitle: 'CHICKEN notebook',
      exportFooter: () => 'Exported from the CHICKEN Scheme notebook',
      engineNoun: 'csi',
      initFileName: '.csirc',
    }),
    ids: Object.freeze({ consoleTab: 'tab-repl', consolePanel: 'panel-repl' }),
    workerScript: 'repl-worker.js',
    wasmName: 'chicken-repl.wasm',
    settings: SETTINGS,
    console: Object.freeze({ promptEnd: PROMPT_END, promptSplit: PROMPT_SPLIT, detectPrompt, argsFor, initMessage,
                             straightenQuotes, formatNote: note,
                             httpHint: 'This page must be served over HTTP, for example with "make wasm-serve".',
                             buildHint, uploadHint: name => 'load it with ,l ' + name }),
    kernel: Object.freeze({ kernelArgv, initFields, encodeRequest, benignStatuses: BENIGN, startupEvent: STARTUP,
                            doneExtras }),
    languages: LANGUAGES,
    notebook: NOTEBOOK,
    sessions: SESSIONS,
    example,
  });
});
