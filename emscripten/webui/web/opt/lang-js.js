/* lang-js.js - the JavaScript of the notebook tab (notebook.js)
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

/* UMD: a CommonJS module in node, WasmWeb.LangJs in the page, also as
 * the global ChickenLangJs, its old name.  It is js-lexer.js (loaded
 * before it) as a language of the notebook's cells, of the shape of the
 * engine's (WasmWeb.plugin.languages); without it, JavaScript is plain
 * text with no brackets.  No DOM.
 *
 *   id 'js'                               the lang of its cells
 *   label 'JavaScript', short 'JS'        its name, and that of a cell's badge
 *   fence                                 the languages of the Markdown code
 *                                           blocks that are JavaScript
 *   syn 'js'                              their data-syn (renderMarkdown)
 *   highlight(text) -> [[kind, text]]     the colors of a cell
 *   balance(text) -> {depth, ok, stray, mismatch, open}
 *   balanceText(text) -> '' or what is not balanced, '1 unclosed bracket'
 *   straightenQuotes null                 its quotes are its own: a ’ in a
 *                                           string stays one */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./js-lexer.js'));
  else {
    const W = root.WasmWeb || (root.WasmWeb = {});
    W.LangJs = root.ChickenLangJs = factory(W.JsLexer);
  }
})(typeof self !== 'undefined' ? self : this, function (Lexer) {
  'use strict';

  function highlight(text) {
    const t = String(text);
    return Lexer ? Lexer.highlight(t) : t ? [['', t]] : [];
  }
  function balance(text) {
    return Lexer ? Lexer.balance(String(text || '')) : { depth: 0, stray: 0, mismatch: 0, open: false, ok: true };
  }

  // what the badge of a cell says of its brackets: '' when they balance
  function balanceText(text) {
    const b = balance(text), brackets = n => (n > 1 ? ' brackets' : ' bracket');
    if (b.open) return 'unclosed string, template or comment';
    if (b.stray) return b.stray + ' extra closing' + brackets(b.stray);
    if (b.mismatch) return b.mismatch + ' mismatched' + brackets(b.mismatch);
    if (b.depth) return b.depth + ' unclosed' + brackets(b.depth);
    return '';
  }

  return { id: 'js', label: 'JavaScript', short: 'JS', fence: /^(?:js|javascript|mjs)$/i, syn: 'js',
           highlight, balance, balanceText, straightenQuotes: null };
});
