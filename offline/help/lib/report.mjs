// Collects problems so that one run reports all of them.
const problems = []

export function fail(where, what) {
  problems.push(`${where}: ${what}`)
}

/** Stop the build if anything was reported since the last check. */
export function check(stage) {
  if (!problems.length) return
  console.error(`\n${stage}: ${problems.length} problem(s)`)
  for (const p of problems) console.error(`  ${p}`)
  process.exit(1)
}
