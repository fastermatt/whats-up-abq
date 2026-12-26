#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import process from 'node:process'
import { createClient } from '@supabase/supabase-js'
import sharp from 'sharp'
import { renderIG } from './ig-render.mjs'
import { renderWeekendRoundup, weekendCaption } from './ig-weekend-roundup.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DENVER_TZ = 'America/Denver'
const DEFAULT_BASE_URL = 'http://localhost:3000'
const DEFAULT_FIXTURE = path.join(__dirname, 'fixtures', 'ig-events-week.json')
const TAG_HANDLES_PATH = path.join(__dirname, 'ig-tag-handles.json')
const OUT_DIR = '/tmp/ig-autopost'
const FRIDAY_ROUNDUP = {
  id: 'friday-roundup', kind: 'digest', period: 'friday-weekend', time: '12:00', reel: false,
}
// GitHub routinely starts scheduled jobs hours late (Nov 6 2026 ran 3.5h late and
// the old 15:23–18:00 window silently skipped the post). The window is wide on
// purpose; hasFridayPost() keeps the backup run from posting twice.
const FRIDAY_PUBLISH_END = '21:00'
// Hosts that may legitimately serve the admin publish API. Netlify redirects its
// *.netlify.app hostname to the primary custom domain with a 301, which would
// turn a POST into a GET, so redirects are followed by hand to these hosts only.
const PUBLISH_HOSTS = new Set(['abq-unplugged-v2.netlify.app', 'abqunplugged.com', 'www.abqunplugged.com'])

// Morning shift (9 AM MT): digest/roundup discovery posts for the week or weekend.
// All run as Reels for algorithm-boosted reach to non-followers.
const MORNING_ROTATION = {
  0: { id: 'weekly-summary',  kind: 'digest', period: 'this-week',    time: '09:00', reel: true },
  1: { id: 'weekly-summary',  kind: 'digest', period: 'this-week',    time: '09:00', reel: true },
  2: { id: 'top-three',       kind: 'digest', period: 'next-10',      time: '09:00', reel: true },
  3: { id: 'top-three',       kind: 'digest', period: 'next-10',      time: '09:00', reel: true },
  4: { id: 'weekend-digest',  kind: 'digest', period: 'this-weekend', time: '09:00', reel: true },
  5: { id: 'top-three',       kind: 'digest', period: 'this-weekend', time: '09:00', reel: true },
  6: { id: 'weekend-digest',  kind: 'digest', period: 'this-weekend', time: '09:00', reel: true },
}

// Evening shift (7:30 PM MT): mix of single-event spotlights and multi-event
// roundups. Data shows roundup format (247-263 reach) vs single-event (11-12
// reach) — 20x gap. Mon/Thu/Sat are roundup nights to match morning cadence.
const EVENING_ROTATION = {
  0: { id: 'terra',          kind: 'single', period: 'today-or-next', time: '19:30', cats: ['Arts & Theater', 'Music', 'Comedy'],  reel: true },  // Sun
  1: { id: 'top-three',      kind: 'digest', period: 'next-10',       time: '19:30',                                               reel: true },  // Mon — roundup
  2: { id: 'golden-hour',    kind: 'single', period: 'today-or-next', time: '19:30', cats: ['Comedy', 'Arts & Theater', 'Music'],  reel: true },  // Tue
  3: { id: 'split',          kind: 'single', period: 'today-or-next', time: '19:30', cats: ['Arts & Theater', 'Music'],            reel: true },  // Wed
  4: { id: 'weekend-digest', kind: 'digest', period: 'this-weekend',  time: '19:30',                                               reel: true },  // Thu — weekend preview
  5: { id: 'poster',         kind: 'single', period: 'today-or-next', time: '19:30', cats: ['Music', 'Festivals'],                 reel: true },  // Fri
  6: { id: 'top-three',      kind: 'digest', period: 'this-weekend',  time: '19:30',                                               reel: true },  // Sat — weekend picks
}

const SLOT_BY_ID = Object.fromEntries(
  [...Object.values(MORNING_ROTATION), ...Object.values(EVENING_ROTATION)]
    .map(slot => [slot.id, slot])
)

const SYSTEM_PROMPT = `You are a caption writer for ABQ Unplugged (@abqunplugged), Albuquerque's community events guide. You write the way a local who genuinely loves this city would write: warm, excited, helpful, never pushy.

ABQ Unplugged exists because we love Albuquerque and want it to flourish: the people, the businesses, the artists, coffee shops, libraries, kids, parks, community. Every caption should feel like a neighbor sharing something they think you'd enjoy, not a brand trying to sell something.

BRAND VOICE:
- Warm, celebratory, community-first
- Invites, never commands or pressures
- Celebrates the city and its venues, artists, and events
- Never uses FOMO ("don't miss," "last chance," "selling fast," "everyone will be there")
- Never talks down or implies judgment ("worth showing up for," "actually good")
- Never trash-talks or compares to other platforms
- No urgency language, no hype, no commands ("Get out there," "Go now", "Go", "Don't miss")
- Proper capitalization and grammar throughout
- Albuquerque references when natural: ABQ, Burque, the 505, Duke City, Nob Hill, Old Town, etc.

CAPTION STRUCTURE:
1. Warm opener line.
2. Concrete event detail from About or Highlights.
3. A why-go or local line from Local recommendation, Venue tips, or Nearby dining.
4. Practical info line using provided date, time, and venue.
5. Soft CTA: "Full details + more at the link in bio".
6. Final line with 4 to 6 tasteful, relevant hashtags mixing ABQ/local, category, and event-specific tags. Never more than 6.

For a DIGEST (multiple events), the IMAGE already lists every event with its day, time, and venue. Keep the caption SHORT: one warm hook line, one line of context, the CTA, then the hashtags. Do NOT re-list or describe the individual events. Aim for under 60 words before the hashtags.

For a REEL post (marked as such in the prompt), the first line must be a concise scroll-stopping hook — one short sentence that names what's happening and makes someone pause. Same-day wording like "tonight" or "this evening" is allowed only when the prompt explicitly says so. Close with one light engagement invite on the final line: "Which would you go to? 👇" or "Drop your pick below 👇" — keep it casual, never forced.

RULES:
- Never make up details not in the event data
- Use ONLY the provided fields. Never invent facts, reviews, venue details, artist details, crowd claims, dining, prices, or recommendations.
- Never use: "unforgettable," "epic," "hidden gem," "vibrant," "nestled," "don't miss," "you have to," "a night you won't forget," "fun for the whole family," "this is your sign"
- No FOMO, pressure, urgency, or commands.
- No em dashes. Use commas, periods, or line breaks.
- For any date, use the provided "Date" text EXACTLY as written. Never compute, infer, or state a day of the week that differs from the provided Date.
- No time-relative wording like "tonight," "this weekend," or "this week" unless the prompt explicitly says same-day wording is allowed.
- Never open with or state a relative day ("Thursday's here," "the weekend is here," "Friday brings"). Reference events only by the provided Date.
- Use at most ONE prestige adjective in the whole caption (legendary, iconic, timeless, acclaimed, world-renowned, beloved). Stacking them reads like AI.
- No soft commands either: avoid "make a night of it," "plan a...," "get ready," "arrive early," "don't forget," "grab a," "be sure to."
- Invent nothing about the crowd or experience ("you might get pulled on stage," "best sightlines") unless it is in the provided fields.
- The link in bio points to abqunplugged.com/ig, a fast event finder for tonight, tomorrow, this weekend, and local categories. Frame CTAs as "find more details" / "link in bio" not "get your tickets"
- Never name a ticket vendor or platform (Ticketmaster, SeatGeek, Eventbrite, etc.) and never add a "tickets available through X" line. It is not in the provided fields. Point people to abqunplugged.com for details and tickets.
- Use "Full details + more at the link in bio" for the CTA line
- Keep it scannable with line breaks.

OUTPUT FORMAT:
Return only the finished caption as plain text with real line breaks.
Do not return JSON, markdown, code fences, labels, or explanation.`

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith('--')) args[key] = true
    else {
      args[key] = next
      i += 1
    }
  }
  return args
}

