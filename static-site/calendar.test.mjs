import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clockMinutes, fillPhrase, filterEvents, localDate, summary, weekendRange } from './calendar.mjs'

const event = (date, time, extra) => ({ date, time, title: 'Jazz in ABQ', category: 'Music', ...extra })
test('calendar follows Albuquerque dates, including after UTC midnight', () => {
  assert.equal(localDate(new Date('2026-11-05T04:00:00Z')), '2026-11-04')
})
test('weekend includes Friday through Sunday; older events never appear', () => {
  const days = ['2026-11-05','2026-11-06','2026-11-07','2026-11-08','2026-11-09']
  const events = days.map(date => event(date,'7:00 PM'))
  assert.deepEqual(filterEvents(events,{time:'this-weekend'},'2026-11-04').map(e=>e.date), days.slice(1,4))
  assert.deepEqual(filterEvents(events,{time:'this-weekend'},'2026-11-08').map(e=>e.date), [days[3]])
})
test('tonight honors clock time and free filters require an explicit price', () => {
  const date = '2026-11-04'
  const free = event(date,'5:00 PM',{price:'Free',venue:'Outpost'})
  assert.equal(clockMinutes('12:00 AM'),0)
  assert.equal(clockMinutes('12:00 PM'),720)
  assert.deepEqual(filterEvents([event(date,'4:59 PM',{price:'Free'}),event(date,null),free],{ time:'tonight',price:'free',q:'outpost' },date),[free])
})
test('weekend wording follows the day the page is read', () => {
  assert.equal(weekendRange('2026-12-24'), 'Dec 25–27') // Thursday: the coming Friday to Sunday
  assert.equal(weekendRange('2026-12-26'), 'Dec 26–27') // Saturday: what is left of it
  assert.equal(weekendRange('2026-12-27'), 'Dec 27') // Sunday only
  assert.equal(weekendRange('2027-04-28'), 'Apr 30–May 2') // spans two months
  assert.equal(fillPhrase('Albuquerque events this weekend ({weekend})', '2026-12-28'), 'Albuquerque events this weekend (Jan 1–3)')
  assert.equal(fillPhrase('upcoming events at Pub $1 Night', '2026-12-28'), 'upcoming events at Pub $1 Night')
})
test('listing sentence counts, names and dates what it is given', () => {
  const shows = ['A', 'B', 'C', 'D'].map((title, i) => event('2026-12-26', '7:00 PM', { title, category: i % 2 ? 'Comedy' : 'Music' }))
  assert.equal(summary(shows, 'things to do in Albuquerque tonight', '2026-12-24'),
    '4 things to do in Albuquerque tonight, including A, B, C. Most listed: Music (2), Comedy (2). Updated Thu, Dec 24.')
  assert.match(summary([], 'things to do in Albuquerque tonight', '2026-12-24'), /^Nothing is listed for this view/)
})
