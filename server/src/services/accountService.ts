import type { ClientSession, Connection, Types } from 'mongoose';
import type { Redis } from 'ioredis';
import { ErrorCode } from '../constants/errorCodes.js';
import type { DomainEvents } from '../events/domainEvents.js';
import type { Models } from '../models/index.js';
import type { Logger } from '../observability/logger.js';
import type { UserRepository } from '../repositories/userRepository.js';
import { AppError } from '../utils/AppError.js';
import type { AuditService } from './auditService.js';
import type { ImageService } from './imageService.js';
import type { LocationService } from './locationService.js';
import type { PasswordService } from './passwordService.js';
import type { RelationshipCache } from './relationshipCache.js';
import type { SessionService } from './sessionService.js';

type Id = Types.ObjectId;

export interface AccountServiceDeps {
  mongo: Connection;
  models: Models;
  redis: Redis;
  users: UserRepository;
  passwords: PasswordService;
  sessions: SessionService;
  location: LocationService;
  cache: RelationshipCache;
  images: ImageService;
  audit: AuditService;
  events: DomainEvents;
  logger: Logger;
}

/**
 * Account deletion (docs/DATABASE_SCHEMA.md §4). Everything that belongs to
 * the student is removed; friends' counters are corrected in the same
 * transaction. Audit entries keep only the account id, never personal data.
 */
export class AccountService {
  constructor(private readonly d: AccountServiceDeps) {}

  async deleteAccount(userId: Id, password: string, ipHash: string): Promise<void> {
    const user = await this.d.users.findByIdWithHash(userId);
    if (!user || user.status !== 'active') throw AppError.unauthenticated();
    if (!(await this.d.passwords.verify(password, user.passwordHash))) {
      throw AppError.unauthenticated('Password is not right', ErrorCode.INVALID_CREDENTIALS);
    }

    // 1. Stop location sharing and sign out every device (sockets disconnect on every instance).
    await this.d.location.stop(userId, 'signed_out');
    await this.d.sessions.revokeAll(userId, 'account_deleted');

    // 2. Remove the data, all or nothing.
    const removed = await this.d.mongo.transaction((session) => this.purge(userId, session), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });

    // 3. After the commit: caches, friends' maps, stored files, ephemeral keys.
    const touched = [userId, ...removed.friendIds, ...removed.blockedIds];
    await this.d.cache.invalidate(['friends', 'blocks'], touched);
    for (const friendId of removed.friendIds) await this.d.events.emit('friend.ended', { a: userId, b: friendId });
    for (const key of [removed.avatarKey, ...removed.eventImageKeys]) await this.d.images.remove(key);
    const uid = userId.toHexString();
    try {
      await this.d.redis.del(`presence:${uid}`, `friends:${uid}`, `blocks:${uid}`, `loc:${uid}`, `share:${uid}`);
    } catch (err) {
      this.d.logger.warn({ err }, 'could not clear redis keys of deleted account; they expire on their own');
    }
    await this.d.audit.record({ action: 'account_deleted', actorId: userId, ipHash });
  }

  private async purge(userId: Id, session: ClientSession) {
    const m = this.d.models;
    const opts = { session };

    const edges = await m.Friendship.find({ userId }, { friendId: 1 }, opts).lean<{ friendId: Id }[]>();
    const friendIds = edges.map((e) => e.friendId);
    if (friendIds.length) {
      await m.User.updateMany({ _id: { $in: friendIds }, friendCount: { $gt: 0 } }, { $inc: { friendCount: -1 } }, { ...opts, timestamps: false });
    }
    await m.Friendship.deleteMany({ $or: [{ userId }, { friendId: userId }] }, opts);
    await m.FriendRequest.deleteMany({ $or: [{ from: userId }, { to: userId }] }, opts);

    const blocks = await m.Block.find({ $or: [{ blocker: userId }, { blocked: userId }] }, null, opts).lean<{ blocker: Id; blocked: Id }[]>();
    const blockedIds = blocks.map((b) => (b.blocker.equals(userId) ? b.blocked : b.blocker));
    await m.Block.deleteMany({ $or: [{ blocker: userId }, { blocked: userId }] }, opts);

    const events = await m.Event.find({ creatorId: userId }, { image: 1 }, opts).lean<{ image?: { key?: string } | null }[]>();
    await m.Event.deleteMany({ creatorId: userId }, opts);

    await m.Session.deleteMany({ userId }, opts);
    await m.VerificationCode.deleteMany({ userId }, opts);
    await m.PasswordResetToken.deleteMany({ userId }, opts);

    const user = await m.User.findOneAndDelete({ _id: userId }, opts).lean<{ avatar?: { key?: string } | null }>();

    return {
      friendIds,
      blockedIds,
      avatarKey: user?.avatar?.key ?? null,
      eventImageKeys: events.map((e) => e.image?.key).filter((k): k is string => Boolean(k)),
    };
  }
}
