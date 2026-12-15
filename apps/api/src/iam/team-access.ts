import { TEAM_LEAD_KEY } from '@kortix/api-contract/multi-agent';
import { projectSessions } from '@kortix/db';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { db } from '../shared/db';

export type TeamSessionRow = typeof projectSessions.$inferSelect;
export type TeamRole = 'lead' | 'teammate';

export interface TeamContext {
  leadSessionId: string;
  role: TeamRole;
  session: TeamSessionRow;
  lead: TeamSessionRow;
}

const TEAM_CIRCLE_LIMIT = 200;

const TEAM_TASK_OPERATION_IDS: ReadonlySet<string> = new Set([
  'sessions.tasks.list',
  'sessions.tasks.create',
  'sessions.tasks.get',
  'sessions.tasks.update',
  'sessions.tasks.delete',
]);

const TEAM_SELF_OPERATION_IDS: ReadonlySet<string> = new Set([
  'sessions.peer_messages.send',
  'sessions.peer_messages.list',
  'sessions.reachable.list',
]);

const TEAM_READ_OPERATION_IDS: ReadonlySet<string> = new Set([
  'sessions.get',
  'sessions.lookup',
  'sessions.log.get',
]);

function sessionMetadata(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function declaredTeamLead(metadata: unknown): string | null {
  const value = sessionMetadata(metadata)[TEAM_LEAD_KEY];
  return typeof value === 'string' && value.trim() ? value : null;
}

/** True when metadata names `leadSessionId` as lead AND says that lead spawned this session. */
export function isTeammateOf(metadata: unknown, leadSessionId: string): boolean {
  return declaredTeamLead(metadata) === leadSessionId &&
    sessionMetadata(metadata).spawned_by_session === leadSessionId;
}

export function teamSessionIsLive(row: { metadata: unknown }): boolean {
  return typeof sessionMetadata(row.metadata).deletedAt !== 'string';
}

/** The operation ids whose team-scoped authority is defined by verified team membership. */
export function isTeamOperation(operationId: string): boolean {
  return TEAM_TASK_OPERATION_IDS.has(operationId) ||
    TEAM_SELF_OPERATION_IDS.has(operationId) ||
    TEAM_READ_OPERATION_IDS.has(operationId);
}

export async function loadTeamSessionRow(sessionId: string): Promise<TeamSessionRow | null> {
  const [row] = await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return row ?? null;
}

async function hasVerifiedTeammate(leadSessionId: string, projectId: string, accountId: string): Promise<boolean> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(and(
    eq(projectSessions.projectId, projectId),
    eq(projectSessions.accountId, accountId),
    sql`${projectSessions.metadata}->>'team_lead' = ${leadSessionId}`,
    sql`${projectSessions.metadata}->>'spawned_by_session' = ${leadSessionId}`,
    sql`coalesce(${projectSessions.metadata}->>'deletedAt', '') = ''`,
  )).limit(1);
  return Boolean(row && isTeammateOf(row.metadata, leadSessionId));
}

async function resolveTeamContext(
  session: TeamSessionRow,
  options?: { requireMember?: boolean },
): Promise<TeamContext | null> {
  if (!teamSessionIsLive(session)) return null;
  const declaredLead = declaredTeamLead(session.metadata);
  if (declaredLead) {
    if (!isTeammateOf(session.metadata, declaredLead)) return null;
    const lead = await loadTeamSessionRow(declaredLead);
    if (
      !lead ||
      lead.projectId !== session.projectId ||
      lead.accountId !== session.accountId ||
      !teamSessionIsLive(lead)
    ) return null;
    return { leadSessionId: declaredLead, role: 'teammate', session, lead };
  }
  if (options?.requireMember && !(await hasVerifiedTeammate(session.sessionId, session.projectId, session.accountId))) {
    return null;
  }
  return { leadSessionId: session.sessionId, role: 'lead', session, lead: session };
}

/** Resolve one session's verified team context, or null when it is not a team member. */
export async function loadTeamContext(
  sessionId: string,
  projectId: string,
  accountId?: string | null,
  options?: { requireMember?: boolean },
): Promise<TeamContext | null> {
  const session = await loadTeamSessionRow(sessionId);
  if (
    !session ||
    session.projectId !== projectId ||
    (accountId != null && session.accountId !== accountId) ||
    !teamSessionIsLive(session)
  ) return null;
  return resolveTeamContext(session, options);
}

