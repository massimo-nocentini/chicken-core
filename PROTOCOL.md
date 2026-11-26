# The protocol of the web REPL and notebook

This file describes what the parts of the web REPL and notebook say to
each other: the scripts every engine's page shares (`web/` and
`web/opt/` here) and those of the engine.  It was written for CHICKEN,
the engine they come from, and names its files (in chicken-core's
`emscripten/web/` and `emscripten/`; chicken-core vendors this
repository in `emscripten/webui/`): the run states of the WebAssembly
csi, the functions it exports, the messages between the page and its
workers, and the notebook kernel's requests and events.  It is written
from the code as it is: the files named in each section are the
reference, and this file says where they agree.

The same front end runs two other engines, ported from this one: Lua
(lua's `emscripten/web`) and Pharo (pharo-vm's
`packaging/emscripten/web`).  Where they differ from CHICKEN, a note
says how.  Sections marked **planned (v2)** describe the normalised
superset the three are meant to converge on; nothing implements them
yet, and the v1 messages stay valid while they are introduced.

    page (main thread)                      worker (one per csi)
    repl.js        console tab              repl-worker.js   messages, credit,
    notebook.js    notebook tab   <------>                   hardening
    nb-kernel.js   kernel client  post-     repl-driver.js   the slice pump
    states.js      the numbers    Message   states.js
    engine-page.js csi's args,                   |  exports, Module hooks
                   init, prompt
                                            chicken-repl.js/.wasm
                                            webrepl-main.c   C entry points
                                            webio.scm        ports, yields
                                            webnb.scm        the kernel
                                            webjs.scm        the JS bridge

`states.js` holds the numbers JavaScript needs (the states, the lazy
commands, the display cap); `webrepl.h` holds them for C, and the
Scheme units define those they use.  chicken-core's
`tests/wasm/notebook-harness.js` (case L-ST1) checks that all of them agree.

## 1. Run states

`webrepl_state()` and `webrepl_resume()` return one of these.  The
worker passes it on unchanged in its `state` messages.

| value | name | meaning | `webrepl_resume` runs a slice when |
|---|---|---|---|
| 0 | RUNNING | inside a slice; never seen between calls (main leaves BUSY instead) | never (it is running) |
| 1 | WAITING | Scheme reads stdin (the REPL's prompt, or a cell's `read`) | there is fed input, an EOF, an interrupt or a JS wake |
| 2 | BUSY | the slice expired with work left | always |
| 3 | EXITED | csi exited; the driver is dead | never |
| 4 | SLEEPING | Scheme sleeps; resume after `webrepl_wakeup_ms()` | always (the sleep checks its clock) |
| 5 | IDLE | the notebook kernel waits for a request (never the REPL) | a request is posted, or a JS wake |
| 6 | PAUSED | the printer of a lazy stream waits for a command | a lazy command or an interrupt |
| 7 | AWAITING | `js-await` waits for a promise | a JS wake or an interrupt |

Notes:
- Entering WAITING or IDLE from another state drops an interrupt that
  was never polled, and a lazy command no printer took
  (`webio_set_state`).
- `webrepl_interrupt()` at IDLE with an empty mailbox is ignored; with
  a request queued, the request is interrupted at its first poll.
- A slice that reports SLEEPING sets the wake-up to at most 50 ms
  (webio.scm), so a sleeping csi reports at least every 50 ms.
- Lua has 0 to 5 with the same meanings.  Pharo has 0 to 4 (its
  WAITING is made by the driver, from a read that found no input) and
  no IDLE: its kernel blocks on stdin.

Lazy commands, the argument of `webrepl_lazy()` and of the worker's
`lazy {cmd}` message:

| value | name | meaning |
|---|---|---|
| 1 | LAZY_NEXT | pause, or when paused, force one more element |
| 2 | LAZY_GO | go on forcing elements |
| 3 | LAZY_PAUSE | stop before the next element (state PAUSED) |

