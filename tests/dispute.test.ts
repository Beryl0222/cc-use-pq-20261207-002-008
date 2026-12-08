import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {buildDisputeDesk, readDesk, ingestDispute} from '../src/dispute/desk.js';
import {disputeQueue, disputeHistory, stateAt} from '../src/dispute/report.js';
import {disputeManifest, receiveDispute, confirmRuling, fileObjection} from '../src/dispute/review.js';
import {grantCoversKey} from '../src/dispute/key.js';
import {Places} from '../src/core/corpus.js';
import {answer} from '../src/resolve/decision.js';
import type {DisputeDesk} from '../src/dispute/types.js';

async function fixture<T = unknown>(name: string): Promise<T> {
  return JSON.parse(await readFile(resolve('fixtures', name + '.json'), 'utf8')) as T;
}
async function demoDesk(): Promise<DisputeDesk> {
  return buildDisputeDesk(await fixture('dispute-demo'));
}

const DISTRICTS = [
  {id: 'mist', label: '雾岫市', aliases: ['雾岫'], parent: null},
  {id: 'lake', label: '泽桥区', aliases: ['泽桥'], parent: 'mist'}
];
function notice(id: string, text: string, authority = '某机构', area = 'mist', published = '2026-05-01') {
  return {id, kind: 'notice' as const, authority, published, received: published, area, text};
}
function packet(materials: unknown[], organizations: unknown[] = [], intakeDate = '2026-06-01') {
  return {edition: 'scratch-dispute', intakeDate, districts: DISTRICTS, organizations, materials};
}
const M_A = '一、雾岫市自2026年6月1日起正式施行\n月最低工资调整为2,200元/月。';
const M_B = '一、雾岫市自2026年6月1日起正式施行\n月最低工资调整为2,260元/月。';
const H_AGENT = '一、泽桥区自2026年5月1日起正式施行\n非全日制小时最低工资调整为23元/小时。';
const H_PRINCIPAL = '一、泽桥区自2026年5月1日起正式施行\n非全日制小时最低工资调整为24.50元/小时。';

