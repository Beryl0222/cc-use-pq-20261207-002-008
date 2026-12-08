import type {ReviewItem} from '../model.js';
import {InputError, array, hash, key, need, parseDate, props, readEnum, string, unique} from '../core/value.js';
import {factFingerprint, appendReviews} from '../review/snapshot.js';
import {authorityOrgId} from './desk.js';
import {resolveDispute, readDisputeRef, type DisputeRef} from './report.js';
import {decisionMatches} from './key.js';
import type {
  Confirmation, DisputeDesk, DisputeManifest, DisputeManifestEntry, Objection,
  RecheckRequest, ReviewReturnRecord, ReturnDecision
} from './types.js';

/* ---------------- 交接单 ---------------- */

interface ManifestSelection {
  batch: string;
  issuedAt: string;
  disputeIds: string[];
  materialIds: string[];
  maximum: number;
}

function manifestSelection(desk: DisputeDesk, raw: unknown): ManifestSelection {
  const v = props(raw, ['batch'], ['issuedAt', 'disputeIds', 'materialIds', 'maximum']);
  const batch = key(v.batch, '交接批次');
  const issuedAt = v.issuedAt === undefined ? desk.intakeDate : parseDate(v.issuedAt);
  const disputeIds = unique(array(v.disputeIds ?? [], 0, 100, x => key(x, '争议编号')), x => x);
  for (const id of disputeIds) need(desk.disputes.some(d => d.id === id), 'manifest-dispute', '交接筛选含有不存在的争议：' + id);
  const materialIds = unique(array(v.materialIds ?? [], 0, 100, x => key(x, '来件编号')), x => x);
  for (const id of materialIds) need(desk.packet.materials.some(m => m.id === id), 'manifest-material', '交接筛选含有不存在的来件：' + id);
  const maximum = v.maximum ?? 200;
  need(typeof maximum === 'number' && Number.isSafeInteger(maximum) && maximum >= 1 && maximum <= 2000,
    'manifest-maximum', '交接数量应为 1 至 2000');
  return {batch, issuedAt, disputeIds, materialIds, maximum};
}

function entryFor(desk: DisputeDesk, candidateId: string, disputeId: string): DisputeManifestEntry {
  const candidate = desk.candidates.find(c => c.id === candidateId)!;
  const fact = desk.snapshot.facts.find(f => f.id === candidateId)!;
  const scope = candidate.key;
  return {
    id: candidate.id,
    fingerprint: factFingerprint(desk.snapshot, fact),
    dispute: disputeId,
    key: scope,
    document: candidate.material,
    version: candidate.fact.version,
    authority: candidate.authority,
    basis: candidate.basis,
    cents: candidate.amountCents,
    summary: `${candidate.basis === 'monthly' ? '月' : '小时'} ${(candidate.amountCents / 100).toFixed(2)} · ${scope.area}/${scope.mode}/${scope.group} · ${candidate.effectiveAt ?? '持续'}`,
    area: scope.area,
    discoveredAt: candidate.discoveredAt,
    source: candidate.fact.references
  };
}

export function disputeManifest(desk: DisputeDesk, raw: unknown): DisputeManifest {
  const filter = manifestSelection(desk, raw);
  const reviewed = new Set(desk.snapshot.review.map(r => r.fact));
  const disputeOf = new Map<string, string>();
  for (const d of desk.disputes) for (const id of d.candidateIds) disputeOf.set(id, d.id);
  const chosenDisputes = new Set(filter.disputeIds);
  const chosenMaterials = new Set(filter.materialIds);
  const rows = desk.candidates.filter(c => {
    if (reviewed.has(c.id)) return false;
    if (chosenDisputes.size) return chosenDisputes.has(disputeOf.get(c.id) ?? '');
    if (chosenMaterials.size) return chosenMaterials.has(c.material);
    return true;
  }).sort((a, b) => (disputeOf.get(a.id) ?? '').localeCompare(disputeOf.get(b.id) ?? '') ||
    a.material.localeCompare(b.material) || a.id.localeCompare(b.id)).slice(0, filter.maximum);
  const entries = rows.map(c => entryFor(desk, c.id, disputeOf.get(c.id) ?? (desk.disputes.find(d => d.candidateIds.includes(c.id))?.id ?? 'settled')));
  const body = {schema: 1 as const, desk: desk.fingerprint, corpus: desk.snapshot.fingerprint,
    batch: filter.batch, issuedAt: filter.issuedAt, entries};
  return {...body, digest: hash(body)};
}

