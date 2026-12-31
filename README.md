# Gene Visualizer

A local web workspace for inspecting Gene values and programs, with optional editing and a live VM debugger. The browser uses a persistent WebSocket; the Gene reader supplies the structure and exact source spans. Opening a program never runs it.

## Start

You need Node.js 22+, a native C toolchain with SQLite development libraries, and the companion `gene-exp` checkout (a sibling directory by default; override with `GENE_EXP_DIR`). The debugger targets the POSIX Gene VM build.

```sh
cd ~/gene-workspace/visualization
npm ci
npm run build
npm start
```

Open the full local URL printed by the host. The URL includes a private connection token. The demo program and a separate data document are included. Share your own files by repeating `--data PATH` or `--program PATH`; only explicitly shared documents are browsable. Specify `--port PORT` to reuse a fixed port.

- **Browse:** select a node or source range to highlight it in both panes. Use the path bar to focus ancestors, enter another segment, or choose a sibling. Path edits are navigation, not file edits. SVG/D3 is the default view; switch to Three.js to inspect the same graph with depth (WebGL2 required).
- **Restore:** the host remembers each target's selection, expansions, pins and viewport in `~/.gene-visualization/views.json` (override with `--cache PATH` or `GENE_VIS_CACHE`). Restarting opens the last shared target; `Reset view` clears just its preferences. The cache is not part of your Gene project.
- **Edit:** run `npm start -- --edit` to opt in. Edit the draft as source or replace a selected form/value through the inspector. Invalid drafts don't replace the last valid tree. Review before saving. Changes are checked against the opened revision; save never runs code.

## Debug a program

```sh
npm start -- --debug --program examples/point.gene
```

Select **Launch** to start a run paused at its first debuggable expression. To attach instead, start a program independently with debugging enabled:

```sh
../gene-exp/build/gene run --debug /absolute/path/to/server.gene -- app-args
```

Use **Attach** in the browser and choose that run. It carries on until you pause it or hit a breakpoint. `--debug` exposes a same-user local Unix socket under `~/.gene-debug` (`GENE_DEBUG_DIR` overrides it for both the visualizer and Gene). Ordinary runs are not discoverable. Do not forward or share the web URL/token; debugger sessions can inspect values and pause programs. Use only trusted targets. Browser clients share the privileges of this local host; it is not a remote debugging service.

Toggle a UI breakpoint on a source expression or add `(breakpoint)` in Gene source. The latter is inert without an attached controller. Inspect the stack and captured bindings, Step Into/Over/Out, or Continue with an adjustable per-expression delay. Controls are applied at VM expression boundaries. A blocking native call cannot be stopped until it returns. Launch or Attach never reloads the running source from disk; breakpoint offsets refer to the running revision. Detach or browser disconnect releases debugger pauses without killing the run.

Replay is a browser cursor over a bounded list of observations, not a process rewind. It never runs an expression or repeats a side effect. The history starts at attachment (or launch), is lost on detach or exit, and is never written to the view cache. The first runtime viewer is VM-focused: native code/fibers outside the instrumented coverage are not traceable, and an inspected preview isn't a full heap snapshot or a data-provenance guarantee.

## Checks

`npm test` runs the WebSocket document and debugger integration tests against the native Gene build. To run browser checks, install Chromium with `npx playwright install chromium` or point `CHROME_PATH` to a compatible Chrome binary, then use `npm run test:browser`.
