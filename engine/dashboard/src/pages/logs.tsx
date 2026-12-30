// The server's own recent lines, read from the in-process ring through /admin/logs. The page
// cannot tail a file — the server it would tail is the one serving it — so the ring answers
// instead. Polls incrementally by sequence number: a quiet server costs one tiny answer a poll.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ArrowDownToLine, Check, Copy, Download, Pause, Play, RefreshCw, Search, Trash2, WrapText, X } from "lucide-react"
import { Panel } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api } from "@/lib/api"
import { pollBackoff } from "@/lib/fetched"
import { fClock } from "@/lib/format"
import {
  CATEGORIES,
  LEVELS,
  extractDiagnostics,
  extractModelTag,
  filterLines,
  formatLogExport,
  levelTone,
  lineRowAccent,
  mergeLines,
  type LogCategory,
  type LogLine,
} from "@/lib/logfeed"
import { cn } from "@/lib/utils"

interface LogsBody { entries: LogLine[]; newest: number }

const DEFAULT_LEVELS = new Set([0, 1, 2])
const TAIL_SIZE = 1000
const BUFFER_CAP = 4000

export function Logs() {
  const [lines, setLines] = useState<LogLine[]>([])
  const [error, setError] = useState<string | null>(null)
  const [levels, setLevels] = useState<ReadonlySet<number>>(DEFAULT_LEVELS)
  const [category, setCategory] = useState<LogCategory>("all")
  const [model, setModel] = useState<string>("all")
  const [query, setQuery] = useState<string>("")
  const [follow, setFollow] = useState(true)
  const [wrap, setWrap] = useState(true)
  const [copied, setCopied] = useState(false)
  const sinceRef = useRef(0)
  const bottomRef = useRef<HTMLDivElement>(null)
  const scrollBoxRef = useRef<HTMLDivElement>(null)
  const copyTimerRef = useRef<number | null>(null)

  const fetchBatch = useCallback((reset = false): Promise<boolean> => {
    if (reset) sinceRef.current = 0
    return api<LogsBody>(`admin/logs?since=${sinceRef.current}&tail=${TAIL_SIZE}`)
      .then((d) => {
        sinceRef.current = d.newest
        setError(null)
        if (reset) setLines(d.entries.slice(-BUFFER_CAP))
        else if (d.entries.length) setLines((have) => mergeLines(have, d.entries, BUFFER_CAP))
        return true
      })
      .catch((e: unknown) => { setError(e instanceof Error ? e.message : String(e)); return false })
  }, [])

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    let failures = 0
    const poll = () => {
      if (!alive) return
      if (document.hidden) { timer = window.setTimeout(poll, 2000); return }
      void fetchBatch(false).then((ok) => {
        if (!alive) return
        failures = ok ? 0 : failures + 1
        window.clearTimeout(timer)
        timer = window.setTimeout(poll, ok ? 2000 : pollBackoff(2000, failures))
      })
    }
    poll()
    return () => {
      alive = false
      window.clearTimeout(timer)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [fetchBatch])

  const models = useMemo(() => {
    const found = new Set<string>()
    for (const l of lines) {
      const tag = extractModelTag(l.text)
      if (tag) found.add(tag)
    }
    return [...found].sort()
  }, [lines])

  const diagnostics = useMemo(() => extractDiagnostics(lines), [lines])

  const { lines: shown, regexError } = useMemo(
    () => filterLines(lines, { levels, category, model, query }),
    [lines, levels, category, model, query],
  )

  /* Follow means the view sticks to the newest line — until the operator scrolls up to read,
   * which is itself the statement that following should pause. Scrolling back to the bottom
   * re-arms it. */
  useEffect(() => {
    if (follow) bottomRef.current?.scrollIntoView({ block: "end" })
  }, [shown.length, follow])

  const onScroll = () => {
    const el = scrollBoxRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    setFollow(atBottom)
  }

  const toggleLevel = (lv: number) => {
    setLevels((cur) => {
      const next = new Set(cur)
      if (next.has(lv)) next.delete(lv)
      else next.add(lv)
      return next
    })
  }

  const jumpToLatest = () => {
    setFollow(true)
    bottomRef.current?.scrollIntoView({ block: "end" })
  }

  const handleCopy = () => {
    const text = formatLogExport(shown, (ts) => fClock(ts, true))
    if (!text) return
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800)
    })
  }

  const handleDownload = () => {
    const text = formatLogExport(shown, (ts) => fClock(ts, true))
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `empyrean-server-${new Date().toISOString().replace(/[:.]/g, "-")}.log`
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleClear = () => {
    setLines([])
    setFollow(true)
  }

  const handleReload = () => {
    setFollow(true)
    void fetchBatch(true)
  }

  const resetFilters = () => {
    setLevels(new Set(DEFAULT_LEVELS))
    setCategory("all")
    setModel("all")
    setQuery("")
  }

  const hasDiagnostics = lines.length > 0

  return (
    <div className="flex h-full flex-col gap-3 p-4 md:p-6">
      {/* Header & line count */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="text-xl font-semibold tracking-tight">Server log</h1>
          <span className="text-xs text-muted-foreground num">
            {shown.length} / {lines.length} lines
            {follow ? " · following" : " · paused"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant={follow ? "default" : "outline"}
            className="h-7 px-2 text-xs"
            onClick={() => (follow ? setFollow(false) : jumpToLatest())}
          >
            {follow ? <Pause className="size-3" /> : <Play className="size-3" />}
            {follow ? "Following" : "Follow"}
          </Button>
          {!follow && (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={jumpToLatest}>
              <ArrowDownToLine className="size-3" />
              Latest
            </Button>
          )}
          <Button
            size="sm"
            variant={wrap ? "secondary" : "outline"}
            className="h-7 px-2 text-xs"
            onClick={() => setWrap((w) => !w)}
            title="Toggle line wrapping"
          >
            <WrapText className="size-3" />
            Wrap
          </Button>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={handleCopy} disabled={shown.length === 0}>
            {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={handleDownload} disabled={shown.length === 0}>
            <Download className="size-3" />
            .log
          </Button>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={handleClear} disabled={lines.length === 0}>
            <Trash2 className="size-3" />
            Clear
          </Button>
          <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={handleReload} title="Reload full ring buffer">
            <RefreshCw className="size-3" />
            Reload
          </Button>
        </div>
      </div>

      {/* Diagnostics Strip */}
      {hasDiagnostics && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border bg-card px-3 py-2 text-xs">
          <button
            type="button"
            aria-pressed={category === "alerts"}
            onClick={() => setCategory(category === "alerts" ? "all" : "alerts")}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition-colors",
              diagnostics.errors > 0
                ? "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/20"
                : "border-border bg-muted/50 text-muted-foreground hover:bg-muted",
            )}
          >
            {diagnostics.errors} error{diagnostics.errors === 1 ? "" : "s"}
          </button>
          <button
            type="button"
            aria-pressed={category === "alerts"}
            onClick={() => setCategory(category === "alerts" ? "all" : "alerts")}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition-colors",
              diagnostics.warnings > 0
                ? "border-amber-500/40 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20"
                : "border-border bg-muted/50 text-muted-foreground hover:bg-muted",
            )}
          >
            {diagnostics.warnings} warning{diagnostics.warnings === 1 ? "" : "s"}
          </button>
          {diagnostics.idleUnloads > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-medium text-amber-500">
              {diagnostics.idleUnloads} idle TTL unload{diagnostics.idleUnloads === 1 ? "" : "s"}
            </span>
          )}
          {diagnostics.lastLoad && (
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-foreground/90 num">
              Last load: <strong className="font-medium">{diagnostics.lastLoad.model}</strong> · {diagnostics.lastLoad.seconds}s · {diagnostics.lastLoad.vram}
            </span>
          )}
          {diagnostics.prefixCache && (
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-muted-foreground">
              Cache: {diagnostics.prefixCache}
            </span>
          )}
          {diagnostics.ringGaps > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-500">
              {diagnostics.ringGaps} ring gap{diagnostics.ringGaps === 1 ? "" : "s"}
            </span>
          )}
          {diagnostics.perfNotes.map((note) => (
            <span
              key={note}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-500"
            >
              {note}
            </span>
          ))}
        </div>
      )}

      {/* Filters Toolbar */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter text or /regex/..."
              className="h-8 pr-7 pl-8 text-xs font-mono"
              aria-label="Filter log lines"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label="Clear search"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            aria-label="Filter by model"
            className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
          >
            <option value="all" className="bg-popover text-popover-foreground">All models</option>
            {models.map((m) => (
              <option key={m} value={m} className="bg-popover text-popover-foreground">{m}</option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {CATEGORIES.map((c) => (
              <Button
                key={c.id}
                size="sm"
                variant={category === c.id ? "default" : "outline"}
                className="h-6 px-2 text-xs"
                onClick={() => setCategory(c.id)}
              >
                {c.label}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {LEVELS.map(({ level, name }) => (
              <Button
                key={name}
                size="sm"
                variant={levels.has(level) ? "secondary" : "outline"}
                className="h-6 px-2 text-xs"
                onClick={() => toggleLevel(level)}
              >
                {name}
              </Button>
            ))}
          </div>
        </div>

        {regexError && (
          <div className="text-xs text-destructive">Regex error: {regexError}</div>
        )}
      </div>

      {error && lines.length > 0 && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
          Showing the last log lines — refresh failed: {error}. Retrying with backoff…
        </div>
      )}

      {/* Log Stream */}
      <Panel flush className="min-h-0 flex-1">
        {error && lines.length === 0 ? (
          <div className="px-4 py-6 text-sm text-destructive">Could not load logs: {error}</div>
        ) : shown.length === 0 ? (
          <div className="flex flex-col items-start gap-2 px-4 py-6 text-sm text-muted-foreground">
            <span>
              {lines.length === 0
                ? "Nothing in the ring yet — the server has been quiet, or it just started."
                : regexError
                  ? "Fix the regular expression above to see matching lines."
                  : "No lines match the current filters."}
            </span>
            {lines.length > 0 && (
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={resetFilters}>
                Reset filters
              </Button>
            )}
          </div>
        ) : (
          <div
            ref={scrollBoxRef}
            onScroll={onScroll}
            className="h-full overflow-auto px-2 py-2 font-mono text-xs leading-5"
          >
            {shown.map((l) => {
              const tag = extractModelTag(l.text)
              const accent = lineRowAccent(l)
              return (
                <div
                  key={l.seq}
                  className={cn(
                    "flex items-baseline gap-2.5 rounded px-1.5",
                    wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
                    accent,
                  )}
                >
                  <span className="num shrink-0 select-none text-muted-foreground">{fClock(l.ts, true)}</span>
                  {tag && (
                    <span className="shrink-0 select-none rounded bg-muted px-1 py-px text-[10px] leading-tight text-muted-foreground">
                      {tag}
                    </span>
                  )}
                  <span className="min-w-0" style={{ color: levelTone(l.level) }}>{l.text}</span>
                </div>
              )
            })}
            <div ref={bottomRef} />
          </div>
        )}
      </Panel>
    </div>
  )
}
