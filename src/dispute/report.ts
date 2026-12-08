import type {ReviewItem, SourceRef} from '../model.js';
import {Places} from '../core/corpus.js';
import {hash, key, lex, need, parseDate, props, readEnum} from '../core/value.js';
import {authorityOrgId} from './desk.js';
import {addDays, decisionMatches, grantActiveAt, grantCoversKey, keyMatches, keyString} from './key.js';
import type {
  Candidate, DecisionClaim, Dispute, DisputeDesk, DisputeKey, GrantRecord, RecheckRequest
} from './types.js';

export type DisputeStatus =
  | 'pre-dispute' | 'single' | 'open' | 'authorized' | 'ruled' | 'confirmed' | 'objected' | 'recheck';

export interface KeyQuery {
  area: string;
  basis: DisputeKey['basis'];
  mode?: DisputeKey['mode'];
  group?: DisputeKey['group'];
}

export function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split(/\r\n|\r|\n/).length;
}

export function instrumentMatchesDispute(desk: DisputeDesk, instrument: {
  references: {key: DisputeKey | null}[];
  decisions: DecisionClaim[];
  joint: {signers: Array<{orgId: string | null}>} | null;
  grants: GrantRecord[];
  withdrawals: Array<{targetGrantId: string | null}>;
}, dispute: Dispute): boolean {
  const places = new Places(desk.packet.districts);
  if (instrument.references.some(r => r.key && keyMatches(r.key, dispute.key))) return true;
  if (instrument.decisions.some(d => decisionMatches(d, dispute.key))) return true;
  if (instrument.grants.some(g => grantCoversKey(g, dispute.key, places))) return true;
  if (instrument.withdrawals.some(w => {
    const g = desk.grants.find(grant => grant.id === w.targetGrantId);
    return !!g && grantCoversKey(g, dispute.key, places);
  })) return true;
  if (instrument.joint) {
    const signerIds = new Set(instrument.joint.signers.map(s => s.orgId).filter((x): x is string => !!x));
    if (dispute.candidateIds.some(id => {
      const c = desk.candidates.find(x => x.id === id);
      return !!c && !!authorityOrgId(desk, c.authority) && signerIds.has(authorityOrgId(desk, c.authority)!);
    })) return true;
  }
  return false;
}

export function keyView(desk: DisputeDesk, key: DisputeKey) {
  const places = new Places(desk.packet.districts);
  return {
    ...key,
    key: keyString(key),
    areaLabel: places.label(key.area),
    chain: places.chain(key.area),
    basisLabel: key.basis === 'monthly' ? '月最低工资口径（月额）' : '小时最低工资口径（小时）',
    modeLabel: key.mode === 'part-time' ? '非全日制' : key.mode === 'full-time' ? '全日制' : '各类用工',
    groupLabel: key.group === 'general' ? '一般劳动者' : key.group
  };
}

function candidateView(desk: DisputeDesk, candidate: Candidate, date: string, flags: {
  selectedBy: string[]; retainedBy: string[]; grantBacked: boolean;
}) {
  const text = desk.packet.materials.find(m => m.id === candidate.material)?.text ?? '';
  const review: ReviewItem | null = desk.snapshot.review.find(r => r.fact === candidate.id) ?? null;
  const headingRef = candidate.fact.references.find(r => r.role === 'heading');
  const rulingsAfterDiscovery = desk.decisions
    .filter(d => decisionMatches(d, candidate.key) && d.kind === 'ruling' && d.issuedAt < candidate.discoveredAt)
    .map(d => d.material);
  return {
    id: candidate.id,
    material: candidate.material,
    authority: candidate.authority,
    orgId: authorityOrgId(desk, candidate.authority),
    amountCents: candidate.amountCents,
    amountText: `${(candidate.amountCents / 100).toFixed(2)}元/${candidate.basis === 'monthly' ? '月' : '小时'}`,
    basis: candidate.basis,
    publishedAt: candidate.publishedAt,
    receivedAt: candidate.receivedAt,
    discoveredAt: candidate.discoveredAt,
    effectiveAt: candidate.effectiveAt,
    line: lineAt(text, candidate.sentence.span.start),
    sentence: candidate.sentence,
    sentenceText: candidate.sentence.span.text,
    contextSentence: headingRef?.span.text ?? null,
    contextLine: headingRef ? lineAt(text, headingRef.span.start) : null,
    evidence: candidate.fact.references,
    review,
    visibleOnDate: candidate.publishedAt <= date,
    flags: {
      selectedByDecision: flags.selectedBy,
      retainedByDecision: flags.retainedBy,
      grantBacked: flags.grantBacked,
      discoveredAfterRuling: rulingsAfterDiscovery
    }
  };
}

