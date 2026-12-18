// The server's own recent lines, read from the in-process ring through /admin/logs. The page
// cannot tail a file — the server it would tail is the one serving it — so the ring answers
// instead. Polls incrementally by sequence number: a quiet server costs one tiny answer a poll.
import { useEffect, useRef, useState } from "react"
import { Panel } from "@/components/bits"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"
import { fClock } from "@/lib/format"
import { LEVELS, levelTone, mergeLines, visibleLines, type LogLine } from "@/lib/logfeed"

interface LogsBody { entries: LogLine[]; newest: number }

const DEFAULT_LEVELS = new Set([0, 1, 2])

export function Logs() {
  const [lines, setLines] = useState<LogLine[]>([])
  const [error, setError] = useState<string | null>(null)
  const [levels, setLevels] = useState<ReadonlySet<number>>(DEFAULT_LEVELS)
  const [follow, setFollow] = useState(true)
  const sinceRef = useRef(0)
  const bottomRef = useRef<HTMLDivElement>(null)
  const scrollBoxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let alive = true
    const poll = () => {
      if (document.hidden) return
      api<LogsBody>(`admin/logs?since=${sinceRef.current}&tail=300`)
        .then((d) => {
          if (!alive) return
          sinceRef.current = d.newest
          setError(null)
          if (d.entries.length) setLines((have) => mergeLines(have, d.entries))
        })
        .catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    }
    poll()
    const timer = window.setInterval(poll, 2000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [])

  /* Follow means the view sticks to the newest line — until the operator scrolls up to read,
   * which is itself the statement that following should pause. Scrolling back to the bottom
   * re-arms it. */
  useEffect(() => {
    if (follow) bottomRef.current?.scrollIntoView({ block: "end" })
  }, [lines, follow])
  const onScroll = () => {
    const el = scrollBoxRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    setFollow(atBottom)
  }

  const shown = visibleLines(lines, levels)
  const toggle = (lv: number) => {
    setLevels((cur) => {
      const next = new Set(cur)
      if (next.has(lv)) next.delete(lv)
      else next.add(lv)
      return next
    })
  }

  return (
    <div className="flex h-full flex-col gap-4 p-4 md:p-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="text-xl font-semibold tracking-tight">Server log</h1>
        <div className="flex items-center gap-1.5">
          {LEVELS.map(({ level, name }) => (
            <Button key={name} size="sm" variant={levels.has(level) ? "default" : "outline"} className="h-6 px-2 text-xs" onClick={() => toggle(level)}>
              {name}
            </Button>
          ))}
        </div>
        <span className="text-xs text-muted-foreground">
          {shown.length} lines{follow ? " · following" : " · paused — scroll to the end to follow"}
        </span>
      </div>
      <Panel flush className="min-h-0 flex-1">
        {error ? (
          <div className="px-4 py-6 text-sm text-destructive">{error}</div>
        ) : shown.length === 0 ? (
          <div className="px-4 py-6 text-sm text-muted-foreground">
            {lines.length === 0 ? "Nothing in the ring yet — the server has been quiet, or it just started." : "No lines at the selected levels."}
          </div>
        ) : (
          <div ref={scrollBoxRef} onScroll={onScroll} className="h-full overflow-y-auto px-3 py-2 font-mono text-xs leading-5">
            {shown.map((l) => (
              <div key={l.seq} className="flex gap-3 whitespace-pre-wrap break-all">
                <span className="num shrink-0 select-none text-muted-foreground">{fClock(l.ts, true)}</span>
                <span className="min-w-0" style={{ color: levelTone(l.level) }}>{l.text}</span>
              </div>
            ))}
            <div ref={bottomRef} />
          </div>
        )}
      </Panel>
    </div>
  )
}