function readSheet(desk: DisputeDesk, raw: unknown): DisputeManifest {
  const v = props(raw, ['schema', 'desk', 'corpus', 'batch', 'issuedAt', 'entries', 'digest']);
  need(v.schema === 1, 'manifest-schema', '交接单版本不受支持');
  need(v.desk === desk.fingerprint && v.corpus === desk.snapshot.fingerprint,
    'manifest-stale', '交接单不适用当前核对台（材料或证据已经变化）');
  const batch = key(v.batch, '核对批次');
  const issuedAt = parseDate(v.issuedAt);
  const entries = unique(array(v.entries, 0, 2000, row => {
    const e = props(row, ['id', 'fingerprint', 'dispute', 'key', 'document', 'version', 'authority',
      'basis', 'cents', 'summary', 'area', 'discoveredAt', 'source']);
    const id = key(e.id, '候选编号');
    const candidate = desk.candidates.find(c => c.id === id);
    need(candidate, 'manifest-candidate', '交接项无法与当前候选对应：' + id);
    const expected = entryFor(desk, id, key(e.dispute, '争议编号'));
    need(hash(row) === hash(expected), 'manifest-entry', '交接项内容或证据已经变化：' + id);
    return expected;
  }), e => e.id);
  const body = {schema: 1 as const, desk: desk.fingerprint, corpus: desk.snapshot.fingerprint, batch, issuedAt, entries};
  need(v.digest === hash(body), 'manifest-digest', '交接单摘要不一致');
  return {...body, digest: v.digest as string};
}

/* ---------------- 回单接收（含迟来回单规则） ---------------- */

export interface ReceiveResult {
  desk: DisputeDesk;
  receipt: {
    batch: string; manifest: string; received: number; applied: number;
    remaining: string[]; replayed: boolean;
  };
}

