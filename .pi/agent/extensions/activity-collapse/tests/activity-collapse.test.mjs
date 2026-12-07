import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

function findPi() {
  if (process.env.PI_PACKAGE_ROOT) return process.env.PI_PACKAGE_ROOT;
  try {
    return path.dirname(
      path.dirname(createRequire(import.meta.url).resolve("@earendil-works/pi-coding-agent")),
    );
  } catch {}
  let executable;
  try {
    executable = execFileSync("volta", ["which", "pi"], { encoding: "utf8" }).trim();
  } catch {
    executable = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
  }
  let root = path.dirname(realpathSync(executable));
  while (!existsSync(path.join(root, "package.json"))) {
    const parent = path.dirname(root);
    if (parent === root) {
      throw new Error("Set PI_PACKAGE_ROOT to your installed pi-coding-agent directory.");
    }
    root = parent;
  }
  return root;
}

const root = findPi();
const requirePi = createRequire(path.join(root, "package.json"));
const { createJiti } = await import(pathToFileURL(requirePi.resolve("jiti")));
const tui = await import(pathToFileURL(requirePi.resolve("@earendil-works/pi-tui")));
const piPkg = await import(pathToFileURL(path.join(root, "dist/index.js")));
const themeModule = await import(
  pathToFileURL(path.join(root, "dist/modes/interactive/theme/theme.js"))
);
themeModule.initTheme("dark", false);

const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-ai": path.join(root, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
    "@earendil-works/pi-tui": requirePi.resolve("@earendil-works/pi-tui"),
    "@earendil-works/pi-coding-agent": path.join(root, "dist/index.js"),
  },
});

const grouping = await jiti.import(fileURLToPath(new URL("../grouping.ts", import.meta.url)));
const { default: extension } = await jiti.import(
  fileURLToPath(new URL("../index.ts", import.meta.url)),
);
const { installAssistantPanels } = await jiti.import(
  fileURLToPath(new URL("../../compact-output/assistant-panels.ts", import.meta.url)),
);

const {
  AssistantMessageComponent,
  InteractiveMode,
  ToolExecutionComponent,
  UserMessageComponent,
  getMarkdownTheme,
} = piPkg;
const { Container, Spacer, stripTerminalSequences } = tui;

const plainTheme = {
  fg: (_color, value) => value,
  bg: (_color, value) => value,
  bold: (value) => value,
  italic: (value) => value,
};

function makeAssistant(content, options = {}) {
  const message = {
    role: "assistant",
    content,
    stopReason: options.stopReason ?? "stop",
    errorMessage: options.errorMessage,
  };
  const comp = new AssistantMessageComponent(
    undefined,
    options.hideThinkingBlock ?? true,
    getMarkdownTheme(),
    options.hiddenThinkingLabel ?? "Thinking...",
    options.outputPad ?? 0,
  );
  comp.updateContent(message, options.isStreaming ?? false);
  return comp;
}

function makeTool(name, id, args, options = {}) {
  let renderCalls = 0;
  const fakeUi = {
    requestRender() {
      renderCalls++;
    },
    get renderCalls() {
      return renderCalls;
    },
  };
  const toolDef = options.toolDefinition ?? {
    renderShell: "self",
    renderCall(_args, _theme, ctx) {
      return {
        render: () => [
          `[tool:${name}:${ctx.expanded ? "expanded" : "collapsed"}]`,
          ...(ctx.expanded && options.resultText ? [`output:${options.resultText}`] : []),
        ],
        invalidate() {},
      };
    },
    renderResult() {
      return { render: () => [], invalidate() {} };
    },
  };
  const comp = new ToolExecutionComponent(
    name,
    id,
    args,
    { showImages: false, outputPad: options.outputPad ?? 0 },
    toolDef,
    fakeUi,
    process.cwd(),
  );
  if (options.running) {
    comp.markExecutionStarted();
  } else {
    comp.updateResult({
      content: [{ type: "text", text: options.resultText ?? "ok" }],
      isError: options.isError ?? false,
    });
  }
  return comp;
}