export interface AuthorityBasisView {
  type: 'adjudication' | 'joint-signing' | 'entrustment' | 'text-only';
  valid: boolean;
  explanation: string;
  evidence: SourceRef[];
}

function evaluateAuthority(desk: DisputeDesk, decision: DecisionClaim): {valid: boolean; bases: AuthorityBasisView[]} {
  const bases: AuthorityBasisView[] = [];
  const material = desk.packet.materials.find(m => m.id === decision.material);
  const authOrgId = material ? authorityOrgId(desk, material.authority) : null;
  const adjudicator = desk.organizations.find(o => o.standing === 'adjudicator' &&
    (o.id === authOrgId || decision.signers.some(s => s.orgId === o.id)));
  if (adjudicator) {
    bases.push({
      type: 'adjudication', valid: !!decision.empowerment,
      explanation: decision.empowerment
        ? `裁定主体 ${adjudicator.label} 在原文中有授权依据（“${decision.empowerment.text}”），裁定权可核对。`
        : `署名主体 ${adjudicator.label} 登记为裁定机构，但原文未见授权条款，裁定权不能仅凭署名确认。`,
      evidence: decision.empowerment ? [ {document: decision.material, version: 1, role: 'modality' as const, span: decision.empowerment} ] : []
    });
  }
  if (decision.jointPhrase && decision.signers.length >= 2) {
    bases.push({
      type: 'joint-signing', valid: true,
      explanation: `原文出现联合签发/联合发布表述，且可核对的联合签署主体有 ${decision.signers.map(s => s.name).join('、')}，构成联合签发依据。`,
      evidence: decision.evidence.filter(r => r.role === 'clause' || r.role === 'scope').slice(0, 6)
    });
  }
  const decisionDate = decision.effectiveAt ?? decision.issuedAt;
  const places = new Places(desk.packet.districts);
  for (const grant of desk.grants) {
    if (!grantCoversKey(grant, decision.key, places)) continue;
    const issuerIsAgent = (authOrgId && grant.agent.orgId === authOrgId) ||
      (material && (grant.agent.orgId === null && material.authority.includes(grant.agent.name)));
    if (!issuerIsAgent) continue;
    const active = grantActiveAt(grant, decisionDate);
    bases.push({
      type: 'entrustment', valid: active && !grant.excludesBasis.includes(decision.key.basis),
      explanation: active
        ? `签发者是委托受托方 ${grant.agent.name}，委托范围覆盖该键且在 ${decisionDate} 有效${grant.withdrawal ? '（委托已撤回）' : ''}。`
        : `受托委托在 ${decisionDate} 不在有效区间或已被撤回，不能据此作出覆盖该口径的决定。`,
      evidence: grant.evidence
    });
  }
  if (!bases.some(b => b.valid)) {
    bases.push({
      type: 'text-only', valid: false,
      explanation: '原文虽有裁定/决定措辞，但未找到联合签发、有效受托或裁定授权依据；按待参考材料处理，不能直接覆盖争议候选。',
      evidence: decision.evidence
    });
  }
  return {valid: bases.some(b => b.valid), bases};
}

function matchClaimCandidates(desk: DisputeDesk, dispute: Dispute, claims: DecisionClaim['targets']): string[] {
  const out: string[] = [];
  for (const claim of claims) {
    for (const id of dispute.candidateIds) {
      const c = desk.candidates.find(x => x.id === id)!;
      if (c.amountCents !== claim.cents || c.basis !== claim.basis) continue;
      if (claim.org?.orgId) {
        if (authorityOrgId(desk, c.authority) === claim.org.orgId || c.authority.includes(claim.org.name)) {
          if (!out.includes(id)) out.push(id);
        }
      } else if (!out.includes(id)) {
        out.push(id);
      }
    }
  }
  return out;
}