export function receiveDispute(desk: DisputeDesk, sheetRaw: unknown, returnRaw: unknown): ReceiveResult {
  const sheet = readSheet(desk, sheetRaw);
  const v = props(returnRaw, ['batch', 'manifest', 'decisions'], ['receivedAt']);
  need(v.batch === sheet.batch && v.manifest === sheet.digest, 'handoff-binding', '核对回单和交接单不匹配');
  const receivedAt = v.receivedAt === undefined ? desk.intakeDate : parseDate(v.receivedAt);
  const entries = new Map(sheet.entries.map(e => [e.id, e]));
  const decisions = unique(array(v.decisions, 0, sheet.entries.length, row => {
    const d = props(row, ['candidate', 'decision', 'reviewer', 'reason']);
    const candidate = key(d.candidate, '核对候选');
    const target = entries.get(candidate);
    need(target, 'handoff-target', '回单包含交接范围之外的候选：' + candidate);
    return {
      candidate,
      decision: readEnum(d.decision, ['approve', 'reject'], '核对结论'),
      reviewer: string(d.reviewer, '核对人', 80).trim(),
      reason: string(d.reason, '核对说明', 1200).trim(),
      fingerprint: target.fingerprint
    } satisfies ReturnDecision;
  }), d => d.candidate);

  // 迟来的回单不得覆盖裁定签发之后才发现的候选；旧批次交接单尤其不能追溯新候选。
  const disputeOfCandidate = new Map<string, string>();
  for (const d of desk.disputes) for (const id of d.candidateIds) disputeOfCandidate.set(id, d.id);
  for (const d of decisions) {
    const candidate = desk.candidates.find(c => c.id === d.candidate)!;
    const disputeId = disputeOfCandidate.get(d.candidate);
    if (!disputeId) continue;
    const ruling = desk.decisions
      .filter(dc => dc.kind === 'ruling' && dc.material &&
        desk.disputes.find(dsp => dsp.id === disputeId) &&
        decisionMatches(dc, desk.disputes.find(dsp => dsp.id === disputeId)!.key))
      .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt))[0];
    if (ruling && candidate.discoveredAt > ruling.issuedAt && sheet.issuedAt < ruling.issuedAt) {
      throw new InputError('receipt-late-candidate',
        `迟来的回单不能覆盖裁定 ${ruling.material}（${ruling.issuedAt} 签发）之后才发现的候选 ${candidate.id}（${candidate.discoveredAt} 收到）；该候选须另立补核，复核只重新办理受影响争议。`);
    }
  }

  const reviewItems: ReviewItem[] = decisions.map(d => ({
    decision: d.decision, fact: d.candidate, fingerprint: d.fingerprint,
    reviewer: d.reviewer, reason: d.reason
  }));
  const snapshot = appendReviews(desk.snapshot, reviewItems);
  const record: ReviewReturnRecord = {
    batch: sheet.batch, manifest: sheet.digest, receivedAt, decisions,
    hash: hash({batch: sheet.batch, manifest: sheet.digest, receivedAt, decisions})
  };
  const replayed = desk.returns.some(r => r.hash === record.hash);
  const nextDesk: DisputeDesk = {
    ...desk,
    snapshot,
    returns: replayed ? desk.returns : [...desk.returns, record],
    events: [...desk.events, {
      at: receivedAt, type: 'dispute-receive',
      message: `接收回单批次 ${sheet.batch}：决定 ${decisions.length} 项，应用核对 ${snapshot.review.length - desk.snapshot.review.length} 项${replayed ? '（相同回单重放）' : ''}。`,
      refs: decisions.map(d => d.candidate)
    }]
  };
  const decided = new Set(decisions.map(d => d.candidate));
  return {
    desk: nextDesk,
    receipt: {
      batch: sheet.batch, manifest: sheet.digest, received: decisions.length,
      applied: snapshot.review.length - desk.snapshot.review.length,
      remaining: sheet.entries.filter(e => !decided.has(e.id)).map(e => e.id),
      replayed
    }
  };
}

/* ---------------- 编辑核对声明与异议 ---------------- */

function latestDecisionFor(desk: DisputeDesk, disputeId: string, rulingRef?: string): string {
  const dispute = desk.disputes.find(d => d.id === disputeId)!;
  const matched = desk.decisions.filter(d => decisionMatches(d, dispute.key));
  if (rulingRef) {
    const found = matched.find(d => d.material === rulingRef || d.id === rulingRef);
    need(found, 'ruling-missing', '指定的裁定/决定不属于该争议：' + rulingRef);
    return found.material;
  }
  const rulings = matched.filter(d => d.kind === 'ruling').sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  const pool = rulings.length ? rulings : matched.sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  need(pool.length > 0, 'ruling-missing', '该争议尚无可核对的裁定或联合签发决定，不能作裁定针对声明');
  return pool[0].material;
}

function claimMatchesCandidate(desk: DisputeDesk, disputeId: string, candidateId: string,
  claim: {cents: number; basis: string; org: {orgId: string | null; name: string} | null}): boolean {
  const candidate = desk.candidates.find(c => c.id === candidateId);
  const dispute = desk.disputes.find(d => d.id === disputeId);
  if (!candidate || !dispute || !dispute.candidateIds.includes(candidateId)) return false;
  if (candidate.amountCents !== claim.cents || candidate.basis !== claim.basis) return false;
  if (!claim.org?.orgId) return true;
  return authorityOrgId(desk, candidate.authority) === claim.org.orgId || candidate.authority.includes(claim.org.name);
}

