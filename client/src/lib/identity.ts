// A random display name and cursor color for this tab, shown to other users next to the cursor.
// y-codemirror.next reads them from the awareness field `user` ({ name, color, colorLight }).

/** NATO phonetic alphabet. */
export const NAMES = [
  'Alfa', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India',
  'Juliett', 'Kilo', 'Lima', 'Mike', 'November', 'Oscar', 'Papa', 'Quebec', 'Romeo',
  'Sierra', 'Tango', 'Uniform', 'Victor', 'Whiskey', 'X-ray', 'Yankee', 'Zulu'
] as const

/** Dark enough that the white name label on the cursor stays readable. */
export const COLORS = ['#d62728', '#2e7d32', '#1f77b4', '#bf4800', '#7b1fa2', '#8c564b', '#c2185b', '#00838f'] as const

export interface Identity {
  name: string
  color: string
  /** Selection highlight: the same color at 20% opacity. */
  colorLight: string
}

export function randomIdentity(random: () => number = Math.random): Identity {
  const name = NAMES[Math.floor(random() * NAMES.length)]
  const color = COLORS[Math.floor(random() * COLORS.length)]
  return { name, color, colorLight: `${color}33` }
}
