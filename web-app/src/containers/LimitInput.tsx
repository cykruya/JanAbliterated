import { useState } from 'react'
import { Input } from '@/components/ui/input'

type LimitInputProps = {
  value: number
  /** What an empty field stands for. */
  defaultValue: number
  /** Called with every number there is while the user types. */
  onChange: (value: number) => void
  onBlur?: () => void
  step?: number
  /** Whether it may be a part of a whole number, too. */
  fractions?: boolean
  'aria-label': string
  'data-testid'?: string
}

/** A number from 0, which stands for no limit. */
export function LimitInput({
  value,
  defaultValue,
  onChange,
  onBlur,
  fractions = false,
  step,
  ...props
}: LimitInputProps) {
  // What is typed, as long as it is not what is set.
  const [text, setText] = useState<string>()

  return (
    <Input
      type="number"
      min={0}
      step={fractions ? 'any' : step}
      className="w-28"
      value={text ?? value}
      placeholder={String(defaultValue)}
      onChange={(event) => {
        const typed = event.target.value
        const isNumber =
          (fractions ? /^\d+(\.\d+)?$/ : /^\d+$/).test(typed) &&
          Number(typed) <= Number.MAX_SAFE_INTEGER
        setText(isNumber ? undefined : typed)
        if (isNumber) onChange(Number(typed))
        else if (typed === '') onChange(defaultValue)
      }}
      onBlur={() => {
        setText(undefined)
        onBlur?.()
      }}
      {...props}
    />
  )
}