export interface StateView {
  date: string;
  disputeId: string;
  key: ReturnType<typeof keyView>;
  status: DisputeStatus;
  statusReasons: string[];
  candidates: ReturnType<typeof candidateView>[];
  decisions: Array<{
    material: string; kind: string; issuedAt: string; effectiveAt: string | null;
    issuedVisible: boolean; inForce: boolean; authority: {valid: boolean; bases: AuthorityBasisView[]};
    selectedCandidateIds: string[]; retainedCandidateIds: string[];
    targets: DecisionClaim['targets']; retainedClaims: DecisionClaim['retained'];
    evidence: SourceRef[];
  }>;
  grants: Array<{
    id: string; material: string; agent: string; principal: string; areas: string[];
    calibers: string[]; from: string; until: string | null; excludesBasis: string[];
    active: boolean; state: 'future' | 'active' | 'expired' | 'withdrawn';
    withdrawalDate: string | null; evidence: SourceRef[];
  }>;
  joint: Array<{material: string; phrase: string; signers: string[]; hasDecision: boolean; evidence: SourceRef[]}>;
  confirmations: DisputeDesk['confirmations'];
  latestConfirmation: DisputeDesk['confirmations'][number] | null;
  objections: DisputeDesk['objections'];
  latestObjection: DisputeDesk['objections'][number] | null;
  rechecks: RecheckRequest[];
  referenceOnly: Array<{
    material: string; kind: string; reason: string; description: string;
    authority: string; evidence: SourceRef[]; amounts?: Array<{cents: number; basis: string | null; text: string}>;
    issuedAt?: string; effectiveAt?: string | null;
  }>;
  selectedCandidateIds: string[];
  resolvedCandidateIds: string[];
  dissentCandidateIds: string[];
  unresolvedCandidateIds: string[];
  stillDisputed: boolean;
  remainingGroups: Array<{amountCents: number; amountText: string; candidateIds: string[]; reasons: string[]}>;
  awaitingConfirmation: boolean;
}

