// roundtrip-harness.js - the page's saved data, as an older page saved it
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
// usage: node roundtrip-harness.js [WEB_DIR]
//
// The data the page saves, as the page saved it before its scripts
// were made engine-neutral (tests/wasm/saved-data), read and written
// again by today's: notebook-lib.js (the .json of a notebook: version 2
// with every kind of output, an autosave, version 1 as the last and the
// first pages that wrote it wrote it, and one made up of what fromJson
// repairs or refuses), the .scm file of the first language of
// engine-page.js, and session-store.js (a console session and a saved
// notebook: their IndexedDB records and rows, and their downloads).
// What the older page's code made of them is saved-data/expected.json:
// each must load as it did, and be written again byte for byte (toJson,
// toText and toFile), with the same names (IndexedDB, BroadcastChannel,
// the formats and their versions, meta.chicken) and the same messages
// for what is refused.  So a notebook or session saved before loads the
// same, and one saved now loads in the older page.  The keys the older
// page kept in localStorage, and the names of its downloads, are only
// checked to be engine-page.js's (its prefix, settings and suffixes):
// page.spec.mjs checks that the page keeps and names them so.
// Strings are compared exactly, the other results as data (key order
// aside); the ids of cells that fromJson or fromText make up are
// "<new-id>".  The error fields of other engines (saved-data/
// notebook-error-union.json), which the older page dropped, are only
// reported.  Each module is read from WEB_DIR (build-wasm/web) when it
// has it, else from the source tree (emscripten/web or
// emscripten/webui).  Other arguments are ignored.
// Exits with status 1 if any case fails.

'use strict';
const fs = require('fs');
const path = require('path');

// the page's scripts in the source tree, by name, its own or those it
// shares (emscripten/webui): the one place that knows where they are
const webSrc = f => ['web', 'webui/web', 'webui/web/opt'].map(d => path.join(__dirname, '..', '..', 'emscripten', d, f))
                       .find(p => fs.existsSync(p)) || path.join(__dirname, '..', '..', 'emscripten', 'web', f);
// a script, by name: WEB_DIR's when it has it, else the source tree's
const webDir = process.argv[2] ? path.resolve(process.argv[2]) : null;
const fromWeb = f => (webDir && fs.existsSync(path.join(webDir, f)) ? path.join(webDir, f) : webSrc(f));
const fx = path.join(__dirname, 'saved-data');
for (const f of ['notebook-lib.js', 'session-store.js', 'engine-page.js']) console.log('# ' + fromWeb(f));

// ---- how the fixtures reach the page's code: CHICKEN's format and
// store, from engine-page.js.  fromJson's engineVersion is the
// chicken of expected.json (as it was called then), meta.chicken in
// the file either way.
function load() {
  const L = require(fromWeb('notebook-lib.js'));
  const Store = require(fromWeb('session-store.js'));
  const Engine = require(fromWeb('engine-page.js'));
  const SS = Store.create(Engine.sessions);
  const scm = Engine.languages[0].fileFormat;
  const rename = (o, from, to) => {
    if (!o || typeof o !== 'object' || !(from in o)) return o;
    const r = {};
    for (const k of Object.keys(o)) r[k === from ? to : k] = o[k];
    return r;
  };
  return {
    Engine,
    fromJson: (text, opts) => rename(L.fromJson(text, Engine.notebook, opts), 'engineVersion', 'chicken'),
    toJson: nb => L.toJson(rename(nb, 'chicken', 'engineVersion'), Engine.notebook),
    limitOutputs: (outs, max) => L.limitOutputs(outs, max),
    LIMITS: L.LIMITS,
    SS,
    scm,
    // the names saved data depends on
    names: () => ({
      DB_NAME: SS.DB_NAME, DB_VERSION: SS.DB_VERSION, RECORD_V: SS.RECORD_V,
      CONSOLE_FORMAT: SS.CONSOLE_FORMAT, NOTEBOOK_SAVE_FORMAT: SS.NOTEBOOK_SAVE_FORMAT,
      FORMAT_VERSION: SS.FORMAT_VERSION, READER: SS.READER, CHANNEL: SS.CHANNEL, PING_KEY: SS.PING_KEY,
      PROMPT_END: String(SS.PROMPT_END), SCM_EXT: scm.ext,
    }),
  };
}

// ---- helpers

const read = f => fs.readFileSync(path.join(fx, f), 'utf8');
const readJson = f => JSON.parse(read(f));
// {$b64} -> Uint8Array (as IndexedDB gives them back), and the other way
const unb64 = v => {
  if (Array.isArray(v)) return v.map(unb64);
  if (v && typeof v === 'object') {
    if (typeof v.$b64 === 'string' && Object.keys(v).length === 1) return new Uint8Array(Buffer.from(v.$b64, 'base64'));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unb64(x)]));
  }
  return v;
};
const enc = v => JSON.parse(JSON.stringify(v, (k, x) =>
  (x instanceof Uint8Array ? { $b64: Buffer.from(x).toString('base64') } : x)));