export interface ConfirmResult {
  desk: DisputeDesk;
  receipt: {confirmation: string; dispute: string; ruling: string; replayed: boolean; resolvedRechecks: string[]};
}

export function confirmRuling(desk: DisputeDesk, raw: unknown): ConfirmResult {
  const v = props(raw, ['dispute', 'editor', 'date', 'targets', 'reason'], ['ruling', 'retainDissent']);
  const ref = readDisputeRef(v.dispute);
  need(ref !== null, 'confirm-query', '必须给出争议编号或争议键');
  const dispute = resolveDispute(desk, ref);
  const editor = string(v.editor, '核对编辑', 80).trim();
  const date = parseDate(v.date);
  const reason = string(v.reason, '核对说明', 1200).trim();
  const targets = unique(array(v.targets, 1, 50, x => key(x, '针对候选')), x => x);
  const retainDissent = unique(
    v.retainDissent === undefined ? dispute.candidateIds.filter(id => !targets.includes(id))
      : array(v.retainDissent, 0, 50, x => key(x, '保留意见候选')), x => x);
  for (const id of [...targets, ...retainDissent]) need(dispute.candidateIds.includes(id), 'confirm-candidate', '声明包含不属于该争议的候选：' + id);
  need(!targets.some(t => retainDissent.includes(t)), 'confirm-overlap', '同一候选不能同时声明为裁定针对对象和保留意见');
  const rulingMaterial = latestDecisionFor(desk, dispute.id, v.ruling === undefined ? undefined : String(v.ruling));
  const decision = desk.decisions.find(d => d.material === rulingMaterial &&
    decisionMatches(d, dispute.key))!;
  // 声明必须落在裁定原文可核对的针对候选上：数额、口径与主体对得上。
  for (const candidateId of targets) {
    const grounded = decision.targets.some(t => claimMatchesCandidate(desk, dispute.id, candidateId, t));
    need(grounded, 'ruling-target',
      `候选 ${candidateId} 与裁定 ${rulingMaterial} 原文列明的针对候选（数额/口径/主体）对不上，不能声明为该裁定所针对的候选`);
  }
  const payload = {dispute: dispute.id, ruling: rulingMaterial, editor, date, targets, retainDissent, reason};
  const hashValue = hash(payload);
  const existing = desk.confirmations.find(c => c.hash === hashValue);
  if (existing) {
    return {desk, receipt: {confirmation: existing.id, dispute: dispute.id, ruling: rulingMaterial, replayed: true, resolvedRechecks: []}};
  }
  const confirmation: Confirmation = {
    id: 'CF-' + hashValue.slice(0, 12), ...payload, hash: hashValue
  };
  // 声明覆盖了补核所涉候选时，办结对应补核；异议类补核在新声明日期不早于异议日时办结。
  const declared = new Set([...targets, ...retainDissent]);
  const resolvedRechecks: string[] = [];
  const rechecks = desk.rechecks.map(r => {
    if (r.dispute !== dispute.id || r.status !== 'open') return r;
    const covered = r.candidateIds.length === 0
      ? (r.trigger !== 'objection' || date >= r.at)
      : r.candidateIds.every(id => declared.has(id));
    if (covered) {
      resolvedRechecks.push(r.id);
      return {...r, status: 'resolved' as const, resolvedBy: confirmation.id, resolvedAt: date};
    }
    return r;
  });
  const nextDesk: DisputeDesk = {
    ...desk,
    confirmations: [...desk.confirmations, confirmation],
    rechecks,
    events: [...desk.events, {
      at: date, type: 'confirmation',
      message: `编辑 ${editor} 对 ${rulingMaterial} 完成核对：针对候选 ${targets.join('、')}；保留不同意见 ${retainDissent.join('、') || '无'}；办结补核 ${resolvedRechecks.length} 项。`,
      refs: [confirmation.id, rulingMaterial, ...targets, ...retainDissent]
    }]
  };
  return {desk: nextDesk, receipt: {confirmation: confirmation.id, dispute: dispute.id, ruling: rulingMaterial, replayed: false, resolvedRechecks}};
}