test('样例包从原文识别联合签发、受托范围、起止、撤回、裁定与转引', async () => {
  const desk = await demoDesk();
  assert.equal(desk.packet.materials.length, 13);
  assert.equal(desk.materials.filter(m => m.duplicateOf).length, 1);
  assert.equal(desk.materials.find(m => m.id === 'ruling-mist-monthly-resend')?.duplicateOf, 'ruling-mist-monthly');
  assert.equal(desk.candidates.length, 5);
  assert.equal(desk.disputes.length, 2);

  const byMaterial = new Map(desk.candidates.map(c => [c.material, c]));
  assert.equal(byMaterial.get('notice-mist-monthly-a')!.amountCents, 220000);
  assert.equal(byMaterial.get('notice-mist-monthly-b')!.amountCents, 226000);
  assert.equal(byMaterial.get('notice-lake-hourly-agent')!.amountCents, 2300);
  assert.equal(byMaterial.get('notice-lake-hourly-principal')!.amountCents, 2450);
  assert.equal(byMaterial.get('notice-ridge-monthly')!.amountCents, 228000);

  const d1 = desk.disputes.find(d => d.key.area === 'mist' && d.key.basis === 'monthly')!;
  const d2 = desk.disputes.find(d => d.key.area === 'lake' && d.key.basis === 'hourly')!;
  assert.equal(d1.key.mode, 'all');
  assert.equal(d2.key.mode, 'part-time');

  // 联合签发：署名不能单凭 authority 字段，必须在正文找到双方
  const joint = desk.instruments.find(i => i.materialId === 'joint-mist-monthly')!;
  assert.equal(joint.joint?.phrase.text, '联合签发');
  assert.deepEqual(joint.joint!.signers.map(s => s.orgId).sort(), ['hrss-mist', 'wage-council']);
  assert.equal(joint.decisions.length, 0); // 联合说明明确“不替代裁定”，不产生决定

  // 委托书：主体、地区、口径、起止与月额排除均有原文坐标
  const grant = desk.grants.find(g => g.material === 'grant-lake-hourly')!;
  assert.equal(grant.agent.orgId, 'lake-desk');
  assert.equal(grant.principal.orgId, 'lake-bureau');
  assert.deepEqual(grant.areas, ['lake']);
  assert.deepEqual(grant.calibers, ['hourly']);
  assert.deepEqual(grant.modes, ['part-time']);
  assert.equal(grant.from, '2026-05-01');
  assert.equal(grant.until, '2026-12-31');
  assert.deepEqual(grant.excludesBasis, ['monthly']);
  assert.ok(grant.evidence.some(r => r.span.text.includes('不及于月最低工资')));
  assert.ok(grant.evidence.every(r => {
    const src = desk.packet.materials.find(m => m.id === r.document)!;
    return src.text.slice(r.span.start, r.span.end) === r.span.text;
  }));

  // 撤回配对到同主体同范围的委托
  const withdrawal = desk.withdrawals.find(w => w.material === 'withdraw-lake-grant')!;
  assert.equal(withdrawal.date, '2026-11-01');
  assert.equal(withdrawal.targetGrantId, grant.id);
  assert.equal(grant.withdrawal?.date, '2026-11-01');

  // 一份裁定聚合为一个决定，针对候选与保留意见分别落到具体数额/主体
  const ruling1 = desk.decisions.find(d => d.material === 'ruling-mist-monthly')!;
  assert.equal(desk.decisions.filter(d => d.material === 'ruling-mist-monthly').length, 1);
  assert.equal(ruling1.issuedAt, '2026-08-20');
  assert.equal(ruling1.effectiveAt, '2026-09-01');
  assert.equal(ruling1.targets.length, 1);
  assert.equal(ruling1.targets[0].cents, 220000);
  assert.equal(ruling1.targets[0].basis, 'monthly');
  assert.equal(ruling1.targets[0].org?.orgId, 'hrss-mist');
  assert.equal(ruling1.retained[0].cents, 226000);
  assert.equal(ruling1.retained[0].org?.orgId, 'wage-council');
  assert.ok(ruling1.empowerment?.text.includes('授权'));
  const inForce = stateAt(desk, d1, '2026-09-01').decisions
    .find(d => d.material === 'ruling-mist-monthly')!;
  assert.equal(inForce.inForce, true);
  assert.equal(inForce.authority.valid, true);
  assert.ok(inForce.authority.bases.some(b => b.type === 'adjudication' && b.valid));

  const future = desk.decisions.find(d => d.material === 'ruling-lake-hourly-future')!;
  assert.equal(future.effectiveAt, '2026-12-20');
  assert.equal(future.targets[0].cents, 2450);
  assert.equal(future.targets[0].org?.orgId, 'lake-bureau');
  assert.equal(future.retained[0].cents, 2300);
  assert.equal(future.retained[0].org?.orgId, 'lake-desk');

  // 转引与权限外说明只作参考，并挂到对得上的争议键
  const relay = desk.instruments.find(i => i.materialId === 'relay-mist-monthly-opinion')!.references[0];
  assert.equal(relay.reason, 'relay-no-ruling');
  assert.equal(relay.key?.area, 'mist');
  assert.equal(relay.key?.basis, 'monthly');
  const outside = desk.instruments.find(i => i.materialId === 'statement-agent-monthly')!.references[0];
  assert.equal(outside.reason, 'outside-authority');
  assert.equal(outside.key?.area, 'mist');
  assert.equal(outside.key?.basis, 'monthly');

  // 持久化回读重新计算并校验坐标与指纹
  const reread = readDesk(JSON.parse(JSON.stringify(desk)));
  assert.equal(reread.fingerprint, desk.fingerprint);
  assert.equal(reread.disputes.length, 2);
  assert.equal(reread.candidates.length, 5);
});