const attempt = f => { try { return { ok: enc(f()) }; } catch (e) { return { throws: String(e && e.message) }; } };
// the ids of the cells of RES that INPUT_IDS does not have (or has
// already given) are made up: "<new-id>"
function normIds(cells, inputIds) {
  const seen = new Set();
  let changed = false;
  for (const c of cells || []) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string') continue;
    if (inputIds.has(c.id) && !seen.has(c.id)) { seen.add(c.id); continue; }
    c.id = '<new-id>';
    changed = true;
  }
  return changed;
}
const idsOf = text => {
  try { return new Set((JSON.parse(text).cells || []).filter(c => c && typeof c.id === 'string').map(c => c.id)); }
  catch (e) { return new Set(); }
};
function normResult(r, ids) {
  if (r.ok && r.ok.cells) normIds(r.ok.cells, ids);
  return r;
}
// toJson's text: exact when every id was kept, else with ids normalized
function normText(text, ids) {
  const j = JSON.parse(text);
  return normIds(j.cells, ids) ? { idsNormalized: true, text: JSON.stringify(j) } : { text };
}

// ---- what the fixtures give

function notebookCase(A, text) {
  const ids = idsOf(text);
  const r = { fromJson: normResult(attempt(() => A.fromJson(text)), ids),
              fromJsonNoLimits: normResult(attempt(() => A.fromJson(text, { limits: false })), ids) };
  // toJson of what fromJson read: the notebook as the page keeps it
  // (notebook.js load(): title, created, cells, packages; modified, the
  // version and arch as they were)
  for (const [key, opts] of [['toJson', undefined], ['toJsonNoLimits', { limits: false }]]) {
    let res;
    try { res = A.fromJson(text, opts); } catch (e) { continue; }
    const t = A.toJson(res);
    r[key] = normText(t, ids);
    // and read again: the same notebook
    r[key + 'Reread'] = normResult(attempt(() => A.fromJson(t, opts)), ids);
  }
  return r;
}

