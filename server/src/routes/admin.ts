import { Router, type NextFunction, type Request, type Response } from 'express';
import { jsonRouter } from '../http/security';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import { asyncHandler } from '../http/asyncHandler';
import { ApiError } from '../http/errors';
import { logger } from '../logger';
import {
  generateInviteCode,
  generateTemporarySecret,
  hashSecret,
  normalizeInviteCode,
  sha256,
} from '../auth/credentials';
import { requireAuth } from '../auth/middleware';
import { invalidateUserSessions } from '../auth/sessions';
import { toPublicUser, type UserRow } from '../auth/users';

/**
 * Admin panel routes (docs/api/openapi-spec.md, Admin Endpoints): invites, user roles,
 * credential resets, and reading and dismissing bug reports. Every route requires an authenticated admin.
 * requireAuth reads the role from the database on each request, so a demotion takes effect on
 * the very next request.
 */

export const INVITE_STATUSES = ['pending', 'accepted', 'expired', 'revoked'] as const;
type InviteStatus = (typeof INVITE_STATUSES)[number];
const ROLES = ['player', 'admin'] as const;
type Role = (typeof ROLES)[number];

export const INVITE_TTL_DAYS = 7;
const LABEL_MAX = 128;
const USERS_PAGE_DEFAULT = 50;
const USERS_PAGE_MAX = 200;

const BUG_SEVERITIES = ['low', 'medium', 'high'] as const;
export const BUG_RESOLUTIONS = ['resolved', 'not_a_bug', 'cannot_reproduce', 'wont_fix'] as const;
type BugResolution = (typeof BUG_RESOLUTIONS)[number];
/** `open`: no resolution yet. `dismissed`: an admin has set one. */
const BUG_STATUSES = ['open', 'dismissed'] as const;
const BUG_REPORTS_PAGE_DEFAULT = 20;
const BUG_REPORTS_PAGE_MAX = 100;

interface BugReportRow {
  id: string;
  created_at: Date;
  severity: string | null;
  description: string;
  user_id: string | null;
  username: string | null;
  display_name: string | null;
  room_id: string | null;
  game_id: string | null;
  trace_id: string;
  context: Record<string, unknown>;
  resolution: BugResolution | null;
  resolved_at: Date | null;
  resolved_by: string | null;
  resolver_username: string | null;
  resolver_display_name: string | null;
}

/** The `AdminBugReport` schema: the stored row, with the reporter's names joined in. */
function toBugReportDto(row: BugReportRow) {
  return {
    id: row.id,
    createdAt: new Date(row.created_at).toISOString(),
    severity: row.severity,
    description: row.description,
    reporter: row.user_id ? { id: row.user_id, username: row.username, displayName: row.display_name } : null,
    roomId: row.room_id,
    gameId: row.game_id,
    traceId: row.trace_id,
    context: row.context,
    resolution: row.resolution,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
    resolvedBy: row.resolved_by
      ? { id: row.resolved_by, username: row.resolver_username, displayName: row.resolver_display_name }
      : null,
  };
}

/** Selects a BugReportRow: the report with the reporter's and resolver's names joined in. */
function selectBugReports(q: Knex.QueryBuilder): Knex.QueryBuilder {
  return q
    .leftJoin('users as u', 'u.id', 'b.user_id')
    .leftJoin('users as r', 'r.id', 'b.resolved_by')
    .select(
      'b.id',
      'b.created_at',
      'b.severity',
      'b.description',
      'b.user_id',
      'u.username',
      'u.display_name',
      'b.room_id',
      'b.game_id',
      'b.trace_id',
      'b.context',
      'b.resolution',
      'b.resolved_at',
      'b.resolved_by',
      'r.username as resolver_username',
      'r.display_name as resolver_display_name',
    );
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface InviteRow {
  id: string;
  label: string | null;
  status: InviteStatus;
  created_at: Date;
  expires_at: Date;
  redeemed_at: Date | null;
  redeemed_by: string | null;
  redeemed_by_username: string | null;
}

/** The `Invite` schema. The code itself is never stored, so it is never listed. */
function toInviteDto(row: InviteRow) {
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    redeemedAt: row.redeemed_at ? new Date(row.redeemed_at).toISOString() : null,
    redeemedBy: row.redeemed_by,
    redeemedByUsername: row.redeemed_by_username,
  };
}

const validationError = (fields: Record<string, string>) =>
  new ApiError(400, 'VALIDATION_ERROR', `Invalid request: ${Object.keys(fields).join(', ')}.`, { fields });

