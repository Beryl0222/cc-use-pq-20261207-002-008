import type {Corpus, Document, District, ReviewItem, Snapshot} from '../model.js';
import {InputError, array, hash, key, need, numeric, parseDate, props, readEnum, reference, string, unique} from '../core/value.js';
import {Places} from '../core/corpus.js';
import {buildSnapshot, factFingerprint, readSnapshot} from '../review/snapshot.js';
import {extract, originalSentence} from '../extract/interpret.js';
import {buildOrgIndex, materialHash, parseInstrument, type OrgIndex} from './instruments.js';
import {decisionMatches, grantCoversKey as grantCovers, keyString} from './key.js';
import type {
  Confirmation, DecisionClaim, DeskEvent, Dispute, DisputeDesk, DisputePacket,
  GrantRecord, InstrumentFile, Material, MaterialKind, MaterialRecord, Objection,
  Org, RecheckRequest, ReviewReturnRecord, WithdrawalClaim
} from './types.js';

const MATERIAL_KINDS: MaterialKind[] = ['notice', 'joint-release', 'authorization', 'withdrawal', 'ruling', 'relay', 'statement'];

function district(raw: unknown): District {
  const d = props(raw, ['id', 'label', 'aliases', 'parent']);
  return {
    id: key(d.id, '地区编号'),
    label: string(d.label, '地区名称', 40),
    aliases: unique(array(d.aliases, 0, 20, v => string(v, '地区别名', 40)), v => v),
    parent: d.parent === null ? null : key(d.parent, '上级地区')
  };
}

function validateDistricts(districts: District[]) {
  const index = new Map(districts.map(d => [d.id, d]));
  const names = new Map<string, string>();
  for (const row of districts) {
    for (const alias of [row.label, ...row.aliases]) {
      const value = alias.normalize('NFKC');
      need(!names.has(value), 'alias', '地区名称或别名有歧义：' + alias);
      names.set(value, row.id);
    }
    if (row.parent !== null) need(index.has(row.parent), 'parent', '地区的上级不存在：' + row.id);
    const visited = new Set<string>();
    let current: District | undefined = row;
    while (current) {
      need(!visited.has(current.id), 'cycle', '地区关系存在循环：' + row.id);
      visited.add(current.id);
      current = current.parent === null ? undefined : index.get(current.parent);
    }
  }
}

function organization(raw: unknown): Org {
  const o = props(raw, ['id', 'label'], ['aliases', 'standing']);
  return {
    id: key(o.id, '机构编号'),
    label: string(o.label, '机构名称', 80),
    aliases: unique(array(o.aliases ?? [], 0, 20, v => string(v, '机构别名', 80)), v => v),
    standing: o.standing === undefined ? 'other' : readEnum(o.standing, ['authority', 'adjudicator', 'group', 'other'], '机构地位')
  };
}

export function readMaterial(raw: unknown, districts: District[]): Material {
  const m = props(raw, ['id', 'kind', 'authority', 'published', 'text'],
    ['received', 'effective', 'area', 'version']);
  const id = key(m.id, '来件编号');
  const kind = readEnum(m.kind, MATERIAL_KINDS, '来件类型');
  const published = parseDate(m.published);
  const received = m.received === undefined ? published : parseDate(m.received);
  const effective = m.effective === undefined || m.effective === null ? null : parseDate(m.effective);
  const area = m.area === undefined || m.area === null ? null : key(m.area, '来源地区');
  if (area !== null) need(districts.some(d => d.id === area), 'material-area', '来件地区未登记：' + area);
  if (kind === 'notice') need(area !== null, 'notice-area', '通知类来件必须登记适用地区：' + id);
  const version = m.version === undefined ? 1 : numeric(m.version, 1, 100000, '来件版本');
  return {
    id, kind, authority: string(m.authority, '发文署名', 120).trim(), published, received, effective,
    area, version, text: string(m.text, '原文', 200000)
  };
}

