import assert from "node:assert/strict";
import { setImmediate as nextTick, setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import extension from "../.pi/agent/extensions/session-title.ts";

function harness(t, options = {}) {
  const handlers = new Map();
  const titles = [];
  const names = [];
  const notices = [];
  const requests = [];
  const model = { provider: "test", id: "title-model", reasoning: true };
  const ctx = {
    mode: options.mode ?? "tui",
    cwd: options.cwd ?? "/work/dotfiles",
    model: options.noModel ? undefined : model,
    sessionManager: { getBranch: () => options.entries ?? [] },
    ui: {
      setTitle: (title) => titles.push(title),
      notify: (message, level) => notices.push({ message, level }),
    },
    modelRegistry: {
      find: (provider, id) => options.models?.find((m) => m.provider === provider && m.id === id),
      hasConfiguredAuth: (m) => m.auth !== false,
      streamSimple: (selected, context, config) => {
        if (options.throwOnRequest) throw new Error("setup failed");
        const request = { selected, context, config };
        requests.push(request);
        return { result: () => new Promise((resolve, reject) => Object.assign(request, {
          resolve: (text, stopReason = "stop", errorMessage) => resolve({ stopReason, errorMessage, content: [{ type: "text", text }] }),
          reject,
        })) };
      },
    },
  };
  extension({
    on: (name, handler) => handlers.set(name, handler),
    setSessionName: (name) => {
      names.push(name);
      // Renaming triggers a default terminal-title write as well as the hook.
      handlers.get("session_info_changed")?.({ name }, ctx);
      titles.push(`π - ${name} - dotfiles`);
    },
  });
  const emit = (event, payload = {}) => handlers.get(event)?.(payload, ctx);
  const input = (text, extra = {}) => emit("input", { text, source: "interactive", ...extra });
  emit("session_start");
  t.after(() => emit("session_shutdown"));
  return { titles, names, notices, requests, ctx, emit, input };
}

const message = (role, content) => ({ type: "message", message: { role, content } });
const body = (request) => JSON.parse(request.context.messages[0].content[0].text);

test("startup is only the directory, even after Pi overwrites the title while binding", async (t) => {
  const h = harness(t);
  assert.deepEqual(h.titles, ["dotfiles"]);
  h.titles.push("π - Saved name - dotfiles");
  h.emit("resources_discover");
  await delay(10);
  assert.equal(h.titles.at(-1), "dotfiles");
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.names, []);
});

test("each prompt returns immediately and updates the terminal title and session name in the background", async (t) => {
  const h = harness(t);
  assert.equal(h.input("Create a terminal title extension"), undefined);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.titles, ["dotfiles"]);
  assert.deepEqual(h.names, []);
  assert.match(h.requests[0].context.systemPrompt, /fewer than 30/);
  // GPT-6.x rejects "minimal" with a 400 instead of generating a title.
  assert.equal(h.requests[0].config.reasoning, "low");
  h.requests[0].resolve("Terminal title extension");
  await nextTick();
  assert.equal(h.titles.at(-1), "Terminal title extension");
  assert.equal(h.input("Now add tests"), undefined);
  assert.equal(h.requests.length, 2);
  assert.equal(body(h.requests[1]).previousTitle, "Terminal title extension");
  h.requests[1].resolve("Test terminal titles");
  await nextTick();
  assert.equal(h.titles.at(-1), "Test terminal titles");
  await delay(10);
  assert.equal(h.titles.at(-1), "Test terminal titles");
  assert.deepEqual(h.names, ["Terminal title extension", "Test terminal titles"]);
});

test("recent user/assistant context disambiguates follow-ups; thinking, tools and images stay out", (t) => {
  const h = harness(t, { entries: [
    message("user", "Build a title extension"),
    message("assistant", [{ type: "thinking", thinking: "private" }, { type: "text", text: "Shall I test it?" },
      { type: "toolCall", name: "bash", arguments: { command: "secret" } }]),
    message("toolResult", [{ type: "text", text: "secret tool output" }]),
    message("user", [{ type: "image", data: "secret image" }, { type: "text", text: "Focus on races" }]),
  ] });
  h.input("yes please");
  assert.deepEqual(body(h.requests[0]).recentConversation,
    ["user: Build a title extension", "assistant: Shall I test it?", "user: Focus on races"]);
  assert.equal(body(h.requests[0]).latestUserPrompt, "yes please");
});

