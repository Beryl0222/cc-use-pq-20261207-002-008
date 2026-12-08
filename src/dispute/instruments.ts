import type {Basis, Employment, SourceRef, WorkerGroup} from '../model.js';
import {Places} from '../core/corpus.js';
import {chineseDate, hash, parseMoney, span as makeSpan} from '../core/value.js';
import {clauses} from '../text/clauses.js';
import type {
  AmountClaim, DecisionClaim, GrantRecord, InstrumentFile, Material, Org, OrgMention,
  ReferenceClaim, TargetClaim, WithdrawalClaim
} from './types.js';

const DATE_RE = /20\d\d(?:年\d{1,2}月\d{1,2}日|[.-]\d{1,2}[.-]\d{1,2})(?!\d)/g;
const AMOUNT_RE = /(?<![\d.,+-])([+-]?(?:\d[\d,]*\d|\d)(?:\.\d+)?)(\s*)(?:元(\s*\/\s*(?:月|小时))?|块钱)/g;
const JOINT_RE = /联合签发|联合发布|共同签发|共同发布|联合印发|共同印发/g;
const EMPOWER_RE = /经[^。；\n]{0,40}?授权|依法[^。；\n]{0,24}?裁定|依据[^。；\n]{0,30}?(?:办法|规定|条例|授权)/;

export function materialHash(m: Pick<Material, 'kind' | 'authority' | 'published' | 'effective' | 'text'>): string {
  return hash({kind: m.kind, authority: m.authority.trim(), published: m.published, effective: m.effective, text: m.text});
}

export interface OrgIndex {
  orgs: Org[];
  byName: Map<string, Org>;
  names: Array<{name: string; org: Org}>;
  resolve(text: string): Org | null;
  mentions(text: string): OrgMention[];
  mentionAt(text: string, name: string, org: Org, start: number, end: number, via?: OrgMention['via']): OrgMention;
}

export function buildOrgIndex(orgs: Org[]): OrgIndex {
  const byName = new Map<string, Org>();
  const names: Array<{name: string; org: Org}> = [];
  for (const org of orgs) {
    for (const name of [org.label, ...org.aliases]) {
      const key = name.normalize('NFKC');
      if (!byName.has(key)) {
        byName.set(key, org);
        names.push({name, org});
      }
    }
  }
  names.sort((a, b) => b.name.length - a.name.length);
  function resolve(text: string): Org | null {
    const direct = byName.get(text.trim().normalize('NFKC'));
    if (direct) return direct;
    let best: {name: string; org: Org} | null = null;
    for (const entry of names) {
      if (text.includes(entry.name) && (!best || entry.name.length > best.name.length)) best = entry;
    }
    return best?.org ?? null;
  }
  function mentions(text: string): OrgMention[] {
    const hits: Array<{start: number; end: number; name: string; org: Org}> = [];
    for (const entry of names) {
      let from = 0;
      for (;;) {
        const at = text.indexOf(entry.name, from);
        if (at < 0) break;
        hits.push({start: at, end: at + entry.name.length, name: entry.name, org: entry.org});
        from = at + entry.name.length;
      }
    }
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    const picked: typeof hits = [];
    let cursor = -1;
    for (const hit of hits) {
      if (hit.start < cursor) continue; // 被更长的命中覆盖
      picked.push(hit);
      cursor = hit.end;
    }
    return picked.map(hit => ({
      name: hit.name, orgId: hit.org.id,
      span: makeSpan(text, hit.start, hit.end), via: 'text' as const
    }));
  }
  function mentionAt(text: string, name: string, org: Org, start: number, end: number, via: OrgMention['via'] = 'text'): OrgMention {
    return {name, orgId: org.id, span: makeSpan(text, start, end), via};
  }
  return {orgs, byName, names, resolve, mentions, mentionAt};
}

export function dateClaims(text: string) {
  const out: Array<{value: string; raw: string; span: {start: number; end: number; text: string}}> = [];
  for (const m of text.matchAll(DATE_RE)) {
    const value = chineseDate(m[0]);
    if (!value) continue;
    out.push({value, raw: m[0], span: makeSpan(text, m.index!, m.index! + m[0].length)});
  }
  return out;
}