export interface ObjectionResult {
  desk: DisputeDesk;
  receipt: {objection: string; dispute: string; recheck: string; replayed: boolean};
}

export function fileObjection(desk: DisputeDesk, raw: unknown): ObjectionResult {
  const v = props(raw, ['dispute', 'editor', 'date', 'reason'], ['confirmation', 'ruling', 'candidate']);
  const ref = readDisputeRef(v.dispute);
  need(ref !== null, 'objection-query', '必须给出争议编号或争议键');
  const dispute = resolveDispute(desk, ref);
  const editor = string(v.editor, '异议编辑', 80).trim();
  const date = parseDate(v.date);
  const reason = string(v.reason, '异议理由', 1200).trim();
  const candidate = v.candidate === undefined || v.candidate === null ? null : key(v.candidate, '候选编号');
  if (candidate) need(dispute.candidateIds.includes(candidate), 'objection-candidate', '异议候选不属于该争议：' + candidate);
  const confirmation = v.confirmation === undefined || v.confirmation === null
    ? [...desk.confirmations].filter(c => c.dispute === dispute.id).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)).at(-1) ?? null
    : desk.confirmations.find(c => c.id === key(v.confirmation, '确认编号') && c.dispute === dispute.id) ?? null;
  need(confirmation || v.ruling !== undefined, 'objection-target', '异议须指向一份编辑确认；请先完成确认或指定 ruling');
  if (confirmation) {
    need(confirmation.editor !== editor, 'objection-editor', '异议须由另一位编辑提交，不能由原核对编辑自己提出');
  }
  const rulingMaterial = confirmation?.ruling ?? latestDecisionFor(desk, dispute.id, v.ruling === undefined ? undefined : String(v.ruling));
  const payload = {dispute: dispute.id, confirmation: confirmation?.id ?? null, ruling: rulingMaterial, editor, date, candidate, reason};
  const hashValue = hash(payload);
  const recheckSeed = {
    dispute: dispute.id, trigger: 'objection' as const, at: date,
    reasons: [`另一位编辑 ${editor} 在确认 ${confirmation?.id ?? rulingMaterial} 中提交异议：${reason}`],
    candidateIds: candidate ? [candidate] : [], materialIds: [rulingMaterial]
  };
  const recheckId = 'RC-' + hash(recheckSeed).slice(0, 12);
  const existingObjection = desk.objections.find(o => o.hash === hashValue);
  if (existingObjection) {
    return {
      desk,
      receipt: {objection: existingObjection.id, dispute: dispute.id,
        recheck: desk.rechecks.find(r => r.id === recheckId)?.id ?? recheckId, replayed: true}
    };
  }
  const objection: Objection = {id: 'OB-' + hashValue.slice(0, 12), ...payload, hash: hashValue};
  const recheck: RecheckRequest = {
    ...recheckSeed, id: recheckId, status: 'open',
    resolvedBy: null, resolvedAt: null, hash: hash({...recheckSeed, id: recheckId})
  };
  const nextDesk: DisputeDesk = {
    ...desk,
    objections: [...desk.objections, objection],
    rechecks: [...desk.rechecks, recheck],
    events: [...desk.events, {
      at: date, type: 'objection',
      message: `编辑 ${editor} 对争议 ${dispute.id} 的确认提交异议，已立补核 ${recheck.id}，只重新办理该争议。`,
      refs: [objection.id, recheck.id, dispute.id]
    }]
  };
  return {desk: nextDesk, receipt: {objection: objection.id, dispute: dispute.id, recheck: recheck.id, replayed: false}};
}