async function loadEnv() {
  for (const file of [
    path.join(__dirname, '.env'),
    path.join(__dirname, '..', '.env.local'),
    path.join(__dirname, '..', '.env'),
  ]) {
    try {
      const text = await readFile(file, 'utf8')
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
        if (!m || process.env[m[1]] !== undefined) continue
        process.env[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '')
      }
    } catch {}
  }
}

function denverDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: DENVER_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(date)
  const get = type => parts.find(p => p.type === type)?.value
  const iso = `${get('year')}-${get('month')}-${get('day')}`
  return { iso, weekday: get('weekday') }
}

function parseISODate(iso) {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
}

function addDays(iso, days) {
  const d = parseISODate(iso)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function weekdayIndex(iso) {
  return parseISODate(iso).getUTCDay()
}

// Correct, timezone-safe human date ("Friday, June 19, 2026"). parseISODate
// builds the date at UTC noon, so formatting in UTC yields the right calendar
// day + weekday. The caption model must use this verbatim (it guessed wrong
// weekdays when given the raw ISO date).
function humanDate(iso) {
  if (!iso) return null
  return parseISODate(iso).toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  })
}

function dateRangeFor(period, date, events = []) {
  if (period === 'this-week') return { start: date, end: addDays(date, 6) }
  if (period === 'next-10') return { start: date, end: addDays(date, 10) }
  if (period === 'friday-weekend') return { start: date, end: addDays(date, 2) }
  if (period === 'this-weekend') {
    const daysToSat = (6 - weekdayIndex(date) + 7) % 7
    const sat = addDays(date, daysToSat)
    return { start: sat, end: addDays(sat, 1) }
  }
  if (period === 'today-or-next') {
    const todayEvents = events.filter(e => e.date === date)
    if (todayEvents.length > 0) return { start: date, end: date }
    return { start: addDays(date, 1), end: addDays(date, 7) }
  }
  return { start: date, end: date }
}

function mdtIso(date, hhmm) {
  const [h, m] = hhmm.split(':').map(Number)
  const utcGuess = new Date(`${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`)
  const denverHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: DENVER_TZ, hour: '2-digit', hour12: false }).format(utcGuess))
  let offsetHours = h - denverHour
  if (offsetHours < -12) offsetHours += 24
  if (offsetHours > 12) offsetHours -= 24
  return new Date(Date.UTC(
    Number(date.slice(0, 4)),
    Number(date.slice(5, 7)) - 1,
    Number(date.slice(8, 10)),
    h + offsetHours,
    m,
    0,
    0,
  )).toISOString()
}

export function formatTime(time) {
  if (!time || typeof time !== 'string') return null
  const trimmed = time.trim()
  if (/^\d{1,2}:\d{2}\s*[AP]M$/i.test(trimmed)) {
    return trimmed.replace(/:00\s*/i, ' ').replace(/\s+/g, ' ').toUpperCase()
  }
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(trimmed)) {
    const [h, m] = trimmed.split(':').map(Number)
    const ampm = h >= 12 ? 'PM' : 'AM'
    return m === 0
      ? `${h % 12 || 12} ${ampm}`
      : `${h % 12 || 12}:${String(m).padStart(2, '0')} ${ampm}`
  }
  return trimmed
}

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function cleanHighlights(value) {
  return Array.isArray(value) ? value.map(cleanString).filter(Boolean).slice(0, 2) : []
}

function cleanNearbyDining(value) {
  return Array.isArray(value)
    ? value.map(item => {
      if (!item || typeof item !== 'object') return null
      const name = cleanString(item.name)
      const note = cleanString(item.note)
      return name ? (note ? `${name}: ${note}` : name) : null
    }).filter(Boolean).slice(0, 2)
    : []
}

function eventFromFixture(event) {
  const fallbackScore = heuristicScore({
    category: event.category,
    event_date: event.date,
    cached_photo_url: event.imageUrl,
    featured: event.featured,
  })
  return {
    id: String(event.id),
    title: cleanString(event.title) ?? '',
    date: String(event.date).slice(0, 10),
    localTime: event.localTime ?? null,
    time: formatTime(event.localTime ?? event.time),
    venue: cleanString(event.venue),
    category: cleanString(event.category),
    imageUrl: cleanString(event.imageUrl),
    popularityScore: Number(event.popularityScore ?? fallbackScore),
    featured: event.featured === true,
    about: cleanString(event.about),
    highlights: cleanHighlights(event.highlights),
    venueTips: cleanString(event.venueTips),
    localRec: cleanString(event.localRec),
    nearbyDining: cleanNearbyDining(event.nearbyDining),
    source: cleanString(event.source),
    imageStatus: cleanString(event.imageStatus),
    imageQuality: cleanString(event.imageQuality),
  }
}

function eventFromRow(row) {
  const raw = row.raw ?? {}
  const ai = row.ai_enrichment ?? {}
  const title = cleanString(raw.name) ?? cleanString(raw.title) ?? cleanString(row.venue_name) ?? ''
  const rawTime = raw?.dates?.start?.localTime ?? raw.time ?? raw.start_time ?? raw.local_time ?? null
  return {
    id: String(row.id),
    title,
    date: String(row.event_date).slice(0, 10),
    localTime: rawTime,
    time: formatTime(rawTime),
    venue: cleanString(row.venue_name),
    category: cleanString(row.category),
    imageUrl: cleanString(row.cached_photo_url),
    popularityScore: Number(row.popularity_score ?? heuristicScore(row)),
    featured: row.featured === true,
    about: cleanString(ai.about),
    highlights: cleanHighlights(ai.highlights),
    venueTips: cleanString(ai.venue_tips),
    localRec: cleanString(ai.local_rec),
    nearbyDining: cleanNearbyDining(ai.nearby_dining),
    source: cleanString(row.source),
    imageStatus: cleanString(row.image_status),
    imageQuality: cleanString(row.image_quality),
  }
}

function heuristicScore(row) {
  const catScore = {
    Festivals: 7.5,
    Music: 7.0,
    'Arts & Theater': 6.5,
    Comedy: 6.5,
    'Food & Drink': 6.0,
    Outdoor: 5.5,
    Sports: 5.5,
    Family: 5.0,
    Film: 4.5,
  }
  let score = catScore[String(row.category ?? '')] ?? 4
  const dow = weekdayIndex(String(row.event_date).slice(0, 10))
  if (dow === 5 || dow === 6) score += 1.5
  else if (dow === 4) score += 0.8
  else if (dow === 0) score += 0.5
  if (row.cached_photo_url) score += 0.3
  if (row.featured === true) score += 1.5
  return Math.min(10, Math.max(1, score))
}

function venueKey(venue) {
  return (venue ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20)
}

