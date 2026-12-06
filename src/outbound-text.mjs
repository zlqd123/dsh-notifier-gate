// QQ text preparation must run on the complete text, before summary truncation.
// This handles inline links and obvious paths without changing Markdown layout.

const localUri = /^(?:file:\/\/|vscode(?:-insiders)?:\/\/file\/|sandbox:\/)/i
const externalDestination = /^(?:[a-z][a-z\d+.-]*:|\/\/[^/\s]+\.[^/\s]+(?:\/|$))/i
const drivePath = /^[a-z]:[\\/]/i
const localStart = /file:\/\/|vscode(?:-insiders)?:\/\/file\/|sandbox:\/|[a-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?=[^/\s]+\/|[^/\s]+\.[a-z\d]{1,16}(?:[\s:?#),.;!?]|$))/gi
const nextAbsolute = /^(?:file:\/\/|vscode(?:-insiders)?:\/\/file\/|sandbox:\/|[a-z]:[\\/]|\\\\|\/)/i

function destinationOf(body) {
  const value = body.trim()
  if (value.startsWith('<')) {
    const end = value.indexOf('>')
    return end === -1 ? value.slice(1) : value.slice(1, end)
  }
  // A trailing Markdown title is metadata, rather than part of a local path.
  return value.replace(/\s(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/, '').trim()
}

function isLocalDestination(destination) {
  if (destination === '' || /^[#?]/.test(destination)) return false
  if (localUri.test(destination) || drivePath.test(destination)) return true
  if (/^[^/\\:\s]+\.[a-z\d]+:\d+(?::\d+)?$/i.test(destination)) return true
  // Other scheme-bearing destinations, including HTTP(S), mailto and editor
  // extension URLs, remain external. Unqualified destinations are local files.
  return !externalDestination.test(destination)
}

function basenameOf(path) {
  const clean = path.replace(localUri, '')
    .replace(/#(?:L?\d+(?:[-:]L?\d+)?)(?::\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/[\\/]+$/, '')
  const name = clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1)
  try { return decodeURIComponent(name) } catch { return name }
}

function externalUrls(text) {
  const urls = []
  for (let index = 0; index < text.length; index++) {
    if (!/[a-z]/i.test(text[index]) || (index > 0 && /[a-z\d+./\\-]/i.test(text[index - 1]))) continue
    let colon = index + 1
    while (colon < text.length && /[a-z\d+.-]/i.test(text[colon])) colon++
    if (text[colon] !== ':') { index = colon - 1; continue }
    let end = colon + 1
    while (end < text.length && !/[\s<>"'`]/.test(text[end])) end++
    const value = text.slice(index, end)
    if (!localUri.test(value) && !drivePath.test(value)) urls.push({ index, text: value })
    index = end - 1
  }
  return urls
}

function linkDelimiters(text) {
  const labels = new Map()
  const starts = new Set()
  const square = []
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\\') { index++; continue }
    if (text[index] === '[') square.push(index)
    if (text[index] !== ']' || square.length === 0) continue
    labels.set(square.pop(), index)
    if (text[index + 1] === '(') starts.add(index + 1)
  }
  const bodies = new Map()
  const round = []
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '\\' && /[\\()[\]<>"']/.test(text[index + 1] ?? '')) { index++; continue }
    const frame = round.at(-1)
    if (frame?.quote) { if (char === frame.quote) frame.quote = ''; continue }
    if (frame?.angle) { if (char === '>') frame.angle = false; continue }
    if (frame?.link && frame.leading && char === '<') { frame.angle = true; frame.leading = false; continue }
    if (frame && !/\s/.test(char)) frame.leading = false
    if (frame?.titles && (char === '"' || char === "'") && /\s/.test(text[index - 1] ?? '')) { frame.quote = char; continue }
    if (char === '(') {
      const link = starts.has(index)
      round.push({ start: index, link, leading: true, titles: link || frame?.titles, quote: '', angle: false })
    }
    if (char === ')' && round.length !== 0) bodies.set(round.pop().start, index)
  }
  return { labels, bodies }
}

function inlineLinkAt(text, start, delimiters) {
  const open = start + (text[start] === '!' ? 1 : 0)
  const close = delimiters.labels.get(open)
  if (close === undefined || text[close + 1] !== '(') return undefined
  const end = delimiters.bodies.get(close + 1)
  if (end === undefined) return undefined
  return {
    end: end + 1,
    label: text.slice(open + 1, close),
    destination: destinationOf(text.slice(close + 2, end)),
  }
}

function pathEnd(text, start) {
  // Delimited paths may contain spaces and parentheses without ambiguity.
  const before = text[start - 1]
  if (before === '<' || before === '"' || before === "'" || before === '`') {
    const closing = text.indexOf(before === '<' ? '>' : before, start)
    if (closing !== -1 && !/[\r\n]/.test(text.slice(start, closing))) return closing
  }
  let end = start
  let depth = 0
  for (; end < text.length; end++) {
    const char = text[end]
    if (/[\r\n<>"'`\[\]{},;!?，。；！？]/.test(char)) break
    if (/\s/.test(char) && nextAbsolute.test(text.slice(end + 1, end + 32))) break
    if (char === '(') depth++
    if (char === ')' && depth-- === 0) break
  }
  const candidate = text.slice(start, end)
  const lastSlash = Math.max(candidate.lastIndexOf('/'), candidate.lastIndexOf('\\'))
  // Prefer the first filename ending after the last path separator. This scans
  // each candidate once, rather than rescanning a long suffix for every dot.
  const fileEnd = /\.[a-z\d]{1,16}(?:(?:#L?\d+(?:[-:]L?\d+)?)(?::\d+)?|:\d+(?::\d+)?)?(?=\s|[.)]|$)/gi
  for (const match of candidate.matchAll(fileEnd)) {
    if (match.index > lastSlash) return start + match.index + match[0].length
  }
  const firstSpace = candidate.search(/\s/)
  return start + (firstSpace === -1 ? candidate.replace(/[.:]+$/, '').length : firstSpace)
}

function stripPathChunk(text) {
  let output = ''
  let cursor = 0
  localStart.lastIndex = 0
  for (let match; (match = localStart.exec(text)) !== null;) {
    const start = match.index
    // Do not reinterpret a URL path, a relative segment or a word's substring
    // as a new absolute path.
    if (start > 0 && /[\p{L}\p{N}_@/\\]/u.test(text[start - 1])) continue
    const end = pathEnd(text, start)
    if (end <= start) continue
    const angleWrapped = text[start - 1] === '<' && text[end] === '>'
    output += text.slice(cursor, angleWrapped ? start - 1 : start) + basenameOf(text.slice(start, end))
    cursor = end + (angleWrapped ? 1 : 0)
    localStart.lastIndex = cursor
  }
  return output + text.slice(cursor)
}

function stripBarePaths(text) {
  let output = ''
  let cursor = 0
  for (const url of externalUrls(text)) {
    output += stripPathChunk(text.slice(cursor, url.index)) + url.text
    cursor = url.index + url.text.length
  }
  return output + stripPathChunk(text.slice(cursor))
}

/**
 * Turn local Markdown file/image links into readable labels and obvious bare
 * absolute paths into basenames. Preserve external links and message layout.
 * Call this before truncating a summary, and again at the final QQ boundary.
 * @param {string} text
 * @returns {string}
 */
export function stripLocalFileLinks(text) {
  if (typeof text !== 'string' || text === '') return typeof text === 'string' ? text : String(text ?? '')
  const delimiters = linkDelimiters(text)
  const urls = externalUrls(text)
  let output = ''
  let cursor = 0
  let urlIndex = 0
  for (let index = 0; index < text.length; index++) {
    while (urlIndex < urls.length && urls[urlIndex].index + urls[urlIndex].text.length <= index) urlIndex++
    const url = urls[urlIndex]
    if (url !== undefined && url.index <= index) { index = url.index + url.text.length - 1; continue }
    if (text[index] !== '[' && !(text[index] === '!' && text[index + 1] === '[')) continue
    const link = inlineLinkAt(text, index, delimiters)
    if (link === undefined) continue
    output += stripBarePaths(text.slice(cursor, index))
    if (isLocalDestination(link.destination)) {
      const label = link.label.replace(/\\([\\[\]()!<>])/g, '$1')
      output += stripBarePaths(label || basenameOf(link.destination))
    } else {
      output += text.slice(index, link.end)
    }
    cursor = link.end
    index = link.end - 1
  }
  return output + stripBarePaths(text.slice(cursor))
}