function compute(A) {
  const out = { names: A.names(), notebooks: {}, scm: {}, console: {}, notebookSave: {}, errors: {}, informative: {} };

  for (const f of ['notebook-v2.json', 'notebook-v1.json', 'notebook-v1-first.json', 'notebook-autosave.json',
                   'notebook-edge.json'])
    out.notebooks[f] = notebookCase(A, read(f));

  // .scm: the page's export of notebook-v2.json, read back; and written
  // again from the .json (as notebook.js exports: its cells and title)
  const scm = read('notebook-v2.scm');
  const back = attempt(() => A.scm.fromText(scm));
  if (back.ok) normIds(back.ok.cells, new Set());
  const v2 = A.fromJson(read('notebook-v2.json'));
  const again = A.scm.toText({ title: v2.title, cells: v2.cells });
  out.scm['notebook-v2.scm'] = { fromText: back, toTextOfV2Json: again, toTextEqualsExport: again === scm,
                                  toTextOfFromText: back.ok ? A.scm.toText(A.scm.fromText(scm)) : null };

  // a console session: the IndexedDB record, its states row, its download
  const SS = A.SS;
  const conRec = unb64(readJson('console-record.json'));
  const conRow = readJson('console-state-row.json');
  const checked = attempt(() => SS.checkConsole(conRec.data));
  const meta = SS.cleanMeta(conRow);
  out.console.record = {
    checkConsole: checked,
    consoleSummary: attempt(() => SS.consoleSummary(SS.checkConsole(conRec.data).data)),
    stripTrailingPrompt: attempt(() => SS.stripTrailingPrompt(SS.checkConsole(conRec.data).data.transcript)),
    planReplay: attempt(() => SS.planReplay(SS.checkConsole(conRec.data).data.inputs)),
  };
  out.console.stateRow = { cleanMeta: enc(meta) };
  const conFile = read('console-download.chicken-session.json');
  const toFile = SS.toFile('console', meta, SS.checkConsole(conRec.data).data);
  out.console.download = { fromFile: attempt(() => SS.fromFile(conFile)), toFile, toFileEqualsDownload: toFile === conFile,
                           checkConsoleOfDownload: attempt(() => SS.checkConsole(SS.fromFile(conFile).data).data) };

  // a saved notebook: the record, its row, its download; what
  // notebook.js's check makes of it, and the text sessions.js's
  // limitImported writes when it cuts outputs
  const nbRec = unb64(readJson('notebook-save-record.json'));
  const nbRow = readJson('notebook-save-state-row.json');
  const nbChecked = attempt(() => SS.checkNotebookSave(nbRec.data));
  const nbMeta = SS.cleanMeta(nbRow);
  const inner = nbRec.data.notebook;
  const res = A.fromJson(inner, { limits: false });
  out.notebookSave.record = {
    checkNotebookSave: nbChecked,
    notebook: notebookCase(A, inner),
    limitImportedToJson: normText(A.toJson({ title: res.title, created: res.created, modified: res.modified,
                                             cells: res.cells.map(c => (c.outputs ? Object.assign({}, c, { outputs: A.limitOutputs(c.outputs, A.LIMITS.outputs) }) : c)) }),
                                  idsOf(inner)),
  };
  out.notebookSave.stateRow = { cleanMeta: enc(nbMeta) };
  const nbFile = read('notebook-save-download.json');
  const nbToFile = SS.toFile('notebook', nbMeta, SS.checkNotebookSave(nbRec.data).data);
  out.notebookSave.download = { fromFile: attempt(() => SS.fromFile(nbFile)), toFileEqualsDownload: nbToFile === nbFile };

  // what is refused, and the messages that say why
  const big = JSON.stringify({ format: 'chicken-notebook', version: 1, meta: {},
                               cells: Array.from({ length: 5001 }, (x, i) => ({ id: 'k' + i, type: 'code', source: '' })) });
  const E = out.errors;
  E.fromJson = {
    notString: attempt(() => A.fromJson(42)),
    badJson: attempt(() => A.fromJson('{')),
    otherFormat: attempt(() => A.fromJson('{"format":"lua-notebook","cells":[]}')),
    noCells: attempt(() => A.fromJson('{"format":"chicken-notebook"}')),
    tooLarge: attempt(() => A.fromJson('x'.repeat(5 * 1024 * 1024 + 1))),
    tooManyCells: attempt(() => A.fromJson(big)),
    tooManyCellsNoLimits: attempt(() => A.fromJson(big, { limits: false }).cells.length),
    empty: attempt(() => A.fromJson('{"format":"chicken-notebook","cells":[]}')),
  };
  const con = (o) => Object.assign({ format: 'chicken-repl-session', version: 1 }, o);
  const u8 = s => new Uint8Array(Buffer.from(s));
  E.checkConsole = {
    notObject: attempt(() => SS.checkConsole(null)),
    otherFormat: attempt(() => SS.checkConsole({ format: 'chicken-notebook-save', version: 1 })),
    badVersion: attempt(() => SS.checkConsole(con({ version: 0 }))),
    newerReader: attempt(() => SS.checkConsole(con({ minReader: 2 }))),
    newerVersion: attempt(() => SS.checkConsole(con({ version: 2 }))),
    damaged: attempt(() => SS.checkConsole(con({
      transcript: [['out', 'a'], ['bogus', 'b'], ['out', 'c'], 'x', ['sys', '; note\n']],
      inputs: [{ t: '(+ 1 2)', k: 'p', end: 'done' }, { t: 1, k: 'p', end: 'done' }],
      entry: 'e'.repeat(70000),
      uploads: [{ name: 'a.scm', data: u8('1') }, { name: '.csirc', data: u8('2') }, { name: '..', data: u8('3') },
                { name: 'b', data: 'not bytes' }, { name: 'a.scm', data: u8('4') }],
      home: 'not a list', homeNote: 'n'.repeat(1001),
      settings: { csirc: '(print 1)', args: 5, other: 'x' }, saved: { build: 'b', arch: 'wasm32', eh: 7 },
      packages: ['https://a.example/p/', 'http://b.example/', 'file:///x', 'https://a.example/p/'],
    }))),
    noInputs: attempt(() => SS.checkConsole(con({ transcript: [['out', '#;1> ']], inputs: null }))),
  };
  E.checkNotebookSave = {
    otherFormat: attempt(() => SS.checkNotebookSave({ format: 'chicken-repl-session', version: 1, notebook: '' })),
    noNotebook: attempt(() => SS.checkNotebookSave({ format: 'chicken-notebook-save', version: 1, notebook: 5 })),
    newer: attempt(() => SS.checkNotebookSave({ format: 'chicken-notebook-save', version: 3, notebook: '{}', uploads: [] })),
  };
  E.fromFile = {
    badJson: attempt(() => SS.fromFile('nope')),
    neither: attempt(() => SS.fromFile('{"format":"x"}')),
    notebookTitle: attempt(() => SS.fromFile('{"format":"chicken-notebook","meta":{"title":" a\\tb\\u0007 c "},"cells":[]}')),
  };
  E.transcript = {
    trim: attempt(() => SS.trimTranscript([['out', 'abcdef'], ['err', 'ghij']], 5)),
    strip: attempt(() => SS.stripTrailingPrompt([['out', 'x\n#;3> ']])),
    stripModule: attempt(() => SS.stripTrailingPrompt([['out', '1\n#;m:4> '], ['sys', '\n; saved “a”\n']])),
  };
  E.cleanMeta = {
    newer: enc(SS.cleanMeta(Object.assign({}, conRow, { v: 2 }))),
    damaged: enc(SS.cleanMeta(Object.assign({}, conRow, { rev: 0 }))),
    notObject: enc(SS.cleanMeta(null)),
  };

  out.informative['notebook-error-union.json'] = notebookCase(A, read('notebook-error-union.json'));
  return out;
}

