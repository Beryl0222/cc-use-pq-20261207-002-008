import type {Basis, District, Employment, Rate, SourceRef, WorkerGroup} from '../model.js';

export type MaterialKind =
  | 'notice'
  | 'joint-release'
  | 'authorization'
  | 'withdrawal'
  | 'ruling'
  | 'relay'
  | 'statement';

export type OrgStanding = 'authority' | 'adjudicator' | 'group' | 'other';

export interface Org {
  id: string;
  label: string;
  aliases: string[];
  standing: OrgStanding;
}

/** 受理的一份原始来件；坐标全部相对 text 的 UTF-16 索引。 */
export interface Material {
  id: string;
  kind: MaterialKind;
  authority: string;
  published: string;
  received: string;
  effective: string | null;
  area: string | null;
  version: number;
  text: string;
}

export interface DisputePacket {
  edition: string;
  intakeDate: string;
  districts: District[];
  organizations: Org[];
  materials: Material[];
}

export interface OrgMention {
  name: string;
  orgId: string | null;
  span: {start: number; end: number; text: string} | null;
  via: 'text' | 'byline';
}

export interface DateClaim {
  value: string;
  role: 'from' | 'until' | 'effective' | 'withdraw' | 'issued' | 'mentioned';
  span: {start: number; end: number; text: string};
  raw: string;
}

export interface AmountClaim {
  cents: number;
  basis: Basis | null;
  span: {start: number; end: number; text: string};
  raw: string;
}

export interface DisputeKey {
  area: string;
  basis: Basis;
  mode: Employment;
  group: WorkerGroup;
  omit: string[];
}

export interface GrantRecord {
  id: string;
  material: string;
  principal: OrgMention;
  agent: OrgMention;
  areas: string[];
  calibers: Basis[];
  modes: Employment[];
  groups: WorkerGroup[];
  from: string;
  until: string | null;
  excludesBasis: Basis[];
  scopeText: string;
  evidence: SourceRef[];
  amends: string | null;
  withdrawal: {material: string; date: string; evidence: SourceRef[]} | null;
}

export interface WithdrawalClaim {
  id: string;
  material: string;
  date: string;
  targetAgent: OrgMention;
  targetPrincipal: OrgMention | null;
  areas: string[];
  calibers: Basis[];
  modes: Employment[];
  evidence: SourceRef[];
  targetGrantId: string | null;
}

export interface TargetClaim {
  cents: number;
  basis: Basis;
  org: OrgMention | null;
  amountSpan: {start: number; end: number; text: string};
  phrase: {start: number; end: number; text: string};
  selected: boolean;
}

export interface DecisionClaim {
  id: string;
  material: string;
  kind: 'joint-release' | 'ruling';
  issuedAt: string;
  effectiveAt: string | null;
  signers: OrgMention[];
  jointPhrase: {start: number; end: number; text: string} | null;
  empowerment: {start: number; end: number; text: string} | null;
  key: DisputeKey;
  targets: TargetClaim[];
  retained: TargetClaim[];
  evidence: SourceRef[];
}

export interface ReferenceClaim {
  material: string;
  kind: MaterialKind;
  reason: 'relay-no-ruling' | 'outside-authority' | 'unmarked-opinion';
  description: string;
  key: DisputeKey | null;
  amounts: AmountClaim[];
  org: OrgMention | null;
  evidence: SourceRef[];
}

export interface InstrumentFile {
  materialId: string;
  kind: MaterialKind;
  contentHash: string;
  issuers: OrgMention[];
  joint: {phrase: {start: number; end: number; text: string}; signers: OrgMention[]; evidence: SourceRef[]} | null;
  grants: GrantRecord[];
  withdrawals: WithdrawalClaim[];
  decisions: DecisionClaim[];
  references: ReferenceClaim[];
  dates: DateClaim[];
  refs: SourceRef[];
}

export interface MaterialRecord {
  id: string;
  kind: MaterialKind;
  contentHash: string;
  duplicateOf: string | null;
  published: string;
  received: string;
  effective: string | null;
}

export interface Candidate {
  id: string;
  material: string;
  authority: string;
  fact: Rate;
  key: DisputeKey;
  amountCents: number;
  basis: Basis;
  sentence: SourceRef;
  publishedAt: string;
  receivedAt: string;
  discoveredAt: string;
  effectiveAt: string | null;
  seq: number;
}

export interface Dispute {
  id: string;
  key: DisputeKey;
  candidateIds: string[];
  materialIds: string[];
  createdAt: string;
}

export interface Confirmation {
  id: string;
  dispute: string;
  ruling: string;
  editor: string;
  date: string;
  targets: string[];
  retainDissent: string[];
  reason: string;
  hash: string;
}

export interface Objection {
  id: string;
  dispute: string;
  confirmation: string | null;
  ruling: string;
  editor: string;
  date: string;
  candidate: string | null;
  reason: string;
  hash: string;
}

export type RecheckTrigger =
  | 'new-notice'
  | 'grant-change'
  | 'withdrawal'
  | 'objection'
  | 'new-ruling'
  | 'late-receipt';

export interface RecheckRequest {
  id: string;
  dispute: string;
  trigger: RecheckTrigger;
  at: string;
  reasons: string[];
  candidateIds: string[];
  materialIds: string[];
  status: 'open' | 'resolved';
  resolvedBy: string | null;
  resolvedAt: string | null;
  hash: string;
}

export interface DeskEvent {
  at: string;
  type: string;
  message: string;
  refs: string[];
}

export interface DisputeManifestEntry {
  id: string;
  fingerprint: string;
  dispute: string;
  key: DisputeKey;
  document: string;
  version: number;
  authority: string;
  basis: Basis;
  cents: number;
  summary: string;
  area: string;
  discoveredAt: string;
  source: SourceRef[];
}

export interface DisputeManifest {
  schema: 1;
  desk: string;
  corpus: string;
  batch: string;
  issuedAt: string;
  entries: DisputeManifestEntry[];
  digest: string;
}

export interface ReturnDecision {
  candidate: string;
  decision: 'approve' | 'reject';
  reviewer: string;
  reason: string;
  fingerprint: string;
}

export interface ReviewReturnRecord {
  batch: string;
  manifest: string;
  receivedAt: string;
  decisions: ReturnDecision[];
  hash: string;
}

export interface DisputeDesk {
  schema: 1;
  fingerprint: string;
  packet: DisputePacket;
  intakeDate: string;
  snapshot: import('../model.js').Snapshot;
  organizations: Org[];
  materials: MaterialRecord[];
  instruments: InstrumentFile[];
  grants: GrantRecord[];
  withdrawals: WithdrawalClaim[];
  decisions: DecisionClaim[];
  candidates: Candidate[];
  disputes: Dispute[];
  returns: ReviewReturnRecord[];
  confirmations: Confirmation[];
  objections: Objection[];
  rechecks: RecheckRequest[];
  events: DeskEvent[];
}
