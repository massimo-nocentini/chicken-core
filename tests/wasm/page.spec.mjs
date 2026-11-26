// page.spec.mjs - browser test of the WebAssembly REPL page (build-wasm/web)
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
// usage: node page.spec.mjs WEB_DIR
//
// A plain node script (no @playwright/test).  It serves WEB_DIR over
// HTTP (no COOP/COEP headers, like any static host) and drives the page
// in each browser named by BROWSERS (default "chromium"; e.g.
// BROWSERS=chromium,firefox).  Environment:
//
//   PLAYWRIGHT_MODULE  the playwright package to use, as a path (e.g.
//                      /some/dir/node_modules/playwright); default: resolve
//                      "playwright" from here
//   SHOTS              if set, a directory for screenshots (light and dark,
//                      desktop and 360 px wide)
//   PACKAGE_DIR        the package of the test eggs for the packages checks
//                      (holding manifest.json); default: the one "make
//                      wasm-check" leaves in the build directory,
//                      WEB_DIR/../tests-run/packages/wasm-test-eggs.
//                      Without one those checks are skipped, saying so.
//   PAGE_CHECKS        "packages" runs only the packages checks
//
// The usual Playwright variables apply (PLAYWRIGHT_BROWSERS_PATH, ...).
// Exits with status 1 if any check fails or the page logs a console error
// (or, for a build with exnref, the warning about legacy exception
// handling that Firefox gives).
//
// A page with two builds (make wasm WASM_WEB_ARCHS="wasm64 wasm32") is
// tested on wasm64, which both browsers run, and then on wasm32 as an
// engine without memory64 or exnref gets it, and as ?arch= and the
// Settings choose it; the warnings of the wasm32 pages, with legacy
// exception handling, are only counted.  (SHOTS also gets screenshots
// of the wasm32 page.)

import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const pw = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const webDir = path.resolve(process.argv[2] || 'web');
const shots = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
// The builds of the page (make wasm WASM_ARCH=... WASM_WEB_ARCHS=...):
// "ARCH:EH" each in chicken-wasm-builds, EH being how setjmp/longjmp were
// built (WASM_SJLJ): exnref, legacy or none.  A page from before
// WASM_WEB_ARCHS has the one of chicken-wasm-arch and chicken-wasm-eh.
const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
const pageMeta = name => (new RegExp('<meta name="' + name + '" content="([^"]*)">').exec(html) || [])[1];
const builds = (pageMeta('chicken-wasm-builds') || pageMeta('chicken-wasm-arch') + ':' + pageMeta('chicken-wasm-eh'))
  .split(/\s+/).filter(Boolean).map(w => { const [a, e, abi] = w.split(':'); return { arch: a, eh: e, abi }; });
for (const b of builds) {
  if (b.arch !== 'wasm64' && b.arch !== 'wasm32') throw new Error('no wasm arch in ' + webDir + '/index.html');
  if (!['exnref', 'legacy', 'none'].includes(b.eh)) throw new Error('no wasm EH mode in ' + webDir + '/index.html');
}
const dual = builds.length > 1;
// the build the page runs in a browser with every feature
const { arch, eh, abi } = builds.find(b => b.arch === 'wasm64') || builds[0];
const other = dual ? builds.find(b => b.arch !== arch) : null;
const browsers = (process.env.BROWSERS || 'chromium').split(',').map(s => s.trim()).filter(Boolean);

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
                '.wasm': 'application/wasm', '.png': 'image/png', '.css': 'text/css',
                '.scm': 'text/plain; charset=utf-8', '.json': 'application/json', '.gz': 'application/gzip' };

// ---- packages of compiled extensions (packages.js)
//
// The package of the test eggs that make wasm-check builds (its packages
// lane) is served under /packages/wasm-test-eggs/, with broken copies
// made from it: v2 (version 0.4, the first line of its include file
// changed), bad-abi (no build for this page's ABI), bad-sha (a
// file's SHA-256 wrong in the manifest), unresolved (an import of
// repo/wasm-egg-a.so renamed to a symbol nobody has, with its manifest
// to match), bad-gz (a byte of each .bundle.gz changed), big-gz
// (each .bundle.gz unpacking to 1 MB more than the manifest says), clash
// (a file of the manifest under another's path, as if it were a
// directory), copy (the same, named wasm-test-copy) and hang (its
// bundles never come).  A second server, another origin allowing every origin
// (Access-Control-Allow-Origin), serves the same; /index-origins.html
// is the page as "make wasm WASM_WEB_PACKAGE_ORIGINS=<that origin>"
// would make it.
const packageDir = path.resolve(process.env.PACKAGE_DIR || path.join(webDir, '..', 'tests-run', 'packages', 'wasm-test-eggs'));
// the page's scripts in the source tree, by name, its own or those it
// shares (emscripten/webui): the one place that knows where they are
const srcTree = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'emscripten');
const webSrc = f => ['web', 'webui/web', 'webui/web/opt'].map(d => path.join(srcTree, d, f))
                       .find(p => fs.existsSync(p)) || path.join(srcTree, 'web', f);
// the data an older page saved (roundtrip-harness.js reads it again)
const savedData = f => path.join(path.dirname(new URL(import.meta.url).pathname), 'saved-data', f);
const PC = require(webSrc('package-check.js'));
const testPackage = (() => {
  const mf = path.join(packageDir, 'manifest.json');
  if (!fs.existsSync(mf)) return null;
  const sha = d => crypto.createHash('sha256').update(d).digest('hex');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  const files = new Map();               // "variant/name" -> Buffer
  const json = x => Buffer.from(JSON.stringify(x, null, 1) + '\n');
  for (const f of fs.readdirSync(packageDir)) files.set('wasm-test-eggs/' + f, fs.readFileSync(path.join(packageDir, f)));
  const bundles = new Map(Object.values(m.builds).flatMap(b => [[b.bundle, files.get('wasm-test-eggs/' + b.bundle)],
                                                                [b.rawBundle, files.get('wasm-test-eggs/' + b.rawBundle)]]));
  // bad-abi: the builds under other ABIs
  const badAbi = Object.assign({}, m, { builds: {} });
  Object.values(m.builds).forEach((b, i) => { badAbi.builds['00000000000000' + String(i).padStart(2, '0')] = b; });
  // bad-sha: the SHA-256 of repo/wasm-egg-a.so wrong
  const badSha = JSON.parse(JSON.stringify(m));
  for (const b of Object.values(badSha.builds))
    for (const f of b.files) if (f.path === 'repo/wasm-egg-a.so') f.sha256 = f.sha256.replace(/^./, c => (c === '0' ? '1' : '0'));
  // unresolved: env.C_... imported by repo/wasm-egg-a.so renamed Z_...
  const unres = JSON.parse(JSON.stringify(m));
  let renamed = null;
  for (const b of Object.values(unres.builds)) {
    const raw = Buffer.from(bundles.get(b.rawBundle));
    const f = b.files.find(x => x.path === 'repo/wasm-egg-a.so');
    const so = raw.subarray(f.offset, f.offset + f.size);
    const imp = PC.parseModule(so).imports.find(i => i.module === 'env' && i.kind === 'func' && /^C_/.test(i.name));
    const pat = Buffer.from([3, 0x65, 0x6e, 0x76, imp.name.length, ...Buffer.from(imp.name)]);
    const at = so.indexOf(pat);
    if (at < 0 || imp.name.length > 127) throw new Error('cannot rename ' + imp.name + ' in repo/wasm-egg-a.so');
    so[at + 5] = 0x5a;                  // "Z"
    renamed = 'Z' + imp.name.slice(1);
    f.sha256 = sha(so);
    const gz = zlib.gzipSync(raw, { level: 9 });
    b.gzSize = gz.length;
    files.set('unresolved/' + b.rawBundle, raw);
    files.set('unresolved/' + b.bundle, gz);
  }
  for (const [n, d] of bundles) { files.set('bad-abi/' + n, d); files.set('bad-sha/' + n, d); }
  // v2: another version, with other contents
  const v2 = JSON.parse(JSON.stringify(m));
  v2.version = '0.4';
  for (const b of Object.values(v2.builds)) {
    const raw = Buffer.from(bundles.get(b.rawBundle));
    const f = b.files.find(x => x.path.startsWith('share/'));
    const inc = raw.subarray(f.offset, f.offset + f.size);
    const line = Buffer.from(';; VERSION-TWO');
    if (inc.indexOf(10) < line.length) throw new Error('cannot change ' + f.path);
    line.copy(inc);
    inc.fill(0x20, line.length, inc.indexOf(10));
    f.sha256 = sha(inc);
    const gz = zlib.gzipSync(raw, { level: 9 });
    b.gzSize = gz.length;
    files.set('v2/' + b.rawBundle, raw);
    files.set('v2/' + b.bundle, gz);
  }
  for (const b of Object.values(m.builds)) {
    const gz = Buffer.from(bundles.get(b.bundle));
    gz[gz.length >> 1] ^= 0xff;
    files.set('bad-gz/' + b.bundle, gz);
    files.set('big-gz/' + b.bundle, zlib.gzipSync(Buffer.concat([bundles.get(b.rawBundle), Buffer.alloc(1 << 20)])));
    for (const v of ['bad-gz/', 'big-gz/']) files.set(v + b.rawBundle, bundles.get(b.rawBundle));
  }
  files.set('bad-gz/manifest.json', json(m));
  files.set('big-gz/manifest.json', json(m));
  files.set('v2/manifest.json', json(v2));
  files.set('bad-abi/manifest.json', json(badAbi));
  files.set('bad-sha/manifest.json', json(badSha));
  files.set('unresolved/manifest.json', json(unres));
  const clash = JSON.parse(JSON.stringify(m));
  for (const b of Object.values(clash.builds)) {
    const f = b.files.find(x => x.path.startsWith('share/'));
    b.files.push({ path: f.path + '/x.scm', offset: 0, size: 0, sha256: sha(Buffer.alloc(0)) });
  }
  files.set('clash/manifest.json', json(clash));
  files.set('copy/manifest.json', json(Object.assign({}, m, { name: 'wasm-test-copy' })));
  files.set('hang/manifest.json', json(m));
  for (const [n, d] of bundles) { files.set('clash/' + n, d); files.set('copy/' + n, d); }
  return { manifest: m, files, renamed, clashPath: Object.values(clash.builds)[0].files.find(x => x.path.startsWith('share/')).path };
})();
// the paths of the requests each server had, for "nothing was fetched"
const requests = [], otherRequests = [];
let otherBase = null;
const hung = [];                        // the requests of hang/'s bundles