export function amountClaims(text: string): AmountClaim[] {
  const out: AmountClaim[] = [];
  for (const m of text.matchAll(AMOUNT_RE)) {
    const raw = m[1];
    const grouping = /^\d+(?:\.\d+)?$|^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(raw);
    const cents = grouping ? parseMoney(raw) : null;
    if (cents === null) continue;
    const suffix = m[3]?.trim();
    const basis: Basis | null = suffix?.endsWith('小时') ? 'hourly' : suffix?.endsWith('月') ? 'monthly' : null;
    out.push({cents, basis, span: makeSpan(text, m.index!, m.index! + m[0].length), raw: m[0]});
  }
  return out;
}

function areaMentionsIn(text: string, places: Places) {
  const labels = [...places.aliases.entries()].sort(([a], [b]) => b.length - a.length);
  const hits: Array<{start: number; end: number; area: string; name: string}> = [];
  for (const [label, area] of labels) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(label, from);
      if (at < 0) break;
      hits.push({start: at, end: at + label.length, area, name: label});
      from = at + label.length;
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const picked: typeof hits = [];
  let cursor = -1;
  for (const hit of hits) {
    if (hit.start < cursor) continue;
    picked.push(hit);
    cursor = hit.end;
  }
  return picked;
}

/** 地区命中若落在机构名称内部（如“泽桥”出现在“泽桥办事组”），不作为适用地区。 */
function contextAreas(text: string, places: Places, orgIndex?: OrgIndex) {
  const hits = areaMentionsIn(text, places);
  if (!orgIndex) return hits;
  const orgSpans = orgIndex.mentions(text).map(m => m.span).filter((s): s is NonNullable<typeof s> => !!s);
  return hits.filter(hit => !orgSpans.some(o => hit.start < o.end && hit.end > o.start));
}

interface JointHit {
  phrase: {start: number; end: number; text: string};
  signers: OrgMention[];
}

/** 同一份原文可能在标题和签发行都出现联合措辞；选择前窗内可核对签署主体最多的一处。 */
function findJoint(text: string, orgIndex: OrgIndex): JointHit | null {
  let best: (JointHit & {score: number}) | null = null;
  for (const m of text.matchAll(JOINT_RE)) {
    const phrase = makeSpan(text, m.index!, m.index! + m[0].length);
    const windowStart = Math.max(0, m.index! - 90);
    const windowText = text.slice(windowStart, m.index! + m[0].length);
    const signers = orgIndex.mentions(windowText).map(member => member.span
      ? {...member, span: {start: windowStart + member.span.start, end: windowStart + member.span.end, text: member.span.text}}
      : member);
    const distinct = new Set(signers.map(s => s.orgId ?? s.name)).size;
    const score = distinct * 10 + (m[0].includes('签发') ? 2 : 0);
    if (!best || score > best.score) best = {phrase, signers, score};
  }
  return best ? {phrase: best.phrase, signers: best.signers} : null;
}

function dateRoleFor(text: string, start: number, end: number): 'from' | 'until' | 'effective' | 'withdraw' | 'mentioned' {
  const before = text.slice(Math.max(0, start - 16), start);
  const after = text.slice(end, Math.min(text.length, end + 16));
  if (/(?:截至|有效至|有效期至|至|到|—|–|-)\s*$/.test(before)) return 'until';
  if (/(?:自|从|起始日期[ :：]*|生效日期[ :：]*)\s*$/.test(before)) return 'from';
  if (/^\s*(?:起执行|起施行|起生效|起实施|起)/.test(after)) return /撤回|撤销|终止|解除/.test(text.slice(Math.max(0, start - 24), start)) ? 'withdraw' : 'from';
  if (/生效|施行|执行/.test(before + after)) return 'effective';
  return 'mentioned';
}

function modeCues(text: string): Employment[] {
  const out: Employment[] = [];
  if (/非全日制|小时用工/.test(text)) out.push('part-time');
  if (/(?<!非)全日制/.test(text)) out.push('full-time');
  if (/各类用工|所有用工/.test(text)) out.push('all');
  return [...new Set(out)];
}