export function stateAt(desk: DisputeDesk, dispute: Dispute, date: string): StateView {
  const places = new Places(desk.packet.districts);
  const candidateById = new Map(desk.candidates.map(c => [c.id, c]));
  const visible = dispute.candidateIds.map(id => candidateById.get(id)!).filter(c => c.publishedAt <= date);
  const visibleIds = new Set(visible.map(c => c.id));
  const distinctAmounts = new Set(visible.map(c => c.amountCents));

  const decisionViews = desk.decisions.filter(d => decisionMatches(d, dispute.key)).map(d => {
    const effectiveDate = d.effectiveAt ?? d.issuedAt;
    const issuedVisible = d.issuedAt <= date;
    const inForce = issuedVisible && effectiveDate <= date;
    const authority = evaluateAuthority(desk, d);
    return {
      material: d.material, kind: d.kind, issuedAt: d.issuedAt, effectiveAt: d.effectiveAt,
      issuedVisible, inForce, authority,
      selectedCandidateIds: matchClaimCandidates(desk, dispute, d.targets),
      retainedCandidateIds: matchClaimCandidates(desk, dispute, d.retained),
      targets: d.targets, retainedClaims: d.retained, evidence: d.evidence
    };
  });
  const authoritativeInForce = decisionViews.filter(v => v.inForce && v.authority.valid);
  const selectedByDecision = new Set(authoritativeInForce.flatMap(v => v.selectedCandidateIds));
  const rulingRetained = new Set(authoritativeInForce.flatMap(v => v.retainedCandidateIds));

  const grantViews = desk.grants.filter(g => grantCoversKey(g, dispute.key, places)).map(g => {
    const active = grantActiveAt(g, date);
    const state: 'future' | 'active' | 'expired' | 'withdrawn' =
      g.withdrawal && g.withdrawal.date <= date ? 'withdrawn'
        : date < g.from ? 'future'
          : g.until && date > g.until ? 'expired' : 'active';
    return {
      id: g.id, material: g.material, agent: g.agent.name, principal: g.principal.name,
      areas: g.areas.map(a => places.label(a)), calibers: g.calibers, from: g.from, until: g.until,
      excludesBasis: g.excludesBasis, active, state, withdrawalDate: g.withdrawal?.date ?? null, evidence: g.evidence
    };
  });
  const grantBacked = new Set<string>();
  for (const g of desk.grants) {
    if (!grantCoversKey(g, dispute.key, places) || !grantActiveAt(g, date)) continue;
    for (const c of visible) {
      const orgId = authorityOrgId(desk, c.authority);
      const matchAgent = (g.agent.orgId && orgId === g.agent.orgId) ||
        (g.agent.orgId === null && c.authority.includes(g.agent.name)) ||
        c.authority.includes(g.agent.name);
      if (matchAgent) grantBacked.add(c.id);
    }
  }

  const orderedConfirmations = desk.confirmations
    .filter(c => c.dispute === dispute.id && c.date <= date)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const latestConfirmation = orderedConfirmations.at(-1) ?? null;
  const orderedObjections = desk.objections
    .filter(o => o.dispute === dispute.id && o.date <= date)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const latestObjection = orderedObjections.at(-1) ?? null;
  const rechecks = desk.rechecks.filter(r => r.dispute === dispute.id && r.at <= date);
  const openRechecks = rechecks.filter(r => r.status === 'open');

  const confirmationTargets = new Set(latestConfirmation?.targets ?? []);
  const confirmationRetain = new Set(latestConfirmation?.retainDissent ?? []);
  const resolvedIds = new Set<string>([...selectedByDecision, ...grantBacked]);
  const dissentIds = new Set<string>([...rulingRetained, ...confirmationRetain]);
  const unresolvedIds = new Set(visible.filter(c => !resolvedIds.has(c.id)).map(c => c.id));

  const candidateViews = visible.map(c => candidateView(desk, c, date, {
    selectedBy: decisionViews.filter(v => v.selectedCandidateIds.includes(c.id)).map(v => v.material),
    retainedBy: [...decisionViews.filter(v => v.retainedCandidateIds.includes(c.id)).map(v => v.material),
      ...(confirmationRetain.has(c.id) && latestConfirmation ? [latestConfirmation.ruling] : [])],
    grantBacked: grantBacked.has(c.id)
  }));

  const pendingObjection = !!latestObjection &&
    (!latestConfirmation || latestObjection.date >= latestConfirmation.date);
  const recheckBlocking = openRechecks.some(r => {
    if (r.trigger === 'objection') return true;
    if (!latestConfirmation) return true;
    const declared = new Set([...latestConfirmation.targets, ...latestConfirmation.retainDissent]);
    return r.candidateIds.some(id => !declared.has(id));
  });

  let status: DisputeStatus;
  const statusReasons: string[] = [];
  if (visible.length === 0) {
    status = 'pre-dispute';
    statusReasons.push(`截至 ${date} 尚无该争议键下公开的来件候选。`);
  } else if (distinctAmounts.size < 2) {
    status = 'single';
    statusReasons.push(`截至 ${date} 可见候选只有一种数额，不构成金额争议；无分歧口径照常提供。`);
  } else if (pendingObjection) {
    status = 'objected';
    statusReasons.push(`另一位编辑 ${latestObjection!.editor} 于 ${latestObjection!.date} 提交异议：${latestObjection!.reason}`);
  } else if (recheckBlocking) {
    status = 'recheck';
    statusReasons.push(`存在 ${openRechecks.length} 项未办结补核：` + openRechecks.map(r => r.reasons[0]).join(' '));
  } else if (latestConfirmation) {
    status = 'confirmed';
    statusReasons.push(`编辑 ${latestConfirmation.editor} 于 ${latestConfirmation.date} 完成裁定核对声明。`);
  } else if (authoritativeInForce.length) {
    status = 'ruled';
    statusReasons.push('已有生效且权限可核对的裁定/联合决定；等待编辑声明针对候选与保留意见。');
  } else if (grantBacked.size) {
    status = 'authorized';
    statusReasons.push('有效受托范围覆盖该键，受托方发布的候选有委托依据；其余竞争原句仍保留。');
  } else {
    status = 'open';
    statusReasons.push('多个同范围、同口径、同主体候选数额不同，且尚无生效裁定或有效受托覆盖。');
  }

  // 仍有争议的分组：未被解决的候选按数额聚合。
  const remainingMap = new Map<number, string[]>();
  const reasonByCandidate = new Map<string, string[]>();
  for (const id of unresolvedIds) {
    const c = candidateById.get(id)!;
    const list = remainingMap.get(c.amountCents) ?? [];
    list.push(id);
    remainingMap.set(c.amountCents, list);
    const reasons: string[] = [];
    if (dissentIds.has(id)) reasons.push('裁定/确认明确保留的不同意见');
    if (desk.decisions.some(d => decisionMatches(d, c.key) && d.kind === 'ruling' && d.issuedAt < c.discoveredAt))
      reasons.push('候选发现于相关裁定签发之后，裁定未针对它');
    if (grantBacked.has(id)) reasons.push('受托范围支持');
    if (!resolvedIds.has(id) && !reasons.length) reasons.push('无生效裁定或有效受托覆盖');
    reasonByCandidate.set(id, reasons);
  }
  const remainingGroups = [...remainingMap.entries()].sort((a, b) => a[0] - b[0]).map(([cents, ids]) => ({
    amountCents: cents,
    amountText: `${(cents / 100).toFixed(2)}元/${dispute.key.basis === 'monthly' ? '月' : '小时'}`,
    candidateIds: ids.sort(),
    reasons: [...new Set(ids.flatMap(id => reasonByCandidate.get(id) ?? []))]
  }));
  const stillDisputed = remainingGroups.length >= 2;

  const referenceOnly: StateView['referenceOnly'] = [];
  for (const instrument of desk.instruments) {
    const material = desk.packet.materials.find(m => m.id === instrument.materialId)!;
    for (const ref of instrument.references) {
      if (ref.key && keyMatches(ref.key, dispute.key)) {
        referenceOnly.push({
          material: instrument.materialId, kind: instrument.kind, reason: ref.reason,
          description: ref.description, authority: material.authority, evidence: ref.evidence,
          amounts: ref.amounts.map(a => ({cents: a.cents, basis: a.basis, text: a.span.text}))
        });
      }
    }
    for (const d of instrument.decisions) {
      if (!decisionMatches(d, dispute.key)) continue;
      const effectiveDate = d.effectiveAt ?? d.issuedAt;
      if (effectiveDate > date || d.issuedAt > date) {
        referenceOnly.push({
          material: instrument.materialId, kind: d.kind,
          reason: effectiveDate > date ? 'future-effective' : 'not-issued-yet',
          description: effectiveDate > date
            ? `该决定 ${d.issuedAt} 签发、${effectiveDate} 才生效；按案例日 ${date} 回查时尚未生效，只保留出处供参考。`
            : `该决定在 ${date} 尚未签发，不能用于当日状态。`,
          authority: material.authority, evidence: d.evidence,
          issuedAt: d.issuedAt, effectiveAt: d.effectiveAt
        });
      }
    }
    if (instrument.joint && instrument.decisions.length === 0 && instrumentMatchesDispute(desk, instrument, dispute)) {
      referenceOnly.push({
        material: instrument.materialId, kind: 'joint-release', reason: 'joint-transmission',
        description: `原文可核对到联合签发表述（${instrument.joint.signers.map(s => s.name).join('、')}），但该说明未作出数额裁定，作为联合受理/签发依据保留。`,
        authority: material.authority, evidence: instrument.joint.evidence
      });
    }
  }

  const joint = desk.instruments.filter(i => i.joint && instrumentMatchesDispute(desk, i, dispute)).map(i => {
    const material = desk.packet.materials.find(m => m.id === i.materialId)!;
    return {
      material: i.materialId, phrase: i.joint!.phrase.text,
      signers: i.joint!.signers.map(s => s.name),
      hasDecision: i.decisions.length > 0,
      evidence: i.joint!.evidence,
      authority: material.authority
    };
  });

  return {
    date, disputeId: dispute.id, key: keyView(desk, dispute.key), status, statusReasons,
    candidates: candidateViews.sort((a, b) => a.amountCents - b.amountCents || a.id.localeCompare(b.id)),
    decisions: decisionViews, grants: grantViews, joint,
    confirmations: orderedConfirmations, latestConfirmation, objections: orderedObjections, latestObjection,
    rechecks, referenceOnly,
    selectedCandidateIds: [...selectedByDecision], resolvedCandidateIds: [...resolvedIds],
    dissentCandidateIds: [...dissentIds], unresolvedCandidateIds: [...unresolvedIds],
    stillDisputed, remainingGroups,
    awaitingConfirmation: authoritativeInForce.length > 0 && !latestConfirmation && !pendingObjection
  };
}