test("history and latest prompt are bounded, and old pre-compaction history is excluded", (t) => {
  const entries = [message("user", "obsolete history"),
    { type: "compaction", summary: "Implement title extension" },
    message("assistant", "Ready to test")];
  const h = harness(t, { entries });
  h.input("go ahead");
  assert.deepEqual(body(h.requests[0]).recentConversation,
    ["Earlier summary: Implement title extension", "assistant: Ready to test"]);
  entries.push(...Array.from({ length: 50 }, () => message("user", "x".repeat(10000))));
  h.input("y".repeat(20000));
  const prompt = body(h.requests[1]);
  assert.equal(prompt.latestUserPrompt.length, 4000);
  assert.ok(prompt.recentConversation.join("").length <= 6000);
});

test("steering and queued follow-ups cancel stale requests; late results cannot win", async (t) => {
  const h = harness(t);
  h.input("first");
  h.input("steer", { streamingBehavior: "steer" });
  assert.equal(h.requests[0].config.signal.aborted, true);
  h.input("follow up", { streamingBehavior: "followUp" });
  assert.equal(h.requests[1].config.signal.aborted, true);
  h.requests[2].resolve("Current goal");
  await nextTick();
  h.requests[0].resolve("Old goal");
  h.requests[1].resolve("Also old");
  await nextTick();
  assert.equal(h.titles.at(-1), "Current goal");
  assert.deepEqual(h.names, ["Current goal"]);
  assert.deepEqual(h.notices, []);
});

test("shutdown cancels requests and deferred writes, even if a provider ignores abort", async (t) => {
  const h = harness(t);
  h.input("first");
  h.emit("session_shutdown");
  assert.equal(h.requests[0].config.signal.aborted, true);
  const count = h.titles.length;
  h.requests[0].resolve("Too late");
  await delay(10);
  assert.equal(h.titles.length, count);
  assert.deepEqual(h.names, []);
  assert.deepEqual(h.notices, []);
});

test("reload, new/resumed sessions, forks and tree navigation reset stale titles and requests", async (t) => {
  const h = harness(t);
  for (const reason of ["reload", "new", "resume", "fork", "tree"]) {
    h.input("old prompt");
    const oldRequest = h.requests.at(-1);
    if (reason === "tree") h.emit("session_tree");
    else h.emit("session_start", { reason });
    assert.equal(oldRequest.config.signal.aborted, true);
    oldRequest.resolve("Wrong session");
    await nextTick();
    assert.equal(h.titles.at(-1), "dotfiles");
    assert.deepEqual(h.names, []);
  }
});

test("directory-only resets preserve the last generated session name", async (t) => {
  const h = harness(t);
  h.input("fix title");
  h.requests[0].resolve("Fix terminal titles");
  await nextTick();
  for (const reason of ["reload", "new", "resume", "fork", "tree"]) {
    if (reason === "tree") h.emit("session_tree");
    else h.emit("session_start", { reason });
    await delay(5);
    assert.equal(h.titles.at(-1), "dotfiles");
    assert.deepEqual(h.names, ["Fix terminal titles"]);
  }
});

test("/name's default title cannot replace the generated terminal title", async (t) => {
  const h = harness(t);
  h.input("fix titles");
  h.requests[0].resolve("Fix terminal titles");
  await nextTick();
  h.titles.push("π - Manual name - dotfiles");
  h.emit("session_info_changed", { name: "Manual name" });
  await delay(10);
  assert.equal(h.titles.at(-1), "Fix terminal titles");
});

test("model failures, empty output and abort results retain the previous title and allow retry", async (t) => {
  const h = harness(t);
  for (const stopReason of ["error", "aborted", "stop"]) {
    h.input("try");
    h.requests.at(-1).resolve(stopReason === "stop" ? "  \n  " : "Failure", stopReason);
    await nextTick();
    assert.equal(h.titles.at(-1), "dotfiles");
    assert.deepEqual(h.names, []);
  }
  h.input("try again");
  h.requests.at(-1).reject(new Error("network unavailable"));
  await nextTick();
  assert.equal(h.titles.at(-1), "dotfiles");
  h.input("recover");
  h.requests.at(-1).resolve("Recovered");
  await nextTick();
  assert.equal(h.titles.at(-1), "Recovered");
});

