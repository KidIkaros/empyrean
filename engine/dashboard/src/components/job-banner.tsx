// A fleet-wide job strip: install, auto-tune, and audit work must stay visible from every page.
import { useEffect, useState } from "react"
import { CheckCircle2, ChevronRight, Loader2, XCircle } from "lucide-react"
import { fetchOnboardStatus, type OnboardJob } from "@/lib/hub"
import { hubJobsHref } from "@/lib/ui"

const MODE_LABEL: Record<OnboardJob["mode"], string> = { tune: "Auto-tune", add: "Install", audit: "Audit" }

export function JobBanner() {
  const [status, setStatus] = useState<{ active: boolean; job: OnboardJob | null }>({ active: false, job: null })
  const [finished, setFinished] = useState<OnboardJob | null>(null)

  useEffect(() => {
    let alive = true
    let timer: number | undefined
    let sawActive = false
    let failureSeen = false
    const schedule = (ms: number) => {
      window.clearTimeout(timer)
      if (alive) timer = window.setTimeout(poll, ms)
    }
    const poll = () => {
      fetchOnboardStatus()
        .then((res) => {
          if (!alive) return
          failureSeen = false
          if (res.active) {
            sawActive = true
            setFinished(null)
          } else if (sawActive && res.job && res.job.status !== "running") {
            sawActive = false
            setFinished(res.job)
            window.setTimeout(() => { if (alive) setFinished(null) }, 15000)
          }
          setStatus(res)
          schedule(res.active ? 1500 : 3000)
        })
        .catch(() => {
          failureSeen = true
          schedule(failureSeen ? 8000 : 3000)
        })
    }
    poll()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [])

  const job = status.active && status.job?.status === "running" ? status.job : finished
  if (!job) return null

  if (job.status === "running") {
    return (
      <a
        href={hubJobsHref}
        className="flex items-center gap-2 border-b border-primary/25 bg-primary/10 px-3 py-1.5 text-xs text-primary transition-colors hover:bg-primary/15 md:px-5"
      >
        <Loader2 className="size-3.5 shrink-0 animate-spin" />
        <span className="min-w-0 flex-1 truncate font-medium">
          {MODE_LABEL[job.mode]} running · {job.target}
          {job.stage ? <span className="font-normal text-muted-foreground"> · {job.stage}</span> : null}
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 font-medium">View progress <ChevronRight className="size-3.5" /></span>
      </a>
    )
  }

  const ok = job.status === "done"
  return (
    <a
      href={hubJobsHref}
      className={`flex items-center gap-2 border-b px-3 py-1.5 text-xs transition-colors md:px-5 ${ok ? "border-ok/30 bg-ok/10 text-ok hover:bg-ok/15" : "border-bad/35 bg-bad/10 text-bad hover:bg-bad/15"}`}
    >
      {ok ? <CheckCircle2 className="size-3.5 shrink-0" /> : <XCircle className="size-3.5 shrink-0" />}
      <span className="min-w-0 flex-1 truncate font-medium">
        {MODE_LABEL[job.mode]} {job.status} · {job.target}
      </span>
      <span className="inline-flex shrink-0 items-center gap-0.5 font-medium">Open results <ChevronRight className="size-3.5" /></span>
    </a>
  )
}