function plainLines(component, width = 100) {
  return component.render(width).map((line) => stripTerminalSequences(line).trimEnd());
}

function clickAt(container, y, width = 100, x = 2) {
  const rendered = container.render(width);
  return container.handleMouse({
    type: "click",
    button: "left",
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height: rendered.length,
    shift: false,
    alt: false,
    ctrl: false,
  });
}

test("summarizeActivity matches screenshot example and grammar rules", () => {
  const items = [
    { kind: "thinking", key: "t1", text: "plan", isStreaming: false, outputPad: 0 },
    { kind: "tool", key: "c1", toolName: "codemode", args: {}, isRunning: false, isError: false, outputPad: 0 },
    { kind: "tool", key: "b1", toolName: "bash", args: { command: "rg foo" }, isRunning: false, isError: false, outputPad: 0 },
    { kind: "thinking", key: "t2", text: "more", isStreaming: false, outputPad: 0 },
    { kind: "tool", key: "r1", toolName: "read", args: { path: "a.py" }, isRunning: false, isError: false, outputPad: 0 },
    { kind: "tool", key: "r2", toolName: "read", args: { path: "b.go" }, isRunning: false, isError: false, outputPad: 0 },
    { kind: "tool", key: "c2", toolName: "codemode", args: {}, isRunning: false, isError: false, outputPad: 0 },
  ];
  assert.deepEqual(grouping.summarizeActivity(items), {
    text: "Ran 1 command, read 2 files, and used 2 other tools",
    errorCount: 0,
    isActive: false,
  });

  // Only other tools: no "other" word.
  assert.equal(
    grouping.summarizeActivity([
      { kind: "tool", key: "c1", toolName: "codemode", args: {}, isRunning: false, isError: false, outputPad: 0 },
    ]).text,
    "Used 1 tool",
  );
  assert.equal(
    grouping.summarizeActivity([
      { kind: "tool", key: "c1", toolName: "codemode", args: {}, isRunning: true, isError: false, outputPad: 0 },
    ]).text,
    "Using 1 tool…",
  );

  // Two categories: "and" without comma.
  assert.equal(
    grouping.summarizeActivity([
      { kind: "tool", key: "b1", toolName: "bash", args: {}, isRunning: false, isError: false, outputPad: 0 },
      { kind: "tool", key: "e1", toolName: "edit", args: {}, isRunning: false, isError: false, outputPad: 0 },
      { kind: "tool", key: "e2", toolName: "edit", args: {}, isRunning: false, isError: false, outputPad: 0 },
    ]).text,
    "Ran 1 command and edited 2 files",
  );

  // Thinking only: streaming vs finished.
  assert.deepEqual(
    grouping.summarizeActivity([
      { kind: "thinking", key: "t1", text: "hmm", isStreaming: true, outputPad: 0 },
    ]),
    { text: "Thinking…", errorCount: 0, isActive: true },
  );
  assert.deepEqual(
    grouping.summarizeActivity([
      { kind: "thinking", key: "t1", text: "hmm", isStreaming: false, outputPad: 0 },
    ]),
    { text: "Thought", errorCount: 0, isActive: false },
  );

  // Trailing thinking after completed tools.
  assert.equal(
    grouping.summarizeActivity([
      { kind: "tool", key: "r1", toolName: "read", args: {}, isRunning: false, isError: false, outputPad: 0 },
      { kind: "thinking", key: "t2", text: "next", isStreaming: true, outputPad: 0 },
    ]).text,
    "Read 1 file · thinking…",
  );

  // Error counting.
  assert.equal(
    grouping.summarizeActivity([
      { kind: "tool", key: "b1", toolName: "bash", args: {}, isRunning: false, isError: true, outputPad: 0 },
    ]).errorCount,
    1,
  );
});