function groupCues(text: string): WorkerGroup[] {
  const out: WorkerGroup[] = [];
  if (/试用期(?:人员|职工)?/.test(text)) out.push('probation');
  if (/派遣待岗(?:人员)?/.test(text)) out.push('dispatch-idle');
  if (/超龄劳动者/.test(text)) out.push('older');
  if (/平台从业者/.test(text)) out.push('platform');
  if (/一般劳动者|全体劳动者/.test(text)) out.push('general');
  return [...new Set(out)];
}

function basisCuesText(text: string): Basis[] {
  const out: Basis[] = [];
  if (/小时最低工资|小时标准|小时口径|按小时|每小时|非全日制小时/.test(text)) out.push('hourly');
  if (/月最低工资|月标准|月口径|按月|每月|月额/.test(text)) out.push('monthly');
  return [...new Set(out)];
}

function ref(material: Material, role: SourceRef['role'], piece: {start: number; end: number; text: string}): SourceRef {
  return {document: material.id, version: material.version, role, span: makeSpan(material.text, piece.start, piece.end)};
}

function findAgentPrincipal(text: string, clauseText: string, clauseStart: number, orgIndex: OrgIndex, fallbackPrincipal: OrgMention): {
  agent: OrgMention | null; principal: OrgMention;
} {
  let agent: OrgMention | null = null;
  let principal: OrgMention | null = null;
  const CJK_CLASS = '一-鿿A-Za-z0-9（）()·';
  const patterns: Array<{re: RegExp; kind: 'zituo' | 'tuo' | 'modify'}> = [
    {re: /兹委托\s*([一-鿿A-Za-z0-9（）()·]{2,40}?)\s*(?:在|于|作为|担任)/g, kind: 'zituo'},
    {re: /委托\s*([一-鿿A-Za-z0-9（）()·]{2,40}?)\s*(?:在|于|作为)/g, kind: 'tuo'},
    {re: new RegExp('(?:修改|变更|调整|补充|延长)\\s*([{' + CJK_CLASS + ']{2,40}?)\\s*受托(?:范围|权限|事项|期限)', 'g'), kind: 'modify'},
    {re: new RegExp('([{' + CJK_CLASS + ']{2,40}?)\\s*受托(?:范围|权限|事项|期限)', 'g'), kind: 'modify'}
  ];
  const mentionFromName = (name: string, absStart: number): OrgMention => {
    const org = orgIndex.resolve(name) ?? orgIndex.names.find(e => name.includes(e.name) || e.name.includes(name))?.org ?? null;
    const absEnd = absStart + name.length;
    return org ? orgIndex.mentionAt(text, org.label, org, absStart, absEnd)
      : {name, orgId: null, span: makeSpan(text, absStart, absEnd), via: 'text' as const};
  };
  for (const {re, kind} of patterns) {
    for (const m of clauseText.matchAll(re)) {
      const name = m[1];
      const absStart = clauseStart + m.index! + m[0].indexOf(name);
      if (!agent) agent = mentionFromName(name, absStart);
      if (kind === 'zituo' || kind === 'tuo') {
        const before = clauseText.slice(0, m.index!);
        const duo = /([一-鿿A-Za-z0-9（）()·]{2,40}?)\s*委托\s*$/.exec(before);
        if (duo && !principal) {
          const pName = duo[1];
          principal = mentionFromName(pName, clauseStart + duo.index!);
        }
      }
    }
  }
  if (!agent) {
    // 兜底：取离“委托/受托” cue 最近的机构署名。
    const cue = /委托|受托/.exec(clauseText);
    const cueAt = cue?.index ?? 0;
    const mentions = orgIndex.mentions(clauseText)
      .map(m => ({...m, span: m.span ? {start: clauseStart + m.span.start, end: clauseStart + m.span.end, text: m.span.text} : null}))
      .filter(m => m.span)
      .sort((a, b) => Math.abs((a.span!.start - clauseStart) - cueAt) - Math.abs((b.span!.start - clauseStart) - cueAt));
    if (mentions[0]) agent = mentions[0];
  }
  if (!principal) principal = fallbackPrincipal;
  return {agent, principal};
}

