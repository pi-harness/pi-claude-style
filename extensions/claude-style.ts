// Claude Code style tool rows: "⏺ Bash(cmd)" headers with a "⎿" summary underneath, no background box.
// Covers the built-in tools and any tool that ships without its own renderers; tools with custom renderers (subagents, btw, ...) keep theirs. Expanding a row (click or app.tools.expand) falls back to the native result renderer, so diffs and full output stay available.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { Container, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { homedir } from "node:os"
import { relative, isAbsolute } from "node:path"

const BUILTIN = new Set(["bash", "read", "edit", "write", "grep", "find", "ls", "powershell"])
const PREVIEW_LINES = 3
const DIFF_PREVIEW_LINES = 12
const HOME = homedir()
// Claude Code's spinner glyphs, cycled while the model is working.
const SPINNER = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"]

type Theme = { fg(token: string, text: string): string; bold(text: string): string }
type Ctx = {
  args: any
  cwd: string
  isPartial: boolean
  isError: boolean
  expanded: boolean
  executionStarted: boolean
  outputPad: number
  lastComponent?: unknown
  keyHint(id: string, description: string): string
}
type Result = { content?: Array<{ type: string; text?: string }>; details?: any }
type Renderers = {
  renderShell?: "default" | "self"
  renderCall?: (args: any, theme: Theme, ctx: Ctx) => any
  renderResult?: (result: Result, options: { expanded: boolean; isPartial: boolean }, theme: Theme, ctx: Ctx) => any
}

function displayName(tool: string): string {
  switch (tool) {
    case "bash": return "Bash"
    case "powershell": return "PowerShell"
    case "read": return "Read"
    case "edit": return "Update"
    case "write": return "Write"
    case "grep":
    case "find": return "Search"
    case "ls": return "List"
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
  if (mcp) return `${mcp[1]} - ${mcp[2]} (MCP)`
  return tool
}

function shortPath(p: unknown, cwd: string): string {
  if (typeof p !== "string" || p === "") return "."
  if (!isAbsolute(p)) return p
  const rel = relative(cwd, p)
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel
  return p === HOME || p.startsWith(HOME + "/") ? "~" + p.slice(HOME.length) : p
}

// The header is cut to the terminal width at render time, so this only flattens newlines.
function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, " ⏎ ").trim()
}

function quote(s: unknown): string {
  return `"${String(s)}"`
}

function callArgs(tool: string, args: any, cwd: string): string {
  if (!args || typeof args !== "object") return ""
  switch (tool) {
    case "bash":
    case "powershell":
      return oneLine(String(args.command ?? ""))
    case "read": {
      let s = shortPath(args.path, cwd)
      if (args.offset != null || args.limit != null) {
        const from = Number(args.offset ?? 1)
        s += args.limit != null ? `:${from}-${from + Number(args.limit) - 1}` : `:${from}`
      }
      return s
    }
    case "edit":
    case "write":
      return shortPath(args.path, cwd)
    case "grep": {
      const parts = [`pattern: ${quote(args.pattern ?? "")}`]
      if (args.path) parts.push(`path: ${quote(shortPath(args.path, cwd))}`)
      if (args.glob) parts.push(`glob: ${quote(args.glob)}`)
      return parts.join(", ")
    }
    case "find": {
      const parts = [`pattern: ${quote(args.pattern ?? "")}`]
      if (args.path) parts.push(`path: ${quote(shortPath(args.path, cwd))}`)
      return parts.join(", ")
    }
    case "ls":
      return shortPath(args.path, cwd)
  }
  const parts: string[] = []
  for (const [k, v] of Object.entries(args)) {
    if (v == null) continue
    const val = typeof v === "string" ? quote(v) : JSON.stringify(v)
    parts.push(`${k}: ${val}`)
  }
  return oneLine(parts.join(", "))
}

