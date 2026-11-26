// neutral-check.js - the page's shared scripts say nothing of CHICKEN
//
// Copyright (c) 2026, The CHICKEN Team
// All rights reserved.
//
// Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following
// conditions are met:
//
//   Redistributions of source code must retain the above copyright notice, this list of conditions and the following
//     disclaimer.
//   Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
//     disclaimer in the documentation and/or other materials provided with the distribution.
//   Neither the name of the author nor the names of its contributors may be used to endorse or promote
//     products derived from this software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS
// OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY
// AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDERS OR
// CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
// SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
// THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
// OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.
//
// usage: node neutral-check.js
//
// The page's scripts that every engine's page shares (SHARED: those of
// web/ and web/opt/) know the engine only through its engine-page.js
// (WasmWeb.plugin) and the languages it gives: this reads them, code,
// strings and comments, for the words that are an engine's (TOKENS:
// CHICKEN's, the engine they were written for, and Lua's), and fails on
// each one ALLOW does not let through.  ALLOW is what stays for now, each entry saying why; an
// entry that lets nothing through fails too, so that the list only
// shrinks.  The words are found in the tokens of js-lexer.js, which
// tell a comment and a string from code.  Arguments are ignored.
// Exits with status 1 if any case fails.

'use strict';
const fs = require('fs');
const path = require('path');

// the page's scripts, by name, in web/ or web/opt/: the one place that
// knows where they are
const DIRS = ['', 'opt'].map(d => path.join(__dirname, '..', 'web', d));
const webSrc = f => DIRS.map(d => path.join(d, f)).find(p => fs.existsSync(p)) || path.join(DIRS[0], f);
const Lexer = require(webSrc('js-lexer.js'));

const SHARED = ['states.js', 'notebook-lib.js', 'nb-kernel.js', 'notebook.js', 'repl.js', 'percent-format.js',
                'lang-js.js', 'js-lexer.js', 'sessions.js', 'session-store.js', 'package-check.js'];