test("collapses multi-turn thinking and tool calls between user and assistant messages", () => {
  const installed = grouping.installActivityCollapse(() => plainTheme);
  try {
    const chat = new Container();
    chat.addChild(new UserMessageComponent("Investigate connection_error", getMarkdownTheme(), 0));
    chat.addChild(
      makeAssistant([
        { type: "thinking", thinking: "Let me search for connection_error." },
        { type: "toolCall", id: "1", name: "codemode", arguments: { code: "return 1;" } },
        { type: "toolCall", id: "2", name: "bash", arguments: { command: 'rg -n "connection_error" integrations-core' } },
      ]),
    );
    chat.addChild(makeTool("codemode", "1", { code: "return 1;" }));
    chat.addChild(makeTool("bash", "2", { command: 'rg -n "connection_error" integrations-core' }));
    chat.addChild(
      makeAssistant([
        { type: "thinking", thinking: "Now read the consumer and configs writer." },
        { type: "toolCall", id: "3", name: "read", arguments: { path: "integrations-core/kafka_consumer.py" } },
        { type: "toolCall", id: "4", name: "read", arguments: { path: "/Users/me/dsm-kafka-configs-writer/main.go" } },
        { type: "toolCall", id: "5", name: "codemode", arguments: { code: "return 2;" } },
      ]),
    );
    chat.addChild(makeTool("read", "3", { path: "integrations-core/kafka_consumer.py" }, { resultText: "py contents" }));
    chat.addChild(makeTool("read", "4", { path: "/Users/me/dsm-kafka-configs-writer/main.go" }, { resultText: "go contents" }));
    chat.addChild(makeTool("codemode", "5", { code: "return 2;" }));
    chat.addChild(
      makeAssistant([
        { type: "thinking", thinking: "I have the full answer." },
        { type: "text", text: "Here is what I found." },
      ]),
    );

    // Collapsed by default.
    const collapsed = plainLines(chat, 100);
    assert.ok(collapsed.includes(" Ran 1 command, read 2 files, and used 2 other tools"));
    assert.ok(collapsed.some((l) => l.includes("Here is what I found.")));
    assert.ok(!collapsed.some((l) => l.includes("Shell")));
    assert.ok(!collapsed.some((l) => l.includes("Thinking")));

    // Click header to expand steps.
    const headerY = collapsed.indexOf(" Ran 1 command, read 2 files, and used 2 other tools");
    assert.ok(headerY >= 0);
    const clickRes = clickAt(chat, headerY, 100);
    assert.equal(clickRes?.handled, true);

    const expanded = plainLines(chat, 100);
    const startIdx = expanded.indexOf(" Ran 1 command, read 2 files, and used 2 other tools");
    assert.ok(startIdx >= 0);
    assert.deepEqual(expanded.slice(startIdx, startIdx + 9), [
      " Ran 1 command, read 2 files, and used 2 other tools",
      "│   Thinking",
      "│   Codemode",
      '│   Shell rg -n "connection_error" integrations-core',
      "│   Thinking",
      "│   Read integrations-core/kafka_consumer.py",
      "│   Read /Users/me/dsm-kafka-configs-writer/main.go",
      "│   Codemode",
      "│   Thinking",
    ]);
    assert.ok(expanded.some((l) => l.includes("Here is what I found.")));

    // Click individual Thinking row to reveal thinking text.
    clickAt(chat, startIdx + 1, 100);
    const withThinking = plainLines(chat, 100);
    assert.ok(withThinking.some((l) => l.includes("│    Let me search for connection_error.")));

    // Click individual Read row to reveal tool details.
    const readY = withThinking.indexOf("│   Read integrations-core/kafka_consumer.py");
    assert.ok(readY >= 0);
    clickAt(chat, readY, 100);
    const withTool = plainLines(chat, 100);
    assert.ok(withTool.some((l) => l.includes("│    [tool:read:expanded]")));
    assert.ok(withTool.some((l) => l.includes("│    output:py contents")));

    // Click header again to collapse back to one line.
    clickAt(chat, startIdx, 100);
    const recollapsed = plainLines(chat, 100);
    assert.ok(recollapsed.includes(" Ran 1 command, read 2 files, and used 2 other tools"));
    assert.ok(!recollapsed.some((l) => l.includes("│   Thinking")));
  } finally {
    installed.dispose();
  }
});