function textOf(result: Result): string {
  return (result.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n")
    .replace(/\s+$/, "")
}

function lineCount(s: string): number {
  return s === "" ? 0 : s.split("\n").length
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`
}

// One header line, cut to the terminal width so a long path or command never wraps and strands the bullet on its own row.
class HeaderLine {
  text = ""
  render(width: number): string[] {
    return [truncateToWidth(this.text, Math.max(1, width), "…")]
  }
  invalidate(): void {}
}

// Lines under the header: the first gets "⎿", every other visual line (including wrapped continuations) aligns under it.
// Collapsed previews cut each line to one row, as Claude Code does, so three lines of output stay three rows; expanded output wraps instead.
class BranchBlock {
  lines: string[] = []
  first = ""
  rest = ""
  wrap = false
  render(width: number): string[] {
    const avail = Math.max(10, width - visibleWidth(this.rest))
    const out: string[] = []
    this.lines.forEach((line, i) => {
      const wrapped = line === "" ? [""] : this.wrap ? wrapTextWithAnsi(line, avail) : [truncateToWidth(line, avail, "…")]
      wrapped.forEach((seg, j) => out.push((i === 0 && j === 0 ? this.first : this.rest) + seg))
    })
    return out
  }
  invalidate(): void {}
}

function header(ctx: Ctx, text: string): HeaderLine {
  const component = ctx.lastComponent instanceof HeaderLine ? ctx.lastComponent : new HeaderLine()
  component.text = text
  return component
}

function branch(ctx: Ctx, lines: string[], theme: Theme, wrap = false): BranchBlock {
  const pad = " ".repeat(ctx.outputPad)
  const component = ctx.lastComponent instanceof BranchBlock ? ctx.lastComponent : new BranchBlock()
  component.lines = lines
  component.wrap = wrap
  component.first = pad + theme.fg("dim", "  ⎿  ")
  component.rest = pad + "     "
  return component
}

function moreHint(remaining: number, theme: Theme, ctx: Ctx): string {
  return theme.fg("dim", `… +${plural(remaining, "line")} (`) + ctx.keyHint("app.tools.expand", "to expand") + theme.fg("dim", ")")
}

function previewLines(text: string, color: string, theme: Theme, ctx: Ctx, max = PREVIEW_LINES): string[] {
  const lines = text.split("\n")
  const shown = lines.slice(0, max).map((l) => theme.fg(color, l))
  if (lines.length > max) shown.push(moreHint(lines.length - max, theme, ctx))
  return shown
}

function diffSummary(diff: string, theme: Theme, ctx: Ctx): string[] {
  const lines = diff.split("\n")
  const added = lines.filter((l) => l.startsWith("+")).length
  const removed = lines.filter((l) => l.startsWith("-")).length
  const out = [
    theme.fg("toolOutput", `Updated with ${plural(added, "addition")} and ${plural(removed, "removal")}`),
  ]
  for (const l of lines.slice(0, DIFF_PREVIEW_LINES)) {
    const token = l.startsWith("+") ? "toolDiffAdded" : l.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext"
    out.push(theme.fg(token, l))
  }
  if (lines.length > DIFF_PREVIEW_LINES) out.push(moreHint(lines.length - DIFF_PREVIEW_LINES, theme, ctx))
  return out
}

function summary(tool: string, args: any, result: Result, theme: Theme, ctx: Ctx): string[] {
  const text = textOf(result)
  if (ctx.isError) return previewLines(text || "Error", "error", theme, ctx)
  switch (tool) {
    case "read": {
      if ((result.content ?? []).some((c) => c.type === "image")) return [theme.fg("toolOutput", "Read image")]
      return [theme.fg("toolOutput", `Read ${plural(lineCount(text), "line")}`)]
    }
    case "edit": {
      const diff = result.details?.diff
      if (typeof diff === "string" && diff !== "") return diffSummary(diff, theme, ctx)
      return [theme.fg("toolOutput", text.split("\n")[0] || "Updated")]
    }
    case "write": {
      const n = lineCount(String(args?.content ?? ""))
      return [theme.fg("toolOutput", `Wrote ${plural(n, "line")} to ${shortPath(args?.path, ctx.cwd)}`)]
    }
    case "grep": {
      const n = /^No matches/i.test(text) ? 0 : lineCount(text)
      return [theme.fg("toolOutput", `Found ${plural(n, "line")}`)]
    }
    case "find": {
      const n = /^No files/i.test(text) ? 0 : lineCount(text)
      return [theme.fg("toolOutput", `Found ${plural(n, "file")}`)]
    }
    case "ls":
      return [theme.fg("toolOutput", `Listed ${plural(lineCount(text), "path")}`)]
  }
  if (text === "") return [theme.fg("dim", "(No content)")]
  return previewLines(text, "toolOutput", theme, ctx)
}

function claudeStyle(tool: string, native: Renderers | undefined): Renderers {
  return {
    ...native,
    renderShell: "self",
    renderCall(args, theme, ctx) {
      const pad = " ".repeat(ctx.outputPad)
      const done = !ctx.isPartial && ctx.executionStarted
      const bullet = ctx.isError ? theme.fg("error", "⏺") : done ? theme.fg("success", "⏺") : theme.fg("dim", "⏺")
      const argText = callArgs(tool, args, ctx.cwd)
      return header(ctx, `${pad}${bullet} ${theme.bold(displayName(tool))}${theme.fg("muted", `(${argText})`)}`)
    },
    renderResult(result, options, theme, ctx) {
      if (options.isPartial) return branch(ctx, [theme.fg("dim", "Running…")], theme)
      if (options.expanded && native?.renderResult) {
        const component = native.renderResult(result, options, theme, ctx)
        return component ?? new Container()
      }
      if (options.expanded) {
        const text = textOf(result)
        return branch(ctx, text.split("\n").map((l) => theme.fg(ctx.isError ? "error" : "toolOutput", l)), theme, true)
      }
      return branch(ctx, summary(tool, ctx.args, result, theme, ctx), theme)
    },
  }
}

export default function (pi: ExtensionAPI) {
  // Claude Code shows nothing for hidden reasoning; a blank label makes pi skip the block and its spacing entirely.
  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setHiddenThinkingLabel(" ")
    ctx.ui.setWorkingIndicator({ frames: SPINNER.map((f) => ctx.ui.theme.fg("accent", f)), intervalMs: 120 })
  })

  // "⏺ " before an assistant reply, as Claude Code marks each one. Display-only; only a reply that opens with a plain paragraph gets it, since a heading, list, fence, table or quote would lose its Markdown meaning behind a prefix.
  pi.registerMarkdownTransformer(
    (markdown) => {
      const body = markdown.replace(/^\s+/, "")
      if (body === "" || /^(#|```|~~~|[-*+] |\d+[.)] |\||>|<)/.test(body)) return markdown
      return "⏺ " + body
    },
    { messageTypes: ["assistant"] },
  )

  pi.registerToolRenderer((toolName, next) => {
    const native = next() as Renderers | undefined
    const hasOwnRenderers = Boolean(native?.renderCall || native?.renderResult)
    if (!BUILTIN.has(toolName) && hasOwnRenderers) return native as any
    return claudeStyle(toolName, native) as any
  })
}