export function readPacket(raw: unknown): DisputePacket {
  const v = props(raw, ['edition', 'districts', 'materials'], ['intakeDate', 'organizations']);
  const edition = key(v.edition, '材料包版本');
  const districts = unique(array(v.districts, 1, 200, district), x => x.id);
  validateDistricts(districts);
  const organizations = v.organizations === undefined ? [] :
    unique(array(v.organizations, 0, 100, organization), x => x.id);
  const orgNames = new Map<string, string>();
  for (const org of organizations) {
    const names = [...new Set([org.label, ...org.aliases])];
    for (const name of names) {
      const norm = name.normalize('NFKC');
      need(!orgNames.has(norm), 'org-alias', '机构名称或别名有歧义：' + name);
      orgNames.set(norm, org.id);
    }
  }
  const materials = unique(array(v.materials, 1, 300, m => readMaterial(m, districts)), x => x.id);
  const intakeDate = v.intakeDate === undefined
    ? materials.map(m => m.received).sort().at(-1)!
    : parseDate(v.intakeDate);
  return {edition, intakeDate, districts, organizations, materials};
}

function readDelta(raw: unknown, districts: District[]): {materials: Material[]; intakeDate: string | null} {
  const v = props(raw, ['materials'], ['intakeDate', 'edition']);
  const materials = unique(array(v.materials, 1, 200, m => readMaterial(m, districts)), x => x.id);
  return {materials, intakeDate: v.intakeDate === undefined ? null : parseDate(v.intakeDate)};
}

function assertSpan(text: string, piece: {start: number; end: number; text: string} | null | undefined, label: string) {
  if (!piece) return;
  need(reference(text, piece), 'evidence-coords', '识别结果的原文坐标无法复核：' + label + ' “' + piece.text + '”');
}

function verifyInstrumentEvidence(packet: DisputePacket, derived: {
  instruments: InstrumentFile[];
  grants: GrantRecord[];
  withdrawals: WithdrawalClaim[];
  decisions: DecisionClaim[];
}) {
  const texts = new Map(packet.materials.map(m => [m.id, m.text]));
  for (const instrument of derived.instruments) {
    const text = texts.get(instrument.materialId)!;
    for (const ref of instrument.refs) {
      const source = packet.materials.find(m => m.id === ref.document);
      need(source && reference(source.text, ref.span), 'evidence-coords',
        '裁定/委托证据坐标无法复核：' + instrument.materialId);
    }
    for (const g of derived.grants.filter(x => x.material === instrument.materialId)) {
      assertSpan(text, g.agent.span, '受托方');
      assertSpan(text, g.principal.span, '委托方');
    }
    for (const w of derived.withdrawals.filter(x => x.material === instrument.materialId)) {
      assertSpan(text, w.targetAgent.span, '撤回受托方');
      assertSpan(text, w.targetPrincipal?.span ?? null, '撤回委托方');
    }
    for (const d of derived.decisions.filter(x => x.material === instrument.materialId)) {
      assertSpan(text, d.jointPhrase, '联合签发');
      assertSpan(text, d.empowerment, '裁定授权');
      for (const t of [...d.targets, ...d.retained]) {
        assertSpan(text, t.amountSpan, '裁定数额');
        assertSpan(text, t.phrase, '裁定表述');
        assertSpan(text, t.org?.span, '裁定主体');
      }
    }
    for (const r of instrument.references) {
      for (const a of r.amounts) assertSpan(text, a.span, '转引数额');
      assertSpan(text, r.org?.span, '转引主体');
    }
  }
}

function canonicalKey(key: Dispute['key']): string {
  return hash({area: key.area, basis: key.basis, mode: key.mode, group: key.group, omit: [...key.omit].sort()});
}

