import { expect, test, vi } from 'vitest';
import { SeatDO } from '../worker/index.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(ctx) { this.ctx = ctx; }
  },
}));

function seat(running) {
  const storage = {
    put: vi.fn(), setAlarm: vi.fn(), get: vi.fn().mockResolvedValue(running), delete: vi.fn(),
  };
  return new SeatDO({ storage }, {});
}

test('a scheduled turn runs once and clears its restart marker', async () => {
  const worker = seat();
  const task = vi.fn();
  await worker.schedule(task, { id: 'player' }, { gameId: 'one' });
  expect(worker.ctx.storage.setAlarm).toHaveBeenCalledOnce();
  expect(task).not.toHaveBeenCalled();
  await worker.alarm();
  await worker.alarm();
  expect(task).toHaveBeenCalledOnce();
  expect(worker.ctx.storage.delete).toHaveBeenCalledWith('running');
});

test.each([['one', 1], ['new', 0]])('after restart notify only the interrupted game, current game %s', async (id, count) => {
  const worker = seat({ user: { id: 'player' }, gameId: 'one' });
  const interrupted = vi.fn();
  worker.seatFor = async () => ({ game: { s: { id } }, interrupted });
  await worker.alarm();
  expect(interrupted).toHaveBeenCalledTimes(count);
});

test('an alarm setup failure cannot leave a stale move for a later alarm', async () => {
  const worker = seat();
  worker.ctx.storage.setAlarm.mockRejectedValueOnce(new Error('offline'));
  const task = vi.fn();
  await expect(worker.schedule(task, { id: 'user' }, { gameId: 'old' })).rejects.toThrow('offline');
  expect(worker.ctx.storage.delete).toHaveBeenCalledWith('running');
  await worker.alarm();
  expect(task).not.toHaveBeenCalled();
});