function parseGrants(material: Material, places: Places, orgIndex: OrgIndex): GrantRecord[] {
  const result: GrantRecord[] = [];
  if (material.kind !== 'authorization') return result;
  const fallbackPrincipal: OrgMention = (() => {
    const org = orgIndex.resolve(material.authority);
    return {name: material.authority, orgId: org?.id ?? null, span: null, via: 'byline'};
  })();
  for (const clause of clauses(material.text)) {
    const body = clause.range.text;
    if (!/委托|受托|授权/.test(body) || !/代为发布|代发|代为公布|授权发布|发布/.test(body)) continue;
    if (!/委托|受托|兹委托|修改[^。；\n]{0,12}范围/.test(body)) continue;
    const areaHits = contextAreas(body, places, orgIndex);
    const areas = areaHits.map(h => h.area);
    const dateHits = dateClaims(body);
    const dated = dateHits.map(d => ({...d, role: dateRoleFor(material.text, clause.range.start + d.span.start, clause.range.start + d.span.end)}));
    let from = dated.find(d => d.role === 'from')?.value ?? dated[0]?.value ?? null;
    let until = dated.find(d => d.role === 'until')?.value ?? null;
    if (!until && dated.length >= 2 && dated[0].role !== 'until') until = dated[1].value;
    if (from && until && until < from) { from = dated[0].value; until = dated[1]?.value ?? null; }
    if (!from) continue;
    const calibers = basisCuesText(body);
    const modes = modeCues(body);
    const groups = groupCues(body);
    const {agent, principal} = findAgentPrincipal(material.text, body, clause.range.start, orgIndex, fallbackPrincipal);
    if (!agent) continue;
    const evidence: SourceRef[] = [ref(material, 'clause', clause.range)];
    for (const h of areaHits) evidence.push(ref(material, 'scope', {start: clause.range.start + h.start, end: clause.range.start + h.end, text: h.name}));
    for (const d of dated) evidence.push(ref(material, 'date', {start: clause.range.start + d.span.start, end: clause.range.start + d.span.end, text: d.span.text}));
    for (const cue of ['小时最低工资', '小时口径', '月最低工资']) {
      const at = body.indexOf(cue);
      if (at >= 0) evidence.push(ref(material, 'amount', {start: clause.range.start + at, end: clause.range.start + at + cue.length, text: cue}));
    }
    const exclusionPatterns = [
      /(?:本委托|本修改|本次修改|上述委托|委托范围|受托范围)?[^。；\n]{0,10}?不及于?\s*月最低工资[^。；\n]*/,
      /(?:受托方|受托组|受托机构)?[^。；\n]{0,6}?无权(?:覆盖|调整|决定|发布)[^。；\n]*月(?:最低工资|额|标准)[^。；\n]*/,
      /不得(?:覆盖|调整|代为发布|代为说明)[^。；\n]*月(?:最低工资|额|标准)?[^。；\n]*/,
      /月(?:最低工资|额|标准)[^。；\n]*不在[^。；\n]*受托范围/
    ];
    const excludesBasis: Basis[] = [];
    for (const re of exclusionPatterns) {
      const m = material.text.match(re);
      if (m && m.index !== undefined) {
        const piece = makeSpan(material.text, m.index, m.index + m[0].length);
        evidence.push(ref(material, 'exception', piece));
        if (/月/.test(m[0]) && !excludesBasis.includes('monthly')) excludesBasis.push('monthly');
      }
    }
    const id = 'GR-' + hash({material: material.id, agent: agent.orgId ?? agent.name, from, until, areas, calibers}).slice(0, 12);
    result.push({
      id, material: material.id, principal, agent,
      areas: [...new Set(areas)], calibers: calibers.length ? calibers : ['monthly'],
      modes: modes.length ? modes : ['all'], groups: groups.length ? groups : ['general'],
      from, until, excludesBasis, scopeText: body, evidence, amends: null, withdrawal: null
    });
  }
  return result;
}

