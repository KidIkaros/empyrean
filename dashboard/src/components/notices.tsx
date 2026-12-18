/* The transient feedback stack: completion and failure announcements for state crossings
 * observed by the fleet diff. Fixed top-right, self-dismissing, aria-live so a screen
 * reader hears them too — the dialog-closure the load flow never had. */
import { useNotices } from "@/lib/notices"

export function Notices() {
  const notices = useNotices()
  if (!notices.length) return null
  return (
    <div className="pointer-events-none fixed right-4 top-4 z-50 flex w-80 flex-col gap-2" role="status" aria-live="polite">
      {notices.map((n) => (
        <div key={n.id} className="rounded-md border px-3 py-2 text-xs font-medium shadow-lg backdrop-blur-sm"
          style={n.tone === "good"
            ? { borderColor: "color-mix(in oklab, var(--color-emerald-500) 40%, transparent)", background: "color-mix(in oklab, var(--color-emerald-500) 12%, var(--background))", color: "var(--foreground)" }
            : { borderColor: "color-mix(in oklab, var(--destructive) 50%, transparent)", background: "color-mix(in oklab, var(--destructive) 12%, var(--background))", color: "var(--foreground)" }}>
          {n.text}
        </div>
      ))}
    </div>
  )
}