// What is CHICKEN's, by name.  Each is found anywhere (code, strings,
// comments) but note, which is a string's start.
const TOKENS = [
  // its name: the license, its globals, its saved formats and names
  // (chicken-notebook, chicken-repl, meta.chicken)
  { name: 'chicken', re: /chicken/gi },
  // its interpreter and init file
  { name: 'csi', re: /\bcsi(?:rc)?\b/gi },
  // its language, and lang-scheme.js (not a color scheme)
  { name: 'scheme', re: /(?<!color[- ])scheme/gi },
  // its source files, and the export of a notebook as one
  { name: 'scm', re: /\bscm\b/gi },
  // its extensions
  { name: 'eggs', re: /\beggs?\b/gi },
  // its side of the page: webio.scm, webnb.scm, webjs.scm and
  // webjs-pre.js (webrepl.h is every engine's)
  { name: 'glue', re: /\bweb(?:io|nb|js)\b/g },
  // the frames of its expander, its prompt and its toplevel commands
  { name: 'syntax', re: /<syntax>/g },
  { name: 'prompt', re: /#;/g },
  { name: 'command', re: /(?:^|[\s(]),(?:js|l)\b/g },
  // its build and compiler: make wasm, WASM_ARCH, ..., csc and the
  // Compile to C tab
  { name: 'build', re: /\bmake wasm|\bWASM_[A-Z]/g },
  { name: 'compiler', re: /\bcsc\b|compiler-worker|x-csrc/g },
  // the layout of its packages under /packages
  { name: 'layout', re: /\b(?:repo|share)\//g },
  // a text that starts with "; ", a comment of csi's: the console's
  // notes are the engine's formatNote of a plain text.  A string is one
  // when it, or a line of it (after a \n, or a newline of a template),
  // starts so, after a + too (ALLOW lets through the rest of a
  // sentence), but not the "; " of a join
  { name: 'note', strings: true, re: /(?:^|\\n|\n); / },

  // What is Lua's: its name (also of LUA_INIT, of its .lua files, of
  // its globals), and a text that starts with "-- ", a comment of
  // Lua's, as its notes are
  { name: 'lua', re: /\blua/gi },
  { name: 'lua-note', strings: true, re: /(?:^|\\n|\n)-- / },
];

// The old global names of the modules and of the page's objects, kept
// as aliases of WasmWeb's: a module sets its own, and comments name
// them, but no script reads one
const ALIASES = /^Chicken(?:WebStates|JsLexer|NotebookLib|NotebookKernel|PercentFormat|LangJs|SessionStore|PackageCheck|Page|Saves|Packages)$/;

// What stays, by file ('*': any of SHARED), token (or tokens), where
// (comment, string or code: any when not given), the line it is on and
// the word (the letters, digits and _ around it)
const ALLOW = [
  // the license names its holder
  { file: '*', token: 'chicken', where: 'comment', line: /^ \* Copyright \(c\) 2026, The CHICKEN Team$/ },
  // the aliases, named in comments
  { file: '*', token: 'chicken', where: 'comment', word: ALIASES },
  // and set, each by its module
  { file: '*', token: 'chicken', where: 'code', word: ALIASES,
    line: /^ *(?:W\.\w+ = root|X\.saves = window|window)\.Chicken\w+ = (?:factory\(|Object\.freeze\()/ },
  // the format shown on CHICKEN's values, as lang-scheme.js gives them
  { file: 'percent-format.js', token: ['chicken', 'scheme', 'scm'], where: 'comment',
    line: /^ \* (?:CHICKEN's lang-scheme\.js\)\.|o: ext \('\.scm'\),|productName \('CHICKEN'\) and mode \('scheme'\),|  ;; -\*- mode: scheme -\*-$|  ;; CHICKEN notebook: A tour$)/ },
  // the paths of a package are those of CHICKEN's /packages, the one
  // package format there is (packages.js is CHICKEN's)
  { file: 'package-check.js', token: 'layout', line: /repo\/ or share\// },
  // the Compile to C tab: CHICKEN's compiler, until it is an extension
  // of the engine's (when repl.js is split)
  { file: 'repl.js', token: 'compiler', line: /compiler-worker|text\/x-csrc/ },
  { file: 'repl.js', token: 'scm', line: /^ *const name = \(\$\('cname'\)\.value\./ },
  { file: 'repl.js', token: 'note', line: /^ *\(log \? '; see the compiler messages\.' : '\.'\);$/ },
  // the console's text when engine-page.js (and so formatNote) did not
  // load: a note as CHICKEN's are
  { file: 'repl.js', token: 'note', line: /^ *'; a page script did not load \(states\.js \/ engine-page\.js\)\. Reload the page\.';$/ },
  // a "; " in the middle of a sentence: the parts of the notes of a
  // replay and of the files restored that are there or not
  { file: 'repl.js', token: 'note', line: /^ *\(r\.(?:errs \? '; ' \+ r\.errs|skipped \? '; skipped '|startErr \? '; ' \+ \(INIT_FILE) / },
  { file: 'repl.js', token: 'note', line: /\(failed \? '; ' \+ failed \+ ' could not be written' : ''\)\);$/ },
  // and after a +: the note of a replay stopped, and the help of the
  // Settings' build
  { file: 'repl.js', token: 'note', line: /^ *note\('replay stopped at input ' \+ r\.i \+ ' of ' \+ r\.n \+ '; the inputs before it/ },
  { file: 'repl.js', token: 'note', line: /^ *'; \?arch= in the URL overrides this\. / },
  // the message of a saved state a newer page wrote
  { file: 'session-store.js', token: 'note', line: /throw new Error\('it was ' \+ NEWER \+ '; reload the page to update it'\);$/ },
  // the CSS of an exported notebook's code: declarations
  { file: 'notebook.js', token: 'note', line: /out\.push\('\.nb-code \{ ' \+ code\.join\('; '\) \+ '; \}'\);$/ },
];

// the words of TOKENS in SRC, in order: [{token, at, line, col, text,
// word, where}]
function scan(src) {
  const ts = Lexer.tokens(src), found = [];
  const starts = [0];
  for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) starts.push(i + 1);
  const lineOf = at => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= at) lo = m; else hi = m - 1; } return lo; };
  const where = t => (t.t === 'comment' ? 'comment' : t.t === 'string' || t.t === 'tpl' ? 'string' : 'code');
  const hit = (tk, t, at, len) => {
    const n = lineOf(at), line = src.slice(starts[n], (starts[n + 1] || src.length + 1) - 1);
    let s = at, e = at + len;
    while (s > 0 && /\w/.test(src[s - 1])) s--;
    while (e < src.length && /\w/.test(src[e])) e++;
    found.push({ token: tk.name, at, line: n + 1, col: at - starts[n] + 1, text: line, word: src.slice(s, e), where: where(t) });
  };
  // the tokens before T (spaces and comments aside), as text
  const before = (k, n) => {
    const l = [];
    for (let i = k - 1; i >= 0 && l.length < n; i--)
      if (ts[i].t !== 'space' && ts[i].t !== 'comment') l.unshift(src.slice(ts[i].s, ts[i].e));
    return l.join(' ');
  };
  ts.forEach((t, k) => {
    if (t.t === 'space') return;
    const text = src.slice(t.s, t.e);
    for (const tk of TOKENS) {
      if (tk.strings) {
        // a string's text, after its quote or a template's ` (the
        // rest of a template after a ${…} starts after the }, which is
        // a token of its own)
        if (where(t) === 'string' && tk.re.test(/^['"`]/.test(text) ? text.slice(1) : text) &&
            !(text.length === 4 && /^\. join \($/.test(before(k, 3))))
          hit(tk, t, t.s, text.length);
        continue;
      }
      tk.re.lastIndex = 0;
      for (let m; (m = tk.re.exec(text));) hit(tk, t, t.s + m.index, m[0].length);
    }
  });
  return found.sort((a, b) => a.at - b.at);
}

const allows = (a, file, f) => (a.file === '*' || a.file === file) && [].concat(a.token).includes(f.token) &&
  (!a.where || a.where === f.where) && (!a.line || a.line.test(f.text)) && (!a.word || a.word.test(f.word));

let failures = 0, passes = 0;
function check(name, f) {
  try {
    f();
    passes++;
    console.log('ok - ' + name);
  } catch (e) {
    failures++;
    console.log('not ok - ' + name + '\n  ' + String((e && e.stack) || e).split('\n').join('\n  '));
  }
}
function assert(c, msg) { if (!c) throw new Error('assertion failed: ' + msg); }
const J = x => JSON.stringify(x);
function eq(a, b, msg) { if (J(a) !== J(b)) throw new Error(msg + ': got ' + J(a) + ', expected ' + J(b)); }

// the check itself: each token is found where it is, and only there
check('the tokens', () => {
  const words = src => scan(src).map(f => f.token + ':' + f.where);
  eq(words('// CHICKEN, csi and .csirc; Scheme in lang-scheme.js, x.scm\n'),
     ['chicken:comment', 'csi:comment', 'csi:comment', 'scheme:comment', 'scheme:comment', 'scm:comment'], 'comment');
  eq(words('const a = "chicken-notebook", b = \'; no values\', c = `; x`;\n'),
     ['chicken:string', 'note:string', 'note:string'], 'strings');
  eq(words('/* eggs, egg, webnb.scm, webjs-pre.js, webrepl.h, <syntax>, #;1>, ,js and ,l x */'),
     ['eggs:comment', 'eggs:comment', 'glue:comment', 'scm:comment', 'glue:comment', 'syntax:comment', 'prompt:comment',
      'command:comment', 'command:comment'], 'names');
  eq(words('// make wasm WASM_ARCH=wasm32, csc-wasm, compiler-worker.js, text/x-csrc, repo/a share/b\n'),
     ['build:comment', 'build:comment', 'compiler:comment', 'compiler:comment', 'compiler:comment', 'layout:comment',
      'layout:comment'], 'build');
  eq(words('x = window.ChickenPage.ARCH; y = s.join(\'; \') + \'a; b\';\n'), ['chicken:code'], 'code');
  eq(words('note(a ? \'; b\' : \'; c\'); d = [\'; e\'].join(\'; \');\n'), ['note:string', 'note:string', 'note:string'], 'notes');
  // a note after a newline, after a +, on a line of a template
  eq(words('note(\'ready\\n; a\'); t = p + \'; b\'; u = `x\n; c ${y}\n; d`;\n'),
     ['note:string', 'note:string', 'note:string', 'note:string'], 'notes inside texts');
  // right after a ${…}, which ends a template's first token
  eq(words('t = `a ${p}\\n; x`; u = `${p}; y`;\n'), ['note:string', 'note:string'], 'notes after a placeholder');
  // Lua's: its name, LUA_INIT, a .lua file, a note; not "evaluate", nor
  // a "-- " inside a text
  eq(words('// Lua, LUA_INIT, x.lua, evaluate\nn = \'-- a\'; m = \'a -- b\';\n'),
     ['lua:comment', 'lua:comment', 'lua:comment', 'lua-note:string'], 'lua');
  // not CHICKEN's: a color scheme, a word that has csi or egg in it,
  // a "; " inside a string, a join
  eq(words('// color-scheme, the color scheme, scheduled, csignal, legacy, ;; %% x; y\n' +
           'meta({ name: \'color-scheme\' }); t = \'a; b\'; s = l.join(\'; \');\n'), [], 'not theirs');
  // the aliases: set by their module, named in comments, never read
  const aliasOk = src => scan(src).every(f => ALLOW.some(a => allows(a, 'x.js', f)));
  assert(aliasOk('    W.States = root.ChickenWebStates = factory();\n // also ChickenPage, its old name\n'), 'set, named');
  assert(!aliasOk('const P = window.ChickenPage;\n'), 'read');
  assert(!aliasOk('    W.States = root.ChickenEnginePage = factory();\n'), 'another name');
  assert(!aliasOk('// ChickenEnginePage\n'), 'another name in a comment');
});

// SHARED is every script there
check('SHARED', () => {
  const there = DIRS.flatMap(d => fs.readdirSync(d).filter(f => /\.js$/.test(f))).sort();
  eq([...SHARED].sort(), there, 'the scripts of web/ and web/opt/');
});

const used = new Set();
for (const file of SHARED) {
  check(file, () => {
    const bad = [];
    for (const f of scan(fs.readFileSync(webSrc(file), 'utf8'))) {
      const a = ALLOW.find(x => allows(x, file, f));
      if (a) used.add(a);
      else bad.push(file + ':' + f.line + ':' + f.col + ': ' + f.token + ' (' + f.where + ') in ' + J(f.text.trim().slice(0, 160)));
    }
    if (bad.length) throw new Error(bad.length + ' word(s) of CHICKEN\'s:\n' + bad.join('\n'));
  });
}

check('every entry of ALLOW lets something through', () => {
  const idle = ALLOW.filter(a => !used.has(a));
  if (idle.length) throw new Error('unused: ' + idle.map(a => a.file + ' ' + a.token + ' ' + (a.line || a.word)).join('; '));
});

console.log('# ' + passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
