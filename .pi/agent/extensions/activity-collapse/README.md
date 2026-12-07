# Activity collapse

A rendering-only Pi extension that collapses all thinking blocks and tool calls between user-visible messages into a single live-updating summary row as they happen. Model-facing messages, tool execution, and session data are unchanged.

## Behavior

- **Collapsed (default)**: consecutive thinking blocks and tool calls between user messages and assistant text messages collapse into a single summary line:

  ```
   Ran 1 command, read 2 files, and used 2 other tools
  ```

  While turns are streaming or tools are running, the summary updates live in place (`Thinking…`, `Running 1 command…`, `Ran 1 command, read 2 files…`, `Ran 1 command · thinking…`).

- **Expanded steps**: shows a vertical rail with each thinking block and tool call in chronological order:

  ```
   Ran 1 command, read 2 files, and used 2 other tools
  │   Thinking
  │   Codemode
  │   Shell rg -n "connection_error" ...
  │   Thinking
  │   Read integrations-core/kafka_consumer/...
  │   Read /Users/christopher.henn/go/src/...
  │   Codemode
  ```

- **Expanded details**: expands individual thinking text and tool execution outputs indented under the rail. Works with both Pi's built-in tool renderers and `compact-output`.

## Controls

- **Mouse (fullscreen mode)**:
  - Click a group's summary header to toggle between collapsed and expanded steps.
  - Click any step row inside an expanded group to toggle that step's thinking text or tool output.
  - Click inside an expanded tool body to interact with its own controls (e.g. `compact-output` sections).
- **`Ctrl+O`**: cycles through `collapsed` → `steps` → `details` → `collapsed` when activity groups are present.
- **`Ctrl+Shift+O`**: quickly toggles between `collapsed` and `steps`.
- **`/activity [toggle|collapsed|steps|details|on|off]`**: jump directly to any view mode or disable grouping.

## Architecture

Pi does not expose a transcript-grouping API, so `grouping.ts` installs a reversible compatibility shim on `Container.prototype` (`render` / `handleMouse`) and `InteractiveMode.prototype` (`toggleToolOutputExpansion` / `setToolsExpanded`). It virtualizes `chatContainer` rendering without mutating `chatContainer.children`, so Pi's streaming, reload, compaction, and other rendering extensions (such as `compact-output`) remain intact. Non-TUI modes are untouched, and unloading or `/reload` restores native rendering cleanly.

## Install

From the dotfiles repository:

```sh
ln -s "$PWD/.pi/agent/extensions/activity-collapse" ~/.pi/agent/extensions/activity-collapse
```

Run `/reload` in Pi.

To try it without installation:

```sh
pi -e ./.pi/agent/extensions/activity-collapse/index.ts
```

## Tests

```sh
node --test .pi/agent/extensions/activity-collapse/tests/activity-collapse.test.mjs
```
