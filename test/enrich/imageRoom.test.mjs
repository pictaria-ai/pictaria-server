import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { HELD_IMAGE_BYTES, ImageRoom } from '../../src/enrich/imageRoom.mjs';

const MiB = 1024 * 1024;

test('the budget is 96 MiB', () => assert.equal(HELD_IMAGE_BYTES, 96 * MiB));

// How many images of one size fit at once, each loaded while the others stay.
async function fits(ceiling, size) {
  const room = new ImageRoom(ceiling);
  for (let count = 0; count < 16; count++) {
    const space = await Promise.race([room.enter(), turn().then(() => null)]);
    if (!space) return count;
    assert.ok(room.held + ceiling <= HELD_IMAGE_BYTES || room.held === 0, 'the largest allowed file always fits');
    space.loaded(size);
  }
  return 16;
}

test('ordinary previews reach 16 at once, large images fewer, the largest originals one', async () => {
  assert.equal(await fits(32 * MiB, MiB), 16);
  assert.equal(await fits(32 * MiB, 5 * MiB), 13);
  assert.equal(await fits(32 * MiB, 10 * MiB), 7);
  assert.equal(await fits(64 * MiB, 10 * MiB), 4);
  assert.equal(await fits(64 * MiB, 64 * MiB), 1);
});

test('one download at a time; every waiting photo gets its turn when room returns', async () => {
  const room = new ImageRoom(64 * MiB), order = [];
  let loading = 0;
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const space = await room.enter();
    assert.equal(++loading, 1);
    await turn();
    loading--;
    // A failed download holds nothing. leave() alone must be enough.
    if (i % 4 !== 3) { space.loaded((i % 3 + 1) * 20 * MiB); await turn(); }
    order.push(i);
    space.leave();
  }));
  assert.equal(order.length, 12);
  assert.equal(room.held, 0);
});
