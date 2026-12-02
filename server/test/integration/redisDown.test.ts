import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, createTestContext, registerVerified, type TestContext } from '../helpers/testApp.js';

/**
 * Fault injection: Redis becomes unreachable while the API is running. The API
 * must refuse (503) rather than skip rate limits or revocation checks, and
 * recover once Redis is back.
 */
let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
  await ctx.reset();
});
afterAll(async () => {
  if (ctx.container.redis.status !== 'ready') await ctx.container.redis.connect().catch(() => {});
  await ctx.close();
});

describe('when Redis is down', () => {
  it('fails closed with 503 and recovers when Redis returns', async () => {
    const alice = await registerVerified(ctx);
    const auth = { Authorization: `Bearer ${alice.accessToken}` };
    await api(ctx.app).get('/api/v1/users/me').set(auth).expect(200);

    ctx.container.redis.disconnect(); // the client has no offline queue, so commands fail at once

    // Authenticated request: the revocation check cannot run, so the request is refused.
    const me = await api(ctx.app).get('/api/v1/users/me').set(auth).expect(503);
    expect(me.body.error.code).toBe('SERVICE_UNAVAILABLE');
    // Login: rate limiting and lockout cannot run, so no password is checked.
    const login = await api(ctx.app)
      .post('/api/v1/auth/login')
      .send({ email: alice.student.email, password: alice.student.password })
      .expect(503);
    expect(login.body.error.code).toBe('SERVICE_UNAVAILABLE');
    // Readiness reports the problem so a load balancer can route around this instance.
    const ready = await api(ctx.app).get('/ready').expect(503);
    expect(ready.body.checks.redis).not.toBe('ok');
    // Liveness stays up: restarting the process would not fix Redis.
    await api(ctx.app).get('/health').expect(200);

    await ctx.container.redis.connect();
    await api(ctx.app).get('/api/v1/users/me').set(auth).expect(200);
    await api(ctx.app).get('/ready').expect(200);
  });
});