test("provider errors are visible once until recovery, without blocking input", async (t) => {
  const h = harness(t);
  const error = "Unsupported value: 'minimal' is not supported with gpt-6.1-sol";
  for (let i = 0; i < 2; i++) {
    assert.equal(h.input("fix title"), undefined);
    h.requests.at(-1).resolve("", "error", error);
    await nextTick();
  }
  assert.deepEqual(h.notices, [{ message: `Terminal title update failed: ${error}`, level: "warning" }]);
  h.input("recover");
  h.requests.at(-1).resolve("Fix terminal titles");
  await nextTick();
  h.input("next failure");
  h.requests.at(-1).reject(new Error("network unavailable"));
  await nextTick();
  assert.equal(h.notices.length, 2);
  assert.match(h.notices[1].message, /network unavailable/);
});

test("synchronous provider setup failures do not escape the input handler", async (t) => {
  const h = harness(t, { throwOnRequest: true });
  assert.doesNotThrow(() => h.input("first"));
  await nextTick();
  assert.equal(h.titles.at(-1), "dotfiles");
});

test("titles are single-line, unquoted, terminal-safe, and shorter than 80 characters", async (t) => {
  const h = harness(t);
  for (const [raw, expected] of [
    ['\n Title: "Fix terminal titles."\nExplanation', "Fix terminal titles"],
    ["\x1b[31mSafe\x1b[0m\x07 title\x1b]2;injected\x07", "Safe title"],
    ["\u202eHidden\u009c title", "Hidden title"],
    ["a".repeat(120), "a".repeat(78) + "…"],
    ["a".repeat(77) + "😀".repeat(10), "a".repeat(77) + "…"],
  ]) {
    h.input("prompt");
    h.requests.at(-1).resolve(raw);
    await nextTick();
    assert.equal(h.titles.at(-1), expected);
    assert.equal(h.names.at(-1), expected);
    assert.ok(h.titles.at(-1).length < 80);
  }
});

test("extension-generated and empty prompts are ignored; image-only user prompts still work", (t) => {
  const h = harness(t);
  h.input("injected", { source: "extension" });
  h.input("  ");
  assert.equal(h.requests.length, 0);
  h.input("", { images: [{ type: "image", data: "not transmitted" }] });
  assert.equal(body(h.requests[0]).latestUserPrompt, "[Image attachment]");
  assert.doesNotMatch(JSON.stringify(h.requests[0].context), /not transmitted/);
});

test("nonterminal modes neither change titles nor request summaries", (t) => {
  for (const mode of ["rpc", "json", "print"]) {
    const h = harness(t, { mode });
    h.input("prompt");
    h.emit("resources_discover");
    assert.deepEqual(h.titles, []);
    assert.deepEqual(h.names, []);
    assert.deepEqual(h.requests, []);
  }
  const h = harness(t, { noModel: true });
  assert.doesNotThrow(() => h.input("prompt"));
  assert.deepEqual(h.requests, []);
});

test("optional model override supports slash-containing IDs and falls back when unavailable", (t) => {
  const previous = process.env.PI_SESSION_TITLE_MODEL;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SESSION_TITLE_MODEL;
    else process.env.PI_SESSION_TITLE_MODEL = previous;
  });
  const model = { provider: "gateway", id: "vendor/fast-model", reasoning: false };
  process.env.PI_SESSION_TITLE_MODEL = "gateway/vendor/fast-model";
  const h = harness(t, { models: [model] });
  h.input("prompt");
  assert.equal(h.requests[0].selected, model);
  assert.equal(h.requests[0].config.reasoning, undefined);
  assert.equal(h.requests[0].config.cacheRetention, "none");
  for (const value of ["unknown/model", "malformed", "gateway/unauthorized"]) {
    process.env.PI_SESSION_TITLE_MODEL = value;
    const fallback = harness(t, { models: [{ provider: "gateway", id: "unauthorized", auth: false }] });
    fallback.input("prompt");
    assert.equal(fallback.requests[0].selected, fallback.ctx.model);
  }
});

test("a hung title request times out without affecting session work", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness(t);
  assert.equal(h.input("prompt"), undefined);
  t.mock.timers.tick(15000);
  assert.equal(h.requests[0].config.signal.aborted, true);
  h.requests[0].resolve("Expired");
  await nextTick();
  assert.equal(h.titles.at(-1), "dotfiles");
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0].message, /timed out/);
  assert.deepEqual(h.names, []);
});