test("updates live as thinking and tools stream and preserves expanded state", () => {
  const installed = grouping.installActivityCollapse(() => plainTheme);
  try {
    const chat = new Container();
    chat.addChild(new UserMessageComponent("Check files", getMarkdownTheme(), 0));

    // Step 1: assistant starts streaming thinking.
    const turn1 = makeAssistant([{ type: "thinking", thinking: "Starting..." }], { isStreaming: true });
    chat.addChild(turn1);
    let lines = plainLines(chat, 80);
    assert.ok(lines.includes(" Thinking…"));

    // User expands the group while it is streaming!
    const headerY = lines.indexOf(" Thinking…");
    clickAt(chat, headerY, 80);
    lines = plainLines(chat, 80);
    assert.ok(lines.includes(" Thinking…"));
    assert.ok(lines.includes("│   Thinking…"));

    // Step 2: tool call starts streaming/running.
    turn1.updateContent(
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Starting..." },
          { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls -la" } },
        ],
      },
      true,
    );
    const bashTool = makeTool("bash", "t1", { command: "ls -la" }, { running: true });
    chat.addChild(bashTool);

    lines = plainLines(chat, 80);
    // Group MUST stay expanded across live updates!
    assert.ok(lines.includes(" Running 1 command…"));
    assert.ok(lines.includes("│   Shell ls -la …"));

    // Step 3: tool finishes, turn 2 starts thinking, then streams answer text.
    turn1.updateContent(
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Starting..." },
          { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls -la" } },
        ],
      },
      false,
    );
    bashTool.updateResult({ content: [{ type: "text", text: "file.txt" }], isError: false }, false);

    const turn2 = makeAssistant([{ type: "thinking", thinking: "Almost done." }], { isStreaming: true });
    chat.addChild(turn2);
    lines = plainLines(chat, 80);
    assert.ok(lines.includes(" Ran 1 command · thinking…"));

    // Text starts streaming -> group finalizes, text renders right below.
    turn2.updateContent(
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Almost done." },
          { type: "text", text: "Found file.txt." },
        ],
      },
      true,
    );
    lines = plainLines(chat, 80);
    assert.ok(lines.includes(" Ran 1 command"));
    assert.ok(lines.some((l) => l.includes("Found file.txt.")));
  } finally {
    installed.dispose();
  }
});

test("splits assistant messages containing text between two activity groups", () => {
  const installed = grouping.installActivityCollapse(() => plainTheme);
  try {
    const chat = new Container();
    chat.addChild(
      makeAssistant([
        { type: "thinking", thinking: "First thought" },
        { type: "text", text: "Checking step one." },
        { type: "thinking", thinking: "Second thought" },
        { type: "toolCall", id: "r1", name: "read", arguments: { path: "foo.ts" } },
      ]),
    );
    chat.addChild(makeTool("read", "r1", { path: "foo.ts" }));
    chat.addChild(makeAssistant([{ type: "text", text: "All done." }]));

    const lines = plainLines(chat, 80);
    const idxThought = lines.indexOf(" Thought");
    const idxMidText = lines.findIndex((l) => l.includes("Checking step one."));
    const idxRead = lines.indexOf(" Read 1 file");
    const idxFinalText = lines.findIndex((l) => l.includes("All done."));

    assert.ok(idxThought >= 0, "first thinking group present");
    assert.ok(idxMidText > idxThought, "intermediate text follows first group");
    assert.ok(idxRead > idxMidText, "second activity group follows intermediate text");
    assert.ok(idxFinalText > idxRead, "final text follows second group");
  } finally {
    installed.dispose();
  }
});

test("preserves error notices on failed assistant messages", () => {
  const installed = grouping.installActivityCollapse(() => plainTheme);
  try {
    const chat = new Container();
    chat.addChild(
      makeAssistant([{ type: "thinking", thinking: "Trying..." }], {
        stopReason: "error",
        errorMessage: "Rate limited",
      }),
    );

    const lines = plainLines(chat, 80);
    assert.ok(lines.includes(" Thought"));
    assert.ok(lines.some((l) => l.includes("Error: Rate limited")));
  } finally {
    installed.dispose();
  }
});