Lua also has prompt levels (`webrepl_prompt()`: 0 none, 1 primary,
2 continuation), reported in its state messages as `prompt`.

**Planned (v2).**  One registry of states for every engine: 0 to 5
keep the meanings above for every engine that has them, 6 and 7 are
reserved for the capabilities `lazyStreams` and `jsBridge`, and values
from 8 on are assigned in this file before any engine uses them.  An
engine declares the states it reports; the kernel client maps them to
its own state names, and an engine without IDLE (pharo) says so.

## 2. The exports of the engine

The JS-facing entry points are defined `EMSCRIPTEN_KEEPALIVE` in the
engine's main file (chicken-core's `emscripten/webrepl-main.c`), and listed in
the link's exports (`chicken-repl.exports`, made by
`Makefile.emscripten`).  `emscripten/webrepl.h` is not their
declaration: it holds the states, the lazy commands and the glue
between C and the Scheme units (`webio_*`, `webjs_*`).  JS never calls
in while a slice runs.

| export | signature | meaning |
|---|---|---|
| `webrepl_resume` | `int (void)` | runs one slice if the state allows it (section 1); returns the state |
| `webrepl_state` | `int (void)` | the state |
| `webrepl_started` | `int (void)` | 1 once main returned: Scheme yielded for the first time (at the first prompt, say) |
| `webrepl_exited` | `int (void)` | 1 once csi exited |
| `webrepl_exit_code` | `int (void)` | its exit status |
| `webrepl_feed` | `void (const char *text, int len, int eof)` | appends LEN bytes of UTF-8 (NUL allowed) to stdin, as one input that a read never joins to the next; EOF ends the read |
| `webrepl_post` | `void (const char *msg, int len)` | queues one whole kernel request (copied; FIFO) |
| `webrepl_interrupt` | `void (void)` | Stop (see section 1) |
| `webrepl_wakeup_ms` | `double (void)` | in SLEEPING, the milliseconds until the wake-up |
| `webrepl_set_slice_ms` | `void (double ms)` | the time slice (default 50) |
| `webrepl_lazy` | `void (int cmd)` | a lazy command; others than 1 to 3 are ignored |
| `webrepl_lazy_printing` | `int (void)` | whether a lazy stream is being printed (also when PAUSED) |
| `webrepl_js_wake` | `void (void)` | the JS bridge has work for Scheme (a promise settled, a call was queued) |
| `webjs_dispatch` | | the JS bridge's entry (webjs-main.c), called by webjs-pre.js only |
| `malloc`, `free` | | for the buffers of feed and post |

On wasm64 the link's `-sSIGNATURE_CONVERSIONS` lets JS pass the
pointers of `webrepl_feed` and `webrepl_post` as Numbers.  The two ms
functions take and give a `double`, in all three engines.  CHICKEN
does not clamp the slice; the driver sets it only when `sliceMs` is
given (and not 0).  Lua clamps it to 1..10000 and adds
`webrepl_prompt`; pharo exports `vm_*` functions instead and has no
feed or post (its stdin is a device its driver serves).

Hooks on the Module object, which the driver installs:

- `onSchemeOutput(fd, bytes)`: every write of Scheme, as a
  `Uint8Array`.  fd 1 is stdout, 2 stderr, 3 the kernel's events.  A
  write is passed on in pieces of at most 1 MiB, each ending on a
  UTF-8 character boundary.  The kernel flushes stdout and stderr
  before it writes an event, so a cell's output lies between its
  `start` and `done`.  (Lua: `onLuaOutput`, with fd 4 for the prompt
  text.  Pharo: stream operations its driver installs.)
- `onJsWake()`: called with `webrepl_js_wake`, so that the driver
  pumps.
- `webjsLexer`: js-lexer.js, which JavaScript cells and `,js` need.

