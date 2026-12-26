import { expect, test, vi } from 'vitest';
import { Seat } from '../src/web/seat.js';
import { createApp } from '../src/web/app.js';
import { Game } from '../src/game.js';
import { CardDB } from '../src/cards.js';
import { Profile } from '../src/profile.js';

function start() {
  const cards = new CardDB('test/fixtures/cards.json');
  const seat = new Seat({
    user: { id: 'local' }, cards,
    store: { putGame: vi.fn(), setCurrentGame: vi.fn() },
    makeLLM: () => ({}), schedule: vi.fn(),
    usage: { checkPlay: vi.fn() }, voice: { listen: vi.fn() },
  });
  seat.profile = new Profile({});
  seat.game = Game.create({ agentDeck: { commanders: [], cards: [{ name: 'Island', count: 99 }] } }, cards);
  return seat;
}

const post = (path, data) => new Request('https://example.org/api/' + path, {
  method: 'POST', body: JSON.stringify(data),
});

test('remote visitors cannot open the local player seat when sign-in is off', async () => {
  const seatFor = vi.fn();
  const app = createApp({ auth: { enabled: false }, seatFor });
  const me = await app.fetch(new Request('https://example.org/api/me'));
  expect(await me.json()).toMatchObject({ localBlocked: true, signedIn: false });
  expect((await app.fetch(post('message', { text: 'pass' }))).status).toBe(401);
  expect(seatFor).not.toHaveBeenCalled();
});

test('while an opponent turn is pending, a second submission cannot trigger another turn', async () => {
  const seat = start();
  const first = await seat.handle(post('message', { text: 'Pass.' }));
  expect(first.status).toBe(202);
  expect((await first.json()).view.busy).toBe(true);
  expect((await seat.handle(post('message', { text: 'Pass.' }))).status).toBe(409);
  expect(seat.schedule).toHaveBeenCalledOnce();
  expect(seat.game.s.transcript).toHaveLength(1);
});

test.each(['save', 'schedule'])('a failed %s cannot lock the player out of the next turn', async step => {
  const seat = start();
  vi.spyOn(seat, step).mockRejectedValueOnce(new Error('offline'));
  await expect(seat.inBackground('agent', vi.fn())).rejects.toThrow('offline');
  expect(seat.view().busy).toBe(false);
});

test('private hand changes are saved for coaching and excluded from the opponent snapshot', async () => {
  const seat = start();
  const result = await seat.handle(post('hand', { hand: ['sol ring'] }));
  expect(result.status).toBe(200);
  expect(seat.game.coachSnapshot()).toContain('Sol Ring');
  expect(seat.game.agentSnapshot()).not.toContain('Sol Ring');
  expect(seat.store.putGame).toHaveBeenCalledOnce();
});

test('a restart tells the player to retry and saves that notice', async () => {
  const seat = start();
  seat.busy = true;
  await seat.interrupted();
  expect(seat.view().busy).toBe(false);
  expect(seat.view().transcript.at(-1).text).toMatch(/interrupted/);
  expect(seat.store.putGame).toHaveBeenCalledOnce();
});

test('an empty microphone recording never reaches the provider', async () => {
  const seat = start();
  expect((await seat.handle(post('listen'))).status).toBe(400);
  expect(seat.voice.listen).not.toHaveBeenCalled();
});

test('non-admins cannot open the dashboard', async () => {
  expect((await start().handle(new Request('https://example.org/api/admin/dashboard'))).status).toBe(403);
});
