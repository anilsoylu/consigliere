#!/usr/bin/env node
// Checks the shape of a review, never the code it reviewed. The assertion list is fixed, it
// runs once, and its result goes to root — never back to the reviewer. That missing edge is
// what stops a mismatch from opening another review round.

import { readFileSync } from 'node:fs'

const [diffPath, findingsPath] = process.argv.slice(2)
if (!diffPath || !findingsPath) {
  console.error('usage: review-lint.mjs <diff-file> <findings-json>')
  process.exit(2)
}

const CAPS = { ADOPT: 5, NOTE: 6 }
const SEVERITIES = { C: ['blocker', 'should-fix', 'nit'], S: ['should-fix', 'nit'] }

// path -> [[start, end], …] over the post-image, the side a finding cites.
const hunks = new Map()
let file = null
for (const line of readFileSync(diffPath, 'utf8').split('\n')) {
  const plus = line.match(/^\+\+\+ (?:b\/)?(.+?)(?:\t.*)?$/)
  if (plus) {
    file = plus[1]
    hunks.set(file, [])
    continue
  }
  const at = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))?/)
  if (at && file) {
    const start = +at[1]
    hunks.get(file).push([start, start + (at[2] === undefined ? 1 : +at[2]) - 1])
  }
}

const findings = JSON.parse(readFileSync(findingsPath, 'utf8'))
const problems = []
const counts = {}
const ids = { C: [], S: [] }

for (const f of findings) {
  counts[f.label] = (counts[f.label] || 0) + 1
  if (!(f.label in CAPS)) problems.push(`label "${f.label}" is neither ADOPT nor NOTE — ${f.file}:${f.line}`)

  const id = String(f.id ?? '').match(/^([CS])(\d+)$/)
  if (!id) problems.push(`id "${f.id}" is not C<n> or S<n> — ${f.file}:${f.line}`)
  else {
    const [, section, n] = id
    ids[section].push(+n)
    if (!SEVERITIES[section].includes(f.severity)) problems.push(`${f.id}: severity "${f.severity}" is not allowed in its section`)
    if ((f.severity === 'blocker') !== (f.label === 'ADOPT')) problems.push(`${f.id}: blocker and ADOPT must go together`)
  }

  // A finding on unchanged code that the change breaks cites that code and names the breaking
  // changed line in `cause` ("file:line"); the hunk check runs on the cause.
  const cause = f.cause == null ? null : String(f.cause)
  const [file, line] = cause ? [cause.replace(/:\d+$/, ''), cause.match(/:(\d+)$/)?.[1]] : [f.file, f.line]
  const cited = [...hunks.keys()].find((p) => p === file || p.endsWith(`/${file}`) || file.endsWith(`/${p}`))
  if (!cited) {
    problems.push(`${file} is not in the diff that was reviewed`)
    continue
  }
  const start = parseInt(String(line), 10)
  if (!Number.isNaN(start) && !hunks.get(cited).some(([a, b]) => start >= a && start <= b))
    problems.push(`${file}:${line} is outside every changed hunk`)
}

for (const [section, ns] of Object.entries(ids)) {
  const sorted = [...ns].sort((a, b) => a - b)
  if (sorted.some((n, i) => n !== i + 1)) problems.push(`${section} ids are not 1..${ns.length} without gaps or repeats: ${sorted.join(', ')}`)
}

for (const [label, cap] of Object.entries(CAPS))
  if ((counts[label] || 0) > cap) problems.push(`${counts[label]} ${label} findings, cap is ${cap}`)

for (const p of problems) console.log(p)

// Shadow mode: it reports, it does not gate. The exit code stays 0 until it has run clean on
// enough real reviews to have earned one.
process.exit(0)