Every exit (exit, EOF at the prompt, `,q`, the end of `-e`, a panic)
ends in `proc_exit`, which throws an `ExitStatus` out of
`webrepl_resume`; `webrepl_exited` and `webrepl_exit_code` record it.
During main the throw is swallowed, and `webrepl_started()` stays 0.

**Planned (v2).**  A shared header declares these exports (and says
that each engine defines them `EMSCRIPTEN_KEEPALIVE` in its own main
file); chicken keeps its glue in a header of its own.  The output hook
gets one name, `onEngineOutput(fd, bytes)`, with fd 4 for the prompt;
the driver hands the bytes to the worker, which decodes fds 1, 2 and 4
and keeps fd 3 as bytes.  Optional exports (`webrepl_prompt`,
`webrepl_lazy`, `webrepl_lazy_printing`, `webrepl_js_wake`) are found
by their presence or by a `webrepl_caps()` export.  The driver passes
`sliceMs` only when it is above 0.

## 3. Messages between the page and the csi worker (v1)

`repl-worker.js` runs one csi per worker, for the console (repl.js)
and for the notebook kernel (nb-kernel.js) alike.  These are the
messages as they are today; the header of repl-worker.js documents
them too.

Page to worker:

| type | fields | meaning |
|---|---|---|
| `init` | `args, csirc, files, sliceMs, wasmModule` | start csi (args after `-:c`; `.csirc` text or null; `[{path, data}]` written before main; a compiled `WebAssembly.Module`); a second `init` is ignored |
| `input` | `text, eof` | feed stdin (the text should end in a newline) |
| `interrupt` | | Stop |
| `lazy` | `cmd` | a lazy command (section 1) |
| `request` | `text` | one kernel request (section 4), to `webrepl_post` |
| `ack` | `bytes` | the page rendered this many characters of output (UTF-16 units, despite the name) |
| `writeFile` | `id, path, data` | write a file, creating its directories |
| `writeFiles` | `id, files: [{path, data}]` | the same for several; those it can write are written |
| `readFile` | `id, path` | read a file |
| `listDir` | `id, path` | list a directory (with `.` and `..`) |

Worker to page:

