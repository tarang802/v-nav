/**
 * Seeds a SEPARATE database for load tests: N verified students, a friendship
 * graph with 10–60 friends each (skewed: most have few, some have many), one
 * session per student and a 15-minute access token for each.
 *
 *   LOADTEST_MONGO_URI=... npm run loadtest:seed -- --users 2000
 *
 * Writes loadtest/.data/seed.json (git-ignored; the tokens expire in 15 minutes).
 * Refuses to touch any database whose name does not contain "loadtest".
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import mongoose, { Types } from 'mongoose';
import { FRIEND_CODE_ALPHABET, FRIEND_CODE_LENGTH, FRIEND_CODE_PREFIX, SESSION_IDLE_TTL_MS } from '../src/constants/auth.js';
import { loadConfig } from '../src/config/env.js';
import { registerModels, syncAllIndexes } from '../src/models/index.js';
import { PasswordService } from '../src/services/passwordService.js';
import { TokenService } from '../src/services/tokenService.js';
import { randomFromAlphabet, randomToken, sha256 } from '../src/utils/crypto.js';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const USERS = Number(arg('users', '2000'));
const MIN_FRIENDS = 10;
const MAX_FRIENDS = 60;

const uri = process.env.LOADTEST_MONGO_URI ?? 'mongodb://localhost:27018/vnav_loadtest?directConnection=true';
const dbName = new URL(uri.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.slice(1);
if (!dbName.includes('loadtest')) {
  console.error(`Refusing to seed "${dbName}": the database name must contain "loadtest".`);
  process.exit(1);
}

const config = loadConfig();
const tokens = new TokenService(config.secrets.jwtAccess);
const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
const models = registerModels(conn);

try {
  await conn.dropDatabase();
  await syncAllIndexes(models);
  const passwordHash = await new PasswordService(4).hash('load test password, never used to sign in');

  const ids = Array.from({ length: USERS }, () => new Types.ObjectId());
  // Friend targets: skewed so most students have 10–20 friends and a few have up to 60.
  const target = ids.map(() => Math.round(MIN_FRIENDS + (MAX_FRIENDS - MIN_FRIENDS) * Math.random() ** 3));
  const friends = ids.map(() => new Set<number>());
  for (let i = 0; i < USERS; i++) {
    let guard = 0;
    while (friends[i]!.size < target[i]! && guard++ < 500) {
      const j = Math.floor(Math.random() * USERS);
      if (j === i || friends[j]!.size >= MAX_FRIENDS) continue;
      friends[i]!.add(j);
      friends[j]!.add(i);
    }
  }

  const now = new Date();
  await models.User.insertMany(
    ids.map((_id, i) => ({
      _id,
      name: `Load Student ${i}`,
      email: `load${i}@vitstudent.ac.in`,
      regNo: `25LDT${String(i).padStart(4, '0')}`,
      passwordHash,
      status: 'active',
      verification: { method: 'email_otp', verifiedAt: now },
      friendCode: `${FRIEND_CODE_PREFIX}${randomFromAlphabet(FRIEND_CODE_ALPHABET, FRIEND_CODE_LENGTH)}`,
      friendCount: friends[i]!.size,
    })),
    { ordered: false },
  );

  const edges = ids.flatMap((userId, i) => [...friends[i]!].map((j) => ({ userId, friendId: ids[j]!, since: now })));
  for (let k = 0; k < edges.length; k += 5000) await models.Friendship.insertMany(edges.slice(k, k + 5000), { ordered: false });

  const sessions = ids.map((userId) => ({
    _id: new Types.ObjectId(),
    userId,
    familyId: randomToken(12),
    tokenHash: sha256(randomToken(32)),
    userAgent: 'vnav-loadtest',
    lastUsedAt: now,
    expiresAt: new Date(Date.now() + SESSION_IDLE_TTL_MS),
  }));
  await models.Session.insertMany(sessions, { ordered: false });

  const out = ids.map((userId, i) => ({
    userId: userId.toHexString(),
    token: tokens.signAccess({ userId: userId.toHexString(), sessionId: sessions[i]!._id.toHexString(), role: 'student' }).token,
    friends: [...friends[i]!].map((j) => ids[j]!.toHexString()),
  }));
  const dir = resolve('../loadtest/.data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'seed.json'), JSON.stringify({ createdAt: now.toISOString(), users: out }));

  const degrees = friends.map((f) => f.size).sort((a, b) => a - b);
  console.log(
    `Seeded ${USERS} students in "${dbName}", ${edges.length / 2} friendships ` +
      `(friends per student: min ${degrees[0]}, median ${degrees[Math.floor(USERS / 2)]}, max ${degrees.at(-1)}). Tokens valid 15 min.`,
  );
} finally {
  await conn.close();
}
