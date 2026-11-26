# wasm-webui

The web console and notebook of an interpreter compiled to
WebAssembly, for any engine that provides a small adapter: a console
tab (input line, history, Stop, uploads, saved states) and a notebook
tab (code and Markdown cells, rich output, a kernel in a worker,
`.json` and percent-format export) in one page, with no bundler and no
runtime dependencies.

The scripts come from CHICKEN's web REPL (chicken-core's
`emscripten/web/`), where they were written, and say nothing of
CHICKEN: what is the engine's comes from the engine's own scripts, its
`engine-page.js` (`WasmWeb.plugin`) and its languages.
`tests/neutral-check.js` checks that this stays so.

## Layout

    web/          the console and the notebook
      states.js       the run states, lazy commands and display cap
      notebook-lib.js Markdown, the sanitizer, the .json format, limits
      nb-kernel.js    the notebook's kernel client
      notebook.js     the notebook tab
      repl.js         the console tab, the builds, the page's settings
    web/opt/      what a page may leave out
      percent-format.js  ";; %%"-style export and import of a notebook
      js-lexer.js, lang-js.js  JavaScript cells
      session-store.js, sessions.js  named saves of the console and
                                     the notebook
      package-check.js  checks of packages of compiled extensions
    PROTOCOL.md   what the page, its workers and the engine say to each
                  other
    tests/        the checks that need no engine (make check)

Each script registers a global under `WasmWeb` in the page (and in
workers, those a worker loads); the old `Chicken*` names are aliases
for now.  Those that need no DOM are UMD, also CommonJS modules in
node, where a module `require`s only modules of its own directory.
`repl.js`, `notebook.js` and `sessions.js` are the page's only.  The
page has the scripts flat, beside its `index.html`.

## What the engine provides

- its WebAssembly module, with the exports of `PROTOCOL.md` (§2), and
  a worker that drives it (CHICKEN's are `repl-worker.js` and
  `repl-driver.js`);
- `engine-page.js`: the engine descriptor (brand, ids, settings,
  prompt, kernel, sessions, hints, languages) that `repl.js` and
  `notebook.js` read; its header in chicken-core documents each field;
- a language service per cell language (CHICKEN's `lang-scheme.js`;
  `web/opt/lang-js.js` is JavaScript's);
- `index.html`, which loads them in this order: `states.js`,
  `session-store.js`, `package-check.js`, the engine's extensions,
  `js-lexer.js`, `notebook-lib.js`, `percent-format.js`, the languages,
  `engine-page.js`, `repl.js`, `nb-kernel.js`, `notebook.js`,
  `sessions.js` (a page leaves out those of `web/opt/` it does not
  use).

## Use in a project

A project vendors a pinned copy with `git subtree`, so that its build
needs nothing else:

    git subtree add --prefix=emscripten/webui <this repository> main --squash
    git subtree pull --prefix=emscripten/webui <this repository> main --squash
    git subtree push --prefix=emscripten/webui <this repository> <branch>

The last sends a fix made in the project back here.  The build copies
`web/*.js` and `web/opt/*.js` beside the page.

## Checks

    make check

runs `tests/neutral-check.js` and loads each module that needs no
page in node.  The neutrality check reads the scripts for CHICKEN's
words; an engine that adopts them adds its own.  The checks with an
engine are the engine's: chicken-core runs its harnesses and its
Playwright suite over the page it builds (`make wasm-check`).

## License

BSD (see `LICENSE`), as CHICKEN's.