test('只有地区、口径、用工/人群主体全部对得上且数额不同才建立争议', () => {
  const sameKey = buildDisputeDesk(packet([notice('a', M_A), notice('b', M_B)]));
  assert.equal(sameKey.disputes.length, 1);
  assert.equal(sameKey.disputes[0].candidateIds.length, 2);

  // 口径不同：月额与小时各自成组，不互相争议
  const differentBasis = buildDisputeDesk(packet([
    notice('m', M_A),
    notice('h', '一、雾岫市自2026年6月1日起正式施行\n小时最低工资调整为21.50元/小时。', '某机构', 'mist')
  ]));
  assert.equal(differentBasis.disputes.length, 0);
  assert.equal(disputeQueue(differentBasis).settled.length, 2);

  // 地区不同
  const differentArea = buildDisputeDesk(packet([
    notice('m', M_A, '市机构', 'mist'),
    notice('l', '一、泽桥区自2026年6月1日起正式施行\n月最低工资调整为2,320元/月。', '区机构', 'lake')
  ]));
  assert.equal(differentArea.disputes.length, 0);

  // 用工形式不同（同为泽桥小时口径）
  const differentMode = buildDisputeDesk(packet([
    notice('p', H_AGENT, '泽桥办事组', 'lake'),
    notice('f', '一、泽桥区自2026年5月1日起正式施行\n全日制小时最低工资调整为25元/小时。', '泽桥区人社局', 'lake')
  ]));
  assert.equal(differentMode.disputes.length, 0);

  // 人群不同（试用期 vs 一般）
  const differentGroup = buildDisputeDesk(packet([
    notice('g', M_A),
    notice('prob', '一、雾岫市自2026年6月1日起正式施行\n试用期人员月最低工资调整为2,180元/月。')
  ]));
  assert.equal(differentGroup.disputes.length, 0);

  // 同范围同额重发不构成金额争议
  const sameAmount = buildDisputeDesk(packet([
    notice('a', M_A, '机构甲'), notice('a2', M_A, '机构乙')
  ]));
  assert.equal(sameAmount.disputes.length, 0);
  assert.equal(disputeQueue(sameAmount).settled[0].candidates.length, 2);
});

test('委托在指定地区时间口径内支撑候选，撤回与未生效裁定按案例日回读', async () => {
  const desk = await demoDesk();
  const d1 = desk.disputes.find(d => d.key.area === 'mist' && d.key.basis === 'monthly')!;
  const d2 = desk.disputes.find(d => d.key.area === 'lake' && d.key.basis === 'hourly')!;
  const agentId = desk.candidates.find(c => c.material === 'notice-lake-hourly-agent')!.id;
  const principalId = desk.candidates.find(c => c.material === 'notice-lake-hourly-principal')!.id;
  const grant = desk.grants[0];
  const places = new Places(desk.packet.districts);
  assert.equal(grantCoversKey(grant, d2.key, places), true);
  assert.equal(grantCoversKey(grant, d1.key, places), false);

  assert.equal(stateAt(desk, d2, '2026-06-01').status, 'authorized');
  assert.deepEqual(stateAt(desk, d2, '2026-06-01').resolvedCandidateIds, [agentId]);
  assert.equal(stateAt(desk, d2, '2026-10-31').status, 'authorized'); // 撤回生效日的前一日仍有效
  const withdrawn = stateAt(desk, d2, '2026-11-01');
  assert.equal(withdrawn.status, 'open');
  assert.equal(withdrawn.grants[0].state, 'withdrawn');

  const beforeFuture = stateAt(desk, d2, '2026-12-08');
  assert.equal(beforeFuture.status, 'open');
  assert.ok(beforeFuture.referenceOnly.some(r => r.material === 'ruling-lake-hourly-future' && r.reason === 'future-effective'));
  const afterFuture = stateAt(desk, d2, '2026-12-20');
  assert.equal(afterFuture.status, 'ruled');
  assert.deepEqual(afterFuture.resolvedCandidateIds, [principalId]);

  // D1 裁定生效前后
  assert.equal(stateAt(desk, d1, '2026-08-31').status, 'open');
  const ruledDay = stateAt(desk, d1, '2026-09-01');
  assert.equal(ruledDay.status, 'ruled');
  const bId = desk.candidates.find(c => c.material === 'notice-mist-monthly-b')!.id;
  assert.ok(ruledDay.dissentCandidateIds.includes(bId));
  assert.ok(ruledDay.referenceOnly.some(r => r.material === 'relay-mist-monthly-opinion'));
  assert.ok(ruledDay.referenceOnly.some(r => r.material === 'statement-agent-monthly'));
});