function parseWithdrawals(material: Material, places: Places, orgIndex: OrgIndex): WithdrawalClaim[] {
  const out: WithdrawalClaim[] = [];
  if (material.kind !== 'withdrawal') return out;
  for (const clause of clauses(material.text)) {
    const body = clause.range.text;
    if (!/撤回|撤销|终止|解除/.test(body) || !/委托|授权/.test(body)) continue;
    const dateHits = dateClaims(body);
    const mentions = orgIndex.mentions(body).map(m => ({...m, span: m.span ? {start: clause.range.start + m.span.start, end: clause.range.start + m.span.end, text: m.span.text} : null}));
    if (!dateHits.length && !mentions.length) continue; // 标题行不含撤回要素
    const effectiveDate = material.effective ??
      dateHits.map(d => ({d, role: dateRoleFor(material.text, clause.range.start + d.span.start, clause.range.start + d.span.end)})).find(x => x.role === 'withdraw' || x.role === 'from')?.d.value ??
      dateHits.at(-1)?.value ?? material.published;
    const areaHits = contextAreas(body, places, orgIndex);
    const areas = areaHits.map(h => h.area);
    const calibers = basisCuesText(body);
    const modes = modeCues(body);
    // 撤回句式通常为“撤回〈委托方〉对〈受托方〉……的委托”。
    const pattern = /撤回\s*([一-鿿A-Za-z0-9（）()·]{2,40}?)\s*对\s*([一-鿿A-Za-z0-9（）()·]{2,40}?)\s*(?:关于|的|发布|事项)/.exec(body);
    let agentMention: OrgMention | null = null;
    let principalMention: OrgMention | null = null;
    if (pattern) {
      const resolveAt = (name: string, groupText: string): OrgMention => {
        const org = orgIndex.resolve(name) ?? orgIndex.names.find(e => name.includes(e.name) || e.name.includes(name))?.org ?? null;
        const localAt = pattern.index! + pattern[0].indexOf(groupText);
        const globalStart = clause.range.start + localAt;
        if (org) return orgIndex.mentionAt(material.text, org.label, org, globalStart, globalStart + name.length);
        return {name, orgId: null, span: makeSpan(material.text, globalStart, globalStart + name.length), via: 'text'};
      };
      principalMention = resolveAt(pattern[1], pattern[1]);
      agentMention = resolveAt(pattern[2], pattern[2]);
    }
    if (!agentMention) {
      agentMention = mentions.filter(m => m.span).sort((a, b) => (b.span!.start - a.span!.start))[0] ?? null;
    }
    if (!principalMention) {
      principalMention = mentions.find(m => m.orgId && m.orgId !== agentMention?.orgId) ??
        (() => { const org = orgIndex.resolve(material.authority); return {name: material.authority, orgId: org?.id ?? null, span: null, via: 'byline' as const}; })();
    }
    const evidence: SourceRef[] = [ref(material, 'clause', clause.range)];
    for (const d of dateHits) evidence.push(ref(material, 'date', {start: clause.range.start + d.span.start, end: clause.range.start + d.span.end, text: d.span.text}));
    for (const h of areaHits) evidence.push(ref(material, 'scope', {start: clause.range.start + h.start, end: clause.range.start + h.end, text: h.name}));
    out.push({
      id: 'WD-' + hash({material: material.id, date: effectiveDate, agent: agentMention?.orgId ?? agentMention?.name}).slice(0, 12),
      material: material.id, date: effectiveDate,
      targetAgent: agentMention ?? {name: material.authority, orgId: null, span: null, via: 'byline'},
      targetPrincipal: principalMention ?? null,
      areas: [...new Set(areas)], calibers: calibers.length ? calibers : ['monthly'],
      modes: modes.length ? modes : ['all'], evidence, targetGrantId: null
    });
  }
  return out;
}

function keyFromContext(text: string, scopeText: string, material: Material, places: Places, orgIndex?: OrgIndex): DisputeKeyLike {
  const areas = contextAreas(scopeText, places, orgIndex);
  const area = areas.length === 1 ? areas[0].area : (material.area && places.has(material.area) ? material.area : areas[0]?.area ?? material.area ?? 'mist');
  const calibers = basisCuesText(scopeText);
  const basis: Basis = calibers.includes('monthly') && !calibers.includes('hourly') ? 'monthly'
    : calibers.includes('hourly') && !calibers.includes('monthly') ? 'hourly'
    : amountClaims(scopeText).find(a => a.basis)?.basis ?? 'monthly';
  const modes = modeCues(scopeText);
  const groups = groupCues(scopeText);
  return {area, basis, mode: modes.includes('part-time') ? 'part-time' : modes[0] ?? 'all', group: groups[0] ?? 'general', omit: []};
}
type DisputeKeyLike = import('./types.js').DisputeKey;

