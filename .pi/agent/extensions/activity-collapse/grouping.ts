import {
  AssistantMessageComponent,
  InteractiveMode,
  ToolExecutionComponent,
  formatReadLineRange,
} from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  Markdown,
  MouseRegion,
  Spacer,
  Text,
  type TuiMouseEvent,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const PATCH = Symbol.for("dotfiles.activity-collapse.patch");

const COLLAPSED = "";
const EXPANDED = "";
const RAIL = "│";

const ICON_THINKING = "";
const ICON_SHELL = "";
const ICON_READ = "";
const ICON_EDIT = "";
const ICON_WRITE = "";
const ICON_SEARCH = "";
const ICON_FOLDER = "";
const ICON_GLOBE = "";
const ICON_TOOL = "";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

export type ActivityMode = "collapsed" | "steps" | "details";

interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  name?: string;
  id?: string;
  arguments?: unknown;
}

interface AssistantMessageLike {
  role?: string;
  content?: ContentBlock[];
  stopReason?: string;
  errorMessage?: string;
}

interface AssistantInternals {
  contentContainer?: Container;
  lastMessage?: AssistantMessageLike;
  isStreaming?: boolean;
  hasToolCalls?: boolean;
  outputPad?: number;
}

interface ToolInternals {
  toolName?: string;
  toolCallId?: string;
  args?: unknown;
  result?: { content?: ContentBlock[]; details?: unknown; isError?: boolean; durationMs?: number };
  isPartial?: boolean;
  executionStarted?: boolean;
  argsComplete?: boolean;
  expanded?: boolean;
  outputPad?: number;
  ui?: { requestRender?: () => void };
}

interface InteractiveModeInternals {
  chatContainer?: Container;
  ui?: { requestRender?: () => void; invalidate?: () => void };
  toolOutputExpanded?: boolean;
  showStatus?: (message: string) => void;
  setToolsExpanded?: (expanded: boolean) => void;
  toggleToolOutputExpansion?: () => void;
}

export interface ThinkingItem {
  kind: "thinking";
  key: string;
  text: string;
  isStreaming: boolean;
  outputPad: number;
}

export interface ToolItem {
  kind: "tool";
  key: string;
  toolName: string;
  args: unknown;
  isRunning: boolean;
  isError: boolean;
  component: ToolExecutionComponent;
  outputPad: number;
}

export type ActivityItem = ThinkingItem | ToolItem;

interface GroupAnchor {
  owner: object;
  slot: string;
}

interface GroupState {
  expandedOverride?: boolean;
  expandedSteps: Set<string>;
}

interface RenderCache {
  width: number;
  lines: string[];
  hitTargets: HitTarget[];
}

type HitTarget =
  | { kind: "none" }
  | { kind: "header" }
  | { kind: "step"; stepKey: string }
  | {
      kind: "toolBody";
      component: ToolExecutionComponent;
      prefixWidth: number;
      bodyStartY: number;
      skippedLeading: number;
      innerWidth: number;
      rawHeight: number;
    };