test("composes with compact-output AssistantTextPanel", () => {
  const disposePanels = installAssistantPanels(() => plainTheme);
  const installed = grouping.installActivityCollapse(() => plainTheme);
  try {
    const chat = new Container();
    chat.addChild(
      makeAssistant([
        { type: "thinking", thinking: "Checking panel" },
        { type: "text", text: "Panel answer" },
      ]),
    );

    const lines = plainLines(chat, 80);
    assert.ok(lines.includes(" Thought"));
    assert.ok(lines.some((l) => l.includes("Panel answer")));
  } finally {
    installed.dispose();
    disposePanels();
  }
});

test("Ctrl+O cycles collapsed -> steps -> details -> collapsed and dispose restores prototypes", () => {
  const origRender = Container.prototype.render;
  const origMouse = Container.prototype.handleMouse;
  const origToggle = InteractiveMode.prototype.toggleToolOutputExpansion;
  const origSetExpanded = InteractiveMode.prototype.setToolsExpanded;

  const installed = grouping.installActivityCollapse(() => plainTheme);
  try {
    const chat = new Container();
    chat.addChild(makeTool("read", "1", { path: "a.ts" }, { resultText: "hello world" }));
    chat.addChild(makeAssistant([{ type: "text", text: "Done." }]));

    const statuses = [];
    const fakeMode = {
      chatContainer: chat,
      toolOutputExpanded: false,
      loadedResourcesContainer: new Container(),
      pendingMessagesContainer: new Container(),
      ui: { requestRender() {} },
      showStatus(msg) {
        statuses.push(msg);
      },
    };

    // Initial: collapsed.
    assert.ok(plainLines(chat, 80).includes(" Read 1 file"));

    // Press 1: steps.
    InteractiveMode.prototype.toggleToolOutputExpansion.call(fakeMode);
    let lines = plainLines(chat, 80);
    assert.equal(installed.controller.getMode(), "steps");
    assert.ok(lines.includes(" Read 1 file"));
    assert.ok(lines.includes("│   Read a.ts"));
    assert.ok(!lines.some((l) => l.includes("hello world")));

    // Press 2: details.
    InteractiveMode.prototype.toggleToolOutputExpansion.call(fakeMode);
    lines = plainLines(chat, 80);
    assert.equal(installed.controller.getMode(), "details");
    assert.ok(lines.some((l) => l.includes("hello world")));

    // Press 3: collapsed.
    InteractiveMode.prototype.toggleToolOutputExpansion.call(fakeMode);
    lines = plainLines(chat, 80);
    assert.equal(installed.controller.getMode(), "collapsed");
    assert.ok(lines.includes(" Read 1 file"));
    assert.ok(statuses.length >= 3);

    // Disable grouping -> native tool rendering returns immediately.
    installed.controller.setEnabled(false);
    lines = plainLines(chat, 80);
    assert.ok(lines.some((l) => l.includes("[tool:read:collapsed]")));
    assert.ok(!lines.includes(" Read 1 file"));
  } finally {
    installed.dispose();
  }

  assert.equal(Container.prototype.render, origRender);
  assert.equal(Container.prototype.handleMouse, origMouse);
  assert.equal(InteractiveMode.prototype.toggleToolOutputExpansion, origToggle);
  assert.equal(InteractiveMode.prototype.setToolsExpanded, origSetExpanded);
});

