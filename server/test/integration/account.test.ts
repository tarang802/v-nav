import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Types } from 'mongoose';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TEST_UPLOAD_DIR } from '../helpers/env.js';
import { ON_CAMPUS } from '../helpers/realtime.js';
import { api, createTestContext, csrfHeaders, registerVerified, type TestContext } from '../helpers/testApp.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(async () => {
  await ctx.reset();
});

type Student = Awaited<ReturnType<typeof registerVerified>>;
const auth = (s: { accessToken: string }) => ({ Authorization: `Bearer ${s.accessToken}` });
const v1 = (path: string) => `/api/v1${path}`;

async function befriend(a: Student, b: Student) {
  const sent = await api(ctx.app).post(v1('/friends/requests')).set(auth(a)).send({ friendCode: b.user.friendCode }).expect(201);
  await api(ctx.app).post(v1(`/friends/requests/${sent.body.request.id}/accept`)).set(auth(b)).expect(200);
}

const photo = () => sharp({ create: { width: 100, height: 100, channels: 3, background: '#888' } }).jpeg().toBuffer();
const fileFor = (url: string) => join(TEST_UPLOAD_DIR, new URL(url).pathname.replace('/uploads/', ''));

describe('account deletion', () => {
  it('removes the account and everything that belongs to it, and fixes friends’ counters', async () => {
    const [alice, bob, carol, dave] = [await registerVerified(ctx), await registerVerified(ctx), await registerVerified(ctx), await registerVerified(ctx)];
    await befriend(alice, bob);
    await befriend(alice, carol);
    await api(ctx.app).post(v1('/friends/requests')).set(auth(dave)).send({ friendCode: alice.user.friendCode }).expect(201);
    await api(ctx.app).post(v1('/blocks')).set(auth(alice)).send({ userId: dave.user.id }).expect(201);
    const event = await api(ctx.app)
      .post(v1('/events'))
      .set(auth(alice))
      .send({
        title: 'Alice party',
        category: 'social',
        location: ON_CAMPUS,
        venue: { label: 'Gazebo' },
        startsAt: new Date(Date.now() + 3_600_000).toISOString(),
        endsAt: new Date(Date.now() + 7_200_000).toISOString(),
        visibility: 'campus',
      })
      .expect(201);
    const image = (await api(ctx.app).put(v1(`/events/${event.body.event.id}/image`)).set(auth(alice)).attach('image', await photo(), 'a.jpg').expect(200)).body.imageUrl;
    const avatar = (await api(ctx.app).put(v1('/users/me/avatar')).set(auth(alice)).attach('image', await photo(), 'me.jpg').expect(200)).body.avatarUrl;

    await api(ctx.app).delete(v1('/users/me')).set(auth(alice)).send({ password: alice.student.password }).expect(204);

    const m = ctx.container.models;
    expect(await m.User.exists({ _id: alice.user.id })).toBeNull();
    expect(await m.Friendship.countDocuments()).toBe(0);
    expect(await m.FriendRequest.countDocuments()).toBe(0);
    expect(await m.Block.countDocuments()).toBe(0);
    expect(await m.Event.countDocuments()).toBe(0);
    expect(await m.Session.countDocuments({ userId: alice.user.id })).toBe(0);
    expect((await m.User.findById(bob.user.id).lean())?.friendCount).toBe(0);
    expect((await m.User.findById(carol.user.id).lean())?.friendCount).toBe(0);
    expect(existsSync(fileFor(image))).toBe(false);
    expect(existsSync(fileFor(avatar))).toBe(false);
    expect(await m.AuditLog.countDocuments({ action: 'account_deleted', actorId: alice.user.id })).toBe(1);

    // The old token and refresh cookie are dead, and the email can be registered again.
    await api(ctx.app).get(v1('/users/me')).set(auth(alice)).expect(401);
    await api(ctx.app).post(v1('/auth/refresh')).set(csrfHeaders).set('Cookie', alice.cookie.header).expect(401);
    // (Rate-limit counters cleared first: one verification email per address per minute is intended.)
    await ctx.container.redis.flushdb();
    await api(ctx.app).post(v1('/auth/register')).send(alice.student).expect(202);
    // Friends no longer see anything of the deleted student.
    expect((await api(ctx.app).get(v1('/friends')).set(auth(bob)).expect(200)).body.items).toEqual([]);
    expect(await ctx.container.services.relationships.areFriends(new Types.ObjectId(bob.user.id), new Types.ObjectId(alice.user.id))).toBe(false);
  });

  it('requires the current password', async () => {
    const alice = await registerVerified(ctx);
    const res = await api(ctx.app).delete(v1('/users/me')).set(auth(alice)).send({ password: 'not my password at all' }).expect(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    await api(ctx.app).delete(v1('/users/me')).set(auth(alice)).send({}).expect(400);
    await api(ctx.app).delete(v1('/users/me')).send({ password: alice.student.password }).expect(401);
    expect(await ctx.container.models.User.exists({ _id: alice.user.id })).not.toBeNull();
  });
});