/* ---------------- 查询解析 ---------------- */

export type DisputeRef = string | KeyQuery;

export function readDisputeRef(raw: unknown): DisputeRef | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') return raw;
  const q = props(raw, ['area', 'basis'], ['mode', 'group']);
  return {
    area: key(q.area, '地区编号'),
    basis: readEnum(q.basis, ['monthly', 'hourly'] as const, '计量口径'),
    mode: q.mode === undefined ? 'all' : readEnum(q.mode, ['full-time', 'part-time', 'all'] as const, '用工形式'),
    group: q.group === undefined ? 'general' : readEnum(q.group, ['general', 'probation', 'dispatch-idle', 'older', 'platform'] as const, '劳动者类型')
  };
}

export function resolveDispute(desk: DisputeDesk, ref: DisputeRef): Dispute {
  if (typeof ref === 'string') {
    const found = desk.disputes.find(d => d.id === ref);
    need(found, 'dispute-missing', '找不到争议处置项：' + ref);
    return found;
  }
  const queryKey: DisputeKey = {area: ref.area, basis: ref.basis, mode: ref.mode ?? 'all', group: ref.group ?? 'general', omit: []};
  const matches = desk.disputes.filter(d => keyMatches(d.key, queryKey));
  need(matches.length === 1, 'dispute-ambiguous',
    `查询键 ${keyString(queryKey)} 对应 ${matches.length} 个争议，请改用争议编号`);
  return matches[0];
}