function clean(value: unknown): string {
  return stripTerminalSequences(typeof value === "string" ? value : "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/\t/g, "  ");
}

function oneLine(value: unknown): string {
  return clean(value).replace(/\s+/g, " ").trim();
}

function asArgs(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function jsonCompact(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

type ToolCategory = "command" | "read" | "edit" | "write" | "search" | "list" | "other";

function categorizeTool(toolName: string): ToolCategory {
  switch (toolName) {
    case "bash":
    case "powershell":
      return "command";
    case "read":
      return "read";
    case "edit":
      return "edit";
    case "write":
      return "write";
    case "grep":
    case "find":
      return "search";
    case "ls":
      return "list";
    default:
      return "other";
  }
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatCategoryClause(
  category: ToolCategory,
  count: number,
  active: boolean,
  hasNamedCategories: boolean,
): string {
  switch (category) {
    case "command":
      return `${active ? "running" : "ran"} ${pluralize(count, "command")}`;
    case "read":
      return `${active ? "reading" : "read"} ${pluralize(count, "file")}`;
    case "edit":
      return `${active ? "editing" : "edited"} ${pluralize(count, "file")}`;
    case "write":
      return `${active ? "writing" : "wrote"} ${pluralize(count, "file")}`;
    case "search":
      return `${active ? "running" : "ran"} ${pluralize(count, "search", "searches")}`;
    case "list":
      return `${active ? "listing" : "listed"} ${pluralize(count, "directory", "directories")}`;
    case "other": {
      const noun = hasNamedCategories
        ? pluralize(count, "other tool", "other tools")
        : pluralize(count, "tool");
      return `${active ? "using" : "used"} ${noun}`;
    }
  }
}

function joinClauses(clauses: string[]): string {
  if (clauses.length === 0) return "";
  if (clauses.length === 1) return clauses[0];
  if (clauses.length === 2) return `${clauses[0]} and ${clauses[1]}`;
  return `${clauses.slice(0, -1).join(", ")}, and ${clauses[clauses.length - 1]}`;
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

const CATEGORY_ORDER: readonly ToolCategory[] = [
  "command",
  "read",
  "edit",
  "write",
  "search",
  "list",
  "other",
];

export interface ActivitySummary {
  text: string;
  errorCount: number;
  isActive: boolean;
}

export function summarizeActivity(items: readonly ActivityItem[]): ActivitySummary {
  const counts = new Map<ToolCategory, number>();
  let toolCount = 0;
  let hasRunningTool = false;
  let errorCount = 0;
  let isStreamingThinking = false;

  for (const item of items) {
    if (item.kind === "thinking") {
      if (item.isStreaming) isStreamingThinking = true;
      continue;
    }
    toolCount++;
    const category = categorizeTool(item.toolName);
    counts.set(category, (counts.get(category) ?? 0) + 1);
    if (item.isRunning) hasRunningTool = true;
    if (item.isError) errorCount++;
  }

  const last = items[items.length - 1];
  const trailingThinking = last?.kind === "thinking" && last.isStreaming;

  if (toolCount === 0) {
    return {
      text: isStreamingThinking ? "Thinking…" : "Thought",
      errorCount: 0,
      isActive: isStreamingThinking,
    };
  }

  const presentCategories = CATEGORY_ORDER.filter((cat) => (counts.get(cat) ?? 0) > 0);
  const hasNamedCategories = presentCategories.some((cat) => cat !== "other");
  const useActiveVerb = presentCategories.length === 1 && hasRunningTool;

  const clauses = presentCategories.map((cat) =>
    formatCategoryClause(cat, counts.get(cat)!, useActiveVerb, hasNamedCategories),
  );
  let text = capitalize(joinClauses(clauses));

  if (hasRunningTool) {
    text += "…";
  } else if (trailingThinking) {
    text += " · thinking…";
  }

  return {
    text,
    errorCount,
    isActive: hasRunningTool || trailingThinking,
  };
}

function titleCaseName(name: string): string {
  if (name.startsWith("mcp__")) {
    const rest = name.slice(5);
    const parts = rest.split("__").filter(Boolean);
    if (parts.length >= 2) return `${parts[0]}/${parts.slice(1).join("_")}`;
    return rest;
  }
  return name
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

export function toolStepDisplay(
  toolName: string,
  rawArgs: unknown,
): { icon: string; label: string; preview: string } {
  const args = asArgs(rawArgs);
  switch (toolName) {
    case "bash":
    case "powershell":
      return {
        icon: ICON_SHELL,
        label: "Shell",
        preview: oneLine(args.command),
      };
    case "read": {
      const path = oneLine(args.path ?? args.file_path);
      const range = formatReadLineRange(args.offset, args.limit);
      return {
        icon: ICON_READ,
        label: "Read",
        preview: range ? `${path}${range}` : path,
      };
    }
    case "edit":
      return {
        icon: ICON_EDIT,
        label: "Edit",
        preview: oneLine(args.path ?? args.file_path),
      };
    case "write":
      return {
        icon: ICON_WRITE,
        label: "Write",
        preview: oneLine(args.path ?? args.file_path),
      };
    case "grep": {
      const pattern = oneLine(args.pattern);
      const path = oneLine(args.path);
      const preview = pattern ? (path ? `/${pattern}/ in ${path}` : `/${pattern}/`) : path;
      return { icon: ICON_SEARCH, label: "Grep", preview };
    }
    case "find": {
      const pattern = oneLine(args.pattern);
      const path = oneLine(args.path);
      const preview = pattern ? (path ? `${pattern} in ${path}` : pattern) : path;
      return { icon: ICON_SEARCH, label: "Find", preview };
    }
    case "ls":
      return {
        icon: ICON_FOLDER,
        label: "Ls",
        preview: oneLine(args.path) || ".",
      };
    case "codemode":
      return { icon: ICON_TOOL, label: "Codemode", preview: "" };
    case "tool_search":
      return { icon: ICON_SEARCH, label: "Tool Search", preview: oneLine(args.query) };
    case "web_search":
      return { icon: ICON_GLOBE, label: "Web Search", preview: oneLine(args.query) };
    case "url_context": {
      const urls = Array.isArray(args.urls) ? args.urls.filter((u) => typeof u === "string") : [];
      return {
        icon: ICON_GLOBE,
        label: "URL Context",
        preview: oneLine(urls[0] ?? args.query),
      };
    }
    case "subagent":
      return {
        icon: ICON_TOOL,
        label: "Subagent",
        preview: oneLine(args.label ?? args.prompt),
      };
    default: {
      const preview = Object.entries(args)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : jsonCompact(v)}`)
        .map(oneLine)
        .filter(Boolean)
        .join(" ");
      return {
        icon: ICON_TOOL,
        label: titleCaseName(toolName),
        preview,
      };
    }
  }
}

function isTerminalImageLine(line: string): boolean {
  return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}
function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

class ActivityGroupComponent implements Component {
  private items: ActivityItem[] = [];
  private cache?: RenderCache;
  private lastWidth = 0;

  constructor(
    private readonly state: GroupState,
    private readonly getMode: () => ActivityMode,
    private readonly getTheme: () => Theme,
    private readonly requestRender: () => void,
  ) {}

  setItems(items: ActivityItem[]): void {
    this.items = items;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  private isExpanded(): boolean {
    if (this.state.expandedOverride !== undefined) return this.state.expandedOverride;
    return this.getMode() !== "collapsed";
  }

  private isStepExpanded(stepKey: string): boolean {
    if (this.getMode() === "details") {
      return !this.state.expandedSteps.has(`!${stepKey}`);
    }
    return this.state.expandedSteps.has(stepKey);
  }

  private toggleStep(stepKey: string): void {
    if (this.getMode() === "details") {
      const closedKey = `!${stepKey}`;
      if (this.state.expandedSteps.has(closedKey)) this.state.expandedSteps.delete(closedKey);
      else this.state.expandedSteps.add(closedKey);
    } else {
      if (this.state.expandedSteps.has(stepKey)) this.state.expandedSteps.delete(stepKey);
      else this.state.expandedSteps.add(stepKey);
    }
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "click" || event.button !== "left") return undefined;
    const width = event.width || this.lastWidth;
    if (width > 0 && this.cache?.width !== width) this.render(width);
    const target = this.cache?.hitTargets[event.y ?? -1];
    if (!target || target.kind === "none") return undefined;

    if (target.kind === "header") {
      this.state.expandedOverride = !this.isExpanded();
      this.invalidate();
      this.requestRender();
      return { handled: true };
    }

    if (target.kind === "step") {
      const opening = !this.isStepExpanded(target.stepKey);
      this.toggleStep(target.stepKey);
      const item = this.items.find((entry) => entry.key === target.stepKey);
      if (item?.kind === "tool") {
        item.component.setExpanded(opening);
      }
      this.invalidate();
      this.requestRender();
      return { handled: true };
    }

    if (target.kind === "toolBody") {
      const forwarded = target.component.handleMouse?.({
        ...event,
        x: Math.max(0, event.x - target.prefixWidth),
        y: event.y - target.bodyStartY + target.skippedLeading,
        width: target.innerWidth,
        height: target.rawHeight,
      });
      if (forwarded) {
        this.invalidate();
        this.requestRender();
        return { handled: true };
      }
      return undefined;
    }

    return undefined;
  }

  render(width: number): string[] {
    if (width <= 0 || this.items.length === 0) return [];
    this.lastWidth = width;

    const theme = this.getTheme();
    const outputPad = this.items[0]?.outputPad ?? 0;
    const pad = " ".repeat(Math.min(outputPad, Math.max(0, width - 1)));
    const expanded = this.isExpanded();
    const summary = summarizeActivity(this.items);

    const lines: string[] = [];
    const hitTargets: HitTarget[] = [];
    const push = (line: string, target: HitTarget) => {
      lines.push(line);
      hitTargets.push(target);
    };

    // Match Pi's top-level spacing: one blank line before each block.
    push("", { kind: "none" });

    const chevron = theme.fg("muted", expanded ? EXPANDED : COLLAPSED);
    let header = `${pad}${chevron} ${theme.fg(expanded ? "text" : "muted", summary.text)}`;
    if (!expanded && summary.errorCount > 0) {
      const badge = summary.errorCount === 1 ? " [1 error]" : ` [${summary.errorCount} errors]`;
      header += theme.fg("error", badge);
    }
    push(truncateToWidth(header, width, "…"), { kind: "header" });

    if (expanded) {
      const rail = theme.fg("muted", RAIL);
      const stepPrefix = `${pad}${rail}  `;
      const bodyPrefix = `${pad}${rail}    `;
      const bodyPrefixWidth = visibleWidth(bodyPrefix);
      const innerWidth = Math.max(1, width - bodyPrefixWidth);

      for (const item of this.items) {
        const stepOpen = this.isStepExpanded(item.key);
        if (item.kind === "thinking") {
          const iconColor = item.isStreaming ? "warning" : "muted";
          const label = item.isStreaming ? "Thinking…" : "Thinking";
          const line = `${stepPrefix}${theme.fg(iconColor, ICON_THINKING)} ${theme.fg("muted", label)}`;
          push(truncateToWidth(line, width, "…"), { kind: "step", stepKey: item.key });

          if (stepOpen) {
            const cleaned = clean(item.text).trimEnd();
            if (cleaned) {
              for (const rawLine of cleaned.split("\n")) {
                const styled = theme.italic(theme.fg("thinkingText", rawLine));
                for (const wrapped of wrapTextWithAnsi(styled, innerWidth)) {
                  push(truncateToWidth(`${bodyPrefix}${wrapped}`, width, ""), {
                    kind: "step",
                    stepKey: item.key,
                  });
                }
              }
            }
          }
          continue;
        }

        const display = toolStepDisplay(item.toolName, item.args);
        const iconColor = item.isRunning ? "warning" : item.isError ? "error" : "muted";
        let line = `${stepPrefix}${theme.fg(iconColor, display.icon)} ${theme.fg("muted", display.label)}`;
        if (display.preview) {
          line += ` ${theme.fg("dim", display.preview)}`;
        }
        if (item.isRunning) {
          line += theme.fg("warning", " …");
        } else if (item.isError) {
          line += theme.fg("error", " [error]");
        }
        push(truncateToWidth(line, width, "…"), { kind: "step", stepKey: item.key });

        if (stepOpen) {
          const rawLines = item.component.render(innerWidth);
          let skippedLeading = 0;
          while (skippedLeading < rawLines.length && rawLines[skippedLeading] === "") {
            skippedLeading++;
          }
          let end = rawLines.length;
          while (end > skippedLeading && rawLines[end - 1] === "") {
            end--;
          }
          const bodyStartY = lines.length;
          const target: HitTarget = {
            kind: "toolBody",
            component: item.component,
            prefixWidth: bodyPrefixWidth,
            bodyStartY,
            skippedLeading,
            innerWidth,
            rawHeight: rawLines.length,
          };
          for (let i = skippedLeading; i < end; i++) {
            const raw = rawLines[i];
            if (isTerminalImageLine(raw)) {
              push(raw, target);
            } else {
              push(truncateToWidth(`${bodyPrefix}${raw}`, width, ""), target);
            }
          }
        }
      }
    }

    if (this.cache?.width === width && sameStringArray(this.cache.lines, lines)) {
      this.cache.hitTargets = hitTargets;
      return this.cache.lines;
    }

    this.cache = { width, lines, hitTargets };
    return lines;
  }
}

/**
 * Renders only the visible text or error children extracted from an AssistantMessageComponent
 * whose thinking blocks were moved into an ActivityGroupComponent.
 */
class AssistantSliceComponent implements Component {
  private children: Component[] = [];
  private withOsc133 = false;
  private cachedSource?: string[];
  private cachedLines?: string[];

  update(children: Component[], withOsc133: boolean): void {
    this.children = children;
    this.withOsc133 = withOsc133;
  }

  invalidate(): void {
    this.cachedSource = undefined;
    this.cachedLines = undefined;
    for (const child of this.children) child.invalidate?.();
  }

  render(width: number): string[] {
    if (width <= 0 || this.children.length === 0) return [];
    const raw: string[] = [""];
    for (let i = 0; i < this.children.length; i++) {
      if (i > 0) raw.push("");
      const part = this.children[i].render(width);
      for (const line of part) raw.push(line);
    }
    if (raw.length <= 1) return [];

    if (this.withOsc133) {
      raw[0] = OSC133_ZONE_START + raw[0];
      raw[raw.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + raw[raw.length - 1];
    }

    if (this.cachedLines && sameStringArray(this.cachedLines, raw)) {
      return this.cachedLines;
    }
    this.cachedSource = raw;
    this.cachedLines = raw;
    return this.cachedSource;
  }
}

type AssistantSegment =
  | { kind: "thinking"; runIndex: number; text: string; isStreaming: boolean }
  | { kind: "text"; components: Component[] }
  | { kind: "error"; component: Component };

function isTextChild(child: Component): boolean {
  return child instanceof Markdown || child instanceof Box;
}

function countMarkdownInChild(child: Component): number {
  if (child instanceof Markdown) return 1;
  if (child instanceof Box) {
    return child.children.filter((c) => c instanceof Markdown).length;
  }
  return 0;
}

/**
 * Splits an AssistantMessageComponent into ordered thinking runs, visible text runs,
 * and optional trailing error/abort/length notice, preserving native Markdown and
 * compact-output AssistantTextPanel boxes.
 */
export function extractAssistantSegments(component: AssistantMessageComponent): {
  hasThinking: boolean;
  hasTextOrError: boolean;
  segments: AssistantSegment[];
  outputPad: number;
  hasToolCalls: boolean;
} {
  const internals = component as unknown as AssistantInternals;
  const message = internals.lastMessage;
  const outputPad = internals.outputPad ?? 0;
  const hasToolCalls = Boolean(internals.hasToolCalls);
  const content = message?.content;

  if (!message || !Array.isArray(content)) {
    return {
      hasThinking: false,
      hasTextOrError: false,
      segments: [],
      outputPad,
      hasToolCalls,
    };
  }

  // Collect rendered text children (Markdown or AssistantTextPanel Box) and trailing error Text.
  const containerChildren = internals.contentContainer?.children ?? [];
  const textComponents: Component[] = [];
  let trailingError: Component | undefined;

  for (const child of containerChildren) {
    if (child instanceof Spacer || child instanceof MouseRegion) continue;
    if (isTextChild(child)) {
      textComponents.push(child);
    } else if (child instanceof Text) {
      trailingError = child;
    }
  }

  // Walk message.content in exact chronological order.
  type RawSeg =
    | { kind: "thinking"; runIndex: number; text: string }
    | { kind: "text"; markdownCount: number };

  const rawSegments: RawSeg[] = [];
  let thinkingRunIndex = 0;

  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      const prev = rawSegments[rawSegments.length - 1];
      if (prev && prev.kind === "text") {
        prev.markdownCount++;
      } else {
        rawSegments.push({ kind: "text", markdownCount: 1 });
      }
    } else if (block.type === "thinking") {
      const blocks: string[] = [];
      for (; i < content.length && content[i].type === "thinking"; i++) {
        const t = typeof content[i].thinking === "string" ? content[i].thinking!.trim() : "";
        if (t) blocks.push(t);
      }
      i--;
      if (blocks.length > 0) {
        rawSegments.push({
          kind: "thinking",
          runIndex: thinkingRunIndex++,
          text: blocks.join("\n\n"),
        });
      }
    }
  }

  // A thinking run is actively streaming only if the message is streaming AND
  // nothing (neither text nor toolCall) follows it yet.
  const isStreaming = Boolean(internals.isStreaming);
  const hasAnyToolCall = content.some((c) => c.type === "toolCall");

  // Match text runs to rendered text components (handling compact-output's Box wrapping).
  const flatMarkdownFallback: Component[] = [];
  const remainingTextComponents = [...textComponents];

  const takeTextComponents = (needed: number): Component[] => {
    const taken: Component[] = [];
    let count = 0;
    while (count < needed && remainingTextComponents.length > 0) {
      const next = remainingTextComponents[0];
      const mdCount = countMarkdownInChild(next);
      if (mdCount === 0) {
        remainingTextComponents.shift();
        continue;
      }
      if (count + mdCount <= needed) {
        remainingTextComponents.shift();
        taken.push(next);
        count += mdCount;
      } else if (next instanceof Box) {
        // Box contains multiple Markdowns across separate runs (rare, only if hidden thinking had empty label).
        remainingTextComponents.shift();
        for (const inner of next.children) {
          if (inner instanceof Markdown) flatMarkdownFallback.push(inner);
        }
        while (count < needed && flatMarkdownFallback.length > 0) {
          taken.push(flatMarkdownFallback.shift()!);
          count++;
        }
      } else {
        remainingTextComponents.shift();
        taken.push(next);
        count += mdCount;
      }
    }
    while (count < needed && flatMarkdownFallback.length > 0) {
      taken.push(flatMarkdownFallback.shift()!);
      count++;
    }
    return taken;
  };

  const segments: AssistantSegment[] = [];
  let hasThinking = false;
  let hasTextOrError = false;

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (seg.kind === "thinking") {
      hasThinking = true;
      const isLast = i === rawSegments.length - 1;
      segments.push({
        kind: "thinking",
        runIndex: seg.runIndex,
        text: seg.text,
        isStreaming: isStreaming && isLast && !hasAnyToolCall,
      });
    } else {
      const components = takeTextComponents(seg.markdownCount);
      if (components.length > 0) {
        hasTextOrError = true;
        segments.push({ kind: "text", components });
      }
    }
  }

  if (trailingError) {
    hasTextOrError = true;
    segments.push({ kind: "error", component: trailingError });
  }

  return {
    hasThinking,
    hasTextOrError,
    segments,
    outputPad,
    hasToolCalls,
  };
}

export class ActivityCollapseController {
  private mode: ActivityMode = "collapsed";
  private enabled = true;
  private readonly groupStates = new WeakMap<object, Map<string, GroupState>>();
  private readonly groupComponents = new WeakMap<GroupState, ActivityGroupComponent>();
  private readonly sliceComponents = new WeakMap<
    AssistantMessageComponent,
    Map<number, AssistantSliceComponent>
  >();
  private readonly chatContainers = new WeakSet<Container>();
  private readonly assistantIds = new WeakMap<AssistantMessageComponent, number>();
  private nextAssistantId = 1;
  private activeChatContainer?: Container;
  private activeUi?: { requestRender?: () => void };

  private getAssistantId(component: AssistantMessageComponent): number {
    let id = this.assistantIds.get(component);
    if (id === undefined) {
      id = this.nextAssistantId++;
      this.assistantIds.set(component, id);
    }
    return id;
  }

  constructor(private readonly getTheme: () => Theme) {}

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.invalidateAndRender();
  }

  getMode(): ActivityMode {
    return this.mode;
  }

  setMode(mode: ActivityMode): void {
    this.mode = mode;
    // Clear per-group overrides so global mode changes take effect uniformly.
    this.clearOverrides();
    if (this.activeChatContainer) {
      const expandTools = mode === "details";
      for (const child of this.activeChatContainer.children) {
        if (child instanceof ToolExecutionComponent) {
          child.setExpanded(expandTools);
        }
      }
    }
    this.invalidateAndRender();
  }

  toggleSteps(): ActivityMode {
    const next: ActivityMode = this.mode === "collapsed" ? "steps" : "collapsed";
    this.setMode(next);
    return next;
  }

  cycleMode(): ActivityMode {
    const next: ActivityMode =
      this.mode === "collapsed" ? "steps" : this.mode === "steps" ? "details" : "collapsed";
    this.setMode(next);
    return next;
  }

  registerChatContainer(container: Container, ui?: { requestRender?: () => void }): void {
    this.chatContainers.add(container);
    this.activeChatContainer = container;
    if (ui) this.activeUi = ui;
  }

  isKnownChatContainer(container: Container): boolean {
    if (this.chatContainers.has(container)) return true;
    for (const child of container.children) {
      if (child instanceof AssistantMessageComponent || child instanceof ToolExecutionComponent) {
        this.chatContainers.add(container);
        this.activeChatContainer = container;
        if (child instanceof ToolExecutionComponent) {
          const ui = (child as unknown as ToolInternals).ui;
          if (ui) this.activeUi = ui;
        }
        return true;
      }
    }
    return false;
  }

  hasActivityGroups(container: Container | undefined = this.activeChatContainer): boolean {
    if (!container) return false;
    for (const child of container.children) {
      if (child instanceof ToolExecutionComponent) return true;
      if (child instanceof AssistantMessageComponent) {
        const info = extractAssistantSegments(child);
        if (info.hasThinking) return true;
      }
    }
    return false;
  }

  invalidateAndRender(): void {
    this.activeChatContainer?.invalidate();
    this.activeUi?.requestRender?.();
  }

  private readonly liveStates = new Set<WeakRef<GroupState>>();

  private clearOverrides(): void {
    for (const ref of this.liveStates) {
      const state = ref.deref();
      if (!state) {
        this.liveStates.delete(ref);
        continue;
      }
      state.expandedOverride = undefined;
      state.expandedSteps.clear();
    }
  }

  private getGroupComponent(anchor: GroupAnchor): ActivityGroupComponent {
    let slotMap = this.groupStates.get(anchor.owner);
    if (!slotMap) {
      slotMap = new Map();
      this.groupStates.set(anchor.owner, slotMap);
    }
    let state = slotMap.get(anchor.slot);
    if (!state) {
      state = { expandedSteps: new Set() };
      slotMap.set(anchor.slot, state);
      this.liveStates.add(new WeakRef(state));
    }
    let component = this.groupComponents.get(state);
    if (!component) {
      component = new ActivityGroupComponent(
        state,
        () => this.mode,
        this.getTheme,
        () => this.invalidateAndRender(),
      );
      this.groupComponents.set(state, component);
    }
    return component;
  }

  private getSliceComponent(
    assistant: AssistantMessageComponent,
    sliceIndex: number,
  ): AssistantSliceComponent {
    let map = this.sliceComponents.get(assistant);
    if (!map) {
      map = new Map();
      this.sliceComponents.set(assistant, map);
    }
    let slice = map.get(sliceIndex);
    if (!slice) {
      slice = new AssistantSliceComponent();
      map.set(sliceIndex, slice);
    }
    return slice;
  }

  buildVirtualChildren(children: readonly Component[]): Component[] {
    if (!this.enabled) return [...children];

    const output: Component[] = [];
    let currentAnchor: GroupAnchor | undefined;
    let currentItems: ActivityItem[] = [];

    const flushGroup = () => {
      if (!currentAnchor || currentItems.length === 0) {
        currentAnchor = undefined;
        currentItems = [];
        return;
      }
      const group = this.getGroupComponent(currentAnchor);
      group.setItems(currentItems);
      output.push(group);
      currentAnchor = undefined;
      currentItems = [];
    };

    const pushItem = (anchor: GroupAnchor, item: ActivityItem) => {
      if (!currentAnchor) currentAnchor = anchor;
      currentItems.push(item);
    };

    for (const child of children) {
      if (child instanceof ToolExecutionComponent) {
        const t = child as unknown as ToolInternals;
        if (t.ui && !this.activeUi) this.activeUi = t.ui;
        const toolName = t.toolName ?? "tool";
        const key = `tool:${t.toolCallId ?? currentItems.length}`;
        pushItem(
          { owner: child, slot: "tool" },
          {
            kind: "tool",
            key,
            toolName,
            args: t.args,
            isRunning: Boolean(t.isPartial),
            isError: Boolean(t.result?.isError),
            component: child,
            outputPad: t.outputPad ?? 0,
          },
        );
        continue;
      }

      if (child instanceof AssistantMessageComponent) {
        const info = extractAssistantSegments(child);
        if (!info.hasThinking) {
          if (info.hasTextOrError) {
            flushGroup();
            output.push(child);
          }
          // Empty assistant message (e.g. tool-call-only turn or streaming start):
          // do not break the active group and emit nothing.
          continue;
        }

        // Assistant message has thinking (and possibly text/error slices).
        let sliceIndex = 0;
        const lastVisibleIdx = info.segments.reduce(
          (acc, seg, idx) => (seg.kind !== "thinking" ? idx : acc),
          -1,
        );

        const assistantId = this.getAssistantId(child);
        for (let i = 0; i < info.segments.length; i++) {
          const seg = info.segments[i];
          if (seg.kind === "thinking") {
            const slot = `t${seg.runIndex}`;
            pushItem(
              { owner: child, slot },
              {
                kind: "thinking",
                key: `thinking:${assistantId}:${seg.runIndex}`,
                text: seg.text,
                isStreaming: seg.isStreaming,
                outputPad: info.outputPad,
              },
            );
          } else {
            flushGroup();
            const slice = this.getSliceComponent(child, sliceIndex++);
            const sliceChildren = seg.kind === "text" ? seg.components : [seg.component];
            const isFinalVisible = i === lastVisibleIdx && !info.hasToolCalls;
            slice.update(sliceChildren, isFinalVisible);
            output.push(slice);
          }
        }
        continue;
      }

      // Any other component (UserMessageComponent, Spacer, notices, custom messages, etc.)
      // acts as a boundary.
      flushGroup();
      output.push(child);
    }

    flushGroup();
    return output;
  }
}

type PatchedContainerProto = typeof Container.prototype & {
  [PATCH]?: () => void;
};

export interface InstalledActivityCollapse {
  controller: ActivityCollapseController;
  dispose: () => void;
}

/**
 * Installs a reversible compatibility shim on Container.prototype and InteractiveMode.prototype
 * that virtualizes chatContainer rendering without mutating chatContainer.children.
 */
export function installActivityCollapse(getTheme: () => Theme): InstalledActivityCollapse {
  const containerProto = Container.prototype as PatchedContainerProto;
  containerProto[PATCH]?.();

  const controller = new ActivityCollapseController(getTheme);
  const shadows = new WeakMap<Container, Container>();
  let active = true;

  const origRender = containerProto.render;
  const origHandleMouse = containerProto.handleMouse;

  const imProto = InteractiveMode.prototype as unknown as InteractiveModeInternals;
  const origToggleTools = imProto.toggleToolOutputExpansion;
  const origSetToolsExpanded = imProto.setToolsExpanded;

  const getShadow = (host: Container): Container => {
    let shadow = shadows.get(host);
    if (!shadow) {
      shadow = new Container();
      shadows.set(host, shadow);
    }
    return shadow;
  };

  const patchedRender: typeof origRender = function (this: Container, width: number) {
    if (
      !active ||
      !controller.isEnabled() ||
      Object.getPrototypeOf(this) !== Container.prototype ||
      !controller.isKnownChatContainer(this)
    ) {
      return origRender.call(this, width);
    }
    const shadow = getShadow(this);
    shadow.children = controller.buildVirtualChildren(this.children);
    return origRender.call(shadow, width);
  };

  const patchedHandleMouse: typeof origHandleMouse = function (
    this: Container,
    event: TuiMouseEvent,
  ) {
    if (
      !active ||
      !controller.isEnabled() ||
      Object.getPrototypeOf(this) !== Container.prototype ||
      !controller.isKnownChatContainer(this)
    ) {
      return origHandleMouse.call(this, event);
    }
    const shadow = getShadow(this);
    shadow.children = controller.buildVirtualChildren(this.children);
    return origHandleMouse.call(shadow, event);
  };

  let inToggleHook = false;

  const patchedToggleTools = function (this: InteractiveModeInternals) {
    if (this.chatContainer) controller.registerChatContainer(this.chatContainer, this.ui);
    if (!active || !controller.isEnabled() || !controller.hasActivityGroups(this.chatContainer)) {
      return origToggleTools?.call(this);
    }
    const next = controller.cycleMode();
    inToggleHook = true;
    try {
      if (next === "details") {
        if (!this.toolOutputExpanded) origSetToolsExpanded?.call(this, true);
        this.showStatus?.("Activity: details (Ctrl+O to collapse)");
      } else if (next === "collapsed") {
        if (this.toolOutputExpanded) origSetToolsExpanded?.call(this, false);
        this.showStatus?.("Activity: collapsed");
      } else {
        if (this.toolOutputExpanded) origSetToolsExpanded?.call(this, false);
        this.showStatus?.("Activity: steps (Ctrl+O for details)");
      }
    } finally {
      inToggleHook = false;
    }
    this.chatContainer?.invalidate();
    this.ui?.requestRender?.();
  };

  const patchedSetToolsExpanded = function (this: InteractiveModeInternals, expanded: boolean) {
    if (this.chatContainer) controller.registerChatContainer(this.chatContainer, this.ui);
    origSetToolsExpanded?.call(this, expanded);
    if (!active || !controller.isEnabled() || inToggleHook) return;
    controller.setMode(expanded ? "details" : "collapsed");
    this.chatContainer?.invalidate();
    this.ui?.requestRender?.();
  };

  containerProto.render = patchedRender;
  containerProto.handleMouse = patchedHandleMouse;
  if (origToggleTools) imProto.toggleToolOutputExpansion = patchedToggleTools;
  if (origSetToolsExpanded) imProto.setToolsExpanded = patchedSetToolsExpanded;

  const dispose = () => {
    active = false;
    if (containerProto.render === patchedRender) containerProto.render = origRender;
    if (containerProto.handleMouse === patchedHandleMouse) {
      containerProto.handleMouse = origHandleMouse;
    }
    if (origToggleTools && imProto.toggleToolOutputExpansion === patchedToggleTools) {
      imProto.toggleToolOutputExpansion = origToggleTools;
    }
    if (origSetToolsExpanded && imProto.setToolsExpanded === patchedSetToolsExpanded) {
      imProto.setToolsExpanded = origSetToolsExpanded;
    }
    if (containerProto[PATCH] === dispose) delete containerProto[PATCH];
    controller.invalidateAndRender();
  };

  containerProto[PATCH] = dispose;
  return { controller, dispose };
}
