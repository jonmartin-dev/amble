import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseQuick, quickTitle, type QuickField } from './quick.ts';

// Thursday, October 15, 2026, at 10am.
const TODAY = '2026-10-15';
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 15, 10, 0));
});
afterEach(() => vi.useRealTimers());

const ALL: QuickField[] = ['plannedDate', 'dueDate', 'timeOfDay', 'remindAt', 'mustDo', 'repeat', 'group', 'person'];
const read = (text: string) => {
  const p = parseQuick(text, TODAY);
  const { spans: _, ...fields } = p;
  return { title: quickTitle(text, p, ALL), ...fields };
};

describe('quick add without AI', () => {
  it('reads days', () => {
    expect(read('call mom tomorrow')).toEqual({ title: 'call mom', plannedDate: '2026-10-16' });
    expect(read('dinner with the Lees tonight')).toEqual({ title: 'dinner with the Lees', plannedDate: TODAY, timeOfDay: 'evening' });
    expect(read('pick up the cake on Saturday')).toMatchObject({ title: 'pick up the cake', plannedDate: '2026-10-17' });
    expect(read('fri: return library books')).toMatchObject({ title: 'return library books', plannedDate: '2026-10-16' });
    expect(read('thursday standup notes')).toMatchObject({ plannedDate: TODAY });
    expect(read('book flights next week')).toMatchObject({ title: 'book flights', plannedDate: '2026-10-19' });
    expect(read('next friday car wash')).toMatchObject({ title: 'car wash', plannedDate: '2026-10-23' });
    expect(read('clean the garage this weekend')).toMatchObject({ title: 'clean the garage', plannedDate: '2026-10-17' });
    expect(read('taxes in 2 weeks')).toMatchObject({ title: 'taxes', plannedDate: '2026-10-29' });
    expect(read('vet oct 20')).toMatchObject({ title: 'vet', plannedDate: '2026-10-20' });
    expect(read('renew passport on the 3rd of March')).toMatchObject({ title: 'renew passport', plannedDate: '2027-03-03' });
    expect(read('pay rent on the 1st')).toMatchObject({ title: 'pay rent', plannedDate: '2026-11-01' });
    expect(read('dentist 10/22')).toMatchObject({ title: 'dentist', plannedDate: '2026-10-22' });
  });

  it('leaves alone words it is unsure of', () => {
    expect(read('sat down with the budget')).toEqual({ title: 'sat down with the budget' });
    expect(read('buy sun screen')).toEqual({ title: 'buy sun screen' });
    expect(read('read 3 chapters')).toEqual({ title: 'read 3 chapters' });
    expect(read('nov 31 party')).toEqual({ title: 'nov 31 party' });
    expect(read('2/30 thing')).toEqual({ title: '2/30 thing' });
  });

  it("keeps the words of a title that only look like a day, a deadline or a repeat", () => {
    for (const title of [
      'take Sam to urgent care',
      'buy a weekly planner',
      'read the daily news',
      'get a monthly bus pass',
      'buy 1/2 gallon milk',
      'add 2 1/4 cups of flour to the list',
      "pack tomorrow's lunch",
      "bring in today's mail",
      "prep next week's meals",
      'clean the 2nd bathroom',
      'read the 3rd chapter',
      'buy morning glories',
      'zip the evening gown',
      'sunday school supplies',
      'black friday list',
      'pack the weekend bag',
      'log in',
      'phone to check in',
      'to do list',
      'what is this for',
      'turn the heat on',
    ])
      expect(read(title), title).toEqual({ title });
    // The days in the same words, said as days.
    expect(read('pay rent on the 2nd')).toMatchObject({ title: 'pay rent', plannedDate: '2026-11-02' });
    expect(read('pay rent the 2nd')).toMatchObject({ title: 'pay rent', plannedDate: '2026-11-02' });
    expect(read('fees due the 20th')).toMatchObject({ title: 'fees', dueDate: '2026-10-20' });
    expect(read('dentist 1/4')).toMatchObject({ title: 'dentist', plannedDate: '2027-01-04' });
    expect(read('dentist 1/4 at 3')).toMatchObject({ title: 'dentist at 3', plannedDate: '2027-01-04' });
    expect(read('order cake urgent')).toEqual({ title: 'order cake', mustDo: true });
    expect(read('vitamins daily at 8')).toMatchObject({ title: 'vitamins at 8', repeat: { unit: 'day' } });
    expect(read('turn the heat on tomorrow')).toMatchObject({ title: 'turn the heat on', plannedDate: '2026-10-16' });
    expect(read('check in tomorrow')).toMatchObject({ title: 'check in', plannedDate: '2026-10-16' });
    expect(read('morning run')).toEqual({ title: 'morning run', timeOfDay: 'morning' });
    expect(read('clean the garage over the weekend')).toMatchObject({ title: 'clean the garage', plannedDate: '2026-10-17' });
    expect(read('book flights for next week')).toMatchObject({ title: 'book flights', plannedDate: '2026-10-19' });
  });

  it('reads a full date, and leaves one that has gone by', () => {
    expect(read('dentist 12/5/26')).toMatchObject({ title: 'dentist', plannedDate: '2026-12-05' });
    expect(read('passport 1/20/2027')).toMatchObject({ title: 'passport', plannedDate: '2027-01-20' });
    expect(read('taxes from 4/15/25')).toEqual({ title: 'taxes from 4/15/25' });
  });

  it('counts Sunday as this weekend', () => {
    const p = parseQuick('clean the garage this weekend', '2026-10-18');
    expect(p.plannedDate).toBe('2026-10-18');
    expect(parseQuick('clean the garage next weekend', '2026-10-18').plannedDate).toBe('2026-10-24');
  });

  it('keeps a clock time in the title and files it under the time of day', () => {
    expect(read('dentist thursday at 3')).toEqual({ title: 'dentist at 3', plannedDate: TODAY, timeOfDay: 'afternoon' });
    expect(read('standup at 9:30')).toEqual({ title: 'standup at 9:30', timeOfDay: 'morning' });
    expect(read('call the plumber tomorrow morning')).toEqual({ title: 'call the plumber', plannedDate: '2026-10-16', timeOfDay: 'morning' });
    expect(read('drop off the package tomorrow afternoon')).toEqual({ title: 'drop off the package', plannedDate: '2026-10-16', timeOfDay: 'afternoon' });
    expect(read('pick up keys the day after tomorrow')).toEqual({ title: 'pick up keys', plannedDate: '2026-10-17' });
    expect(read('pizza night 7pm friday')).toMatchObject({ title: 'pizza night 7pm', timeOfDay: 'evening', plannedDate: '2026-10-16' });
    expect(read('flight check-in at 02:30')).toMatchObject({ title: 'flight check-in at 02:30', timeOfDay: 'morning' });
  });

  it('reads deadlines', () => {
    expect(read('groceries by saturday')).toEqual({ title: 'groceries', dueDate: '2026-10-17' });
    expect(read('insurance form due oct 30')).toEqual({ title: 'insurance form', dueDate: '2026-10-30' });
  });

  it('reads reminders said first or at the end', () => {
    expect(read('remind me to call mom at 5')).toEqual({
      title: 'call mom',
      plannedDate: TODAY,
      remindAt: { date: TODAY, minutes: 17 * 60 },
      timeOfDay: 'evening',
    });
    expect(read('remind me to pay rent friday at 9am')).toEqual({
      title: 'pay rent',
      plannedDate: '2026-10-16',
      remindAt: { date: '2026-10-16', minutes: 9 * 60 },
      timeOfDay: 'morning',
    });
    expect(read('pay rent friday, remind me thursday at 6')).toEqual({
      title: 'pay rent',
      plannedDate: '2026-10-16',
      remindAt: { date: TODAY, minutes: 18 * 60 },
    });
    expect(read('water the lawn, remind me tomorrow')).toEqual({
      title: 'water the lawn',
      plannedDate: '2026-10-16',
      remindAt: { date: '2026-10-16', minutes: 9 * 60 },
      timeOfDay: 'morning',
    });
    // 8am has gone by at 10, so tomorrow.
    expect(read('remind me to take the pills at 8am')).toMatchObject({ title: 'take the pills', remindAt: { date: '2026-10-16', minutes: 8 * 60 } });
    expect(read('remind me to stretch today at 9')).toMatchObject({ plannedDate: '2026-10-16', remindAt: { date: '2026-10-16', minutes: 9 * 60 } });
  });

  it('takes the part of the day said with a reminder', () => {
    const at = (text: string) => read(text).remindAt;
    expect(read('remind me to call mom tonight at 8')).toEqual({ title: 'call mom', plannedDate: TODAY, timeOfDay: 'evening', remindAt: { date: TODAY, minutes: 20 * 60 } });
    expect(at('remind me at 7:30 tonight to call mom')).toEqual({ date: TODAY, minutes: 19 * 60 + 30 });
    expect(at('remind me at 6 tomorrow morning to pack')).toEqual({ date: '2026-10-16', minutes: 6 * 60 });
    expect(read('remind me tomorrow evening to call mom')).toEqual({ title: 'call mom', plannedDate: '2026-10-16', timeOfDay: 'evening', remindAt: { date: '2026-10-16', minutes: 18 * 60 } });
    expect(read('remind me this evening to call mom')).toEqual({ title: 'call mom', plannedDate: TODAY, timeOfDay: 'evening', remindAt: { date: TODAY, minutes: 18 * 60 } });
    expect(at('remind me tomorrow afternoon to call mom')).toEqual({ date: '2026-10-16', minutes: 14 * 60 });
    expect(at('remind me friday night to lock up')).toEqual({ date: '2026-10-16', minutes: 18 * 60 });
    expect(at('remind me tonight at 12 to swap the laundry')).toEqual({ date: '2026-10-16', minutes: 0 });
    // Said plainly, am and pm stand.
    expect(at('remind me tonight at 8pm to call mom')).toEqual({ date: TODAY, minutes: 20 * 60 });
    expect(read('pay rent friday, remind me tomorrow evening')).toEqual({ title: 'pay rent', plannedDate: '2026-10-16', timeOfDay: 'evening', remindAt: { date: '2026-10-16', minutes: 18 * 60 } });
    expect(read('dinner at 7')).toEqual({ title: 'dinner at 7', timeOfDay: 'evening' });
  });

  it('reads a reminder some time from now', () => {
    expect(read('remind me in 20 minutes to check the oven')).toEqual({ title: 'check the oven', plannedDate: TODAY, timeOfDay: 'morning', remindAt: { date: TODAY, minutes: 10 * 60 + 20 } });
    expect(read('remind me to flip the laundry in an hour')).toMatchObject({ title: 'flip the laundry', remindAt: { date: TODAY, minutes: 11 * 60 } });
    expect(read('remind me in half an hour to stretch').remindAt).toEqual({ date: TODAY, minutes: 10 * 60 + 30 });
    vi.setSystemTime(new Date(2026, 9, 15, 23, 50));
    expect(read('remind me in 20 minutes to check the oven')).toMatchObject({ plannedDate: TODAY, remindAt: { date: '2026-10-16', minutes: 10 } });
  });

  it("reminds later the same day when only the day was said and its usual time has gone by", () => {
    expect(read('remind me today to call the vet')).toMatchObject({ plannedDate: TODAY, remindAt: { date: TODAY, minutes: 11 * 60 } });
    vi.setSystemTime(new Date(2026, 9, 15, 19, 10));
    expect(read('remind me to take out the trash tonight')).toMatchObject({ title: 'take out the trash', plannedDate: TODAY, remindAt: { date: TODAY, minutes: 20 * 60 + 30 } });
    expect(read('remind me this evening to take out the trash').remindAt).toEqual({ date: TODAY, minutes: 20 * 60 + 30 });
  });

  it('goes by the clock after midnight, before the day turns over', () => {
    // 12:30am on Friday, still Thursday's planning day until 4am.
    vi.setSystemTime(new Date(2026, 9, 16, 0, 30));
    expect(read('remind me to take the pills at 8am')).toMatchObject({ plannedDate: '2026-10-16', remindAt: { date: '2026-10-16', minutes: 8 * 60 } });
    expect(read('remind me at 1am to stop reading').remindAt).toEqual({ date: '2026-10-16', minutes: 60 });
    expect(read('remind me today at 9am to call the bank').remindAt).toEqual({ date: '2026-10-16', minutes: 9 * 60 });
    expect(read('remind me tonight at 8 to call mom').remindAt).toEqual({ date: '2026-10-16', minutes: 20 * 60 });
  });

  it("moves a reminder that's gone by after midnight to the next one", () => {
    // 12:30am on Friday, still Thursday's planning day until 4am.
    vi.setSystemTime(new Date(2026, 9, 16, 0, 30));
    const p = parseQuick('pay rent friday, remind me thursday at 6', TODAY);
    expect(p.plannedDate).toBe('2026-10-16');
    expect(p.remindAt).toEqual({ date: '2026-10-22', minutes: 18 * 60 });
  });

  it('reads must-do, a group and a person', () => {
    expect(read('pay the water bill!')).toEqual({ title: 'pay the water bill', mustDo: true });
    expect(read('urgent: call the bank')).toEqual({ title: 'call the bank', mustDo: true });
    expect(read('fix the gate #home @alex')).toEqual({ title: 'fix the gate', group: 'home', person: 'alex' });
  });

  it('reads repeats', () => {
    expect(read('water the ferns every sunday')).toEqual({
      title: 'water the ferns',
      repeat: { mode: 'schedule', every: 1, unit: 'week', weekdays: [7] },
      plannedDate: '2026-10-18',
    });
    expect(read('take out the bins every monday and thursday')).toMatchObject({
      title: 'take out the bins',
      repeat: { unit: 'week', weekdays: [1, 4] },
      plannedDate: TODAY,
    });
    expect(read('vitamins daily')).toEqual({ title: 'vitamins', repeat: { mode: 'schedule', every: 1, unit: 'day' } });
    expect(read('change the furnace filter every other month')).toMatchObject({ title: 'change the furnace filter', repeat: { every: 2, unit: 'month' } });
  });

  it('gives back the words of a part the person sets themselves', () => {
    const text = 'sunday school supplies tomorrow';
    const p = parseQuick(text, TODAY);
    expect(p.plannedDate).toBe('2026-10-16');
    expect(quickTitle(text, p, ['timeOfDay'])).toBe(text);
  });
});