export function buildDeskFromPacket(packet: DisputePacket): DisputeDesk {
  const places = new Places(packet.districts);
  const orgIndex = buildOrgIndex(packet.organizations);
  const records: MaterialRecord[] = [];
  const accepted: Material[] = [];
  const hashOwner = new Map<string, string>();
  for (const m of packet.materials) {
    const contentHash = materialHash(m);
    const owner = hashOwner.get(contentHash);
    if (owner) {
      records.push({id: m.id, kind: m.kind, contentHash, duplicateOf: owner, published: m.published, received: m.received, effective: m.effective});
      continue;
    }
    hashOwner.set(contentHash, m.id);
    accepted.push(m);
    records.push({id: m.id, kind: m.kind, contentHash, duplicateOf: null, published: m.published, received: m.received, effective: m.effective});
  }
  const noticeMaterials = accepted.filter(m => m.kind === 'notice');
  need(noticeMaterials.length > 0, 'packet-notice', '材料包至少包含一份可抽取金额的通知来件');
  const documents: Document[] = noticeMaterials.map(m => ({
    id: m.id, version: m.version, authority: m.authority, kind: 'notice',
    published: m.published, area: m.area!, text: m.text
  }));
  const corpus: Corpus = {edition: packet.edition, districts: packet.districts, documents};
  const snapshot: Snapshot = buildSnapshot(corpus);
  const extractions = new Map(documents.map(doc => [doc.id, extract(doc, places)]));

  const instruments = accepted.map(m => parseInstrument(m, places, orgIndex));
  const grants = instruments.flatMap(i => i.grants);
  const withdrawals = instruments.flatMap(i => i.withdrawals);
  const decisions = instruments.flatMap(i => i.decisions);

  // 撤回与委托书配对：主体、地区、口径同时相符才认定撤回的是哪一份委托。
  for (const w of withdrawals) {
    const match = grants.find(g =>
      (w.targetAgent.orgId && g.agent.orgId === w.targetAgent.orgId) ||
      (!w.targetAgent.orgId && g.agent.name === w.targetAgent.name) ||
      g.agent.name.includes(w.targetAgent.name) || w.targetAgent.name.includes(g.agent.name));
    const scopeOk = !w.areas.length || !match || w.areas.some(a => match.areas.includes(a) || match.areas.some(ga => places.within(a, ga) || places.within(ga, a)));
    const caliberOk = !w.calibers.length || !match || w.calibers.some(c => match.calibers.includes(c));
    if (match && scopeOk && caliberOk) {
      w.targetGrantId = match.id;
      match.withdrawal = {material: w.material, date: w.date, evidence: w.evidence};
    }
  }
  // 受托范围修改：同一受托/委托主体的后续委托含修改、变更、延长等措辞时关联原委托。
  const textById = new Map(accepted.map(m => [m.id, m.text]));
  for (const g of grants) {
    const text = textById.get(g.material) ?? '';
    if (!/修改|变更|调整|补充|延长|延续|续期/.test(text)) continue;
    const prior = grants.find(other => other.id !== g.id && other.material !== g.material &&
      ((g.agent.orgId && other.agent.orgId === g.agent.orgId) || other.agent.name === g.agent.name) &&
      ((g.principal.orgId && other.principal.orgId === g.principal.orgId) || other.principal.name === g.principal.name));
    if (prior) g.amends = prior.id;
  }

  const candidates: DisputeDesk['candidates'] = [];
  let seq = 0;
  for (const fact of snapshot.facts) {
    if (fact.kind !== 'rate') continue;
    if (fact.modality !== 'active' || !fact.period || !fact.references.some(r => r.role === 'date')) continue;
    const material = noticeMaterials.find(m => m.id === fact.document)!;
    const extraction = extractions.get(fact.document)!;
    const sentenceSpan = originalSentence(extraction, fact.clause) ?? fact.references.find(r => r.role === 'clause')!.span;
    const key: Dispute['key'] = {
      area: fact.scope.place, basis: fact.basis, mode: fact.scope.mode, group: fact.scope.group,
      omit: [...fact.scope.omit].sort()
    };
    candidates.push({
      id: fact.id, material: material.id, authority: material.authority, fact, key,
      amountCents: fact.cents, basis: fact.basis,
      sentence: {document: material.id, version: material.version, role: 'clause', span: sentenceSpan},
      publishedAt: material.published, receivedAt: material.received,
      discoveredAt: material.received, effectiveAt: fact.period.from, seq: seq++
    });
  }
  candidates.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || keyString(a.key).localeCompare(keyString(b.key)) || a.id.localeCompare(b.id));
  candidates.forEach((c, i) => { c.seq = i; });

  const groups = new Map<string, CandidateLike[]>();
  for (const candidate of candidates) {
    const ks = keyString(candidate.key);
    const rows = groups.get(ks) ?? [];
    rows.push(candidate);
    groups.set(ks, rows);
  }
  const disputes: Dispute[] = [];
  for (const [ks, rows] of groups) {
    const amounts = new Set(rows.map(r => r.amountCents));
    if (amounts.size < 2) continue; // 同口径同额重发不构成争议
    const key = rows[0].key;
    disputes.push({
      id: 'DIS-' + canonicalKey(key).slice(0, 12),
      key,
      candidateIds: rows.map(r => r.id).sort(),
      materialIds: [...new Set(rows.map(r => r.material))].sort(),
      createdAt: packet.intakeDate
    });
  }
  disputes.sort((a, b) => keyString(a.key).localeCompare(keyString(b.key)) || a.id.localeCompare(b.id));

  const derived = {
    organizations: packet.organizations, materials: records, instruments, grants, withdrawals, decisions, candidates, disputes
  };
  verifyInstrumentEvidence(packet, derived);

  const fingerprint = hash({schema: 1, packet});
  const event: DeskEvent = {
    at: packet.intakeDate, type: 'intake',
    message: `受理 ${packet.materials.length} 份来件，去重后 ${accepted.length} 份；识别争议 ${disputes.length} 项、委托 ${grants.length} 份、撤回 ${withdrawals.length} 份、裁定/联合决定 ${decisions.length} 份。`,
    refs: accepted.map(m => m.id)
  };
  return {
    schema: 1, fingerprint, packet, intakeDate: packet.intakeDate, snapshot, ...derived,
    returns: [], confirmations: [], objections: [], rechecks: [], events: [event]
  };
}