test("shows error badges, truncates long commands to width, and respects outputPad", () => {
  const installed = grouping.installActivityCollapse(() => plainTheme);
  try {
    const chat = new Container();
    chat.addChild(
      makeTool(
        "bash",
        "b1",
        {
          command:
            'rg -n "connection_error" /Users/christopher.henn/dd/integrations-core/kafka_consumer /Users/christopher.henn/go/src/github.com/DataDog/dd-source/domains/data-streams-monitoring',
        },
        { isError: true, outputPad: 2 },
      ),
    );
    chat.addChild(makeTool("read", "r1", { path: "foo.ts", offset: 10, limit: 20 }, { outputPad: 2 }));

    const collapsed = plainLines(chat, 60);
    assert.ok(collapsed.includes("   Ran 1 command and read 1 file [1 error]"));
    for (const line of collapsed) {
      assert.ok(tui.visibleWidth(line) <= 60, `line exceeded width 60: ${line}`);
    }

    installed.controller.setMode("steps");
    const expanded = plainLines(chat, 60);
    assert.ok(expanded.includes("   Ran 1 command and read 1 file"));
    const shellLine = expanded.find((l) => l.includes("Shell"));
    assert.ok(shellLine && shellLine.startsWith("  │   Shell "));
    assert.ok(shellLine.endsWith("…"));
    assert.ok(expanded.includes("  │   Read foo.ts:10-29"));
    for (const line of expanded) {
      assert.ok(tui.visibleWidth(line) <= 60, `expanded line exceeded width 60: ${line}`);
    }
  } finally {
    installed.dispose();
  }
});

test("ignores whitespace-only thinking blocks and handles chatContainer.clear() cleanly", () => {
  const installed = grouping.installActivityCollapse(() => plainTheme);
  try {
    const chat = new Container();
    chat.addChild(
      makeAssistant([
        { type: "thinking", thinking: "   \n  " },
        { type: "text", text: "Direct answer." },
      ]),
    );

    let lines = plainLines(chat, 80);
    assert.ok(!lines.some((l) => l.includes("Thought") || l.includes("Thinking")));
    assert.ok(lines.some((l) => l.includes("Direct answer.")));

    // Simulate /new or /compact clearing chatContainer.
    chat.clear();
    chat.addChild(makeTool("write", "w1", { path: "out.txt", content: "hi" }));
    lines = plainLines(chat, 80);
    assert.ok(lines.includes(" Wrote 1 file"));
  } finally {
    installed.dispose();
  }
});

test("uses muted color for collapsed summary text and text color when expanded", () => {
  const tokens = [];
  const trackingTheme = {
    ...plainTheme,
    fg(color, value) {
      tokens.push([color, value]);
      return value;
    },
  };
  const installed = grouping.installActivityCollapse(() => trackingTheme);
  try {
    const chat = new Container();
    chat.addChild(makeTool("codemode", "1", {}));
    chat.addChild(makeTool("codemode", "2", {}));

    chat.render(80);
    assert.ok(tokens.some(([color, value]) => color === "muted" && value === ""));
    assert.ok(tokens.some(([color, value]) => color === "muted" && value === "Used 2 tools"));

    tokens.length = 0;
    installed.controller.setMode("steps");
    chat.render(80);
    assert.ok(tokens.some(([color, value]) => color === "muted" && value === ""));
    assert.ok(tokens.some(([color, value]) => color === "text" && value === "Used 2 tools"));
  } finally {
    installed.dispose();
  }
});

test("extension registers command, shortcut, and lifecycle hooks", async () => {
  const handlers = new Map();
  const commands = new Map();
  const shortcuts = new Map();
  const notifications = [];

  const pi = {
    on(event, fn) {
      handlers.set(event, fn);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    registerShortcut(key, def) {
      shortcuts.set(key, def);
    },
  };

  extension(pi);
  assert.ok(handlers.has("session_start"));
  assert.ok(handlers.has("session_shutdown"));
  assert.ok(commands.has("activity"));
  assert.ok(shortcuts.has("ctrl+shift+o"));

  const ctx = {
    mode: "tui",
    ui: {
      theme: plainTheme,
      notify(msg) {
        notifications.push(msg);
      },
    },
  };

  handlers.get("session_start")({}, ctx);
  try {
    await commands.get("activity").handler("steps", ctx);
    assert.equal(notifications.at(-1), "Activity: steps");

    shortcuts.get("ctrl+shift+o").handler(ctx);
    assert.equal(notifications.at(-1), "Activity: collapsed");

    await commands.get("activity").handler("off", ctx);
    assert.equal(notifications.at(-1), "Activity grouping disabled");

    await commands.get("activity").handler("on", ctx);
    assert.equal(notifications.at(-1), "Activity grouping enabled (collapsed)");
  } finally {
    handlers.get("session_shutdown")({}, ctx);
  }
});
