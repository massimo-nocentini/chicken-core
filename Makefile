# wasm-webui: the checks that need no engine (make check)

NODE ?= node

# the modules that load in node (the others need a page)
NODE_MODULES = web/states.js web/notebook-lib.js web/nb-kernel.js web/opt/percent-format.js \
  web/opt/lang-js.js web/opt/js-lexer.js web/opt/session-store.js web/opt/package-check.js

check:
	$(NODE) tests/neutral-check.js
	$(NODE) -e "for (const f of process.argv.slice(1)) require(require('path').resolve(f))" $(NODE_MODULES)

.PHONY: check