type CandidateLike = DisputeDesk['candidates'][number];

export function buildDisputeDesk(raw: unknown): DisputeDesk {
  return buildDeskFromPacket(readPacket(raw));
}

/* ---------------- 持久化回读与完整性 ---------------- */

function parseConfirmation(raw: unknown): Confirmation {
  const c = props(raw, ['id', 'dispute', 'ruling', 'editor', 'date', 'targets', 'retainDissent', 'reason', 'hash']);
  return {
    id: key(c.id, '确认编号'), dispute: key(c.dispute, '争议编号'), ruling: key(c.ruling, '裁定编号'),
    editor: string(c.editor, '编辑', 80).trim(), date: parseDate(c.date),
    targets: unique(array(c.targets, 1, 50, v => key(v, '候选编号')), v => v),
    retainDissent: unique(array(c.retainDissent, 0, 50, v => key(v, '候选编号')), v => v),
    reason: string(c.reason, '核对说明', 1200).trim(), hash: string(c.hash, '记录哈希', 128)
  };
}

function parseObjection(raw: unknown): Objection {
  const o = props(raw, ['id', 'dispute', 'ruling', 'editor', 'date', 'reason', 'hash'], ['confirmation', 'candidate']);
  return {
    id: key(o.id, '异议编号'), dispute: key(o.dispute, '争议编号'),
    confirmation: o.confirmation === null || o.confirmation === undefined ? null : key(o.confirmation, '确认编号'),
    ruling: key(o.ruling, '裁定编号'), editor: string(o.editor, '编辑', 80).trim(), date: parseDate(o.date),
    candidate: o.candidate === null || o.candidate === undefined ? null : key(o.candidate, '候选编号'),
    reason: string(o.reason, '异议理由', 1200).trim(), hash: string(o.hash, '记录哈希', 128)
  };
}

function parseRecheck(raw: unknown): RecheckRequest {
  const r = props(raw, ['id', 'dispute', 'trigger', 'at', 'reasons', 'candidateIds', 'materialIds', 'status', 'hash'],
    ['resolvedBy', 'resolvedAt']);
  return {
    id: key(r.id, '补核编号'), dispute: key(r.dispute, '争议编号'),
    trigger: readEnum(r.trigger, ['new-notice', 'grant-change', 'withdrawal', 'objection', 'new-ruling', 'late-receipt'], '补核触发'),
    at: parseDate(r.at), reasons: array(r.reasons, 1, 20, v => string(v, '补核原因', 500)),
    candidateIds: array(r.candidateIds, 0, 100, v => key(v, '候选编号')),
    materialIds: array(r.materialIds, 0, 100, v => key(v, '来件编号')),
    status: readEnum(r.status, ['open', 'resolved'], '补核状态'),
    resolvedBy: r.resolvedBy === undefined || r.resolvedBy === null ? null : string(r.resolvedBy, '解决记录', 128),
    resolvedAt: r.resolvedAt === undefined || r.resolvedAt === null ? null : parseDate(r.resolvedAt),
    hash: string(r.hash, '记录哈希', 128)
  };
}

