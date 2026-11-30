import assert from "node:assert/strict"
import { homedir } from "node:os"
import { test } from "node:test"
import { visibleWidth } from "@earendil-works/pi-tui"
import extension from "../extensions/claude-style.ts"

type Resolver = (toolName: string, next: () => any) => any

function load() {
  let resolver: Resolver | undefined
  let transformer: ((markdown: string) => string) | undefined
  const handlers: Record<string, (event: unknown, ctx: any) => Promise<void>> = {}
  extension({
    registerToolRenderer: (r: Resolver) => (resolver = r),
    registerMarkdownTransformer: (t: (markdown: string) => string) => (transformer = t),
    on: (event: string, handler: (event: unknown, ctx: any) => Promise<void>) => (handlers[event] = handler),
  } as any)
  assert.ok(resolver && transformer)
  return { resolver, transformer, handlers }
}

const theme = { fg: (_token: string, s: string) => s, bold: (s: string) => s }
const base = {
  cwd: "/repo",
  outputPad: 1,
  executionStarted: true,
  isPartial: false,
  isError: false,
  expanded: false,
  keyHint: (_id: string, description: string) => `ctrl+o ${description}`,
}
const text = (s: string) => ({ content: [{ type: "text", text: s }] })

function row(tool: string, args: any, result: any, extra: Record<string, unknown> = {}, width = 100) {
  const { resolver } = load()
  const renderers = resolver(tool, () => undefined)
  const ctx = { ...base, ...extra, args }
  const call = renderers.renderCall(args, theme, ctx).render(width) as string[]
  const out = renderers.renderResult(result, { expanded: Boolean(extra.expanded), isPartial: Boolean(extra.isPartial) }, theme, ctx).render(width) as string[]
  // truncateToWidth wraps its ellipsis in SGR resets; compare visible text only.
  return [...call, ...out].map((l) => l.replace(/\u001b\[[0-9;]*m/g, "").trimEnd())
}

test("bash shows a header and the first three lines", () => {
  assert.deepEqual(row("bash", { command: "git status" }, text("a\nb\nc\nd\ne")), [
    " ⏺ Bash(git status)",
    "   ⎿  a",
    "      b",
    "      c",
    "      … +2 lines (ctrl+o to expand)",
  ])
})

test("file tools summarise in one line with paths relative to cwd", () => {
  assert.deepEqual(row("read", { path: "/repo/src/a.ts", offset: 10, limit: 20 }, text("x\ny")), [
    " ⏺ Read(src/a.ts:10-29)",
    "   ⎿  Read 2 lines",
  ])
  assert.deepEqual(row("write", { path: "/repo/x.md", content: "1\n2\n3" }, text("ok")), [
    " ⏺ Write(x.md)",
    "   ⎿  Wrote 3 lines to x.md",
  ])
  assert.deepEqual(row("grep", { pattern: "foo", path: "/repo/src" }, text("a:1\nb:2")), [
    ' ⏺ Search(pattern: "foo", path: "src")',
    "   ⎿  Found 2 lines",
  ])
})

test("edit counts additions and removals from the diff", () => {
  const lines = row("edit", { path: "/repo/a.ts" }, { content: [], details: { diff: "-3 old\n+3 new\n+4 added\n 5 ctx" } })
  assert.equal(lines[0], " ⏺ Update(a.ts)")
  assert.equal(lines[1], "   ⎿  Updated with 2 additions and 1 removal")
  assert.equal(lines.length, 6)
})

test("paths outside cwd are shortened with ~", () => {
  const [header] = row("read", { path: `${homedir()}/elsewhere/b.ts` }, text("x"))
  assert.equal(header, " ⏺ Read(~/elsewhere/b.ts)")
})

test("a long header is cut to one row instead of wrapping", () => {
  const lines = row("bash", { command: "echo " + "x".repeat(300) }, text("ok"), {}, 60)
  assert.equal(lines.length, 2)
  assert.ok(visibleWidth(lines[0]) <= 60)
  assert.ok(lines[0].endsWith("…"))
})

test("collapsed output lines are cut to one row; expanded ones wrap under the branch", () => {
  const long = "y".repeat(200)
  const collapsed = row("bash", { command: "cat" }, text(long), {}, 60)
  assert.equal(collapsed.length, 2)
  const expanded = row("bash", { command: "cat" }, text(long), { expanded: true }, 60)
  assert.ok(expanded.length > 2)
  for (const line of expanded.slice(2)) assert.ok(line.startsWith("      "), line)
})

test("partial and error states", () => {
  assert.deepEqual(row("bash", { command: "sleep 9" }, text(""), { isPartial: true }), [
    " ⏺ Bash(sleep 9)",
    "   ⎿  Running…",
  ])
  assert.deepEqual(row("bash", { command: "false" }, text("boom"), { isError: true }), [
    " ⏺ Bash(false)",
    "   ⎿  boom",
  ])
})

test("tools that render themselves are left alone; others get the style", () => {
  const { resolver } = load()
  const own = { renderCall: () => "own" }
  assert.equal(resolver("subagent", () => own), own)
  const generic = resolver("mcp__github__search", () => undefined)
  assert.equal(generic.renderShell, "self")
  const header = generic.renderCall({ q: "x" }, theme, { ...base, args: { q: "x" } }).render(100)[0]
  assert.equal(header.trimEnd(), ' ⏺ github - search (MCP)(q: "x")')
})

test("assistant replies that open with a paragraph get the bullet", () => {
  const { transformer } = load()
  assert.equal(transformer("Done."), "⏺ Done.")
  for (const md of ["# Title", "- item", "1. step", "```ts\nx\n```", "| a |", "> quote"]) {
    assert.equal(transformer(md), md)
  }
})

test("session start blanks the hidden-thinking label and sets the spinner", async () => {
  const { handlers } = load()
  const calls: Record<string, unknown> = {}
  await handlers.session_start({}, {
    ui: {
      theme,
      setHiddenThinkingLabel: (label: string) => (calls.label = label),
      setWorkingIndicator: (indicator: unknown) => (calls.indicator = indicator),
    },
  })
  assert.equal(calls.label, " ")
  assert.ok((calls.indicator as { frames: string[] }).frames.includes("✻"))
})