| type | fields | meaning |
|---|---|---|
| `ready` | | csi started; always before the first `state` |
| `output` | `fd, text, idle?` | decoded output of fd 1, 2 or 3 |
| `state` | `state, lazy` | after every slice (also one that ran nothing); `lazy`: a lazy stream is being printed |
| `exit` | `code` | csi exited; nothing follows |
| `crash` | `message` | the module failed (an error's message and stack); nothing follows |
| `ack` | `id` | a write succeeded |
| `file` | `id, path, data` | a read's contents |
| `dir` | `id, path, entries` | a listing |
| `error` | `id, message` | a file operation failed: the message of the error, or for emscripten's `ErrnoError` its errno in words (`no such file or directory (errno 44)`) |

Rules:
- Messages that arrive before `ready` are queued and handled after it.
  When startup fails, `exit` or `crash` is sent instead of `ready`, and
  the queued messages are never answered.
- Output is credit based.  The worker coalesces output per fd (up to
  64 KiB before it posts) and counts what it posted; while more than
  1 MiB is unacknowledged it stops pumping BUSY slices, and it pumps
  again once acks bring that under 512 KiB.  An `ack` whose count is
  not a finite number of at least 0 is ignored.  The console acks
  what it rendered once per animation frame, and on a hidden page
  (which gets no frames) what it received, at once and when the page
  becomes hidden; nb-kernel.js acks once per call of its `schedule`
  option (by default an animation frame, or a task on a hidden page
  or when no frame came in 250 ms; the notebook's is a frame, or
  a task on a hidden page, and what waits for a frame runs when the
  page becomes hidden).
- The output of a slice is posted before its `state`.  Output written
  between slices (JavaScript on its own: a timer, the report of an
  exception left uncaught) is posted as one message per run of one fd,
  and the last of them has `idle: true`; no `state` follows it.  The
  console prints its prompt again then; nb-kernel.js ignores `idle`.
- fd 3 is text in v1: the client splits it into lines itself.
- The worker URL's `?v=` (the build id) goes on every script and the
  .wasm; its `?dir=` names the directory of the modules of the
  architecture the page chose (`wasm32/`, say), and must match
  `^([a-z0-9]+/)?$`.
- The worker takes the page's messages with a listener of its own and
  ignores events that are not `isTrusted` (dispatched by user
  JavaScript, which runs in the same global scope).

Lua's worker has the same messages without `lazy` and `writeFiles`, but
its `init` carries `init` (the text run at the start) in place of
`csirc`, and its `ack {bytes}` is not checked; it sends the prompt as
`output {fd: 4}` and `state {state, prompt}`, and starts a second
module on a second `init`.  Pharo's sends `state {state, waiting}`
(waiting: the state is WAITING) only when the state changes, and `tick`
while it stays BUSY; it has one `fs {id, op, ...}` message for the file
operations (answered by `fs-result`), `eof` as a message of its own,
`ack {chars}` (fd 3 counted in bytes), fd 3 posted as bytes,
`interrupted {registered}` after an interrupt, `crash {message, stack,
stacks}`, and messages of its own for images, saves and git.

The compiler worker (compiler-worker.js) has a protocol of its own:
`compile {id, source, options}`, answered by `compiled {id, ok, code,
log, ms}`.

### Worker messages, planned (v2)

A normalised superset of the three.  The page accepts both v1 and v2
for one release, so that each worker and page can move on its own.

Page to worker:
- `init {engine, args, config, files, sliceMs, wasmModule, mode?}`:
  `config` is the engine's (chicken's `csirc`, lua's `init`, pharo's
  boot fields).
- `input {text, eof?}`; pharo's `eof` message becomes an alias, and
  EOF is sent only after `ready`.
- `interrupt`.
- `request {req}`, an object (section 4) that the worker's engine
  adapter encodes; `request {text}` stays valid.
- `ack {chars}`, with `bytes` accepted as an alias.
- `fs {id, op, path, ...}` with the operations `read`, `write`,
  `writeMany`, `list`, `remove`, `mkdir`, `symlink` and `stat`: `write`
  creates the directories and takes `mode` and `mtime`, `read`
  transfers the buffer, `list` leaves out `.` and `..`.  `writeFile`,
  `writeFiles`, `readFile` and `listDir` remain as aliases.
- `engine {name, ...}`: messages only one engine has (chicken's `lazy`,
  pharo's `save`, `display`, `gitProxy`).

Worker to page:
- `ready {caps, info, mode?}`: the capabilities (section 6) of the
  build that runs, and the engine's own fields in `info`.
- `output {fd, text}` for fds 1, 2 and 4; `output {fd: 3, bytes}`, a
  transferred `Uint8Array` (a v1 worker may still send text while its
  `binaryFds` capability is empty); `idle` as today.
- `state {state, info}`: the engine's fields (`lazy`, `prompt`,
  `waiting`) in `info`; a state equal to the last one is not posted
  again, unless input came since; `tick` while BUSY and silent.
- `exit {code}`; `crash {message, stack?, extra?}`.
- `interrupted {registered}` (capability `interruptReport`): with
  `registered: false` nothing will stop, and the page restarts at once.