function nearestOrg(text: string, from: number, to: number, orgIndex: OrgIndex): OrgMention | null {
  const window = text.slice(Math.max(0, from - 48), to + 4);
  const mentions = orgIndex.mentions(window);
  if (!mentions.length) return null;
  const shifted = mentions.map(m => m.span ? {...m, span: {start: Math.max(0, from - 48) + m.span.start, end: Math.max(0, from - 48) + m.span.end, text: m.span.text}} : m);
  return shifted.sort((a, b) => (b.span?.start ?? 0) - (a.span?.start ?? 0))[0] ?? null;
}

const SELECT_PATTERNS: RegExp[] = [
  /以\s*([0-9][\d,]*(?:\.\d+)?)\s*元\s*\/?\s*(月|小时)?[^。；\n]{0,16}?(?:为准|为执行标准|为标准)/g,
  /裁定(?:以|为)\s*([0-9][\d,]*(?:\.\d+)?)\s*元\s*\/?\s*(月|小时)?/g,
  /(?:确定|决定)(?:以|为)?\s*([0-9][\d,]*(?:\.\d+)?)\s*元\s*\/?\s*(月|小时)?[^。；\n]{0,10}?(?:标准|为准)/g
];
const RETAIN_PATTERNS: RegExp[] = [
  /([0-9][\d,]*(?:\.\d+)?)\s*元\s*\/?\s*(月|小时)?[^。；\n]{0,28}?(?:未被[^。；\n]{0,12}?采纳|不予采纳|保留为不同意见|不同意见继续保留|继续保留出处|原句保留|保留备查)/g,
  /(?:未被[^。；\n]{0,12}?采纳|保留为不同意见|原句保留|保留备查)[^。；\n]{0,28}?([0-9][\d,]*(?:\.\d+)?)\s*元\s*\/?\s*(月|小时)?/g
];

function claimFromPattern(match: RegExpExecArray, body: string, clauseStart: number, material: Material,
  orgIndex: OrgIndex, selected: boolean): TargetClaim | null {
  const number = match[1];
  const numberAt = match.index! + match[0].indexOf(number);
  const amount = amountClaims(body).find(a => a.span.start <= numberAt && a.span.end >= numberAt + number.length) ??
    amountClaims(body).find(a => Math.abs(a.span.start - numberAt) <= 2);
  if (!amount || !amount.basis) return null;
  const globalAmount = {start: clauseStart + amount.span.start, end: clauseStart + amount.span.end, text: amount.span.text};
  const phraseStart = Math.max(clauseStart, globalAmount.start - 12);
  const phraseEnd = Math.min(material.text.length, globalAmount.end + 16);
  return {
    cents: amount.cents, basis: amount.basis,
    org: nearestOrg(material.text, globalAmount.start, globalAmount.end, orgIndex),
    amountSpan: globalAmount,
    phrase: makeSpan(material.text, phraseStart, phraseEnd),
    selected
  };
}

function dedupClaims(claims: TargetClaim[]): TargetClaim[] {
  const seen = new Set<string>();
  const out: TargetClaim[] = [];
  for (const claim of claims) {
    const key = claim.cents + ':' + claim.basis + ':' + (claim.org?.orgId ?? claim.org?.name ?? '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(claim);
  }
  return out;
}

function mergeRefs(refs: SourceRef[]): SourceRef[] {
  const map = new Map<string, SourceRef>();
  for (const r of refs) map.set([r.document, r.role, r.span.start, r.span.end].join(':'), r);
  return [...map.values()].sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end || a.role.localeCompare(b.role));
}

