import * as React from "react"
import { cn } from "cn"

type SliderProps = {
  value: number
  min: number
  max: number
  step?: number
  disabled?: boolean
  onValueChange: (value: number) => void
  className?: string
  "aria-label"?: string
  id?: string
}

/** Accessible power-user range slider styled consistently with Empyrean Studio controls. */
export function Slider({
  value,
  min,
  max,
  step = 1,
  disabled = false,
  onValueChange,
  className,
  ...rest
}: SliderProps) {
  const clamped = Math.min(max, Math.max(min, Number.isFinite(value) ? value : min))
  const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0
  const style: React.CSSProperties = {
    background: `linear-gradient(to right, var(--primary) 0%, var(--primary) ${pct}%, var(--muted) ${pct}%, var(--muted) 100%)`,
  }
  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={clamped}
      disabled={disabled}
      onChange={(e) => onValueChange(Number(e.target.value))}
      style={style}
      className={cn(
        "h-2 w-full cursor-pointer appearance-none rounded-full transition-opacity outline-none",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        "disabled:cursor-not-allowed disabled:opacity-45",
        "[&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full",
        "[&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-primary/40 [&::-webkit-slider-thumb]:bg-background",
        "[&::-webkit-slider-thumb]:shadow-sm [&::-webkit-slider-thumb]:transition-transform hover:[&::-webkit-slider-thumb]:scale-110",
        "[&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border",
        "[&::-moz-range-thumb]:border-primary/40 [&::-moz-range-thumb]:bg-background [&::-moz-range-thumb]:shadow-sm",
        className,
      )}
      {...rest}
    />
  )
}
