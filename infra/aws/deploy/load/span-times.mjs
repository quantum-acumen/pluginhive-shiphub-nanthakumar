import { readFileSync } from 'node:fs'

const source = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'))
const spans = []

function addSegment(segment, parent = segment.parent_id) {
  if (Number.isFinite(segment.start_time) && Number.isFinite(segment.end_time)) {
    spans.push({ id: segment.id, parent, name: segment.name,
      start: segment.start_time * 1000, end: segment.end_time * 1000 })
  }
  for (const child of segment.subsegments ?? []) addSegment(child, segment.id)
}

for (const trace of source.Traces ?? []) {
  for (const { Document } of trace.Segments) addSegment(JSON.parse(Document))
}
for (const trace of source.data ?? []) {
  for (const span of trace.spans ?? []) {
    spans.push({ id: span.spanID, parent: span.references?.find(({ refType }) => refType === 'CHILD_OF')?.spanID,
      name: span.operationName, start: span.startTime / 1000, end: (span.startTime + span.duration) / 1000 })
  }
}
if (!spans.length) throw new Error('Pass a saved X-Ray or Jaeger trace containing completed spans.')

const uniqueSpans = [...new Map(spans.map((span) => [span.id, span])).values()]
const childrenByParent = new Map()
for (const span of uniqueSpans) {
  const children = childrenByParent.get(span.parent) ?? []
  children.push(span)
  childrenByParent.set(span.parent, children)
}
const results = uniqueSpans.map((span) => {
  const intervals = (childrenByParent.get(span.id) ?? []).map((child) =>
    [Math.max(span.start, child.start), Math.min(span.end, child.end)])
    .filter(([start, end]) => start < end).sort((first, second) => first[0] - second[0])
  let covered = 0
  let cursor = span.start
  for (const [start, end] of intervals) {
    covered += Math.max(0, end - Math.max(cursor, start))
    cursor = Math.max(cursor, end)
  }
  return { name: span.name, id: span.id, parent: span.parent ?? null,
    elapsedMs: +(span.end - span.start).toFixed(3),
    selfMs: +(span.end - span.start - covered).toFixed(3) }
})
console.log(JSON.stringify(results.sort((a, b) => b.selfMs - a.selfMs), null, 2))