/** The lead and its verified teammates, or [] when the lead row is missing or deleted. */
export async function loadTeamCircleRows(input: {
  session: TeamSessionRow;
  teamLeadSessionId: string;
  limit?: number;
}): Promise<TeamSessionRow[]> {
  const limit = Math.max(1, Math.min(input.limit ?? TEAM_CIRCLE_LIMIT, TEAM_CIRCLE_LIMIT));
  const rows = await db.select().from(projectSessions).where(and(
    eq(projectSessions.projectId, input.session.projectId),
    eq(projectSessions.accountId, input.session.accountId),
    sql`coalesce(${projectSessions.metadata}->>'deletedAt', '') = ''`,
    or(
      eq(projectSessions.sessionId, input.teamLeadSessionId),
      and(
        sql`${projectSessions.metadata}->>'team_lead' = ${input.teamLeadSessionId}`,
        sql`${projectSessions.metadata}->>'spawned_by_session' = ${input.teamLeadSessionId}`,
      ),
    ),
  )).orderBy(
    sql`(${projectSessions.sessionId} = ${input.teamLeadSessionId}) desc`,
    desc(projectSessions.updatedAt),
  ).limit(limit);
  if (!rows.some((row) => row.sessionId === input.teamLeadSessionId)) return [];
  return rows.filter((row) => row.sessionId === input.teamLeadSessionId || isTeammateOf(row.metadata, input.teamLeadSessionId));
}

/** A lead or verified teammate may use the task list keyed by its lead. */
export async function teamAllowsTasks(
  callerSessionId: string,
  leadSessionId: string,
  projectId: string,
  accountId?: string | null,
): Promise<boolean> {
  const caller = await loadTeamSessionRow(callerSessionId);
  if (
    !caller ||
    caller.projectId !== projectId ||
    (accountId != null && caller.accountId !== accountId) ||
    !teamSessionIsLive(caller)
  ) return false;
  if (callerSessionId === leadSessionId) return true;
  if (!isTeammateOf(caller.metadata, leadSessionId)) return false;
  const lead = await loadTeamSessionRow(leadSessionId);
  return Boolean(
    lead &&
    lead.projectId === projectId &&
    lead.accountId === caller.accountId &&
    teamSessionIsLive(lead),
  );
}

/** A verified team member may speak only for itself on peer/reachable routes. */
export async function teamAllowsSelfOperation(input: {
  callerSessionId: string | null;
  routeSessionId: string | null;
  projectId: string | null;
  accountId?: string | null;
}): Promise<boolean> {
  if (
    !input.callerSessionId ||
    input.callerSessionId !== input.routeSessionId ||
    !input.projectId
  ) return false;
  return (await loadTeamContext(
    input.callerSessionId,
    input.projectId,
    input.accountId,
    { requireMember: true },
  )) !== null;
}

/** A peer-message recipient must be the lead or a verified teammate in the same project and account. */
export function teamAllowsRecipient(input: {
  teamLeadSessionId: string;
  projectId: string;
  sender: Pick<TeamSessionRow, 'projectId' | 'accountId'>;
  recipient: Pick<TeamSessionRow, 'sessionId' | 'projectId' | 'accountId' | 'metadata'>;
}): boolean {
  if (input.projectId !== input.sender.projectId) return false;
  const recipient = input.recipient;
  return recipient.projectId === input.sender.projectId &&
    recipient.accountId === input.sender.accountId &&
    (recipient.sessionId === input.teamLeadSessionId ||
      isTeammateOf(recipient.metadata, input.teamLeadSessionId));
}

/** A verified team member may read its own team circle: itself, its lead, and its teammates. */
export async function teamAllowsSessionRead(input: {
  callerSessionId: string | null;
  targetSessionId: string | null;
  projectId: string | null;
  accountId?: string | null;
}): Promise<boolean> {
  if (!input.callerSessionId || !input.targetSessionId || !input.projectId) return false;
  const caller = await loadTeamSessionRow(input.callerSessionId);
  if (
    !caller ||
    caller.projectId !== input.projectId ||
    (input.accountId != null && caller.accountId !== input.accountId) ||
    !teamSessionIsLive(caller)
  ) return false;
  const context = await resolveTeamContext(caller, { requireMember: true });
  if (!context) return false;
  const target = input.targetSessionId === input.callerSessionId
    ? caller
    : await loadTeamSessionRow(input.targetSessionId);
  if (
    !target ||
    target.projectId !== caller.projectId ||
    target.accountId !== caller.accountId ||
    !teamSessionIsLive(target)
  ) return false;
  return target.sessionId === context.leadSessionId || isTeammateOf(target.metadata, context.leadSessionId);
}

/** The team-only authority checked by the agent rule gate before route handlers run. */
export async function teamAllowsOperation(input: {
  operationId: string;
  callerSessionId: string | null;
  routeSessionId: string | null;
  projectId: string | null;
}): Promise<boolean> {
  if (!input.callerSessionId || !input.projectId || !isTeamOperation(input.operationId)) return false;
  if (TEAM_TASK_OPERATION_IDS.has(input.operationId)) {
    if (!input.routeSessionId) return false;
    return teamAllowsTasks(input.callerSessionId, input.routeSessionId, input.projectId);
  }
  if (TEAM_SELF_OPERATION_IDS.has(input.operationId)) {
    return teamAllowsSelfOperation({
      callerSessionId: input.callerSessionId,
      routeSessionId: input.routeSessionId,
      projectId: input.projectId,
    });
  }
  return teamAllowsSessionRead({
    callerSessionId: input.callerSessionId,
    targetSessionId: input.routeSessionId,
    projectId: input.projectId,
  });
}