const inviteNotFound = () => new ApiError(404, 'NOT_FOUND', 'Invite not found.');
const bugReportNotFound = () => new ApiError(404, 'NOT_FOUND', 'Bug report not found.');
const userNotFound = () => new ApiError(404, 'NOT_FOUND', 'User not found.');
const notAdmin = () => new ApiError(403, 'FORBIDDEN', 'Admin role required.');

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}


/**
 * Inside a transaction: locks the acting admin's row and the target's (in id order, so two
 * requests cannot deadlock) and re-checks the actor's role. The requireAdmin check ran before
 * the request did its work, and the actor may have been demoted since: two admins demoting each
 * other at once must not both succeed, and a demoted admin's in-flight reset must not land.
 * Throws 403 if the actor is no longer an admin, 404 if the target does not exist.
 */
async function lockActorAndTarget(trx: Knex.Transaction, actorId: string, targetId: string): Promise<void> {
  const locked: Pick<UserRow, 'id' | 'role'>[] = await trx('users')
    .whereIn('id', [actorId, targetId])
    .orderBy('id')
    .forUpdate()
    .select('id', 'role');
  if (locked.find((u) => u.id === actorId)?.role !== 'admin') throw notAdmin();
  if (!locked.some((u) => u.id === targetId)) throw userNotFound();
}

/** Stack after requireAuth. req.user.role comes from the database, never from the cookie. */
export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  next(req.user?.role === 'admin' ? undefined : notAdmin());
}

/** Pending invites past their expiry become `expired` (PRD: expired invites are marked automatically). */
async function markExpiredInvites(): Promise<void> {
  await db('invites').where({ status: 'pending' }).andWhere('expires_at', '<=', db.fn.now()).update({ status: 'expired' });
}

function inviteQuery() {
  return db('invites as i')
    .leftJoin('users as u', 'u.id', 'i.redeemed_by')
    .select('i.id', 'i.label', 'i.status', 'i.created_at', 'i.expires_at', 'i.redeemed_at', 'i.redeemed_by', 'u.username as redeemed_by_username');
}

/** A query-string integer, or undefined if absent. Adds a field error when malformed or out of range. */
function queryInt(raw: unknown, field: string, min: number, max: number, fields: Record<string, string>): number | undefined {
  if (raw === undefined) return undefined;
  const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    fields[field] = `Must be an integer from ${min} to ${max}.`;
    return undefined;
  }
  return n;
}

/**
 * One page of a list and its total, read in a single repeatable-read transaction so the total
 * always matches the rows (a row inserted between two separate queries would skew paging).
 */
async function readPage<T>(
  base: (trx: Knex.Transaction) => Knex.QueryBuilder,
  rows: (q: Knex.QueryBuilder) => Knex.QueryBuilder,
): Promise<{ total: number; rows: T[] }> {
  return db.transaction(
    async (trx) => {
      const [{ count }] = await base(trx).count<{ count: string }[]>({ count: '*' });
      return { total: Number(count), rows: (await rows(base(trx))) as T[] };
    },
    { isolationLevel: 'repeatable read' },
  );
}

/** Responses that carry a one-time secret must not be cached anywhere. */
function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
}

