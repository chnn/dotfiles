import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type ActivityMode,
  type InstalledActivityCollapse,
  installActivityCollapse,
} from "./grouping.js";

const COMMAND_OPTIONS = [
  { value: "toggle", label: "toggle", description: "Toggle between collapsed summary and step list" },
  { value: "collapsed", label: "collapsed", description: "Collapse all activity groups to one line" },
  { value: "steps", label: "steps", description: "Expand all activity groups to show step list" },
  { value: "details", label: "details", description: "Expand all activity groups with full tool & thinking details" },
  { value: "on", label: "on", description: "Enable activity grouping" },
  { value: "off", label: "off", description: "Disable activity grouping (native Pi rendering)" },
];

export default function activityCollapse(pi: ExtensionAPI): void {
  let installed: InstalledActivityCollapse | undefined;

  const ensureInstalled = (ctx: ExtensionContext): InstalledActivityCollapse | undefined => {
    if (ctx.mode !== "tui") return undefined;
    if (!installed) {
      installed = installActivityCollapse(() => ctx.ui.theme);
    }
    return installed;
  };

  pi.on("session_start", (_event, ctx) => {
    installed?.dispose();
    installed = ctx.mode === "tui" ? installActivityCollapse(() => ctx.ui.theme) : undefined;
  });

  pi.on("session_shutdown", () => {
    installed?.dispose();
    installed = undefined;
  });

  pi.registerShortcut("ctrl+shift+o", {
    description: "Toggle collapsed activity step list",
    handler: (ctx) => {
      const active = ensureInstalled(ctx);
      if (!active) return;
      if (!active.controller.isEnabled()) active.controller.setEnabled(true);
      const mode = active.controller.toggleSteps();
      ctx.ui.notify(`Activity: ${mode}`, "info");
    },
  });

  pi.registerCommand("activity", {
    description: "Control collapsed thinking & tool call groups (toggle|collapsed|steps|details|on|off)",
    getArgumentCompletions: (prefix) => {
      const normalized = prefix.trim().toLowerCase();
      const matches = COMMAND_OPTIONS.filter((opt) => opt.value.startsWith(normalized));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const active = ensureInstalled(ctx);
      if (!active) {
        ctx.ui.notify("Activity collapse is only active in TUI mode.", "info");
        return;
      }
      const action = args.trim().toLowerCase();
      const { controller } = active;

      switch (action) {
        case "":
        case "toggle": {
          if (!controller.isEnabled()) controller.setEnabled(true);
          const mode = controller.toggleSteps();
          ctx.ui.notify(`Activity: ${mode}`, "info");
          break;
        }
        case "collapsed":
        case "collapse":
        case "steps":
        case "details": {
          const mode: ActivityMode = action === "collapse" ? "collapsed" : action;
          if (!controller.isEnabled()) controller.setEnabled(true);
          controller.setMode(mode);
          ctx.ui.notify(`Activity: ${mode}`, "info");
          break;
        }
        case "on":
          controller.setEnabled(true);
          ctx.ui.notify(`Activity grouping enabled (${controller.getMode()})`, "info");
          break;
        case "off":
          controller.setEnabled(false);
          ctx.ui.notify("Activity grouping disabled", "info");
          break;
        default:
          ctx.ui.notify("Usage: /activity [toggle|collapsed|steps|details|on|off]", "warning");
      }
    },
  });
}