function parseReturn(raw: unknown): ReviewReturnRecord {
  const r = props(raw, ['batch', 'manifest', 'receivedAt', 'decisions', 'hash']);
  const manifest = string(r.manifest, '交接单摘要', 128);
  need(/^[a-f0-9]{64}$/.test(manifest), 'manifest-digest', '交接单摘要格式无效');
  return {
    batch: key(r.batch, '交接批次'), manifest,
    receivedAt: parseDate(r.receivedAt),
    decisions: unique(array(r.decisions, 0, 200, d => {
      const row = props(d, ['candidate', 'decision', 'reviewer', 'reason', 'fingerprint']);
      return {
        candidate: key(row.candidate, '候选编号'),
        decision: readEnum(row.decision, ['approve', 'reject'], '核对结论'),
        reviewer: string(row.reviewer, '核对人', 80).trim(),
        reason: string(row.reason, '核对说明', 1200).trim(),
        fingerprint: string(row.fingerprint, '证据指纹', 64)
      };
    }), x => x.candidate),
    hash: string(r.hash, '记录哈希', 128)
  };
}

export function readDesk(raw: unknown): DisputeDesk {
  const fields = props(raw, [
    'schema', 'fingerprint', 'packet', 'intakeDate', 'snapshot', 'organizations', 'materials',
    'instruments', 'grants', 'withdrawals', 'decisions', 'candidates', 'disputes',
    'returns', 'confirmations', 'objections', 'rechecks', 'events'
  ]);
  need(fields.schema === 1, 'schema', '争议核对台版本不受支持');
  const packet = readPacket(fields.packet);
  const fresh = buildDeskFromPacket(packet);
  need(fields.fingerprint === fresh.fingerprint, 'desk-integrity', '核对台指纹与原文重新计算的结果不一致');
  for (const name of ['organizations', 'materials', 'instruments', 'grants', 'withdrawals', 'decisions', 'candidates', 'disputes'] as const) {
    const rawRecord = fields as unknown as Record<string, unknown>;
    const freshRecord = fresh as unknown as Record<string, unknown>;
    need(hash(rawRecord[name]) === hash(freshRecord[name]),
      'desk-integrity', '争议识别结果与原文重算不一致：' + name);
  }
  const snapshot: Snapshot = readSnapshot(fields.snapshot);
  need(snapshot.fingerprint === fresh.snapshot.fingerprint, 'desk-integrity', '候选快照指纹不一致');
  const confirmations = unique(array(fields.confirmations, 0, 500, parseConfirmation), c => c.id);
  const objections = unique(array(fields.objections, 0, 500, parseObjection), o => o.id);
  const rechecks = unique(array(fields.rechecks, 0, 500, parseRecheck), r => r.id);
  const returns = unique(array(fields.returns, 0, 500, parseReturn), r => r.hash);
  const events = array(fields.events, 0, 2000, e => {
    const row = props(e, ['at', 'type', 'message', 'refs']);
    return {at: parseDate(row.at), type: string(row.type, '事件类型', 60), message: string(row.message, '事件说明', 2000),
      refs: array(row.refs, 0, 200, v => string(v, '引用', 120))};
  });
  const desk: DisputeDesk = {
    ...fresh, snapshot, confirmations, objections, rechecks, returns, events
  };
  validateOperational(desk);
  return desk;
}