test('编辑确认必须声明裁定原文针对的候选，另一位编辑可异议，全程幂等', async () => {
  let desk = await demoDesk();
  const d1 = desk.disputes.find(d => d.key.area === 'mist' && d.key.basis === 'monthly')!;
  const A = desk.candidates.find(c => c.material === 'notice-mist-monthly-a')!.id;
  const B = desk.candidates.find(c => c.material === 'notice-mist-monthly-b')!.id;

  // 把裁定未针对的 B 声称为目标会被拒绝
  assert.throws(
    () => confirmRuling(desk, {dispute: d1.id, editor: '编辑甲', date: '2026-09-02', targets: [B], reason: '错认'}),
    /对不上/
  );

  const confirmed = confirmRuling(desk, {
    dispute: d1.id, editor: '编辑甲', date: '2026-09-02',
    targets: [A], retainDissent: [B], reason: '核对裁定原文“以2,200元/月为执行标准”及主体'
  });
  assert.equal(confirmed.receipt.replayed, false);
  desk = confirmed.desk;
  assert.equal(desk.confirmations.length, 1);
  assert.equal(stateAt(desk, d1, '2026-09-02').status, 'confirmed');

  // 完全相同的声明重放不产生新记录
  const replay = confirmRuling(desk, {
    dispute: d1.id, editor: '编辑甲', date: '2026-09-02',
    targets: [A], retainDissent: [B], reason: '核对裁定原文“以2,200元/月为执行标准”及主体'
  });
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.desk.confirmations.length, 1);

  // 原核对编辑不能对自己的确认提异议
  assert.throws(
    () => fileObjection(desk, {dispute: d1.id, editor: '编辑甲', date: '2026-09-03', reason: '自己异议'}),
    /另一位编辑/
  );

  const objected = fileObjection(desk, {
    dispute: d1.id, editor: '编辑乙', date: '2026-09-03', candidate: B,
    reason: '2,260 来件经联合渠道送达，裁定未说明不采纳的程序依据'
  });
  assert.equal(objected.receipt.replayed, false);
  desk = objected.desk;
  const view = stateAt(desk, d1, '2026-09-03');
  assert.equal(view.status, 'objected');
  assert.equal(view.latestObjection?.editor, '编辑乙');
  assert.ok(desk.rechecks.some(r => r.trigger === 'objection' && r.dispute === d1.id && r.status === 'open'));

  // 相同异议重放
  const objectionReplay = fileObjection(desk, {
    dispute: d1.id, editor: '编辑乙', date: '2026-09-03', candidate: B,
    reason: '2,260 来件经联合渠道送达，裁定未说明不采纳的程序依据'
  });
  assert.equal(objectionReplay.receipt.replayed, true);
  assert.equal(objectionReplay.desk.objections.length, 1);

  // 操作后的核对台仍可持久化回读
  const reread = readDesk(JSON.parse(JSON.stringify(desk)));
  assert.equal(reread.objections.length, 1);
  assert.equal(reread.confirmations.length, 1);
});

test('交接回单绑定候选指纹；迟来回单不能覆盖裁定后发现的候选', async () => {
  let desk = await demoDesk();
  const d1 = desk.disputes.find(d => d.key.area === 'mist' && d.key.basis === 'monthly')!;
  const A = desk.candidates.find(c => c.material === 'notice-mist-monthly-a')!.id;
  const B = desk.candidates.find(c => c.material === 'notice-mist-monthly-b')!.id;

  const sheet = disputeManifest(desk, {batch: 'h1-may', issuedAt: '2026-05-25', disputeIds: [d1.id]});
  assert.equal(sheet.entries.length, 2);
  assert.deepEqual(sheet.entries.map(e => e.id).sort(), [A, B].sort());

  const receipt = {
    batch: sheet.batch, manifest: sheet.digest, receivedAt: '2026-09-12',
    decisions: sheet.entries.map(e => ({candidate: e.id, decision: 'approve' as const, reviewer: '回单编辑', reason: '按原句核对'}))
  };
  const received = receiveDispute(desk, sheet, receipt);
  assert.equal(received.receipt.applied, 2);
  desk = received.desk;
  assert.equal(desk.snapshot.review.length, 2);
  const replay = receiveDispute(desk, sheet, receipt);
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.receipt.applied, 0);

  // 同一候选出现冲突结论整批拒绝
  const conflict = {
    ...receipt,
    decisions: receipt.decisions.map((d, i) => i === 0
      ? {...d, decision: 'reject' as const, reason: '改判'} : d)
  };
  assert.throws(() => receiveDispute(desk, sheet, conflict), /已有不同/);

  // 新候选 C 在裁定签发之后到达并并入 D1
  const latePacket = await fixture('dispute-late-candidate');
  const ingested = ingestDispute(desk, latePacket);
  desk = ingested.desk;
  const C = desk.candidates.find(c => c.material === 'notice-mist-monthly-c')!;
  assert.ok(C && C.discoveredAt > '2026-08-20');
  assert.deepEqual(ingested.affectedDisputes, [d1.id]);
  const d2 = desk.disputes.find(d => d.key.area === 'lake' && d.key.basis === 'hourly')!;
  assert.ok(ingested.untouchedDisputes.includes(d2.id));
  assert.ok(ingested.rechecks.some(r => r.reasons.some(text => text.includes('之后才发现') || text.includes('之后'))));

  // 增量受理后回单指纹重新盖章，整台仍可回读
  const reread = readDesk(JSON.parse(JSON.stringify(desk)));
  assert.equal(reread.returns.length, 1);
  assert.equal(reread.snapshot.review.length, 2);

  // 一份签发日期早于裁定的旧交接单若试图带上 C，按迟来回单规则拒绝
  const staleSheet = disputeManifest(desk, {batch: 'h2-stale', issuedAt: '2026-05-25', disputeIds: [d1.id]});
  const lateReturn = {
    batch: staleSheet.batch, manifest: staleSheet.digest, receivedAt: '2026-09-12',
    decisions: [{candidate: C.id, decision: 'approve' as const, reviewer: '迟回编辑', reason: '旧批次回单覆盖新候选'}]
  };
  try {
    receiveDispute(desk, staleSheet, lateReturn);
    assert.fail('应当拒绝迟来回单');
  } catch (error) {
    assert.equal((error as {code?: string}).code, 'receipt-late-candidate');
    assert.match((error as Error).message, /迟来的回单/);
  }

  // 交接范围之外的候选直接拒绝
  const outsideReturn = {
    batch: staleSheet.batch, manifest: staleSheet.digest,
    decisions: [{candidate: 'candidate-unknown', decision: 'approve' as const, reviewer: 'x', reason: 'y'}]
  };
  assert.throws(() => receiveDispute(desk, staleSheet, outsideReturn), /范围之外/);
});