function resolveMany(desk: DisputeDesk, ref: DisputeRef | null): Dispute[] {
  if (!ref) return [...desk.disputes].sort((a, b) => keyString(a.key).localeCompare(keyString(b.key)));
  if (typeof ref === 'string') return [resolveDispute(desk, ref)];
  const queryKey: DisputeKey = {area: ref.area, basis: ref.basis, mode: ref.mode ?? 'all', group: ref.group ?? 'general', omit: []};
  return desk.disputes.filter(d => keyMatches(d.key, queryKey));
}

export function disputeShow(desk: DisputeDesk, raw: unknown) {
  const q = props(raw, [], ['dispute', 'key', 'date']);
  const ref = readDisputeRef(q.dispute) ?? readDisputeRef(q.key);
  need(ref !== null, 'show-query', '必须给出争议编号或争议键');
  const dispute = resolveDispute(desk, ref);
  const date = q.date === undefined ? desk.intakeDate : parseDate(q.date);
  return {
    schema: 1 as const, edition: desk.packet.edition, fingerprint: desk.fingerprint,
    intakeDate: desk.intakeDate, date, dispute: stateAt(desk, dispute, date)
  };
}

export function disputeQueue(desk: DisputeDesk) {
  const date = desk.intakeDate;
  const states = desk.disputes.map(d => stateAt(desk, d, date));
  // 未形成争议的键：只有一种数额（含同额多来源），口径照常提供。
  const groups = new Map<string, Candidate[]>();
  for (const c of desk.candidates) {
    const ks = keyString(c.key);
    const rows = groups.get(ks) ?? [];
    rows.push(c);
    groups.set(ks, rows);
  }
  const disputedKeys = new Set(desk.disputes.map(d => keyString(d.key)));
  const settled = [...groups.entries()].filter(([ks]) => !disputedKeys.has(ks)).map(([ks, rows]) => {
    const key = rows[0].key;
    const cents = new Set(rows.map(r => r.amountCents));
    const places = new Places(desk.packet.districts);
    return {
      key: keyView(desk, key),
      distinctAmounts: [...cents],
      amountCents: rows[0].amountCents,
      amountText: `${(rows[0].amountCents / 100).toFixed(2)}元/${key.basis === 'monthly' ? '月' : '小时'}`,
      contested: cents.size > 1,
      candidates: rows.map(c => ({
        id: c.id, material: c.material, authority: c.authority,
        amountText: `${(c.amountCents / 100).toFixed(2)}元/${c.basis === 'monthly' ? '月' : '小时'}`,
        sentenceText: c.sentence.span.text, line: lineAt(desk.packet.materials.find(m => m.id === c.material)!.text, c.sentence.span.start),
        review: desk.snapshot.review.find(r => r.fact === c.id) ?? null
      }))
    };
  }).sort((a, b) => keyString(a.key).localeCompare(keyString(b.key)));

  const referenceMaterials = desk.instruments.filter(i => i.kind !== 'notice').map(i => {
    const material = desk.packet.materials.find(m => m.id === i.materialId)!;
    const matched = desk.disputes.filter(d => instrumentMatchesDispute(desk, i, d)).map(d => d.id);
    let classification: string = i.kind;
    let summary = '';
    if (i.kind === 'authorization') {
      const g = i.grants[0];
      classification = 'entrustment';
      summary = g ? `${g.agent.name} 受托范围：${g.areas.join('、')}；${g.from}~${g.until ?? '持续'}；口径 ${g.calibers.join('/')}${g.excludesBasis.length ? '；排除 ' + g.excludesBasis.join('/') : ''}${g.withdrawal ? '；已撤回' : ''}` : '';
    } else if (i.kind === 'withdrawal') {
      classification = 'withdrawal';
      summary = i.withdrawals[0] ? `自 ${i.withdrawals[0].date} 撤回对 ${i.withdrawals[0].targetAgent.name} 的委托` : '';
    } else if (i.kind === 'ruling') {
      const d = i.decisions[0];
      classification = d && d.effectiveAt && d.effectiveAt > date ? 'ruling-pending-effective' : 'ruling';
      summary = d ? `${d.issuedAt} 签发${d.effectiveAt ? '，' + d.effectiveAt + ' 生效' : ''}；针对 ${d.targets.map(t => `${(t.cents / 100).toFixed(2)}`).join('/')}` : '';
    } else if (i.kind === 'joint-release') {
      classification = i.joint ? 'joint-signing' : 'joint-release';
      summary = i.joint ? `联合签署：${i.joint.signers.map(s => s.name).join('、')}；含裁定性决定 ${i.decisions.length} 项` : '';
    } else if (i.kind === 'relay') {
      classification = 'relay-no-ruling';
      summary = i.references[0]?.description ?? '转引材料';
    } else if (i.kind === 'statement') {
      classification = 'outside-authority';
      summary = i.references[0]?.description ?? '权限外说明';
    }
    return {
      material: i.materialId, kind: i.kind, classification, authority: material.authority,
      published: material.published, received: material.received, effective: material.effective,
      summary, matchedDisputes: matched, evidenceCount: i.refs.length,
      duplicateOf: desk.materials.find(r => r.id === i.materialId)?.duplicateOf ?? null
    };
  });

  const byStatus: Record<DisputeStatus, number> = {
    'pre-dispute': 0, single: 0, open: 0, authorized: 0, ruled: 0, confirmed: 0, objected: 0, recheck: 0
  };
  for (const s of states) byStatus[s.status]++;
  return {
    schema: 1 as const, edition: desk.packet.edition, fingerprint: desk.fingerprint,
    intakeDate: desk.intakeDate, asOf: date,
    counts: {
      materials: desk.packet.materials.length,
      acceptedMaterials: desk.materials.filter(m => !m.duplicateOf).length,
      duplicateMaterials: desk.materials.filter(m => m.duplicateOf).length,
      candidates: desk.candidates.length,
      disputes: desk.disputes.length,
      byStatus,
      openRechecks: desk.rechecks.filter(r => r.status === 'open').length,
      confirmations: desk.confirmations.length,
      objections: desk.objections.length,
      returns: desk.returns.length
    },
    disputes: states.map(s => ({
      id: s.disputeId, key: s.key, status: s.status, statusReasons: s.statusReasons,
      candidateCount: s.candidates.length,
      amounts: [...new Set(s.candidates.map(c => c.amountCents))].sort((a, b) => a - b)
        .map(cents => `${(cents / 100).toFixed(2)}`),
      selectedCandidateIds: s.selectedCandidateIds,
      unresolvedCandidateIds: s.unresolvedCandidateIds,
      stillDisputed: s.stillDisputed, remainingGroups: s.remainingGroups,
      awaitingConfirmation: s.awaitingConfirmation,
      latestConfirmation: s.latestConfirmation,
      latestObjection: s.latestObjection,
      openRechecks: s.rechecks.filter(r => r.status === 'open'),
      decisions: s.decisions.map(d => ({material: d.material, inForce: d.inForce, authorityValid: d.authority.valid, effectiveAt: d.effectiveAt})),
      grants: s.grants.map(g => ({id: g.id, active: g.active, state: g.state}))
    })),
    settled,
    referenceMaterials,
    rechecks: desk.rechecks,
    duplicates: desk.materials.filter(m => m.duplicateOf).map(m => ({id: m.id, duplicateOf: m.duplicateOf, kind: m.kind})),
    events: desk.events.slice(-30)
  };
}