function validateOperational(desk: DisputeDesk) {
  const disputeIds = new Set(desk.disputes.map(d => d.id));
  const candidateIds = new Set(desk.candidates.map(c => c.id));
  const decisionIds = new Set(desk.decisions.map(d => d.id));
  const decisionMaterials = new Set(desk.decisions.map(d => d.material));
  for (const c of desk.confirmations) {
    need(disputeIds.has(c.dispute), 'confirmation-ref', '确认引用了不存在的争议：' + c.dispute);
    need(decisionMaterials.has(c.ruling) || decisionIds.has(c.ruling), 'confirmation-ref', '确认引用了不存在的裁定：' + c.ruling);
    for (const id of [...c.targets, ...c.retainDissent]) need(candidateIds.has(id), 'confirmation-ref', '确认引用了不存在的候选：' + id);
    need(!c.targets.some(t => c.retainDissent.includes(t)), 'confirmation-ref', '同一候选不能既被裁定采纳又列为保留意见');
  }
  for (const o of desk.objections) {
    need(disputeIds.has(o.dispute), 'objection-ref', '异议引用了不存在的争议：' + o.dispute);
    need(decisionMaterials.has(o.ruling) || decisionIds.has(o.ruling), 'objection-ref', '异议引用了不存在的裁定：' + o.ruling);
    if (o.candidate) need(candidateIds.has(o.candidate), 'objection-ref', '异议引用了不存在的候选：' + o.candidate);
    if (o.confirmation) need(desk.confirmations.some(c => c.id === o.confirmation && c.dispute === o.dispute), 'objection-ref', '异议引用了不存在的确认：' + o.confirmation);
  }
  for (const r of desk.rechecks) {
    need(disputeIds.has(r.dispute), 'recheck-ref', '补核项引用了不存在的争议：' + r.dispute);
    for (const id of r.candidateIds) need(candidateIds.has(id), 'recheck-ref', '补核引用了不存在的候选：' + id);
  }
  for (const r of desk.returns) {
    for (const d of r.decisions) {
      need(candidateIds.has(d.candidate), 'return-ref', '回单引用了不存在的候选：' + d.candidate);
      const fact = desk.snapshot.facts.find(f => f.id === d.candidate);
      need(fact && factFingerprint(desk.snapshot, fact) === d.fingerprint, 'return-fingerprint', '回单候选指纹与快照不一致：' + d.candidate);
    }
  }
}

/* ---------------- 增量受理与补核解释 ---------------- */

export interface IngestReport {
  added: Array<{id: string; kind: MaterialKind; duplicateOf: string | null}>;
  duplicates: Array<{id: string; reason: 'same-id' | 'same-content'; duplicateOf: string}>;
  rechecks: RecheckRequest[];
  affectedDisputes: string[];
  untouchedDisputes: string[];
  desk: DisputeDesk;
}

export function orgIndexOf(desk: DisputeDesk): OrgIndex {
  return buildOrgIndex(desk.organizations);
}

export function authorityOrgId(desk: DisputeDesk, authority: string): string | null {
  return buildOrgIndex(desk.organizations).resolve(authority)?.id ?? null;
}

function recheckId(dispute: string, trigger: string, material: string, candidate: string | null): string {
  return 'RC-' + hash({dispute, trigger, material, candidate}).slice(0, 12);
}

function makeRecheck(desk: DisputeDesk, partial: Omit<RecheckRequest, 'id' | 'hash' | 'status' | 'resolvedBy' | 'resolvedAt'>): RecheckRequest {
  const id = recheckId(partial.dispute, partial.trigger, partial.materialIds.join(','), partial.candidateIds[0] ?? null);
  return {...partial, id, status: 'open', resolvedBy: null, resolvedAt: null,
    hash: hash({...partial, id})};
}