export function createAdminRouter(): Router {
  const router = jsonRouter();
  // On each route rather than router.use, so an unknown /admin path is a plain 404 like any
  // other unknown route, not a 401 or 403.
  const admin = [requireAuth, requireAdmin];

  // GET /admin/invites?status=
  router.get(
    '/invites',
    ...admin,
    asyncHandler(async (req, res) => {
      const status = req.query.status;
      if (status !== undefined && !(INVITE_STATUSES as readonly unknown[]).includes(status)) {
        throw validationError({ status: `Must be one of: ${INVITE_STATUSES.join(', ')}.` });
      }
      await markExpiredInvites();
      const q = inviteQuery().orderBy('i.created_at', 'desc').orderBy('i.id');
      if (status !== undefined) q.where('i.status', status as InviteStatus);
      const rows: InviteRow[] = await q;
      res.status(200).json(rows.map(toInviteDto));
    }),
  );

  // POST /admin/invites { label? }
  router.post(
    '/invites',
    ...admin,
    asyncHandler(async (req, res) => {
      const body = req.body === undefined ? {} : asObject(req.body);
      if (!body) throw validationError({ body: 'Must be a JSON object.' });
      let label: string | null = null;
      if (body.label !== undefined && body.label !== null) {
        if (typeof body.label !== 'string' || body.label.trim().length > LABEL_MAX) {
          throw validationError({ label: `Must be a string of at most ${LABEL_MAX} characters.` });
        }
        label = body.label.trim() || null;
      }

      const code = generateInviteCode();
      const [{ id }]: { id: string }[] = await db('invites')
        .insert({
          code_hash: sha256(normalizeInviteCode(code)),
          label,
          created_by: req.user!.id,
          expires_at: db.raw(`now() + interval '${INVITE_TTL_DAYS} days'`),
        })
        .returning('id');
      const row: InviteRow = await inviteQuery().where('i.id', id).first();

      logger.info({ userId: req.user!.id, inviteId: id }, 'admin created invite');
      noStore(res);
      res.status(201).json({ invite: toInviteDto(row), code });
    }),
  );

  // DELETE /admin/invites/{inviteId}: revoke a pending invite.
  router.delete(
    '/invites/:inviteId',
    ...admin,
    asyncHandler(async (req, res) => {
      const { inviteId } = req.params;
      if (!UUID_PATTERN.test(inviteId)) throw inviteNotFound();
      const revoked = await db('invites')
        .where({ id: inviteId, status: 'pending' })
        .andWhere('expires_at', '>', db.fn.now())
        .update({ status: 'revoked' })
        .returning('id');
      if (revoked.length === 0) {
        await markExpiredInvites();
        const exists = await db('invites').where({ id: inviteId }).first('id');
        if (!exists) throw inviteNotFound();
        throw new ApiError(400, 'INVITE_NOT_REVOCABLE', 'Only pending invites can be revoked.');
      }
      logger.info({ userId: req.user!.id, inviteId }, 'admin revoked invite');
      res.status(204).end();
    }),
  );

  // GET /admin/users?role=&page=&limit=
  router.get(
    '/users',
    ...admin,
    asyncHandler(async (req, res) => {
      const fields: Record<string, string> = {};
      const role = req.query.role;
      if (role !== undefined && !(ROLES as readonly unknown[]).includes(role)) {
        fields.role = `Must be one of: ${ROLES.join(', ')}.`;
      }
      const page = queryInt(req.query.page, 'page', 1, Number.MAX_SAFE_INTEGER, fields) ?? 1;
      const limit = queryInt(req.query.limit, 'limit', 1, USERS_PAGE_MAX, fields) ?? USERS_PAGE_DEFAULT;
      if (Object.keys(fields).length > 0) throw validationError(fields);

      const { total, rows } = await readPage<UserRow>(
        (trx) => {
          const q = trx('users');
          if (role !== undefined) q.where({ role: role as Role });
          return q;
        },
        (q) =>
          q
            .select('*')
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .limit(limit)
            .offset((page - 1) * limit),
      );
      res.status(200).json({ data: rows.map(toPublicUser), total, page, limit });
    }),
  );

  // GET /admin/bug-reports?severity=&status=&page=&limit= (newest first). Context holds the reporter's
  // own player view (their hand), which is why this is admin-only.
  router.get(
    '/bug-reports',
    ...admin,
    asyncHandler(async (req, res) => {
      const fields: Record<string, string> = {};
      const severity = req.query.severity;
      if (severity !== undefined && !(BUG_SEVERITIES as readonly unknown[]).includes(severity)) {
        fields.severity = `Must be one of: ${BUG_SEVERITIES.join(', ')}.`;
      }
      const status = req.query.status;
      if (status !== undefined && !(BUG_STATUSES as readonly unknown[]).includes(status)) {
        fields.status = `Must be one of: ${BUG_STATUSES.join(', ')}.`;
      }
      const page = queryInt(req.query.page, 'page', 1, Number.MAX_SAFE_INTEGER, fields) ?? 1;
      const limit = queryInt(req.query.limit, 'limit', 1, BUG_REPORTS_PAGE_MAX, fields) ?? BUG_REPORTS_PAGE_DEFAULT;
      if (Object.keys(fields).length > 0) throw validationError(fields);

      const { total, rows } = await readPage<BugReportRow>(
        (trx) => {
          const q = trx('bug_reports as b');
          if (severity !== undefined) q.where('b.severity', severity as string);
          if (status === 'open') q.whereNull('b.resolution');
          if (status === 'dismissed') q.whereNotNull('b.resolution');
          return q;
        },
        (q) =>
          selectBugReports(q)
            .orderBy('b.created_at', 'desc')
            .orderBy('b.id', 'desc')
            .limit(limit)
            .offset((page - 1) * limit),
      );
      res.status(200).json({ data: rows.map(toBugReportDto), total, page, limit });
    }),
  );

  // PATCH /admin/bug-reports/{reportId} { resolution }: dismiss a handled report with why, or
  // reopen it with `resolution: null`. Dismissing an already dismissed report updates its
  // resolution and records the new admin and time.
  router.patch(
    '/bug-reports/:reportId',
    ...admin,
    asyncHandler(async (req, res) => {
      const { reportId } = req.params;
      if (!UUID_PATTERN.test(reportId)) throw bugReportNotFound();
      const body = asObject(req.body);
      const resolution = body?.resolution;
      if (!body || !(resolution === null || (BUG_RESOLUTIONS as readonly unknown[]).includes(resolution))) {
        throw validationError({ resolution: `Must be null or one of: ${BUG_RESOLUTIONS.join(', ')}.` });
      }
      const actorId = req.user!.id;
      const update =
        resolution === null
          ? { resolution: null, resolved_at: null, resolved_by: null }
          : { resolution, resolved_at: db.fn.now(), resolved_by: actorId };
      // One transaction: the UPDATE locks the row, so the SELECT returns exactly what this
      // request wrote, not a concurrent admin's change.
      const row = await db.transaction(async (trx) => {
        const updated = await trx('bug_reports').where({ id: reportId }).update(update).returning('id');
        if (updated.length === 0) throw bugReportNotFound();
        return (await selectBugReports(trx('bug_reports as b')).where('b.id', reportId).first()) as BugReportRow;
      });

      logger.info({ userId: actorId, bugReportId: reportId, resolution }, resolution ? 'admin dismissed bug report' : 'admin reopened bug report');
      res.status(200).json(toBugReportDto(row));
    }),
  );

  // PATCH /admin/users/{userId}/role { role }
  router.patch(
    '/users/:userId/role',
    ...admin,
    asyncHandler(async (req, res) => {
      const userId = req.params.userId.toLowerCase();
      if (!UUID_PATTERN.test(userId)) throw userNotFound();
      const role = asObject(req.body)?.role;
      if (!(ROLES as readonly unknown[]).includes(role)) {
        throw validationError({ role: `Must be one of: ${ROLES.join(', ')}.` });
      }
      const actorId = req.user!.id;
      // Lockout prevention (PRD, Admin): another admin must remove an admin's role.
      if (userId === actorId && role === 'player') {
        throw new ApiError(400, 'SELF_DEMOTION_FORBIDDEN', 'You cannot remove your own admin role.');
      }

      const updated = await db.transaction(async (trx) => {
        await lockActorAndTarget(trx, actorId, userId);
        const [row]: UserRow[] = await trx('users').where({ id: userId }).update({ role }).returning('*');
        return row;
      });

      logger.info({ userId: actorId, targetUserId: updated.id, role }, 'admin changed user role');
      res.status(200).json(toPublicUser(updated));
    }),
  );

  // POST /admin/users/{userId}/reset-credentials
  router.post(
    '/users/:userId/reset-credentials',
    ...admin,
    asyncHandler(async (req, res) => {
      const userId = req.params.userId.toLowerCase();
      if (!UUID_PATTERN.test(userId)) throw userNotFound();
      const actorId = req.user!.id;
      // An admin changes their own credentials from the profile page. A self-reset would end the
      // very session making the request (and any game it is playing) for no benefit.
      if (userId === actorId) {
        throw new ApiError(400, 'SELF_RESET_FORBIDDEN', 'Change your own credentials from your profile.');
      }
      if (!(await db('users').where({ id: userId }).first('id'))) throw userNotFound();

      const temporaryPassword = generateTemporarySecret();
      const temporaryPassphrase = generateTemporarySecret();
      // Hash outside the transaction so the user row lock is not held across bcrypt.
      const [passwordHash, recoveryHash] = await Promise.all([hashSecret(temporaryPassword), hashSecret(temporaryPassphrase)]);

      await db.transaction(async (trx) => {
        await lockActorAndTarget(trx, actorId, userId);
        // Both secrets must be chosen again before the flag clears (auth-follow-ups §4a/§4b).
        await trx('users').where({ id: userId }).update({
          password_hash: passwordHash,
          recovery_hash: recoveryHash,
          requires_credential_change: true,
          password_changed_at: null,
          recovery_changed_at: null,
        });
        await invalidateUserSessions(trx, userId, 'admin_reset');
      });

      logger.info({ userId: actorId, targetUserId: userId }, 'admin reset user credentials');
      noStore(res);
      res.status(200).json({
        temporaryPassword,
        temporaryPassphrase,
        note: "The user's credentials are marked temporary. They will be prompted to change their password and recovery passphrase on next login.",
      });
    }),
  );

  return router;
}
