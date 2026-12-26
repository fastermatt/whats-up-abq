import test from 'node:test'
import assert from 'node:assert/strict'
import { adminFetch, fallbackCaption, formatTime, fridayRunTiming, parseCaptionResponse, resolveCaption, selectEvents } from './ig-autopost.mjs'
import { fitTitle } from './ig-weekend-roundup.mjs'

test('accepts the preferred plain-text caption format', () => {
  assert.equal(parseCaptionResponse('Burque has plans.\n\nFull details at the link in bio.'), 'Burque has plans.\n\nFull details at the link in bio.')
})

test('formats on-the-hour event times compactly for narrow Reel metadata', () => {
  assert.equal(formatTime('20:00:00'), '8 PM')
  assert.equal(formatTime('8:00 pm'), '8 PM')
  assert.equal(formatTime('18:30'), '6:30 PM')
})

test('unwraps legacy JSON captions and decodes line breaks', () => {
  const value = '{"caption":"Three picks for Burque.\\n\\nWhich one is yours? 👇\\n\\n#ABQ #Burque"}'
  assert.equal(parseCaptionResponse(value), 'Three picks for Burque.\n\nWhich one is yours? 👇\n\n#ABQ #Burque')
})

test('extracts a JSON caption surrounded by model commentary', () => {
  const value = 'Here is the caption:\n{"caption":"One good weekend.\\n\\n#ABQ"}\nHope this helps.'
  assert.equal(parseCaptionResponse(value), 'One good weekend.\n\n#ABQ')
})

test('recovers the malformed wrapper that previously leaked to Instagram', () => {
  const value = '{"caption": "Riley Green and Lobo football.\\n\\nTwo big gatherings.\\n\\n#ABQ #Burque"}'
  assert.equal(parseCaptionResponse(value), 'Riley Green and Lobo football.\n\nTwo big gatherings.\n\n#ABQ #Burque')
})