test('增量受理解释补核，委托修改只重办受影响争议，重发不产生重复', async () => {
  let desk = await demoDesk();
  const d1 = desk.disputes.find(d => d.key.area === 'mist' && d.key.basis === 'monthly')!;
  const d2 = desk.disputes.find(d => d.key.area === 'lake' && d.key.basis === 'hourly')!;
  const rulingMaterial = desk.packet.materials.find(m => m.id === 'ruling-mist-monthly')!;

  // 同 id 重发裁定：去重，不新增决定
  const resendSameId = ingestDispute(desk, {materials: [rulingMaterial]});
  assert.equal(resendSameId.duplicates.length, 1);
  assert.equal(resendSameId.duplicates[0].reason, 'same-id');
  assert.equal(resendSameId.desk.decisions.filter(d => d.material === 'ruling-mist-monthly').length, 1);

  // 同内容换 id 重发：按内容哈希去重
  const grant = desk.packet.materials.find(m => m.id === 'grant-lake-hourly')!;
  const resendNewId = ingestDispute(desk, {materials: [{...grant, id: 'grant-lake-hourly-copy'}]});
  assert.equal(resendNewId.duplicates.length, 1);
  assert.equal(resendNewId.duplicates[0].reason, 'same-content');
  assert.equal(resendNewId.duplicates[0].duplicateOf, 'grant-lake-hourly');

  // 受托范围修改：只影响 D2，并给出修改后的起止与口径说明
  const amendment = {
    materials: [{
      id: 'grant-lake-hourly-v2', kind: 'authorization', authority: '泽桥区人力资源和社会保障局',
      published: '2026-12-01', received: '2026-12-02', area: 'lake',
      text: '委托书（范围修改）\n兹修改泽桥办事组受托范围：在泽桥区范围内，自2026年12月1日至2027年6月30日期间，代为发布非全日制小时最低工资口径。\n本修改仍不及于月最低工资。'
    }]
  };
  const amended = ingestDispute(desk, amendment);
  assert.deepEqual(amended.affectedDisputes, [d2.id]);
  assert.ok(amended.untouchedDisputes.includes(d1.id));
  const recheck = amended.rechecks[0];
  assert.equal(recheck.trigger, 'grant-change');
  assert.ok(recheck.reasons[0].includes('受托范围修改'));
  assert.ok(recheck.reasons[0].includes('2027-06-30'));
  const newGrant = amended.desk.grants.find(g => g.material === 'grant-lake-hourly-v2')!;
  assert.equal(newGrant.amends, desk.grants.find(g => g.material === 'grant-lake-hourly')!.id);
  assert.equal(newGrant.until, '2027-06-30');
  assert.equal(newGrant.excludesBasis.join(','), 'monthly');

  // 新通知触发 D1 补核的完整原因
  const late = await fixture('dispute-late-candidate');
  const withLate = ingestDispute(amended.desk, late);
  const cRecheck = withLate.rechecks.find(r => r.trigger === 'new-notice')!;
  assert.equal(cRecheck.dispute, d1.id);
  assert.ok(cRecheck.reasons.join(' ').includes('2150.00'));
  assert.ok(cRecheck.reasons.join(' ').includes('2026-08-20'));
  // 本次增量只影响 D1；D2 的委托修改补核已在上一次受理中建立并随台保留
  assert.deepEqual(withLate.affectedDisputes, [d1.id]);
  assert.ok(withLate.desk.rechecks.some(r => r.dispute === d2.id && r.trigger === 'grant-change'));
  assert.ok(withLate.desk.rechecks.some(r => r.dispute === d1.id && r.trigger === 'new-notice'));

  // 全部操作后回读一致
  const reread = readDesk(JSON.parse(JSON.stringify(withLate.desk)));
  assert.equal(reread.disputes.length, 2);
  assert.ok(reread.rechecks.length >= 2);
});

