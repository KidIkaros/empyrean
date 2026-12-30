/* The transient feedback stack: completion and failure announcements for state crossings
 * observed by the fleet diff. Fixed top-right, self-dismissing, aria-live so a screen
 * reader hears them too — the dialog-closure the load flow never had. */
import { useEffect, useRef } from "react"
import { useNotices, type Notice } from "@/lib/notices"
import { sakugaNoticeIn } from "@/lib/sakuga"
import { AnimatePresence, motion } from "motion/react"

/* motion is the dashboard's one animation library (the operator's audit of fourteen
 * candidates, 2026-12-18): 200ms ease-out state crossings, no bouncy physics — the design
 * system's motion principle in its purest form. AnimatePresence gives departures the same
 * dignity as arrivals; a notice that vanishes mid-word reads as a glitch, not a decision.
 * Sakuga's smear and pop decorate the arrival without changing that timing. */
function NoticeItem({ n }: { n: Notice }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const id = window.setTimeout(() => sakugaNoticeIn(ref.current), 0)
    return () => window.clearTimeout(id)
  }, [n.id])
  return (
    <motion.div ref={ref} key={n.id}
      initial={{ opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 24 }}
      transition={{ duration: 0.2, ease: "easeOut" }}
      className="rounded-md border px-3 py-2 text-xs font-medium shadow-lg backdrop-blur-sm"
      style={n.tone === "good"
        ? { borderColor: "color-mix(in oklab, var(--color-emerald-500) 40%, transparent)", background: "color-mix(in oklab, var(--color-emerald-500) 12%, var(--background))", color: "var(--foreground)" }
        : { borderColor: "color-mix(in oklab, var(--destructive) 50%, transparent)", background: "color-mix(in oklab, var(--destructive) 12%, var(--background))", color: "var(--foreground)" }}>
      {n.text}
    </motion.div>
  )
}

export function Notices() {
  const notices = useNotices()
  return (
    <div className="pointer-events-none fixed right-4 top-4 z-50 flex w-80 flex-col gap-2" role="status" aria-live="polite">
      <AnimatePresence>
        {notices.map((n) => <NoticeItem key={n.id} n={n} />)}
      </AnimatePresence>
    </div>
  )
}