- `fs-result {id, ...}` and `error {id, message}`.
- `engine {name, ...}`.
- Credit is `costOf(fd, chunk)`: the length of the text for fds 1, 2
  and 4, the byte length for fd 3.  A failed startup still answers the
  queued messages (file operations with "the interpreter is not
  running").

## 4. The notebook kernel

The kernel is a csi of its own, started as

    csi -:c [allowed options] -n -e "(##webnb#kernel)"

(engine-page.js's `kernel.kernelArgv` keeps only the options that
make sense for it, and nb-kernel.js sends them in `init`).  It takes requests from the mailbox (`webrepl_post`) one at a
time, yielding IDLE while there is none, and reports on fd 3, one JSON
object per line.  webnb.scm is the reference for the kernel, and
nb-kernel.js's header for the client.

### Requests (text, UTF-8)

| request | meaning |
|---|---|
| `run RID NAME\nSOURCE` | evaluate SOURCE as a Scheme cell, read as file NAME |
| `js RID NAME\nSOURCE` | evaluate SOURCE as a JavaScript cell (webjs.scm) |
| `ping RID` | answered by `pong` |

RID is decimal, 1 to 2^30-1; the client uses the execution count, and
NAME is `In[RID]` (at most 32 characters of `A-Za-z0-9_.:[]-`).
Anything else is answered by `bad-request`.  Lua has `run` and `ping`;
pharo's kernel reads JSON lines on stdin, `{"op": "run", "rid", "name",
"code"}`, and also has `file-in` and `stop-background`.

### Events (JSON lines on fd 3, the key "ev" first)

| event | fields | when |
|---|---|---|
| `csirc` | `status` (`ok` or `error`), `error?` | after loading `~/.csirc`, if there is one, before `hello` |
| `hello` | `proto: 1, version` | once, when the kernel takes requests |
| `start` | `rid, name` | a cell begins |
| `display` | `rid, mime, data, id, size?` | rich output; `id` (or null) replaces an earlier display with that id in the cell; data longer than DISPLAY_MAX characters is sent as `data: ""` with its `size` in characters |
| `clear` | `rid` | the cell's output is emptied |
| `lazy-open` | `rid, sid, parent` | a lazy stream begins (`parent`: the stream it is an element of, or null) |
| `lazy-item` | `rid, sid, mime, data, size?, dot` | an element, as a display; `dot`: the end of an improper stream |
| `lazy-end` | `rid, sid, how` | `end`, or `stopped` by Stop (the cell then ends `ok`) |
| `done` | `rid, status, ms, module, values?, error?` | the cell ended |
| `async-start` | `rid` | a call from JavaScript attributed to cell RID (a callback, a timer of a JavaScript cell) begins, after that cell ended or inside another's `js-await` |
| `async-done` | `rid, status, error?` | it ended: `ok`, `error`, `interrupted` or `reset` |
| `pong` | `rid` | |
| `bad-request` | `text` | a request the kernel could not parse (its first 200 characters) |

`done.status` is `ok`, `error`, `incomplete` (the cell could not be
read: nothing ran), `interrupted` (Stop) or `reset`.  `values` (with
`ok`) are the written values of the last form, or null when there is
nothing to show; `ms` is the process time the cell took; `module` the
module the REPL is in, or null.  `error` comes with `error` and `incomplete` (section 5).
A `display` with a null rid comes from the `.csirc`.

Lua's kernel sends `init` instead of `csirc` and `hello {proto: 1,
version, arch}`, sizes in bytes, and no lazy or async events.  Pharo's
sends `hello {proto, version, major, minor, image, wordSize}`, `ready`,
displays with an attachment of `bytes: N` raw bytes after the line,
`stream`, `error`, `late`, `filed-in` and `stopped`, and the statuses
`syntax` and `terminated`.

### The client (nb-kernel.js) today

- One cell at a time: `run()` queues, and the next request is posted
  after the kernel's `done` (and after any attributed call ends), as
  the text the engine's `encodeRequest` makes of `{op: 'run', rid,
  name, code, lang}` (chicken's: the requests above; JSON without
  one).  A cell whose status is not one of the engine's
  `benignStatuses` (`ok` and `reset`, also without them) cancels the
  queue (option `stopOnError`).  The client adds the statuses
  `killed`, `exited` and `crashed`, when the kernel went away.  The
  engine's `startupEvent` table names the events that report its
  startup (chicken's `csirc`), which are logged; any other event the
  client does not know is a protocol warning.
- Routing: stdout and stderr go to the current cell once its `start`
  came, to the cell of the innermost `async-start` while one runs, and
  else to the log.  Events are untrusted (a cell can write them too)
  and go strictly by rid: `display` and `clear` reach the current cell
  only when the rid is its own and its `start` came, or the cell of
  the innermost `async-start` running when the rid is that call's; a
  `display` with a null rid is logged, and any other is a protocol
  warning.  The lazy events reach only the current cell, when the rid
  is its own and its `start` came, and are logged otherwise (a
  callback's too).  A `done` for another rid than the current cell's is
  logged and ignored, and one without a current cell is logged.  A line
  that is not JSON, or not an object (not an array) with a string
  `ev`, is logged; what is logged of an event is clipped to 200
  characters.
- The fields of `done` come from an allow-list, checked: `status` (a
  string), `ms` (a count), `values` (an array, of strings), `error`
  (an object), the engine's own (`doneExtras`: chicken's `module`, a
  string), and `code`, `reason`, `message`; `type`, `count` and
  `wallMs` are the client's.  A display's missing or null `data` is
  `""`.  A cell that ends without a result gets an error object of its
  own.
- Its states: `off`, `starting`, `idle`, `busy`, `sleeping`, `input`,
  `paused`, `awaiting`, `dead`, `unavailable`.  A `crash` before
  `ready` makes it `unavailable`, as a worker error before `ready`
  does, and a cell in flight then ends `crashed`.
- Stop posts `interrupt` and arms a deadline (`watchdogMs`, 3 s by
  default) for the cell, or the callback, running (a callback ends
  with its `async-done`, though the kernel may go straight on to the
  next call from JavaScript, or, without an `async-start`, with IDLE;
  and with the `start` of a cell): the worker's `state` messages do
  not extend it, output does, by `watchdogMs` each time, up to
  `watchdogCapMs` (10 s) after the Stop, and a second Stop does not
  extend it.  When it passes, the worker is killed, the cell ends
  `killed` and a new kernel starts.
- The worker's messages are handled in order, and its `error` after
  the messages before it; a message that cannot be decoded is logged.
  The acks of a kernel killed meanwhile are dropped.

### Planned (proto 2)

The meaning stays; the encoding of requests stays each engine's
(chicken and lua keep the text above, pharo and new engines use JSON
lines), behind an `encodeRequest(req)` of the engine adapter.

- Requests are objects: `run {rid, name, code, lang?}`, `ping {rid}`,
  and optionally `stop-background {}` and `file-in {rid, files}`.
- Required events: `hello {proto, version, info?}`, `start`,
  `display {rid, mime, data, id, size?}`, `clear`, `done {rid, ms,
  status, values, error?}`, `pong`, `bad-request`.  Optional, by
  capability: `startup` (chicken's `csirc`, lua's `init`), the lazy
  events, `async-start`/`async-done`, `late`, `stream`, `error`,
  `stopped`, `filed-in`.  A frame may carry `bytes: N` and an
  attachment of N bytes; the client reads fd 3 as bytes with bounded
  lines.
- Routing stays strictly by rid, as today; another rid's `display`
  and `clear` go to that earlier cell as late output (capability
  `late`), or to the log.
- `done.status`: `ok`, `error`, `incomplete` and `interrupted` for
  every engine, `reset`, `terminated` and `syntax` where the engine
  has them; each engine declares which statuses do not cancel the
  queue (chicken `ok` and `reset`, lua `ok`, pharo `ok` and
  `terminated`).  The allow-list of `done`'s fields takes an engine's
  own (chicken's `module`, pharo's `truncated`) from the adapter.
- Display `size` is in bytes of UTF-8; the data cap stays 4 MiB, and
  raw attachments are capped at 16 MiB.

## 5. The error object

The `error` of `done` (and of `async-done`, and `csirc`):

| field | type | meaning |
|---|---|---|
| `text` | string | the message, as csi prints it (`Error: ...`) |
| `kind` | [string] | the condition's kinds (`exn`, `syntax`, ...) |
| `location` | string or null | the procedure the condition names |
| `form` | integer, `"print"` or null | which form of the cell failed, or the printing of its values |
| `line` | integer or null | the line, in the cell, of the error |
| `chain` | [{where, proc, form}] | the call history, in csi's order (the last call last), then the cell's JavaScript frames (`form` null) |
| `column` | integer, optional | the column, in the line, of the error (pharo's errors have it) |
| `traceback` | string, optional | the engine's own traceback, as text (lua's errors have it) |

notebook-lib.js's `cleanError` is what the page keeps of it (and what
an imported notebook may hold): `column` only when it is a positive
integer, and `traceback` only when it is a string (cut, as `text` is,
to 65536 characters).  csi gives neither.

**Planned (v2):** `{text, kind[], line, column?, form, chain: [{where,
proc, form?}], traceback?, location?}`, with the chain's order
(`inner-first` by default) declared in `hello.info`.  The page already
keeps `column` and `traceback` (above).

## 6. Capabilities (planned, v2)

Today each page knows its engine.  In v2 the worker's `ready` lists
the capabilities of the build that runs (authoritative), and the shared
page hides what a missing one gates.

| capability | gates | chicken | lua | pharo |
|---|---|---|---|---|
| `kernel` | the Notebook tab | yes | yes | yes |
| `stdin` | a cell's stdin box (else a "waiting" panel) | yes | yes | no |
| `prompt` | how the console finds the prompt: `regex` or `fd` | regex | fd | regex |
| `input` | how input reaches the engine: `export` or `stdin` | export | export | stdin |
| `post` | `webrepl_post` for requests | yes | yes | no |
| `lazyStreams` | lazy streams, PAUSED, Pause/Next/Go | yes | no | no |
| `userJs` | JavaScript cells, `,js`, AWAITING, the worker's hardening | yes | no | no |
| `asyncCallbacks` | attributed callbacks (`async-start`/`async-done`) | yes | no | no |
| `background` | output after a cell ended, Stop of background work | async | no | late |
| `attachments` | binary frames on fd 3 | no | no | yes |
| `binaryFds` | fds posted as bytes (transition) | none | none | [3] |
| `interruptReport` | `interrupted {registered}` | no | no | yes |
| `files` | the file operations | 4 | 3 | 7 |
| `fileIn` | file-in of uploads | no | no | yes |
| `saves` | named saved sessions | yes | no | no |

Today the page asks engine-page.js instead.  The console finds the
prompt in the output with the engine's `console.promptEnd`,
`promptSplit` and `detectPrompt`, each optional: without them it finds
none there.  The page has saves only when the engine has `sessions`.

## 7. The constants

| constant | value | JavaScript | C | Scheme |
|---|---|---|---|---|
| states | 0 to 7 | `states.js` | `webrepl.h` (`WEBREPL_*`) | `ST-*` in webio.scm, webnb.scm, webjs.scm |
| lazy commands | 1 to 3 | `states.js` (`LAZY_*`) | `webrepl.h` (`WEBREPL_LAZY_*`) | `LAZY-NEXT`, `LAZY-GO` in webio.scm |
| display cap | 4194304 characters | `states.js` (`DISPLAY_MAX`) | | `display-max` in webnb.scm |

repl-driver.js re-exports the states and the lazy commands, and
nb-kernel.js the lazy commands, for their callers.  Other limits live
with the code that applies them: the credit (1 MiB, repl-worker.js),
the console's scrollback (repl.js), the notebook's output caps
(notebook.js) and import limits (notebook-lib.js's `LIMITS`).
