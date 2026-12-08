import type {Places} from '../core/corpus.js';
import type {DecisionClaim, DisputeKey, GrantRecord} from './types.js';

/** 争议键：适用地区、金额口径、用工形式、人群与排除项必须同时对得上。 */
export function keyString(k: DisputeKey): string {
  return [k.area, k.basis, k.mode, k.group, [...k.omit].sort().join('|')].join('/');
}

export function keyEqual(a: DisputeKey, b: DisputeKey): boolean {
  return keyString(a) === keyString(b);
}

/** 决定文书的键常把用工/人群留作默认（all/general），默认项可与具体主体相容。 */
export function keyMatches(a: DisputeKey, b: DisputeKey): boolean {
  if (a.area !== b.area) return false;
  if (a.basis !== b.basis) return false;
  if (a.mode !== 'all' && b.mode !== 'all' && a.mode !== b.mode) return false;
  if (a.group !== 'general' && b.group !== 'general' && a.group !== b.group) return false;
  return true;
}

export function grantCoversKey(g: GrantRecord, key: DisputeKey, places: Places): boolean {
  const areaOk = g.areas.some(area => area === key.area || places.within(key.area, area));
  const basisOk = g.calibers.includes(key.basis) && !g.excludesBasis.includes(key.basis);
  const modeOk = g.modes.includes('all') || g.modes.includes(key.mode);
  const groupOk = g.groups.includes('general') || g.groups.includes(key.group);
  return areaOk && basisOk && modeOk && groupOk;
}

/** 委托在某日是否有效：起止日包含在内；撤回生效日起失效。 */
export function grantActiveAt(g: GrantRecord, date: string): boolean {
  if (date < g.from) return false;
  if (g.until && date > g.until) return false;
  if (g.withdrawal && g.withdrawal.date <= date) return false;
  return true;
}

export function decisionMatches(d: DecisionClaim, key: DisputeKey): boolean {
  return keyMatches(d.key, key);
}

export function addDays(date: string, delta: number): string {
  return new Date(Date.parse(date + 'T00:00:00Z') + delta * 86400000).toISOString().slice(0, 10);
}
