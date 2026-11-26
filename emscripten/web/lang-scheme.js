/* lang-scheme.js - the Scheme of the notebook tab (notebook.js)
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

/* UMD: a CommonJS module in node, the global ChickenLangScheme in the
 * page.  It is the half of the notebook's library that knows Scheme, as
 * CHICKEN's reader reads it: notebook-lib.js (WasmWeb.NotebookLib) is
 * the half that knows no language, and lang-js.js the other language
 * of the cells.  It uses percent-format.js (WasmWeb.PercentFormat) for
 * its file format, with notebook-lib.js's ids for the cells of a file
 * read (both loaded before it).  No DOM.
 *
 *   id 'scheme'                           the lang of its cells
 *   label 'Scheme', short 'Scheme'        its name, and that of a cell's badge
 *   fence                                 the languages of the Markdown code
 *                                           blocks that are Scheme, none included
 *   syn ''                                their data-syn (renderMarkdown)
 *   highlight(text) -> [[kind, text]]     the colors of a cell
 *   balance(text) -> {depth, ok, stray, mismatch, open}
 *   balanceText(text) -> '' or what is not balanced, '1 unclosed ('
 *   straightenQuotes(text) -> text        a touch keyboard's curly quotes
 *                                           straightened, outside strings and
 *                                           comments (the setting, repl.js;
 *                                           the console's input too)
 *   scan(text, f) -> {depth, stray, mismatch, inStr, block}
 *   splitForms(text) -> [string]          one per blank-line separated
 *                                           group of top-level forms
 *   fileFormat                            .scm: {ext, accept, toText(nb) -> string,
 *                                           fromText(text) -> {title, cells, warnings}}
 *   splitPercent(text), toPercent(nb)     its fromText and toText
 *   valueStyle {noValuesText}             what a cell that returned no values
 *                                           shows: '; no values'
 *   frameHidden(f) -> bool, hideFramesText
 *                                         the frames of a call history shown
 *                                           only on asking (the expander's,
 *                                           where '<syntax>'), and the text of
 *                                           the button that hides them again
 *                                           ('Hide extra frames' without it)
 *   uploadHint(name) -> string            how a file uploaded is loaded:
 *                                           (load "name")
 *
 * A language of the notebook is an object of this shape, from id to
 * straightenQuotes, which is null in a language whose quotes are its
 * own (lang-js.js is one too): notebook.js finds that of a code cell by
 * the cell's lang, and gives renderMarkdown its fence, syn and
 * highlight.  highlight's pieces are [kind, text] whose texts add up to
 * the text, kind '' or a class of the page's (.syn-KIND); balance's depth
 * is that of the brackets still open, which the editor indents by.  The
 * fields after it are the notebook's, and a language may leave them out:
 * fileFormat, uploadHint and the export of the source are the first
 * language's (the default), a cell of a language without valueStyle
 * shows the first language's, and the first language with frameHidden
 * hides the frames of every cell's errors (one may cross from one
 * language into the other).
 *
 * The .scm file is in the percent format (percent-format.js): a
 * JavaScript cell is a ";; %% [javascript]" block of ";; " lines, as
 * markdown, so that the file is Scheme; a file without markers is read
 * as a cell per group of forms (splitForms). */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    // (in node a script is beside this one, where the page is built,
    // or in the source tree's emscripten/webui)
    const near = f => require(['', '../webui/web/', '../webui/web/opt/'].map(d => __dirname + '/' + d + f)
                                .find(p => require('fs').existsSync(p)) || './' + f);
    module.exports = factory(near('percent-format.js'), near('notebook-lib.js'));
  } else {
    const W = root.WasmWeb || {};
    root.ChickenLangScheme = factory(W.PercentFormat, W.NotebookLib);
  }
})(typeof self !== 'undefined' ? self : this, function (PercentFormat, Lib) {
  'use strict';

  // ---- Scheme text scanning

  // Calls f(kind, i) for parens outside strings, comments and chars;
  // returns the scanner state at the end.  As in CHICKEN's reader, #|,
  // #; and "#! " (a script's first line) are comments at the start of a
  // token only: in an atom, # is a constituent ("a#;b" is a# and a ; comment).
  function scan(text, f) {
    let depth = 0, stray = 0, mismatch = 0, inStr = false, inBar = false, block = 0, atom = false;
    const n = text.length, opens = [];
    for (let i = 0; i < n; i++) {
      const c = text[i];
      if (block) {
        if (c === '|' && text[i + 1] === '#') { block--; i++; }
        else if (c === '#' && text[i + 1] === '|') { block++; i++; }
        continue;
      }
      if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
      if (inBar) { if (c === '\\') i++; else if (c === '|') inBar = false; continue; }
      const d = text[i + 1], was = atom;
      atom = false;
      if (c === '"') inStr = true;
      else if (c === '|') inBar = atom = true;
      else if (c === ';' || (c === '#' && d === '!' && !was && /[\s/]/.test(text[i + 2] || ''))) {
        const j = text.indexOf('\n', i);
        i = j < 0 ? n : j - 1;
        if (f) f('comment', i);
      }
      else if (c === '#' && d === '|' && !was) { block = 1; i++; }
      else if (c === '#' && d === ';' && !was) i++;     // a datum comment: its datum is read as any other
      else if (c === '#' && d === '\\') { i += 2; atom = /\w/.test(text[i] || ''); }   // #\space goes on, #\( does not
      else if (OPEN.includes(c)) { opens.push(c); depth++; if (f) f('open', i); }
      else if (CLOSE.includes(c)) {
        if (!depth) stray++;
        else { if (OPEN.indexOf(opens.pop()) !== CLOSE.indexOf(c)) mismatch++; depth--; }   // "(a]": an error, it closes all the same
        if (f) f('close', i);
      }
      else if (c === '\n') { if (f) f('newline', i, depth); }
      else atom = !DELIM.test(c) && (was || c !== '`');   // a ` starting a token quotes it
    }
    return { depth, stray, mismatch, inStr: inStr || inBar, block: block > 0 };
  }
  // CHICKEN reads {} as () and [], and ends a token at these
  const OPEN = '([{', CLOSE = ')]}', DELIM = /[\s()[\]{}";',]/, SPACE = /\s/;

  function balance(text) {
    const s = scan(String(text || ''));
    return { depth: s.depth, stray: s.stray, mismatch: s.mismatch, open: s.inStr || s.block,
             ok: !s.depth && !s.stray && !s.mismatch && !s.inStr && !s.block };
  }

  // one string per blank-line separated group of top-level forms
  function splitForms(text) {
    const t = String(text).replace(/\r\n?/g, '\n');
    const out = [];
    let start = 0, lineStart = 0;
    scan(t, (kind, i, depth) => {
      if (kind !== 'newline' || depth) return;
      if (/^[ \t]*$/.test(t.slice(lineStart, i)) && t.slice(start, lineStart).trim()) {
        out.push(t.slice(start, lineStart));
        start = i + 1;
      }
      lineStart = i + 1;
    });
    const rest = t.slice(start);
    if (rest.trim()) out.push(rest);
    return out.map(trimBlankLines).filter(s => s.trim());
  }
  function trimBlankLines(s) { return s.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '').replace(/[ \t]+$/, ''); }

  // what the badge of a cell says of its brackets: '' when they balance
  function balanceText(text) {
    const b = balance(text);
    if (b.open) return 'unclosed string or comment';
    if (b.stray) return b.stray + ' extra )';
    if (b.mismatch) return b.mismatch + ' mismatched' + (b.mismatch > 1 ? ' brackets' : ' bracket');
    if (b.depth) return b.depth + ' unclosed (';
    return '';
  }

  // ---- Scheme syntax highlighting

  // the special forms and core macros of R7RS and CHICKEN (and any
  // define...), colored at the head of a form only: elsewhere they are
  // variables or data
  const SPECIAL = new Set((': and and-let* assert assume begin begin-for-syntax case case-lambda compiler-typecase cond ' +
    'cond-expand condition-case current-module cut cute declare delay delay-force do else er-macro-transformer eval-when ' +
    'export export/rename fluid-let foreign-code foreign-declare foreign-lambda foreign-lambda* foreign-primitive ' +
    'foreign-safe-lambda foreign-safe-lambda* foreign-type-size foreign-value functor guard handle-exceptions if import ' +
    'import-for-syntax import-syntax import-syntax-for-syntax include include-ci include-relative ir-macro-transformer ' +
    'lambda let let* let*-values let-compiler-syntax let-location let-optionals let-optionals* let-syntax let-values ' +
    'letrec letrec* letrec-syntax letrec-values location module named-lambda nth-value optional or parameterize ' +
    'quasiquote quote rec receive reexport require-extension require-library rsc-macro-transformer select set! ' +
    'set!-values syntax syntax-error syntax-rules the time unless unquote unquote-splicing when').split(' '));
  // numbers: radix and exactness prefixes, then a real or a complex
  // number (decimals and exponents in radix 10 only)
  const NUMBER = (() => {
    const num = (radix, u) => {
      const real = '(?:[+-]?' + u + '|[+-](?:inf|nan)\\.0)', imag = '[+-](?:' + u + '|(?:inf|nan)\\.0)?i';
      return '(?:#[ei])?' + radix + '(?:#[ei])?(?:' + real + '(?:' + imag + '|@' + real + ')?|' + imag + ')';
    };
    return new RegExp('^(?:' + [num('(?:#d)?', '(?:\\d+(?:/\\d+)?|\\d+\\.\\d*|\\.\\d+)(?:e[+-]?\\d+)?'),
                                num('#x', '[\\da-f]+(?:/[\\da-f]+)?'), num('#o', '[0-7]+(?:/[0-7]+)?'),
                                num('#b', '[01]+(?:/[01]+)?')].join('|') + ')$', 'i');
  })();
  function atomKind(s) {
    if (s.includes('|')) return '';
    if (NUMBER.test(s)) return 'number';
    if (s[0] === '#') return /^#(?:[tf]|true|false|!.+)$/i.test(s) ? 'constant' : /^#:./.test(s) ? 'keyword' : '';
    return s.length > 1 && s.endsWith(':') ? 'keyword' : '';
  }

  // [kind, text] pieces whose texts add up to the Scheme source, in
  // linear time.  Kinds: '' (spaces, symbols), comment (also a #; datum),
  // string, char, number, constant (#t, #!eof), keyword (#:k, k:),
  // special (the head of a special form, not in quoted data), quote
  // (' ` , ,@ and a quoted symbol), paren.  Strings, comments, characters
  // and parens are found as scan() finds them; unterminated ones run to
  // the end.
  function highlight(text) {
    const t = String(text), n = t.length, out = [];
    // data: per open list, whether it is quoted data; pre: the prefix
    // before the next datum, q(uote) or u(nquote); saved: head and pre
    // before a #; datum, which the reader drops
    const data = [];
    let i = 0, head = false, pre = '', dc = 0, dcAt = 0, saved = null;
    // the end of an atom from j, through |...| parts and #\x, as scan() reads them
    const atomEnd = j => {
      while (j < n) {
        const c = t[j];
        if (c === '|') {
          for (j++; j < n && t[j] !== '|'; j++) if (t[j] === '\\') j++;
          j++;
        } else if (c === '#' && t[j + 1] === '\\') j += 3;
        else if (DELIM.test(c)) break;
        else j++;
      }
      return Math.min(j, n);
    };
    const put = (k, j) => {
      const last = out[out.length - 1];
      if (last && last[0] === k) last[2] = j; else out.push([k, i, j]);
      i = j;
    };
    while (i < n) {
      const c = t[i], d = t[i + 1];
      let j = i + 1, k = '', datum = false;
      if (SPACE.test(c)) {
        while (j < n && SPACE.test(t[j])) j++;
        put(dc ? 'comment' : '', j);
        continue;
      }
      if (c === ';' || (c === '#' && d === '!' && /[\s/]/.test(t[i + 2] || ''))) {
        j = t.indexOf('\n', i);
        put('comment', j < 0 ? n : j);
        continue;
      }
      if (c === '#' && d === '|') {
        let nest = 1;
        for (j = i + 2; j < n && nest; j++) {
          if (t[j] === '|' && t[j + 1] === '#') { nest--; j++; }
          else if (t[j] === '#' && t[j + 1] === '|') { nest++; j++; }
        }
        put('comment', Math.min(j, n));
        continue;
      }
      const depth = data.length;
      if (c === '#' && d === ';') {
        if (!dc) { dcAt = depth; saved = [head, pre]; }
        if (depth === dcAt) dc++;
        put('comment', i + 2);
        continue;
      }
      if (OPEN.includes(c)) { k = 'paren'; data.push(pre === 'q' || (pre !== 'u' && !!data[depth - 1])); }
      else if (CLOSE.includes(c)) {
        k = 'paren';
        if (dc && depth === dcAt) dc = 0;            // "(a #;)": nothing to comment out
        data.pop();
        datum = true;
      } else if (c === '"') {
        for (; j < n && t[j] !== '"'; j++) if (t[j] === '\\') j++;
        j = Math.min(j + 1, n);
        k = 'string'; datum = true;
      } else if (c === '\'' || c === '`') k = 'quote';
      else if (c === ',') { if (d === '@') j = i + 2; k = 'quote'; }
      else if (c === '#' && d === '\\') {
        j = Math.min(i + 3, n);
        const x = t.charCodeAt(i + 2), y = t.charCodeAt(i + 3);
        if (x >= 0xd800 && x < 0xdc00 && y >= 0xdc00 && y < 0xe000) j = i + 4;   // a surrogate pair
        else if (/\w/.test(t[i + 2] || '')) j = atomEnd(j);   // #\space, #\x41
        k = 'char'; datum = true;
      } else if (c === '#' && d === '(') { j = i + 2; k = 'paren'; data.push(pre !== 'u'); }
      else if (c === '#' && /^#u8\(/i.test(t.slice(i, i + 4))) { j = i + 4; k = 'paren'; data.push(true); }
      else if (c === '#' && (d === '\'' || d === '`' || d === ',')) { j = t[i + 2] === '@' && d === ',' ? i + 3 : i + 2; k = 'quote'; }
      else {
        j = Math.max(atomEnd(c === '#' ? i + 1 : i), i + 1);
        const s = t.slice(i, j);
        k = atomKind(s);
        if (!k && head && !data[depth - 1] && (SPECIAL.has(s) || /^define(?:-|$)/.test(s))) k = 'special';
        else if (!k && pre) k = 'quote';
        datum = true;
      }
      head = k === 'paren' && OPEN.includes(c);
      pre = k === 'quote' && !datum ? (t[j - 1] === ',' || t[j - 1] === '@' ? 'u' : 'q') : '';
      put(dc ? 'comment' : k, j);
      if (datum && dc && data.length === dcAt && !--dc) [head, pre] = saved;
    }
    return out.map(([k, a, b]) => [k, t.slice(a, b)]);
  }

  // ---- curly quotes

  // Touch keyboards "smart quote" apostrophes and quotes; outside string
  // literals they are never what the user meant in Scheme.
  function straightenQuotes(s) {
    let out = '', inStr = false, curly = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (c === '\\') { out += c + (s[++i] || ''); continue; }
        if (c === '"' || (curly && c === '”')) { out += '"'; inStr = false; continue; }
        out += c;
      } else if (c === '"' || c === '“' || c === '”') {
        out += '"'; inStr = true; curly = c !== '"';
      } else if (c === '‘' || c === '’') out += "'";
      else if (c === ';') {                // a comment runs to the end of the line
        const j = s.indexOf('\n', i);
        const end = j < 0 ? s.length : j;
        out += s.slice(i, end); i = end - 1;
      } else out += c;
    }
    return out;
  }

  // ---- the .scm file

  const fileFormat = PercentFormat && PercentFormat.create({
    ext: '.scm', lineComment: ';;', productName: 'CHICKEN', mode: 'scheme', splitChunks: splitForms,
    commented: { js: 'javascript' }, newId: Lib && Lib.newId,
  });

  // ---- the notebook's texts

  // (values) shows this; the call history of an error hides the frames
  // of the expander, which are many and say little, until asked
  const valueStyle = Object.freeze({ noValuesText: '; no values' });
  const frameHidden = f => f.where === '<syntax>';
  const uploadHint = name => 'Load it with (load "' + name + '").';

  return { id: 'scheme', label: 'Scheme', short: 'Scheme', fence: /^(?:scheme|scm|chicken|lisp)?$/i, syn: '',
           highlight, balance, balanceText, straightenQuotes, scan, splitForms, fileFormat,
           splitPercent: fileFormat && fileFormat.fromText, toPercent: fileFormat && fileFormat.toText,
           valueStyle, frameHidden, hideFramesText: 'Hide syntax frames', uploadHint };
});