export interface HistoryQuery {
  dispute?: DisputeRef | null;
  date?: string;
  from?: string;
  through?: string;
}

export function readHistoryQuery(raw: unknown): HistoryQuery {
  const q = props(raw, [], ['dispute', 'key', 'date', 'from', 'through']);
  return {
    dispute: q.dispute !== undefined ? readDisputeRef(q.dispute)
      : q.key !== undefined ? readDisputeRef(q.key) : null,
    date: q.date === undefined ? undefined : parseDate(q.date),
    from: q.from === undefined ? undefined : parseDate(q.from),
    through: q.through === undefined ? undefined : parseDate(q.through)
  };
}

export function disputeHistory(desk: DisputeDesk, raw: unknown) {
  const q = readHistoryQuery(raw);
  const disputes = resolveMany(desk, q.dispute ?? null);
  if (q.date) {
    return {
      schema: 1 as const, mode: 'at' as const, date: q.date, intakeDate: desk.intakeDate,
      disputes: disputes.map(d => stateAt(desk, d, q.date!))
    };
  }
  need(q.from && q.through, 'history-range', '日期回查需要给出 date，或同时给出 from 与 through');
  need(q.from <= q.through, 'history-range', '回查区间结束早于起点');
  const selectedIds = new Set(disputes.map(d => d.id));
  const points = new Set<string>([q.from, q.through]);
  for (const c of desk.candidates) {
    if (!disputes.some(d => d.candidateIds.includes(c.id))) continue;
    points.add(c.publishedAt);
    if (c.effectiveAt) points.add(c.effectiveAt);
  }
  for (const g of desk.grants) {
    if (!disputes.some(d => grantCoversKey(g, d.key, new Places(desk.packet.districts)))) continue;
    points.add(g.from);
    if (g.until) points.add(addDays(g.until, 1));
    if (g.withdrawal) points.add(g.withdrawal.date);
  }
  for (const d of desk.decisions) {
    if (!disputes.some(dsp => decisionMatches(d, dsp.key))) continue;
    points.add(d.issuedAt);
    if (d.effectiveAt) points.add(d.effectiveAt);
  }
  for (const c of desk.confirmations) if (selectedIds.has(c.dispute)) points.add(c.date);
  for (const o of desk.objections) if (selectedIds.has(o.dispute)) points.add(o.date);
  for (const r of desk.rechecks) if (selectedIds.has(r.dispute)) points.add(r.at);
  const dates = [...points].filter(d => d >= q.from! && d <= q.through!).sort(lex);
  const perDispute = disputes.map(d => {
    const periods: Array<{from: string; through: string; status: DisputeStatus; stateHash: string;
      selectedCandidateIds: string[]; unresolvedCandidateIds: string[]; stillDisputed: boolean;
      inForceRulings: string[]; activeGrants: string[]}> = [];
    for (const [i, date] of dates.entries()) {
      const state = stateAt(desk, d, date);
      const stateHash = hash({
        status: state.status, selected: state.resolvedCandidateIds, unresolved: state.unresolvedCandidateIds,
        rulings: state.decisions.filter(x => x.inForce && x.authority.valid).map(x => x.material),
        grants: state.grants.filter(g => g.active).map(g => g.id),
        confirmation: state.latestConfirmation?.id ?? null, objection: state.latestObjection?.id ?? null
      });
      const through = i + 1 < dates.length ? addDays(dates[i + 1], -1) : q.through!;
      const last = periods.at(-1);
      if (last && last.stateHash === stateHash) {
        last.through = through;
      } else {
        periods.push({
          from: date, through, status: state.status, stateHash,
          selectedCandidateIds: state.resolvedCandidateIds, unresolvedCandidateIds: state.unresolvedCandidateIds,
          stillDisputed: state.stillDisputed,
          inForceRulings: state.decisions.filter(x => x.inForce && x.authority.valid).map(x => x.material),
          activeGrants: state.grants.filter(g => g.active).map(g => g.id)
        });
      }
    }
    return {id: d.id, key: keyView(desk, d.key), periods};
  });
  return {schema: 1 as const, mode: 'range' as const, from: q.from, through: q.through, events: dates, disputes: perDispute};
}
