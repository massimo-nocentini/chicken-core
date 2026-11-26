/* percent-format.js - a notebook as a source file of its language (notebook.js)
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

/* UMD: a CommonJS module in node, WasmWeb.PercentFormat in the page,
 * also as the global ChickenPercentFormat, its old name.  What it knows
 * of a language, and the ids of the cells, is what create is given (by
 * a language of the engine's, with notebook-lib.js's ids: below,
 * CHICKEN's lang-scheme.js).  No dependencies, no DOM.
 *
 *   create(o) -> {ext, accept, toText(nb) -> string,
 *                 fromText(text) -> {title (200 characters at most),
 *                                    cells, warnings}}
 *
 * o: ext ('.scm'), and accept, what a file input takes (by default
 * ext); newId() -> string, the id of a new cell (notebook-lib.js's
 * newId); lineComment (';;'), which starts the line of a comment;
 * productName ('CHICKEN') and mode ('scheme'), of the header;
 * splitChunks(text) -> [string], the cells of a file without markers;
 * commented ({js: 'javascript'}), the code cells of other languages,
 * by lang: the name of their marker; note, a comment line written after
 * the title and dropped on reading; isHeadLine(line), the lines of the
 * header (by default a modeline, the title line and the note line).
 *
 * The percent format is the one jupytext writes: each cell starts at a
 * marker, a comment of "%%" ("%% [markdown]" for a Markdown cell, whose
 * lines are commented), after a header that says the notebook's title:
 *
 *   ;; -*- mode: scheme -*-
 *   ;; CHICKEN notebook: A tour
 *
 *   ;; %%
 *   (define (f x) (* x x))
 *
 *   ;; %% [markdown]
 *   ;; # Squares
 *
 * so that the file is a source file of the language, and its code cells
 * run in order.  A code cell of a commented language is written as
 * Markdown is, under its own marker (";; %% [javascript]").  A line of a
 * cell that would read as a marker, or as such a line escaped, is
 * written with one more backslash after the comment.  A file without
 * markers is read as the cells splitChunks makes of it; its first one,
 * when it is comment lines with a title line, gives the title, and is a
 * cell of the lines that are not of the header (when there are any).
 * So are the lines before the first marker that are not of the header. */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    const W = root.WasmWeb || (root.WasmWeb = {});
    W.PercentFormat = root.ChickenPercentFormat = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const quote = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function trimBlankLines(s) { return s.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '').replace(/[ \t]+$/, ''); }

  function create(o) {
    const cm = o.lineComment, q = quote(cm), newId = o.newId;
    const MARK = new RegExp('^' + q + '\\s?%%(.*)$');
    // a line of a cell that would read as a marker, or as such a line
    // escaped, is written with one more backslash after the comment
    const ESCAPED = new RegExp('^(' + q + '\\s?)(\\\\*%%)'), UNESCAPED = new RegExp('^(' + q + '\\s?)\\\\(\\\\*%%)');
    const escapeMark = l => l.replace(ESCAPED, '$1\\$2');
    const unescapeMark = l => l.replace(UNESCAPED, '$1$2');
    const uncomment = new RegExp('^' + q + ' ?');
    const MODE = cm + ' -*- mode: ' + o.mode + ' -*-', TITLE = cm + ' ' + o.productName + ' notebook: ';
    const NOTE = o.note ? cm + ' ' + o.note : null;
    const MODELINE = new RegExp('^' + q + ' -\\*-.*-\\*-$'), TITLE_LINE = new RegExp('^' + quote(TITLE) + '(.*)$');
    const isHeadLine = o.isHeadLine || (l => MODELINE.test(l) || TITLE_LINE.test(l) || l === NOTE);
    // (200 characters at most, as notebook-lib.js's fromJson reads one)
    const titleOf = lines => { const m = lines.map(l => TITLE_LINE.exec(l)).find(Boolean); return m ? m[1].trim().slice(0, 200) : null; };
    // the commented languages: lang -> marker name, and the markers
    const commented = new Map(Object.entries(o.commented || {}));
    const markers = [...commented].map(([lang, name]) => [lang, new RegExp('\\[\\s*' + quote(name) + '\\s*\\]', 'i')]);

    function fromText(text) {
      const lines = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
      let title = '';
      if (!lines.some(l => MARK.test(l))) {
        const chunks = o.splitChunks(lines.join('\n'));
        // a leading notebook header is not a cell, but the other comment
        // lines with it are one
        const head = chunks.length ? chunks[0].split('\n') : [];
        const t = head.every(l => l.startsWith(cm)) ? titleOf(head) : null;
        if (t !== null) {
          title = t;
          const rest = trimBlankLines(head.filter(l => !isHeadLine(l)).join('\n'));
          if (rest.trim()) chunks[0] = rest; else chunks.shift();
        }
        return { title, cells: chunks.map(c => ({ id: newId(), type: 'code', source: c })), warnings: [] };
      }
      const cells = [];
      let cur = null;
      const pre = [];
      const close = () => {
        if (!cur) return;
        let src = cur.lines;
        if (cur.type === 'markdown' || cur.lang) src = src.map(l => l.replace(uncomment, ''));
        cur.source = trimBlankLines(src.join('\n'));
        delete cur.lines;
        cells.push(cur);
      };
      for (const l of lines) {
        const m = MARK.exec(l);
        if (m) {
          close();
          const md = /\[\s*markdown\s*\]/i.test(m[1]), lang = !md && (markers.find(([, re]) => re.test(m[1])) || [])[0];
          cur = md ? { id: newId(), type: 'markdown', lines: [] }
            : lang ? { id: newId(), type: 'code', lang, lines: [] }
            : { id: newId(), type: 'code', lines: [] };
          continue;
        }
        if (cur) cur.lines.push(unescapeMark(l)); else pre.push(l);
      }
      close();
      title = titleOf(pre) || '';
      const rest = trimBlankLines(pre.filter(l => !isHeadLine(l)).join('\n'));
      if (rest.trim()) cells.unshift({ id: newId(), type: 'code', source: rest });
      return { title, cells, warnings: [] };
    }

    function toText(nb) {
      // (a line break in the title would end the title line)
      const out = [MODE, TITLE + String(nb.title || 'Untitled').replace(/[\r\n]+/g, ' ')].concat(NOTE ? [NOTE] : [], ['']);
      for (const c of nb.cells) {
        // markdown and the commented languages: commented, so that the
        // file is of the language
        const name = c.type === 'markdown' ? 'markdown' : commented.get(c.lang);
        if (name) {
          out.push(cm + ' %% [' + name + ']');
          for (const l of String(c.source).split('\n')) out.push(l ? escapeMark(cm + ' ' + l) : cm);
        } else {
          out.push(cm + ' %%');
          out.push(String(c.source).split('\n').map(escapeMark).join('\n'));
        }
        out.push('');
      }
      return out.join('\n');
    }

    return { ext: o.ext, accept: o.accept || o.ext, toText, fromText };
  }

  return { create };
});