function parseDecisions(material: Material, places: Places, orgIndex: OrgIndex): DecisionClaim[] {
  if (material.kind !== 'ruling' && material.kind !== 'joint-release') return [];
  const allText = material.text;
  const empMatch = allText.match(EMPOWER_RE);
  const empowerment = empMatch && empMatch.index !== undefined ? makeSpan(allText, empMatch.index, empMatch.index + empMatch[0].length) : null;
  const jointHit = findJoint(allText, orgIndex);
  const jointPhrase: DecisionClaim['jointPhrase'] = jointHit?.phrase ?? null;
  const jointSignerMap = new Map<string, OrgMention>();
  for (const s of jointHit?.signers ?? []) {
    const key = s.orgId ?? s.name;
    if (!jointSignerMap.has(key)) jointSignerMap.set(key, s);
  }
  const docSigners = orgIndex.mentions(allText);
  const signerMap = new Map<string, OrgMention>();
  for (const s of [...docSigners, ...jointSignerMap.values()]) signerMap.set(s.orgId ?? s.name, s);
  const signers = [...signerMap.values()].sort((a, b) => (a.span?.start ?? 0) - (b.span?.start ?? 0));

  const selected: TargetClaim[] = [];
  const retained: TargetClaim[] = [];
  const evidence: SourceRef[] = [];
  let selectedKey: DisputeKeyLike | null = null;
  let anyKey: DisputeKeyLike | null = null;
  let parsedEffective: string | null = null;
  for (const clause of clauses(allText)) {
    const body = clause.range.text;
    if (!/裁定|为准|执行标准|采纳|联合签发|联合发布|保留/.test(body)) continue;
    const clauseSelected: TargetClaim[] = [];
    const clauseRetained: TargetClaim[] = [];
    const seen = new Set<string>();
    const addClaim = (claim: TargetClaim | null, bucket: TargetClaim[]) => {
      if (!claim) return;
      const key = claim.cents + ':' + claim.basis + ':' + (claim.org?.orgId ?? claim.org?.name ?? '');
      if (seen.has(key)) return;
      seen.add(key);
      bucket.push(claim);
    };
    for (const re of SELECT_PATTERNS) {
      for (const m of body.matchAll(re)) addClaim(claimFromPattern(m, body, clause.range.start, material, orgIndex, true), clauseSelected);
    }
    for (const re of RETAIN_PATTERNS) {
      for (const m of body.matchAll(re)) addClaim(claimFromPattern(m, body, clause.range.start, material, orgIndex, false), clauseRetained);
    }
    if (!clauseSelected.length && !clauseRetained.length) continue;
    const scope = keyFromContext(allText, body, material, places, orgIndex);
    anyKey ??= scope;
    if (clauseSelected.length) selectedKey = scope;
    selected.push(...clauseSelected);
    retained.push(...clauseRetained);
    evidence.push(ref(material, 'clause', clause.range));
    for (const t of [...clauseSelected, ...clauseRetained]) evidence.push(ref(material, 'amount', t.amountSpan));
    for (const d of dateClaims(body)) {
      evidence.push(ref(material, 'date', {start: clause.range.start + d.span.start, end: clause.range.start + d.span.end, text: d.span.text}));
      const role = dateRoleFor(allText, clause.range.start + d.span.start, clause.range.start + d.span.end);
      if ((role === 'effective' || role === 'from') && !parsedEffective) parsedEffective = d.value;
    }
  }
  const targets = dedupClaims(selected);
  const retainedClaims = dedupClaims(retained);
  if (!targets.length && !retainedClaims.length) return [];
  const key = selectedKey ?? anyKey ?? {
    area: material.area ?? 'mist', basis: targets[0]?.basis ?? retainedClaims[0]?.basis ?? 'monthly',
    mode: 'all' as const, group: 'general' as const, omit: []
  };
  if (empowerment) evidence.push(ref(material, 'modality', empowerment));
  if (jointPhrase) evidence.push(ref(material, 'clause', jointPhrase));
  const effectiveAt = material.effective ?? parsedEffective;
  return [{
    id: 'DC-' + hash({material: material.id, selected: targets.map(t => [t.cents, t.basis, t.org?.orgId]),
      retained: retainedClaims.map(t => [t.cents, t.basis, t.org?.orgId])}).slice(0, 12),
    material: material.id, kind: material.kind, issuedAt: material.published, effectiveAt,
    signers, jointPhrase, empowerment, key, targets, retained: retainedClaims, evidence: mergeRefs(evidence)
  }];
}