// ---- comparison

const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v);
function diff(a, b, at, out) {
  if (out.length >= 20) return;
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b) || (a === null) !== (b === null)) {
    out.push(at + ': ' + String(JSON.stringify(a)).slice(0, 200) + ' != ' + String(JSON.stringify(b)).slice(0, 200));
    return;
  }
  if (a && typeof a === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], at + '.' + k, out);
    return;
  }
  if (a !== b) {
    let i = 0;
    if (typeof a === 'string') while (i < a.length && a[i] === b[i]) i++;
    out.push(at + (typeof a === 'string' ? ' (from char ' + i + ')' : '') + ': ' +
             JSON.stringify(typeof a === 'string' ? a.slice(Math.max(0, i - 40), i + 80) : a) + ' != ' +
             JSON.stringify(typeof b === 'string' ? b.slice(Math.max(0, i - 40), i + 80) : b));
  }
}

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
function same(exp, got, at) {
  const d = [];
  diff(canon(exp), canon(got), at, d);
  if (d.length) throw new Error('expected != got:\n' + d.join('\n'));
}

const A = load();
const got = compute(A);
const exp = JSON.parse(read('expected.json'));

// The message of a notebook that is not JSON ends with node's own, which
// another version words otherwise: it is that of this node's JSON.parse
{
  let v8 = null;
  try { JSON.parse('{'); } catch (e) { v8 = 'not valid JSON: ' + e.message; }
  check('the message of a notebook that is not JSON', () => {
    assert(/^not valid JSON: /.test(exp.errors.fromJson.badJson.throws), 'expected');
    assert(got.errors.fromJson.badJson.throws === v8, 'got ' + J(got.errors.fromJson.badJson.throws));
  });
  exp.errors.fromJson.badJson.throws = got.errors.fromJson.badJson.throws = 'not valid JSON: …';
}

// (the keys and downloads of expected.json's names are the fixtures':
// see below)
check('names', () => {
  const { localStorageKeys, downloads, ...names } = exp.names;
  same(names, got.names, 'names');
});
for (const f of Object.keys(exp.notebooks))
  check('notebook ' + f, () => same(exp.notebooks[f], got.notebooks[f], 'notebooks.' + f));
check('notebook-v2.scm', () => {
  same(exp.scm, got.scm, 'scm');
  assert(got.scm['notebook-v2.scm'].toTextEqualsExport, 'toText is the export');
});
check('console session', () => {
  same(exp.console, got.console, 'console');
  assert(got.console.download.toFileEqualsDownload, 'toFile is the download');
});
check('saved notebook', () => {
  same(exp.notebookSave, got.notebookSave, 'notebookSave');
  assert(got.notebookSave.download.toFileEqualsDownload, 'toFile is the download');
});
check('what is refused, and why', () => same(exp.errors, got.errors, 'errors'));

// the names of the fixtures (localStorage's keys, the files downloaded)
// are engine-page.js's
check('the stored and downloaded names are engine-page.js\'s', () => {
  same(exp.names.localStorageKeys, Object.keys(readJson('localStorage.json')).sort(), 'localStorage.json');
  same(exp.names.downloads, readJson('downloads.json'), 'downloads.json');
  const E = A.Engine, keys = exp.names.localStorageKeys, P = E.storagePrefix;
  assert(keys.every(k => k.startsWith(P)), 'prefix ' + P + ': ' + J(keys));
  for (const s of E.settings) {
    assert(keys.includes(P + s.id), 'setting ' + s.id);
    if (s.version) assert(keys.includes(P + s.id + '.version'), 'version of ' + s.id);
  }
  assert(keys.includes(P + 'notebook'), 'notebook');
  const dl = Object.values(exp.names.downloads);
  assert(dl.some(n => n.endsWith(E.sessions.downloadSuffix)), 'session ' + E.sessions.downloadSuffix);
  assert(dl.some(n => n.endsWith(A.scm.ext)), 'source ' + A.scm.ext);
});

// the other engines' error fields: what is kept of them is only said
{
  const d = [];
  diff(canon(exp.informative), canon(got.informative), 'informative', d);
  console.log('# informative: ' + (d.length ? 'differs (allowed):\n#   ' + d.join('\n#   ') : 'the same'));
}

console.log('# ' + passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
