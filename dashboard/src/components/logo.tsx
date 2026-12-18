// The mark: an E in four solid pieces, its stem and its three bars, the middle one
// shortened. It takes the current text colour. (The radiance mark was an R in the same
// language; the rebrand keeps the geometry, changes the letter.)
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true" fill="currentColor">
      <rect x="17" y="11" width="8" height="42" />
      <rect x="29" y="11" width="21" height="8" />
      <rect x="29" y="28" width="15" height="8" />
      <rect x="29" y="45" width="21" height="8" />
    </svg>
  )
}