test('digest fallback stays short and does not duplicate the event list', () => {
  const caption = fallbackCaption([
    { title: 'First Event' },
    { title: 'Second Event' },
  ], { kind: 'digest' })

  assert.equal(caption.includes('First Event'), false)
  assert.equal(caption.includes('Second Event'), false)
  assert.ok(caption.split(/\s+/).length < 60)
  assert.equal((caption.match(/#[\w]+/g) ?? []).length, 6)
})

test('reviewed caption override bypasses the model and still applies safety limits', async () => {
  let generated = false
  const caption = await resolveCaption(
    'Reviewed copy.\n\n#One #Two #Three #Four #Five #Six #Seven',
    async () => { generated = true; return 'model copy' },
    ['@venue'],
  )

  assert.equal(generated, false)
  assert.equal((caption.match(/#[\w]+/g) ?? []).length, 6)
  assert.match(caption, /@venue$/)
})

test('weekly summary selects at most one event from each date', () => {
  const events = Array.from({ length: 7 }, (_, day) => ({
    id: `event-${day}`,
    title: `Event ${day}`,
    date: `2026-09-${String(14 + day).padStart(2, '0')}`,
    venue: `Venue ${day}`,
    category: day % 2 ? 'Music' : 'Family',
    imageUrl: `https://example.com/${day}.jpg`,
    popularityScore: 10 - day,
  }))
  events.push({ ...events[0], id: 'second-on-monday', title: 'Second Monday Event', popularityScore: 9.5 })
  events.push({ ...events[1], id: 'same-series-later', date: '2026-09-20', popularityScore: 9.4 })

  const selected = selectEvents(
    { id: 'weekly-summary', kind: 'digest', period: 'this-week' },
    events,
    '2026-09-14',
    new Set(),
  )

  assert.equal(selected.length, 5)
  assert.equal(new Set(selected.map(event => event.date)).size, 5)
  assert.equal(selected.filter(event => event.title === 'Event 1').length, 1)
})

test('top-three never repeats an event series across dates', () => {
  const events = [
    { id: 'band-fri', title: 'Bands of Enchantment Live', date: '2026-09-18', venue: 'KiMo Theatre', category: 'Music', imageUrl: 'https://example.com/fri.jpg', popularityScore: 10 },
    { id: 'band-sat', title: 'Bands of Enchantment Live', date: '2026-09-19', venue: 'KiMo Theatre', category: 'Music', imageUrl: 'https://example.com/sat.jpg', popularityScore: 9.8 },
    { id: 'rodeo', title: 'Tanya Tucker with PRCA Rodeo', date: '2026-09-18', venue: 'Tingley Coliseum', category: 'Music', imageUrl: 'https://example.com/rodeo.jpg', popularityScore: 9.5 },
    { id: 'comedy', title: 'Kevin Sullivan', date: '2026-09-17', venue: "Hyena's Comedy Nightclub", category: 'Comedy', imageUrl: 'https://example.com/comedy.jpg', popularityScore: 9 },
  ]

  const selected = selectEvents(
    { id: 'top-three', kind: 'digest', period: 'next-10' },
    events,
    '2026-09-14',
    new Set(),
  )

  assert.deepEqual(selected.map(event => event.id), ['band-fri', 'comedy', 'rodeo'])
})

test('top-three collapses opposing team rows for one sports game', () => {
  const events = [
    { id: 'lobos', title: 'New Mexico Lobos Football', date: '2026-09-12', venue: 'University Stadium', category: 'Sports', imageUrl: 'https://example.com/lobos.jpg', popularityScore: 9.5 },
    { id: 'mercyhurst', title: 'Mercyhurst Lakers at New Mexico', date: '2026-09-12', venue: 'University Stadium', category: 'Sports', imageUrl: 'https://example.com/lakers.jpg', popularityScore: 9 },
    { id: 'emo', title: 'Emo Nite', date: '2026-09-12', venue: 'Launchpad', category: 'Music', imageUrl: 'https://example.com/emo.jpg', popularityScore: 8.5 },
    { id: 'dance', title: 'Next Generation Dance Group', date: '2026-09-12', venue: 'Indian Pueblo Cultural Center', category: 'Arts & Theater', imageUrl: 'https://example.com/dance.jpg', popularityScore: 8 },
  ]

  const selected = selectEvents(
    { id: 'top-three', kind: 'digest', period: 'next-10' },
    events,
    '2026-09-10',
    new Set(),
  )

  assert.deepEqual(selected.map(event => event.id), ['lobos', 'emo', 'dance'])
})

test('top-three excludes unverified direct-venue artwork', () => {
  const events = [
    { id: 'bad-flyer', title: 'Drag Bingo', date: '2026-09-19', venue: 'Canteen Brewhouse', category: 'Food & Drink', source: 'local-venue', imageStatus: 'unverified', imageUrl: 'https://example.com/beer-pairings.png', popularityScore: 10 },
    { id: 'verified-local', title: 'Local Concert', date: '2026-09-19', venue: 'Canteen Brewhouse', category: 'Music', source: 'local-venue', imageStatus: 'verified', imageUrl: 'https://example.com/concert.jpg', popularityScore: 9.5 },
    { id: 'api-event', title: 'Touring Show', date: '2026-09-20', venue: 'KiMo Theatre', category: 'Arts & Theater', source: 'ticketmaster', imageStatus: 'unverified', imageUrl: 'https://example.com/show.jpg', popularityScore: 9 },
  ]

  const selected = selectEvents(
    { id: 'top-three', kind: 'digest', period: 'next-10' },
    events,
    '2026-09-15',
    new Set(),
  )

  assert.deepEqual(selected.map(event => event.id), ['verified-local', 'api-event'])
})

test('Friday roundup selects three events per day without requiring photos', () => {
  const events = ['06', '07', '08'].flatMap((day, dayIndex) =>
    ['Art show', 'Live music', 'Comedy showcase', 'Food market'].map((title, index) => ({
      id: day + index,
      title: title + ' ' + ['Downtown', 'Nob Hill', 'Old Town'][dayIndex],
      date: '2026-11-' + day,
      time: '7 PM',
      venue: 'Venue ' + day + index,
      category: ['Art', 'Music', 'Comedy', 'Food'][index],
      imageUrl: null,
      popularityScore: 10 - index,
    })),
  )
  events.push({ ...events[0], id: 'past', title: 'Friday afternoon event', time: '2 PM', popularityScore: 100 })
  const slot = { id: 'friday-roundup', kind: 'digest', period: 'friday-weekend' }
  const picks = selectEvents(slot, events, '2026-11-06', new Set())
  assert.deepEqual(picks.map(event => event.date.slice(-2)), ['06', '06', '06', '07', '07', '07', '08', '08', '08'])
  assert.ok(picks.every(event => !event.imageUrl && event.id !== 'past'))
})

test('weekend roundup titles stay inside the image column', () => {
  for (const title of ['Loverboy', 'Sugar Land Space Cowboys at Albuquerque Isotopes', 'Festival Flamenco Alburquerque 39: María Pagés-De Scheherezade and friends']) {
    const fitted = fitTitle(title)
    assert.ok(Array.from(fitted.title).length * fitted.titleSize * 0.66 <= 910, title)
    assert.ok(fitted.titleSize >= 28 && fitted.titleSize <= 38)
  }
  assert.equal(fitTitle('Loverboy').titleSize, 38)
})

test('admin publish follows a Netlify domain redirect without dropping the POST', async () => {
  const calls = []
  const realFetch = globalThis.fetch
  process.env.IG_BASE_URL = 'https://abq-unplugged-v2.netlify.app'
  process.env.ADMIN_SECRET = 'test-secret'
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body, cookie: init.headers.Cookie })
    return calls.length === 1
      ? new Response(null, { status: 301, headers: { location: 'https://abqunplugged.com/api/admin/ig/publish' } })
      : Response.json({ postId: '1' })
  }
  try {
    const response = await adminFetch('/api/admin/ig/publish', { method: 'POST', body: '{"x":1}' })
    assert.equal(response.status, 200)
    assert.deepEqual(calls.map(call => [call.url, call.method, call.body, call.cookie]), [
      ['https://abq-unplugged-v2.netlify.app/api/admin/ig/publish', 'POST', '{"x":1}', 'admin_token=test-secret'],
      ['https://abqunplugged.com/api/admin/ig/publish', 'POST', '{"x":1}', 'admin_token=test-secret'],
    ])
  } finally {
    globalThis.fetch = realFetch
  }
})

test('admin publish refuses redirects to unknown hosts', async () => {
  const realFetch = globalThis.fetch
  process.env.IG_BASE_URL = 'https://abq-unplugged-v2.netlify.app'
  process.env.ADMIN_SECRET = 'test-secret'
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://example.com/steal' } })
  try {
    await assert.rejects(adminFetch('/api/admin/ig/publish', { method: 'POST', body: '{}' }), /unexpected location/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Friday roundup timing tolerates GitHub starting scheduled runs hours late', () => {
  // Fri Dec 11 2026, Denver is UTC-7 in December.
  assert.deepEqual(fridayRunTiming('2026-12-10', '2026-12-11T05:00:00.000Z'), { phase: 'early', friday: '2026-12-11' })
  assert.deepEqual(fridayRunTiming('2026-12-11', '2026-12-11T09:00:00.000Z'), { phase: 'early', friday: '2026-12-11' })
  assert.deepEqual(fridayRunTiming('2026-12-11', '2026-12-11T19:30:00.000Z'), { phase: 'open', friday: '2026-12-11' })
  assert.deepEqual(fridayRunTiming('2026-12-11', '2026-12-12T03:59:00.000Z'), { phase: 'open', friday: '2026-12-11' })
  assert.deepEqual(fridayRunTiming('2026-12-11', '2026-12-12T04:00:00.000Z'), { phase: 'late', friday: '2026-12-11' })
  // The real Dec 12 run: the 12:23 PM Friday schedule started 3:09 AM Saturday.
  assert.deepEqual(fridayRunTiming('2026-12-12', '2026-12-12T10:09:03.000Z'), { phase: 'late', friday: '2026-12-11' })
  assert.deepEqual(fridayRunTiming('2026-12-13', '2026-12-13T18:00:00.000Z'), { phase: 'late', friday: '2026-12-11' })
  // Summer time (UTC-6): the window opens at 18:00 UTC.
  assert.equal(fridayRunTiming('2026-06-19', '2026-06-19T17:59:00.000Z').phase, 'early')
  assert.equal(fridayRunTiming('2026-06-19', '2026-06-19T18:00:00.000Z').phase, 'open')
})