test('按日期区间回查争议状态分段', async () => {
  const desk = await demoDesk();
  const d1 = desk.disputes.find(d => d.key.area === 'mist' && d.key.basis === 'monthly')!;
  const d2 = desk.disputes.find(d => d.key.area === 'lake' && d.key.basis === 'hourly')!;

  const h1 = disputeHistory(desk, {dispute: d1.id, from: '2026-08-20', through: '2026-09-10'});
  assert.equal(h1.mode, 'range');
  if (h1.mode !== 'range') throw new Error('expected range history');
  const p1 = h1.disputes[0].periods.map(p => [p.from, p.through, p.status]);
  assert.deepEqual(p1, [
    ['2026-08-20', '2026-08-31', 'open'],
    ['2026-09-01', '2026-09-10', 'ruled']
  ]);

  const h2 = disputeHistory(desk, {dispute: d2.id, from: '2026-10-25', through: '2026-12-25'});
  assert.equal(h2.mode, 'range');
  if (h2.mode !== 'range') throw new Error('expected range history');
  const p2 = h2.disputes[0].periods.map(p => [p.from, p.through, p.status]);
  assert.deepEqual(p2, [
    ['2026-10-25', '2026-10-31', 'authorized'],
    ['2026-11-01', '2026-12-19', 'open'],
    ['2026-12-20', '2026-12-25', 'ruled']
  ]);

  const at = disputeHistory(desk, {dispute: d1.id, date: '2026-09-01'});
  assert.equal(at.mode, 'at');
  assert.equal(at.disputes[0].status, 'ruled');
});

test('争议期间没有分歧的口径仍可经核对后正常给出', async () => {
  let desk = await demoDesk();
  const ridge = desk.candidates.find(c => c.material === 'notice-ridge-monthly')!;
  const sheet = disputeManifest(desk, {batch: 'ridge', materialIds: ['notice-ridge-monthly']});
  assert.equal(sheet.entries[0].id, ridge.id);
  const receipt = {
    batch: sheet.batch, manifest: sheet.digest,
    decisions: [{candidate: ridge.id, decision: 'approve' as const, reviewer: '值班编辑', reason: '风岭月额单来源唯一'}]
  };
  desk = receiveDispute(desk, sheet, receipt).desk;
  const result = answer(desk.snapshot, {area: 'ridge', date: '2026-07-01', mode: 'full-time', group: 'general', basis: 'monthly'});
  assert.equal(result.rate.chosen?.cents, 228000);
  assert.equal(result.rate.chosen?.document, 'notice-ridge-monthly');

  // 队列始终把无分歧口径单列
  const queue = disputeQueue(desk);
  const settled = queue.settled.find(s => s.key.area === 'ridge')!;
  assert.equal(settled.amountCents, 228000);
  assert.equal(settled.candidates[0].review?.decision, 'approve');
});

test('CLI 回读文件与临时目录清理（集成入口由 acceptance 覆盖，这里验证 readDesk 拒绝篡改）', async () => {
  const desk = await demoDesk();
  const tampered = JSON.parse(JSON.stringify(desk)) as DisputeDesk;
  tampered.fingerprint = '0'.repeat(64);
  assert.throws(() => readDesk(tampered), /指纹/);
  const tmp = await mkdtemp(join(tmpdir(), 'dispute-test-'));
  try {
    await writeFile(join(tmp, 'desk.json'), JSON.stringify(desk));
    const reread = readDesk(JSON.parse(await readFile(join(tmp, 'desk.json'), 'utf8')));
    assert.equal(reread.schema, 1);
  } finally {
    await rm(tmp, {recursive: true});
  }
});