function parseReferences(material: Material, places: Places, orgIndex: OrgIndex): ReferenceClaim[] {
  if (material.kind !== 'relay' && material.kind !== 'statement') return [];
  const amounts = amountClaims(material.text);
  if (!amounts.length) return [];
  const body = material.text;
  const isRelay = material.kind === 'relay' || /转告|转述|转达|一方转告/.test(body);
  const noRuling = /不含裁定|未作裁定|不构成裁定|没有裁定|仅转存|仅供参考|供参考/.test(body);
  let reason: ReferenceClaim['reason'];
  let description: string;
  if (isRelay && noRuling) {
    reason = 'relay-no-ruling';
    description = '原文为一方转告另一方意见或转引，明确不含真实裁定，只保留出处供参考。';
  } else if (material.kind === 'statement') {
    reason = 'outside-authority';
    description = '该说明表达的数额超出署名主体受托或联合签发范围，属于权限外说明，只保留出处供参考。';
  } else {
    reason = 'unmarked-opinion';
    description = '原文含他人意见但未标明裁定依据，按转引材料保留供回查。';
  }
  const firstAmount = amounts[0];
  const amountClause = clauses(body).find(c =>
    firstAmount.span.start < c.range.end && firstAmount.span.end > c.range.start)?.range.text ?? body;
  const key = keyFromContext(body, amountClause, material, places, orgIndex);
  const org = orgIndex.mentions(body).sort((a, b) => (b.span?.start ?? 0) - (a.span?.start ?? 0))[0] ??
    (() => { const o = orgIndex.resolve(material.authority); return {name: material.authority, orgId: o?.id ?? null, span: null, via: 'byline' as const}; })();
  const evidence: SourceRef[] = [];
  for (const clause of clauses(body)) {
    if (amounts.some(a => a.span.start < clause.range.end && a.span.end > clause.range.start)) {
      evidence.push(ref(material, 'clause', clause.range));
    }
  }
  for (const a of amounts) evidence.push(ref(material, 'amount', a.span));
  return [{material: material.id, kind: material.kind, reason, description, key, amounts, org, evidence}];
}

export function parseInstrument(material: Material, places: Places, orgIndex: OrgIndex): InstrumentFile {
  const issuers = orgIndex.mentions(material.text);
  const jointHit = findJoint(material.text, orgIndex);
  let joint: InstrumentFile['joint'] = null;
  if (jointHit) {
    const evidence = [ref(material, 'clause', jointHit.phrase)];
    for (const s of jointHit.signers) if (s.span) evidence.push(ref(material, 'scope', s.span));
    joint = {phrase: jointHit.phrase, signers: jointHit.signers, evidence};
  }
  const grants = parseGrants(material, places, orgIndex);
  const withdrawals = parseWithdrawals(material, places, orgIndex);
  const decisions = parseDecisions(material, places, orgIndex);
  const references = parseReferences(material, places, orgIndex);
  const dates = dateClaims(material.text).map(d => ({
    value: d.value, raw: d.raw, span: d.span,
    role: dateRoleFor(material.text, d.span.start, d.span.end) as DateClaimRole
  }));
  const refs: SourceRef[] = [];
  for (const g of grants) refs.push(...g.evidence);
  for (const w of withdrawals) refs.push(...w.evidence);
  for (const d of decisions) refs.push(...d.evidence);
  for (const r of references) refs.push(...r.evidence);
  if (joint) refs.push(...joint.evidence);
  return {
    materialId: material.id, kind: material.kind, contentHash: materialHash(material),
    issuers, joint, grants, withdrawals, decisions, references, dates,
    refs: [...new Map(refs.map(r => [r.document + ':' + r.role + ':' + r.span.start + ':' + r.span.end, r])).values()]
      .sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end)
  };
}

type DateClaimRole = import('./types.js').DateClaim['role'];
