import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gt } from 'drizzle-orm';
import type { Db } from '../db/index.ts';
import { members, sessions, type Member } from '../db/schema.ts';
import { deviceName } from '../notify/devices.ts';

export const SESSION_COOKIE = 'almanac_session';
export const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;
// Only write last-seen/expiry once a day so every request isn't a write.
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

function hash(token: string) {
  return createHash('sha256').update(token).digest('base64url');
}

export function createSession(db: Db, memberId: string, userAgent: string | undefined, now = Date.now()) {
  const token = randomBytes(32).toString('base64url');
  db.insert(sessions)
    .values({
      tokenHash: hash(token),
      memberId,
      userAgent: userAgent?.slice(0, 300),
      lastSeenAt: new Date(now),
      expiresAt: new Date(now + SESSION_TTL_MS),
    })
    .run();
  return token;
}

export function resolveSession(db: Db, token: string, now = Date.now()): Member | null {
  const row = db
    .select({ session: sessions, member: members })
    .from(sessions)
    .innerJoin(members, eq(sessions.memberId, members.id))
    .where(eq(sessions.tokenHash, hash(token)))
    .get();
  if (!row) return null;
  if (row.session.expiresAt.getTime() <= now) {
    db.delete(sessions).where(eq(sessions.id, row.session.id)).run();
    return null;
  }
  if (now - row.session.lastSeenAt.getTime() > REFRESH_AFTER_MS) {
    db.update(sessions)
      .set({ lastSeenAt: new Date(now), expiresAt: new Date(now + SESSION_TTL_MS) })
      .where(eq(sessions.id, row.session.id))
      .run();
  }
  return row.member;
}

export function deleteSession(db: Db, token: string) {
  db.delete(sessions).where(eq(sessions.tokenHash, hash(token))).run();
}

/** What a sign-in is on: the phone's own name when the app gave one, otherwise the browser. */
function nameOf(userAgent: string | null) {
  const given = /^Amble app \((.+)\)$/.exec(userAgent ?? '')?.[1];
  // Sign-ins from before the device was noted have the address it came back to instead.
  if (given && /^signed-in$|[.:]|^localhost$/.test(given)) return 'A device signed in earlier';
  return given ?? deviceName(userAgent) ?? 'A device';
}

/** Everywhere this person is signed in, last used first; `token` marks the one asking. */
export function listSessions(db: Db, memberId: string, token: string, now = Date.now()) {
  return db
    .select()
    .from(sessions)
    .where(and(eq(sessions.memberId, memberId), gt(sessions.expiresAt, new Date(now))))
    .orderBy(desc(sessions.lastSeenAt))
    .all()
    .map((s) => ({ id: s.id, name: nameOf(s.userAgent), createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, current: s.tokenHash === hash(token) }));
}

/** Signs one of this person's devices out, like a phone they lost. */
export function endSession(db: Db, memberId: string, id: string) {
  return db.delete(sessions).where(and(eq(sessions.id, id), eq(sessions.memberId, memberId))).run().changes > 0;
}
