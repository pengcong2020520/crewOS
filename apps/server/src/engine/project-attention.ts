import type { Lanes } from './lanes.js';
import type { ProjectRow } from '../store/db.js';

export interface ProjectAttention {
  owner: boolean;
  status: string;
  waitingSince: string | null;
  updatedAt: string;
}

export function projectAttention(project: Pick<ProjectRow, 'id' | 'status' | 'owner_union_id' | 'updated_at' | 'waiting_since'>,
  lanes?: Lanes, actorId?: string): ProjectAttention {
  const status = project.status === 'queued' && lanes?.isExecuting(project.id) ? 'running' : project.status;
  const waiting = ['waiting_gate', 'budget_paused', 'failed'].includes(status);
  const updatedAt = project.updated_at ?? '';
  return { owner: Boolean(actorId && actorId === project.owner_union_id), status, updatedAt,
    waitingSince: waiting ? project.waiting_since ?? updatedAt : null };
}

export function compareAttention(a: ProjectAttention, b: ProjectAttention): number {
  const priority = (item: ProjectAttention) => item.waitingSince !== null ? (item.owner ? 0 : 1)
    : ['done', 'stopped'].includes(item.status) ? 4 : item.owner ? 2 : 3;
  return priority(a) - priority(b) || (a.waitingSince !== null && b.waitingSince !== null
    ? a.waitingSince.localeCompare(b.waitingSince) : b.updatedAt.localeCompare(a.updatedAt));
}

export function elapsedWait(since: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(since)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 0) return '';
  if (minutes < 1) return '等待不到 1 分钟';
  if (minutes < 60) return `已等待 ${minutes} 分钟`;
  if (minutes < 1440) return `已等待 ${Math.floor(minutes / 60)} 小时`;
  return `已等待 ${Math.floor(minutes / 1440)} 天`;
}