export function ingestDispute(desk: DisputeDesk, deltaRaw: unknown): IngestReport {
  const delta = readDelta(deltaRaw, desk.packet.districts);
  const oldDisputeIds = new Set(desk.disputes.map(d => d.id));
  const oldMaterialIds = new Set(desk.packet.materials.map(m => m.id));
  const oldContentHashes = new Set(desk.materials.map(m => m.contentHash));
  const added: Material[] = [];
  const duplicates: IngestReport['duplicates'] = [];
  for (const m of delta.materials) {
    const h = materialHash(m);
    if (oldMaterialIds.has(m.id)) {
      duplicates.push({id: m.id, reason: 'same-id', duplicateOf: m.id});
      continue;
    }
    const owner = desk.materials.find(r => r.contentHash === h && r.duplicateOf === null)?.id ??
      desk.materials.find(r => r.contentHash === h)?.id;
    if (oldContentHashes.has(h) && owner) {
      duplicates.push({id: m.id, reason: 'same-content', duplicateOf: owner});
      continue;
    }
    added.push(m);
  }
  const recheckAt = delta.intakeDate ??
    added.map(m => m.received).sort().at(-1) ?? desk.intakeDate;
  const mergedPacket: DisputePacket = {
    ...desk.packet,
    materials: [...desk.packet.materials, ...added]
  };
  const next = buildDeskFromPacket(mergedPacket);

  // 既有候选的核对记录与回单指纹按新快照重新盖章后保留（候选事实本身不变）。
  const carriedReviews: ReviewItem[] = desk.snapshot.review.map(old => {
    const fact = next.snapshot.facts.find(f => f.id === old.fact);
    need(fact, 'ingest-review', '增量受理后原候选已不存在：' + old.fact);
    return {...old, fingerprint: factFingerprint(next.snapshot, fact)};
  });
  next.snapshot = {...next.snapshot, review: carriedReviews.sort((a, b) => a.fact.localeCompare(b.fact))};
  const carriedReturns: ReviewReturnRecord[] = desk.returns.map(record => {
    const decisions = record.decisions.map(d => {
      const fact = next.snapshot.facts.find(f => f.id === d.candidate);
      need(fact, 'ingest-return', '增量受理后回单候选已不存在：' + d.candidate);
      return {...d, fingerprint: factFingerprint(next.snapshot, fact)};
    });
    return {...record, decisions, hash: hash({batch: record.batch, manifest: record.manifest, receivedAt: record.receivedAt, decisions})};
  });

  const newRechecks: RecheckRequest[] = [];
  const seenRecheck = new Set(desk.rechecks.filter(r => r.status === 'open').map(r => r.hash));
  const candidateDispute = new Map<string, string>();
  for (const d of next.disputes) for (const id of d.candidateIds) candidateDispute.set(id, d.id);
  const places = new Places(next.packet.districts);
  const keyLabel = (d: Dispute) =>
    `${places.label(d.key.area)} · ${d.key.basis === 'monthly' ? '月口径' : '小时口径'} · ${d.key.mode === 'part-time' ? '非全日制' : d.key.mode === 'full-time' ? '全日制' : '各类用工'} · ${d.key.group === 'general' ? '一般劳动者' : d.key.group}`;

  const pushRecheck = (r: RecheckRequest) => {
    if (seenRecheck.has(r.hash)) return;
    seenRecheck.add(r.hash);
    newRechecks.push(r);
  };

  for (const m of added) {
    if (m.kind === 'notice') {
      const freshCandidates = next.candidates.filter(c => c.material === m.id);
      for (const c of freshCandidates) {
        const disputeId = candidateDispute.get(c.id);
        if (!disputeId || !oldDisputeIds.has(disputeId)) continue;
        const d = next.disputes.find(x => x.id === disputeId)!;
        const ruling = next.decisions
          .filter(dc => dc.kind === 'ruling' && decisionMatches(dc, d.key))
          .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt))[0];
        const reasons = [
          `新到通知 ${m.id}（${m.authority}，${m.published} 发布、${m.received} 收到）给出 ${(c.amountCents / 100).toFixed(2)} 元${c.basis === 'monthly' ? '/月' : '/小时'}，与争议 ${d.id} 的适用范围（${places.label(d.key.area)}）、金额口径（${c.basis === 'monthly' ? '月额' : '小时'}）和相关主体一致，已作为竞争候选并入。`
        ];
        if (ruling && c.discoveredAt > ruling.issuedAt) {
          reasons.push(`该候选发现于裁定 ${ruling.material} 签发日 ${ruling.issuedAt} 之后；原裁定只针对其原文列明的候选，不能覆盖此候选，必须补核裁定范围。`);
        } else if (ruling) {
          reasons.push(`虽已有 ${ruling.material} 裁定（${ruling.issuedAt} 签发、${ruling.effectiveAt ?? ruling.issuedAt} 生效），新候选仍需核对是否落在裁定针对范围内。`);
        }
        pushRecheck(makeRecheck(next, {
          dispute: d.id, trigger: 'new-notice', at: recheckAt, reasons,
          candidateIds: [c.id], materialIds: [m.id]
        }));
      }
    } else if (m.kind === 'authorization') {
      for (const g of next.grants.filter(g => g.material === m.id)) {
        for (const d of next.disputes) {
          if (!oldDisputeIds.has(d.id) || !grantCovers(g, d.key, places)) continue;
          pushRecheck(makeRecheck(next, {
            dispute: d.id, trigger: 'grant-change', at: recheckAt,
            reasons: [g.amends
              ? `受托范围修改：新委托书 ${m.id} 修改了 ${g.amends} 的受托范围（${g.areas.map(a => places.label(a)).join('、')}，${g.from} 至 ${g.until ?? '持续'}，${g.calibers.join('/')}${g.excludesBasis.length ? '，明确不含 ' + g.excludesBasis.join('/') : ''}），争议 ${d.id} 落在修改后的范围，需按新委托起止重新核对。`
              : `新委托书 ${m.id} 确立受托发布范围（${g.areas.map(a => places.label(a)).join('、')}，${g.from} 至 ${g.until ?? '持续'}，${g.calibers.join('/')}），争议 ${d.id} 的地区、口径与主体与其对得上，需补核受托效力。`],
            candidateIds: [], materialIds: [m.id, g.amends ?? m.id]
          }));
        }
      }
    } else if (m.kind === 'withdrawal') {
      for (const w of next.withdrawals.filter(w => w.material === m.id)) {
        const grant = next.grants.find(g => g.id === w.targetGrantId);
        for (const d of next.disputes) {
          if (!oldDisputeIds.has(d.id)) continue;
          const covered = !grant || grantCovers(grant, d.key, places);
          if (!covered) continue;
          pushRecheck(makeRecheck(next, {
            dispute: d.id, trigger: 'withdrawal', at: recheckAt,
            reasons: [`撤回通知 ${m.id} 自 ${w.date} 起撤回${grant ? '委托书 ' + grant.id : '相关委托'}（受托方 ${w.targetAgent.name}）；该争议原先依赖受托发布的权限依据终止，需按撤回生效日前后回读并补核。`],
            candidateIds: [], materialIds: [m.id, grant?.material ?? m.id]
          }));
        }
      }
    } else if (m.kind === 'ruling' || m.kind === 'joint-release') {
      for (const dc of next.decisions.filter(dc => dc.material === m.id)) {
        for (const d of next.disputes) {
          if (!oldDisputeIds.has(d.id) || !decisionMatches(dc, d.key)) continue;
          pushRecheck(makeRecheck(next, {
            dispute: d.id, trigger: 'new-ruling', at: recheckAt,
            reasons: [`新收到${m.kind === 'ruling' ? '裁定' : '联合签发说明'} ${m.id}（${dc.issuedAt} 签发${dc.effectiveAt ? '，' + dc.effectiveAt + ' 生效' : ''}）针对争议 ${d.id}（${keyLabel(d)}），需编辑核对并声明裁定针对的候选与仍保留的不同意见。`],
            candidateIds: [...dc.targets.map(t => findCandidateByClaim(next, d.id, t)), ...dc.retained.map(t => findCandidateByClaim(next, d.id, t))].filter((x): x is string => !!x),
            materialIds: [m.id]
          }));
        }
      }
    }
  }

  const affected = new Set<string>(newRechecks.map(r => r.dispute));
  // 异议驱动的补核在 review.ts 中追加；这里保留既有操作记录。
  const mergedDesk: DisputeDesk = {
    ...next,
    returns: carriedReturns, confirmations: desk.confirmations, objections: desk.objections,
    rechecks: [...desk.rechecks, ...newRechecks],
    events: [...desk.events, {
      at: recheckAt, type: 'ingest',
      message: `增量受理新增 ${added.length} 份、重发去重 ${duplicates.length} 份；新增补核 ${newRechecks.length} 项，受影响争议 ${[...affected].join('、') || '无'}。`,
      refs: added.map(m => m.id)
    }]
  };
  return {
    added: added.map(m => ({id: m.id, kind: m.kind, duplicateOf: null})),
    duplicates,
    rechecks: newRechecks,
    affectedDisputes: [...affected].sort(),
    untouchedDisputes: mergedDesk.disputes.filter(d => oldDisputeIds.has(d.id) && !affected.has(d.id)).map(d => d.id).sort(),
    desk: mergedDesk
  };
}

function findCandidateByClaim(desk: DisputeDesk, disputeId: string, claim: {cents: number; basis: string; org: {orgId: string | null; name: string} | null}): string | null {
  const dispute = desk.disputes.find(d => d.id === disputeId);
  if (!dispute) return null;
  const orgId = claim.org?.orgId ?? null;
  for (const id of dispute.candidateIds) {
    const c = desk.candidates.find(x => x.id === id)!;
    if (c.amountCents !== claim.cents || c.basis !== claim.basis) continue;
    if (!orgId) return c.id;
    if (authorityOrgId(desk, c.authority) === orgId) return c.id;
    if (claim.org?.name && c.authority.includes(claim.org.name)) return c.id;
  }
  return null;
}

// 供 report/review 使用的再导出
export {InputError};
export {factFingerprint};