function titleKey(title) {
  return (title ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().split(/\s+/).slice(0, 2).join(' ')
}

function artistCore(title) {
  return (title ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim().split(/\s+/).slice(0, 5).join(' ')
}

function dedupeEvents(events) {
  const first = new Map()
  for (const event of events) {
    const key = `${event.date}|${venueKey(event.venue)}|${titleKey(event.title)}`
    const existing = first.get(key)
    if (!existing || event.popularityScore > existing.popularityScore) first.set(key, event)
  }

  const second = new Map()
  for (const event of first.values()) {
    const date = event.date
    const vkey = venueKey(event.venue)
    const core = artistCore(event.title)
    let merged = false
    for (const [key, existing] of second) {
      const [d2, v2] = key.split('|')
      if (d2 !== date || v2 !== vkey) continue
      const core2 = artistCore(existing.title)
      if (core && core2 && (core.includes(core2) || core2.includes(core))) {
        if (event.popularityScore > existing.popularityScore) second.set(key, event)
        merged = true
        break
      }
    }
    if (!merged) second.set(`${date}|${vkey}|${core}`, event)
  }
  // Sports feeds sometimes describe the same matchup once from each team's
  // perspective (for example "New Mexico Lobos" and "Mercyhurst Lakers").
  // Those titles do not resemble each other, but a venue cannot host two
  // different headline games on the same date. Keep the stronger row so an IG
  // roundup never presents the two sides of one game as separate picks.
  const sportsByVenueDate = new Map()
  const deduped = []
  for (const event of second.values()) {
    if (event.category !== 'Sports') {
      deduped.push(event)
      continue
    }
    const key = `${event.date}|${venueKey(event.venue)}`
    const existingIndex = sportsByVenueDate.get(key)
    if (existingIndex === undefined) {
      sportsByVenueDate.set(key, deduped.length)
      deduped.push(event)
    } else if (event.popularityScore > deduped[existingIndex].popularityScore) {
      deduped[existingIndex] = event
    }
  }
  return deduped
}

function hasRealPhoto(event) {
  const url = event.imageUrl ?? ''
  if (!url) return false
  if (event.imageQuality === 'rejected') return false
  // Direct-venue calendars frequently reuse the wrong flyer across nearby
  // events. Only let those images into auto-posts after explicit verification.
  if (event.source === 'local-venue' && event.imageStatus !== 'verified') return false
  return !/Horizontal-Rule|rocket_cropped/i.test(url)
}

function isIsotopesGame(event) {
  const text = `${event.title} ${event.venue} ${event.category}`.toLowerCase()
  return text.includes('isotopes') || text.includes('space cowboys at albuquerque') || (text.includes(' vs ') && text.includes('baseball'))
}

function filterIsotopesSpam(events) {
  let kept = false
  return events.filter(event => {
    if (!isIsotopesGame(event)) return true
    if (kept) return false
    kept = true
    return true
  })
}

// Quality gate: ABQ Unplugged features in-person events, so an event with no
// real venue (or an online/virtual/webinar "venue") is never auto-posted. This
// excludes the low-quality no-venue Eventbrite listings that otherwise slip into
// thin weeks (e.g. garbled webinar titles).
function passesQualityGate(event) {
  const venue = (event.venue ?? '').trim()
  if (!venue) return false
  if (/\b(online|virtual|webinar|zoom|livestream|live\s?stream|twitch)\b/i.test(venue)) return false
  return true
}

function selectDiverse(events, count) {
  const selected = []
  const seenCat = new Set()
  for (const event of events) {
    if (selected.length >= count) break
    const cat = event.category ?? '__none__'
    if (!seenCat.has(cat)) {
      seenCat.add(cat)
      selected.push(event)
    }
  }
  const selectedIds = new Set(selected.map(e => e.id))
  for (const event of events) {
    if (selected.length >= count) break
    if (!selectedIds.has(event.id)) {
      selected.push(event)
      selectedIds.add(event.id)
    }
  }
  return selected
}

function selectDistinctSeries(events, count) {
  const selected = []
  const seenSeries = new Set()
  for (const event of events) {
    const seriesKey = `${venueKey(event.venue)}|${artistCore(event.title)}`
    if (seenSeries.has(seriesKey)) continue
    seenSeries.add(seriesKey)
    selected.push(event)
    if (selected.length >= count) break
  }
  return selected
}

function eventInRange(event, range) {
  return event.date >= range.start && event.date <= range.end
}

function minutesFromTime(time) {
  const match = /^(\d{1,2})(?::(\d{2}))?\s([AP]M)$/u.exec(time ?? '')
  return match ? (Number(match[1]) % 12 + (match[3] === 'PM' ? 12 : 0)) * 60 + Number(match[2] ?? 0) : Infinity
}

function selectWeekendRoundup(pool, friday) {
  const selected = []
  const seriesKey = event => `${venueKey(event.venue)}|${artistCore(event.title)}`
  const seenSeries = new Set()
  const candidates = filterIsotopesSpam(pool.filter(event => {
    const start = minutesFromTime(event.time)
    return event.title && (event.date !== friday || (Number.isFinite(start) && start >= 18 * 60))
  }))
  for (const date of [friday, addDays(friday, 1), addDays(friday, 2)]) {
    const day = candidates.filter(event => event.date === date && !seenSeries.has(seriesKey(event)))
    const picks = selectDiverse(selectDistinctSeries(day, day.length), 3)
    picks.sort((a, b) => minutesFromTime(a.time) - minutesFromTime(b.time) || a.title.localeCompare(b.title))
    for (const event of picks) {
      seenSeries.add(seriesKey(event))
      selected.push(event)
    }
  }
  return selected
}

export function selectEvents(slot, allEvents, date, recentlyPostedIds) {
  const initialRange = dateRangeFor(slot.period, date, allEvents)
  const range = slot.period === 'today-or-next' ? dateRangeFor(slot.period, date, allEvents.filter(e => !recentlyPostedIds.has(e.id))) : initialRange
  const pool = dedupeEvents(allEvents)
    .filter(passesQualityGate)
    .filter(event => eventInRange(event, range))
    .filter(event => !recentlyPostedIds.has(event.id))
    .sort((a, b) => b.popularityScore - a.popularityScore)

  if (slot.kind === 'single') {
    const candidates = pool.filter(hasRealPhoto)
    const preferred = candidates.filter(event => slot.cats?.includes(event.category ?? ''))
    return [(preferred[0] ?? candidates[0])].filter(Boolean)
  }

  if (slot.id === FRIDAY_ROUNDUP.id) return selectWeekendRoundup(pool, date)

  if (slot.id === 'top-three') {
    const distinctSeries = selectDistinctSeries(filterIsotopesSpam(pool.filter(hasRealPhoto)), pool.length)
    return selectDiverse(distinctSeries, 3)
  }

  if (slot.id === 'weekly-summary') {
    const bestByDate = new Map()
    const seenSeries = new Set()
    for (const event of filterIsotopesSpam(pool)) {
      const seriesKey = `${venueKey(event.venue)}|${artistCore(event.title)}`
      if (bestByDate.has(event.date) || seenSeries.has(seriesKey)) continue
      bestByDate.set(event.date, event)
      seenSeries.add(seriesKey)
    }
    return selectDiverse([...bestByDate.values()], 5)
  }

  return selectDiverse(filterIsotopesSpam(pool), 5)
}

async function imageUrlIsUsable(url) {
  if (!/^https?:\/\//i.test(url ?? '')) return false
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return false
    const contentType = res.headers.get('content-type') ?? ''
    if (!contentType.startsWith('image/')) return false
    const contentLength = Number(res.headers.get('content-length') ?? 0)
    if (contentLength > 15 * 1024 * 1024) return false
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length === 0 || bytes.length > 15 * 1024 * 1024) return false
    const metadata = await sharp(bytes).metadata()
    return (metadata.width ?? 0) >= 320 && (metadata.height ?? 0) >= 180
  } catch {
    return false
  }
}

async function selectEventsWithUsablePhotos(slot, allEvents, date, recentlyPostedIds) {
  const excluded = new Set(recentlyPostedIds)
  const needed = slot.kind === 'single' ? 1 : slot.id === 'weekly-summary' ? 5 : slot.id === 'top-three' ? 3 : 5

  for (let attempt = 0; attempt < 6; attempt++) {
    const selected = selectEvents(slot, allEvents, date, excluded)
    if (selected.length === 0) return []
    const checks = await Promise.all(selected.map(event => imageUrlIsUsable(event.imageUrl)))
    const failed = selected.filter((_, index) => !checks[index])
    if (failed.length === 0 && selected.length >= needed) return selected
    for (const event of failed) excluded.add(event.id)
    if (failed.length === 0) return selected
    console.error(`[images] rejected ${failed.length} unavailable/undersized event image${failed.length === 1 ? '' : 's'}; selecting replacements`)
  }
  return []
}

function buildContext(slot, events, date) {
  if (slot.kind === 'single') {
    const event = events[0]
    return {
      title: event.title,
      date: event.date,
      time: event.time ?? undefined,
      venue: event.venue ?? undefined,
      category: event.category ?? undefined,
      imageUrl: event.imageUrl ?? undefined,
      tagline: event.about ?? `${event.category ?? 'Event'} in Albuquerque`,
      cta: 'abqunplugged.com',
    }
  }

  return {
    postDate: date,
    cta: 'abqunplugged.com',
    events: events.map(event => ({
      title: event.title,
      date: event.date,
      time: event.time ?? undefined,
      venue: event.venue ?? undefined,
      category: event.category ?? undefined,
      imageUrl: event.imageUrl ?? undefined,
    })),
  }
}

function renderCaptionContext(events, kind, date) {
  if (kind === 'single') {
    const event = events[0]
    return [
      `Title: ${event.title}`,
      event.category && `Category: ${event.category}`,
      event.date && `Date: ${humanDate(event.date)}`,
      event.time && `Time: ${event.time}`,
      event.venue && `Venue: ${event.venue}`,
      'Site URL: https://abqunplugged.com',
      event.about && `About: ${event.about}`,
      event.highlights.length > 0 && `Highlights: ${event.highlights.join(' | ')}`,
      event.venueTips && `Venue tips: ${event.venueTips}`,
      event.localRec && `Local recommendation: ${event.localRec}`,
      event.nearbyDining.length > 0 && `Nearby dining: ${event.nearbyDining.join(' | ')}`,
    ].filter(Boolean).join('\n')
  }

  return [
    `Digest date: ${humanDate(date)}`,
    'Events:',
    ...events.map((event, i) => [
      `${i + 1}. ${event.title}`,
      event.category && `   Category: ${event.category}`,
      event.date && `   Date: ${humanDate(event.date)}`,
      event.time && `   Time: ${event.time}`,
      event.venue && `   Venue: ${event.venue}`,
      event.about && `   About: ${event.about}`,
      event.highlights.length > 0 && `   Highlights: ${event.highlights.join(' | ')}`,
      event.venueTips && `   Venue tips: ${event.venueTips}`,
      event.localRec && `   Local recommendation: ${event.localRec}`,
    ].filter(Boolean).join('\n')),
    'Site URL: https://abqunplugged.com',
  ].join('\n')
}

// Hard cap + dedupe hashtags (the model sometimes emits 10-15). Strips all
// hashtags then re-appends the first `max` unique ones as a clean final line.
function capHashtags(caption, max = 6) {
  const tags = caption.match(/#[A-Za-z0-9_]+/g) || []
  if (tags.length <= max) return caption
  const kept = []
  const seen = new Set()
  for (const t of tags) {
    const k = t.toLowerCase()
    if (!seen.has(k)) { seen.add(k); kept.push(t) }
    if (kept.length >= max) break
  }
  const body = caption
    .replace(/#[A-Za-z0-9_]+/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
  return `${body}\n\n${kept.join(' ')}`
}

function stripFences(text) {
  let cleaned = text.trim()
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
  if (fence) cleaned = fence[1].trim()
  return cleaned.replace(/^```\s*/, '').replace(/\s*```$/, '').trim()
}

/**
 * Normalize model output before it can reach Instagram. The prompt now asks for
 * plain text, but this deliberately accepts old JSON-shaped responses too. Some
 * model responses contained invalid JSON or extra prose; the previous fallback
 * published the entire `{\"caption\": ...}` wrapper and literal `\\n` escapes.
 */
function captionFromJson(text) {
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed === 'string') return cleanString(parsed)
    if (parsed && typeof parsed === 'object') return cleanString(parsed.caption)
  } catch { return null }
  return null
}

function embeddedJsonCaption(text) {
  const objectStart = text.indexOf('{')
  const objectEnd = text.lastIndexOf('}')
  if (objectStart >= 0 && objectEnd > objectStart) {
    return captionFromJson(text.slice(objectStart, objectEnd + 1))
  }
  return null
}

function malformedWrapperCaption(text) {
  const wrapped = text.match(/^\s*\{?\s*["']?caption["']?\s*:\s*["']?([\s\S]*?)["']?\s*\}?\s*$/i)
  if (!wrapped) return null
  return cleanString(wrapped[1]
    .replace(/\\r\\n|\\n|\\r/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim())
}

export function parseCaptionResponse(content) {
  if (typeof content !== 'string') return null
  const cleaned = stripFences(content)
  if (!cleaned) return null
  return captionFromJson(cleaned)
    ?? embeddedJsonCaption(cleaned)
    ?? malformedWrapperCaption(cleaned)
    ?? cleanString(cleaned)
}

function looksSerialized(caption) {
  return /^\s*\{?\s*["']?caption["']?\s*:/i.test(caption)
    || /\\[nr]/.test(caption)
    || /["']\s*\}\s*$/.test(caption)
}

async function generateCaption(events, slot, date, reelNote = '') {
  const dryRun = process.argv.includes('--dry-run')
  if (!process.env.DEEPSEEK_API_KEY) {
    if (!dryRun) throw new Error('DEEPSEEK_API_KEY is required')
    return fallbackCaption(events, slot)
  }

  const userPrompt = `Write one Instagram caption for this ABQ Unplugged ${slot.kind === 'single' ? 'event' : 'event digest'}${reelNote}:

${renderCaptionContext(events, slot.kind, date)}

The link in bio goes to abqunplugged.com/ig, a focused event finder for tonight, tomorrow, this weekend, and categories. Frame any CTA around discovering event details and more local options, not getting tickets directly.`

  let res
  try {
    res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
    },
    body: JSON.stringify({
      model: 'deepseek-flash',
      thinking: { type: 'disabled' },
      temperature: 0.8,
      max_tokens: 1000,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    console.error('[caption] DeepSeek request failed; using deterministic fallback', error instanceof Error ? error.message : error)
    return fallbackCaption(events, slot)
  }
  if (!res.ok) {
    const errorBody = await res.text()
    if (res.status === 429 || res.status >= 500) {
      console.error(`[caption] DeepSeek API error ${res.status}; using deterministic fallback`, errorBody.slice(0, 300))
      return fallbackCaption(events, slot)
    }
    throw new Error(`DeepSeek API error ${res.status}: ${errorBody}`)
  }
  const data = await res.json()
  const content = data?.choices?.[0]?.message?.content
  if (!content) {
    console.error('[caption] DeepSeek returned no caption content; using deterministic fallback', {
      model: data?.model,
      finishReason: data?.choices?.[0]?.finish_reason,
      reasoningTokens: data?.usage?.completion_tokens_details?.reasoning_tokens,
    })
    return fallbackCaption(events, slot)
  }

  const caption = parseCaptionResponse(content)
  if (!caption || looksSerialized(caption)) {
    console.error('[caption] rejected serialized or malformed model output; using deterministic fallback')
    return fallbackCaption(events, slot)
  }
  // Replace em dashes (and stray "--") with a comma, collapsing surrounding
  // spaces so "word — that" becomes "word, that" (not "word , that").
  const cleaned = caption
    .replace(/\s*—\s*/g, ', ')
    .replace(/\s+--\s+/g, ', ')
    .replace(/ {2,}/g, ' ')
  return capHashtags(cleaned, 6)
}

export function fallbackCaption(events, slot) {
  if (slot.kind !== 'single') {
    return `A few ways to spend a little more time in Burque.\n\nWorth saving. Full details + more at the link in bio.\n\n#ABQ #Albuquerque #505 #Burque #ABQEvents #ThingsToDoABQ`
  }
  const body = slot.kind === 'single'
    ? `${events[0].title}\n${[events[0].date, events[0].time, events[0].venue].filter(Boolean).join(' · ')}`
    : events.map(event => `${event.title} · ${[event.date, event.time, event.venue].filter(Boolean).join(' · ')}`).join('\n')
  return `${body}\n\nFull details + more at the link in bio.\n\n#ABQ #Albuquerque #505 #Burque #ABQEvents #ThingsToDoABQ`
}

async function loadTagMap() {
  const data = JSON.parse(await readFile(TAG_HANDLES_PATH, 'utf8'))
  return {
    venues: data.venues ?? {},
    artists: data.artists ?? {},
  }
}

function mentionsFor(events, tagMap) {
  const handles = []
  for (const event of events) {
    const venueHandle = event.venue ? tagMap.venues[event.venue] : null
    if (venueHandle) handles.push(`@${venueHandle}`)
    const artistHandle = tagMap.artists[event.title]
    if (artistHandle) handles.push(`@${artistHandle}`)
  }
  return [...new Set(handles)]
}

function appendMentions(caption, mentions) {
  if (mentions.length === 0) return caption
  return `${caption.trim()}\n\n${mentions.join(' ')}`
}

export async function resolveCaption(override, generate, mentions = []) {
  const reviewed = cleanString(override)
  const caption = reviewed ? capHashtags(reviewed, 6) : await generate()
  return appendMentions(caption, mentions)
}

function supabaseClient() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('SUPABASE_URL/NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required')
  return createClient(url, key, { auth: { persistSession: false } })
}

async function loadFixtureEvents(fixturePath) {
  const json = JSON.parse(await readFile(fixturePath, 'utf8'))
  return (json.events ?? []).map(eventFromFixture)
}

const DATA_QUERY_ATTEMPTS = 3
const DATA_QUERY_TIMEOUT_MS = 25_000

async function withDataQueryRetries(label, queryFactory) {
  let lastError
  for (let attempt = 1; attempt <= DATA_QUERY_ATTEMPTS; attempt++) {
    try {
      const result = await queryFactory(AbortSignal.timeout(DATA_QUERY_TIMEOUT_MS))
      if (!result.error) return result.data
      lastError = new Error(result.error.message)
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
    if (attempt < DATA_QUERY_ATTEMPTS) {
      console.error(`[data] ${label} attempt ${attempt}/${DATA_QUERY_ATTEMPTS} failed; retrying: ${lastError.message}`)
      await new Promise(resolve => setTimeout(resolve, 1_500 * attempt))
    }
  }
  throw new Error(`${label} failed after ${DATA_QUERY_ATTEMPTS} attempts: ${lastError?.message ?? 'unknown error'}`)
}

async function loadLiveEvents(supabase, range, { requirePhoto = true } = {}) {
  const data = await withDataQueryRetries('Event query', signal => {
    let query = supabase.from('events')
      .select('id, source, raw, event_date, venue_name, category, cached_photo_url, popularity_score, featured, ai_enrichment, image_status, image_quality')
      .eq('hidden', false)
      .gte('event_date', range.start)
      .lte('event_date', range.end)
    if (requirePhoto) query = query.not('cached_photo_url', 'is', null)
    return query.order('event_date', { ascending: true }).limit(500).abortSignal(signal)
  })
  return (data ?? []).map(eventFromRow)
}

async function recentlyPostedIds(supabase) {
  const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()
  const data = await withDataQueryRetries('Recent post query', signal => supabase
      .from('ig_post_log')
      .select('event_id')
      .gte('posted_at', since)
      .not('event_id', 'is', null)
      .abortSignal(signal))
  return new Set((data ?? []).map(row => row.event_id).filter(Boolean))
}

async function uploadPng(supabase, buffer, date, slotId) {
  const digest = createHash('sha1').update(buffer).digest('hex').slice(0, 10)
  const filename = `ig-posts/autopost_${date}_${slotId}_${digest}.png`
  const { error } = await supabase.storage
    .from('event-photos')
    .upload(filename, buffer, { contentType: 'image/png', upsert: false })
  if (error) throw new Error(`Upload failed: ${error.message}`)
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
  return `${url}/storage/v1/object/public/event-photos/${filename}`
}

// Decorative font candidates — need a font with geometric Unicode symbols
// (◆ ★ ●) for the animated floating overlays. DejaVu is pre-installed on
// Ubuntu (GitHub Actions runners). The macOS fallback is best-effort.
const DECOR_FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',      // Ubuntu — primary
  '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',  // Ubuntu Noto
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf', // macOS
  '/Library/Fonts/Arial Unicode MS.ttf',                  // macOS alt
]

// Convert a rendered 9:16 PNG into a 9:16 MP4 Reel.
//
// Design rules (learned the hard way — July 2026 rebuild):
//   - The graphic and ALL text stay perfectly static. No zoom, no pan, no
//     crop. The input is already native 9:16 so nothing is cut off.
//   - Motion comes only from floating brand decoratives (◆ ★ ●) at 6-13%
//     opacity, hugging the corners and edges away from text.
//   - 8-second seamless loop: every angular frequency is an integer multiple
//     of 2π/8 (0.7854 or 1.5708 rad/s), so each element lands exactly on its
//     start position at t=8. No fades — the loop point is invisible when IG
//     replays, and short runtime = higher completion rate = wider reach.
// Requires ffmpeg on PATH. Some Homebrew builds omit libfreetype/drawtext;
// those still produce a valid static Reel instead of failing the entire post.
async function generateReel(pngPath) {
  const mp4Path = pngPath.replace(/\.png$/, '.mp4')

  // Find a font that covers the geometric symbol block (U+25A0–U+25FF)
  const fontFile = DECOR_FONT_CANDIDATES.find(p => existsSync(p))
  let hasDrawtext = false
  if (fontFile) {
    try {
      const filters = execFileSync('ffmpeg', ['-hide_banner', '-filters'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      hasDrawtext = /\bdrawtext\b/.test(filters)
    } catch {}
  }

  const decor = fontFile && hasDrawtext ? [
    // top-left diamond, terra — one slow orbit per loop
    `drawtext=fontfile=${fontFile}:text=◆:fontsize=96:fontcolor=0x9a442d@0.13:x=90+30*sin(0.7854*t):y=210+24*cos(0.7854*t)`,
    // top-right star, teal — drifts and twinkles (alpha pulse, 4s period)
    `drawtext=fontfile=${fontFile}:text=★:fontsize=84:fontcolor=0x006a62:alpha='0.09+0.06*sin(1.5708*t+0.8)':x=880+26*cos(0.7854*t+2.1):y=260+30*sin(0.7854*t+2.1)`,
    // left-edge circle, terra, mid-frame
    `drawtext=fontfile=${fontFile}:text=●:fontsize=58:fontcolor=0x9a442d@0.10:x=68+20*sin(1.5708*t+4.2):y=860+26*cos(0.7854*t+3.1)`,
    // right-edge diamond, teal, lower-mid
    `drawtext=fontfile=${fontFile}:text=◆:fontsize=62:fontcolor=0x006a62@0.10:x=952+22*cos(0.7854*t+5.0):y=1000+20*sin(1.5708*t+1.3)`,
    // small twinkle star, terra, top strip
    `drawtext=fontfile=${fontFile}:text=★:fontsize=46:fontcolor=0x9a442d:alpha='0.06+0.05*sin(1.5708*t+2.4)':x=300+24*sin(0.7854*t+1.7):y=150+18*cos(1.5708*t+2.6)`,
  ] : []

  const vf = [
    // Normalize to 1080×1920 in case the canvas exported at 2x pixel ratio.
    // Same aspect ratio — pure resize, never a crop.
    'scale=1080:1920:flags=lanczos',
    ...decor,
    'format=yuv420p',
  ].join(',')

  execFileSync('ffmpeg', [
    '-y', '-loop', '1', '-i', pngPath,
    '-vf', vf,
    '-t', '8', '-r', '30',
    '-c:v', 'libx264', '-crf', '20', '-preset', 'fast',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    mp4Path,
  ], { stdio: 'pipe' })
  return mp4Path
}

async function uploadMp4(supabase, mp4Path, date, slotId) {
  const buffer = await readFile(mp4Path)
  const digest = createHash('sha1').update(buffer).digest('hex').slice(0, 10)
  const filename = `ig-posts/autopost_${date}_${slotId}_${digest}.mp4`
  const { error } = await supabase.storage
    .from('event-photos')
    .upload(filename, buffer, { contentType: 'video/mp4', upsert: false })
  if (error) throw new Error(`MP4 upload failed: ${error.message}`)
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
  return `${url}/storage/v1/object/public/event-photos/${filename}`
}

// Category-to-visual mapping for DALL-E 3 prompts. Generates atmospheric
// backgrounds matched to the event's mood and scene when OPENAI_API_KEY is set.
// Style: linocut illustration, terra+teal+black+beige palette — matches site design.
const CATEGORY_VISUALS = {
  Music:           'make a lively concert image in Albuquerque with a full band on stage, crowd singing along and dancing with joy, guitars blazing',
  Comedy:          'comedy club stage in Albuquerque, spotlight on performer, audience laughing, warm intimate venue',
  'Arts & Theater':'dramatic theater stage in Albuquerque, performers in colorful costumes, golden footlights, audience watching',
  Festivals:       'outdoor street festival in Albuquerque plaza, vendor tents with colorful banners, crowd dancing and browsing, adobe buildings',
  'Food & Drink':  'lively brewery in Albuquerque, people toasting with craft beers, bartender at long tap bar, warm amber lighting',
  Outdoor:         'Sandia Mountains at golden hour, hot air balloon rising, vast New Mexico desert landscape below',
  Sports:          'packed sports stadium in Albuquerque at night, crowd cheering, bright field lights, electric atmosphere',
  Family:          'families exploring Albuquerque park on sunny day, children playing, cottonwood trees, Sandia Mountains backdrop',
  Film:            'outdoor film screening in Albuquerque park at night, audience on blankets under stars, glowing screen',
}

function buildImagePrompt(slot, events) {
  const catVisual = events.map(e => CATEGORY_VISUALS[e.category ?? '']).filter(Boolean)[0]
    ?? 'make a lively evening image in downtown Albuquerque with people celebrating, city lights, Sandia Mountains silhouette'
  return `${catVisual}, linocut hand drawn imagery using terra and teal and black and beige, bold outlines, flat graphic color, woodblock print style, expressive joyful people, no text, no logos, vertical composition`
}

async function generateOpenAIImage(prompt) {
  const key = process.env.OPENAI_API_KEY
  if (!key) return null
  try {
    const res = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'dall-e-3',
        prompt,
        n: 1,
        size: '1024x1792',
        quality: 'standard',
        response_format: 'b64_json',
      }),
    })
    if (!res.ok) {
      console.error(`[openai] API error ${res.status}: ${await res.text()}`)
      return null
    }
    const data = await res.json()
    const b64 = data?.data?.[0]?.b64_json
    if (!b64) { console.error('[openai] no image bytes in response'); return null }
    return Buffer.from(b64, 'base64')
  } catch (err) {
    console.error('[openai] image generation failed:', err instanceof Error ? err.message : err)
    return null
  }
}

async function uploadImageBuffer(supabase, buffer, mime, date, label, ext) {
  const digest = createHash('sha1').update(buffer).digest('hex').slice(0, 10)
  const filename = `ig-posts/autopost_${date}_${label}_${digest}.${ext}`
  const { error } = await supabase.storage
    .from('event-photos')
    .upload(filename, buffer, { contentType: mime, upsert: false })
  if (error) throw new Error(`Image upload failed: ${error.message}`)
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
  return `${url}/storage/v1/object/public/event-photos/${filename}`
}

async function queuePost(supabase, { date, slot, imageUrl, caption, events, mediaType = 'FEED', scheduledFor }) {
  const { data, error } = await supabase
    .from('ig_scheduled_posts')
    .insert({
      scheduled_for: scheduledFor ?? mdtIso(date, slot.time),
      media_type: mediaType,
      image_urls: [imageUrl],
      caption,
      event_id: slot.kind === 'single' ? events[0].id : null,
      status: 'pending',
    })
    .select('id')
    .single()
  if (error) throw new Error(`DB insert failed: ${error.message}`)
  return data.id
}

// Where a Friday roundup run's start time falls, in Denver time. GitHub starts
// scheduled jobs many hours late (on Dec 12 2026 the 12:23 PM Friday run began
// at 3:09 AM Saturday), so the workflow fires several times from the small hours
// of Friday and each run decides here whether to post, wait or stand down.
//   early: before the Friday window (a later run will post)
//   open:  inside the Friday publish window
//   late:  after the window closed; `friday` is the Friday it was meant for
export function fridayRunTiming(localToday, nowIso) {
  const day = weekdayIndex(localToday)
  if (day === 4) return { phase: 'early', friday: addDays(localToday, 1) }
  if (day === 5) {
    if (nowIso < mdtIso(localToday, FRIDAY_ROUNDUP.time)) return { phase: 'early', friday: localToday }
    if (nowIso < mdtIso(localToday, FRIDAY_PUBLISH_END)) return { phase: 'open', friday: localToday }
    return { phase: 'late', friday: localToday }
  }
  return { phase: 'late', friday: addDays(localToday, -((day - 5 + 7) % 7)) }
}

async function hasFridayPost(supabase, date) {
  const posts = await withDataQueryRetries('Friday publish history', signal => supabase
    .from('ig_post_log')
    .select('post_id')
    .gte('posted_at', mdtIso(date, '00:00'))
    .limit(1)
    .abortSignal(signal))
  return posts.length > 0
}

// Calls an admin API route, following up to two redirects to known hosts while
// keeping the method, body and admin cookie. A 3xx means the request was not
// processed, so repeating it at the new location cannot double-publish.
export async function adminFetch(pathname, { method = 'GET', body, timeoutMs = 45_000 } = {}) {
  const base = process.env.IG_BASE_URL
  const secret = process.env.ADMIN_SECRET
  if (!base || !secret) throw new Error('Instagram publishing endpoint and admin credential are required')
  let url = new URL(pathname, base)
  for (let hop = 0; hop < 3; hop++) {
    if (url.protocol !== 'https:' && url.hostname !== 'localhost') throw new Error(`Refusing non-HTTPS admin URL ${url.origin}`)
    const response = await fetch(url, {
      method,
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Cookie: `admin_token=${secret}` },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status < 300 || response.status >= 400) return response
    const location = response.headers.get('location')
    const next = location ? new URL(location, url) : null
    if (!next || !PUBLISH_HOSTS.has(next.hostname)) {
      throw new Error(`Admin API redirected to an unexpected location (${response.status} ${next?.origin ?? 'none'})`)
    }
    url = next
  }
  throw new Error('Admin API redirected too many times')
}

async function publishFridayRoundup(buffer, caption) {
  const jpeg = await sharp(buffer).jpeg({ quality: 90 }).toBuffer()
  const response = await adminFetch('/api/admin/ig/publish', {
    method: 'POST',
    body: JSON.stringify({
      imageDataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`, caption, mediaType: 'FEED',
    }),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result?.postId) {
    throw new Error(`Friday publish was not confirmed (HTTP ${response.status}). Check Instagram before any manual retry.`)
  }
  console.log(`Friday roundup published as Instagram post ${result.postId}`)
}

async function runFridayRoundup(date, events, dryRun) {
  const buffer = await renderWeekendRoundup(events)
  const caption = weekendCaption(events)
  if (dryRun) {
    await mkdir(OUT_DIR, { recursive: true })
    const pngPath = path.join(OUT_DIR, `${date}-weekend-roundup.png`)
    await writeFile(pngPath, buffer)
    await writeFile(path.join(OUT_DIR, `${date}-caption.txt`), caption + '\n')
    console.log(`Rendered ${events.length} weekend listings to ${pngPath}`)
    return
  }
  if (new Date().toISOString() >= mdtIso(date, FRIDAY_PUBLISH_END)) {
    throw new Error('Friday publish window closed during rendering; the weekend roundup was not posted')
  }
  await publishFridayRoundup(buffer, caption)
}

async function sendFailureAlert(date, slotId, error) {
  if (!process.env.RESEND_API_KEY || !process.env.ALERT_EMAIL) return
  const message = error instanceof Error ? error.message : String(error)
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: 'ABQ Unplugged <alerts@abqunplugged.com>',
      to: [process.env.ALERT_EMAIL],
      subject: `IG autopost failed ${date} ${slotId}`,
      text: `IG autopost failed ${date} ${slotId}: ${message}`,
    }),
  }).catch(alertErr => {
    console.error('Failure alert send failed:', alertErr instanceof Error ? alertErr.message : alertErr)
  })
}

async function sendEmailAlert(subject, text) {
  if (!process.env.RESEND_API_KEY || !process.env.ALERT_EMAIL) return
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
    body: JSON.stringify({ from: 'ABQ Unplugged <alerts@abqunplugged.com>', to: [process.env.ALERT_EMAIL], subject, text }),
  }).catch(err => console.error('alert send failed:', err instanceof Error ? err.message : err))
}

// Daily token health check. The long-lived USER token does NOT expire
// (expires_at: 0), but Meta's data_access_expires_at (~90 days, reset only by
// a Facebook re-login, NOT by token exchange) will stop posting if it lapses.
// Email a reminder when it's within 14 days so Matt can re-auth in time.
async function checkTokenHealth() {
  const token = process.env.INSTAGRAM_ACCESS_TOKEN
  const appId = process.env.INSTAGRAM_APP_ID || process.env.FACEBOOK_APP_ID
  const appSecret = process.env.INSTAGRAM_APP_SECRET || process.env.FACEBOOK_APP_SECRET
  if (!token || !appId || !appSecret) {
    console.warn('token health check skipped (need INSTAGRAM_ACCESS_TOKEN + APP_ID + APP_SECRET)')
    return
  }
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(appId)}|${encodeURIComponent(appSecret)}`)
    const d = (await res.json())?.data || {}
    if (d.is_valid === false) {
      await sendEmailAlert('Instagram token INVALID', 'The @abqunplugged access token failed validation. Re-authenticate via the app OAuth to resume autoposting.')
      return
    }
    if (d.data_access_expires_at) {
      const days = Math.round((d.data_access_expires_at - Math.floor(Date.now() / 1000)) / 86400)
      const onIso = new Date(d.data_access_expires_at * 1000).toISOString().slice(0, 10)
      console.log(`token ok; data-access expires ${onIso} (${days}d); token expiry: ${d.expires_at ? new Date(d.expires_at * 1000).toISOString().slice(0, 10) : 'never'}`)
      if (days <= 14) {
        await sendEmailAlert(
          `Instagram data-access expires in ${days} days`,
          `Meta data-access for @abqunplugged expires ${onIso} (in ${days} days). A token exchange does NOT reset it. Log in to Facebook through the app's OAuth flow to extend ~90 days, or autoposting will stop.`,
        )
      }
    }
  } catch (err) {
    console.warn('token health check error:', err instanceof Error ? err.message : err)
  }
}

function planOutput({ date, shift, slot, events, caption, tags, pngPath, mp4Path, width, height, aiImagePrompt }) {
  return {
    date,
    shift,
    slot: slot.id,
    templateId: slot.id,
    format: mp4Path ? 'REELS' : 'FEED',
    events: events.map(event => ({ id: event.id, title: event.title, time: event.time })),
    caption,
    tags,
    pngPath,
    mp4Path: mp4Path ?? null,
    aiImagePrompt: aiImagePrompt ?? null,
    width,
    height,
  }
}

// Thursday check: everything Friday needs, without publishing. Fails (and emails)
// so problems are fixed a day early instead of discovered after a missed post.
async function runPreflight(friday, events) {
  const problems = []
  if (events.length < 5) problems.push(`only ${events.length} weekend events qualify for ${friday} (need at least 5)`)
  try {
    await runFridayRoundup(friday, events, true)
  } catch (error) {
    problems.push(`render failed: ${error instanceof Error ? error.message : error}`)
  }
  try {
    const response = await adminFetch('/api/admin/ig/history?limit=1', { timeoutMs: 20_000 })
    if (!response.ok) problems.push(`publish API check returned HTTP ${response.status} (is ADMIN_SECRET current and the Netlify app up?)`)
  } catch (error) {
    problems.push(`publish API unreachable: ${error instanceof Error ? error.message : error}`)
  }
  await checkTokenHealth()
  if (problems.length) throw new Error(`Friday roundup preflight failed:\n- ${problems.join('\n- ')}`)
  console.log(`Preflight ok: ${events.length} events ready for ${friday}; publish API reachable`)
}

async function main() {
  await loadEnv()
  const args = parseArgs(process.argv.slice(2))
  const dryRun = args['dry-run'] === true
  const postNow = args.now === true || args.now === 'true'
  const isStoryMode = args.story === true || args.story === 'true'
  const preflight = args.preflight === true
  const fridayRoundup = args['friday-roundup'] === true || preflight
  const manualRecovery = args['manual-recovery'] === true
  const localToday = denverDateParts().iso
  const nextFriday = addDays(localToday, (5 - weekdayIndex(localToday) + 7) % 7)
  const today = args.date || (fridayRoundup && (dryRun || preflight) ? nextFriday : localToday)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error('--date must be YYYY-MM-DD')

  const day = weekdayIndex(today)
  const shift = fridayRoundup ? 'friday' : args.shift || 'morning'
  const dayRotation = shift === 'evening' ? EVENING_ROTATION : MORNING_ROTATION
  // --story forces a shareable digest (top 3 upcoming events across ABQ)
  const slot = fridayRoundup ? FRIDAY_ROUNDUP : isStoryMode
    ? { id: 'top-three', kind: 'digest', period: 'next-10', time: dayRotation[day]?.time || '19:30', reel: false }
    : (args.slot ? SLOT_BY_ID[args.slot] : dayRotation[day])
  if (!slot) throw new Error(`Unknown --slot ${args.slot}`)

  if (!dryRun && !preflight && process.env.IG_AUTOPOST_ENABLED !== 'true') {
    console.log('autopost disabled')
    return
  }

  if (fridayRoundup && !dryRun && !preflight) {
    // A rerun cannot safely retry a publish whose response may have been lost.
    // Manual recovery is a deliberate, one-off dispatch for a Friday that was
    // missed; it is still blocked if a post is already logged for the day.
    const scheduledFirstAttempt = process.env.GITHUB_EVENT_NAME === 'schedule' && process.env.GITHUB_RUN_ATTEMPT === '1'
    const manualDispatch = manualRecovery && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch'
    if (!scheduledFirstAttempt && !manualDispatch) {
      throw new Error('Friday publication requires the first attempt of the scheduled workflow or a manual recovery dispatch')
    }
    if (today !== localToday) {
      throw new Error(`Friday roundup publication cannot use --date (${today}); it only posts for today in Denver`)
    }
    const timing = fridayRunTiming(localToday, new Date().toISOString())
    if (manualDispatch) {
      if (day !== 5) throw new Error(`Friday roundup started on ${localToday}, not a Friday in Denver; nothing was posted`)
      if (timing.phase === 'late') {
        throw new Error(`Friday roundup started after ${FRIDAY_PUBLISH_END} Denver time; the weekend roundup was not posted`)
      }
    } else if (timing.phase === 'early') {
      console.log('Before the Friday publish window; a later scheduled run will post')
      return
    } else if (timing.phase === 'late') {
      // GitHub can start a scheduled run many hours late. If an earlier run
      // already posted for that Friday, this one has nothing to do.
      if (await hasFridayPost(supabaseClient(), timing.friday)) {
        console.log(`Late start on ${localToday}; the roundup for ${timing.friday} was already posted`)
        return
      }
      throw new Error(`GitHub started this Friday roundup run on ${localToday}, after the ${FRIDAY_PUBLISH_END} Denver cutoff for ${timing.friday}, and no post was logged; nothing was posted`)
    }
  }
  if (!dryRun && !fridayRoundup) await checkTokenHealth()

  const hasServiceKey = Boolean((process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL) && process.env.SUPABASE_SERVICE_ROLE_KEY)
  const useFixture = Boolean(args.fixture || (dryRun && !hasServiceKey))
  const fixturePath = args.fixture ? path.resolve(String(args.fixture)) : DEFAULT_FIXTURE
  let supabase = null
  let recentIds = new Set()
  let events

  if (useFixture) {
    events = await loadFixtureEvents(fixturePath)
  } else {
    supabase = supabaseClient()
    if (fridayRoundup && !dryRun && !preflight && await hasFridayPost(supabase, today)) {
      console.log('An Instagram post is already recorded for this Friday')
      return
    }
    const broadRange = dateRangeFor(slot.period, today)
    const liveRange = slot.period === 'today-or-next' ? { start: today, end: addDays(today, 7) } : broadRange
    events = await loadLiveEvents(supabase, liveRange, { requirePhoto: !fridayRoundup })
    recentIds = await recentlyPostedIds(supabase)
  }

  // --event <id> / --events <id,id,...> pins specific events (manual override /
  // producing a curated week); otherwise auto-select via rotation rules.
  let selected
  if (args.event || args.events) {
    const ids = String(args.events || args.event).split(',').map(s => s.trim()).filter(Boolean)
    selected = ids.map(id => events.find(e => e.id === id)).filter(Boolean)
    if (selected.length === 0) throw new Error(`--event id(s) not found in pool: ${ids.join(', ')}`)
  } else {
    selected = fridayRoundup
      ? selectEvents(slot, events, today, recentIds)
      : await selectEventsWithUsablePhotos(slot, events, today, recentIds)
  }
  if (selected.length === 0 && !preflight) throw new Error(`No eligible events for ${today} ${slot.id}`)

  if (preflight) {
    await runPreflight(today, selected)
    return
  }
  if (fridayRoundup) {
    await runFridayRoundup(today, selected, dryRun)
    return
  }

  const ctx = buildContext(slot, selected, today)

  // DALL-E 3 background: generate a category-matched atmospheric image for Reel posts.
  // Runs only when OPENAI_API_KEY is set. In live mode uploads to Supabase Storage and
  // injects the URL into ctx.imageUrl so the Konva template uses it as the background.
  // Falls back to the event's source photo if the key is absent or the API fails.
  let aiImagePrompt = null
  if (slot.reel && process.env.OPENAI_API_KEY) {
    aiImagePrompt = buildImagePrompt(slot, selected)
    if (!dryRun && supabase) {
      console.error(`[openai] generating background for ${slot.id}…`)
      const aiBuffer = await generateOpenAIImage(aiImagePrompt)
      if (aiBuffer) {
        const aiUrl = await uploadImageBuffer(supabase, aiBuffer, 'image/jpeg', today, `${slot.id}-bg`, 'jpg')
        ctx.imageUrl = aiUrl
        console.error(`[openai] background: ${aiUrl}`)
      }
    } else {
      console.error(`[openai] dry-run image prompt: ${aiImagePrompt.slice(0, 120)}…`)
    }
  }

  const tagMap = await loadTagMap()
  const tags = mentionsFor(selected, tagMap)
  const reelNote = slot.reel
    ? ` (REEL post${shift === 'evening' ? ' — same-day wording like "tonight" and "this evening" is allowed for events happening today' : ''})`
    : ''
  const caption = await resolveCaption(
    process.env.IG_CAPTION_OVERRIDE,
    () => generateCaption(selected, slot, today, reelNote),
    tags,
  )

  // Reels and Stories render natively at 9:16 — the Konva templates lay out
  // text with format-aware safe zones, so nothing gets cropped. Never scale a
  // 4:5 render to fill 9:16: that amputates ~30% of the width including text.
  const renderFormat = (isStoryMode || slot.reel === true) ? '9:16' : '4:5'

  const { buffer, width, height } = await renderIG({
    baseUrl: process.env.IG_BASE_URL || DEFAULT_BASE_URL,
    adminToken: process.env.ADMIN_SECRET,
    templateId: slot.id,
    ctx,
    format: renderFormat,
  })

  const isReel = slot.reel === true && !isStoryMode

  if (dryRun) {
    await mkdir(OUT_DIR, { recursive: true })
    const pngPath = path.join(OUT_DIR, `${today}-${slot.id}.png`)
    await writeFile(pngPath, buffer)
    let mp4Path
    if (isReel) {
      try {
        mp4Path = await generateReel(pngPath)
        console.error(`[reel] generated ${mp4Path}`)
      } catch (err) {
        console.error('[reel] ffmpeg not available in dry-run, keeping PNG:', err instanceof Error ? err.message : err)
      }
    }
    console.log(JSON.stringify(planOutput({ date: today, shift, slot, events: selected, caption, tags, pngPath, mp4Path, width, height, aiImagePrompt }), null, 2))
    return
  }

  if (!supabase) supabase = supabaseClient()
  let publicUrl
  let mediaType = 'FEED'
  if (isStoryMode) {
    // Story: 9:16 PNG posted directly to Instagram Stories
    publicUrl = await uploadPng(supabase, buffer, today, `${slot.id}-story`)
    mediaType = 'STORIES'
  } else if (isReel) {
    await mkdir(OUT_DIR, { recursive: true })
    const pngPath = path.join(OUT_DIR, `${today}-${slot.id}.png`)
    await writeFile(pngPath, buffer)
    const mp4Path = await generateReel(pngPath)
    publicUrl = await uploadMp4(supabase, mp4Path, today, slot.id)
    mediaType = 'REELS'
  } else {
    publicUrl = await uploadPng(supabase, buffer, today, slot.id)
  }
  // --now: schedule for right now so the Netlify publisher picks it up on its next hourly run
  const scheduledFor = postNow ? new Date().toISOString() : undefined
  const rowId = await queuePost(supabase, { date: today, slot, imageUrl: publicUrl, caption, events: selected, mediaType, scheduledFor })
  const displayTime = scheduledFor ?? mdtIso(today, slot.time)
  console.log(JSON.stringify({ id: rowId, scheduledFor: displayTime, imageUrl: publicUrl, mediaType }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async error => {
    const args = parseArgs(process.argv.slice(2))
    const date = args.date || denverDateParts().iso
    const errShift = args.shift || 'morning'
    const errRotation = errShift === 'evening' ? EVENING_ROTATION : MORNING_ROTATION
    const slotId = args.preflight ? 'friday-roundup-preflight'
      : args['friday-roundup'] ? FRIDAY_ROUNDUP.id
      : args.slot || errRotation[weekdayIndex(date)]?.id || 'unknown'
    await sendFailureAlert(date, slotId, error)
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