function servePackage(u, res, cors) {
  let k = null;
  try { k = decodeURIComponent(u.pathname).replace(/^\/packages\//, ''); } catch (e) { /* a bare "%" */ }
  if (k && k.startsWith('hang/') && k !== 'hang/manifest.json') {
    hung.push(res);
    res.on('close', () => { res.gone = true; });
    return;
  }
  const d = k && testPackage && testPackage.files.get(k);
  if (!d) { res.writeHead(404, cors ? { 'Access-Control-Allow-Origin': '*' } : {}); res.end('not found'); return; }
  res.writeHead(200, Object.assign({ 'Content-Type': TYPES[path.extname(k)] || 'application/octet-stream' },
                                   cors ? { 'Access-Control-Allow-Origin': '*' } : {}));
  res.end(d);
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  requests.push(u.pathname + u.search);
  if (u.pathname.startsWith('/packages/')) { servePackage(u, res, false); return; }
  if (u.pathname === '/index-origins.html') {
    const h = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8')
      .replace("connect-src 'self' ", "connect-src 'self' " + otherBase.replace(/\/$/, '') + ' ');
    res.writeHead(200, { 'Content-Type': TYPES['.html'] });
    res.end(h);
    return;
  }
  const p = path.join(webDir, path.normalize(decodeURIComponent(u.pathname)).replace(/^([/\\])+/, '') || 'index.html');
  const f = p.endsWith(path.sep) ? path.join(p, 'index.html') : p;
  if (!f.startsWith(webDir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/';
// another origin (another port): the packages only
const otherServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  otherRequests.push(u.pathname);
  if (u.pathname.startsWith('/packages/')) servePackage(u, res, true);
  else { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => otherServer.listen(0, '127.0.0.1', r));
otherBase = 'http://127.0.0.1:' + otherServer.address().port + '/';

let failures = 0, passes = 0;
async function check(name, f) {
  try {
    await f();
    passes++;
    console.log('ok - ' + name);
  } catch (e) {
    failures++;
    console.log('not ok - ' + name + '\n  ' + String((e && e.message) || e).split('\n').join('\n  '));
  }
}
function assert(c, msg) { if (!c) throw new Error('assertion failed: ' + msg); }

// WebAssembly.validate rejecting the page's probe for a feature (see
// PROBES in repl.js), as in an engine without it: a memory section
// declaring a 64-bit memory (flags 0x04 or 0x05), a try_table, or a
// legacy try ("legacy").
async function lackFeature(page, feature) {
  await page.addInitScript(feature => {
    const lacks = b => {
      for (let i = 8; i + 3 < b.length; i++) {
        if (feature === 'memory64' && b[i] === 0x05 && b[i + 2] === 0x01 && (b[i + 3] & ~1) === 0x04) return true;
        if (feature === 'exnref' && b[i] === 0x1f && b[i + 1] === 0x40 && b[i + 2] === 0x00 && b[i + 3] === 0x0b) return true;
        if (feature === 'legacy' && b[i] === 0x06 && b[i + 1] === 0x40 && b[i + 2] === 0x0b && b[i + 3] === 0x0b) return true;
      }
      return false;
    };
    const validate = WebAssembly.validate;
    WebAssembly.validate = function (bytes) {
      if (lacks(new Uint8Array(bytes.buffer || bytes))) return false;
      return validate.apply(this, arguments);
    };
  }, feature);
}
// The page and the notebook are locked out (file://, no memory64, ...):
// nothing that would start an interpreter may look enabled.
async function assertLockedOut(f, what) {
  assert(await f.isDisabled('#line'), what + ': input disabled');
  assert(await f.isDisabled('#restart'), what + ': Restart disabled');
  assert(await f.isHidden('#notice-restart'), what + ': no Restart in the notice');
  assert(await f.isDisabled('#compile'), what + ': Compile disabled');
  assert(await f.isDisabled('#upload-btn'), what + ': Upload disabled');
  assert(await f.getAttribute('#nb-menu [data-act="upload"]', 'aria-disabled') === 'true',
         what + ': the notebook\'s Upload disabled');
  assert(await f.isDisabled('#nb-run-all'), what + ': Run all disabled');
  assert(await f.isDisabled('#nb-restart'), what + ': Restart kernel disabled');
  assert(await f.getAttribute('#nb-menu [data-act="restart-run"]', 'aria-disabled') === 'true',
         what + ': Restart & run all disabled');
  // a forced click does nothing either
  const notice = await f.textContent('#notice-text');
  await f.click('#restart', { force: true });
  await new Promise(r => setTimeout(r, 300));
  assert(await f.$eval('#status', e => e.dataset.state) === 'error', what + ': still unavailable after Restart');
  assert(await f.textContent('#notice-text') === notice, what + ': notice unchanged');
  // nor does an upload (the input is still there for a drop)
  await f.setInputFiles('#upload', { name: 'up.scm', mimeType: 'text/plain', buffer: Buffer.from('(define up 1)\n') });
  await new Promise(r => setTimeout(r, 300));
  assert(!/uploaded/.test(await f.textContent('#term')), what + ': no upload: ' + await f.textContent('#term'));
}

// the notebook in the lockout: a short status, the whole message (with
// what to do) in its notice; Run starts nothing and keeps it so
async function assertNotebookLockedOut(f, what, re) {
  await f.setViewportSize({ width: 320, height: 640 });
  await f.click('#tab-notebook');
  const notice = async () => f.textContent('#nb-notice-text');
  assert(re.test(await notice()), what + ': nb notice: ' + await notice());
  await f.locator('#nb-cells > li[data-type="code"] .nb-src').first().press('Shift+Enter');
  await new Promise(r => setTimeout(r, 500));
  assert(!f.workers().length, what + ': no worker: ' + f.workers().map(w => w.url()));
  assert(await f.textContent('#nb-status-text') === 'unavailable', what + ': status: ' + await f.textContent('#nb-status-text'));
  assert(re.test(await notice()) && await f.isVisible('#nb-notice'), what + ': nb notice after Run: ' + await notice());
  const panel = await f.$eval('#panel-notebook', e => [e.scrollWidth, e.clientWidth]);
  assert(panel[0] <= panel[1], what + ': the notebook scrolls sideways: ' + panel);
}

async function runBrowser(name) {
  const browser = await pw[name].launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  // Firefox warns once per module compiled with legacy exception handling
  // ("The WebAssembly exception handling 'try' instruction is deprecated")
  const legacyEh = [];
  const isLegacyEh = m => m.type() === 'warning' && /exception handling 'try' instruction is deprecated/.test(m.text());
  page.on('console', m => {
    if (m.type() === 'error') errors.push('console: ' + m.text());
    if (isLegacyEh(m)) legacyEh.push(m.text());
  });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('worker', w => { if (typeof w.on === 'function') w.on('console', m => {
    if (m.type() === 'error') errors.push('worker console: ' + m.text());
    if (isLegacyEh(m)) legacyEh.push(m.text());
  }); });
  page.on('requestfailed', r => errors.push('request failed: ' + r.url()));
  const mainWasm = [];
  page.on('request', r => { if (/\.wasm(\?|$)/.test(r.url())) mainWasm.push(r.url()); });

  const P = name + ': ';
  const term = () => page.$eval('#term', e => e.textContent);
  const status = () => page.$eval('#status', e => e.dataset.state);
  const waitStatus = (st, timeout = 20000) =>
    page.waitForFunction(s => document.getElementById('status').dataset.state === s, st, { timeout });
  const waitTerm = (re, timeout = 20000) =>
    page.waitForFunction(([src, fl]) => new RegExp(src, fl).test(document.getElementById('term').textContent),
                         [re.source, re.flags], { timeout });
  // text after the last mark, so earlier output never satisfies a check
  let markAt = 0;
  const mark = async () => { markAt = (await term()).length; };
  const since = async () => (await term()).slice(markAt);
  const waitSince = (re, timeout = 20000) =>
    page.waitForFunction(([src, fl, at]) => new RegExp(src, fl).test(document.getElementById('term').textContent.slice(at)),
                         [re.source, re.flags, markAt], { timeout });
  async function enter(text) {
    await mark();
    await page.fill('#line', text);
    await page.press('#line', 'Enter');
  }
  async function evalTo(text, re) {
    await enter(text);
    await waitSince(re);
    await waitStatus('ready');
  }

  await check(P + 'page loads and the REPL becomes ready', async () => {
    const t0 = Date.now();
    await page.goto(base + 'index.html');
    assert(await page.title() === 'CHICKEN Scheme REPL', 'title');
    await waitStatus('ready', 60000);
    await waitTerm(/CHICKEN[\s\S]*#;1> $/);
    console.log('  # ready after ' + (Date.now() - t0) + ' ms');
  });

  await check(P + '(+ 1 2) and Enter gives 3', async () => {
    await evalTo('(+ 1 2)', /\n3\n#;\d+> $/);
    assert(/#;1> \(\+ 1 2\)\n/.test(await term()), 'input echoed after the prompt');
  });

  await check(P + `the REPL runs the ${arch} build`, async () => {
    const want = arch === 'wasm64' ? '(wasm64 #t 4611686018427387903)' : '(wasm32 #f 1073741823)';
    await evalTo('(import (chicken platform) (chicken fixnum))', /#;\d+> $/);
    await evalTo('(list (machine-type) (feature? #:64bit) most-positive-fixnum)', /\n\(.*\)\n#;\d+> $/);
    assert((await since()).includes('\n' + want + '\n'), 'got: ' + await since());
  });

  // the modules of a build: beside the page for its first one, else in
  // the directory named after its architecture
  const dirOf = a => (a === builds[0].arch ? '' : a + '/');
  const fromDir = (urls, a) => urls.every(u => new URL(u, base).pathname.startsWith('/' + dirOf(a) + 'chicken-') &&
                                         new URL(u, base).pathname.split('/').length === (dirOf(a) ? 3 : 2));

  if (dual) await check(P + `two builds: the page runs ${arch}, shows it, and loads only its modules`, async () => {
    assert(await page.evaluate(() => ChickenPage.ARCH) === arch, 'ChickenPage.ARCH');
    assert(await page.isVisible('#arch') && await page.textContent('#arch') === arch, 'chip: ' + await page.textContent('#arch'));
    assert(mainWasm.length && fromDir(mainWasm, arch), 'wasm fetched: ' + mainWasm.join(' '));
    const ws = page.workers().map(w => w.url()).filter(u => /repl-worker/.test(u));
    assert(ws.length === 1 && (dirOf(arch) ? new URL(ws[0], base).searchParams.get('dir') === dirOf(arch)
                                         : !new URL(ws[0], base).searchParams.has('dir')), 'worker ' + ws);
    assert(!/running the|ignoring/.test(await term()), 'no note about the choice: ' + (await term()).slice(0, 300));
  });

  await check(P + 'multi-line input with Shift+Enter', async () => {
    await mark();
    await page.fill('#line', '(define (sq x)');
    await page.press('#line', 'Shift+Enter');
    await page.keyboard.type('(* x x))');
    assert((await page.inputValue('#line')).includes('\n'), 'newline inserted');
    await page.press('#line', 'Enter');
    await waitStatus('ready');
    await evalTo('(sq 12)', /\n144\n/);
  });

  await check(P + 'history: ArrowUp recalls the last input', async () => {
    await page.focus('#line');
    await page.press('#line', 'ArrowUp');
    assert(await page.inputValue('#line') === '(sq 12)', 'got ' + JSON.stringify(await page.inputValue('#line')));
    await page.press('#line', 'ArrowDown');
    assert(await page.inputValue('#line') === '', 'back to the empty draft');
  });

  await check(P + 'errors go to stderr, styled', async () => {
    await evalTo('(car 1)', /bad argument type/);
    assert(await page.$eval('#term', e => [...e.querySelectorAll('.err')].some(s => /bad argument type/.test(s.textContent))),
           'error text in an .err span');
  });

  await check(P + 'Stop during an endless loop gives user interrupt', async () => {
    await enter('(let loop () (loop))');
    await waitStatus('running');
    await page.waitForTimeout(300);
    const t = Date.now();
    await page.click('#stop');
    await waitSince(/user interrupt/, 5000);
    await waitStatus('ready');
    console.log('  # stopped in ' + (Date.now() - t) + ' ms');
    await evalTo('(+ 2 2)', /\n4\n/);
  });

  await check(P + 'Esc stops too', async () => {
    await enter('(let loop ((i 0)) (loop (+ i 1)))');
    await waitStatus('running');
    await page.press('#line', 'Escape');
    await waitSince(/user interrupt/, 5000);
    await waitStatus('ready');
  });

  await check(P + 'a lazy stream prints as it arrives: Pause, Next (Enter), Go on, Stop', async () => {
    const shown = () => page.evaluate(() => ['lazy-pause', 'lazy-next', 'lazy-go']
      .filter(id => !document.getElementById(id).hidden).join(','));
    await evalTo('(define (nats n) (delay (cons n (nats (+ n 1)))))', /#;\d+> $/);
    await evalTo('(delay (list 1 (delay (cons 2 3)) (delay 4)))', /\n\(1 \(2 \. 3\) #<promise 4>\)\n#;\d+> $/);
    assert(await shown() === '', 'no controls at the prompt');
    await enter('(nats 0)');
    await waitSince(/\(0 1 2 3/);
    await page.waitForFunction(() => !document.getElementById('lazy-pause').hidden);
    await page.click('#lazy-pause');
    await waitStatus('waiting');
    assert(await page.textContent('#status-text') === 'paused', 'status: ' + await page.textContent('#status-text'));
    assert(await shown() === 'lazy-next,lazy-go', 'paused controls: ' + await shown());
    const t0 = await term();
    await page.waitForTimeout(300);
    assert(await term() === t0, 'no output while paused');
    await page.press('#line', 'Enter');   // on an empty line: Next
    await page.waitForFunction(n => document.getElementById('term').textContent.length > n, t0.length);
    await waitStatus('waiting');
    const t1 = await term();
    assert(/^ \d+$/.test(t1.slice(t0.length)), 'one element: ' + JSON.stringify(t1.slice(t0.length)));
    await page.click('#lazy-next');
    await page.waitForFunction(n => document.getElementById('term').textContent.length > n, t1.length);
    await page.click('#lazy-go');
    await page.waitForFunction(n => document.getElementById('term').textContent.length > n + 500, t1.length);
    assert(await shown() === 'lazy-pause', 'going: ' + await shown());
    await mark();
    await page.click('#stop');
    await waitSince(/ \.\.\.\)\n#;\d+> $/, 5000);
    await waitStatus('ready');
    assert(!/interrupt|Error/.test(await since()), 'Stop is no error: ' + await since());
    assert(await shown() === '', 'no controls after it');
    await evalTo('(+ 2 3)', /\n5\n/);
  });

  // The worker answers a Stop at once, often within the same tick of a
  // coarse clock (1 ms in Firefox): that must not count as no answer.
  await check(P + 'Esc and Stop at an idle prompt keep the state', async () => {
    await evalTo('(define kept 42)', /#;\d+> $/);
    for (const how of ['Esc', 'Stop']) {
      await mark();
      if (how === 'Esc') await page.press('#line', 'Escape'); else await page.click('#stop');
      await page.waitForTimeout(3600);    // past the 3 s watchdog
      assert(!/restarted/.test(await since()), how + ': restarted: ' + (await since()).slice(-300));
      await evalTo('kept', /\n42\n/);
    }
  });

  await check(P + 'Stop in a long non-yielding primitive restarts the worker', async () => {
    // bignum expt runs in library code with interrupts disabled: no slices,
    // no messages, so the 3 s liveness watchdog replaces the worker
    await enter('(define big (expt 7 6000000))');
    await waitStatus('running');
    await page.waitForTimeout(300);
    const t = Date.now();
    await page.click('#stop');
    await waitSince(/interpreter restarted \(state lost\)[\s\S]*#;1> $/, 20000);
    await waitStatus('ready');
    const ms = Date.now() - t;
    console.log('  # replaced in ' + ms + ' ms');
    assert(ms >= 2900, 'not before the 3 s watchdog');
    await evalTo('(+ 5 5)', /\n10\n/);
  });

  await check(P + 'Stop after a sleep, in a non-yielding primitive, restarts the worker', async () => {
    // the page last heard "sleeping": the slice that woke up is in the
    // primitive, and reports nothing
    await enter('(begin (sleep 1) (define big (expt 7 60000000)))');
    await waitStatus('sleeping', 3000);
    await page.waitForTimeout(1500);
    const t = Date.now();
    await page.click('#stop');
    await waitSince(/interpreter restarted \(state lost\)[\s\S]*#;1> $/, 20000);
    await waitStatus('ready');
    const ms = Date.now() - t;
    assert(ms >= 2900, 'not before the 3 s watchdog: ' + ms);
    await evalTo('(+ 5 6)', /\n11\n/);
  });

  await check(P + 'sleep shows the sleeping state and returns', async () => {
    await enter('(sleep 1) (print \'woke)');
    await waitStatus('sleeping', 3000);
    await waitSince(/woke\n/, 5000);
    await waitStatus('ready');
  });

  // the JavaScript bridge (webjs.scm): JavaScript runs in the worker
  await check(P + 'JavaScript: the worker keeps its own globals out of reach', async () => {
    await evalTo('(import js)', /#;\d+> $/);
    await evalTo('(js->list (js-eval "[typeof indexedDB, typeof caches, typeof Worker, typeof BroadcastChannel, ' +
                 'typeof navigator.storage, typeof postMessage, typeof navigator.storageBuckets, ' +
                 'typeof webkitRequestFileSystem, typeof webkitRequestFileSystemSync, ' +
                 'typeof webkitResolveLocalFileSystemURL, typeof webkitResolveLocalFileSystemSyncURL]"))',
                 /\n\(("undefined" ?){11}\)\n#;\d+> $/);
    await evalTo('(js-eval "1 + 1")', /\n2\n#;\d+> $/);           // eval is allowed in the worker
    // what user JavaScript dispatches is no message of the page's: a
    // second csi would end the session with its exit
    await evalTo('(js-eval "dispatchEvent(new MessageEvent(\'message\', {data: {type: \'init\', ' +
                 'args: [\'-n\', \'-e\', \'(exit 7)\']}})); onmessage === null")', /\n#t\n#;\d+> $/);
    await page.waitForTimeout(1000);
    await evalTo('(+ 1 2)', /\n3\n#;\d+> $/);
    assert(await status() === 'ready', 'status ' + await status());
  });

  await check(P + 'JavaScript: an uncaught exception is reported in the transcript; the REPL goes on', async () => {
    const e0 = errors.length;
    await enter('(js-eval "setTimeout(() => { throw new Error(\'x\') }, 0)")');
    await waitSince(/Uncaught Error: x/, 5000);
    await page.waitForTimeout(200);
    assert(await status() === 'ready', 'status ' + await status());
    assert(errors.length === e0, 'no new console error: ' + errors.slice(e0).join('\n'));
    await evalTo('(+ 1 2)', /\n3\n#;\d+> $/);
  });

  await check(P + 'JavaScript: js-await shows awaiting, then the value', async () => {
    await enter('(js-await (js-eval "new Promise(r => setTimeout(() => r(\'done\'), 1000))"))');
    await waitStatus('sleeping', 3000);
    assert(await page.textContent('#status-text') === 'awaiting', 'text ' + await page.textContent('#status-text'));
    await waitSince(/\n"done"\n#;\d+> $/, 5000);
    await waitStatus('ready');
  });

  // the REPL's ,js (webjs.scm), and output at the prompt (repl.js)
  await check(P + 'REPL: ,js prints the value; names persist', async () => {
    await evalTo(',js const r1 = 20', /#;\d+> $/);
    await evalTo(',js r1 + 1', /\n21\n#;\d+> $/);
    assert(await status() === 'ready', 'status ' + await status());
  });

  await check(P + 'REPL: callback output at the prompt: the prompt comes again; status ready; input after it is a prompt input', async () => {
    await evalTo(",js setTimeout(() => console.log('late'), 300)", /\n#;\d+> $/);
    await waitSince(/\n#;\d+> \nlate\n#;\d+> $/, 5000);
    await waitStatus('ready');
    await evalTo('(import js) (begin (js-call (js-eval "f => setTimeout(f, 300)") (lambda () (print "cb"))) (void))',
                 /#;\d+> $/);
    await waitSince(/\ncb\n#;\d+> $/, 5000);
    await waitStatus('ready');
    assert(await page.textContent('#status-text') === 'ready', 'text ' + await page.textContent('#status-text'));
    // typed at the prompt printed again
    await evalTo('(+ 1 2)', /\n3\n#;\d+> $/);
    assert(/\ncb\n#;\d+> \(\+ 1 2\)\n3\n#;\d+> $/.test(await term()), 'after the prompt: ' + (await term()).slice(-80));
  });

  await check(P + "REPL: a looping callback shows 'running callback'; Stop ends it", async () => {
    await page.evaluate(() => {
      window.__replTexts = [];
      const t = document.getElementById('status-text');
      new MutationObserver(() => window.__replTexts.push(t.textContent))
        .observe(t, { childList: true, characterData: true, subtree: true });
    });
    await evalTo('(js-call (js-eval "f => setTimeout(f, 100)") (lambda () (let loop () (loop))))', /\n#;\d+> $/);
    await page.waitForFunction(() => window.__replTexts.includes('running callback'), null, { timeout: 5000 });
    assert(await status() === 'running' && !await page.isDisabled('#stop'), 'running, Stop enabled');
    await page.click('#stop');
    await waitSince(/user interrupt[\s\S]*#;\d+> $/, 5000);
    await waitStatus('ready');
    await evalTo('(+ 2 2)', /\n4\n#;\d+> $/);
  });

  await check(P + 'REPL: a multi-line ,js with Shift+Enter', async () => {
    await mark();
    await page.fill('#line', ',js function g2(x) {\n  return x + 1\n}');
    await page.press('#line', 'Enter');
    await waitSince(/\n}\n#;\d+> $/);
    await waitStatus('ready');
    await evalTo(',js g2(1)', /\n2\n#;\d+> $/);
  });

  await check(P + "REPL: a timer's log and error come as one batch: one prompt after both", async () => {
    await evalTo(",js setTimeout(() => { console.log('working'); throw new Error('boom') }, 300), undefined", /\n#;\d+> $/);
    await waitSince(/\n#;\d+> \nworking\nUncaught Error: boom\n[\s\S]*\n#;\d+> $/, 5000);
    await page.waitForTimeout(200);
    const after = (await since()).slice((await since()).lastIndexOf('\nworking\n'));
    assert((after.match(/#;\d+> /g) || []).length === 1, 'one prompt: ' + JSON.stringify(after));
    await waitStatus('ready');
  });

  await check(P + 'REPL: a top-level "const self" leaves the timers working', async () => {
    await evalTo(',js const self = {a: 1}', /#;\d+> $/);
    await evalTo(",js setTimeout(() => console.log('tick self'), 50), queueMicrotask(() => console.log('micro self')), 'set'",
                 /\n"set"\n/);
    await waitSince(/tick self\n#;\d+> $/, 5000);
    assert(/micro self/.test(await since()) && !/Illegal invocation/.test(await since()), 'timers: ' + JSON.stringify(await since()));
    await evalTo(',js self = globalThis, 1', /\n1\n#;\d+> $/);
  });

  await check(P + 'REPL: the hints show ,js and (import js)', async () => {
    const t = await page.$eval('#panel-repl .hints', e => e.textContent);
    assert(t.includes(',js') && t.includes('(import js)'), 'hints: ' + t);
  });

  // (what index.html had before engine-page.js gave it)
  await check(P + 'REPL: engine-page.js gives the console its ids, placeholder and hints, and ChickenPage its engine', async () => {
    const r = await page.evaluate(() => {
      const E = window.ChickenEnginePage, tab = document.getElementById(E.ids.consoleTab);
      const panel = document.getElementById(E.ids.consolePanel);
      return { same: ChickenPage.engine === E && WasmWeb.plugin === E,
               ids: [tab.id, tab.getAttribute('aria-controls'), panel.id, panel.getAttribute('aria-labelledby'),
                     document.querySelector('[role="tab"]').id],
               placeholder: document.getElementById('line').placeholder,
               hints: panel.querySelector('.hints').innerHTML,
               keys: Object.keys(localStorage).filter(k => !k.startsWith(E.storagePrefix)) };
    });
    assert(r.same, 'the engine');
    assert(r.ids.join() === 'tab-repl,panel-repl,panel-repl,tab-repl,tab-repl', 'ids: ' + r.ids);
    assert(r.placeholder === 'Type an expression', 'placeholder: ' + r.placeholder);
    const HINTS = '<kbd>Enter</kbd> evaluates, <kbd>Shift</kbd>+<kbd>Enter</kbd> adds a line, <kbd>Esc</kbd> or ' +
      '<kbd>Ctrl</kbd>+<kbd>C</kbd> stops (a lazy stream being printed too: <kbd>Enter</kbd> on an empty ' +
      'line pauses it, then gets its next element), <kbd>Ctrl</kbd>+<kbd>D</kbd> ends input, ' +
      '<kbd>↑</kbd>/<kbd>↓</kbd> recall history. Uploaded files load with <code>,l name</code>. ' +
      '<code>(import js)</code> calls the worker\'s JavaScript, as in <code>(js-call (js-global "Math.max") ' +
      '1 2)</code>; <code>,js 1 + 2</code> evaluates a line of JavaScript. <kbd>Ctrl</kbd>+<kbd>S</kbd> ' +
      'saves the session in this browser (Saved).';
    assert(r.hints === HINTS, 'hints: ' + r.hints);
    assert(!r.keys.length, 'storage keys of another prefix: ' + r.keys);
  });

  // (the old global names stay, as the same objects, until they go;
  // ChickenPage is WasmWeb.page with unavailable and unavailableDetail
  // as the values, which WasmWeb.page's functions give)
  await check(P + 'REPL: the page\'s scripts meet in WasmWeb: its modules, plugin, page and extensions, also under their old names', async () => {
    const r = await page.evaluate(() => {
      const W = window.WasmWeb, C = window.ChickenPage;
      const OLD = { States: 'ChickenWebStates', SessionStore: 'ChickenSessionStore', PackageCheck: 'ChickenPackageCheck',
                    JsLexer: 'ChickenJsLexer', NotebookLib: 'ChickenNotebookLib', PercentFormat: 'ChickenPercentFormat',
                    LangJs: 'ChickenLangJs', NotebookKernel: 'ChickenNotebookKernel', plugin: 'ChickenEnginePage' };
      const UNAV = ['unavailable', 'unavailableDetail'];
      const kind = (o, k) => { const d = Object.getOwnPropertyDescriptor(o, k); return d.get ? 'get' : typeof d.value; };
      return { keys: Object.keys(W).sort(), extensions: Object.keys(W.extensions).sort(),
               notSame: Object.entries(OLD).filter(([k, o]) => !(W[k] && W[k] === window[o])).map(([k]) => k),
               extSame: W.extensions.saves === window.ChickenSaves && W.extensions.packages === window.ChickenPackages,
               frozen: [W.plugin, W.page, C, W.extensions.saves, W.extensions.packages].every(Object.isFrozen),
               facade: [C !== W.page, Object.keys(C).join() === Object.keys(W.page).join(),
                        Object.keys(W.page).filter(k => !UNAV.includes(k)).every(k => C[k] === W.page[k])],
               kinds: UNAV.map(k => kind(W.page, k) + ':' + kind(C, k)),
               values: UNAV.map(k => [W.page[k](), C[k]]) };
    });
    assert(r.keys.join() === 'JsLexer,LangJs,NotebookKernel,NotebookLib,PackageCheck,PercentFormat,SessionStore,States,' +
           'extensions,page,plugin,register', 'WasmWeb: ' + r.keys);
    assert(r.extensions.join() === 'packages,saves', 'extensions: ' + r.extensions);
    assert(!r.notSame.length, 'not under their old names: ' + r.notSame);
    assert(r.extSame, 'the extensions are ChickenSaves and ChickenPackages');
    assert(r.frozen, 'frozen');
    assert(r.facade.join() === 'true,true,true', 'ChickenPage is WasmWeb.page\'s facade: ' + r.facade);
    assert(r.kinds.join() === 'function:get,function:get', 'unavailable and unavailableDetail: ' + r.kinds);
    assert(JSON.stringify(r.values) === '[[null,null],[null,null]]', 'nothing is unavailable: ' + JSON.stringify(r.values));
  });

  await check(P + 'REPL: straighten quotes leaves ,js alone', async () => {
    const quotes = async on => {
      await page.click('#settings-btn');
      await page.waitForSelector('#settings[open]');
      if (on) await page.check('#set-quotes'); else await page.uncheck('#set-quotes');
      await page.click('#settings .actions .btn.primary');
      await page.waitForFunction(() => !document.getElementById('settings').open);
      await waitStatus('ready', 60000);
      await waitTerm(/#;1> $/);
    };
    await quotes(true);
    try {
      await evalTo(",js 'don’t'.length", /\n5\n#;\d+> $/);
      await evalTo('(string-length “ab”)', /\n2\n#;\d+> $/);
    } finally { await quotes(false); }
  });

  await check(P + 'upload a file and load it with ,l', async () => {
    await mark();
    await page.setInputFiles('#upload', { name: 'up.scm', mimeType: 'text/plain',
                                          buffer: Buffer.from('(define up-val 99)\n(print "loaded up")\n') });
    await waitSince(/uploaded up\.scm .*,l up\.scm/);
    await evalTo(',l up.scm', /loaded up\n/);
    await evalTo('up-val', /\n99\n/);
  });

  // (the engine's words: formatNote, uploadHint; packages.js says what a
  // package holds)
  await check(P + 'REPL: the notes of an upload, and of what a package holds, exactly', async () => {
    await mark();
    await page.setInputFiles('#upload', { name: 'exact.scm', mimeType: 'text/plain', buffer: Buffer.from('(define ex 1)\n') });
    await waitSince(/exact\.scm\n/);
    const t = await since();
    assert(/(^|\n); uploaded exact\.scm \(14 bytes\) — load it with ,l exact\.scm\n$/.test(t), 'upload note: ' + JSON.stringify(t));
    const r = await page.evaluate(() => {
      const pk = WasmWeb.page.packages;
      if (!pk) return null;
      const egg = name => ({ name, version: null });
      return [pk.contents({ eggs: [] }), pk.contents({ eggs: [egg('a'), egg('b')] }),
              pk.contents({ eggs: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(egg) })];
    });
    assert(JSON.stringify(r) === JSON.stringify(['', ' (eggs: a, b)', ' (eggs: a, b, c, d, e and 2 more)']),
           'contents: ' + JSON.stringify(r));
  });

  await check(P + 'long output streams and stays capped', async () => {
    await enter('(let loop ((i 0)) (when (< i 30000) (print i) (loop (+ i 1))))');
    await waitSince(/\n29999\n#;\d+> $/, 60000);
    await waitStatus('ready');
    const n = await page.$eval('#term', e => e.textContent.split('\n').length);
    assert(n <= 20001, 'terminal capped at 20000 lines, has ' + n);
    // At the cap, new output trims the start of the terminal, which
    // would move the text after a mark(): start afresh.
    await page.click('#clear');
    await evalTo('(+ 1 1)', /\n2\n/);
  });

  if (shots) {
    fs.mkdirSync(shots, { recursive: true });
    await page.click('#clear');
    await evalTo('(import (chicken string))', /#;\d+> $/);
    await evalTo('(define (fact n) (if (= n 0) 1 (* n (fact (- n 1)))))', /#;\d+> $/);
    await evalTo('(fact 30)', /265252859812191058636308480000000/);
    await evalTo('(string-intersperse \'("a" "b" "c") ", ")', /"a, b, c"/);
    await evalTo('(map (lambda (x) (* x x)) \'(1 2 3 4 5))', /\(1 4 9 16 25\)/);
    await evalTo('(vector-ref (vector 1 2) 5)', /out of range/);
    await page.fill('#line', '(let loop ((i 0))');
    await page.mouse.move(0, 0);
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(400);             // let colour transitions finish
      await page.screenshot({ path: path.join(shots, `${name}-repl-${scheme}-desktop.png`) });
      await page.setViewportSize({ width: 360, height: 740 });
      await page.screenshot({ path: path.join(shots, `${name}-repl-${scheme}-360.png`) });
    }
    await page.fill('#line', '');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  await check(P + 'Restart gives a fresh prompt; uploads survive', async () => {
    await mark();
    await page.click('#restart');
    await waitSince(/restarting[\s\S]*CHICKEN[\s\S]*#;1> $/, 60000);
    await waitStatus('ready');
    await evalTo('(begin (load "up.scm") up-val)', /\n99\n/);
  });

  await check(P + '(exit 7) shows the exit and offers Restart', async () => {
    await enter('(exit 7)');
    await waitStatus('exited');
    await waitSince(/process exited \(code 7\)/);
    assert(await page.isVisible('#notice-restart'), 'restart offered');
    assert(await page.isDisabled('#line'), 'input disabled');
    await mark();
    await page.click('#notice-restart');
    await waitStatus('ready', 60000);
    await waitSince(/#;1> $/);
    assert(!(await page.isVisible('#notice')), 'notice hidden again');
  });

  await check(P + 'Ctrl+D at the prompt asks, then ends the session', async () => {
    let asked = '';
    page.once('dialog', d => { asked = d.message(); d.accept(); });
    await mark();
    await page.focus('#line');
    await page.press('#line', 'Control+d');
    await waitStatus('exited');
    await waitSince(/session ended/);
    assert(asked === 'End session?', 'confirmation asked: ' + JSON.stringify(asked));
    await page.click('#notice-restart');
    await waitStatus('ready', 60000);
  });

  await check(P + 'output without newlines stays capped', async () => {
    await page.click('#clear');
    await enter('(let loop ((i 0)) (when (< i 3000) (display (make-string 1000 #\\x)) (loop (+ i 1))))');
    await waitSince(/#;\d+> $/, 120000);
    await waitStatus('ready');
    const n = await page.$eval('#term', e => e.textContent.length);
    assert(n <= 2000100, 'terminal capped at 2000000 characters, has ' + n);
    await page.click('#clear');
  });

  await check(P + 'REPL: Ctrl+L and Clear keep the prompt csi waits at; not while it runs', async () => {
    await evalTo('(define cleared 5)', /#;\d+> $/);
    for (const how of ['Ctrl+L', 'Clear']) {
      const prompt = /#;\d+> $/.exec(await term())[0];
      if (how === 'Ctrl+L') { await page.focus('#line'); await page.keyboard.press('Control+l'); }
      else await page.click('#clear');
      await page.waitForFunction(p => document.getElementById('term').textContent === p, prompt, { timeout: 5000 });
      // the next input follows it, as if typed there
      await evalTo('cleared', /\n5\n#;\d+> $/);
      assert(new RegExp('^' + prompt + 'cleared\\n5\\n#;\\d+> $').test(await term()), how + ': ' + JSON.stringify(await term()));
    }
    // while csi runs there is no prompt to keep: it comes when csi is done
    await enter('(begin (sleep 1) (print "late"))');
    await waitStatus('sleeping', 3000);
    await page.click('#clear');
    assert(await term() === '', 'cleared while running: ' + JSON.stringify(await term()));
    await waitTerm(/^late\n#;\d+> $/, 5000);
    await waitStatus('ready');
  });

  // A page in a background tab gets no animation frames, so its output is
  // never rendered: "frozen" stops the frames, "hidden" also makes the
  // page hidden as the browser does (document.hidden, visibilitychange),
  // "visible" restores both and runs the frames held.
  async function visibility(how) {
    await page.evaluate(how => {
      const w = window;
      if (!w.heldFrames) { w.heldFrames = []; w.realFrame = w.requestAnimationFrame; }
      const was = document.hidden;
      if (how === 'visible') {
        delete document.hidden;
        delete document.visibilityState;
        w.requestAnimationFrame = w.realFrame;
        for (const f of w.heldFrames.splice(0)) w.realFrame.call(w, f);
      } else {
        w.requestAnimationFrame = f => w.heldFrames.push(f);
        if (how === 'hidden') {
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        }
      }
      if (document.hidden !== was) document.dispatchEvent(new Event('visibilitychange'));
    }, how);
  }
  // 40000 lines, 3.2 MB: the worker pauses csi at 1 MB unacked
  const flood = '(let loop ((i 0)) (when (< i 40000) (print (make-string 79 #\\y)) (loop (+ i 1))))';
  async function afterFlood(what) {
    const t = await term();
    // (all the lines the terminal keeps: none lost to the trimming)
    assert(t.length <= 2000100 && t.split('\n').length === 20001, what + ': capped: ' + t.length + ' characters, ' +
           t.split('\n').length + ' lines');
    assert(/(\ny{79}){100}\n#;\d+> $/.test(t), what + ': the end of the output and the prompt: ' + JSON.stringify(t.slice(-200)));
    await page.click('#clear');
  }

  await check(P + 'REPL: a hidden page acks its output: a program printing in a background tab goes on', async () => {
    await page.click('#clear');
    await visibility('hidden');
    try {
      await enter(flood);
      await waitStatus('ready', 60000);
    } finally { await visibility('visible'); }
    await waitTerm(/#;\d+> $/);
    await afterFlood('hidden');
  });

  // long lines: the terminal is capped by its characters, and keeps all
  // of them (what a hidden page keeps of its output is counted right)
  await check(P + 'REPL: a hidden page keeps all the characters the terminal would show of long lines', async () => {
    await page.click('#clear');
    await visibility('hidden');
    try {
      await enter('(let loop ((i 0)) (when (< i 3200) (print (make-string 999 #\\y)) (loop (+ i 1))))');
      await waitStatus('ready', 60000);
    } finally { await visibility('visible'); }
    await waitTerm(/#;\d+> $/);
    const t = await term();
    assert(t.length === 2000000, 'TERM_CHARS of it: ' + t.length);
    assert(/(\ny{999}){100}\n#;\d+> $/.test(t), 'the end of the output and the prompt: ' + JSON.stringify(t.slice(-200)));
    await page.click('#clear');
  });

  await check(P + 'REPL: output not rendered when the page goes hidden is acked then', async () => {
    await page.click('#clear');
    // visible but without frames: nothing is rendered, so nothing acked,
    // and the worker pauses csi
    await visibility('frozen');
    try {
      await enter(flood);
      await page.waitForTimeout(1500);
      assert(await status() === 'running', 'paused while nothing is rendered: ' + await status());
      await visibility('hidden');
      await waitStatus('ready', 60000);
    } finally { await visibility('visible'); }
    await waitTerm(/#;\d+> $/);
    await afterFlood('frozen, then hidden');
  });

  await check(P + 'REPL: a hidden page keeps only what the terminal would show of output alternating stdout and stderr', async () => {
    await page.click('#clear');
    // stdout and stderr alternate, so every line is an output chunk of its
    // own and the cap on a chunk bounds nothing: the nodes of the first
    // frame after it are counted
    await page.evaluate(() => {
      const t = document.getElementById('term');
      window.termFrags = [];
      t.appendChild = function (n) {
        window.termFrags.push(n.childNodes.length);
        return Node.prototype.appendChild.call(this, n);
      };
    });
    try {
      await visibility('hidden');
      try {
        await enter('(let loop ((i 0)) (when (< i 40000) (print (make-string 79 #\\y)) ' +
                    '(display "e\\n" (current-error-port)) (loop (+ i 1))))');
        await waitStatus('ready', 120000);
      } finally { await visibility('visible'); }
      await waitTerm(/#;\d+> $/);
    } finally { await page.evaluate(() => { delete document.getElementById('term').appendChild; }); }
    // 2 MB of it is about 50000 chunks; all of it, 80001
    const most = Math.max(...await page.evaluate(() => window.termFrags));
    assert(most < 60000, 'what was not rendered is trimmed: ' + most + ' nodes at once');
    const t = await term();
    assert(t.length <= 2000100 && t.split('\n').length === 20001, 'capped: ' + t.length + ' characters, ' +
           t.split('\n').length + ' lines');
    assert(/(\ny{79}\ne){100}\n#;\d+> $/.test(t), 'the end of the output and the prompt: ' + JSON.stringify(t.slice(-200)));
    await page.click('#clear');
  });

  await check(P + 'REPL: Ctrl+D answering (read-line) ends that read only: a later exit says its code', async () => {
    await evalTo('(import (chicken io))', /#;\d+> $/);
    await enter('(read-line)');
    await waitStatus('waiting');
    await page.focus('#line');
    await page.press('#line', 'Control+d');              // (no question: it is not at a prompt)
    await waitSince(/#!eof\n#;\d+> $/);
    await waitStatus('ready');
    await enter('(exit)');
    await waitStatus('exited');
    await waitSince(/process exited \(code 0\)/);
    assert(!/session ended/.test(await since()), 'not the end of the session: ' + await since());
    await page.click('#notice-restart');
    await waitStatus('ready', 60000);
  });

  // an EOF that waits in stdin until csi's reader gets it ends the session
  await check(P + 'REPL: Ctrl+D while csi runs, or after an incomplete form, ends the session', async () => {
    for (const [what, input, st] of [['while it runs', '(begin (sleep 2) 42)', 'sleeping'],
                                     ['after an incomplete form', '(+ 1', 'waiting']]) {
      await enter(input);
      await waitStatus(st);
      await page.focus('#line');
      await page.press('#line', 'Control+d');            // (no question: it is not at a prompt)
      await waitStatus('exited');
      await waitSince(/session ended/);
      assert(!/process exited/.test(await since()), what + ': ' + await since());
      await page.click('#notice-restart');
      await waitStatus('ready', 60000);
    }
  });

  await check(P + 'REPL: an upload that a Restart cuts short is for the new interpreter', async () => {
    // csi in a primitive that does not yield: the worker answers nothing
    await enter('(define big (expt 7 6000000))');
    await waitStatus('running');
    await page.waitForTimeout(300);
    await page.setInputFiles('#upload', { name: 'race.scm', mimeType: 'text/plain', buffer: Buffer.from('(define race-val 12)\n') });
    await page.waitForTimeout(500);
    assert(!/race/.test(await since()), 'not written yet: ' + await since());
    await page.click('#restart');
    await waitSince(/; uploaded race\.scm \(21 bytes\), for the new interpreter — load it with ,l race\.scm\n/);
    assert(!/failed/.test(await since()), 'no failure: ' + await since());
    await waitStatus('ready', 60000);
    await evalTo('(begin (load "race.scm") race-val)', /\n12\n/);
  });

  await check(P + 'REPL: a drag over the console\'s children keeps its highlight; files dropped elsewhere are refused', async () => {
    const r = await page.evaluate(() => {
      const box = document.getElementById('console'), bar = document.querySelector('.bar');
      const files = new DataTransfer();
      files.items.add(new File(['x'], 'dragged.txt', { type: 'text/plain' }));
      // whether the page cancelled it
      const send = (type, target, dt, init) =>
        !target.dispatchEvent(new DragEvent(type, Object.assign({ dataTransfer: dt, bubbles: true, cancelable: true }, init)));
      const lit = () => box.classList.contains('drop');
      const out = {};
      out.over = [send('dragover', document.getElementById('term'), files), lit()];
      send('dragleave', box, files, { relatedTarget: document.getElementById('line') });
      out.child = lit();
      send('dragleave', box, files, { relatedTarget: bar });
      out.left = lit();
      out.elsewhere = [send('dragover', bar, files), files.dropEffect, send('drop', bar, files)];
      const text = new DataTransfer();
      text.setData('text/plain', 'x');
      out.text = [send('dragover', bar, text), send('drop', bar, text)];
      return out;
    });
    assert(JSON.stringify(r.over) === '[true,true]', 'the console takes files: ' + JSON.stringify(r.over));
    assert(r.child === true, 'still highlighted over a child');
    assert(r.left === false, 'not once it is left');
    assert(JSON.stringify(r.elsewhere) === '[true,"none",true]', 'refused elsewhere: ' + JSON.stringify(r.elsewhere));
    assert(JSON.stringify(r.text) === '[false,false]', 'text left alone: ' + JSON.stringify(r.text));
    assert(!/dragged/.test(await term()), 'nothing uploaded');
  });

  await check(P + 'REPL: the Arguments setting quotes as a shell does; a quote left open is a character', async () => {
    const args = async v => {
      await page.click('#settings-btn');
      await page.waitForSelector('#settings[open]');
      await page.fill('#set-args', v);
      await mark();
      await page.click('#settings .actions .btn.primary');
      await page.waitForFunction(() => !document.getElementById('settings').open);
    };
    try {
      await args(`-e '(print "a  b" (string-length "x y"))'`);
      await waitStatus('exited', 60000);
      await waitSince(/\na  b3\n[\s\S]*process exited \(code 0\)/);
      // a quote left open is a character: the options after it are kept
      await args(`-e (print'hi) -e (exit(+(*)41))`);
      await waitStatus('exited', 60000);
      await waitSince(/\nhi\n[\s\S]*process exited \(code 42\)/);
    } finally {
      await args('');
      await waitStatus('ready', 60000);
      await waitTerm(/#;1> $/);
    }
  });

  await check(P + 'REPL: Enter in a field of Settings saves; Escape then closes without saving again', async () => {
    const open = async () => {
      await page.click('#settings-btn');
      await page.waitForSelector('#settings[open]');
    };
    const closed = () => page.waitForFunction(() => !document.getElementById('settings').open);
    try {
      await open();
      await page.fill('#set-args', '-e (exit(+(*)41))');
      await mark();
      await page.press('#set-args', 'Enter');
      await closed();
      await waitStatus('exited', 60000);
      await waitSince(/process exited \(code 42\)/);
      assert(await page.evaluate(() => localStorage.getItem('chicken-repl.args')) === '-e (exit(+(*)41))', 'saved');
      // (the dialog's last close was a save: Escape must not be one)
      await open();
      await page.fill('#set-args', '-e (exit(+(*)40))');
      await mark();
      await page.keyboard.press('Escape');
      await closed();
      await page.waitForTimeout(300);
      assert(!/restarting/.test((await term()).slice(markAt)), 'no restart: ' + JSON.stringify((await term()).slice(markAt)));
      assert(await page.evaluate(() => localStorage.getItem('chicken-repl.args')) === '-e (exit(+(*)41))', 'not saved');
    } finally {
      await open();
      await page.fill('#set-args', '');
      await page.click('#settings .actions .btn.primary');
      await closed();
      await waitStatus('ready', 60000);
      await waitTerm(/#;1> $/);
    }
  });

  await check(P + 'REPL: Arguments saved before quotes meant anything are rewritten once, to the same words', async () => {
    const K = ['chicken-repl.args', 'chicken-repl.args.version'];
    const old = await page.evaluate(K => K.map(k => localStorage.getItem(k)), K);
    // version 1 split at white space: each apostrophe was a character
    const legacy = `-e (print'a) -e (print'b) -e (exit(+(*)41))`;
    await page.evaluate(([K, v]) => { localStorage.setItem(K[0], v); localStorage.removeItem(K[1]); }, [K, legacy]);
    const f = await context.newPage();
    try {
      await f.goto(base + 'index.html');
      await f.waitForFunction(() => /^a\nb\n[\s\S]*process exited \(code 42\)/.test(document.getElementById('term').textContent),
                              null, { timeout: 60000 });
      const now = await f.evaluate(K => K.map(k => localStorage.getItem(k)), K);
      assert(now[1] === '2' && now[0] === `-e "(print'a)" -e "(print'b)" -e (exit(+(*)41))`, 'rewritten: ' + JSON.stringify(now));
      await f.reload();
      await f.waitForFunction(() => /process exited \(code 42\)/.test(document.getElementById('term').textContent), null, { timeout: 60000 });
      const again = await f.evaluate(K => K.map(k => localStorage.getItem(k)), K);
      assert(JSON.stringify(again) === JSON.stringify(now), 'once: ' + JSON.stringify(again));
    } finally {
      await f.close();
      await page.evaluate(([K, old]) => K.forEach((k, i) => (old[i] === null ? localStorage.removeItem(k) : localStorage.setItem(k, old[i]))),
                          [K, old]);
    }
  });

  // a page of its own, whose module comes when the check says
  await check(P + 'REPL: the loading text stays over a tab switch and a Restart; a note before any output starts the terminal', async () => {
    const f = await context.newPage();
    let release;
    const held = new Promise(r => { release = r; });
    // (a page closed meanwhile takes no answer)
    await f.route(/chicken-repl\.wasm/, async r => { await held; await r.continue().catch(() => {}); });
    try {
      await f.goto(base + 'index.html');
      const loading = () => f.evaluate(() => (document.querySelector('#term .loading') || {}).textContent || null);
      assert(await loading() === 'Loading the interpreter…', 'at the start');
      await f.click('#tab-notebook');
      await f.click('#tab-repl');
      await f.waitForTimeout(100);
      assert(await loading() === 'Loading the interpreter…', 'after a tab switch: ' + JSON.stringify(await f.textContent('#term')));
      await f.click('#restart');
      await f.waitForTimeout(100);
      assert(await loading() === 'Loading the interpreter…' && !/restarting/.test(await f.textContent('#term')),
             'after Restart: ' + JSON.stringify(await f.textContent('#term')));
      release();
      await f.waitForFunction(() => /CHICKEN[\s\S]*#;1> $/.test(document.getElementById('term').textContent), null, { timeout: 60000 });
      assert(await loading() === null, 'gone with the banner');
    } finally { release(); await f.close(); }
    // a module that cannot be had: the note is the first line
    const g = await context.newPage();
    await g.route(/chicken-repl\.wasm/, r => r.fulfill({ status: 404, body: 'not found' }));
    try {
      await g.goto(base + 'index.html');
      await g.waitForFunction(() => /could not load/.test(document.getElementById('term').textContent), null, { timeout: 20000 });
      const t = await g.textContent('#term');
      assert(/^; could not load \S*chicken-repl\.wasm: /.test(t), 'the note starts the terminal: ' + JSON.stringify(t.slice(0, 80)));
    } finally { await g.close(); }
  });

  // a page script that did not load (a deployment from an older list of
  // files): the console says so in place of the loading text
  await check(P + 'REPL: without states.js or engine-page.js the console says that a page script did not load', async () => {
    for (const file of ['states.js', 'engine-page.js']) {
      const f = await context.newPage();
      await f.route(new RegExp('/' + file.replace('.', '\\.') + '(\\?|$)'), r => r.fulfill({ status: 404, body: 'not found' }));
      try {
        await f.goto(base + 'index.html');
        await f.waitForFunction(() => /did not load/.test(document.getElementById('term').textContent), null, { timeout: 20000 });
        const t = await f.textContent('#term');
        assert(t === '; a page script did not load (states.js / engine-page.js). Reload the page.', file + ': ' + JSON.stringify(t));
        const st = [await f.$eval('#status', e => e.dataset.state), await f.textContent('#status-text')];
        assert(st.join() === 'error,unavailable', file + ': status ' + st);
      } finally { await f.close(); }
    }
  });

  // an engine that gives less: no prompt in its output (promptEnd,
  // promptSplit, detectPrompt), no sessions, no Compile to C tab; the
  // console runs without them, and the page has no saves
  await check(P + 'REPL: an engine without prompts in its output, sessions or a compiler still runs the console', async () => {
    // (in a context of its own: the others' history and notebook stay)
    const cx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const f = await cx.newPage();
    const errs = [];
    f.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text()); });
    f.on('pageerror', e => errs.push('pageerror: ' + e.message));
    const edit = (re, edits) => f.route(re, async r => {
      const resp = await r.fetch();
      let body = await resp.text();
      for (const [from, to] of edits) {
        const was = body;
        body = body.replace(from, to);
        assert(body !== was, 'no ' + from + ' in ' + r.request().url());
      }
      await r.fulfill({ response: resp, body });
    });
    await edit(/\/engine-page\.js(\?|$)/, [['console: Object.freeze({ promptEnd: PROMPT_END, promptSplit: PROMPT_SPLIT, detectPrompt, ',
                                            'console: Object.freeze({ '],
                                           ['    sessions: SESSIONS,\n', '']]);
    await edit(/\/index\.html(\?|$)/, [[/<button role="tab" id="tab-compile"[^]*?<\/button>/, ''],
                                        [/<section class="panel" id="panel-compile"[^]*?<\/section>/, '']]);
    try {
      await f.goto(base + 'index.html');
      assert(await f.$('#compile') === null, 'no Compile to C tab');
      await f.waitForFunction(() => document.getElementById('status').dataset.state === 'waiting', null, { timeout: 60000 });
      await f.fill('#line', '(+ 1 2)');
      await f.press('#line', 'Enter');
      await f.waitForFunction(() => /\n3\n/.test(document.getElementById('term').textContent), null, { timeout: 20000 });
      const r = await f.evaluate(() => ({ page: typeof WasmWeb.page, saves: !!(WasmWeb.extensions && WasmWeb.extensions.saves),
                                          sessions: 'sessions' in WasmWeb.plugin, dimmed: document.querySelectorAll('#term .p').length }));
      assert(r.page === 'object' && !r.saves && !r.sessions && r.dimmed === 0, 'the page: ' + JSON.stringify(r));
      await f.click('#tab-notebook');
      await f.waitForFunction(() => document.getElementById('nb-status').dataset.state === 'ready', null, { timeout: 60000 });
      await f.click('#nb-end-code');
      const li = f.locator('#nb-cells > li').last();
      await li.locator('.nb-src').fill('(+ 2 3)');
      await li.locator('.nb-src').press('Control+Enter');
      await f.waitForFunction(() => [...document.querySelectorAll('#nb-cells > li')].pop().dataset.status === 'ok', null,
                              { timeout: 30000 });
      const out = await li.locator('.nb-value').allTextContents();
      assert(out.join() === '5', 'the notebook: ' + out);
      assert(!errs.length, errs.join('\n'));
    } finally { await cx.close(); }
  });

  await check(P + 'REPL: a module that failed to compile is fetched again once: a newer one is kept', async () => {
    const f = await context.newPage();
    // the first fetch (and the fallback after it) fails, once released
    let n = 0, release;
    const held = new Promise(r => { release = r; });
    await f.route(/chicken-repl\.wasm/, async r => {
      const i = ++n;
      if (i === 1) await held;
      await (i <= 2 ? r.fulfill({ status: 404, body: 'not found' }) : r.continue()).catch(() => {});
    });
    try {
      await f.goto(base + 'index.html');
      // The notebook asks for the module again as soon as the first one
      // fails, before a Restart pressed meanwhile hears of it: the Restart
      // fails, and the next one uses the notebook's.
      await f.evaluate(() => {
        ChickenPage.replModule().catch(() => {
          window.newer = ChickenPage.replModule();
          window.newer.then(() => { window.newerOk = true; }, () => { window.newerOk = false; });
        });
      });
      await f.click('#restart');
      release();
      await f.waitForFunction(() => document.getElementById('status').dataset.state === 'error', null, { timeout: 20000 });
      await f.waitForFunction(() => window.newerOk === true, null, { timeout: 60000 });
      await f.click('#notice-restart');
      await f.waitForFunction(() => /#;1> $/.test(document.getElementById('term').textContent), null, { timeout: 60000 });
      assert(n === 3, 'fetched ' + n + ' times');
    } finally { release(); await f.close(); }
  });

  // elements sticking out of the viewport, and the page's scroll widths
  const overflow = () => page.evaluate(() => {
    const d = document.documentElement;
    const wide = [...document.querySelectorAll('body *')].filter(e => {
      const r = e.getBoundingClientRect();
      return r.width && (r.right > d.clientWidth + 0.5 || r.left < -0.5) && getComputedStyle(e).visibility !== 'hidden';
    }).map(e => e.tagName + (e.id ? '#' + e.id : '') + (e.className && typeof e.className === 'string' ? '.' + e.className : ''));
    return { sw: d.scrollWidth, cw: d.clientWidth, bw: document.body.scrollWidth, wide: wide.slice(0, 5) };
  });

  for (const width of [360, 320]) await check(P + `no horizontal scroll at ${width} px`, async () => {
    await page.setViewportSize({ width, height: 740 });
    await evalTo('(make-string 300 #\\x)', /xxxxxxxxxx"\n/);
    const over = overflow;
    let o = await over();
    assert(o.sw <= o.cw && o.bw <= o.cw && !o.wide.length, 'REPL tab: ' + JSON.stringify(o));
    const bar = await page.$eval('.bar', e => [e.scrollWidth, e.clientWidth]);
    assert(bar[0] <= bar[1], 'header bar fits: ' + bar);
    const gutter = await page.$eval('#console', e => e.getBoundingClientRect().left);
    assert(gutter >= 15.5 && gutter <= 16.5, '16 px gutter, got ' + gutter);
    await page.click('#tab-compile');
    o = await over();
    assert(o.sw <= o.cw && o.bw <= o.cw && !o.wide.length, 'compile tab: ' + JSON.stringify(o));
    await page.click('#tab-repl');
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  await check(P + 'Compile to C: (print 1) gives C_toplevel, with a download', async () => {
    await page.click('#tab-compile');
    assert(await page.isVisible('#panel-compile') && !(await page.isVisible('#panel-repl')), 'tab switched');
    await page.fill('#src', '(define (f x) (* x 2)) (print (f 21))');
    await page.click('#compile');
    await page.waitForFunction(() => /ok|fail/.test(document.getElementById('cstatus').className), null, { timeout: 60000 });
    assert(await page.$eval('#cstatus', e => e.classList.contains('ok')), 'ok: ' + await page.textContent('#cstatus'));
    assert((await page.textContent('#cout')).includes('C_toplevel'), 'C_toplevel in the output');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    assert(dl.suggestedFilename() === 'program.c', 'file name ' + dl.suggestedFilename());
    const file = await dl.path();
    assert(fs.readFileSync(file, 'utf8').includes('C_toplevel'), 'downloaded C');
  });

  await check(P + 'Compile to C: a syntax error fails with messages', async () => {
    await page.fill('#src', '(define (f x) (* x 2)');
    await page.click('#compile');
    await page.waitForFunction(() => /ok|fail/.test(document.getElementById('cstatus').className) &&
                               !document.getElementById('compile').disabled, null, { timeout: 60000 });
    assert(await page.$eval('#cstatus', e => e.classList.contains('fail')), 'fail status');
    assert(/unterminated list/.test(await page.textContent('#clog')), 'compiler message shown');
    assert((await page.textContent('#cout')) === '', 'no C');
  });

  const compiled = () => page.waitForFunction(() => /ok|fail/.test(document.getElementById('cstatus').className) &&
                                              !document.getElementById('compile').disabled, null, { timeout: 60000 });

  await check(P + 'Compile to C: -check-syntax succeeds without C', async () => {
    await page.fill('#src', '(print 1)');
    await page.fill('#cargs', '-check-syntax');
    try {
      await page.click('#compile');
      await compiled();
      assert(await page.$eval('#cstatus', e => e.classList.contains('ok')), 'ok: ' + await page.textContent('#cstatus'));
      assert(/without generating C/.test(await page.textContent('#cstatus')), 'status ' + await page.textContent('#cstatus'));
      assert(!/object Object/.test(await page.textContent('#clog')), 'no [object Object]');
    } finally { await page.fill('#cargs', ''); }
  });

  await check(P + 'Compile to C: Cancel stops a compile that never ends', async () => {
    await page.fill('#src', '(define-syntax hang (er-macro-transformer (lambda (x r c) (let l () (l)))))\n(hang)');
    await page.click('#compile');
    await page.waitForSelector('#ccancel', { state: 'visible' });
    await page.waitForTimeout(1500);
    assert(await page.$eval('#compile', e => e.disabled), 'still compiling');
    await page.click('#ccancel');
    await compiled();
    assert(/cancelled/.test(await page.textContent('#cstatus')), 'status ' + await page.textContent('#cstatus'));
    assert(!(await page.isVisible('#ccancel')), 'Cancel hidden again');
    await page.fill('#src', '(print 1)');
    await page.click('#compile');
    await compiled();
    assert((await page.textContent('#cout')).includes('C_toplevel'), 'compiles again');
  });

  if (shots) {
    await page.fill('#src', ';; Press Ctrl+Enter or Compile to translate this to C.\n(define (fib n)\n  (if (< n 2)\n      n\n      (+ (fib (- n 1)) (fib (- n 2)))))\n\n(print (fib 25))\n');
    await page.click('#compile');
    await page.waitForFunction(() => document.getElementById('cstatus').classList.contains('ok'), null, { timeout: 60000 });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(400);             // let colour transitions finish
      await page.screenshot({ path: path.join(shots, `${name}-compile-${scheme}-desktop.png`) });
      await page.setViewportSize({ width: 360, height: 740 });
      await page.screenshot({ path: path.join(shots, `${name}-compile-${scheme}-360.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.click('#tab-repl');
    await page.click('#settings-btn');
    await page.screenshot({ path: path.join(shots, `${name}-settings-light-desktop.png`) });
    await page.keyboard.press('Escape');
  }

  // ---- the Notebook tab (notebook.js, nb-kernel.js)

  const NB_DONE = /^(ok|error|interrupted|cancelled)$/;
  const nbCells = () => page.$$eval('#nb-cells > li', l => l.length);
  const nbCell = i => page.locator('#nb-cells > li').nth(i);
  const nbSrc = i => nbCell(i).locator('.nb-src');
  const nbWait = (i, re = NB_DONE, timeout = 30000) =>
    page.waitForFunction(([i, s, f]) => {
      const li = document.querySelectorAll('#nb-cells > li')[i];
      return !!li && new RegExp(s, f).test(li.dataset.status);
    }, [i, re.source, re.flags], { timeout });
  const nbStatus = i => page.$eval(`#nb-cells > li:nth-child(${i + 1})`, e => e.dataset.status);
  const nbOut = i => page.$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-out`, e => e.textContent);
  const nbValues = i => page.$$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-value`, l => l.map(e => e.textContent));
  const nbCountText = i => page.$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-count`, e => e.textContent);
  const waitNbStatus = (re, timeout = 30000) =>
    page.waitForFunction(([s, f]) => new RegExp(s, f).test(document.getElementById('nb-status').dataset.state),
                         [re.source, re.flags], { timeout });
  async function nbNew(src) {           // a new code cell at the end; its index
    await page.click('#nb-end-code');
    const i = (await nbCells()) - 1;
    if (src != null) await nbSrc(i).fill(src);
    return i;
  }
  async function nbRun(i, src, key = 'Control+Enter') {
    if (src != null) await nbSrc(i).fill(src);
    await nbSrc(i).press(key);
  }
  async function nbEval(src, timeout) {    // run src in a new cell, wait for the end
    const i = await nbNew(src);
    await nbRun(i);
    await nbWait(i, NB_DONE, timeout);
    return i;
  }
  async function jsNew(src) {           // a new JavaScript cell (Esc, then l), selected
    const i = await nbNew(src);
    await nbSrc(i).press('Escape');
    await page.keyboard.press('l');
    await page.waitForFunction(i => document.querySelectorAll('#nb-cells > li')[i].dataset.lang === 'js', i);
    return i;
  }
  async function jsEval(src, timeout) {    // run it (Ctrl+Enter in command mode), wait for the end
    const i = await jsNew(src);
    await page.keyboard.press('Control+Enter');
    await nbWait(i, NB_DONE, timeout);
    return i;
  }
  const nbOutWait = (i, re, timeout = 3000) =>
    page.waitForFunction(([i, s, f]) => {
      const li = document.querySelectorAll('#nb-cells > li')[i];
      return !!li && new RegExp(s, f).test(li.querySelector('.nb-out').textContent);
    }, [i, re.source, re.flags], { timeout });
  const replWorkers = () => page.workers().filter(w => /repl-worker\.js/.test(w.url())).length;
  const scm = s => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  async function accepting(f) {         // run f, accepting confirm() dialogs
    const h = d => d.accept().catch(() => {});
    page.on('dialog', h);
    try { await f(); await page.waitForTimeout(200); } finally { page.off('dialog', h); }
  }
  async function menu(label) {
    await page.click('#nb-more');
    await page.click(`#nb-menu [role="menuitem"]:has-text("${label}")`);
  }

  await check(P + 'notebook: lazy kernel start; status loading, then ready', async () => {
    assert(replWorkers() === 1, 'one csi worker before the first visit: ' + replWorkers());
    assert(await page.$eval('#nb-status', e => e.dataset.state) === 'off', 'kernel not started');
    await page.evaluate(() => {
      window.__nbStates = [];
      const s = document.getElementById('nb-status');
      new MutationObserver(() => window.__nbStates.push(s.dataset.state)).observe(s, { attributes: true });
    });
    await page.click('#tab-notebook');
    await waitNbStatus(/^ready$/, 60000);
    const states = await page.evaluate(() => window.__nbStates);
    assert(states.indexOf('loading') >= 0 && states.indexOf('loading') < states.lastIndexOf('ready'), 'states ' + states);
    assert(/^CHICKEN .* · wasm(32|64)$/.test(await page.textContent('#nb-info')), 'info ' + await page.textContent('#nb-info'));
    assert(replWorkers() === 2, 'two csi workers after it: ' + replWorkers());
  });

  await check(P + 'notebook: three tabs, keyboard navigation, per-tab toolbars', async () => {
    const names = await page.$$eval('[role="tab"]', l => l.map(t => t.textContent.trim()));
    assert(names.join('|') === 'REPL|Notebook|Compile to C', 'tabs ' + names);
    const consistent = () => page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].every(t =>
      (t.getAttribute('aria-selected') === 'true') === !document.getElementById(t.getAttribute('aria-controls')).hidden));
    const sel = () => page.evaluate(() => document.querySelector('[role="tab"][aria-selected="true"]').id);
    const vis = () => page.evaluate(() => ({
      nbBar: !document.getElementById('nb-toolbar').hidden, bar: !document.getElementById('toolbar').hidden,
      pill: getComputedStyle(document.getElementById('status')).visibility,
    }));
    assert(await sel() === 'tab-notebook' && await consistent(), 'notebook selected');
    let v = await vis();
    assert(v.nbBar && !v.bar && v.pill === 'hidden', 'notebook chrome ' + JSON.stringify(v));
    await page.focus('#tab-notebook');
    await page.keyboard.press('ArrowRight');
    assert(await sel() === 'tab-compile' && await consistent(), 'ArrowRight');
    await page.keyboard.press('Home');
    assert(await sel() === 'tab-repl' && await consistent(), 'Home');
    v = await vis();
    assert(!v.nbBar && v.bar && v.pill === 'visible', 'REPL chrome ' + JSON.stringify(v));
    await page.keyboard.press('End');
    assert(await sel() === 'tab-compile', 'End');
    await page.keyboard.press('ArrowLeft');
    assert(await sel() === 'tab-notebook' && await consistent(), 'ArrowLeft');
    assert(await page.evaluate(() => document.activeElement.id) === 'tab-notebook', 'focus follows');
  });
  await page.click('#tab-notebook');    // whatever happened above

  await check(P + 'notebook: Run all on the example; stop on error', async () => {
    const types = await page.$$eval('#nb-cells > li', l => l.map(e => e.dataset.type));
    assert(types.length >= 8 && types[0] === 'markdown' && types.includes('code'), 'example loaded: ' + types);
    await page.click('#nb-run-all');
    await page.waitForFunction(() => {
      const l = [...document.querySelectorAll('#nb-cells > li[data-type="code"]')];
      return l.length && l.every(e => /^(ok|error|cancelled|interrupted)$/.test(e.dataset.status));
    }, null, { timeout: 90000 });
    const cells = await page.$$eval('#nb-cells > li[data-type="code"]', l => l.map(e =>
      ({ st: e.dataset.status, n: e.querySelector('.nb-count').textContent, err: (e.querySelector('.nb-error-msg') || {}).textContent })));
    const bad = cells.findIndex(c => c.st === 'error');
    assert(bad > 0, 'an error cell: ' + JSON.stringify(cells));
    assert(/out of range|bad argument/.test(cells[bad].err), 'error text ' + cells[bad].err);
    cells.slice(0, bad + 1).forEach((c, k) => assert(c.n === '[' + (k + 1) + ']', 'count of code cell ' + k + ': ' + c.n));
    assert(cells.slice(0, bad).every(c => c.st === 'ok'), 'cells before it ok');
    assert(cells.slice(bad + 1).length && cells.slice(bad + 1).every(c => c.st === 'cancelled'), 'cells after it cancelled');
  });

  await check(P + 'notebook: rich output (table, themed SVG, progress in place)', async () => {
    const r = await page.evaluate(() => {
      const rich = [...document.querySelectorAll('#nb-cells .nb-rich')];
      const table = rich.find(e => e.querySelector('table'));
      const svg = document.querySelector('#nb-cells .nb-rich svg');
      const rect = svg && svg.querySelector('rect');
      const probe = document.createElement('span');
      probe.style.color = 'var(--accent)';
      document.body.appendChild(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      const prog = [...document.querySelectorAll('#nb-cells > li')].find(li => li.querySelector('progress'));
      return {
        table: !!table && !!table.querySelector('th') && table.querySelectorAll('td').length === 6,
        fill: rect && getComputedStyle(rect).fill, accent,
        progress: prog ? [...prog.querySelectorAll('progress')].map(p => p.getAttribute('value')) : null,
      };
    });
    assert(r.table, 'table with th and td');
    assert(r.fill && r.fill === r.accent, 'bar fill ' + r.fill + ' vs accent ' + r.accent);
    assert(r.progress && r.progress.length === 1 && r.progress[0] === '3', 'progress ' + JSON.stringify(r.progress));
  });

  if (shots) {
    await page.mouse.move(0, 0);
    // the table, the chart and the progress bar
    await page.$eval('#nb-cells .nb-rich svg', e => {
      e.scrollIntoView({ block: 'start' });
      document.getElementById('panel-notebook').scrollTop -= 230;
    });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(shots, `${name}-notebook-${scheme}-desktop.png`) });
      await page.setViewportSize({ width: 360, height: 740 });
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(shots, `${name}-notebook-${scheme}-360.png`) });
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  await check(P + 'notebook: Shift+Enter, Ctrl+Enter and Alt+Enter', async () => {
    const i = await nbNew('(+ 1 2)');
    const before = await nbCells();
    await nbRun(i, null, 'Shift+Enter');
    await nbWait(i);
    assert((await nbValues(i)).join() === '3', 'value ' + await nbValues(i));
    assert(/^\[\d+\]$/.test(await nbCountText(i)), 'count ' + await nbCountText(i));
    assert(await nbCells() === before + 1, 'a cell was appended');
    const focus = () => page.evaluate(() => {
      const a = document.activeElement, li = a.closest('#nb-cells > li');
      return { src: a.classList.contains('nb-src'), i: li ? [...li.parentNode.children].indexOf(li) : -1 };
    });
    let f = await focus();
    assert(f.src && f.i === i + 1, 'focus in the next editor: ' + JSON.stringify(f));
    await nbRun(i + 1, '(* 6 7)', 'Control+Enter');
    await nbWait(i + 1);
    assert((await nbValues(i + 1)).join() === '42', 'Ctrl+Enter value');
    f = await focus();
    assert(f.src && f.i === i + 1, 'Ctrl+Enter keeps focus: ' + JSON.stringify(f));
    await nbRun(i + 1, '(- 50 8)', 'Alt+Enter');
    await nbWait(i + 1, /^ok$/);
    f = await focus();
    assert(await nbCells() === before + 2 && f.src && f.i === i + 2, 'Alt+Enter inserts below: ' + JSON.stringify(f));
  });

  await check(P + 'notebook: stdout and stderr in order; (values)', async () => {
    const i = await nbEval('(display "one") (display "two" (current-error-port)) (display "three") (values)');
    const parts = await page.$$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-out > *`, l => l.map(e => e.className + ':' + e.textContent));
    assert(parts.join('|') === 'nb-stream stdout:one|nb-stream stderr:two|nb-stream stdout:three|nb-value none:; no values',
           'outputs ' + parts.join('|'));
  });

  await check(P + 'notebook: js-await shows awaiting, then the cell ends ok', async () => {
    await page.evaluate(() => {
      window.__nbAwaiting = false;
      const t = document.getElementById('nb-status-text');
      new MutationObserver(() => { if (t.textContent === 'awaiting') window.__nbAwaiting = true; })
        .observe(t, { childList: true, characterData: true, subtree: true });
    });
    const i = await nbEval('(import js) (js-await (js-eval "new Promise(r => setTimeout(() => r(5), 300))"))');
    assert(await nbStatus(i) === 'ok', 'status ' + await nbStatus(i));
    assert((await nbValues(i)).join() === '5', 'values ' + await nbValues(i));
    assert(await page.evaluate(() => window.__nbAwaiting), 'awaiting shown');
  });

  // JavaScript cells (webjs.scm's RUN_JS, nb-kernel.js's async events)
  await check(P + 'notebook: a JavaScript cell; l toggles the language; badge and colours follow', async () => {
    const i = await jsNew('const jsA = 6 * 7\njsA');
    const li = nbCell(i), badge = li.locator('.nb-lang');
    assert(await badge.textContent() === 'JS' && /JavaScript/.test(await badge.getAttribute('aria-label')),
           'badge ' + await badge.textContent() + ' ' + await badge.getAttribute('aria-label'));
    assert(/JavaScript/.test(await li.getAttribute('aria-label')) && /JavaScript/.test(await nbSrc(i).getAttribute('aria-label')),
           'labels ' + await li.getAttribute('aria-label'));
    assert((await li.locator('.nb-hl .syn-special').allTextContents()).includes('const'), 'const colored');
    await page.keyboard.press('Control+Enter');
    await nbWait(i);
    assert(await nbStatus(i) === 'ok' && (await nbValues(i)).join() === '42', 'value ' + await nbOut(i));
    const j = await nbEval('(import js) (js-global "jsA")');
    assert((await nbValues(j)).join() === '42', 'from Scheme ' + await nbOut(j));
    await li.focus();
    await page.keyboard.press('l');
    assert(await li.getAttribute('data-lang') === 'scheme' && await badge.textContent() === 'Scheme', 'l: Scheme again');
    assert(await li.getAttribute('data-edited') === 'true' && (await nbValues(i)).join() === '42', 'edited since it ran, outputs kept');
    assert(!(await li.locator('.nb-hl .syn-special').allTextContents()).includes('const'), 'colored as Scheme');
    await badge.click();
    assert(await li.getAttribute('data-lang') === 'js' && await li.getAttribute('data-edited') === null, 'the badge switches it back');
  });

  await check(P + 'notebook: the Scheme badge takes no room; a string that a line cut is unclosed', async () => {
    const i = await nbNew('(+ 1 2)');
    const h = await nbCell(i).evaluate(li => {
      const b = li.querySelector('.nb-lang'), with_ = li.getBoundingClientRect().height;
      b.style.display = 'none';
      const without = li.getBoundingClientRect().height;
      b.style.display = '';
      return [with_, without];
    });
    assert(h[0] === h[1], 'height with the badge and without: ' + h);
    const j = await jsNew("const s = 'abc\nfoo()");
    await page.waitForFunction(j => /unclosed string/.test(document.querySelectorAll('#nb-cells > li')[j].querySelector('.nb-bal').textContent),
                               j, { timeout: 3000 });
    assert(await nbCell(j).locator('.nb-bal').isVisible(), 'shown');
    for (const k of [j, i]) {
      await nbCell(k).focus();
      await page.keyboard.press('d');
      await page.keyboard.press('d');
    }
  });

  await check(P + "notebook: a JavaScript error's stack points at the cell's lines", async () => {
    const i = await jsEval("function boom() {\n  throw new Error('x')\n}\nboom()");
    assert(await nbStatus(i) === 'error', 'status ' + await nbStatus(i));
    const r = await nbCell(i).evaluate(li => ({
      msg: li.querySelector('.nb-error-msg').lastChild.textContent, count: li.querySelector('.nb-count').textContent,
      wheres: [...li.querySelectorAll('.nb-trace button.where')].map(b => b.textContent),
      mark: (li.querySelector('.nb-hl mark') || {}).textContent }));
    const n = r.count.replace(/\D/g, '');
    assert(r.msg === 'Error: x', 'message ' + JSON.stringify(r));
    assert(r.wheres.includes('In[' + n + ']:2') && r.wheres.includes('In[' + n + ']:4'), 'frames ' + JSON.stringify(r));
    assert(/throw/.test(r.mark), 'line 2 marked ' + JSON.stringify(r));
    await nbCell(i).locator('.nb-trace summary').click();
    await nbCell(i).locator('.nb-trace button.where', { hasText: 'In[' + n + ']:2' }).click();
    const sel = await nbSrc(i).evaluate(t => t.value.slice(t.selectionStart, t.selectionEnd));
    assert(sel === "  throw new Error('x')", 'line 2 selected: ' + JSON.stringify(sel));
  });

  await check(P + "notebook: a frame at another cell's line goes to it; one of a cell gone says so", async () => {
    const a = await jsEval("function boomElsewhere() {\n  throw new Error('y')\n}\n'defined'");
    const b = await jsEval('boomElsewhere()');
    assert(await nbStatus(b) === 'error', 'status ' + await nbStatus(b));
    const na = (await nbCountText(a)).replace(/\D/g, '');
    await nbCell(b).locator('.nb-trace summary').click();
    const there = nbCell(b).locator('.nb-trace button.where', { hasText: 'In[' + na + ']:2' });
    assert(await there.count() === 1, 'a button for In[' + na + ']:2: ' + await nbOut(b));
    await there.click();
    const sel = await nbSrc(a).evaluate(t => t.value.slice(t.selectionStart, t.selectionEnd));
    assert(sel === "  throw new Error('y')", 'line 2 of the other cell selected: ' + JSON.stringify(sel));
    for (const k of [b, a]) {         // (b first: a's index stays)
      await nbCell(k).focus();
      await page.keyboard.press('d');
      await page.keyboard.press('d');
    }
  });

  await check(P + "notebook: an error while the cell's values are shown says so", async () => {
    // (a promise of the values is forced as they are shown; CHICKEN's
    // writer keeps a record printer's error in what it writes)
    const i = await nbEval('(delay (error "while forced"))');
    assert(await nbStatus(i) === 'error', 'status ' + await nbStatus(i));
    const form = await nbCell(i).evaluate(li => (li.querySelector('.nb-error-form') || {}).textContent);
    assert(form === "while showing the cell's values", 'the note: ' + JSON.stringify(form) + ' in ' + await nbOut(i));
    const j = await nbEval('(car 1)');
    assert(await nbCell(j).evaluate(li => !li.querySelector('.nb-error-form')), 'none for another error');
    for (const k of [j, i]) {
      await nbCell(k).focus();
      await page.keyboard.press('d');
      await page.keyboard.press('d');
    }
  });

  await check(P + "notebook: a callback writes in its cell after it finished; a deleted cell's goes to the newest cell", async () => {
    const a = await jsEval("setTimeout(() => console.log('afterwards'), 600); 'set'");
    assert((await nbValues(a)).join() === '"set"', 'value ' + await nbOut(a));
    const b = await jsEval('1 + 1');
    assert((await nbValues(b)).join() === '2', 'value ' + await nbOut(b));
    await nbOutWait(a, /afterwards/);
    assert(!/afterwards/.test(await nbOut(b)), 'not in the cell run since: ' + await nbOut(b));
    assert(/^"set"\s*afterwards\s*$/.test(await nbOut(a)), 'after the value ' + JSON.stringify(await nbOut(a)));
    const a2 = await jsEval("setTimeout(() => console.log('orphan'), 1500); 1");
    await nbCell(a2).focus();
    await page.keyboard.press('d');
    await page.keyboard.press('d');
    const c = await jsEval('2 + 2');
    assert((await nbValues(c)).join() === '4', 'value ' + await nbOut(c));
    await nbOutWait(c, /orphan/, 4000);
    assert(!/orphan/.test(await nbOut(b)), 'only in the newest cell');
  });

  await check(P + 'notebook: an uncaught error in a timer shows in its cell; no console error', async () => {
    const e0 = errors.length;
    const i = await jsEval("setTimeout(() => { throw new Error('late boom') }, 100); 1");
    assert(await nbStatus(i) === 'ok', 'status ' + await nbStatus(i));
    await page.waitForFunction(i => /late boom/.test((document.querySelectorAll('#nb-cells > li')[i].querySelector('.nb-error') || {}).textContent),
                               i, { timeout: 3000 });
    await page.waitForTimeout(200);
    assert(await nbStatus(i) === 'ok', 'the cell still ok: ' + await nbStatus(i));
    assert(errors.length === e0, 'no console error: ' + errors.slice(e0).join('\n'));
    assert(!/late boom/.test(await page.textContent('#nb-log-text')), 'not in the kernel messages');
  });

  await check(P + 'notebook: a callback of a cell made text writes in the newest code cell', async () => {
    const b = await nbEval('(+ 2 3)');
    const a = await jsEval("setTimeout(() => { console.log('into text'); throw new Error('boom into text') }, 1200); 'set'");
    await page.keyboard.press('m');
    assert(await nbCell(a).getAttribute('data-type') === 'markdown', 'made text');
    await nbOutWait(b, /into text[\s\S]*boom into text/, 5000);
    assert(await nbOut(a) === '' && await nbCell(a).getAttribute('data-callback') === null, 'nothing in the text cell');
    assert(await nbStatus(b) === 'ok', 'the code cell keeps its status: ' + await nbStatus(b));
  });

  await check(P + "notebook: a callback's indicator goes when it ends, also when its cell came back meanwhile", async () => {
    await nbEval('(+ 1 1)');
    const a = await jsEval("setTimeout(scheme.eval('(lambda () (sleep 1) (print \"cb-done\"))'), 300); 1");
    await nbCell(a).focus();
    await page.keyboard.press('d');
    await page.keyboard.press('d');
    await page.waitForFunction(() => document.getElementById('nb-status-text').textContent === 'callback sleeping', null,
                               { timeout: 5000 });
    await page.keyboard.press('z');
    await waitNbStatus(/^ready$/, 10000);
    await page.waitForTimeout(200);
    const on = await page.$$eval('#nb-cells > li[data-callback]', l => l.length);
    assert(!on, on + ' cells still show a callback');
  });

  await check(P + "notebook: a looping callback shows 'running callback'; Stop ends it", async () => {
    const i = await nbEval('(import js) (begin (js-call (js-eval "f => setTimeout(f, 50)") (lambda () (let loop () (loop)))) (void))');
    assert(await nbStatus(i) === 'ok', 'status ' + await nbStatus(i));
    await page.waitForFunction(() => document.getElementById('nb-status-text').textContent === 'running callback', null, { timeout: 5000 });
    assert(await page.getAttribute('#nb-stop', 'aria-disabled') === 'false', 'Stop enabled');
    assert(await nbCell(i).getAttribute('data-callback') === 'true', 'the cell shows it');
    const q = await nbNew('(+ 40 2)');
    await nbRun(q);
    await nbWait(q, /^queued$/, 5000);
    await page.click('#nb-stop');
    await nbOutWait(i, /Callback interrupted\./, 5000);
    await waitNbStatus(/^ready$/, 5000);
    assert(await nbCell(i).getAttribute('data-callback') === null && await nbStatus(i) === 'ok', 'the cell after it');
    assert(await nbStatus(q) === 'cancelled', 'the cell queued meanwhile: ' + await nbStatus(q));
    await nbRun(q);
    await nbWait(q);
    assert((await nbValues(q)).join() === '42', 'the next cell runs: ' + await nbOut(q));
  });

  await check(P + 'notebook: straighten quotes leaves JavaScript cells alone', async () => {
    const quotes = async on => {
      await menu('Settings');
      await page.waitForSelector('#settings[open]');
      if (on) await page.check('#set-quotes'); else await page.uncheck('#set-quotes');
      await page.click('#settings .actions .btn.primary');
      await page.waitForFunction(() => !document.getElementById('settings').open);
    };
    await quotes(true);
    try {
      const i = await jsEval("'don\u2019t'.length");
      assert((await nbValues(i)).join() === '5' && await nbSrc(i).inputValue() === "'don\u2019t'.length", 'value ' + await nbOut(i));
      const j = await nbEval('(string-length \u201cab\u201d)');
      assert((await nbValues(j)).join() === '2', 'a Scheme cell is straightened: ' + await nbOut(j));
    } finally { await quotes(false); }
  });

  await check(P + 'notebook: a ```js fence in a text cell is coloured', async () => {
    await page.click('#nb-end-text');
    const i = (await nbCells()) - 1;
    await nbSrc(i).fill('```js\nconst fenced = `t${1}`\n```\n\n```scheme\n(define x 1)\n```');
    await nbSrc(i).press('Control+Enter');
    await page.waitForFunction(i => {
      const li = document.querySelectorAll('#nb-cells > li')[i];
      return [...li.querySelectorAll('.nb-md code .syn-special')].map(e => e.textContent).join() === 'const,define';
    }, i, { timeout: 5000 });
    const q = await nbCell(i).evaluate(li => [...li.querySelectorAll('.nb-md code .syn-quote')].map(e => e.textContent));
    assert(q.join() === '${,}', 'template quotes ' + q);
  });

  await check(P + 'notebook: a separate interpreter; the REPL answers while a cell runs', async () => {
    await nbEval('(define nb-only 1)');
    const loop = await nbNew('(let loop () (loop))');
    await nbRun(loop);
    await nbWait(loop, /^running$/);
    await page.click('#tab-repl');
    await evalTo('nb-only', /unbound variable: nb-only/);
    await evalTo('(+ 1 2)', /\n3\n/);
    await page.click('#tab-notebook');
    assert(await nbStatus(loop) === 'running', 'still running');
    await page.click('#nb-stop');
    await nbWait(loop, /^interrupted$/, 5000);
  });

  await check(P + 'notebook: Stop with i i and with Ctrl+C', async () => {
    const a = await nbNew('(let loop ((i 0)) (loop (+ i 1)))');
    await nbRun(a);
    await nbWait(a, /^running$/);
    await nbSrc(a).press('Escape');
    assert(await page.evaluate(() => document.activeElement.matches('#nb-cells > li')), 'command mode');
    await page.keyboard.press('i');
    await page.keyboard.press('i');
    await nbWait(a, /^interrupted$/, 5000);
    await nbSrc(a).click();
    await nbRun(a);
    await nbWait(a, /^running$/);
    await nbSrc(a).press('Control+c');
    await nbWait(a, /^interrupted$/, 5000);
    const b = await nbEval('(+ 2 2)');
    assert((await nbValues(b)).join() === '4', 'next cell works');
  });

  await check(P + 'notebook: stdin from a cell; EOF; Stop while waiting', async () => {
    await nbEval('(import (chicken io))');
    const i = await nbNew('(read-line)');
    await nbRun(i);
    await nbWait(i, /^waiting$/);
    await page.waitForFunction(n => document.activeElement.matches(`#nb-cells > li:nth-child(${n}) .nb-stdin-text`), i + 1);
    assert(await nbCell(i).locator('.nb-stdin').isVisible(), 'stdin form shown');
    await page.keyboard.type('bob');
    await page.keyboard.press('Enter');
    await nbWait(i);
    assert((await nbValues(i)).join() === '"bob"', 'value ' + await nbValues(i));
    assert(!(await nbCell(i).locator('.nb-stdin').isVisible()), 'stdin form hidden again');
    const j = await nbNew('(read-line)');
    await nbRun(j);
    await nbWait(j, /^waiting$/);
    await nbCell(j).locator('.nb-eof').click();
    await nbWait(j);
    assert((await nbValues(j)).join() === '#!eof', 'EOF ' + await nbValues(j));
    const k = await nbNew('(read-line)');
    await nbRun(k);
    await nbWait(k, /^waiting$/);
    await page.click('#nb-stop');
    await nbWait(k, /^interrupted$/, 5000);
  });

  await check(P + 'notebook: output streams while the cell runs', async () => {
    const i = await nbNew('(do ((i 0 (+ i 1))) ((= i 3)) (print i) (sleep 1))');
    await nbRun(i);
    await page.waitForFunction(n => {
      const li = document.querySelectorAll('#nb-cells > li')[n];
      return /^0\n/.test(li.querySelector('.nb-out').textContent) &&
        /^(running|sleeping)$/.test(document.getElementById('nb-status').dataset.state);
    }, i, { timeout: 5000 });
    await nbWait(i, NB_DONE, 10000);
    assert(await nbStatus(i) === 'ok', 'ok');
  });

  await check(P + 'notebook: a lazy stream as it arrives; rich and nested elements; Pause, Next, Go on, Stop', async () => {
    const box = i => nbCell(i).locator('.nb-lazybox');
    const items = i => page.$$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-lazybox > .nb-lazy > .nb-lazy-items > .nb-lazy-item`,
                                   l => l.map(e => e.textContent));
    const ctl = i => page.$$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-lazy-ctl button`,
                                 l => l.filter(b => !b.hidden).map(b => b.textContent).join(','));
    let i = await nbEval('(import notebook) (delay (list 1 (delay (cons "a" 2)) (delay 3) ' +
                         '(svg \'(svg (@ (viewBox "0 0 2 2") (width "20")) (circle (@ (cx 1) (cy 1) (r 1)))))))');
    assert(await nbStatus(i) === 'ok', 'ok');
    assert(await box(i).textContent() === '(1 ("a" . 2) #<promise 3> )', 'text: ' + JSON.stringify(await box(i).textContent()));
    assert(await nbCell(i).locator('.nb-lazy-rich svg circle').count() === 1, 'the svg element is drawn');
    assert(await nbCell(i).locator('.nb-lazy .nb-lazy').count() === 1, 'a nested stream');
    assert(!(await nbValues(i)).length, 'no value besides the stream');
    assert(await nbCell(i).locator('.nb-lazy-ctl').count() === 0, 'no controls once done');
    await nbEval('(define (nats n) (delay (cons n (nats (+ n 1)))))');
    i = await nbNew('(nats 0)');
    await nbRun(i);
    try {
      await page.waitForFunction(n => document.querySelectorAll(`#nb-cells > li:nth-child(${n}) .nb-lazy-item`).length > 5, i + 1);
      assert(await ctl(i) === 'Pause', 'running: ' + await ctl(i));
      await nbCell(i).locator('.nb-lazy-ctl button:has-text("Pause")').click();
      await waitNbStatus(/^waiting$/);
      assert(await page.textContent('#nb-status-text') === 'paused', 'kernel paused');
      await page.waitForFunction(n => {
        const b = [...document.querySelectorAll(`#nb-cells > li:nth-child(${n}) .nb-lazy-ctl button`)];
        return b.filter(x => !x.hidden).map(x => x.textContent).join(',') === 'Next,Go on';
      }, i + 1);
      const last = async () => (await items(i)).pop();
      await page.waitForTimeout(100);
      const l0 = await last();
      await page.waitForTimeout(300);
      assert(await last() === l0, 'nothing while paused');
      await nbCell(i).locator('.nb-lazy-ctl button:has-text("Next")').click();
      await page.waitForFunction(([n, k]) => [...document.querySelectorAll(
        `#nb-cells > li:nth-child(${n}) .nb-lazybox > .nb-lazy > .nb-lazy-items > .nb-lazy-item`)].pop().textContent.trim() === k,
        [i + 1, String(Number(l0) + 1)]);
      await page.waitForTimeout(200);
      assert(Number(await last()) === Number(l0) + 1, 'one element per Next: ' + await last());
      // in order, but for the elements omitted between the first and the last ones
      const l = (await items(i)).map(Number);
      const jumps = l.filter((x, k) => k && x !== l[k - 1] + 1).length;
      assert(l[0] === 0 && jumps <= 1, 'in order: ' + l.slice(0, 3) + ' … ' + l.slice(-3));
      await nbCell(i).locator('.nb-lazy-ctl button:has-text("Go on")').click();
      // past the first 1000 elements: the last ones are kept, a note says how many are not
      await page.waitForFunction(n => /elements …/.test(document.querySelector(`#nb-cells > li:nth-child(${n}) .nb-lazy-gap`).textContent),
                                 i + 1, { timeout: 30000 });
    } finally {
      await page.click('#nb-stop');      // (also when a check above failed)
    }
    await nbWait(i, NB_DONE, 5000);
    assert(await nbStatus(i) === 'ok', 'Stop ends it as ok: ' + await nbStatus(i));
    assert(/\d+ …\)$/.test(await box(i).textContent()), 'ends …): ' + (await box(i).textContent()).slice(-30));
    assert(await nbCell(i).locator('.nb-lazy-ctl').count() === 0, 'no controls after Stop');
    const kept = await page.$$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-lazy-item`, l => l.length);
    assert(kept <= 2000, 'at most 2000 elements kept: ' + kept);
  });

  await check(P + 'notebook: incomplete input evaluates nothing', async () => {
    const i = await nbEval('(display "x") (car (list');
    assert(await nbStatus(i) === 'error', 'error status');
    const out = await nbOut(i);
    assert(/Incomplete input/.test(out), 'note: ' + out);
    assert(!(await page.$(`#nb-cells > li:nth-child(${i + 1}) .nb-stream`)), 'no output');
    assert(await page.$eval(`#nb-cells > li:nth-child(${i + 1})`, e => !!e.querySelector('.nb-hl mark')), 'line highlighted');
    // the marked line keeps its spans, in the plain text color (readable on the mark)
    const hl = await page.$eval(`#nb-cells > li:nth-child(${i + 1})`, e => {
      const o = e.querySelector('.nb-hl'), m = o.querySelector('mark');
      return { mark: m.textContent, text: [...o.children].map(d => d.textContent).join('\n'), src: e.querySelector('.nb-src').value,
               spans: m.querySelectorAll('.syn-string, .syn-paren').length, fg: getComputedStyle(o).color,
               colors: [...new Set([...m.querySelectorAll('span')].map(s => getComputedStyle(s).color))] };
    });
    assert(hl.mark === hl.src && hl.text === hl.src && hl.spans >= 3 && hl.colors.join() === hl.fg,
           'the marked line ' + JSON.stringify(hl));
  });

  await check(P + 'notebook: code cells are colored, text cells are not', async () => {
    const i = await nbNew('(define (f x) ; c\n  (if x "s" #\\( 1))\n');
    // the overlay: a block per line (its text is r.text)
    const paint = i => page.$eval(`#nb-cells > li:nth-child(${i + 1})`, e => {
      const hl = e.querySelector('.nb-hl'), src = e.querySelector('.nb-src'), cs = getComputedStyle(src);
      const a = hl.getBoundingClientRect(), b = src.getBoundingClientRect();
      return { syn: e.querySelector('.nb-editor').classList.contains('syn'), src: src.value,
               text: hl.firstElementChild ? [...hl.children].map(d => d.textContent).join('\n') : hl.textContent,
               kinds: [...hl.querySelectorAll('span')].map(s => s.className + ':' + s.textContent),
               color: cs.color, caret: cs.caretColor, hlColor: getComputedStyle(hl).color, inert: hl.inert,
               box: [a.left - b.left, a.top - b.top, a.width - b.width, a.height - b.height].map(x => Math.abs(x) < 1) };
    });
    const clear = /rgba\(0, 0, 0, 0\)|transparent/;
    let r = await paint(i);
    assert(r.syn && r.text === r.src, 'overlay mirrors the source ' + JSON.stringify(r));
    for (const k of ['syn-special:define', 'syn-special:if', 'syn-comment:; c', 'syn-string:"s"', 'syn-char:#\\(', 'syn-number:1'])
      assert(r.kinds.includes(k), k + ' in ' + r.kinds.join(' '));
    assert(clear.test(r.color) && !clear.test(r.caret) && !clear.test(r.hlColor),
           'the editor shows the caret, the overlay the text ' + JSON.stringify(r));
    assert(r.box.every(x => x), 'overlay and editor in the same box ' + JSON.stringify(r.box));
    // find in page sees the text once (the overlay is inert)
    const found = await page.evaluate(() => {
      const hits = [];
      getSelection().removeAllRanges();
      for (let k = 0; k < 3 && window.find('#\\( 1', false, false, true); k++)
        hits.push(!!(getSelection().anchorNode && getSelection().anchorNode.parentElement &&
                     getSelection().anchorNode.parentElement.closest('.nb-hl')));
      return { hits, inert: document.querySelector('.nb-hl').inert };
    });
    assert(found.inert && !found.hits.includes(true), 'find skips the overlay ' + JSON.stringify(found));
    // an IME composes in the editor's own (visible) text
    const ime = async type => {
      await nbSrc(i).dispatchEvent(type);
      return nbSrc(i).evaluate(e => [getComputedStyle(e).color, getComputedStyle(e.parentNode.querySelector('.nb-hl')).visibility]);
    };
    const [during, after] = [await ime('compositionstart'), await ime('compositionend')];
    assert(!clear.test(during[0]) && during[1] === 'hidden' && clear.test(after[0]) && after[1] === 'visible',
           'composition ' + JSON.stringify([during, after]));
    // typing repaints, an unterminated string included
    await nbSrc(i).press('Control+End');
    await nbSrc(i).pressSequentially(' "open');
    r = await paint(i);
    assert(r.text === r.src && r.kinds[r.kinds.length - 1] === 'syn-string:"open', 'repainted on input ' + JSON.stringify(r.kinds));
    // only what changed is repainted: a quote typed and taken back
    await nbSrc(i).press('Control+Home');
    await nbSrc(i).press('ArrowRight');
    await nbSrc(i).press('"');
    const q = await paint(i);
    assert(q.text === q.src && q.kinds[1] === 'syn-string:"define (f x) ; c' && q.kinds[2] === 'syn-string:  (if x "',
           'a quote typed ' + JSON.stringify(q.kinds));
    await nbSrc(i).press('Backspace');
    const back = await paint(i);
    assert(back.text === r.src && JSON.stringify(back.kinds) === JSON.stringify(r.kinds), 'and taken back ' + JSON.stringify(back.kinds));
    // a text cell is plain; back to code it is colored again
    await nbSrc(i).press('Escape');
    await page.keyboard.press('m');
    r = await paint(i);
    assert(!r.syn && !r.kinds.length && !r.text, 'a text cell is not colored ' + JSON.stringify(r));
    await page.keyboard.press('y');
    r = await paint(i);
    assert(r.syn && r.text === r.src && r.kinds.length, 'code again ' + JSON.stringify(r));
    // a new text cell
    await page.click('#nb-end-text');
    const t = (await nbCells()) - 1;
    await nbSrc(t).fill('(define x 1) "s"');
    r = await paint(t);
    assert(!r.syn && !r.kinds.length && !/rgba\(0, 0, 0, 0\)|transparent/.test(r.color), 'a new text cell ' + JSON.stringify(r));
    await nbSrc(t).press('Shift+Enter');
  });

  await check(P + 'notebook: big output is capped and the kernel stays responsive', async () => {
    const i = await nbEval('(let loop ((i 0)) (when (< i 3000) (display (make-string 1000 #\\x)) (loop (+ i 1))))', 120000);
    const r = await page.$eval(`#nb-cells > li:nth-child(${i + 1})`, e => ({
      text: [...e.querySelectorAll('.nb-stream')].reduce((n, s) => n + s.textContent.length, 0),
      note: [...e.querySelectorAll('.nb-note')].map(n => n.textContent).join(' '),
    }));
    assert(r.text <= 1.05 * 1024 * 1024, 'kept ' + r.text + ' characters');
    assert(/omitted/.test(r.note), 'note ' + r.note);
    const t = Date.now();
    const j = await nbEval('(+ 1 1)', 5000);
    assert((await nbValues(j)).join() === '2' && Date.now() - t < 5000, 'responsive');
  });

  await check(P + 'notebook: a flood of shows is capped while the cell runs; ids still update', async () => {
    const i = await nbEval('(import notebook) (show "p0" \'p) (do ((i 0 (+ i 1))) ((= i 3000)) (show i)) ' +
                           '(show "p1" \'p) \'done', 120000);
    const r = await page.$eval(`#nb-cells > li:nth-child(${i + 1})`, e => ({
      outs: e.querySelector('.nb-out').children.length,
      rich: [...e.querySelectorAll('.nb-rich')].map(d => d.textContent),
      note: [...e.querySelectorAll('.nb-note')].map(n => n.textContent).join(' '),
    }));
    assert(r.outs === 1002, r.outs + ' outputs');      // 500, the note, 500, the value
    assert(r.rich.length === 1000 && r.rich[0] === 'p1' && r.rich[1] === '0' && r.rich[999] === '2999',
           'displays ' + JSON.stringify([r.rich.length, r.rich.slice(0, 2), r.rich.slice(-1)]));
    assert(/^… 2,001 outputs omitted …$/.test(r.note), 'note ' + r.note);
    assert((await nbValues(i)).join() === 'done', 'value');
  });

  await check(P + 'notebook: markup is sanitized (outputs, markdown cells, imports)', async () => {
    const requests = [], dialogs = [];
    const onReq = r => { const u = r.url(); if (!u.startsWith(base) && !/^(data|blob):/.test(u)) requests.push(u); };
    const onDlg = d => {
      if (/^Replace the current notebook/.test(d.message())) d.accept().catch(() => {});
      else { dialogs.push(d.message()); d.dismiss().catch(() => {}); }
    };
    page.on('request', onReq);
    page.on('dialog', onDlg);
    try {
      const html = [
        '<img src=x onerror="window.__pwned=1">',
        '<a href="jav&#x09;ascript:window.__pwned=1">a</a>',
        '<svg><script>window.__pwned=1</script></svg>',
        '<svg><animate attributeName="href" values="javascript:window.__pwned=1"/></svg>',
        '<svg><a href="javascript:window.__pwned=1"><text y="20">a</text></a></svg>',
        '<style>body { display: none }</style>',
        '<iframe srcdoc="<script>parent.__pwned=1</script>"></iframe>',
        '<form><button formaction="javascript:window.__pwned=1">b</button></form>',
        '<div style="background:url(http://example.invalid/x)">bg</div>',
        '<math><mtext><table><mglyph><style><img src=x onerror="window.__pwned=1">',
        '<object data="http://example.invalid/o"></object><embed src="http://example.invalid/e">',
        '<div role="group" aria-label="evil" aria-owns="nb-run-all nb-restart" aria-controls="nb-cells" ' +
          'aria-activedescendant="nb-title" aria-flowto="tab-repl">own</div>',
        '<svg><a href="https://example.com/" tabindex="1"><text y="20">t</text></a>' +
          '<rect tabindex="2" width="5" height="5"/></svg>',
        // images through CSS functions other than url(), and escapes
        '<svg><rect width="5" height="5" mask="image-set(\'http://example.invalid/m.png\' 1x)"/>' +
          '<rect width="5" height="5" mask="-webkit-image-set(\'http://example.invalid/w.png\' 1x)"/>' +
          '<rect width="5" height="5" fill="\\75 rl(http://example.invalid/f.png)"/></svg>',
        '<div style="background:image(\'http://example.invalid/i.png\')">i</div>',
      ];
      const svgs = html.filter(s => s.startsWith('<svg'));
      const md = ['[x](javascript:window.__pwned=1)', '![x](http://example.invalid/t.png)', ...html];
      const src = '(import notebook)\n' +
        html.map(s => `(show (html ${scm(s)}))`).join('\n') + '\n' +
        svgs.map(s => `(show (svg ${scm(s)}))`).join('\n') + '\n' +
        md.map(s => `(show (markdown ${scm(s)}))`).join('\n');
      const i = await nbEval(src);
      assert(await nbStatus(i) === 'ok', 'cell ok: ' + await nbOut(i));
      await page.click('#nb-end-text');
      const m = (await nbCells()) - 1;
      await nbSrc(m).fill(md.join('\n\n'));
      await nbSrc(m).press('Shift+Enter');
      const outs = [...html.map(s => ({ k: 'display', mime: 'text/html', data: s, id: null })),
                    ...svgs.map(s => ({ k: 'display', mime: 'image/svg+xml', data: s.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"'), id: null })),
                    ...md.map(s => ({ k: 'display', mime: 'text/markdown', data: s, id: null }))];
      const nbJson = JSON.stringify({ format: 'chicken-notebook', version: 1, meta: { title: 'xss' }, cells: [
        { id: 'x1', type: 'code', source: '1', count: 1, outputs: outs },
        { id: 'x2', type: 'markdown', source: md.join('\n\n') }] });
      const scan = () => page.evaluate(() => {
        const bad = [];
        for (const e of document.querySelectorAll('#panel-notebook *')) {
          for (const a of e.attributes) if (/^on/i.test(a.name)) bad.push(e.localName + '[' + a.name + ']');
          if (/^(script|iframe|foreignobject|animate|set|style|object|embed|math|form)$/i.test(e.localName) &&
              !e.matches('form.nb-stdin')) bad.push(e.localName);   // (the page's own stdin fields)
          const src = e.getAttribute('src') || (e.localName === 'a' ? '' : e.getAttribute('href')) || '';
          if (/^\s*(javascript|vbscript):|example\.invalid/i.test(src)) bad.push(e.localName + ' ' + src);
          if (/^\s*(javascript|vbscript|data):/i.test(e.getAttribute('href') || '')) bad.push(e.localName + ' href');
          if (Number(e.getAttribute('tabindex')) > 0) bad.push(e.localName + ' tabindex');
          const st = e.getAttribute('style') || '';
          if (/url\(/i.test(st)) bad.push('style ' + st);
          // (markdown links the URLs in the text: links load nothing)
          if (e.closest('.nb-rich, .nb-md')) for (const a of e.attributes)
            if (/example\.invalid|image-set|\\/i.test(a.value) && !(e.localName === 'a' && a.name === 'href'))
              bad.push(e.localName + '[' + a.name + ']=' + a.value);
          const box = e.closest('.nb-rich, .nb-md');
          if (box) for (const a of e.attributes) {
            if (!/^aria-/.test(a.name)) continue;
            for (const id of a.value.split(/\s+/)) {
              const t = id && document.getElementById(id);
              if (t && t.closest('.nb-rich, .nb-md') !== box) bad.push(a.name + '=' + id);
            }
          }
        }
        return { bad, pwned: window.__pwned, rich: document.querySelectorAll('#nb-cells .nb-rich').length };
      });
      await page.waitForTimeout(300);
      let r = await scan();
      assert(!r.bad.length && r.pwned === undefined, 'outputs and markdown: ' + JSON.stringify(r));
      await accepting(() => page.setInputFiles('#nb-file', { name: 'xss.json', mimeType: 'application/json', buffer: Buffer.from(nbJson) }));
      await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 2);
      await page.waitForTimeout(300);
      r = await scan();
      assert(r.rich >= outs.length - 2, 'imported outputs rendered: ' + r.rich);
      assert(!r.bad.length && r.pwned === undefined, 'imported: ' + JSON.stringify(r));
      assert(!dialogs.length, 'dialogs: ' + dialogs);
      assert(!requests.length, 'requests: ' + requests);
    } finally {
      page.off('request', onReq);
      page.off('dialog', onDlg);
    }
  });

  await check(P + 'notebook: markdown cells render and edit', async () => {
    await page.click('#nb-end-text');
    const i = (await nbCells()) - 1;
    assert(await nbSrc(i).evaluate(e => e === document.activeElement), 'new text cell in edit mode');
    await nbSrc(i).fill('## Title\n\nSome *em*, **strong** and `code`.\n\n- one\n- two\n\n```\n(+ 1 2)\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |');
    await nbSrc(i).press('Shift+Enter');
    const r = await page.$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-md`, e => ({
      h2: (e.querySelector('h2') || {}).textContent, em: !!e.querySelector('em'), strong: !!e.querySelector('strong'),
      code: !!e.querySelector('p code'), li: e.querySelectorAll('ul li').length, pre: (e.querySelector('pre code') || {}).textContent,
      td: e.querySelectorAll('table td').length, visible: !!e.offsetParent,
    }));
    assert(r.h2 === 'Title' && r.em && r.strong && r.code && r.li === 2 && r.pre === '(+ 1 2)' && r.td === 2 && r.visible,
           'rendered ' + JSON.stringify(r));
    assert(!(await nbSrc(i).isVisible()), 'editor hidden');
    await nbCell(i).locator('.nb-md').dblclick();
    assert(await nbSrc(i).isVisible() && await nbSrc(i).evaluate(e => e === document.activeElement), 'double-click edits');
    await nbSrc(i).press('Shift+Enter');
    assert(await nbCell(i).locator('.nb-md h2').isVisible(), 'rendered again');
    // time linear in the source (a reload renders every saved cell):
    // about 500 KB of input each
    const slow = await page.evaluate(() => {
      const L = window.ChickenNotebookLib;
      const inputs = {
        'backtick runs, longest first': Array.from({ length: 1000 }, (_, i) => '`'.repeat(1000 - i)).join('a'),
        'backtick runs, shortest first': Array.from({ length: 1000 }, (_, i) => '`'.repeat(i + 1)).join('a'),
        'unclosed backticks and brackets': '`[a'.repeat(170000),
        'unclosed emphasis': '*a _b ~~c '.repeat(50000),
        'nested brackets': '['.repeat(250000) + ']'.repeat(250000),
      };
      const r = [];
      for (const [k, s] of Object.entries(inputs)) {
        const t = performance.now();
        L.renderMarkdown(s, document, 'perf-');
        const ms = performance.now() - t;
        if (ms > 1000) r.push(k + ': ' + Math.round(ms) + ' ms');
      }
      // short table rows: one cell for the missing ones, not N each
      const N = 3000, t = performance.now();
      const table = L.renderMarkdown('|a'.repeat(N) + '\n' + '|-'.repeat(N) + '\n' + '|\n'.repeat(N),
                                     document, 'perf-');
      const tableMs = performance.now() - t, tds = table.querySelectorAll('td');
      if (tableMs > 1000) r.push('short table rows: ' + Math.round(tableMs) + ' ms');
      const ragged = [...L.renderMarkdown('|a|b|c|\n|-|-|-|\n|1|\n|1|2|3|4|', document, 'perf-')
        .querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => td.textContent + '/' + td.colSpan).join(' '));
      // a closer must be as long as the opener
      const code = [...L.renderMarkdown('`a``b` and ``c`d``', document, 'perf-').querySelectorAll('code')]
        .map(e => e.textContent);
      return { r, code, tds: tds.length, ragged };
    });
    assert(!slow.r.length, 'slow markdown: ' + slow.r.join('; '));
    assert(slow.tds === 6000, 'short table rows: ' + slow.tds + ' cells');
    assert(JSON.stringify(slow.ragged) === JSON.stringify(['1/1 /2', '1/1 2/1 3/1']), 'ragged rows ' + JSON.stringify(slow.ragged));
    assert(JSON.stringify(slow.code) === JSON.stringify(['a``b', 'c`d']), 'code spans ' + JSON.stringify(slow.code));
  });

  await check(P + 'notebook: the Scheme highlighter', async () => {
    const r = await page.evaluate(() => {
      const L = window.ChickenNotebookLib, S = window.ChickenLangScheme, bad = [];
      const kinds = s => S.highlight(s).filter(p => p[0]).map(p => p[0] + ':' + p[1]);
      const expect = (s, want) => {
        const got = kinds(s);
        if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(JSON.stringify(s) + ' gave ' + JSON.stringify(got));
      };
      expect('(define (f x) (if x 1 2))',
             ['paren:(', 'special:define', 'paren:(', 'paren:)', 'paren:(', 'special:if', 'number:1', 'number:2', 'paren:))']);
      expect('(list define if) [let ()]', ['paren:(', 'paren:)', 'paren:[', 'special:let', 'paren:()]']);
      expect("'(if a) `(b ,(when c) ,@d) #(do)",
             ['quote:\'', 'paren:(', 'paren:)', 'quote:`', 'paren:(', 'quote:,', 'paren:(', 'special:when', 'paren:)',
              'quote:,@d', 'paren:)', 'paren:#(', 'paren:)']);
      expect("'sym 'a.b 'x: '1", ['quote:\'sym', 'quote:\'a.b', 'quote:\'', 'keyword:x:', 'quote:\'', 'number:1']);
      expect('; line\n#| a #| nested |# b |# x', ['comment:; line', 'comment:#| a #| nested |# b |#']);
      expect('#;(a (b)) c #; #; d e f (g #;) h #;\'(i) j',
             ['comment:#;(a (b))', 'comment:#; #; d e', 'paren:(', 'comment:#;', 'paren:)', 'comment:#;\'(i)']);
      expect('"a\\"b\nc" #\\a #\\space #\\x41 #\\( #\\) #\\; #\\" #\\|',
             ['string:"a\\"b\nc"', 'char:#\\a', 'char:#\\space', 'char:#\\x41', 'char:#\\(', 'char:#\\)', 'char:#\\;',
              'char:#\\"', 'char:#\\|']);
      expect('1 -2 3.5 .5 1. 1/2 1e10 -1.5e-3 #x1F #b101 #o17 #e1.5 #i1/3 #x#e10 +inf.0 -nan.0 1+2i +i 1@2',
             ['1', '-2', '3.5', '.5', '1.', '1/2', '1e10', '-1.5e-3', '#x1F', '#b101', '#o17', '#e1.5', '#i1/3', '#x#e10',
              '+inf.0', '-nan.0', '1+2i', '+i', '1@2'].map(x => 'number:' + x));
      expect('- ... + 1+ a1 #b2 #o8 #xg inf.0 1/ 1e', []);
      expect('#t #f #true #false #!eof #!optional #!rest #!key #!default #:k k: : |a b| |x:|',
             ['#t', '#f', '#true', '#false', '#!eof', '#!optional', '#!rest', '#!key', '#!default'].map(x => 'constant:' + x)
               .concat(['keyword:#:k', 'keyword:k:']));
      expect('#u8(1) #U8() #\'f', ['paren:#u8(', 'number:1', 'paren:)', 'paren:#U8()', 'quote:#\'f']);
      // as CHICKEN reads them: {} are parens; ' , end a token, ` does not
      expect("{if x} (a{b}) (1,2) '(a'b) a`b", ['paren:{', 'special:if', 'paren:}', 'paren:(', 'paren:{', 'paren:})', 'paren:(',
                                                'number:1', 'quote:,', 'number:2', 'paren:)', 'quote:\'', 'paren:(', 'quote:\'b',
                                                'paren:)']);
      // #|, #; and "#! " are comments at the start of a token only
      expect('a#|b|# 1#;2\n(c#! d)', ['comment:;2', 'paren:(', 'paren:)']);
      expect('#!/usr/bin/env csi -s (\n#! x (\n(x #!eof)', ['comment:#!/usr/bin/env csi -s (', 'comment:#! x (', 'paren:(',
                                                           'constant:#!eof', 'paren:)']);
      // a #; datum leaves the head of the form and a quote as they were
      expect("(#;x define y) '#;a b '#;(x) (if y)", ['paren:(', 'comment:#;x', 'special:define', 'paren:)', 'quote:\'',
                                                   'comment:#;a', 'quote:b', 'quote:\'', 'comment:#;(x)', 'paren:(',
                                                   'paren:)']);
      expect('(and-let* ()) (cut f <>) (time x) (: f (-> fixnum))', ['paren:(', 'special:and-let*', 'paren:())', 'paren:(',
             'special:cut', 'paren:)', 'paren:(', 'special:time', 'paren:)', 'paren:(', 'special::', 'paren:(', 'paren:))']);
      // unterminated: to the end
      expect('(a "open', ['paren:(', 'string:"open']);
      expect('x #| open #| more |# still', ['comment:#| open #| more |# still']);
      expect('|bar ( "', []);
      expect('#\\', ['char:#\\']);
      // the texts add up to the source; the parens are scan()'s (but for
      // those of a #; datum, which are comment)
      const tricky = ['', '#', "'", ',@', '#\\', '#;', '#|', '|#', '"\\', '|\\', '#u8', '#\\😀x', 'a#|b|#c', 'a|b c|d (e)',
                      '#\\a#\\(b', 'x#;(y)', '((#;#;))', ')))', '\r\n\t\u00a0 x', '#\\(#| ( |#', '|a|#| ( |#', '#! (', 'a#! (',
                      '"s"#! (', '{[(}])'];
      let seed = 7;
      const rnd = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
      const A = ['(', ')', '[', ']', '{', '}', '"', '|', ';', '#', '\\', '\n', ' ', 'a', '1', "'", ',', '`', '@', 'u8', 'x', ':',
                 '#|', '|#', '#;', '#\\', '#!', '/', '😀', 'if'];
      for (let k = 0; k < 20000; k++) { let s = ''; for (let m = rnd(24); m > 0; m--) s += A[rnd(A.length)]; tricky.push(s); }
      for (const s of tricky) {
        const p = S.highlight(s);
        if (p.map(x => x[1]).join('') !== s) { bad.push('texts of ' + JSON.stringify(s)); continue; }
        if (p.some((x, k) => !x[1] || (k && x[0] === p[k - 1][0]))) bad.push('pieces of ' + JSON.stringify(s));
        if (s.includes('#;')) continue;
        const want = [], got = [];
        S.scan(s, (kind, i) => { if (kind === 'open' || kind === 'close') want.push(i); });
        let at = 0;
        for (const [k, t] of p) {
          if (k === 'paren') for (let j = 0; j < t.length; j++) if ('()[]{}'.includes(t[j])) got.push(at + j);
          at += t.length;
        }
        if (want.join() !== got.join()) bad.push('parens of ' + JSON.stringify(s) + ': ' + want + ' / ' + got);
        if (bad.length > 10) break;
      }
      // linear time
      const slow = [];
      for (const [k, s] of Object.entries({
        code: '(define (f n) (if (= n 0) 1 (* n (f (- n 1))))) ; c\n"s" #\\a \'x #t\n'.repeat(10000),
        'block comments': '#|'.repeat(250000), quotes: '"'.repeat(500000), bars: '|'.repeat(500000),
        'datum comments': '#;'.repeat(250000), parens: '('.repeat(250000) + ')'.repeat(250000), chars: '#\\'.repeat(250000),
        prefixes: "',@`".repeat(125000), atoms: 'a'.repeat(500000),
      })) {
        const t = performance.now();
        S.highlight(s);
        const ms = performance.now() - t;
        if (ms > 1000) slow.push(k + ': ' + Math.round(ms) + ' ms');
      }
      // as DOM, and line by line
      const d = L.highlightDom(document, S.highlight('(a "b\nc")\n(d)'));
      const dom = { text: d.textContent, kids: [...d.childNodes].map(e => e.className || '#text') };
      const lines = JSON.stringify(L.highlightLines('(a "b\nc")\n\n', S.highlight));
      // fenced code of the page's languages: Scheme (or no language) and
      // JavaScript are colored, now or (lazy) by colorCode
      const langs = [S, window.ChickenLangJs], syn = s => (langs.find(l => l.syn === s) || {}).highlight;
      const src = '```\n(if a)\n```\n\n```scheme\n"s"\n```\n\n```python\nif a: "s"\n```\n\n```js\nf()\n```';
      const codes = md => [...md.querySelectorAll('pre code')].map(c => c.querySelectorAll('span').length + ':' + c.textContent);
      const pres = codes(L.renderMarkdown(src, document, 't-', { langs }));
      const lazy = L.renderMarkdown(src, document, 't-', { langs, lazy: true }), div = document.createElement('div');
      div.appendChild(lazy);
      const before = codes(div);
      const left = L.colorCode(div, syn);
      const after = codes(div);
      // at most 32 KB of code is colored per call
      const big = '```\n' + '(a)\n'.repeat(5000) + '```\n\n```\n' + '(b)\n'.repeat(5000) + '```';
      const capped = [...L.renderMarkdown(big, document, 't-', { langs }).querySelectorAll('pre code')].map(c => c.childElementCount > 0);
      // what CHICKEN's reader takes for a whole, or not
      const bal = ['#;(a\n b) (c)', '(a#;(b\n)', '(f x#;c (\n)', '#! /usr/bin/csi -s (\n(x)', '{a [b]}', '(a {b) }', '(a]',
                   '(a#|b c|#)'].map(s => s + ' ' + S.balance(s).ok);
      return { bad, slow, dom, lines, pres, before, after, left: L.HIGHLIGHT_MAX - left, capped, bal };
    });
    assert(!r.bad.length, r.bad.join('\n'));
    assert(!r.slow.length, 'slow: ' + r.slow.join('; '));
    assert(r.dom.text === '(a "b\nc")\n(d)' &&
           r.dom.kids.join() === 'syn-paren,#text,syn-string,syn-paren,#text,syn-paren,#text,syn-paren', 'highlightDom ' + JSON.stringify(r.dom));
    assert(r.lines === '[[["paren","("],["","a "],["string","\\"b"]],[["string","c\\""],["paren",")"]],[],[]]', 'lines ' + r.lines);
    const fenced = ['3:(if a)', '1:"s"', '0:if a: "s"', '1:f()'];
    assert(JSON.stringify(r.pres) === JSON.stringify(fenced) && JSON.stringify(r.after) === JSON.stringify(fenced) &&
           JSON.stringify(r.before) === JSON.stringify(['0:(if a)', '0:"s"', '0:if a: "s"', '0:f()']) && r.left === 12,
           'fenced code ' + JSON.stringify([r.pres, r.before, r.after, r.left]));
    assert(JSON.stringify(r.capped) === '[true,false]', 'fenced code budget ' + JSON.stringify(r.capped));
    assert(r.bal.join() === ['#;(a\n b) (c) true', '(a#;(b\n) true', '(f x#;c (\n) true', '#! /usr/bin/csi -s (\n(x) true',
                             '{a [b]} true', '(a {b) } false', '(a] false', '(a#|b c|#) true'].join(), 'balance ' + r.bal.join(' / '));
  });

  // ten uses of a group of ten uses of ...: 10^5 elements from 1.2 KB
  await check(P + 'notebook: nested <use> in markup is bounded', async () => {
    const r = await page.evaluate(async () => {
      const L = window.ChickenNotebookLib;
      const bomb = lv => {
        let s = '<defs><g id="l0"><rect width="1" height="1"/></g>';
        for (let k = 1; k <= lv; k++) s += `<g id="l${k}">` + `<use href="#l${k - 1}"/>`.repeat(10) + '</g>';
        return s + `</defs><use href="#l${lv}"/>`;
      };
      const sprite = '<defs><symbol id="s"><rect width="2" height="2"/><circle r="1"/></symbol>' +
        '<g id="t"><use href="#s"/><use href="#s" x="3"/></g></defs>' +
        Array.from({ length: 100 }, (_, i) => `<use href="#t" y="${i * 3}"/>`).join('') +
        '<g id="c"><use href="#c"/></g>';
      const doc = s => '<svg xmlns="http://www.w3.org/2000/svg">' + s + '</svg>';
      const out = {};
      const cases = {
        svg: [doc(bomb(5)), 'svg'], html: ['<p>a</p><svg>' + bomb(5) + '</svg>', 'html'], sprite: [doc(sprite), 'svg'],
      };
      for (const [k, [src, kind]] of Object.entries(cases)) {
        const box = document.createElement('div');
        box.className = 'nb-rich';
        document.body.appendChild(box);
        const t = performance.now();
        box.appendChild(L.sanitizeMarkup(src, kind, 'use-' + k + '-'));
        box.getBoundingClientRect();
        await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
        // the elements rendered, each use counting what it copies
        const inst = (el, d) => {
          if (d > 32) return Infinity;
          let n = 1;
          const t = el.localName === 'use' && document.getElementById((el.getAttribute('href') || '').slice(1));
          if (t) n += inst(t, d + 1);
          for (const c of el.children) n += inst(c, d);
          return n;
        };
        out[k] = { ms: Math.round(performance.now() - t), uses: box.querySelectorAll('use').length,
                   top: box.querySelectorAll('svg > use').length, rendered: inst(box, 0) };
        box.remove();
      }
      return out;
    });
    // (the budget is 2000 here; the uses in <defs> are counted too)
    for (const k of ['svg', 'html']) {
      assert(r[k].ms < 1000, k + ' bomb rendered in ' + r[k].ms + ' ms');
      assert(r[k].rendered < 5000, k + ' bomb kept ' + JSON.stringify(r[k]));
    }
    // a sprite well under the budget is kept whole; a cycle is dropped
    assert(r.sprite.uses === 102 && r.sprite.top === 100, 'sprite ' + JSON.stringify(r.sprite));
  });

  // twenty 800x800 rects sharing five blurs and dilations: minutes a paint
  await check(P + 'notebook: filters in markup are bounded', async () => {
    const r = await page.evaluate(() => {
      const L = window.ChickenNotebookLib;
      const doc = s => '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800">' + s + '</svg>';
      const heavy = '<filter id="f">' +
        '<feGaussianBlur stdDeviation="30"/><feMorphology operator="dilate" radius="40"/>'.repeat(5) + '</filter>';
      const shadow = '<filter id="s"><feGaussianBlur in="SourceAlpha" stdDeviation="3"/><feOffset dx="2" dy="2"/>' +
        '<feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>';
      const rects = (n, f) => `<rect width="800" height="800" filter="url(#${f})"/>`.repeat(n);
      const cases = {
        heavy: [doc(heavy + rects(20, 'f')), 'svg'],
        shadows: [doc(shadow + rects(20, 's')), 'svg'],
        uses: [doc(shadow + '<defs><g id="g"><rect width="9" height="9" filter="url(#s)"/></g></defs>' +
                   '<use href="#g"/>'.repeat(20)), 'svg'],
        mask: [doc(shadow + '<mask id="m"><rect width="9" height="9" fill="white" filter="url(#s)"/></mask>' +
                   '<rect width="9" height="9" mask="url(#m)"/>'), 'svg'],
        css: ['<div style="width:800px;height:800px;filter:' + 'blur(30px) '.repeat(40) + '">x</div>' +
              '<p style="color:red;text-shadow:' + Array(40).fill('0 0 9px red').join(',') + '">t</p>' +
              '<svg width="800" height="800"><rect width="800" height="800" filter="' + 'blur(9px) '.repeat(40) + '"/></svg>' +
              '<p style="filter:blur(1px)">kept</p>', 'html'],
      };
      const out = {};
      for (const [k, [src, kind]] of Object.entries(cases)) {
        const box = document.createElement('div');
        box.appendChild(L.sanitizeMarkup(src, kind, 'flt-' + k + '-'));
        out[k] = { filtered: box.querySelectorAll('[filter]').length,
                   styles: [...box.querySelectorAll('[style]')].map(e => e.getAttribute('style')) };
      }
      return out;
    });
    const J = x => JSON.stringify(x);
    assert(r.heavy.filtered === 0, 'heavy ' + J(r.heavy));
    // a drop shadow weighs 7: nine of them fit
    assert(r.shadows.filtered === 9, 'shadows ' + J(r.shadows));
    assert(r.uses.filtered === 0, 'one filtered element, copied 20 times ' + J(r.uses));
    assert(r.mask.filtered === 0, 'in a mask ' + J(r.mask));
    assert(r.css.filtered === 0 && J(r.css.styles) === J(['width:800px; height:800px', 'color:red', 'filter:blur(1px)']),
           'css ' + J(r.css));
  });

  // HTML reaches the parser only as tidyHtml writes it again (so that it
  // sees no handler, which Chromium reports to the CSP even in an inert
  // document): what the page shows of it is what it would show of the
  // markup itself; a <bdi> and dir are set after their children, the
  // children of a <bdi> in a <span>; what nests too deep is refused, and
  // the output says so
  await check(P + 'notebook: HTML is tidied before it is parsed; <bdi> and dir; links; too deep is refused', async () => {
    const r = await page.evaluate(() => {
      const L = window.ChickenNotebookLib;
      const shown = f => { const d = document.createElement('div'); d.appendChild(f); return d.innerHTML; };
      const raw = s => shown(L.rebuildHtml(new DOMParser().parseFromString('<!doctype html><html><head></head><body>' + s,
                                                                         'text/html').body, 't-', 2000, document));
      const same = ['<p>a<p>b', '<ul><li>a<li>b</ul>', '<table><tr><td>1<td>2<tr><td>3</table>', '<b><i>x</b>y</i>',
        '<a href="https://call-cc.org/"><a>x', '<div/>x', 'x</p>y', '<br></br>', '<dl><dt>a<dd>b</dl>', '<ruby>a<rt>b</ruby>',
        '<svg><rect/><g><path d="M0 0h1"/></g></svg>z', '<details open><summary>s</summary>d</details>', '<p>1 < 2 & 3 > 2</p>',
        '<p dir=rtl>x</p><bdi dir=ltr id=b>y<b>z</b></bdi>', '<span title="a&quot;b" lang=en>q</span><foo>w</foo>'];
      const differ = same.filter(s => raw(s) !== shown(L.sanitizeMarkup(s, 'html', 't-'))).map(s => s + ' -> ' + raw(s) +
                                                                                             ' / ' + shown(L.sanitizeMarkup(s, 'html', 't-')));
      const bdi = shown(L.sanitizeMarkup('<bdi dir=rtl>a<b>b</b></bdi><p dir=auto>c</p>', 'html', 'b-'));
      const links = shown(L.sanitizeMarkup('<a href="https://call-cc.org/">c</a><a href="#f">f</a>', 'html', 'l-'));
      // the time to show markup (and lay it out), against that of the same
      // markup without a <bdi> or dir: in time linear in the children,
      // not quadratic (7 times the other with the attributes set first)
      const time = s => {
        const t = performance.now();
        const box = document.createElement('div');
        box.appendChild(L.sanitizeMarkup(s, 'html', 'w-'));
        document.body.appendChild(box);
        box.getBoundingClientRect();
        const ms = Math.round(performance.now() - t);
        box.remove();
        return ms;
      };
      const ms = time('<bdi>' + '<span dir=auto>t</span>'.repeat(40000) + '</bdi>' + '<p dir=auto>' + '<b>t</b>'.repeat(40000));
      const plainMs = time('<i>' + '<span>t</span>'.repeat(40000) + '</i>' + '<p>' + '<b>t</b>'.repeat(40000));
      let deep = null;
      try { L.sanitizeMarkup('<div>'.repeat(5000), 'html', 'd-'); } catch (e) { deep = e.message; }
      return { differ, bdi, links, ms, plainMs, deep };
    });
    assert(!r.differ.length, 'shown otherwise when tidied: ' + r.differ.join('; '));
    assert(r.bdi === '<bdi dir="rtl"><span>a<b>b</b></span></bdi><p dir="auto">c</p>', 'bdi ' + r.bdi);
    assert(r.links === '<a href="https://call-cc.org/" rel="noopener noreferrer" target="_blank">c</a><a href="#l-f">f</a>',
           'a link out opens apart: ' + r.links);
    assert(r.ms < 3 * r.plainMs + 300, 'a <bdi> and a dir=auto <p> of 40000 children each in ' + r.ms + ' ms, without them ' +
           r.plainMs + ' ms');
    assert(r.deep === 'the HTML nests more than 4096 elements deep', 'too deep: ' + r.deep);
    const i = await nbEval('(import notebook)\n(show (html (apply string-append (vector->list (make-vector 5000 "<div>")))))\n(show (html "<b>after</b>"))');
    const out = await page.$$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-out > *`, l => l.map(e => e.className + ':' + e.textContent));
    assert(await nbStatus(i) === 'ok' && out.join('|') ===
           'nb-note bad:Could not show the text/html output: the HTML nests more than 4096 elements deep|nb-rich:after',
           'the output of a cell: ' + out.join('|'));
  });

  // The parser of an SVG reads no DOCTYPE (its entities and default
  // attributes would bring handlers back, which Chromium reports as
  // violations of the page's CSP even in an inert document) and makes no
  // HTML element (whose <bdi> or dir=auto costs time quadratic in its
  // children; rebuild drops them anyway)
  await check(P + 'notebook: an SVG is parsed without its DOCTYPE, and with no HTML in it', async () => {
    const errs = [];
    const onMsg = m => { if (m.type() === 'error') errs.push(m.text()); };
    page.on('console', onMsg);
    try {
      const r = await page.evaluate(() => {
        const L = window.ChickenNotebookLib, NS = 'xmlns="http://www.w3.org/2000/svg"';
        const shown = s => {
          try {
            const d = document.createElement('div');
            d.appendChild(L.sanitizeMarkup(s, 'svg', 's-'));
            return d.innerHTML;
          } catch (e) { return 'refused: ' + e.message; }
        };
        const doctype = [`<!DOCTYPE svg [<!ENTITY e "<g onclick='x'/>">]><svg ${NS}>&e;</svg>`,
                         `<!DOCTYPE svg [<!ATTLIST svg onload CDATA "x">]><svg ${NS}><rect width="2"/></svg>`,
                         `<!DOCTYPE svg [<!-- ' -->]><svg ${NS} onload="x"><rect width="2"/></svg>`,
                         `<!DOCTYPE svg [<?pi ' ?>]><svg ${NS} onload="x"><rect width="2"/></svg>`].map(shown);
        const t = performance.now();
        const html = shown(`<svg ${NS} xmlns:h="http://www.w3.org/1999/xhtml"><h:bdi>` +
                           '<h:span dir="auto">t</h:span>'.repeat(20000) + '</h:bdi><h:p dir="auto">' +
                           '<h:b>t</h:b>'.repeat(20000) + '</h:p><rect width="3"/></svg>');
        return { doctype, html, ms: Math.round(performance.now() - t) };
      });
      await page.waitForTimeout(300);
      assert(JSON.stringify(r.doctype) === JSON.stringify(['refused: the SVG is not well-formed XML',
                                                           ...Array(3).fill('<svg><rect width="2"></rect></svg>')]),
             'with a DOCTYPE: ' + JSON.stringify(r.doctype));
      assert(!errs.length, 'console errors: ' + JSON.stringify(errs));
      assert(r.html === '<svg><rect width="3"></rect></svg>', 'HTML in it: ' + r.html);
      assert(r.ms < 2000, 'a <h:bdi> and a dir=auto <h:p> of 20000 children each in ' + r.ms + ' ms');
    } finally { page.off('console', onMsg); }
  });

  await check(P + 'notebook: command mode keys', async () => {
    const a = await nbNew('(+ 10 1)');
    await nbNew('(+ 10 2)');
    const focused = () => page.evaluate(() => {
      const a = document.activeElement;
      return a.matches('#nb-cells > li') ? [...a.parentNode.children].indexOf(a) : -1;
    });
    const n0 = await nbCells();
    await nbSrc(a).press('Escape');
    assert(await focused() === a, 'Esc selects the cell');
    await page.keyboard.press('j');
    assert(await focused() === a + 1, 'j');
    await page.keyboard.press('k');
    assert(await focused() === a, 'k');
    await page.keyboard.press('b');
    assert(await nbCells() === n0 + 1 && await focused() === a + 1, 'b inserts below');
    await page.keyboard.press('d');
    await page.keyboard.press('d');
    assert(await nbCells() === n0, 'd d deletes');
    assert(await page.isVisible('#nb-toast') && /Undo/.test(await page.textContent('#nb-toast')), 'undo toast');
    await page.keyboard.press('z');
    assert(await nbCells() === n0 + 1, 'z restores');
    await page.keyboard.press('d');
    await page.keyboard.press('d');
    assert(await focused() === a + 1, 'the next cell is selected: ' + await focused());
    await page.keyboard.press('m');
    assert(await nbCell(a + 1).getAttribute('data-type') === 'markdown', 'm');
    await page.keyboard.press('y');
    assert(await nbCell(a + 1).getAttribute('data-type') === 'code', 'y');
    assert(await nbSrc(a + 1).inputValue() === '(+ 10 2)', 'source kept');
    await page.keyboard.press('Alt+ArrowUp');
    assert(await nbSrc(a).inputValue() === '(+ 10 2)' && await focused() === a, 'Alt+Up moves the cell');
    await page.keyboard.press('Alt+ArrowDown');
    assert(await nbSrc(a + 1).inputValue() === '(+ 10 2)', 'Alt+Down moves it back');
    await page.keyboard.press('l');
    assert(await nbCell(a + 1).getAttribute('data-lang') === 'js', 'l: JavaScript');
    await page.keyboard.press('l');
    assert(await nbCell(a + 1).getAttribute('data-lang') === 'scheme', 'l again: Scheme');
    await page.keyboard.press('Shift+Enter');
    await nbWait(a + 1);
    assert((await nbValues(a + 1)).join() === '12', 'Shift+Enter in command mode runs');
    // Tab reaches the run button, the editor and the tools of a cell
    await nbCell(a).focus();
    const seen = [];
    for (let k = 0; k < 10 && !/source/.test(seen[seen.length - 1]); k++) {   // Tab in an editor indents
      await page.keyboard.press('Tab');
      seen.push(await page.evaluate(() => document.activeElement.getAttribute('aria-label') || document.activeElement.className));
    }
    assert(seen.some(s => /^Run cell/.test(s)) && seen.some(s => /source/.test(s)) && seen.some(s => /is Scheme: switch/.test(s)) &&
           seen.some(s => /^Move cell .* down/.test(s)) && seen.some(s => /^Delete cell/.test(s)), 'tab order ' + seen.join(', '));
  });

  await check(P + 'notebook: upload from More, then load it in a cell', async () => {
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), menu('Upload files')]);
    await fc.setFiles({ name: 'nbup.scm', mimeType: 'text/plain', buffer: Buffer.from('(define nbup-val 99)\n') });
    await page.waitForFunction(() => /nbup\.scm/.test(document.getElementById('nb-toast-text').textContent));
    const i = await nbEval('(load "nbup.scm") nbup-val');
    assert((await nbValues(i)).join() === '99', 'value ' + await nbOut(i));
  });

  // (the hint is the first language's, lang-scheme.js's uploadHint)
  await check(P + 'notebook: an upload\'s toast says how Scheme loads it', async () => {
    await page.setInputFiles('#nb-upload', [{ name: 'nbhint.scm', mimeType: 'text/plain', buffer: Buffer.from('(define nbhint 1)\n') },
                                            { name: 'nbhint2.scm', mimeType: 'text/plain', buffer: Buffer.from('(define nbhint2 2)\n') }]);
    await page.waitForFunction(() => /nbhint2\.scm/.test(document.getElementById('nb-toast-text').textContent));
    const t = await page.textContent('#nb-toast-text');
    assert(t === 'Uploaded nbhint.scm, nbhint2.scm. Load it with (load "nbhint.scm").', 'toast: ' + t);
  });

  await check(P + 'notebook: settings re-theme it but do not restart the kernel', async () => {
    await nbEval('(define p21 5)');
    const setTheme = async t => {
      await menu('Settings');
      await page.waitForSelector('#settings[open]');
      await page.check(`input[name="theme"][value="${t}"]`);
      await page.click('#settings .actions .btn.primary');
      // (the dialog's close event, which applies the theme, comes after
      // it is closed: the theme applied)
      await page.waitForFunction(t => (t === 'auto' ? !document.documentElement.dataset.theme
                                        : document.documentElement.dataset.theme === t), t);
    };
    await setTheme('dark');
    const bg = await page.$eval('.nb-editor', e => getComputedStyle(e).backgroundColor);
    assert(await page.evaluate(() => document.documentElement.dataset.theme) === 'dark' && bg === 'rgb(14, 13, 12)', 'dark editor ' + bg);
    assert(/restart the kernel/.test(await page.textContent('#nb-notice-text')), 'restart notice');
    const i = await nbEval('p21');
    assert((await nbValues(i)).join() === '5', 'still bound: ' + await nbOut(i));
    await setTheme('auto');
    assert(await page.evaluate(() => !document.documentElement.dataset.theme), 'back to auto');
    await page.click('#nb-notice-close');
  });

  // the layout check of the REPL tab, on the Notebook tab
  for (const width of [360, 320]) await check(P + `notebook: no horizontal scroll at ${width} px`, async () => {
    await page.setViewportSize({ width, height: 740 });
    const i = await nbEval('(make-string 300 #\\x)');
    await nbCell(i).scrollIntoViewIfNeeded();
    const o = await overflow();
    assert(o.sw <= o.cw && o.bw <= o.cw && !o.wide.length, 'notebook tab: ' + JSON.stringify(o));
    const bar = await page.$eval('.bar', e => [e.scrollWidth, e.clientWidth]);
    assert(bar[0] <= bar[1], 'header bar fits: ' + bar);
    const tb = await page.$$eval('#nb-toolbar > .btn', l => [...new Set(l.map(e => Math.round(e.getBoundingClientRect().top)))]);
    assert(tb.length === 1, 'toolbar on one row: ' + tb);
    const v = await page.$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-value`, e => [e.scrollWidth, e.clientWidth]);
    assert(v[0] > v[1], 'the long value scrolls in its own box: ' + v);
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  await check(P + 'notebook: Stop in a non-yielding primitive restarts the kernel', async () => {
    const before = await nbEval('(define pre-kill 1)');
    const i = await nbNew('(define big (expt 7 6000000))');
    await nbRun(i);
    await nbWait(i, /^running$/);
    await page.waitForTimeout(300);
    const t = Date.now();
    await page.click('#nb-stop');
    await nbWait(i, /^error$/, 20000);
    const ms = Date.now() - t;
    console.log('  # replaced in ' + ms + ' ms');
    assert(ms >= 2900, 'not before the 3 s watchdog');
    assert(/did not respond/.test(await nbOut(i)), 'note: ' + await nbOut(i));
    assert(await nbCell(before).getAttribute('data-stale') === 'true', 'earlier cells stale');
    const j = await nbEval('(+ 5 5)', 60000);
    assert((await nbValues(j)).join() === '10', '(+ 5 5)');
  });

  // the client last heard "sleeping": the slice that woke up is in the
  // primitive, and reports nothing
  await check(P + 'notebook: Stop after a sleep, in a non-yielding primitive, restarts the kernel', async () => {
    const i = await nbNew('(sleep 1) (define big (expt 7 60000000))');
    await nbRun(i);
    await waitNbStatus(/^sleeping$/);
    await page.waitForTimeout(1500);
    const t = Date.now();
    await page.click('#nb-stop');
    await nbWait(i, /^error$/, 20000);
    const ms = Date.now() - t;
    assert(ms >= 2900, 'not before the 3 s watchdog: ' + ms);
    assert(/did not respond/.test(await nbOut(i)), 'note: ' + await nbOut(i));
    const j = await nbEval('(+ 5 6)', 60000);
    assert((await nbValues(j)).join() === '11', '(+ 5 6)');
  });

  await check(P + 'notebook: Restart resets the counter and the state', async () => {
    const a = await nbEval('(define before-restart 1)');
    await page.click('#nb-restart');
    await waitNbStatus(/^ready$/, 60000);
    assert(await nbCell(a).getAttribute('data-stale') === 'true', 'old output stale');
    const i = await nbEval('before-restart');
    assert(await nbCountText(i) === '[1]', 'count ' + await nbCountText(i));
    assert(/unbound variable/.test(await nbOut(i)), 'unbound: ' + await nbOut(i));
  });

  await check(P + "notebook: after a Restart, a deleted cell's callback writes in this kernel's newest cell, and clears nothing", async () => {
    const old = await nbEval('(list "old" (* 6 7))');
    await nbEval('(+ 1 2)');
    await page.click('#nb-restart');
    await waitNbStatus(/^ready$/, 60000);
    const y = await nbEval('(+ 100 1)');
    const a = await jsEval("setTimeout(() => { console.log('orphan after restart'); scheme.clearOutput() }, 1500); 1");
    await nbCell(a).focus();
    await page.keyboard.press('d');
    await page.keyboard.press('d');
    await nbOutWait(y, /orphan after restart/, 5000);
    await page.waitForTimeout(300);
    assert(/^101\s*orphan after restart\s*$/.test(await nbOut(y)), 'not cleared: ' + JSON.stringify(await nbOut(y)));
    assert(!/orphan/.test(await nbOut(old)) && /"old" 42/.test(await nbOut(old)), 'the cell of the kernel before: ' + await nbOut(old));
  });

  await check(P + 'notebook: export and import .scm and .json', async () => {
    const cells = () => page.$$eval('#nb-cells > li', l => l.map(e => [e.dataset.type, e.querySelector('.nb-src').value]));
    const before = await cells();
    for (const [label, ext] of [['Export .scm', '.scm'], ['Export .json', '.json']]) {
      const [dl] = await Promise.all([page.waitForEvent('download'), menu(label)]);
      assert(dl.suggestedFilename().endsWith(ext), 'file name ' + dl.suggestedFilename());
      const text = fs.readFileSync(await dl.path(), 'utf8');
      if (ext === '.scm') assert(/^;; %%$/m.test(text) && /^;; %% \[markdown\]$/m.test(text), 'percent markers');
      else assert(JSON.parse(text).format === 'chicken-notebook', 'json format');
      await page.click('#nb-end-code');            // changed, then replaced by the import
      await accepting(() => page.setInputFiles('#nb-file', { name: 'nb' + ext, mimeType: 'text/plain', buffer: Buffer.from(text) }));
      await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n, before.length);
      const after = await cells();
      assert(JSON.stringify(after) === JSON.stringify(before), ext + ' round trip:\n' + JSON.stringify(before) + '\n' + JSON.stringify(after));
    }
    const r = await page.evaluate(() => {
      const L = window.ChickenNotebookLib, S = window.ChickenLangScheme;
      const split = S.splitPercent('(define a 1)\n\n(define (f)\n\n  "x\n\ny")\n\n; c\n(f)\r\n');
      const crlf = S.splitPercent(';; %%\r\n(+ 1 2)\r\n;; %% [markdown]\r\n;; # T\r\n');
      const j = L.fromJson(JSON.stringify({ format: 'chicken-notebook', version: 1, meta: {}, cells: [
        { id: 'd1', type: 'code', source: '1', outputs: [{ k: 'value', text: '1' }, { k: 'evil', text: 'x' },
                                                          { k: 'display', mime: 'text/javascript', data: 'x' }] },
        { id: 'd1', type: 'code', source: '2', count: 'x' },
        { type: 'shell', source: 'rm' }, { id: 'ok', type: 'markdown', source: 7 }] }), window.WasmWeb.plugin.notebook);
      // lines that would read as markers survive the round trip
      const marks = [{ type: 'markdown', source: '```mermaid\n%% a\n```' }, { type: 'code', source: '1\n;;%% b\n;; \\%% c\n2' }];
      const back = S.splitPercent(S.toPercent({ title: 't', cells: marks })).cells;
      return { split: split.cells.map(c => c.source), crlf: crlf.cells.map(c => c.type + ':' + c.source),
               marks: JSON.stringify(back.map(c => [c.type, c.source])) === JSON.stringify(marks.map(c => [c.type, c.source])),
               ids: j.cells.map(c => c.id), outs: j.cells[0].outputs.length, count: 'count' in j.cells[1], n: j.cells.length };
    });
    assert(JSON.stringify(r.split) === JSON.stringify(['(define a 1)', '(define (f)\n\n  "x\n\ny")', '; c\n(f)']), 'split ' + r.split);
    assert(r.crlf.join('|') === 'code:(+ 1 2)|markdown:# T', 'crlf ' + r.crlf);
    assert(r.marks, 'marker-like lines round trip');
    assert(r.n === 2 && r.ids[0] === 'd1' && r.ids[1] !== 'd1' && r.outs === 1 && !r.count, 'json ' + JSON.stringify(r));
  });

  // Export .json keeps every output only while Import can read the file
  // back (5 MB)
  await check(P + 'notebook: an export with more than 5 MB of outputs imports again', async () => {
    const i = await nbEval('(import notebook) (do ((i 0 (+ i 1))) ((= i 6)) (show (text (make-string 1000000 #\\x))))', 60000);
    assert(await nbStatus(i) === 'ok', 'status ' + await nbStatus(i));
    const n = await nbCells();
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .json')]);
    const file = await dl.path();
    const size = fs.statSync(file).size;
    assert(size > 900000 && size <= 5 * 1024 * 1024, 'exported ' + size + ' bytes');
    await page.waitForFunction(() => /left out/.test(document.getElementById('nb-toast').textContent), null, { timeout: 5000 });
    await accepting(() => page.setInputFiles('#nb-file', { name: 'big.json', mimeType: 'application/json', buffer: fs.readFileSync(file) }));
    await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n, n);
    assert(await page.isHidden('#nb-notice') || !/Could not import/.test(await page.textContent('#nb-notice-text')),
           'notice: ' + await page.textContent('#nb-notice-text'));
    const out = await nbOut(i);
    assert(/more output was not saved/.test(out) && out.length > 900000, 'outputs after the import: ' + out.length);
    await nbCell(i).locator('[data-act="del"]').click();
  });

  // A cell may have more outputs than Import keeps (1000): its own save
  // brings back all of them, an export keeps the last one (the error).
  await check(P + 'notebook: more than 1000 outputs survive a reload; an export keeps the error', async () => {
    const i = await nbEval('(do ((i 0 (+ i 1))) ((= i 600)) (display i) (flush-output) ' +
                           '(display i (current-error-port)) (flush-output (current-error-port))) (car 1)', 60000);
    const outs = () => page.$eval(`#nb-cells > li:nth-child(${i + 1}) .nb-out`,
                                  o => [o.children.length, o.lastElementChild.textContent]);
    const before = await outs();
    assert(before[0] > 1000 && /bad argument type/.test(before[1]), 'before: ' + before);
    await page.keyboard.press('Control+s');
    await page.reload();
    await page.click('#tab-notebook');
    const after = await outs();
    assert(after[0] === before[0] && after[1] === before[1], 'after the reload: ' + after);
    await waitNbStatus(/^ready$/, 60000);
    await waitStatus('ready', 60000);
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .json')]);
    const o = JSON.parse(fs.readFileSync(await dl.path(), 'utf8')).cells[i].outputs;
    assert(o.length === 1000 && o[999].k === 'error' && /outputs were left out/.test(o[998].text),
           'exported: ' + o.length + ' ' + JSON.stringify(o.slice(-2)).slice(0, 300));
    await page.waitForFunction(() => /at most 1000 per cell/.test(document.getElementById('nb-toast').textContent),
                               null, { timeout: 5000 });
    await nbCell(i).locator('[data-act="del"]').click();
  });

  // The other tab saved, this one autosaved over it before the choice
  // was made: Load theirs still loads theirs.
  await check(P + 'notebook: Load theirs loads what the other tab saved', async () => {
    await page.keyboard.press('Control+s');
    const setLast = (p, v) => p.evaluate(v => {
      const t = [...document.querySelectorAll('#nb-cells > li[data-type="code"] .nb-src')].pop();
      t.value = v;
      t.dispatchEvent(new Event('input'));
    }, v);
    const saved = (p, re) => p.waitForFunction(([s, f]) => new RegExp(s, f).test(localStorage.getItem('chicken-repl.notebook')),
                                               [re.source, re.flags], { timeout: 5000 });
    const f = await context.newPage();
    await f.goto(base + 'index.html');
    await f.click('#tab-notebook');
    await setLast(f, '(theirs)');
    await saved(f, /\(theirs\)/);
    await f.close();
    await page.waitForFunction(() => !document.getElementById('nb-notice').hidden &&
                               /changed in another tab/.test(document.getElementById('nb-notice-text').textContent),
                               null, { timeout: 5000 });
    await setLast(page, '(mine)');
    await saved(page, /\(mine\)/);
    await page.click('#nb-notice-action');
    const last = await page.$$eval('#nb-cells > li[data-type="code"] .nb-src', l => l.map(t => t.value).pop());
    assert(last === '(theirs)', 'loaded: ' + last);
    await saved(page, /\(theirs\)/);
    await waitNbStatus(/^ready$/, 60000);
  });

  await check(P + 'notebook: Ctrl+C on selected output copies; the running cell goes on', async () => {
    const a = await nbEval('(display "copy me")');
    const b = await nbNew('(let loop () (sleep 1) (loop))');
    await nbRun(b);
    await nbWait(b, /^running$/);
    await nbCell(a).locator('.nb-stream').click({ clickCount: 3 });
    const sel = await page.evaluate(() => [String(getSelection()), document.activeElement.matches('#nb-cells > li')]);
    assert(/copy me/.test(sel[0]) && sel[1], 'output selected, the cell focused: ' + sel);
    await page.keyboard.press('Control+c');
    await page.waitForTimeout(500);
    const st = await nbStatus(b);
    assert(st === 'running', 'still running: ' + st);
    await nbSrc(b).click();
    await nbSrc(b).press('Control+c');
    await nbWait(b, /^interrupted$/, 5000);
  });

  await check(P + 'notebook: saved status, (values) and fragment links survive an import', async () => {
    const v = await nbEval('(values)');
    const s = await nbNew('(let loop () (loop))');
    await nbRun(s);
    await nbWait(s, /^running$/);
    await page.click('#nb-stop');
    await nbWait(s, /^interrupted$/, 5000);
    for (const src of ['# Tips\n\n[to the tips](#tips)', '# Tips']) {
      await page.click('#nb-end-text');
      const m = (await nbCells()) - 1;
      await nbSrc(m).fill(src);
      await nbSrc(m).press('Shift+Enter');
    }
    const links = () => page.evaluate(() => {
      const a = [...document.querySelectorAll('#nb-cells .nb-md a[href^="#"]')].pop();
      const ids = [...document.querySelectorAll('#nb-cells .nb-md [id]')].map(e => e.id);
      return { to: a && document.querySelector(a.getAttribute('href'))?.textContent, unique: new Set(ids).size === ids.length };
    });
    const before = await links();
    assert(before.to === 'Tips' && before.unique, 'links ' + JSON.stringify(before));
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .json')]);
    const text = fs.readFileSync(await dl.path(), 'utf8');
    await accepting(() => page.setInputFiles('#nb-file', { name: 'nb.json', mimeType: 'text/plain', buffer: Buffer.from(text) }));
    const st = [await nbStatus(s), (await nbValues(v)).join()];
    assert(st[0] === 'interrupted' && st[1] === '; no values', 'status and values after the import: ' + st);
    const after = await links();
    assert(after.to === 'Tips' && after.unique, 'links after the import ' + JSON.stringify(after));
  });

  await check(P + 'notebook: undo of a delete does not reach into an imported notebook', async () => {
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .json')]);
    const text = fs.readFileSync(await dl.path(), 'utf8');
    const n = await nbCells();
    await nbCell(1).locator('[data-act="del"]').click();
    await accepting(() => page.setInputFiles('#nb-file', { name: 'nb.json', mimeType: 'text/plain', buffer: Buffer.from(text) }));
    await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n, n);
    assert(await page.isHidden('#nb-toast'), 'the Undo toast is gone');
    await nbCell(0).focus();
    await page.keyboard.press('z');
    await page.waitForTimeout(200);
    const ids = await page.$$eval('#nb-cells > li', l => l.map(e => e.dataset.id));
    assert(ids.length === n && new Set(ids).size === n, 'cells ' + ids.length + ' of ' + n + ', unique ids');
    await page.keyboard.press('Control+s');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('chicken-repl.notebook')).cells.length);
    assert(saved === n, 'saved cells ' + saved);
  });

  await check(P + 'notebook: lang survives reload, .json and .scm export and import, and undo', async () => {
    const src = "'lang kept' // a JavaScript cell";
    await jsNew(src);
    const langOf = () => page.$$eval('#nb-cells > li', (l, src) => {
      const e = l.find(e => e.querySelector('.nb-src').value === src);
      return e ? e.dataset.lang : 'missing';
    }, src);
    await page.keyboard.press('Control+s');
    await page.reload();
    await page.click('#tab-notebook');
    assert(await langOf() === 'js', 'after a reload: ' + await langOf());
    await waitNbStatus(/^ready$/, 60000);
    await waitStatus('ready', 60000);
    const n = await nbCells();
    for (const [label, ext] of [['Export .scm', '.scm'], ['Export .json', '.json']]) {
      const [dl] = await Promise.all([page.waitForEvent('download'), menu(label)]);
      const text = fs.readFileSync(await dl.path(), 'utf8');
      if (ext === '.scm') assert(/^;; %% \[javascript\]\n;; 'lang kept' \/\/ a JavaScript cell$/m.test(text), 'the .scm block');
      else assert(/"lang":"js"/.test(text) && JSON.parse(text).version === 2, 'the .json cell and version');
      await page.click('#nb-end-code');            // changed, then replaced by the import
      await accepting(() => page.setInputFiles('#nb-file', { name: 'lang' + ext, mimeType: 'text/plain', buffer: Buffer.from(text) }));
      await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n, n);
      assert(await langOf() === 'js', ext + ' import: ' + await langOf());
    }
    const k = await page.$$eval('#nb-cells > li', (l, src) => l.findIndex(e => e.querySelector('.nb-src').value === src), src);
    await nbCell(k).focus();
    await page.keyboard.press('d');
    await page.keyboard.press('d');
    assert(await langOf() === 'missing', 'deleted');
    await page.keyboard.press('z');
    assert(await langOf() === 'js', 'undo: ' + await langOf());
  });

  await check(P + 'notebook: Export .html shows the JS badge and colours JavaScript', async () => {
    const i = await jsNew('function f() {}');
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .html')]);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-export-')), 'js.html');
    await dl.saveAs(file);
    const f = await context.newPage();
    await f.goto('file://' + file);
    const r = await f.evaluate(() => {
      const cell = [...document.querySelectorAll('.nb-cell[data-lang="js"]')].find(e => e.querySelector('.nb-code').textContent === 'function f() {}');
      const badge = cell && cell.querySelector('.nb-gutter .nb-lang');
      const probe = document.body.appendChild(document.createElement('span'));
      probe.style.color = 'var(--accent)';
      const accent = getComputedStyle(probe).color;
      probe.remove();
      return cell && { badge: badge && badge.textContent, color: badge && getComputedStyle(badge).color, accent,
                       special: [...cell.querySelectorAll('.nb-code .syn-special')].map(e => e.textContent),
                       schemeBadges: document.querySelectorAll('.nb-cell:not([data-lang="js"]) .nb-lang').length };
    });
    await f.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    assert(r && r.badge === 'JS' && r.color === r.accent, 'badge ' + JSON.stringify(r));
    assert(r.special.join() === 'function' && !r.schemeBadges, 'colors and Scheme cells ' + JSON.stringify(r));
    await nbCell(i).locator('[data-act="del"]').click();
  });

  await check(P + "notebook: the example's JavaScript sections run without error", async () => {
    await accepting(() => menu('Load example'));
    const srcs = await page.$$eval('#nb-cells > li', l => l.map(e => e.querySelector('.nb-src').value));
    const from = srcs.findIndex(s => /^## JavaScript from Scheme/.test(s)), to = srcs.findIndex(s => /^## Tips/.test(s));
    assert(from > 0 && to > from, 'sections at ' + from + ', ' + to);
    const want = ['4', '(3 5)', '((1 3 5 8) (1 9 25 64))', '1', '"done"', /^\("TypeError: .*" "from Scheme"\)$/, '6765',
                  '(75025 1 2)', null, '{stars: ["*", "***", "*****"], squares: [1, 4, 9]}', 'table', '610', '"started"'];
    const got = [];
    for (let i = from + 1; i < to; i++) {
      if (await nbCell(i).getAttribute('data-type') !== 'code') continue;
      await nbSrc(i).press('Control+Enter');
      await nbWait(i, NB_DONE, 30000);
      const r = await nbCell(i).evaluate(li => ({ st: li.dataset.status, lang: li.dataset.lang,
                                                  vals: [...li.querySelectorAll('.nb-value')].map(e => e.textContent),
                                                  table: !!li.querySelector('.nb-rich table'),
                                                  bad: li.querySelectorAll('.nb-error, .nb-stream.stderr, .nb-note.bad').length }));
      got.push(r);
      const w = want[got.length - 1];
      assert(r.st === 'ok' && !r.bad, 'cell ' + i + ' ' + JSON.stringify(r));
      if (w === null) assert(!r.vals.length, 'no value ' + JSON.stringify(r));
      else if (w === 'table') assert(r.table && !r.vals.length, 'a table ' + JSON.stringify(r));
      else if (w instanceof RegExp) assert(r.vals.length === 1 && w.test(r.vals[0]), 'value ' + JSON.stringify(r));
      else assert(r.vals.join() === w, 'value of cell ' + i + ': ' + JSON.stringify(r) + ', not ' + w);
    }
    assert(got.length === want.length, got.length + ' code cells');
    assert(got.filter(r => r.lang === 'js').length === 5, 'five JavaScript cells ' + JSON.stringify(got.map(r => r.lang)));
    const last = to - 1;
    await page.waitForFunction(i => {
      const li = document.querySelectorAll('#nb-cells > li')[i];
      return /tick 3/.test(li.querySelector('.nb-out').textContent) && !!li.querySelector('.nb-rich i');
    }, last, { timeout: 3000 });
    assert(/^"started"\s*tick 1\ntick 2\ntick 3\n\s*done$/.test(await nbOut(last)), 'the timer ' + JSON.stringify(await nbOut(last)));
    // run twice quickly, each run stops its own timer
    await nbSrc(last).press('Control+Enter');
    await nbWait(last, NB_DONE, 10000);
    await page.waitForTimeout(400);
    await nbSrc(last).press('Control+Enter');
    await page.waitForTimeout(3000);
    const ticks = async () => ((await nbOut(last)).match(/tick/g) || []).length;
    const t1 = await ticks();
    await page.waitForTimeout(1000);
    assert(await ticks() === t1, 'the timers stopped: ' + t1 + ' ticks, then ' + await ticks());
    const bad = await page.$$eval('#nb-cells > li', (l, [a, b]) => l.slice(a, b).filter(e => e.querySelector('.nb-error, .nb-stream.stderr')).length,
                                  [from, to]);
    assert(!bad, bad + ' cells with errors');
  });

  await check(P + 'notebook: the shortcuts dialog lists l', async () => {
    await nbCell(0).focus();
    await page.keyboard.press('?');
    await page.waitForSelector('#nb-shortcuts[open]');
    const r = await page.$$eval('#nb-shortcuts dt', l => l.filter(e => e.textContent.trim() === 'l').map(e => e.nextElementSibling.textContent));
    await page.keyboard.press('Escape');
    assert(r.length === 1 && /^Switch between Scheme and Java\u00adScript$/.test(r[0]), 'l ' + r);
  });

  await check(P + 'notebook: the shortcuts dialog fits at 320 px', async () => {
    await page.setViewportSize({ width: 320, height: 740 });
    await nbCell(0).focus();
    await page.keyboard.press('?');
    await page.waitForSelector('#nb-shortcuts[open]');
    const w = await page.$eval('#nb-shortcuts', d => [d.scrollWidth, d.clientWidth, d.querySelector('.keys').scrollWidth,
                                                       d.querySelector('.keys').clientWidth]);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 800 });
    assert(w[0] <= w[1] && w[2] <= w[3], 'no horizontal scroll: ' + w);
  });

  await check(P + 'notebook: every button has an accessible name', async () => {
    const sel = '#panel-notebook button, #nb-toolbar button, #nb-shortcuts button, #toolbar button, #saves button, #nb-menu button';
    const nameless = await page.evaluate(sel => [...document.querySelectorAll(sel)]
      .filter(b => !(b.getAttribute('aria-label') || b.textContent.trim() || b.title || b.getAttribute('aria-labelledby')))
      .map(b => b.outerHTML.slice(0, 80)), sel);
    assert(!nameless.length, nameless.join('\n'));
  });

  await check(P + 'notebook: persistence across reloads; storage failures', async () => {
    const i = await nbEval('(define persisted 1) "persist me"');
    // a callback's error leaves its cell ok; a JavaScript cell made text keeps its language
    const cb = await jsEval("setTimeout(() => { throw new Error('late boom kept') }, 50); 'kept ok'");
    await nbOutWait(cb, /late boom kept/, 3000);
    const md = await jsNew('1 + 2');
    await page.keyboard.press('m');
    assert(await nbCell(md).getAttribute('data-type') === 'markdown', 'made text');
    await page.keyboard.press('Control+s');
    await page.reload();
    await page.click('#tab-notebook');
    const k = await page.$$eval('#nb-cells > li', l => l.findIndex(e => /persist me/.test(e.querySelector('.nb-src').value)));
    assert(k === i, 'source restored at ' + k);
    assert(await nbCell(k).getAttribute('data-stale') === 'true' && /persist me/.test(await nbOut(k)), 'stale output');
    assert(await page.isVisible('#nb-notice') && /Restored/.test(await page.textContent('#nb-notice-text')), 'restored notice');
    assert(await nbStatus(cb) === 'ok' && /late boom kept/.test(await nbOut(cb)), 'the callback\'s cell: ' + await nbStatus(cb));
    await nbCell(md).focus();
    await page.keyboard.press('y');
    assert(await nbCell(md).getAttribute('data-type') === 'code' && await nbCell(md).getAttribute('data-lang') === 'js',
           'JavaScript again: ' + await nbCell(md).getAttribute('data-lang'));
    await waitNbStatus(/^ready$/, 60000);
    await waitStatus('ready', 60000);
    // a cell larger than 1 MB, which autosave keeps, is restored too
    const b = await nbNew(';' + 'x'.repeat(1100000));
    await nbNew('(define after-big 2)');
    await page.keyboard.press('Control+s');
    const n = await nbCells();
    await page.reload();
    await page.click('#tab-notebook');
    const big = await page.$$eval('#nb-cells > li .nb-src', l => l.map(e => e.value.length));
    assert(big.length === n && big[b] === 1100001, 'cells after the reload: ' + big.length + ' of ' + n + ', big ' + big[b]);
    assert(!/skipped/.test(await page.textContent('#nb-notice-text')), 'notice: ' + await page.textContent('#nb-notice-text'));
    await nbCell(b).locator('[data-act="del"]').click();
    await page.keyboard.press('Control+s');
    await waitNbStatus(/^ready$/, 60000);
    await waitStatus('ready', 60000);
    // no localStorage at all, then a full one
    for (const mode of ['blocked', 'full']) {
      const f = await context.newPage();
      const errs = [];
      f.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
      f.on('pageerror', e => errs.push(e.message));
      if (mode === 'blocked') await f.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError'); } });
      });
      else await f.addInitScript(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (k, v) {
          if (String(v).length > 1000) throw new DOMException('full', 'QuotaExceededError');
          return set.call(this, k, v);
        };
      });
      await f.goto(base + 'index.html');
      await f.click('#tab-notebook');
      await f.waitForFunction(() => document.getElementById('nb-status').dataset.state === 'ready', null, { timeout: 60000 });
      await f.click('#nb-end-code');
      await f.keyboard.type('(+ 20 22)');
      await f.keyboard.press('Control+Enter');
      await f.waitForFunction(() => /42/.test([...document.querySelectorAll('.nb-value')].map(e => e.textContent).join()), null, { timeout: 20000 });
      await f.waitForFunction(() => /Autosave failed/.test(document.getElementById('nb-notice-text').textContent) &&
                              !document.getElementById('nb-notice').hidden, null, { timeout: 5000 });
      assert(!errs.length, mode + ': ' + errs.join('\n'));
      await f.close();
    }
  });

  // ---- saved states (sessions.js, session-store.js)

  const savesIsOpen = (p = page) => p.$eval('#saves', d => d.open);
  async function savesOpen(p = page) {
    if (await p.$eval('#panel-repl', e => e.hidden)) await p.click('#tab-repl');
    await p.click('#saves-btn');
    await p.waitForSelector('#saves[open]');
  }
  async function savesClose(p = page) {
    if (!await savesIsOpen(p)) return;
    await p.click('#saves button[value="close"]');
    await p.waitForFunction(() => !document.getElementById('saves').open);
  }
  const savesMsg = (re, p = page, timeout = 15000) =>
    p.waitForFunction(([s, f]) => !document.getElementById('saves-msg').hidden &&
                      new RegExp(s, f).test(document.getElementById('saves-msg-text').textContent),
                      [re.source, re.flags], { timeout });
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const savesRow = (name, p = page) =>
    p.locator('#saves-list li').filter({ has: p.locator('.saves-name', { hasText: new RegExp('^' + esc(name) + '$') }) });
  const waitRow = (name, p = page, timeout = 10000) =>
    p.waitForFunction(n => [...document.querySelectorAll('#saves-list .saves-name')].some(e => e.textContent === n),
                      name, { timeout });
  async function msgAct(label, p = page) {
    await p.locator('#saves-msg button:visible', { hasText: new RegExp('^' + esc(label) + '$') }).click();
  }
  async function savesSave(name, p = page) {
    await p.fill('#saves-name', name);
    await p.click('#saves-save');
  }
  // Open on the row NAME; if asked first, ACTION answers
  async function savesOpenRow(name, action = 'Open without saving', p = page) {
    await waitRow(name, p);
    await savesRow(name, p).locator('button[data-op="open"]').click();
    await p.waitForFunction(() => !document.getElementById('saves').open || !document.getElementById('saves-msg').hidden,
                            null, { timeout: 10000 });
    if (await savesIsOpen(p)) await msgAct(action, p);
    await p.waitForFunction(() => !document.getElementById('saves').open, null, { timeout: 10000 });
  }
  // every saved state goes (the page's own database)
  const savesClear = (p = page) => p.evaluate(() => new Promise((resolve, reject) => {
    const r = indexedDB.open('chicken-repl', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('states', { keyPath: 'id' }).createIndex('kindName', 'kindName', { unique: true });
      r.result.createObjectStore('payloads', { keyPath: 'id' });
    };
    r.onsuccess = () => {
      const db = r.result, tx = db.transaction(['states', 'payloads'], 'readwrite');
      tx.objectStore('states').clear();
      tx.objectStore('payloads').clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(String(tx.error));
    };
    r.onerror = () => reject(String(r.error));
  }));
  const newPageErrors = p => {
    const errs = [];
    p.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text()); });
    p.on('pageerror', e => errs.push('pageerror: ' + e.message));
    return errs;
  };

  await check(P + 'saves: save the console, restart, open re-runs its inputs', async () => {
    await page.click('#tab-repl');
    await waitStatus('ready', 60000);
    await savesClear();
    await page.click('#restart');
    await waitStatus('ready', 60000);
    await evalTo('(define saved-x 41)', /#;\d+> $/);
    await mark();
    await page.setInputFiles('#upload', { name: 'up.scm', mimeType: 'text/plain', buffer: Buffer.from('(define from-up 7)\n') });
    await waitSince(/uploaded up\.scm/);
    await evalTo(',l up.scm', /#;\d+> $/);
    await evalTo('(with-output-to-file "made.txt" (lambda () (display "hi")))', /#;\d+> $/);
    await page.fill('#line', '(+ 1');
    await savesOpen();
    await savesSave('first');
    await savesMsg(/Saved “first”/);
    await waitRow('first');
    assert(await savesRow('first').locator('.saves-badge').textContent() === 'current', 'current badge');
    assert(/; saved “first” in this browser/.test(await term()), 'noted');
    await savesClose();
    await page.click('#restart');
    await waitStatus('ready', 60000);
    await evalTo('saved-x', /unbound/);
    await savesOpen();
    await waitRow('first');
    await savesRow('first').locator('button[data-op="open"]').click();
    await savesMsg(/not saved/);
    await msgAct('Open without saving');
    await waitTerm(/ran its 3 inputs again/, 30000);
    await waitStatus('ready', 30000);
    assert(await page.inputValue('#line') === '(+ 1', 'the unsent line: ' + await page.inputValue('#line'));
    assert(/\(define saved-x 41\)/.test(await term()), 'the old transcript');
    assert(/; opened “first”/.test(await term()), 'opened note');
    await evalTo('saved-x', /\n41\n#;\d+> $/);
    await evalTo('from-up', /\n7\n#;\d+> $/);
    await evalTo('(call-with-input-file "made.txt" read)', /\nhi\n#;\d+> $/);
  });

  await check(P + 'saves: transcript only', async () => {
    // (opened at a prompt: the saved transcript replaces it)
    await evalTo('(define zz 1)', /#;\d+> $/);
    await savesOpen();
    await page.uncheck('#saves-replay');
    await savesOpenRow('first');
    await waitTerm(/transcript only/);
    await waitStatus('ready', 60000);
    const t = await term();
    assert(/^\s*_+,\s+CHICKEN\n/.test(t), 'it starts with the saved transcript: ' + JSON.stringify(t.slice(0, 60)));
    await evalTo('saved-x', /unbound/);
    await evalTo('(call-with-input-file "made.txt" read)', /\nhi\n#;\d+> $/);
    assert(await page.evaluate(() => localStorage.getItem('chicken-repl.saves.replay')) === '0', 'the choice is kept');
    await savesOpen();
    await page.check('#saves-replay');
    await savesClose();
  });

  await check(P + 'saves: stopped and unfinished inputs are skipped', async () => {
    await page.click('#restart');
    await waitStatus('ready', 60000);
    await evalTo('(define a 1)', /#;\d+> $/);
    await enter('(let loop () (loop))');
    await waitStatus('running');
    await page.click('#stop');
    await waitSince(/interrupt/);
    await waitStatus('ready');
    await evalTo('(define b 2)', /#;\d+> $/);
    await enter('(sleep 30)');
    await waitStatus('sleeping');
    await savesOpen();
    await savesSave('skip');
    await savesMsg(/Saved “skip”.*unfinished input is skipped/);
    await savesClose();
    await savesOpen();
    await savesOpenRow('skip', 'Open');
    await waitTerm(/ran its 2 inputs again; skipped 2/, 30000);
    await waitStatus('ready', 30000);
    await evalTo('(+ a b)', /\n3\n#;\d+> $/);
  });

  await check(P + 'saves: Stop ends a replay', async () => {
    await page.click('#restart');
    await waitStatus('ready', 60000);
    await evalTo('(define w 3)', /#;\d+> $/);
    for (let i = 0; i < 3; i++) await evalTo('(sleep 3)', /#;\d+> $/);
    await savesOpen();
    await savesSave('slow');
    await savesMsg(/Saved “slow”/);
    await savesClose();
    await page.click('#restart');
    await waitStatus('ready', 60000);
    await savesOpen();
    await savesOpenRow('slow');
    await page.waitForFunction(() => /replaying/.test(document.getElementById('status-text').textContent), null, { timeout: 30000 });
    await page.waitForFunction(() => /replaying [2-4]\//.test(document.getElementById('status-text').textContent), null, { timeout: 30000 });
    await page.keyboard.press('Escape');
    await waitTerm(/replay stopped at input \d of 4/);
    await waitStatus('ready', 20000);
    assert(!await page.isDisabled('#line'), 'input enabled');
    await evalTo('w', /\n3\n#;\d+> $/);
  });

  await check(P + 'saves: Restart during a replay notes the stop, then restarts', async () => {
    await savesOpen();
    await savesOpenRow('slow');
    await page.waitForFunction(() => /replaying [2-4]\//.test(document.getElementById('status-text').textContent), null, { timeout: 30000 });
    await mark();
    await page.click('#restart');
    await waitStatus('ready', 60000);
    assert(/^\n?; replay stopped at input \d of 4\n; restarting…\n/.test(await since()), 'the notes: ' + JSON.stringify((await since()).slice(0, 120)));
  });

  await check(P + 'saves: an EOF run again answers its read: a later exit says its code', async () => {
    await evalTo('(import (chicken io))', /#;\d+> $/);
    await enter('(read-line)');
    await waitStatus('waiting');
    await page.focus('#line');
    await page.press('#line', 'Control+d');
    await waitSince(/#!eof\n#;\d+> $/);
    await waitStatus('ready');
    await savesOpen();
    await savesSave('eof');
    await savesMsg(/Saved “eof”/);
    await savesClose();
    await page.click('#restart');
    await waitStatus('ready', 60000);
    await savesOpen();
    await savesOpenRow('eof');
    await waitTerm(/ran its 3 inputs again/, 30000);
    await waitStatus('ready', 30000);
    await enter('(exit)');
    await waitStatus('exited');
    await waitSince(/process exited \(code 0\)/);
    assert(!/session ended/.test(await since()), 'not the end of the session: ' + await since());
    await page.click('#notice-restart');
    await waitStatus('ready', 60000);
  });

  await check(P + 'saves: a module prompt counts as ready', async () => {
    await evalTo('(module m (f) (import scheme) (define (f) 1))', /#;\d+> $/);
    await enter(',m m');
    await waitTerm(/#;m:\d+> $/);
    await waitStatus('ready');
    assert(/^ready$/.test(await page.textContent('#status-text')), 'status ' + await page.textContent('#status-text'));
    await page.click('#restart');
    await waitStatus('ready', 60000);
  });

  await check(P + 'saves: a session with ,js lines replays them', async () => {
    await evalTo(',js var saved1 = 41', /#;\d+> $/);
    await savesOpen();
    await savesSave('with js');
    await savesMsg(/Saved “with js”/);
    await savesClose();
    await page.click('#restart');
    await waitStatus('ready', 60000);
    await savesOpen();
    await savesOpenRow('with js');
    await waitTerm(/ran its 1 input again/, 30000);
    await waitStatus('ready', 30000);
    await evalTo(',js saved1 + 1', /\n42\n#;\d+> $/);
    await page.click('#restart');
    await waitStatus('ready', 60000);
  });

  // (the engine's words: initFileName, the settings' other, its
  // sessions' skipFiles)
  await check(P + 'saves: .csirc is a setting, never a file of the session; its errors in a replay; another .csirc', async () => {
    const csirc = async v => {
      await page.click('#settings-btn');
      await page.waitForSelector('#settings[open]');
      await page.fill('#set-csirc', v);
      await page.click('#settings .actions .btn.primary');
      await page.waitForFunction(() => !document.getElementById('settings').open);
      await waitStatus('ready', 60000);
    };
    try {
      await csirc('(display "from csirc" (current-error-port))');
      await evalTo('(define cs-a 5)', /#;\d+> $/);
      await savesOpen();
      await savesSave('with csirc');
      await savesMsg(/Saved “with csirc”/);
      await savesClose();
      // its record: the setting, and no ~/.csirc among the home files
      const rec = await page.evaluate(() => new Promise((resolve, reject) => {
        const r = indexedDB.open('chicken-repl', 1);
        r.onsuccess = () => {
          const g = r.result.transaction('payloads').objectStore('payloads').getAll();
          g.onsuccess = () => {
            const d = g.result.map(p => p.data).find(d => d.format === 'chicken-repl-session' && d.inputs &&
                                                     d.inputs.some(e => e.t === '(define cs-a 5)'));
            r.result.close();
            resolve(d ? { csirc: d.settings.csirc, home: d.home.map(f => f.name) } : null);
          };
          g.onerror = () => reject(String(g.error));
        };
        r.onerror = () => reject(String(r.error));
      }));
      assert(rec && rec.csirc === '(display "from csirc" (current-error-port))' && !rec.home.includes('.csirc'),
             'the record: ' + JSON.stringify(rec));
      await page.click('#restart');
      await waitStatus('ready', 60000);
      await savesOpen();
      await savesOpenRow('with csirc');
      await waitTerm(/ran its 1 input again/, 30000);
      await waitStatus('ready', 30000);
      assert((await term()).includes('\n; ran its 1 input again; .csirc wrote errors\n'), 'replay: ' + JSON.stringify(await term()));
      assert(!(await term()).includes('saved with another'), 'the same settings: ' + JSON.stringify(await term()));
      await csirc('');
      await savesOpen();
      await savesOpenRow('with csirc');
      await waitTerm(/ran its 1 input again\n/, 30000);
      await waitStatus('ready', 30000);
      const t = await term();
      assert(t.includes('\n; it was saved with another .csirc or other csi arguments (see Settings); ' +
                        'this interpreter uses the current ones\n'), 'other settings: ' + JSON.stringify(t));
      assert(!t.includes('wrote errors'), 'no .csirc now: ' + JSON.stringify(t));
      await evalTo('cs-a', /\n5\n#;\d+> $/);
    } finally {
      if (await page.evaluate(() => localStorage.getItem('chicken-repl.csirc'))) await csirc('');
    }
  });

  await check(P + 'saves: name collision, rename, delete and undo', async () => {
    await savesOpen();
    await savesSave('Second');
    await savesMsg(/Saved “Second”/);
    await savesSave('FIRST');
    await savesMsg(/There is already a saved console session named “first”/);
    await msgAct('Replace it');
    await savesMsg(/Saved “FIRST”/);
    await waitRow('FIRST');
    const names = await page.$$eval('#saves-list .saves-name', l => l.map(e => e.textContent));
    assert(names.filter(n => n.toLowerCase() === 'first').length === 1, 'one row: ' + names);
    page.once('dialog', d => d.accept('renamed').catch(() => {}));
    await savesRow('FIRST').locator('button[data-op="rename"]').click();
    await savesMsg(/Renamed to “renamed”/);
    await waitRow('renamed');
    assert(await savesRow('renamed').locator('.saves-badge').count() === 1, 'the badge follows');
    page.once('dialog', d => d.accept('Renamed').catch(() => {}));
    await savesRow('Second').locator('button[data-op="rename"]').click();
    await savesMsg(/There is already/);
    await savesRow('renamed').locator('button[data-op="delete"]').click();
    await savesMsg(/Deleted “renamed”/);
    assert(!await savesRow('renamed').count(), 'gone');
    await msgAct('Undo');
    await savesMsg(/Restored “renamed”/);
    await waitRow('renamed');
    await savesOpenRow('renamed');
    await waitTerm(/; opened “renamed”/);
    await waitStatus('ready', 60000);
    assert(/\(define saved-x 41\)/.test(await term()), 'its transcript');
  });

  await check(P + 'saves: Ctrl+S updates the linked session; a conflict with another tab', async () => {
    await evalTo('(define q 1)', /#;\d+> $/);
    await page.press('#line', 'Control+s');
    await waitTerm(/; saved “renamed” in this browser\n/);
    assert(!await savesIsOpen(), 'no dialog');
    const b = await context.newPage();
    const errs = newPageErrors(b);
    await b.goto(base + 'index.html');
    await b.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
    await savesOpen(b);
    await savesOpenRow('renamed', 'Open', b);
    await b.waitForFunction(() => /ran its/.test(document.getElementById('term').textContent), null, { timeout: 60000 });
    await b.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
    await b.fill('#line', '(define r 2)');
    await b.press('#line', 'Enter');
    await b.waitForFunction(() => /\(define r 2\)\n#;\d+> $/.test(document.getElementById('term').textContent), null, { timeout: 20000 });
    await b.press('#line', 'Control+s');
    await b.waitForFunction(() => /; saved “renamed” in this browser\n/.test(document.getElementById('term').textContent), null, { timeout: 20000 });
    await savesOpen(b);
    await waitRow('renamed', b);
    await evalTo('(define s 3)', /#;\d+> $/);
    await page.press('#line', 'Control+s');
    await page.waitForSelector('#saves[open]');
    await savesMsg(/changed in another tab/);
    await msgAct('Save as “renamed (2)”');
    await savesMsg(/Saved “renamed \(2\)”/);
    await waitRow('renamed (2)', b, 2000);
    await b.close();
    await savesClose();
    assert(!errs.length, errs.join('\n'));
  });

  await check(P + 'saves: notebook save, new, open, reload', async () => {
    await page.click('#tab-notebook');
    await waitNbStatus(/^ready$/, 60000);
    await nbEval('(define nbx 5) "nb out"');
    await menu('Save in this browser…');
    await page.waitForSelector('#saves[open]');
    assert(await page.isChecked('#saves input[name="saves-kind"][value="notebook"]'), 'the notebook kind');
    await savesSave('nb1');
    await savesMsg(/Saved “nb1”/);
    await page.waitForFunction(() => /Saved “nb1”/.test(document.getElementById('nb-toast-text').textContent));
    await savesClose();
    let asked = '';
    page.once('dialog', d => { asked = d.message(); d.accept().catch(() => {}); });
    await menu('New notebook');
    await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 1);
    assert(/Save in this browser/.test(asked), 'the question: ' + asked);
    await menu('Saved notebooks…');
    await page.waitForSelector('#saves[open]');
    await savesOpenRow('nb1');
    await page.waitForFunction(() => /Opened “nb1”/.test(document.getElementById('nb-notice-text').textContent) &&
                               !document.getElementById('nb-notice').hidden);
    assert(await page.textContent('#nb-notice-action') === 'Run all', 'Run all offered');
    const k = await page.$$eval('#nb-cells > li', l => l.findIndex(e => /nb out/.test(e.querySelector('.nb-src').value)));
    assert(k >= 0 && await nbCell(k).getAttribute('data-stale') === 'true' && /nb out/.test(await nbOut(k)), 'stale output');
    const ls = await page.evaluate(() => [localStorage.getItem('chicken-repl.notebook'), localStorage.getItem('chicken-repl.notebook.origin')]);
    assert(/nb out/.test(ls[0]) && JSON.parse(ls[1]).name === 'nb1', 'the autosave and its origin: ' + ls[1]);
    // the keys are those an older page kept (saved-data/localStorage.json:
    // the settings, the history, the autosave and its origin)
    const keys = await page.evaluate(() => Object.keys(localStorage));
    const missing = Object.keys(JSON.parse(fs.readFileSync(savedData('localStorage.json'), 'utf8'))).filter(k => !keys.includes(k));
    assert(!missing.length, 'localStorage lacks ' + missing.join(', ') + ': ' + keys.join(', '));
    await page.reload();
    await page.click('#tab-notebook');
    await page.waitForFunction(() => /Restored/.test(document.getElementById('nb-notice-text').textContent));
    await menu('Saved notebooks…');
    await page.waitForSelector('#saves[open]');
    await waitRow('nb1');
    assert(await savesRow('nb1').locator('.saves-badge').count() === 1, 'current after a reload');
    await savesRow('nb1').locator('button[data-op="open"]').click();
    await page.waitForFunction(() => !document.getElementById('saves').open, null, { timeout: 5000 });   // clean: no question
    await page.waitForFunction(() => /Opened “nb1”/.test(document.getElementById('nb-notice-text').textContent));
    await nbSrc(k).fill('(edited)');
    await menu('Saved notebooks…');
    await page.waitForSelector('#saves[open]');
    await waitRow('nb1');
    await savesRow('nb1').locator('button[data-op="open"]').click();
    await savesMsg(/not saved/);
    assert(await page.$$eval('#saves-msg button:not([hidden])', l => l.length) === 3, 'three choices');
    await msgAct('Cancel');
    await savesClose();
    assert(await nbSrc(k).inputValue() === '(edited)', 'the edit stays');
    await waitNbStatus(/^ready$/, 60000);
    await waitStatus('ready', 60000);
  });

  await check(P + 'saves: storage blocked', async () => {
    for (const mode of ['blocked', 'error']) {
      const f = await context.newPage();
      const errs = newPageErrors(f);
      if (mode === 'blocked') await f.addInitScript(() => {
        Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('denied', 'SecurityError'); } });
      });
      else await f.addInitScript(() => {
        const idb = { open() {
          const r = { error: null };
          setTimeout(() => { r.error = new DOMException('broken', 'UnknownError'); if (r.onerror) r.onerror(new Event('error')); }, 10);
          return r;
        } };
        Object.defineProperty(window, 'indexedDB', { get() { return idb; } });
      });
      await f.goto(base + 'index.html');
      await f.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
      await f.fill('#line', '(+ 1 2)');
      await f.press('#line', 'Enter');
      await f.waitForFunction(() => /\n3\n#;\d+> $/.test(document.getElementById('term').textContent), null, { timeout: 20000 });
      await savesOpen(f);
      await f.waitForFunction(() => /cannot be kept/.test(document.getElementById('saves-empty').textContent));
      assert(await f.getAttribute('#saves-save', 'aria-disabled') === 'true', mode + ': Save disabled');
      if (mode === 'blocked') {
        const [dl] = await Promise.all([f.waitForEvent('download'), f.click('#saves-download')]);
        assert(/^[^/]+\.chicken-session\.json$/.test(dl.suggestedFilename()), 'file name ' + dl.suggestedFilename());
        const file = await dl.path();
        const json = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert(json.format === 'chicken-repl-session', 'downloaded: ' + json.format);
        await f.setInputFiles('#saves-file', { name: 'mine.chicken-session.json', mimeType: 'application/json',
                                               buffer: fs.readFileSync(file) });
        await savesMsg(/not saved/, f);
        await msgAct('Open without saving', f);
        await f.waitForFunction(() => /; opened “/.test(document.getElementById('term').textContent), null, { timeout: 10000 });
        await f.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
      }
      await savesClose(f);
      await f.close();
      assert(!errs.length, mode + ': ' + errs.join('\n'));
    }
  });

  await check(P + 'saves: storage full', async () => {
    for (const mode of ['transcript', 'all']) {
      const f = await context.newPage();
      const errs = newPageErrors(f);
      await f.addInitScript(mode => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (v) {
          if (v && 'data' in v && (mode === 'all' || JSON.stringify(v.data.transcript || []).length > 100000))
            throw new DOMException('full', 'QuotaExceededError');
          return put.apply(this, arguments);
        };
      }, mode);
      await f.goto(base + 'index.html');
      await f.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
      await f.fill('#line', '(begin (display (make-string 300000 #\\a)) (newline))');
      await f.press('#line', 'Enter');
      await f.waitForFunction(() => /aaa\n#;\d+> $/.test(document.getElementById('term').textContent), null, { timeout: 20000 });
      await savesOpen(f);
      await savesSave('big ' + mode, f);
      if (mode === 'transcript') {
        await savesMsg(/Saved “big transcript”\. Without/, f);
        await f.waitForFunction(() => /saved “big transcript” in this browser without/.test(document.getElementById('term').textContent));
        // an update that only fits smaller asks first: it replaces a copy
        await savesSave('big transcript', f);
        await savesMsg(/can only be updated with less/, f);
        await f.click('#saves-msg button:has-text("Update it with less")');
        await savesMsg(/Saved “big transcript”\. Without/, f);
        await savesRow('big transcript', f).locator('button[data-op="delete"]').click();
        await savesMsg(/Deleted/, f);
      } else {
        await savesMsg(/browser storage is full/, f);
        assert(await f.isVisible('#saves-msg button:has-text("Download instead")'), 'Download instead');
      }
      await savesClose(f);
      await f.close();
      assert(!errs.length, mode + ': ' + errs.join('\n'));
    }
  });

  await check(P + 'saves: corrupt and newer records', async () => {
    await page.click('#tab-repl');
    await page.evaluate(() => new Promise((resolve, reject) => {
      const r = indexedDB.open('chicken-repl', 1);
      r.onsuccess = () => {
        const db = r.result, tx = db.transaction(['states', 'payloads'], 'readwrite');
        const s = tx.objectStore('states'), p = tx.objectStore('payloads');
        const now = new Date().toISOString();
        const meta = (id, name, v) => ({ v, id, kind: 'console', name, kindName: 'console\u0000' + name, created: now,
                                         modified: now, rev: 1, size: 10, build: '', arch: '', summary: { inputs: 0, files: 0 } });
        s.put({ v: 1, id: 'sbroken1', kind: 'console', name: 'bad', kindName: 'console\u0000bad', rev: 'x' });
        s.put(meta('snewer1', 'newer', 2));
        s.put(meta('scorrupt1', 'corrupt', 1));
        p.put({ id: 'scorrupt1', v: 1, data: { format: 'nope' } });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(String(tx.error));
      };
      r.onerror = () => reject(String(r.error));
    }));
    await savesOpen();
    await page.waitForFunction(() => [...document.querySelectorAll('#saves-list .saves-broken')].length === 2);
    const broken = await page.$$eval('#saves-list .saves-broken', l => l.map(li => [li.querySelector('.saves-name').textContent,
      li.querySelector('.saves-meta').textContent, [...li.querySelectorAll('button')].map(b => b.dataset.op)]));
    assert(broken.every(([n, , ops]) => n === 'Unreadable saved state' && ops.join() === 'delete'), 'delete only: ' + JSON.stringify(broken));
    assert(broken.some(([, m]) => /newer version/.test(m)), 'newer: ' + JSON.stringify(broken));
    await savesRow('corrupt').locator('button[data-op="open"]').click();
    await savesMsg(/“corrupt” cannot be read/);
    await msgAct('Delete it');
    await savesMsg(/Deleted “corrupt”/);
    for (let i = 0; i < 2; i++) {
      await page.locator('#saves-list .saves-broken button[data-op="delete"]').first().click();
      await savesMsg(/Deleted the unreadable saved state/);
    }
    await page.waitForFunction(() => !document.querySelector('#saves-list .saves-broken'));
    await savesClose();
  });

  await check(P + 'saves: the dialog fits at 320 px; names; keys do not leak', async () => {
    await page.click('#tab-repl');
    await waitStatus('ready', 60000);
    await savesOpen();
    for (let i = 0; i < 3; i++) {
      await savesSave('A rather long name for a saved console session, number ' + i + ', ' + 'x'.repeat(40));
      await savesMsg(/^Saved “A rather long/);
    }
    await page.setViewportSize({ width: 320, height: 640 });
    await page.waitForTimeout(200);
    const w = await page.evaluate(() => [document.documentElement.scrollWidth, document.getElementById('saves').scrollWidth,
                                         document.getElementById('saves').clientWidth]);
    const nameless = await page.evaluate(() => [...document.querySelectorAll('#toolbar button, #saves button, #nb-menu button')]
      .filter(b => !(b.getAttribute('aria-label') || b.textContent.trim() || b.title || b.getAttribute('aria-labelledby')))
      .map(b => b.outerHTML.slice(0, 80)));
    await page.setViewportSize({ width: 1280, height: 800 });
    assert(w[0] <= 320 && w[1] <= w[2], 'no horizontal scroll: ' + w);
    assert(!nameless.length, nameless.join('\n'));
    await savesClear();
    await savesClose();
    // the REPL's keys stay out of the dialog
    await enter('(sleep 5)');
    await waitStatus('sleeping');
    await page.click('#saves-btn');
    await page.waitForSelector('#saves[open]');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('saves').open);
    assert(/^(sleeping|running)$/.test(await status()), 'not stopped: ' + await status());
    assert(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'saves-btn', 'the focus is back');
    await page.click('#saves-btn');
    await page.waitForSelector('#saves[open]');
    await page.keyboard.press('Control+l');
    assert((await term()).length > 0, 'not cleared');
    await page.keyboard.press('Escape');
    assert(!/interpreter restarted/.test(await since()), 'no restart');
    await waitStatus('ready', 20000);
    // back on the notebook, as the checks below expect
    await page.click('#tab-notebook');
    await waitNbStatus(/^ready$/, 60000);
  });

  // Import reads at most 5000 cells, from a .json or a .scm file; Export
  // says when a notebook has more
  await check(P + 'notebook: more than 5000 cells', async () => {
    const forms = n => Array.from({ length: n }, (_, i) => '(+ ' + i + ' 1)').join('\n\n');
    await accepting(() => page.setInputFiles('#nb-file', { name: 'many.scm', mimeType: 'text/plain', buffer: Buffer.from(forms(5001)) }));
    assert(/Could not import many\.scm: more than 5000 cells/.test(await page.textContent('#nb-notice-text')),
           'notice: ' + await page.textContent('#nb-notice-text'));
    await accepting(() => page.setInputFiles('#nb-file', { name: 'most.scm', mimeType: 'text/plain', buffer: Buffer.from(forms(5000)) }));
    await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 5000, null, { timeout: 20000 });
    // only the cells near the view are colored
    await page.waitForFunction(() => document.querySelector('#nb-cells > li .nb-editor.syn'), null, { timeout: 5000 });
    const painted = await page.$$eval('#nb-cells .nb-editor.syn', l => l.length);
    assert(painted > 0 && painted < 500, painted + ' cells painted');
    await nbNew('(+ 1 1)');
    await page.waitForFunction(() => document.querySelector('#nb-cells > li:nth-child(5001) .nb-editor.syn'), null, { timeout: 5000 });
    for (const fmt of ['.json', '.scm']) {
      if (await page.isVisible('#nb-notice')) await page.click('#nb-notice-close');
      await page.waitForFunction(() => document.getElementById('nb-notice').hidden, null, { timeout: 5000 });
      const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export ' + fmt)]);
      assert(/more than 5000 cells: Import cannot read the file back/.test(await page.textContent('#nb-notice-text')) &&
             await page.isVisible('#nb-notice'), fmt + ' export notice: ' + await page.textContent('#nb-notice-text'));
      // and Import does refuse it
      const back = fs.readFileSync(await dl.path());
      await accepting(() => page.setInputFiles('#nb-file', { name: 'back' + fmt, mimeType: 'text/plain', buffer: back }));
      assert(new RegExp('Could not import back\\' + fmt + ': more than 5000 cells').test(await page.textContent('#nb-notice-text')),
             fmt + ' import back: ' + await page.textContent('#nb-notice-text'));
    }
    await accepting(() => page.setInputFiles('#nb-file', { name: 'small.scm', mimeType: 'text/plain', buffer: Buffer.from('(+ 1 2)') }));
    await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 1, null, { timeout: 20000 });
  });

  // a lone \r is a line break in the editor, so it is one in the overlay;
  // the code blocks of text cells are colored when they come into view
  await check(P + 'notebook: imported sources are colored as the editor shows them', async () => {
    const cells = [{ type: 'code', source: '(a)\r(b) ; x\r\n(c)' }, { type: 'markdown', source: '```\n(if a "s")\n```' }]
      .concat(Array.from({ length: 300 }, (_, k) => ({ type: 'code', source: '(+ ' + k + ' 1)' })),
              [{ type: 'markdown', source: '```scheme\n(when b)\n```' }]);
    const buf = Buffer.from(JSON.stringify({ format: 'chicken-notebook', version: 1, meta: { title: 'cr' }, cells }));
    await accepting(() => page.setInputFiles('#nb-file', { name: 'cr.json', mimeType: 'application/json', buffer: buf }));
    await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 303, null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelector('#nb-cells > li:nth-child(2) .nb-md .syn-special'), null, { timeout: 5000 });
    const r = await page.evaluate(() => {
      const li = document.querySelectorAll('#nb-cells > li'), hl = li[0].querySelector('.nb-hl');
      return { src: li[0].querySelector('.nb-src').value, lines: [...hl.children].map(d => d.textContent),
               comments: [...hl.querySelectorAll('.syn-comment')].map(e => e.textContent),
               far: li[302].querySelectorAll('.nb-md span').length };
    });
    assert(r.src === '(a)\n(b) ; x\n(c)' && r.lines.join('|') === '(a)|(b) ; x|(c)' && r.comments.join() === '; x',
           'line breaks ' + JSON.stringify(r));
    assert(r.far === 0, 'a text cell out of sight is not colored yet: ' + r.far);
    await page.locator('#nb-cells > li').nth(302).scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('#nb-cells > li:nth-child(303) .nb-md .syn-special'), null, { timeout: 5000 });
    await accepting(() => page.setInputFiles('#nb-file', { name: 'small.scm', mimeType: 'text/plain', buffer: Buffer.from('(+ 1 2)') }));
    await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 1, null, { timeout: 20000 });
  });

  // Export .html: a static page of what the notebook shows, which loads
  // nothing and runs nothing
  await check(P + 'notebook: Export .html is a static page of the notebook', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const cells = [
      { type: 'markdown', source: '# Export </title><script>x</script> test\n\n- one\n- two\n\n[to the end](#the-end)\n\n```scheme\n(define x "s") ; c\n```' },
      { type: 'code', source: '(display "out")', count: 1, outputs: [{ k: 'stream', name: 'stdout', text: 'out\n' },
                                                                       { k: 'stream', name: 'stderr', text: 'err\n' }] },
      { type: 'code', source: '(iota 40)', count: 2,
        outputs: [{ k: 'value', text: Array.from({ length: 40 }, (_, k) => 'line ' + k).join('\n') }] },
      { type: 'code', source: '(car \'())', count: 3, status: 'error', outputs: [{ k: 'error', error: { text: 'Error: (car) bad argument type: ()',
        chain: [{ where: '<syntax>', form: '(car (quote ()))' }, { where: 'In[3]:1', form: '(car (quote ()))' }] } }] },
      { type: 'code', source: '(show-all)', count: 4, outputs: [
        { k: 'display', mime: 'image/svg+xml', data: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" style="fill: var(--accent)"/></svg>' },
        { k: 'display', mime: 'text/html', data: '<p class="x" onclick="alert(1)">rich <b>html</b> <a href="https://call-cc.org/">link</a> ' +
                                                 '<img src="https://example.com/x.png" alt="ext"><img src="data:image/png;base64,' + png + '" alt="dot"></p>' },
        { k: 'display', mime: 'text/markdown', data: '### Shown\n\n- a\n- b' },
        { k: 'note', text: '… 10 characters omitted …' }] },
      { type: 'code', source: '(print "hidden")', count: 5, outputs: [{ k: 'stream', name: 'stdout', text: 'hidden text\n' }] },
      // text the parser would change: a newline right after <pre>, a CR
      { type: 'code', source: '(newline)', count: 6, outputs: [{ k: 'stream', name: 'stdout', text: '\nafter newline\n10%\r20%\r30%\n' },
                                                                 { k: 'display', mime: 'text/plain', data: '\nplain' }] },
      // markup that must not get out of its cell: an <li> with no list, an
      // HTML element in SVG (XML only), and (below) a tree that the parser
      // would build otherwise
      { type: 'code', source: '(html)', count: 7, outputs: [
        { k: 'display', mime: 'text/html', data: '<li>item</li>' },
        { k: 'display', mime: 'text/html', data: '<div><li style="position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:99">ESCAPED</li></div>' },
        { k: 'display', mime: 'image/svg+xml', data: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml" width="10" height="10">' +
                                                     '<rect width="10" height="10"/><h:li>svg li</h:li></svg>' },
        { k: 'display', mime: 'text/html', data: '<p>replaced</p>' }] },
    ].concat(Array.from({ length: 200 }, (_, k) => ({ type: 'code', source: '(+ ' + k + ' 1)' })),
             [{ type: 'code', source: '(define (far-away) (if #t "far" 0))' },
              { type: 'code', source: '(list ' + '"0123456789" '.repeat(3000) + ')' },
              { type: 'markdown', source: '## The end\n\n```\n(lambda () \'q)\n```' }]);
    const buf = Buffer.from(JSON.stringify({ format: 'chicken-notebook', version: 1, meta: { title: 'html export' }, cells }));
    await accepting(() => page.setInputFiles('#nb-file', { name: 'ex.json', mimeType: 'application/json', buffer: buf }));
    await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n, cells.length, { timeout: 20000 });
    await nbCell(5).focus();
    await page.keyboard.press('o');                       // its output hidden
    await nbSrc(1).fill('(display "out!")');              // edited since it ran
    await nbCell(0).locator('.nb-md').dblclick();         // the text cell in edit mode
    const inApp = await page.evaluate(() => {
      const li = document.querySelectorAll('#nb-cells > li')[7], rich = li.querySelectorAll('.nb-rich');
      // ul > li > div > li: read back, the inner <li> closes the outer one
      const ul = rich[3].appendChild(document.createElement('ul')), o = ul.appendChild(document.createElement('li'));
      o.appendChild(document.createElement('div')).appendChild(document.createElement('li')).textContent = 'inner';
      const st = li.previousElementSibling.querySelector('.nb-stream');
      return [st.textContent, li.previousElementSibling.querySelector('.nb-rich pre').textContent, rich[2].textContent, st.getBoundingClientRect().height];
    });
    assert(inApp[0] === '\nafter newline\n10%\r20%\r30%\n' && inApp[1] === '\nplain' && inApp[2] === '', 'in the page ' + JSON.stringify(inApp));
    const far = cells.length - 3;
    assert(!await nbCell(far).locator('.nb-editor.syn').count(), 'the far cell is not painted in the page');
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .html')]);
    assert(/^html-export\.html$/.test(dl.suggestedFilename()), 'file name ' + dl.suggestedFilename());
    // saved as .html: file:// goes by the extension
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-export-')), dl.suggestedFilename());
    await dl.saveAs(file);
    const text = fs.readFileSync(file, 'utf8');
    assert(/^<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;/.test(text),
           'head: ' + text.slice(0, 300));
    assert(!/<script|<link|<iframe|<object|@import|url\((?!#)/i.test(text), 'no script, link or external CSS');
    await page.waitForFunction(() => document.getElementById('nb-live').textContent === 'Exported html-export.html', null, { timeout: 5000 });

    // loaded from file://, as a page of its own
    const f = await context.newPage();
    const fErrors = [], requests = [];
    f.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') fErrors.push(m.type() + ': ' + m.text()); });
    f.on('pageerror', e => fErrors.push('pageerror: ' + e.message));
    f.on('request', r => { if (!/^(file|data):/.test(r.url())) requests.push(r.url()); });
    await f.goto('file://' + file);
    const r = await f.evaluate(() => {
      const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
      const li = $$('.nb-cells > .nb-cell'), col = e => e && getComputedStyle(e).color, box = e => e.getBoundingClientRect();
      const attrs = $$('*').flatMap(e => [...e.attributes].map(a => [e.localName, a.name, a.value]));
      const probe = document.body.appendChild(document.createElement('span'));
      probe.style.color = 'var(--accent)';
      const accent = getComputedStyle(probe).color;
      probe.style.color = 'var(--bad)';
      const bad = getComputedStyle(probe).color;
      probe.remove();
      const count = document.createRange();
      count.selectNodeContents(li[1].querySelector('.nb-count'));
      const svg = $('.nb-rich svg rect');
      return {
        title: document.title, head: $('.nbx-title').textContent, foot: $('.nbx-foot').textContent,
        csp: !!$('meta[http-equiv="Content-Security-Policy"]'),
        handlers: attrs.filter(([, n]) => /^on/i.test(n)).length,
        urls: attrs.filter(([t, n, v]) => (n === 'src' && !v.startsWith('data:image/')) || (n === 'href' && !(t === 'a' && /^(#|https?:|mailto:)/.test(v))) ||
                                          (n === 'style' && /url\((?!#)/.test(v))).map(a => a.join(' ')),
        chrome: $$('button, textarea, input, form, .nb-bal, .nb-tools, .nb-run, .nb-stdin').length,
        md: [$('.nb-md h1') && $('.nb-md h1').textContent, $$('.nb-md ul > li').length],
        fence: $$('.nb-md pre code .syn-special').map(e => e.textContent), lastFence: !!li.at(-1).querySelector('pre code .syn-special'),
        anchor: (() => { const a = $('.nb-md a[href^="#"]'); return a && document.getElementById(a.getAttribute('href').slice(1))?.textContent; })(),
        counts: li.filter(e => e.dataset.type === 'code').slice(0, 6).map(e => e.querySelector('.nb-count').textContent),
        edited: li[1].dataset.edited === 'true' && getComputedStyle(li[1].querySelector('.nb-count')).fontStyle === 'italic',
        stale: li[2].dataset.stale === 'true', src1: li[1].querySelector('.nb-code').textContent,
        streams: [...li[1].querySelectorAll('.nb-stream')].map(e => e.className + ':' + e.textContent),
        value: (() => { const v = li[2].querySelector('.nb-value'); return v && [v.classList.contains('clamped'), v.textContent.split('\n').length, v.scrollHeight <= v.clientHeight + 1]; })(),
        error: [$('.nb-error-msg .tag')?.textContent, $('.nb-error-msg')?.textContent, $$('.nb-trace .where').map(e => e.localName + ':' + e.textContent)],
        svg: svg && [getComputedStyle(svg).fill, svg.getBoundingClientRect().width], accent,
        html: [$$('.nb-rich[data-mime="text/html"] b').length, $$('.nb-rich img').map(i => i.getAttribute('src') ? i.alt + ':' + i.naturalWidth : i.alt + ':none')],
        rmd: $$('.nb-rich[data-mime="text/markdown"] li').length, note: $$('.nb-note').map(e => e.textContent),
        hidden: (() => { const d = li[5].querySelector('details.nbx-hidden'); return d && [d.open, d.querySelector('summary').textContent, d.querySelector('.nb-out').textContent]; })(),
        far: [li.at(-3).querySelector('.nb-code').textContent, [...li.at(-3).querySelectorAll('.syn-special')].map(e => e.textContent)],
        big: [li.at(-2).querySelector('.nb-code').textContent.length, li.at(-2).querySelectorAll('.nb-code span').length],
        syn: col($('.nb-code .syn-special')), plain: col($('.nb-code')), string: col($('.nb-code .syn-string')),
        wide: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        cells: [li.length, document.body.children.length, !!$('.nbx > footer.nbx-foot'), $$('.nb-cells > :not(.nb-cell)').length],
        // [n] next to the code, as in the page; the red bar of an error
        right: box(li[1].querySelector('.nb-gutter')).right - count.getBoundingClientRect().right,
        bars: [getComputedStyle(li[3], '::before').backgroundColor, getComputedStyle(li[1], '::before').backgroundColor], bad,
        pre: [li[6].querySelector('.nb-stream').textContent, li[6].querySelector('.nb-rich pre').textContent,
              box(li[6].querySelector('.nb-stream')).height],
        markup: [...li[7].querySelectorAll('.nb-out > *')].map(e => e.className + ':' + e.textContent),
        held: $$('li').filter(e => !/^[uo]l$/.test(e.parentNode.localName) && !e.closest('.nb-rich')).length, fixed: (() => { const e = $$('li').find(e => e.textContent === 'ESCAPED');
                                                                                        return e && !!e.closest('.nb-rich') && getComputedStyle(e).position; })(),
      };
    });
    const j = JSON.stringify(r), T = 'Export </title><script>x</script> test';     // escaped
    assert(r.title === T && r.head === T && r.csp, 'title and CSP ' + j);
    assert(/^Exported from the CHICKEN Scheme notebook on \S/.test(r.foot), 'footer ' + r.foot);
    assert(!r.handlers && !r.urls.length && !r.chrome, 'static, nothing external: ' + j);
    assert(r.md[0] === T && r.md[1] === 2 && r.fence.join() === 'define,lambda' && r.lastFence && r.anchor === 'The end',
           'markdown (also in edit mode), fences colored, anchors ' + j);
    assert(r.counts.join() === '[1],[2],[3],[4],[5],[6]' && r.edited && r.stale && r.src1 === '(display "out!")', 'gutter ' + j);
    assert(r.streams.join('|') === 'nb-stream stdout:out\n|nb-stream stderr:err\n', 'streams ' + r.streams);
    assert(r.value && !r.value[0] && r.value[1] === 40 && r.value[2], 'the long value in full ' + JSON.stringify(r.value));
    assert(r.error[0] === 'Error' && /bad argument type/.test(r.error[1]) && r.error[2].join() === 'span:In[3]:1', 'error ' + JSON.stringify(r.error));
    assert(r.svg && r.svg[0] === r.accent && r.svg[1] === 40, 'svg ' + JSON.stringify(r.svg) + ' ' + r.accent);
    assert(r.html.join() === '1,dot:1', 'html (the external image dropped) ' + JSON.stringify(r.html));
    assert(r.rmd === 2 && r.note.includes('… 10 characters omitted …'), 'markdown output and note ' + j);
    assert(r.hidden && !r.hidden[0] && r.hidden[1] === 'Output hidden' && r.hidden[2] === 'hidden text\n', 'hidden ' + JSON.stringify(r.hidden));
    assert(r.far[0] === '(define (far-away) (if #t "far" 0))' && r.far[1].join() === 'define,if', 'far cell colored ' + JSON.stringify(r.far));
    assert(r.big[0] > 32 * 1024 && r.big[1] === 0, 'a big cell stays plain ' + r.big);
    assert(r.syn !== r.plain && r.string !== r.plain && r.syn !== r.string, 'colors ' + [r.syn, r.string, r.plain]);
    assert(r.wide, 'no horizontal scroll');
    assert(r.cells[0] === cells.length && r.cells[1] === 1 && r.cells[2] && !r.cells[3], 'every cell in its place ' + JSON.stringify(r.cells));
    assert(r.right >= 0 && r.right <= 4, 'the count is right-aligned: ' + r.right);
    assert(r.bars[0] === r.bad && r.bars[1] !== r.bad, 'status bar ' + JSON.stringify([r.bars, r.bad]));
    assert(r.pre[0] === '\nafter newline\n10% 20% 30%\n' && r.pre[1] === '\nplain' && Math.abs(r.pre[2] - inApp[3]) < 1,
           'a leading newline and a CR as in the page ' + JSON.stringify([r.pre, inApp]));
    assert(r.markup.join('|') === 'nb-rich:item|nb-rich:ESCAPED|nb-rich:|nb-note bad:output left out: its markup does not read back the same in a static page' &&
           !r.held && r.fixed === 'fixed', 'markup kept in its cell ' + JSON.stringify(r.markup) + ' ' + r.held + ' ' + r.fixed);
    // the dark scheme, print (light whatever the scheme) and a phone
    const look = () => f.evaluate(() => [getComputedStyle(document.body).backgroundColor, getComputedStyle(document.querySelector('.nb-code .syn-special')).color,
                                         document.documentElement.scrollWidth <= document.documentElement.clientWidth]);
    const light = await look();
    await f.emulateMedia({ colorScheme: 'dark' });
    const dark = await look();
    await f.emulateMedia({ media: 'print', colorScheme: 'dark' });
    const print = await look();
    await f.emulateMedia({ media: 'screen', colorScheme: 'light' });
    await f.setViewportSize({ width: 390, height: 800 });
    const phone = await look();
    assert(dark[0] !== light[0] && dark[1] !== light[1], 'dark ' + JSON.stringify([light, dark]));
    assert(print[1] === light[1] && print[0] !== dark[0], 'print is light ' + JSON.stringify([print, dark]));
    assert(phone[2], 'no horizontal scroll at 390 px');
    assert(!fErrors.length && !requests.length, 'the export page: ' + fErrors.concat(requests).join('\n'));
    await f.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    await accepting(() => page.setInputFiles('#nb-file', { name: 'small.scm', mimeType: 'text/plain', buffer: Buffer.from('(+ 1 2)') }));
    await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 1, null, { timeout: 20000 });
  });

  // a big notebook is colored up to 1 MB of sources in all, the rest
  // plain, so that the export does not freeze the page for seconds
  await check(P + 'notebook: Export .html colors at most 1 MB of sources', async () => {
    const unit = '(define (g x) (if (> x 1) "s" #\\a)) ; c\n', src = unit.repeat(Math.floor(31000 / unit.length));
    const cells = Array.from({ length: 40 }, () => ({ type: 'code', source: src }));
    const buf = Buffer.from(JSON.stringify({ format: 'chicken-notebook', version: 1, meta: { title: 'big export' }, cells }));
    await accepting(() => page.setInputFiles('#nb-file', { name: 'big.json', mimeType: 'application/json', buffer: buf }));
    await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n, cells.length, { timeout: 20000 });
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .html')]);
    const text = fs.readFileSync(await dl.path(), 'utf8');
    const code = text.split('<pre class="nb-code"><code>').slice(1).map(t => t.startsWith('<span') ? 'c' : 'p').join('');
    assert(code === 'c'.repeat(Math.floor(1024 * 1024 / src.length)) + 'p'.repeat(40 - Math.floor(1024 * 1024 / src.length)), 'colored ' + code);
    await accepting(() => page.setInputFiles('#nb-file', { name: 'small.scm', mimeType: 'text/plain', buffer: Buffer.from('(+ 1 2)') }));
    await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 1, null, { timeout: 20000 });
  });

  // A text cell is charged the code of its blocks that it colors, not
  // its prose; a block left plain (the budget spent, or one larger than
  // a render colors) is not marked data-syn in the page exported
  await check(P + 'notebook: Export .html charges a text cell the code it colors only; a block left plain is not marked', async () => {
    const prose = ('Some prose about nothing much. '.repeat(30) + '\n\n').repeat(650);
    const fence = '```scheme\n(define (fenced x) (* x 2))\n```\n';
    const cells = [{ type: 'markdown', source: prose + fence }, { type: 'markdown', source: prose + fence },
                   { type: 'markdown', source: '```scheme\n' + ';x\n'.repeat(12000) + '```\n' },
                   { type: 'code', source: '(define after-md 1)' }];
    assert(cells[0].source.length > 600000 && cells[2].source.length > 32 * 1024, 'sizes');
    const buf = Buffer.from(JSON.stringify({ format: 'chicken-notebook', version: 1, meta: { title: 'md export' }, cells }));
    await accepting(() => page.setInputFiles('#nb-file', { name: 'md.json', mimeType: 'application/json', buffer: buf }));
    await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n, cells.length, { timeout: 20000 });
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .html')]);
    const r = await page.evaluate(t => {
      const d = new DOMParser().parseFromString(t, 'text/html');
      return {
        md: [...d.querySelectorAll('.nb-md pre code')].map(c => !!c.querySelector('span[class^="syn-"]')),
        code: [...d.querySelectorAll('.nb-code code')].map(c => !!c.querySelector('span[class^="syn-"]')),
        marked: d.querySelectorAll('[data-syn]').length,
      };
    }, fs.readFileSync(await dl.path(), 'utf8'));
    assert(r.md.join() === 'true,true,false', 'the blocks colored: ' + r.md);
    assert(r.code.join() === 'true', 'the code cell colored: ' + r.code);
    assert(r.marked === 0, r.marked + ' blocks marked data-syn');
    await accepting(() => page.setInputFiles('#nb-file', { name: 'small.scm', mimeType: 'text/plain', buffer: Buffer.from('(+ 1 2)') }));
    await page.waitForFunction(() => document.querySelectorAll('#nb-cells > li').length === 1, null, { timeout: 20000 });
  });

  await check(P + 'notebook: Export .json leaves out a "Not run" note, as the autosave does', async () => {
    const i = await nbNew('(sleep 1) (car 1)');
    const j = await nbNew('(+ 40 2)');
    await nbRun(i);
    await nbRun(j);
    await nbWait(j, /^cancelled$/, 20000);
    assert(/Not run: a previous cell failed/.test(await nbOut(j)), 'the note shown: ' + await nbOut(j));
    const [dl] = await Promise.all([page.waitForEvent('download'), menu('Export .json')]);
    const doc = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
    const out = src => (doc.cells.find(c => c.source === src) || {}).outputs || [];
    assert(!out('(+ 40 2)').length, 'the cancelled cell\'s outputs: ' + JSON.stringify(out('(+ 40 2)')));
    assert(out('(sleep 1) (car 1)').some(o => o.k === 'error'), 'the error kept: ' + JSON.stringify(out('(sleep 1) (car 1)')));
    await page.waitForTimeout(1000);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('chicken-repl.notebook')));
    assert(!(saved.cells.find(c => c.source === '(+ 40 2)').outputs || []).length, 'nor in the autosave');
  });

  // A page in a background tab gets no animation frames (see
  // visibility): the notebook renders its output, and the kernel's acks
  // go, as tasks then; what waited for a frame runs when it is hidden
  const nbFlood = '(let loop ((i 0)) (when (< i 40000) (print (make-string 79 #\\y)) (loop (+ i 1))))';
  await check(P + 'notebook: a cell printing in a hidden page goes on: its output is acked and shown', async () => {
    const i = await nbNew(nbFlood);
    await visibility('hidden');
    try {
      await nbRun(i);
      await nbWait(i, NB_DONE, 60000);
    } finally { await visibility('visible'); }
    assert(await nbStatus(i) === 'ok', 'status ' + await nbStatus(i));
    const out = await nbOut(i);
    assert(/omitted/.test(out) && out.length > 1000000 && /y{79}\n$/.test(out), 'the head, a note and the tail: ' + out.length);
  });

  await check(P + 'notebook: what waits for a frame when the page goes hidden runs then: output shown, kernel acked', async () => {
    const i = await nbNew('(print "early-out") (sleep 2) (print "late-out")');
    const j = await nbNew(nbFlood);
    // visible but without frames: nothing is rendered, nor acked
    await visibility('frozen');
    try {
      await nbRun(i);
      await page.waitForTimeout(800);
      assert(!/early-out/.test(await nbOut(i)), 'not shown without a frame: ' + await nbOut(i));
      await visibility('hidden');
      await nbOutWait(i, /early-out/, 500);
      assert(await nbStatus(i) === 'running' && !/late-out/.test(await nbOut(i)), 'shown while it runs: ' + await nbStatus(i));
      await nbWait(i, NB_DONE, 10000);
    } finally { await visibility('visible'); }
    assert(/early-out\nlate-out/.test(await nbOut(i)), 'all of it: ' + await nbOut(i));
    await visibility('frozen');
    try {
      await nbRun(j);
      await page.waitForTimeout(1500);
      assert(await nbStatus(j) === 'running', 'paused while nothing is rendered: ' + await nbStatus(j));
      await visibility('hidden');
      await nbWait(j, NB_DONE, 60000);
    } finally { await visibility('visible'); }
    assert(await nbStatus(j) === 'ok', 'status ' + await nbStatus(j));
  });

  await check(P + 'notebook: a text cell made code, and a deleted cell restored, show their balance warning', async () => {
    await page.click('#nb-end-text');
    const i = (await nbCells()) - 1;
    await nbSrc(i).fill('(define (unbal x)');
    await nbSrc(i).press('Escape');
    await page.keyboard.press('y');
    await page.waitForFunction(i => document.querySelectorAll('#nb-cells > li')[i].dataset.type === 'code', i);
    const bal = () => nbCell(i).locator('.nb-bal');
    assert(await bal().isVisible() && /\S/.test(await bal().textContent()), 'made code: ' + await bal().textContent());
    const n = await nbCells();
    await nbCell(i).focus();
    await page.keyboard.press('d');
    await page.keyboard.press('d');
    await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n - 1, n);
    await page.keyboard.press('z');
    await page.waitForFunction(n => document.querySelectorAll('#nb-cells > li').length === n, n);
    assert(await nbSrc(i).inputValue() === '(define (unbal x)', 'restored at ' + i);
    assert(await bal().isVisible() && /\S/.test(await bal().textContent()), 'restored: ' + await bal().textContent());
  });

  await check(P + 'notebook: the More menu skips an item hidden', async () => {
    const act = () => page.evaluate(() => document.activeElement.dataset.act || document.activeElement.id);
    await page.$eval('#nb-menu [data-act="add-text"]', b => { b.hidden = true; });
    try {
      await page.click('#nb-more');
      assert(await act() === 'restart-run', 'the first item shown has the focus: ' + await act());
      await page.keyboard.press('ArrowUp');
      assert(await act() === 'keys', 'ArrowUp: ' + await act());
      await page.keyboard.press('ArrowDown');
      assert(await act() === 'restart-run', 'ArrowDown: ' + await act());
      await page.keyboard.press('End');
      assert(await act() === 'keys', 'End: ' + await act());
      await page.keyboard.press('Home');
      assert(await act() === 'restart-run', 'Home: ' + await act());
      await page.keyboard.press('Escape');
      await page.focus('#nb-more');
      await page.keyboard.press('ArrowUp');
      assert(await act() === 'keys', 'ArrowUp on More: ' + await act());
      await page.keyboard.press('Escape');
    } finally {
      await page.$eval('#nb-menu [data-act="add-text"]', b => { b.hidden = false; });
      if (await page.isVisible('#nb-menu')) await page.click('#nb-more');
    }
  });

  await check(P + 'notebook: ? with the shortcuts dialog open opens nothing; the focus goes back to the cell', async () => {
    // as an engine where showModal() on an open dialog throws
    await page.evaluate(() => {
      const show = HTMLDialogElement.prototype.showModal;
      window.realShowModal = show;
      HTMLDialogElement.prototype.showModal = function () {
        if (this.open) throw new DOMException('the dialog is open', 'InvalidStateError');
        return show.call(this);
      };
    });
    try {
      await nbCell(0).focus();
      await page.keyboard.press('?');
      await page.waitForSelector('#nb-shortcuts[open]');
      // the key on the cell again (the dialog makes it inert to the keyboard)
      const errs = await page.evaluate(() => {
        const r = [], f = e => { r.push(e.message); e.preventDefault(); };
        addEventListener('error', f);
        try {
          document.querySelector('#nb-cells > li').dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }));
        } finally { removeEventListener('error', f); }
        return r;
      });
      assert(!errs.length, 'errors: ' + errs.join('; '));
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.getElementById('nb-shortcuts').open);
      assert(await nbCell(0).evaluate(e => e === document.activeElement), 'the focus is on the cell again');
    } finally {
      await page.evaluate(() => {
        HTMLDialogElement.prototype.showModal = window.realShowModal;
        const d = document.getElementById('nb-shortcuts');
        if (d.open) d.close();
      });
    }
  });

  await check(P + 'notebook: an upload toasts the files stored; one that could not be read is in a notice', async () => {
    await page.evaluate(() => {
      const read = Blob.prototype.arrayBuffer;
      window.realArrayBuffer = read;
      Blob.prototype.arrayBuffer = function () {
        return this.name === 'nbbad.scm' ? Promise.reject(new Error('unreadable here')) : read.call(this);
      };
    });
    const toastText = () => page.textContent('#nb-toast-text');
    try {
      await page.setInputFiles('#nb-upload', [{ name: 'nbgood.scm', mimeType: 'text/plain', buffer: Buffer.from('(define nbgood 7)\n') },
                                               { name: 'nbbad.scm', mimeType: 'text/plain', buffer: Buffer.from('(define nbbad 8)\n') }]);
      await page.waitForFunction(() => /nbgood\.scm/.test(document.getElementById('nb-toast-text').textContent) &&
                                 !document.getElementById('nb-toast').hidden);
      assert(!/nbbad/.test(await toastText()), 'toast: ' + await toastText());
      await page.waitForFunction(() => !document.getElementById('nb-notice').hidden);
      assert(await page.textContent('#nb-notice-text') === 'Could not read nbbad.scm: unreadable here.',
             'notice: ' + await page.textContent('#nb-notice-text'));
      await page.click('#nb-notice-close');
      // nothing read: no toast
      await page.setInputFiles('#nb-upload', { name: 'nbbad.scm', mimeType: 'text/plain', buffer: Buffer.from('x') });
      await page.waitForFunction(() => !document.getElementById('nb-notice').hidden);
      await page.waitForTimeout(300);
      assert(!/nbbad/.test(await toastText()), 'toast: ' + await toastText());
      await page.click('#nb-notice-close');
    } finally { await page.evaluate(() => { Blob.prototype.arrayBuffer = window.realArrayBuffer; }); }
    const i = await nbEval('(load "nbgood.scm") nbgood');
    assert((await nbValues(i)).join() === '7', 'loaded: ' + await nbOut(i));
  });

  // ---- the notebook given kernel events made up, and its saves (a context of its own)
  //
  // nb-kernel.js's create() (WasmWeb.NotebookKernel's, which the
  // notebook takes) is wrapped to keep the notebook's options, so
  // that a check can give its onCell events no kernel sends today
  // (values that are no list, an error that is no object, frames with
  // fields missing, a display of size 0); the notebook's
  // IntersectionObserver reports nothing by itself (its views stay
  // unpainted), a check gives it its entries.
  {
    const cx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    await cx.addInitScript(() => {
      let K;
      Object.defineProperty(window.WasmWeb = {}, 'NotebookKernel', {
        configurable: true, enumerable: true, get: () => K,
        set(k) { K = Object.assign({}, k, { create(o) { window.nbKernelOpts = o; return k.create(o); } }); },
      });
      const IO = window.IntersectionObserver;
      window.IntersectionObserver = function (cb, opts) {
        if (opts && opts.root && opts.root.id === 'panel-notebook') { window.nbNearby = cb; cb = () => {}; }
        return new IO(cb, opts);
      };
    });
    const g = await cx.newPage();
    const what = '[made-up events] ';
    g.on('console', m => { if (m.type() === 'error') errors.push(what + 'console: ' + m.text()); });
    g.on('pageerror', e => errors.push(what + 'pageerror: ' + e.message));
    g.on('worker', w => { if (typeof w.on === 'function') w.on('console', m => { if (m.type() === 'error') errors.push(what + 'worker console: ' + m.text()); }); });
    const KEY = 'chicken-repl.notebook', KEPT = KEY + '.unreadable';
    const stored = k => g.evaluate(k => localStorage.getItem(k), k);
    // the title edited (its tab need not be shown): a save follows
    const editTitle = t => g.evaluate(t => {
      const e = document.getElementById('nb-title');
      e.value = t;
      e.dispatchEvent(new Event('input'));
    }, t);
    // the page loaded again with SAVE as its autosave (and KEPT kept)
    async function startWith(save, kept) {
      await g.evaluate(([k, s, kk, v]) => {
        localStorage.clear();
        localStorage.setItem(k, s);
        if (v != null) localStorage.setItem(kk, v);
      }, [KEY, save, KEPT, kept]);
      await g.reload();
    }
    await g.goto(base + 'index.html');

    await check(P + 'notebook: a save made before the kernel started keeps the version its outputs are from', async () => {
      const doc = { format: 'chicken-notebook', version: 1, meta: { title: 'versioned', chicken: '9.9.9-saved' },
                    cells: [{ type: 'code', source: '(+ 1 2)', count: 1, outputs: [{ k: 'value', text: '3' }] }] };
      await startWith(JSON.stringify(doc));
      assert(await g.$eval('#nb-status', e => e.dataset.state) === 'off', 'no kernel');
      await editTitle('versioned again');
      await g.waitForFunction(k => /versioned again/.test(localStorage.getItem(k)), KEY, { timeout: 5000 });
      const meta = JSON.parse(await stored(KEY)).meta;
      assert(meta.chicken === '9.9.9-saved', 'saved with ' + meta.chicken);
    });

    await check(P + 'notebook: a save it cannot read is kept aside; autosave goes on', async () => {
      const bad = '{"format": "chicken-notebook", "cells": "from a later version"}';
      await startWith(bad);
      const notice = await g.textContent('#nb-notice-text');
      assert(/could not be read.*A copy of the save is kept in this browser/.test(notice), 'notice: ' + notice);
      assert(await stored(KEPT) === bad, 'kept');
      // loaded again before any edit: the same save, kept already
      assert(await stored(KEY) === bad, 'the autosave is left as it was');
      await g.reload();
      const again = await g.textContent('#nb-notice-text');
      assert(/could not be read.*A copy of the save is kept in this browser/.test(again), 'notice when loaded again: ' + again);
      assert(await stored(KEPT) === bad, 'kept once');
      await editTitle('after unreadable');
      await g.waitForFunction(k => /after unreadable/.test(localStorage.getItem(k)), KEY, { timeout: 5000 });
      assert(await stored(KEPT) === bad, 'still kept');
      await g.click('#tab-notebook');
      const [dl] = await Promise.all([g.waitForEvent('download'), g.click('#nb-notice-action')]);
      assert(fs.readFileSync(await dl.path(), 'utf8') === bad, 'Download it: the save');
    });

    await check(P + 'notebook: a save it can neither read nor keep holds autosave until it is replaced', async () => {
      const bad = '{"format": "chicken-notebook", "cells": "newer"}', older = 'an older unreadable save';
      await startWith(bad, older);
      await g.click('#tab-notebook');
      const notice = () => g.textContent('#nb-notice-text');
      assert(/could not be read.*Changes are not saved until you replace it/.test(await notice()), 'notice: ' + await notice());
      await editTitle('held 1');
      await g.waitForTimeout(1500);
      assert(await stored(KEY) === bad, 'saved over: ' + (await stored(KEY)).slice(0, 80));
      // another notice in its place (as Run hides that of a restore): the
      // next save held brings it back; Ctrl+S says nothing was saved
      await g.click('#nb-notice-close');
      await editTitle('held 2');
      await g.waitForFunction(() => /^Not saved: .*replace it/.test(document.getElementById('nb-notice-text').textContent) &&
                              !document.getElementById('nb-notice').hidden, null, { timeout: 5000 });
      await g.locator('#nb-cells > li').first().focus();
      await g.keyboard.press('Control+s');
      await g.waitForTimeout(300);
      assert(await g.isHidden('#nb-toast') || !/Saved in this browser/.test(await g.textContent('#nb-toast-text')),
             'toast: ' + await g.textContent('#nb-toast-text'));
      assert(await stored(KEY) === bad, 'saved over at last');
      const [dl] = await Promise.all([g.waitForEvent('download'), g.click('#nb-notice-action')]);
      assert(fs.readFileSync(await dl.path(), 'utf8') === bad, 'Download it: the save');
      assert(await g.isVisible('#nb-notice-alt') && await g.textContent('#nb-notice-alt') === 'Replace it', 'Replace it offered still');
      await g.click('#nb-notice-alt');
      await g.waitForFunction(k => /held 2/.test(localStorage.getItem(k)), KEY, { timeout: 5000 });
      assert(await stored(KEPT) === older, 'the older copy stays');
    });

    await g.waitForFunction(() => document.getElementById('nb-status').dataset.state === 'ready', null, { timeout: 60000 });
    // a code cell of its own, and the events of runs of it
    await g.click('#nb-end-code');
    const fi = await g.$$eval('#nb-cells > li', l => l.length - 1);
    const madeUp = (...evs) => g.evaluate(([i, evs]) => {
      const id = document.querySelectorAll('#nb-cells > li')[i].dataset.id;
      for (const ev of evs) window.nbKernelOpts.onCell(id, ev);
    }, [fi, evs]);
    const fOut = sel => g.$$eval(`#nb-cells > li:nth-child(${fi + 1}) ${sel}`, l => l.map(e => e.textContent));
    const fStatus = () => g.$eval(`#nb-cells > li:nth-child(${fi + 1})`, e => e.dataset.status);

    await check(P + 'notebook: values that are no list show nothing; an empty list shows "; no values"', async () => {
      for (const [values, want] of [['abc', ''], [{ length: 1 }, ''], [7, ''], [null, ''], [[], '; no values'], [[1, 'x'], '1|x']]) {
        await madeUp({ type: 'start', count: 90 }, { type: 'done', status: 'ok', values });
        const got = (await fOut('.nb-value')).join('|');
        assert(await fStatus() === 'ok' && got === want, JSON.stringify(values) + ': ' + await fStatus() + ' ' + JSON.stringify(got));
      }
    });

    await check(P + 'notebook: an error that is no object is an error box saying Error, saved as one', async () => {
      await madeUp({ type: 'start', count: 90 }, { type: 'done', status: 'error', error: 'boom' });
      const msg = await g.$eval(`#nb-cells > li:nth-child(${fi + 1}) .nb-error-msg`,
                                e => e.querySelector('.tag').textContent + '|' + e.lastChild.textContent);
      assert(await fStatus() === 'error' && msg === 'Error|Error', 'shown: ' + await fStatus() + ' ' + msg);
      await g.waitForFunction(([k, i]) => (JSON.parse(localStorage.getItem(k)).cells[i] || {}).status === 'error', [KEY, fi],
                              { timeout: 5000 });
      const outs = JSON.parse(await stored(KEY)).cells[fi].outputs;
      assert(JSON.stringify(outs) === JSON.stringify([{ k: 'error', error: { text: 'Error', kind: [], chain: [], line: null, form: null } }]),
             'saved: ' + JSON.stringify(outs));
    });

    await check(P + 'notebook: call history rows of frames with fields missing, or that are no frames; the cell\'s own marked', async () => {
      await madeUp({ type: 'start', count: 90 }, { type: 'done', status: 'error', error: { text: 'Error: bad frames',
        chain: [null, 7, { proc: 'p1' }, { where: 3, form: '(f 1)' }, { where: 'In[90]:2', form: '(h)' },
                { where: 'In[89]:1', form: '(k)' }, { where: 'In[90]:1', form: '(g)' }] } });
      const rows = await g.$$eval(`#nb-cells > li:nth-child(${fi + 1}) .nb-trace li`, l => l.map(e =>
        [e.className, e.querySelector('.where').tagName, e.querySelector('.where').textContent, e.querySelector('.form').textContent].join(':')));
      // (the cell's own frames are marked "here"; another cell's line is
      // a link too, to the cell that ran as In[89] in this kernel)
      assert(rows.join('|') === ':SPAN::|:SPAN::|:SPAN::p1|:SPAN:3:(f 1)|here:BUTTON:In[90]:2:(h)|:BUTTON:In[89]:1:(k)|' +
             'last here:BUTTON:In[90]:1:(g)   <--', 'rows: ' + rows.join('|'));
    });

    // (the endings that are ok are engine-page.js's okEndings; the frames
    // hidden and the text of no values, lang-scheme.js's)
    await check(P + 'notebook: a cell or callback that called reset ends ok, with its note', async () => {
      await madeUp({ type: 'start', count: 92 }, { type: 'done', status: 'reset' });
      const cellNote = (await fOut('.nb-note')).join('|');
      assert(await fStatus() === 'ok' && cellNote === 'The cell called reset.', 'the cell: ' + await fStatus() + ' ' + cellNote);
      await madeUp({ type: 'async', op: 'start' }, { type: 'async', op: 'done', status: 'reset' });
      const notes = (await fOut('.nb-note')).join('|');
      assert(await fStatus() === 'ok' && notes === 'The cell called reset.|A callback called reset.',
             'a callback: ' + await fStatus() + ' ' + notes);
      await madeUp({ type: 'start', count: 93 }, { type: 'done', status: 'killed' });
      assert(await fStatus() === 'error' && (await fOut('.nb-note.bad')).join() === 'The kernel was restarted while this cell ran.',
             'another ending is no reset: ' + await fStatus());
    });

    await check(P + 'notebook: the call history hides syntax frames until asked; the last frame stays', async () => {
      await madeUp({ type: 'start', count: 94 }, { type: 'done', status: 'error', error: { text: 'Error: deep',
        chain: [{ where: '<syntax>', form: '(m 1)' }, { where: 'In[94]:1', form: '(f 1)' }, { where: '<syntax>', form: '(m 2)' }] } });
      const sel = `#nb-cells > li:nth-child(${fi + 1}) .nb-trace`;
      const seen = () => g.$eval(sel, d => [[...d.querySelectorAll('li .form')].map(e => e.textContent).join('|'),
                                            d.querySelector('button.all').textContent]);
      const toggle = () => g.$eval(sel + ' button.all', b => b.click());
      assert((await seen()).join('#') === '(f 1)|(m 2)   <--#Show all 3 frames', 'hidden: ' + await seen());
      await toggle();
      assert((await seen()).join('#') === '(m 1)|(f 1)|(m 2)   <--#Hide syntax frames', 'all: ' + await seen());
      await toggle();
      assert((await seen()).join('#') === '(f 1)|(m 2)   <--#Show all 3 frames', 'hidden again: ' + await seen());
    });

    await check(P + 'notebook: a JavaScript cell of no values says "; no values" as a Scheme cell does', async () => {
      const li = g.locator('#nb-cells > li').nth(fi);
      await li.focus();
      await g.keyboard.press('l');
      assert(await li.getAttribute('data-lang') === 'js', 'made JavaScript: ' + await li.getAttribute('data-lang'));
      try {
        await madeUp({ type: 'start', count: 95 }, { type: 'done', status: 'ok', values: [] });
        const v = await g.$$eval(`#nb-cells > li:nth-child(${fi + 1}) .nb-value`, l => l.map(e => e.className + ':' + e.textContent + ':' + e.hidden));
        assert(await fStatus() === 'ok' && v.join('|') === 'nb-value none:; no values:false', 'shown: ' + v.join('|'));
      } finally {
        await li.focus();
        await g.keyboard.press('l');
      }
      assert(await li.getAttribute('data-lang') === 'scheme', 'Scheme again: ' + await li.getAttribute('data-lang'));
    });

    await check(P + 'notebook: a display of size 0 is an empty output, not one too large', async () => {
      await madeUp({ type: 'start', count: 91 }, { type: 'display', mime: 'image/png', size: 0, id: null },
                   { type: 'display', mime: 'image/png', size: 5 * 1048576, id: null }, { type: 'done', status: 'ok', values: null });
      const notes = (await fOut('.nb-note')).join('|');
      assert(notes === 'An empty output (image/png).|Output too large to show (5.0 MB of image/png).', 'notes: ' + notes);
    });

    await check(P + 'notebook: a view whose cell is gone when the observer reports it is not painted', async () => {
      const r = await g.evaluate(() => {
        // a cell of the example, not painted yet (no entry came for it)
        const li = document.querySelector('#nb-cells > li[data-type="code"]'), id = li.dataset.id;
        // its first look finds the view, the second no cell: as when the
        // cell left the notebook in between
        let looks = 0;
        Object.defineProperty(li, 'dataset', { configurable: true, get: () => ({ id: looks++ ? 'gone' : id }) });
        try { window.nbNearby([{ target: li, isIntersecting: true }]); }
        catch (e) { return { threw: e.message }; }
        finally { delete li.dataset; }
        const before = li.querySelectorAll('.nb-hl span').length;
        // reported again, it is
        window.nbNearby([{ target: li, isIntersecting: true }]);
        return { looks, before, after: li.querySelectorAll('.nb-hl span').length };
      });
      assert(!r.threw && r.looks === 2 && r.before === 0 && r.after > 0, JSON.stringify(r));
    });

    await cx.close();
  }

  await check(P + 'from file:// the page explains that it needs HTTP', async () => {
    const f = await context.newPage();
    f.on('pageerror', e => errors.push('file:// pageerror: ' + e.message));
    await f.goto('file://' + path.join(webDir, 'index.html'));
    await f.waitForFunction(() => document.getElementById('status').dataset.state === 'error', null, { timeout: 10000 });
    assert(/served over HTTP/.test(await f.textContent('#notice-text')), 'notice: ' + await f.textContent('#notice-text'));
    await assertLockedOut(f, 'file://');
    // a page with two builds does not claim to run one
    if (dual) {
      assert(await f.isHidden('#arch'), 'file://: no build chip');
      assert(!/Running/.test(await f.textContent('#set-arch-help')), 'file://: help ' + await f.textContent('#set-arch-help'));
    }
    // the notebook says so too, and starts nothing
    await assertNotebookLockedOut(f, 'file://', /served over HTTP.*file:\/\/ URLs/);
    if (dual) assert(await f.textContent('#nb-info') === '', 'file://: nb-info ' + await f.textContent('#nb-info'));
    await f.close();
  });

  await check(P + 'notebook: in the lockout no entry point to Upload opens a file chooser', async () => {
    const f = await context.newPage();
    f.on('pageerror', e => errors.push('file:// upload pageerror: ' + e.message));
    await f.goto('file://' + path.join(webDir, 'index.html'));
    await f.waitForFunction(() => document.getElementById('status').dataset.state === 'error', null, { timeout: 10000 });
    await f.click('#tab-notebook');
    let chosen = 0;
    f.on('filechooser', () => { chosen++; });
    // the menu item as if it were not disabled: another way to it
    await f.$eval('#nb-menu [data-act="upload"]', b => b.removeAttribute('aria-disabled'));
    await f.click('#nb-more');
    await f.click('#nb-menu [data-act="upload"]');
    await f.waitForTimeout(500);
    assert(!chosen, 'a file chooser opened');
    assert(/served over HTTP/.test(await f.textContent('#nb-notice-text')) && await f.isVisible('#nb-notice'),
           'notice: ' + await f.textContent('#nb-notice-text'));
    await f.close();
  });

  // (WasmWeb.page's are functions; ChickenPage, its old name, has the values)
  await check(P + 'from file:// WasmWeb.page\'s unavailable() and unavailableDetail() say why, as ChickenPage\'s values do', async () => {
    const f = await context.newPage();
    f.on('pageerror', e => errors.push('file:// page API pageerror: ' + e.message));
    await f.goto('file://' + path.join(webDir, 'index.html'));
    await f.waitForFunction(() => document.getElementById('status').dataset.state === 'error', null, { timeout: 10000 });
    const r = await f.evaluate(() => ({ now: [WasmWeb.page.unavailable(), WasmWeb.page.unavailableDetail()],
                                        old: [ChickenPage.unavailable, ChickenPage.unavailableDetail] }));
    assert(/served over HTTP/.test(r.now[0]) && !r.now[0].includes('\n'), 'unavailable(): ' + r.now[0]);
    assert(r.now[1].startsWith(r.now[0] + '\n') && /file:\/\/ URLs/.test(r.now[1]), 'unavailableDetail(): ' + r.now[1]);
    assert(JSON.stringify(r.old) === JSON.stringify(r.now), 'ChickenPage: ' + JSON.stringify(r.old));
    await f.close();
  });

  // The console in another engine's words: its notes are "-- text", and
  // without the engine's httpHint, uploadHint, engineNoun and
  // initFileName the page's own texts stand (the plugin registered is
  // CHICKEN's with those changed)
  await check(P + 'the console in another engine\'s words: its notes, and the page\'s texts without its hints', async () => {
    const other = async f => f.addInitScript(() => {
      const W = window.WasmWeb || (window.WasmWeb = {});
      W.register = p => {
        const c = Object.assign({}, p.console, { formatNote: t => '-- ' + t, httpHint: undefined, buildHint: undefined,
                                                 uploadHint: undefined });
        const b = Object.assign({}, p.brand, { engineNoun: undefined, initFileName: undefined });
        W.plugin = Object.freeze(Object.assign({}, p, { console: Object.freeze(c), brand: Object.freeze(b) }));
        return W.plugin;
      };
    });
    const f = await context.newPage();
    const errs = [];
    f.on('pageerror', e => errs.push('pageerror: ' + e.message));
    await other(f);
    await f.goto('file://' + path.join(webDir, 'index.html'));
    await f.waitForFunction(() => document.getElementById('status').dataset.state === 'error', null, { timeout: 10000 });
    await f.waitForFunction(() => /URLs\.\n$/.test(document.getElementById('term').textContent), null, { timeout: 10000 });
    const r = await f.evaluate(() => ({ term: document.getElementById('term').textContent,
                                        notice: document.getElementById('notice-text').textContent,
                                        now: [WasmWeb.page.unavailable(), WasmWeb.page.unavailableDetail()],
                                        hint: WasmWeb.page.HTTP_HINT }));
    const want = { term: '-- This page must be served over HTTP.\n-- Browsers do not run workers or fetch .wasm files from file:// URLs.\n',
                   notice: 'This page must be served over HTTP.',
                   now: ['This page must be served over HTTP.',
                         'This page must be served over HTTP.\nBrowsers do not run workers or fetch .wasm files from file:// URLs.'],
                   hint: 'This page must be served over HTTP.' };
    assert(JSON.stringify(r) === JSON.stringify(want), 'file://: ' + JSON.stringify(r));
    await f.close();
    // served: an upload's note has no hint
    const g = await context.newPage();
    g.on('pageerror', e => errs.push('pageerror: ' + e.message));
    await other(g);
    await g.goto(base + 'index.html');
    await g.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
    await g.setInputFiles('#upload', { name: 'n.txt', mimeType: 'text/plain', buffer: Buffer.from('abc') });
    await g.waitForFunction(() => /n\.txt/.test(document.getElementById('term').textContent), null, { timeout: 10000 });
    const t = await g.$eval('#term', e => e.textContent);
    assert(/\n-- uploaded n\.txt \(3 bytes\)\n$/.test(t), 'upload note: ' + JSON.stringify(t.slice(-200)));
    await g.close();
    assert(!errs.length, errs.join('\n'));
  });

  if (!dual) {
    // Engines without memory64 (as Safari 26 and 27): the page must say so
    // for a wasm64 build, and still start a wasm32 build.
    await check(P + `without memory64 the ${arch} page ` +
                (arch === 'wasm64' ? 'explains what it needs' : 'still works'), async () => {
      const f = await context.newPage();
      const wasmFetched = [];
      f.on('pageerror', e => errors.push('no-memory64 pageerror: ' + e.message));
      f.on('request', r => { if (/\.wasm(\?|$)/.test(r.url())) wasmFetched.push(r.url()); });
      await lackFeature(f, 'memory64');
      await f.goto(base + 'index.html');
      if (arch === 'wasm64') {
        await f.waitForFunction(() => document.getElementById('status').dataset.state === 'error', null, { timeout: 10000 });
        assert(/64-bit WebAssembly \(memory64\)/.test(await f.textContent('#notice-text')),
               'notice: ' + await f.textContent('#notice-text'));
        assert(/WASM_ARCH=wasm32/.test(await f.textContent('#term')), 'term suggests a wasm32 build');
        assert(new RegExp('Chrome or Edge ' + (eh === 'exnref' ? 137 : 133)).test(await f.textContent('#term')),
               'browser versions: ' + await f.textContent('#term'));
        await assertLockedOut(f, 'no memory64');
        // Ctrl+Enter in the editor must not get past the disabled Compile button
        await f.click('#tab-compile');
        await f.click('#src');
        await f.keyboard.press('Control+Enter');
        await new Promise(r => setTimeout(r, 500));
        assert(await f.isDisabled('#compile'), 'compile still disabled after Ctrl+Enter');
        assert(/memory64/.test(await f.textContent('#cstatus')), 'cstatus: ' + await f.textContent('#cstatus'));
        await assertNotebookLockedOut(f, 'no memory64', /memory64.*Chrome or Edge.*WASM_ARCH=wasm32/);
        assert(!wasmFetched.length, 'fetched ' + wasmFetched.join(' '));
      } else {
        await f.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
        await f.click('#tab-notebook');
        await f.click('#nb-end-code');
        await f.keyboard.type('(+ 1 2)');
        await f.keyboard.press('Control+Enter');
        await f.waitForFunction(() => [...document.querySelectorAll('#nb-cells .nb-value')].some(e => e.textContent === '3'),
                                null, { timeout: 60000 });
      }
      await f.close();
    });

    // Engines without exnref (Chrome 133 to 136, Safari before 18.4): a
    // build with WASM_SJLJ=wasm must say so, any other must still start.
    await check(P + `without exnref the ${arch} ${eh}-EH page ` +
                (eh === 'exnref' ? 'explains what it needs' : 'still works'), async () => {
      const f = await context.newPage();
      const wasmFetched = [];
      f.on('pageerror', e => errors.push('no-exnref pageerror: ' + e.message));
      f.on('request', r => { if (/\.wasm(\?|$)/.test(r.url())) wasmFetched.push(r.url()); });
      await lackFeature(f, 'exnref');
      await f.goto(base + 'index.html');
      if (eh === 'exnref') {
        await f.waitForFunction(() => document.getElementById('status').dataset.state === 'error', null, { timeout: 10000 });
        assert(/exception handling with exnref/.test(await f.textContent('#notice-text')),
               'notice: ' + await f.textContent('#notice-text'));
        assert(/Chrome or Edge 137/.test(await f.textContent('#term')) && /WASM_SJLJ=wasm-legacy/.test(await f.textContent('#term')),
               'term: ' + await f.textContent('#term'));
        await assertLockedOut(f, 'no exnref');
        await assertNotebookLockedOut(f, 'no exnref', /exnref.*Chrome or Edge 137.*WASM_SJLJ=wasm-legacy/);
        assert(!wasmFetched.length, 'fetched ' + wasmFetched.join(' '));
      } else {
        await f.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
      }
      await f.close();
    });

    // a page with one build ignores ?arch= naming another, and says so
    await check(P + `?arch= naming another build: the ${arch} page says it has only ${arch}`, async () => {
      const o = arch === 'wasm64' ? 'wasm32' : 'wasm64';
      const f = await context.newPage();
      f.on('pageerror', e => errors.push('?arch pageerror: ' + e.message));
      await f.goto(base + 'index.html?arch=' + o);
      await f.waitForFunction(() => document.getElementById('status').dataset.state === 'ready', null, { timeout: 60000 });
      await f.waitForFunction(() => /ignoring/.test(document.getElementById('term').textContent), null, { timeout: 10000 });
      const t = await f.textContent('#term');
      assert(t.includes('; ignoring ?arch=' + o + ': this page has only the ' + arch + ' build.'), 'note: ' + t.slice(0, 300));
      assert(await f.isHidden('#arch') && await f.isHidden('#set-arch'), 'no build chip or setting');
      await f.close();
    });
  } else {
    // A page with two builds, in pages of the same context (and storage)
    // as an engine without some features would get it.  Their console
    // errors count; their warnings about legacy exception handling (the
    // wasm32 build) are only counted.
    let otherWarnings = 0;
    async function openPage(lacking, query = '', init = null) {
      const f = await context.newPage();
      const what = '[' + (lacking.length ? 'no ' + lacking.join(', no ') : 'all features') + query +
        (init ? ', ' + init.name : '') + '] ';
      const wasm = [];
      f.on('pageerror', e => errors.push(what + 'pageerror: ' + e.message));
      const onConsole = m => {
        if (m.type() === 'error') errors.push(what + 'console: ' + m.text());
        if (isLegacyEh(m)) otherWarnings++;
      };
      f.on('console', onConsole);
      f.on('worker', w => { if (typeof w.on === 'function') w.on('console', onConsole); });
      f.on('request', r => { if (/\.wasm(\?|$)/.test(r.url())) wasm.push(r.url()); });
      f.on('requestfailed', r => errors.push(what + 'request failed: ' + r.url()));
      for (const x of lacking) await lackFeature(f, x);
      if (init) await f.addInitScript(init);
      await f.goto(base + 'index.html' + query);
      return { f, wasm, what };
    }
    const fState = (f, st, timeout = 60000) =>
      f.waitForFunction(s => document.getElementById('status').dataset.state === s, st, { timeout });
    async function fEval(f, text, re) {
      const at = (await f.textContent('#term')).length;
      await f.fill('#line', text);
      await f.press('#line', 'Enter');
      await f.waitForFunction(([src, fl, n]) => new RegExp(src, fl).test(document.getElementById('term').textContent.slice(n)),
                              [re.source, re.flags, at], { timeout: 20000 });
      await fState(f, 'ready', 20000);
      return (await f.textContent('#term')).slice(at);
    }
    const MACHINE = { wasm64: '(wasm64 #t 4611686018427387903)', wasm32: '(wasm32 #f 1073741823)' };
    // the REPL of page f runs build a, which the header and the API show
    async function runs(f, a, what) {
      await fState(f, 'ready');
      await fEval(f, '(import (chicken platform) (chicken fixnum))', /#;\d+> $/);
      const out = await fEval(f, '(list (machine-type) (feature? #:64bit) most-positive-fixnum)', /\n\(.*\)\n#;\d+> $/);
      assert(out.includes('\n' + MACHINE[a] + '\n'), what + 'REPL: ' + out);
      assert(await f.evaluate(() => ChickenPage.ARCH) === a, what + 'ChickenPage.ARCH');
      assert(await f.isVisible('#arch') && await f.textContent('#arch') === a, what + 'chip: ' + await f.textContent('#arch'));
    }
    // (Firefox gives worker URLs as written, relative)
    const workerDirs = f => f.workers().map(w => new URL(w.url(), base))
      .filter(u => /(repl|compiler)-worker\.js$/.test(u.pathname)).map(u => u.searchParams.get('dir') || '');

    await check(P + `two builds: without memory64 the page runs ${other.arch}: REPL, notebook and compiler`, async () => {
      const { f, wasm, what } = await openPage(['memory64']);
      await runs(f, other.arch, what);
      assert(new RegExp('; running the ' + other.arch + ' build: this browser lacks 64-bit WebAssembly \\(memory64\\), ' +
                        'which the wasm64 build needs\\.').test(await f.textContent('#term')),
             what + 'note: ' + (await f.textContent('#term')).slice(0, 400));
      if (shots) {
        fs.mkdirSync(shots, { recursive: true });
        await f.screenshot({ path: path.join(shots, `${name}-${other.arch}-repl-desktop.png`) });
      }
      // the notebook's kernel runs the same build
      await f.click('#tab-notebook');
      await f.click('#nb-end-code');
      await f.keyboard.type('(import (chicken platform) (chicken fixnum)) (list (machine-type) most-positive-fixnum)');
      await f.keyboard.press('Control+Enter');
      const want = MACHINE[other.arch].replace(/ #[tf]/, '');
      await f.waitForFunction(w => [...document.querySelectorAll('#nb-cells .nb-value')].some(e => e.textContent === w),
                              want, { timeout: 60000 });
      assert(new RegExp('^CHICKEN .* · ' + other.arch + '$').test(await f.textContent('#nb-info')),
             what + 'nb-info: ' + await f.textContent('#nb-info'));
      if (shots) await f.screenshot({ path: path.join(shots, `${name}-${other.arch}-notebook-desktop.png`) });
      // and so does the compiler
      await f.click('#tab-compile');
      await f.fill('#src', '(print 1)');
      await f.click('#compile');
      await f.waitForFunction(() => /ok|fail/.test(document.getElementById('cstatus').className), null, { timeout: 60000 });
      assert(/ok/.test(await f.getAttribute('#cstatus', 'class')) && /C_toplevel/.test(await f.textContent('#cout')),
             what + 'compile: ' + await f.textContent('#cstatus'));
      if (shots) await f.screenshot({ path: path.join(shots, `${name}-${other.arch}-compile-desktop.png`) });
      assert(wasm.some(u => /chicken-repl\.wasm/.test(u)) && wasm.some(u => /chicken-compiler\.wasm/.test(u)) &&
             fromDir(wasm, other.arch) && wasm.every(u => /\?v=/.test(u)), what + 'wasm fetched: ' + wasm.join(' '));
      const dirs = workerDirs(f);
      assert(dirs.length === 3 && dirs.every(d => d === dirOf(other.arch)), what + 'worker dirs: ' + JSON.stringify(dirs));
      if (shots) {
        await f.click('#tab-repl');
        await f.click('#settings-btn');
        await f.screenshot({ path: path.join(shots, `${name}-${other.arch}-settings-desktop.png`) });
        await f.keyboard.press('Escape');
        for (const width of [360, 320]) {
          await f.setViewportSize({ width, height: 740 });
          await f.screenshot({ path: path.join(shots, `${name}-${other.arch}-repl-${width}.png`) });
        }
      }
      await f.setViewportSize({ width: 320, height: 740 });
      const o = await f.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth,
                                       document.querySelector('.top').scrollWidth, document.querySelector('.top').clientWidth]);
      assert(o[0] <= o[1] && o[2] <= o[3], what + 'no horizontal scroll at 320 px: ' + o);
      await f.close();
    });

    await check(P + `two builds: without exnref the page runs ${other.arch}`, async () => {
      const { f, what } = await openPage(['exnref']);
      await runs(f, other.arch, what);
      assert(/running the .* build: this browser lacks WebAssembly exception handling with exnref/.test(await f.textContent('#term')),
             what + 'note: ' + (await f.textContent('#term')).slice(0, 400));
      await f.close();
    });

    // no exception handling at all: neither build runs
    await check(P + 'two builds: without exnref and legacy exception handling the page explains it', async () => {
      const { f, wasm, what } = await openPage(['exnref', 'legacy']);
      await fState(f, 'error', 10000);
      const notice = await f.textContent('#notice-text');
      assert(/^this browser runs no build of this page: wasm64 needs WebAssembly exception handling with exnref; wasm32 needs WebAssembly exception handling \(the legacy instructions\)\.$/
             .test(notice), what + 'notice: ' + notice);
      assert(/Use Chrome or Edge 95, Firefox 100, Safari 15\.4 or later\./.test(await f.textContent('#term')),
             what + 'term: ' + await f.textContent('#term'));
      assert(await f.isHidden('#arch'), what + 'no build chip');
      await assertLockedOut(f, 'no EH');
      await assertNotebookLockedOut(f, 'no EH', /runs no build of this page.*Chrome or Edge 95/);
      assert(!wasm.length, what + 'fetched ' + wasm.join(' '));
      await f.close();
    });

    await check(P + `two builds: ?arch= picks ${other.arch} or ${arch}, or says why it cannot`, async () => {
      let { f, wasm, what } = await openPage([], '?arch=' + other.arch);
      await runs(f, other.arch, what);
      assert((await f.textContent('#term')).includes('; running the ' + other.arch + ' build, as ?arch=' + other.arch + ' asks.'),
             what + 'note: ' + (await f.textContent('#term')).slice(0, 300));
      assert(fromDir(wasm, other.arch), what + 'wasm fetched: ' + wasm.join(' '));
      await f.close();
      ({ f, what } = await openPage([], '?arch=' + arch));
      await runs(f, arch, what);
      await f.close();
      // a build this browser cannot run: the note, and the other build
      ({ f, what } = await openPage(['memory64'], '?arch=wasm64'));
      await runs(f, 'wasm32', what);
      const t = await f.textContent('#term');
      assert(t.includes('; ignoring ?arch=wasm64: this browser lacks 64-bit WebAssembly (memory64), which the wasm64 build needs.\n' +
                        '; running the wasm32 build instead.'), what + 'note: ' + t.slice(0, 400));
      await f.close();
      // not a build of the page
      ({ f, what } = await openPage([], '?arch=wasm16'));
      await runs(f, arch, what);
      assert((await f.textContent('#term')).includes('; ignoring ?arch=wasm16: this page has the ' +
                                                    builds.map(b => b.arch).join(' and ') + ' builds.'),
             what + 'note: ' + (await f.textContent('#term')).slice(0, 300));
      await f.close();
    });

    // the Settings choice persists, ?arch= overrides it, Automatic again
    await check(P + 'two builds: the Settings choose the build; ?arch= overrides them', async () => {
      let { f, what } = await openPage([]);
      await runs(f, arch, what);
      await f.click('#settings-btn');
      assert(await f.isVisible('#set-arch') && await f.isChecked('#set-arch-auto'), what + 'Automatic checked');
      assert(/Automatic runs wasm64 where the browser supports it, else wasm32/.test(await f.textContent('#set-arch-help')),
             what + 'help: ' + await f.textContent('#set-arch-help'));
      await f.check(`input[name="arch"][value="${other.arch}"]`);
      await Promise.all([f.waitForEvent('load'), f.click('#settings button[value="save"]')]);
      await runs(f, other.arch, what + 'after Save: ');
      assert(await f.evaluate(() => localStorage.getItem('chicken-repl.arch')) === other.arch, what + 'stored');
      assert((await f.textContent('#term')).includes('; running the ' + other.arch + ' build, as the build chosen in the Settings asks.'),
             what + 'note: ' + (await f.textContent('#term')).slice(0, 300));
      await f.close();
      // ?arch= wins over the Settings; ?arch=auto chooses as without them
      ({ f, what } = await openPage([], '?arch=' + arch));
      await runs(f, arch, what);
      await f.close();
      // a save that does not change the build running keeps the page
      async function saveKeeps(f, what) {
        await f.evaluate(() => { window.__same = 1; });
        await f.click('#settings button[value="save"]');
        await f.waitForTimeout(500);
        await fState(f, 'ready');
        assert(await f.evaluate(() => window.__same) === 1, what + 'reloaded');
      }
      ({ f, what } = await openPage([], '?arch=auto'));
      await runs(f, arch, what);
      // saving Automatic, which runs the same build, keeps the page and its ?arch=
      await f.click('#settings-btn');
      assert(await f.isChecked(`input[name="arch"][value="${other.arch}"]`), what + 'the stored choice checked');
      await f.check('#set-arch-auto');
      await saveKeeps(f, what + 'Automatic: ');
      assert(/\?arch=auto$/.test(f.url()), what + 'url ' + f.url());
      await runs(f, arch, what + 'after Save: ');
      assert(await f.evaluate(() => localStorage.getItem('chicken-repl.arch')) === 'auto', what + 'stored auto');
      await f.close();
      // with ?arch= naming the other build, saving other settings keeps
      // the page: its ?arch=, its build, the uploads and the Compile source
      ({ f, what } = await openPage([], '?arch=' + other.arch));
      await runs(f, other.arch, what);
      await f.setInputFiles('#upload', { name: 'kept.scm', mimeType: 'text/plain', buffer: Buffer.from('(define kept 7)\n') });
      await f.waitForFunction(() => /uploaded kept\.scm/.test(document.getElementById('term').textContent), null, { timeout: 10000 });
      await f.click('#tab-compile');
      await f.fill('#src', '(define (my-work) 42)');
      await f.click('#tab-repl');
      await f.click('#settings-btn');
      assert(await f.isChecked('#set-arch-auto'), what + 'Automatic checked');
      await saveKeeps(f, what + 'other settings: ');
      assert(new RegExp('\\?arch=' + other.arch + '$').test(f.url()), what + 'url ' + f.url());
      await runs(f, other.arch, what + 'after Save: ');
      assert(await f.inputValue('#src') === '(define (my-work) 42)', what + 'src ' + await f.inputValue('#src'));
      await fEval(f, ',l kept.scm', /#;\d+> $/);
      assert((await fEval(f, 'kept', /\n\d+\n#;\d+> $/)).includes('\n7\n'), what + 'upload resent');
      // choosing the build running there keeps the page too; another one
      // loads it again, without ?arch=
      await f.click('#settings-btn');
      await f.check(`input[name="arch"][value="${other.arch}"]`);
      await saveKeeps(f, what + 'the same build: ');
      await f.click('#settings-btn');
      await f.check(`input[name="arch"][value="${arch}"]`);
      await Promise.all([f.waitForEvent('load'), f.click('#settings button[value="save"]')]);
      assert(!/arch=/.test(f.url()), what + 'url ' + f.url());
      await runs(f, arch, what + 'after choosing ' + arch + ': ');
      assert(await f.evaluate(() => localStorage.getItem('chicken-repl.arch')) === arch, what + 'stored ' + arch);
      // and back to Automatic (the same build): no reload
      await f.click('#settings-btn');
      await f.check('#set-arch-auto');
      await saveKeeps(f, what + 'Automatic again: ');
      assert(await f.evaluate(() => localStorage.getItem('chicken-repl.arch')) === 'auto', what + 'stored auto');
      await f.close();
    });

    // a build the browser is known not to run cannot be chosen; one it
    // turns out not to run (the legacy probe waits for the choice) is
    // refused with a note, keeping the page
    await check(P + 'two builds: the Settings offer only the builds this browser runs', async () => {
      let { f, what } = await openPage(['memory64']);
      await runs(f, 'wasm32', what);
      await f.click('#settings-btn');
      assert(await f.isDisabled('input[name="arch"][value="wasm64"]') &&
             await f.isEnabled('input[name="arch"][value="wasm32"]'), what + 'wasm64 disabled');
      assert((await f.textContent('#set-arch-help')).endsWith(
        ' This browser cannot run wasm64: it lacks 64-bit WebAssembly (memory64).'),
             what + 'help: ' + await f.textContent('#set-arch-help'));
      await f.keyboard.press('Escape');
      await f.close();
      ({ f, what } = await openPage(['legacy']));
      await runs(f, 'wasm64', what);
      await f.click('#settings-btn');
      assert(await f.isEnabled('input[name="arch"][value="wasm32"]'), what + 'wasm32 offered before its probe');
      await f.check('input[name="arch"][value="wasm32"]');
      await f.evaluate(() => { window.__same = 1; });
      await f.click('#settings button[value="save"]');
      await f.waitForFunction(() => /; restarting…/.test(document.getElementById('term').textContent), null, { timeout: 10000 });
      await runs(f, 'wasm64', what + 'after Save: ');
      assert(await f.evaluate(() => window.__same) === 1, what + 'reloaded');
      const t = await f.textContent('#term');
      assert(t.includes('; ignoring the build chosen in the Settings: this browser lacks WebAssembly exception handling ' +
                        '(the legacy instructions), which the wasm32 build needs.\n; restarting…\n'),
             what + 'note: ' + JSON.stringify(t.slice(-600)));
      await f.click('#settings-btn');
      assert(await f.isDisabled('input[name="arch"][value="wasm32"]') &&
             await f.isChecked('input[name="arch"][value="wasm32"]'), what + 'wasm32 disabled after its probe, still chosen');
      await f.check('#set-arch-auto');
      await f.click('#settings button[value="save"]');
      // (the dialog's close event comes after the click)
      await f.waitForFunction(() => localStorage.getItem('chicken-repl.arch') === 'auto', null, { timeout: 10000 });
      await runs(f, 'wasm64', what + 'after Automatic: ');
      assert(await f.evaluate(() => window.__same) === 1, what + 'reloaded after Automatic');
      await f.close();
    });

    // without storage the build chosen in the Settings goes in ?arch=
    await check(P + 'two builds: without storage the Settings choose the build through ?arch=', async () => {
      const noStorage = () => {
        Object.defineProperty(window, 'localStorage', {
          configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
      };
      const { f, what } = await openPage([], '', noStorage);
      await runs(f, arch, what);
      await f.click('#settings-btn');
      assert(/reloads the page with \?arch=, as this browser keeps no settings\./.test(await f.textContent('#set-arch-help')),
             what + 'help: ' + await f.textContent('#set-arch-help'));
      await f.check(`input[name="arch"][value="${other.arch}"]`);
      await Promise.all([f.waitForEvent('load'), f.click('#settings button[value="save"]')]);
      assert(new RegExp('\\?arch=' + other.arch + '$').test(f.url()), what + 'url ' + f.url());
      await runs(f, other.arch, what + 'after Save: ');
      await f.click('#settings-btn');
      assert(await f.isChecked(`input[name="arch"][value="${other.arch}"]`), what + 'the choice checked');
      await f.check('#set-arch-auto');
      await Promise.all([f.waitForEvent('load'), f.click('#settings button[value="save"]')]);
      assert(/\?arch=auto$/.test(f.url()), what + 'url ' + f.url());
      await runs(f, arch, what + 'after Automatic: ');
      await f.close();
    });

    await check(P + `two builds: legacy exception handling warnings of the ${other.arch} pages counted`, async () => {
      console.log('  # ' + otherWarnings + ' legacy exception handling warnings on the ' + other.arch + ' pages');
    });
  }

  await packageChecks(browser, name);

  await check(P + 'zero console errors', async () => {
    assert(!errors.length, errors.join('\n'));
  });

  // Firefox deprecates the legacy "try" instruction: a build with exnref
  // must not use it in any of its modules.
  await check(P + (eh === 'exnref' ? 'no legacy exception handling warnings'
                   : 'legacy exception handling warnings counted'), async () => {
    if (eh === 'exnref') assert(!legacyEh.length, legacyEh.length + ' warnings: ' + legacyEh[0]);
    else console.log('  # ' + legacyEh.length + ' legacy exception handling warnings (WASM_SJLJ=' +
                     (eh === 'legacy' ? 'wasm-legacy' : 'emscripten') + ')');
  });

  await browser.close();
}

// ---- packages of compiled extensions (packages.js), in contexts of
// their own (their storage, with the list of packages, is theirs)

async function packageChecks(browser, name) {
  const P = name + ': packages: ';
  if (!testPackage) {
    passes++;
    console.log('ok - ' + P + 'skipped # SKIP no test package in ' + packageDir +
                ' (make wasm-check builds it; or set PACKAGE_DIR)');
    return;
  }
  const own = [];                       // the errors of these pages
  const REPORT = '(10 18 42 42 2 1)';   // (import wasm-egg-b) (egg-b-report)
  const pkgUrl = base + 'packages/wasm-test-eggs/manifest.json';
  const contexts = [];
  async function open(url, opts = {}) {
    const ctx = opts.context || await browser.newContext({ viewport: { width: 1280, height: 800 } });
    if (!opts.context) contexts.push(ctx);
    const f = await ctx.newPage();
    const what = '[packages ' + url + '] ';
    const onConsole = m => { if (m.type() === 'error') own.push(what + 'console: ' + m.text()); };
    if (!opts.quiet) {
      f.on('pageerror', e => own.push(what + 'pageerror: ' + e.message));
      f.on('console', onConsole);
      f.on('worker', w => { if (typeof w.on === 'function') w.on('console', onConsole); });
    }
    if (opts.dialog) f.on('dialog', opts.dialog);
    await f.goto(base + url);
    if (!opts.noWait) await fState(f, 'ready');
    return f;
  }
  const fState = (f, st, timeout = 60000) =>
    f.waitForFunction(s => document.getElementById('status').dataset.state === s, st, { timeout });
  async function fEval(f, text, re) {
    const at = (await f.textContent('#term')).length;
    await f.fill('#line', text);
    await f.press('#line', 'Enter');
    await f.waitForFunction(([src, fl, n]) => new RegExp(src, fl).test(document.getElementById('term').textContent.slice(n)),
                            [re.source, re.flags, at], { timeout: 30000 });
    await fState(f, 'ready', 30000);
    return (await f.textContent('#term')).slice(at);
  }
  const imports = async (f, what) => {
    const out = await fEval(f, '(import wasm-egg-b) (egg-b-report)', /#;\d+> $/);
    assert(out.includes(REPORT), what + ': ' + out);
  };
  const pkgList = f => f.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('chicken-repl.packages')); } catch (e) { return null; }
  });
  async function dialogOpen(f) {
    if (!await f.evaluate(() => document.getElementById('packages').open)) await f.evaluate(() => ChickenPage.openPackages());
    await f.waitForSelector('#packages[open]');
  }
  async function loadInDialog(f, url) {
    await dialogOpen(f);
    await f.fill('#packages-url', url);
    await f.press('#packages-url', 'Enter');
  }
  // the row of the package NAME, once its status is no longer busy
  async function settled(f, name, timeout = 60000) {
    await f.waitForFunction(n => [...document.querySelectorAll('#packages-list li')].some(li =>
      li.querySelector('.saves-name').textContent === n &&
      !/^(busy)$/.test(li.querySelector('.pkg-status').dataset.state)), name, { timeout });
    return f.evaluate(n => {
      const li = [...document.querySelectorAll('#packages-list li')].find(l => l.querySelector('.saves-name').textContent === n);
      return { state: li.querySelector('.pkg-status').dataset.state, status: li.querySelector('.pkg-status').textContent,
               text: li.textContent };
    }, name);
  }
  async function closeDialog(f) {
    await f.keyboard.press('Escape');
    await f.waitForFunction(() => !document.getElementById('packages').open);
  }
  // the files of /packages/repo as csi sees them
  const repoFiles = async f => {
    await fEval(f, '(import (chicken file))', /#;\d+> $/);
    return fEval(f, '(directory "/packages/repo")', /\n.*\n#;\d+> $/);
  };
  // notebook: run src in a new cell at the end; its values
  async function nbRun(f, src) {
    await f.click('#nb-end-code');
    const li = f.locator('#nb-cells > li').last();
    await li.locator('.nb-src').fill(src);
    await li.locator('.nb-src').press('Control+Enter');
    await f.waitForFunction(() => {
      const l = [...document.querySelectorAll('#nb-cells > li')].pop();
      return /^(ok|error|interrupted|cancelled)$/.test(l.dataset.status);
    }, null, { timeout: 30000 });
    return li.locator('.nb-out').textContent();
  }
  const nbReady = f => f.waitForFunction(() => document.getElementById('nb-status').dataset.state === 'ready', null,
                                          { timeout: 60000 });

  let f = null;
  await check(P + 'load the same-origin test package from Settings → Packages…; csi and the running notebook kernel import it', async () => {
    f = await open('index.html');
    // the kernel runs before the package comes
    await f.click('#tab-notebook');
    await nbReady(f);
    await f.click('#tab-repl');
    await fState(f, 'ready');
    const before = (await f.textContent('#term')).length;
    await f.click('#settings-btn');
    await f.click('#set-packages');
    await f.waitForSelector('#packages[open]');
    assert(await f.evaluate(() => document.activeElement.id) === 'packages-url', 'the focus in the URL field');
    assert((await f.textContent('#packages-build')).includes(arch + ' (' + eh + '), ABI ' + abi),
           'the build: ' + await f.textContent('#packages-build'));
    await f.keyboard.type('packages/wasm-test-eggs/');
    await f.keyboard.press('Enter');
    const r = await settled(f, 'wasm-test-eggs');
    assert(r.state === 'loaded', 'loaded: ' + r.text);
    assert(/0\.3/.test(r.text) && /2 eggs/.test(r.text) && r.text.includes(pkgUrl), 'row: ' + r.text);
    assert(/^Loaded wasm-test-eggs 0\.3/.test(await f.textContent('#packages-status')), 'status: ' + await f.textContent('#packages-status'));
    const kept = await pkgList(f);
    assert(kept && kept.length === 1 && kept[0].url === pkgUrl && kept[0].enabled === true, 'kept: ' + JSON.stringify(kept));
    await closeDialog(f);
    await f.keyboard.press('Escape');     // the Settings, unsaved
    await f.waitForFunction(() => !document.getElementById('settings').open);
    await f.waitForFunction(n => /; package wasm-test-eggs 0\.3 loaded \(eggs: wasm-egg-a, wasm-egg-b\)/
                            .test(document.getElementById('term').textContent.slice(n)), before);
    await imports(f, 'REPL, no restart');
    await f.click('#tab-notebook');
    const out = await nbRun(f, '(import wasm-egg-b) (egg-b-report)');
    assert(out.includes(REPORT), 'notebook, no restart: ' + out);
    await f.click('#tab-repl');
  });
  if (!f) return;

  await check(P + 'it survives Restart and a kernel restart', async () => {
    await f.click('#restart');
    await fState(f, 'ready');
    await imports(f, 'after Restart');
    await f.click('#tab-notebook');
    await f.click('#nb-restart');
    await nbReady(f);
    const out = await nbRun(f, '(import wasm-egg-b) (egg-b-report)');
    assert(out.includes(REPORT), 'after the kernel restart: ' + out);
    await f.click('#tab-repl');
  });

  await check(P + 'a console save and the notebook record it', async () => {
    const d = await f.evaluate(async () => (await ChickenPage.savesProvider('console').capture(2, {})).data.packages);
    assert(JSON.stringify(d) === JSON.stringify([pkgUrl]), 'console: ' + JSON.stringify(d));
    await f.waitForFunction(u => {
      try { return JSON.parse(localStorage.getItem('chicken-repl.notebook')).meta.packages.includes(u); } catch (e) { return false; }
    }, pkgUrl, { timeout: 5000 });
  });

  await check(P + 'kept across a reload, loaded before csi starts', async () => {
    const n = requests.length;
    await f.reload();
    await fState(f, 'ready');
    assert(/; package wasm-test-eggs 0\.3 loaded \(see Settings/.test(await f.textContent('#term')), 'note: ' + await f.textContent('#term'));
    const got = requests.slice(n).filter(r => r.startsWith('/packages/'));
    assert(got.length === 2 && got[1].includes(arch + '-' + eh + '-'), 'fetched: ' + got.join(' '));
    await imports(f, 'after the reload');
  });

  await check(P + 'another version of it replaces it at the next Restart', async () => {
    await loadInDialog(f, 'packages/v2/');
    const one = st => f.waitForFunction(st => {
      const l = document.querySelectorAll('#packages-list li');
      return l.length === 1 && l[0].querySelector('.pkg-status').textContent === st;
    }, st, { timeout: 30000 });
    await one('loaded — restart to apply');
    assert(/0\.4/.test(await f.textContent('#packages-list li .saves-badge')), 'version');
    assert(/^Loaded wasm-test-eggs 0\.4; restart to use it instead of version 0\.3\./.test(await f.textContent('#packages-status')),
           'status: ' + await f.textContent('#packages-status'));
    const kept = await pkgList(f);
    assert(kept.length === 1 && /\/packages\/v2\/manifest\.json$/.test(kept[0].url), 'kept: ' + JSON.stringify(kept));
    await closeDialog(f);
    await f.waitForFunction(() => /; package wasm-test-eggs 0\.4 loaded: Restart to use it instead of the one this csi has/
                            .test(document.getElementById('term').textContent));
    await f.click('#restart');
    await fState(f, 'ready');
    await dialogOpen(f);
    await one('loaded');
    await closeDialog(f);
    await imports(f, 'version 0.4');
  });

  await check(P + 'Remove: restart to apply; gone after Restart', async () => {
    await dialogOpen(f);
    await f.click('#packages-list li button:has-text("Remove")');
    assert(/^Removed wasm-test-eggs; restart to unload it\./.test(await f.textContent('#packages-status')), 'status: ' +
           await f.textContent('#packages-status'));
    assert(await f.evaluate(() => document.activeElement.id) === 'packages-url', 'the focus in the URL field');
    assert(JSON.stringify(await pkgList(f)) === '[]', 'kept: ' + JSON.stringify(await pkgList(f)));
    await closeDialog(f);
    await f.waitForFunction(() => /; package wasm-test-eggs removed: Restart to unload it/.test(document.getElementById('term').textContent));
    await f.click('#restart');
    await fState(f, 'ready');
    const out = await fEval(f, '(import wasm-egg-b)', /#;\d+> $/);
    assert(/Error/.test(out), 'import after Restart: ' + out);
  });
  await f.close();

  // the refusals, in a page without packages: nothing reaches csi
  const g = await open('index.html');
  async function refused(dir, re, what) {
    const n = requests.length;
    await loadInDialog(g, 'packages/' + dir + '/');
    const r = await settled(g, 'wasm-test-eggs');
    assert(r.state === 'failed' && re.test(r.status), what + ': ' + r.status);
    await closeDialog(g);
    assert(await g.evaluate(() => ChickenPage.packages.files().length) === 0, what + ': files kept');
    assert(!(await pkgList(g) || []).length, what + ': kept in the list: ' + JSON.stringify(await pkgList(g)));
    const out = await repoFiles(g);
    assert(/\n\(\)\n/.test(out), what + ': /packages/repo: ' + out);
    await dialogOpen(g);
    await g.click('#packages-list li button:has-text("Remove")');
    await closeDialog(g);
    return requests.slice(n).filter(r => r.startsWith('/packages/'));
  }
  await check(P + 'a package without a build for this page’s ABI is refused, saying which it needs', async () => {
    const got = await refused('bad-abi', new RegExp('^not built for this page \\(needs ' + arch + '/' + eh + '/' + abi + '\\); it has '),
                              'bad-abi');
    assert(got.length === 1 && /manifest\.json/.test(got[0]), 'only the manifest fetched: ' + got.join(' '));
  });
  await check(P + 'a file with a bad SHA-256 refuses the whole package', async () => {
    await refused('bad-sha', /^failed: repo\/wasm-egg-a\.so: bad SHA-256/, 'bad-sha');
  });
  await check(P + 'a damaged .bundle.gz is refused, saying so', async () => {
    await refused('bad-gz', /^failed: its bundle is not valid gzip: (?!Failed to fetch|The operation was aborted)\S/, 'bad-gz');
  });
  await check(P + 'a .bundle.gz that unpacks to more than its manifest says is refused', async () => {
    await refused('big-gz', /^failed: its bundle unpacks to more than its manifest says$/, 'big-gz');
  });
  await check(P + 'a package with a file where another has its directory is refused', async () => {
    await refused('clash', new RegExp('^failed: its manifest is damaged \\(' + testPackage.clashPath.replace(/[.]/g, '\\.') +
                                      ' is a file, and the directory of '), 'clash');
  });
  await check(P + 'a side module with an unresolved import is refused before any file is written', async () => {
    await refused('unresolved', new RegExp('^failed: csi of this page cannot load its modules: repo/wasm-egg-a\\.so: unresolved: env\\.' +
                                           testPackage.renamed + '$'), 'unresolved');
  });

  await check(P + 'another origin is refused by the page’s Content-Security-Policy, unless WASM_WEB_PACKAGE_ORIGINS allows it', async () => {
    const url = otherBase + 'packages/wasm-test-eggs/';
    const n = otherRequests.length;
    await loadInDialog(g, url);
    const r = await settled(g, 'wasm-test-eggs');
    assert(r.state === 'failed' && r.status.includes('can load packages only from ' + base.replace(/\/$/, '') + ', not from ' +
                                                     otherBase.replace(/\/$/, '')) &&
           r.status.includes('allow ' + otherBase.replace(/\/$/, '') + ' (WASM_WEB_PACKAGE_ORIGINS'), 'status: ' + r.status);
    await g.click('#packages-list li button:has-text("Remove")');
    await closeDialog(g);
    // the browser itself blocks it (in a page whose errors do not count:
    // the browser reports the violation)
    const q = await open('index.html', { quiet: true, noWait: true });
    const res = await q.evaluate(u => fetch(u).then(() => 'fetched', () => 'blocked'), url + 'manifest.json');
    assert(res === 'blocked', 'a fetch: ' + res);
    await q.close();
    assert(otherRequests.length === n, 'the other origin got ' + otherRequests.slice(n).join(' '));
    // allowed
    const h = await open('index-origins.html');
    await loadInDialog(h, url);
    const r2 = await settled(h, 'wasm-test-eggs');
    assert(r2.state === 'loaded', 'allowed: ' + r2.status);
    await closeDialog(h);
    await imports(h, 'from the other origin');
    await h.close();
  });

  await check(P + 'a kept package that fails at the start does not keep csi from starting; a note says why', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    contexts.push(ctx);
    await ctx.addInitScript(u => {
      if (!localStorage.getItem('chicken-repl.packages'))
        localStorage.setItem('chicken-repl.packages', JSON.stringify([{ url: u, enabled: true }]));
    }, base + 'packages/bad-sha/manifest.json');
    const a = await open('index.html', { context: ctx });
    await a.waitForFunction(() => /; package wasm-test-eggs not loaded: repo\/wasm-egg-a\.so: bad SHA-256/
                            .test(document.getElementById('term').textContent));
    assert(/^\(\)$/m.test(await repoFiles(a)), 'nothing in /packages/repo');
    // kept (it may load another time), and listed as failed
    await dialogOpen(a);
    const r = await settled(a, 'wasm-test-eggs');
    assert(r.state === 'failed', 'listed: ' + r.status);
    await closeDialog(a);
    await a.close();
  });

  await check(P + '?pkg= loads a package, after a confirm() for another site’s', async () => {
    const n = requests.length;
    let asked = 0;
    const a = await open('index.html?pkg=packages/wasm-test-eggs/', { dialog: d => { asked++; d.dismiss(); } });
    await imports(a, '?pkg= same origin');
    assert(!asked, 'no confirm() for the page’s own origin');
    assert((await pkgList(a))[0].url === pkgUrl, 'kept');
    assert(requests.slice(n).some(r => r.startsWith('/packages/wasm-test-eggs/manifest.json')), 'fetched');
    await a.close();
    const url = otherBase + 'packages/wasm-test-eggs/';
    const m = otherRequests.length;
    const msgs = [];
    const b = await open('index-origins.html?pkg=' + encodeURIComponent(url),
                         { dialog: d => { msgs.push(d.type() + ' ' + d.message()); d.dismiss(); } });
    assert(msgs.length === 1 && msgs[0].startsWith('confirm Load a package from ' + otherBase.replace(/\/$/, '') + '?\n') &&
           msgs[0].includes(url + 'manifest.json'), 'asked: ' + msgs);
    assert(otherRequests.length === m, 'refused, nothing fetched: ' + otherRequests.slice(m));
    assert(JSON.stringify(await pkgList(b)) === '[]' || (await pkgList(b)) === null, 'not kept: ' + JSON.stringify(await pkgList(b)));
    b.removeAllListeners('dialog');
    b.on('dialog', d => { msgs.push(d.type()); d.accept(); });
    await b.reload();
    await fState(b, 'ready');
    assert(msgs.length === 2, 'asked again: ' + msgs);
    await imports(b, '?pkg= another origin, accepted');
    // kept: no question at the next start
    await b.reload();
    await fState(b, 'ready');
    assert(msgs.length === 2, 'not asked a third time: ' + msgs);
    await b.close();
    // a site the page may not fetch from: refused at once, without asking
    let asked2 = 0;
    const c = await open('index.html?pkg=' + encodeURIComponent(url), { dialog: d => { asked2++; d.dismiss(); } });
    await dialogOpen(c);
    const r = await settled(c, 'wasm-test-eggs');
    assert(!asked2 && r.state === 'failed' && /can load packages only from/.test(r.status), 'asked ' + asked2 + ': ' + r.status);
    assert(!(await pkgList(c) || []).length, 'not kept: ' + JSON.stringify(await pkgList(c)));
    await closeDialog(c);
    await c.close();
  });

  await check(P + 'a URL with a bare "%" neither stops the page nor is kept', async () => {
    // (quiet: the 404 of the fetch is a console error; page errors are counted here)
    const errs = [];
    const watch = f => f.on('pageerror', e => errs.push(e.message));
    const a = await open('index.html?pkg=packages/a%25/', { quiet: true, noWait: true });
    watch(a);
    await fState(a, 'ready');
    await dialogOpen(a);
    const r = await settled(a, 'a%');
    assert(r.state === 'failed' && /HTTP 404 for /.test(r.status), 'row: ' + r.status);
    assert(!(await pkgList(a) || []).length, 'not kept: ' + JSON.stringify(await pkgList(a)));
    await closeDialog(a);
    await a.close();
    // one kept by another version of the page
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    contexts.push(ctx);
    await ctx.addInitScript(u => {
      if (!sessionStorage.getItem('pct')) {
        sessionStorage.setItem('pct', '1');
        localStorage.setItem('chicken-repl.packages', JSON.stringify([{ url: u, enabled: true }]));
      }
    }, base + 'packages/b%/manifest.json');
    const b = await open('index.html', { context: ctx, quiet: true, noWait: true });
    watch(b);
    await fState(b, 'ready');
    assert(await b.evaluate(() => typeof ChickenPage.openPackages) === 'function', 'ChickenPage');
    await b.click('#tab-notebook');
    await nbReady(b);
    await b.close();
    assert(!errs.length, 'page errors: ' + errs.join('\n'));
  });

  await check(P + 'a package that never comes keeps neither csi nor the kernel from starting; Remove stops it', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    contexts.push(ctx);
    await ctx.addInitScript(u => {
      if (!localStorage.getItem('chicken-repl.packages'))
        localStorage.setItem('chicken-repl.packages', JSON.stringify([{ url: u, enabled: true }]));
    }, base + 'packages/hang/manifest.json');
    const n = hung.length;
    const t0 = Date.now();
    const a = await open('index.html', { context: ctx, quiet: true, noWait: true });
    await fState(a, 'ready', 30000);
    const t = Date.now() - t0;
    assert(hung.length > n, 'its bundle asked for');
    await a.waitForFunction(() => /; package wasm-test-eggs is still loading: csi gets it when it is ready/
                            .test(document.getElementById('term').textContent), null, { timeout: 5000 });
    await a.click('#tab-notebook');
    await nbReady(a);
    await dialogOpen(a);
    const r = await settled(a, 'wasm-test-eggs', 1).catch(() => null);
    assert(!r, 'still loading: ' + JSON.stringify(r));
    await a.click('#packages-list li button:has-text("Remove")');
    await a.waitForFunction(() => !ChickenPage.packages.busy(), null, { timeout: 5000 });
    for (let i = 0; i < 50 && !hung.slice(n).every(x => x.gone); i++) await new Promise(r => setTimeout(r, 100));
    assert(hung.slice(n).every(x => x.gone), 'the request stopped');
    await closeDialog(a);
    await a.close();
    console.log('  # csi ready ' + t + ' ms after the start, with a package that never comes');
  });

  await check(P + 'Remove, then another version: it waits for the restart of csi and of the kernel, as a replacement does', async () => {
    const a = await open('index.html', { dialog: d => d.accept() });
    await a.click('#tab-notebook');
    await nbReady(a);
    await a.click('#tab-repl');
    await loadInDialog(a, 'packages/wasm-test-eggs/');
    assert((await settled(a, 'wasm-test-eggs')).state === 'loaded', 'v1');
    await closeDialog(a);
    await imports(a, 'v1');
    await dialogOpen(a);
    await a.click('#packages-list li button:has-text("Remove")');
    await loadInDialog(a, 'packages/v2/');
    await a.waitForFunction(() => /0\.4/.test(document.querySelector('#packages-list li .saves-badge')?.textContent || ''));
    const r = await settled(a, 'wasm-test-eggs');
    assert(r.status === 'loaded — restart to apply', 'v2: ' + r.status);
    await a.waitForFunction(() => /; package wasm-test-eggs 0\.4 loaded: Restart to use it instead of the one this csi has/
                            .test(document.getElementById('term').textContent));
    await closeDialog(a);
    // the kernel restarted: csi still has the other version
    await a.click('#tab-notebook');
    await a.click('#nb-restart');
    await nbReady(a);
    await dialogOpen(a);
    assert((await settled(a, 'wasm-test-eggs')).status === 'loaded — restart to apply', 'after the kernel restart');
    await closeDialog(a);
    await a.click('#tab-repl');
    await a.click('#restart');
    await fState(a, 'ready');
    await dialogOpen(a);
    assert((await settled(a, 'wasm-test-eggs')).status === 'loaded', 'after Restart');
    await closeDialog(a);
    await imports(a, 'v2 after Restart');
    await a.close();
  });

  await check(P + 'two tabs keep the packages each loaded', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    contexts.push(ctx);
    const a = await open('index.html', { context: ctx });
    const b = await open('index.html', { context: ctx });
    await loadInDialog(a, 'packages/wasm-test-eggs/');
    assert((await settled(a, 'wasm-test-eggs')).state === 'loaded', 'a');
    await loadInDialog(b, 'packages/copy/');
    assert((await settled(b, 'wasm-test-copy')).state === 'loaded', 'b');
    const l = (await pkgList(b)).map(x => x.url).sort();
    assert(JSON.stringify(l) === JSON.stringify([base + 'packages/copy/manifest.json', pkgUrl]), 'kept: ' + l);
    await a.close();
    await b.close();
  });

  if (dual) await check(P + `?arch=${other.arch}: the package's ${other.arch} build`, async () => {
    const n = requests.length;
    const a = await open('index.html?arch=' + other.arch + '&pkg=packages/wasm-test-eggs/');
    await imports(a, other.arch);
    const got = requests.slice(n).filter(r => /\.bundle/.test(r));
    assert(got.length === 1 && got[0].includes('-' + other.arch + '-' + other.eh + '-'), 'bundle: ' + got);
    await a.close();
  });

  await check(P + 'a saved session or notebook with a package not loaded here offers it, without fetching it', async () => {
    // a console session saved where it was loaded, opened in g
    const n = requests.length;
    await g.evaluate(u => {
      const pr = ChickenPage.savesProvider('console');
      const data = { format: 'chicken-repl-session', version: 1, minReader: 1, transcript: [['out', '#;1> ']],
                     inputs: [], entry: '', uploads: [], home: [], settings: { csirc: '', args: '' },
                     saved: {}, packages: [u] };
      pr.apply({ name: 'With a package', modified: new Date().toISOString() }, pr.check(data), { replay: false });
    }, pkgUrl);
    await g.waitForSelector('#packages[open]');
    await g.waitForFunction(() => /; it used a package not loaded here: wasm-test-eggs \(Settings → Packages… loads it\)/
                            .test(document.getElementById('term').textContent));
    const r = await settled(g, 'wasm-test-eggs');
    assert(r.state === 'offered' && r.status === 'not loaded (used by “With a package”)', 'row: ' + r.status);
    assert(!requests.slice(n).some(x => x.startsWith('/packages/')), 'nothing fetched: ' + requests.slice(n));
    await fState(g, 'ready');
    // loaded on request
    await g.click('#packages-list li button:has-text("Load")');
    const r2 = await settled(g, 'wasm-test-eggs');
    assert(r2.state === 'loaded', 'loaded: ' + r2.status);
    await closeDialog(g);
    await imports(g, 'loaded from the offer');
    // a notebook imported elsewhere
    const k = await open('index.html', { dialog: d => d.accept() });   // (Replace the notebook?)
    const m = requests.length;
    await k.click('#tab-notebook');
    const nb = JSON.stringify({ format: 'chicken-notebook', version: 1, meta: { title: 'pkg', packages: [pkgUrl] },
                                cells: [{ type: 'code', source: '(import wasm-egg-b)' }] });
    await k.setInputFiles('#nb-file', { name: 'pkg.json', mimeType: 'application/json', buffer: Buffer.from(nb) });
    await k.waitForFunction(() => /^pkg\.json uses a package not loaded here: wasm-test-eggs\.$/
                            .test(document.getElementById('nb-notice-text').textContent), null, { timeout: 10000 });
    assert(!requests.slice(m).some(x => x.startsWith('/packages/')), 'nothing fetched: ' + requests.slice(m));
    await k.click('#nb-notice-action');
    await k.waitForSelector('#packages[open]');
    const r3 = await settled(k, 'wasm-test-eggs');
    assert(r3.state === 'offered' && /used by pkg\.json/.test(r3.status), 'offered: ' + r3.status);
    await closeDialog(k);
    await k.close();
  });

  await check(P + 'the dialog fits at 320 px, from the notebook’s More menu; its buttons are named', async () => {
    await g.setViewportSize({ width: 320, height: 640 });
    await g.click('#tab-notebook');
    await loadInDialog(g, 'packages/bad-abi/');
    await settled(g, 'wasm-test-eggs');
    await closeDialog(g);
    await g.click('#nb-more');
    await g.click('#nb-menu [role="menuitem"][data-act="packages"]');
    await g.waitForSelector('#packages[open]');
    const w = await g.evaluate(() => [document.documentElement.scrollWidth, document.getElementById('packages').scrollWidth,
                                      document.getElementById('packages').clientWidth,
                                      document.getElementById('packages').getBoundingClientRect().right]);
    assert(w[0] <= 320 && w[1] <= w[2] && w[3] <= 320, 'no horizontal scroll: ' + w);
    const nameless = await g.evaluate(() => [...document.querySelectorAll('#packages button, #settings button')]
      .filter(b => !(b.getAttribute('aria-label') || b.textContent.trim() || b.title))
      .map(b => b.outerHTML.slice(0, 80)));
    assert(!nameless.length, nameless.join('\n'));
    const labels = await g.$$eval('#packages-list button:not([hidden])', l => l.map(b => b.getAttribute('aria-label')));
    assert(labels.length >= 2 && labels.every(t => /^(Remove|Retry|Load) wasm-test-eggs$/.test(t)), 'labels: ' + labels);
    // keyboard: Tab from the field reaches Load; Escape closes, back to the menu button
    assert(await g.evaluate(() => document.activeElement.id) === 'packages-url', 'focus');
    await g.keyboard.press('Tab');
    assert(await g.evaluate(() => document.activeElement.id) === 'packages-load', 'Tab to Load');
    await closeDialog(g);
    assert(await g.evaluate(() => document.activeElement.id) === 'nb-more', 'the focus back: ' +
           await g.evaluate(() => document.activeElement.id));
    await g.setViewportSize({ width: 1280, height: 800 });
  });
  await g.close();

  for (const c of contexts) await c.close();
  await check(P + 'no console errors on these pages', async () => {
    assert(!own.length, own.join('\n'));
  });
}

for (const b of browsers) {
  try {
    if (process.env.PAGE_CHECKS === 'packages') {
      const browser = await pw[b].launch();
      try { await packageChecks(browser, b); } finally { await browser.close(); }
    } else await runBrowser(b);
  } catch (e) { failures++; console.log('not ok - ' + b + ': ' + ((e && e.stack) || e)); }
}
for (const r of hung) r.destroy();
server.close();
otherServer.close();
console.log('# ' + passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
