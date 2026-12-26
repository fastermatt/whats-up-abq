import { dateLabel, details, fillPhrase, filterEvents, localDate, slug, summary } from './calendar.mjs'

const form = document.querySelector('#filters')
const cards = document.querySelector('#cards')
const count = document.querySelector('#count')
const more = document.querySelector('#more')
const template = document.querySelector('#event-card')
const lead = document.querySelector('#lead')
const params = new URLSearchParams(location.search)
if (params.get('free') === '1' && !params.has('price')) params.set('price', 'free')
if (params.get('time') === 'weekend') params.set('time', 'this-weekend')
for (const key of ['q', 'category', 'time', 'price', 'date', 'neighborhood', 'venue']) {
  const field = form.elements.namedItem(key)
  if (field && params.has(key)) field.value = key === 'category' ? slug(params.get(key)) : params.get(key)
}
let events, shown = 24

function eventCard(event) {
  const item = template.content.cloneNode(true)
  const img = item.querySelector('img'), link = item.querySelector('a')
  if (event.photo) { img.src = event.art; img.referrerPolicy = 'no-referrer' }
  else { img.remove(); item.querySelector('.card').classList.add('np') }
  link.href = details(event)
  link.textContent = event.title
  item.querySelector('.tag').textContent = event.category ?? 'Event'
  item.querySelector('.meta').textContent = [dateLabel(event.date), event.time, event.venue, event.price].filter(Boolean).join(' · ')
  return item
}

function render({ append = false } = {}) {
  const filters = Object.fromEntries(new FormData(form))
  const matching = filterEvents(events, filters)
  const start = append ? shown - 24 : 0
  const items = matching.slice(start, shown).map(eventCard)
  if (append) cards.append(...items)
  else cards.replaceChildren(...items)
  count.textContent = matching.length ? `${matching.length} upcoming event${matching.length === 1 ? '' : 's'}` : 'No upcoming events match. Try changing a filter.'
  more.hidden = matching.length <= shown
}

// The sentence under the title is written on refresh day. On later days, restate it for today so it
// matches the cards (a Thursday build must not say "tonight" about Thursday on Saturday).
function restateLead(refreshed) {
  const today = localDate()
  if (!lead?.dataset.phrase || !refreshed || refreshed === today) return
  try {
    lead.textContent = summary(filterEvents(events, JSON.parse(lead.dataset.query || '{}'), today), fillPhrase(lead.dataset.phrase, today), refreshed)
  } catch { /* keep the text from the build */ }
}

try {
  const response = await fetch('/catalog.json')
  if (!response.ok) throw new Error('Catalog unavailable')
  const catalog = await response.json()
  events = catalog.events
  render()
  restateLead(catalog.refreshed)
  more.addEventListener('click', () => { shown += 24; render({ append: true }) })
  form.addEventListener('submit', event => {
    event.preventDefault()
    const query = new URLSearchParams([...new FormData(form)].filter(([, value]) => value))
    history.replaceState(null, '', location.pathname + (query.size ? '?' + query : ''))
    shown = 24
    render()
  })
} catch {
  count.textContent = 'Filters are temporarily unavailable. You can still browse the listings below.'
}
