/* states.js - the run states, lazy commands and display cap of the web REPL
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

/* UMD: a CommonJS module in node (tests, and repl-driver.js and
 * nb-kernel.js there), WasmWeb.States in a worker (importScripts, before
 * repl-driver.js) and in the page (before repl.js, nb-kernel.js and
 * notebook.js), also as the global ChickenWebStates, its old name.  No
 * dependencies, no state.
 *
 * The one place, for JavaScript, of the numbers the page, the worker
 * and the engine's WebAssembly module agree on (PROTOCOL.md says how
 * they are used):
 *
 *   RUNNING, WAITING, BUSY, EXITED, SLEEPING, IDLE, PAUSED, AWAITING
 *                    the states of webrepl_state() and webrepl_resume()
 *                    (0 to 7), which the worker passes on in its state
 *                    messages
 *   LAZY_NEXT, LAZY_GO, LAZY_PAUSE
 *                    the commands of webrepl_lazy() (1 to 3), the lazy
 *                    messages' cmd
 *   DISPLAY_MAX      the most characters of a display's data the page
 *                    shows (4 MB): the kernel sends only the size of
 *                    larger data
 *
 * webrepl.h defines the states and commands for C, and the engine's
 * sources in its own language those of them they use, and the display
 * cap (engine-page.js says which): the engine's tests check that they
 * are these. */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    const W = root.WasmWeb || (root.WasmWeb = {});
    W.States = root.ChickenWebStates = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  return Object.freeze({
    RUNNING: 0, WAITING: 1, BUSY: 2, EXITED: 3, SLEEPING: 4, IDLE: 5, PAUSED: 6, AWAITING: 7,
    LAZY_NEXT: 1, LAZY_GO: 2, LAZY_PAUSE: 3,
    DISPLAY_MAX: 4 * 1024 * 1024,
  });
});
