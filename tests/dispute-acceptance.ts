import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readJson} from '../src/storage/local.js';

function run<T>(...args: string[]): T {
  const raw = execFileSync(process.execPath, ['dist/src/cli.js', ...args], {
    encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe']
  });
  return JSON.parse(raw) as T;
}
function runFail(...args: string[]): {error: string; message: string} {
  try {
    run(...args);
    throw new Error('expected CLI failure');
  } catch (error) {
    const stderr = (error as {stderr?: Buffer | string}).stderr;
    const text = typeof stderr === 'string' ? stderr : stderr?.toString('utf8') ?? '';
    const line = text.trim().split('\n').at(-1)!;
    return JSON.parse(line) as {error: string; message: string};
  }
}
async function writeJson(path: string, value: unknown) {
  await writeFile(path, JSON.stringify(value), 'utf8');
}

const folder = await mkdtemp(join(tmpdir(), 'wage-dispute-accept-'));
try {
  const desk0 = join(folder, 'desk0.json');
  run('dispute-build', 'fixtures/dispute-demo.json', '--out', desk0);
  const queue = run<{
    counts: {disputes: number; duplicateMaterials: number; openRechecks: number};
    disputes: Array<{id: string; key: {area: string; basis: string}; status: string;
      awaitingConfirmation: boolean; amounts: string[]; openRechecks: unknown[]}>;
    rechecks: unknown[];
  }>('dispute-queue', desk0);
  assert.equal(queue.counts.disputes, 2);
  assert.equal(queue.counts.duplicateMaterials, 1);
  const d1 = queue.disputes.find(d => d.key.area === 'mist' && d.key.basis === 'monthly')!;
  const d2 = queue.disputes.find(d => d.key.area === 'lake' && d.key.basis === 'hourly')!;
  assert.equal(d1.status, 'ruled');
  assert.equal(d1.awaitingConfirmation, true);
  assert.equal(d2.status, 'open');

  const qBefore = join(folder, 'q-d1-before.json');
  await writeJson(qBefore, {dispute: d1.id, date: '2026-08-31'});
  const before = run<{dispute: {status: string}}>('dispute-show', desk0, qBefore);
  assert.equal(before.dispute.status, 'open');
  const qAfter = join(folder, 'q-d1-after.json');
  await writeJson(qAfter, {dispute: d1.id, date: '2026-09-01'});
  const after = run<{dispute: {status: string}}>('dispute-show', desk0, qAfter);
  assert.equal(after.dispute.status, 'ruled');

  // 裁定前批次 H1：交接 D1 的 A/B 两个候选并接收回单
  const sel1 = join(folder, 'sel1.json');
  await writeJson(sel1, {batch: 'h1-may', issuedAt: '2026-05-25', disputeIds: [d1.id]});
  const sheet1Path = join(folder, 'sheet1.json');
  run('dispute-manifest', desk0, sel1, '--out', sheet1Path);
  const sheet1 = await readJson(sheet1Path) as {
    batch: string; digest: string;
    entries: Array<{id: string; document: string}>;
  };
  assert.equal(sheet1.entries.length, 2);
  const aEntry = sheet1.entries.find(e => e.document === 'notice-mist-monthly-a')!;
  const bEntry = sheet1.entries.find(e => e.document === 'notice-mist-monthly-b')!;
  const ret1Path = join(folder, 'ret1.json');
  await writeJson(ret1Path, {
    batch: sheet1.batch, manifest: sheet1.digest, receivedAt: '2026-09-12',
    decisions: sheet1.entries.map(e => ({candidate: e.id, decision: 'approve', reviewer: '回单编辑', reason: '对照原句核对日期、地区与口径'}))
  });
  const desk1 = join(folder, 'desk1.json');
  const recv1 = run<{applied: number; replayed: boolean}>('dispute-receive', desk0, sheet1Path, ret1Path, '--out', desk1);
  assert.equal(recv1.applied, 2);
  assert.equal(recv1.replayed, false);
  const replay = run<{applied: number; replayed: boolean}>('dispute-receive', desk1, sheet1Path, ret1Path, '--out', join(folder, 'desk1-replay.json'));
  assert.equal(replay.replayed, true);
  assert.equal(replay.applied, 0);

  // 无分歧的风岭月额单独交接批准，争议期间照常出数
  const selR = join(folder, 'sel-ridge.json');
  await writeJson(selR, {batch: 'ridge-batch', materialIds: ['notice-ridge-monthly']});
  const sheetRPath = join(folder, 'sheet-ridge.json');
  run('dispute-manifest', desk1, selR, '--out', sheetRPath);
  const sheetR = await readJson(sheetRPath) as {batch: string; digest: string; entries: Array<{id: string}>};
  const retRPath = join(folder, 'ret-ridge.json');
  await writeJson(retRPath, {
    batch: sheetR.batch, manifest: sheetR.digest,
    decisions: sheetR.entries.map(e => ({candidate: e.id, decision: 'approve', reviewer: '值班编辑', reason: '风岭月额仅一个来源，无分歧'}))
  });
  const desk2 = join(folder, 'desk2.json');
  const recvR = run<{applied: number}>('dispute-receive', desk1, sheetRPath, retRPath, '--out', desk2);
  assert.equal(recvR.applied, 1);
  const caseRidge = join(folder, 'case-ridge.json');
  await writeJson(caseRidge, {area: 'ridge', date: '2026-07-01', mode: 'full-time', group: 'general', basis: 'monthly'});
  const caliber = run<{rate: {chosen: {cents: number; document: string} | null}}>('dispute-caliber', desk2, caseRidge);
  assert.equal(caliber.rate.chosen?.cents, 228000);
  assert.equal(caliber.rate.chosen?.document, 'notice-ridge-monthly');

  // 编辑甲声明裁定针对 A、保留 B
  const confPath = join(folder, 'conf.json');
  await writeJson(confPath, {
    dispute: d1.id, editor: '编辑甲', date: '2026-09-02',
    targets: [aEntry.id], retainDissent: [bEntry.id],
    reason: '裁定原文以2,200元/月为执行标准，针对市人社局候选；联合会2,260原句保留'
  });
  const desk3 = join(folder, 'desk3.json');
  const confirmed = run<{confirmation: string; replayed: boolean}>('dispute-confirm', desk2, confPath, '--out', desk3);
  assert.ok(confirmed.confirmation.startsWith('CF-'));
  assert.equal(confirmed.replayed, false);

  // 把裁定未针对的 B 声明为目标必须被拒
  const confBad = join(folder, 'conf-bad.json');
  await writeJson(confBad, {
    dispute: d1.id, editor: '编辑甲', date: '2026-09-02', targets: [bEntry.id], reason: '错认目标'
  });
  const bad = runFail('dispute-confirm', desk2, confBad);
  assert.equal(bad.error, 'ruling-target');

  // 另一位编辑乙提交异议
  const objPath = join(folder, 'obj.json');
  await writeJson(objPath, {
    dispute: d1.id, editor: '编辑乙', date: '2026-09-03', candidate: bEntry.id,
    reason: '2,260来件经联合发布渠道送达，裁定未说明不予采纳的程序依据'
  });
  const desk4 = join(folder, 'desk4.json');
  const objected = run<{objection: string; recheck: string}>('dispute-object', desk3, objPath, '--out', desk4);
  assert.ok(objected.objection.startsWith('OB-'));
  assert.ok(objected.recheck.startsWith('RC-'));
  const selfObj = join(folder, 'obj-self.json');
  await writeJson(selfObj, {dispute: d1.id, editor: '编辑甲', date: '2026-09-04', reason: '原编辑自异议'});
  assert.equal(runFail('dispute-object', desk3, selfObj).error, 'objection-editor');

  // 裁定之后才发现的新候选 C 增量受理，解释补核且只影响 D1
  const desk5 = join(folder, 'desk5.json');
  const ingested = run<{added: number; duplicates: number; rechecks: number; affectedDisputes: string[]}>
    ('dispute-ingest', desk4, 'fixtures/dispute-late-candidate.json', '--out', desk5);
  assert.equal(ingested.added, 1);
  assert.equal(ingested.rechecks, 1);
  assert.deepEqual(ingested.affectedDisputes, [d1.id]);

  const queue5 = run<{disputes: Array<{id: string; amounts: string[]; status: string}>; rechecks: Array<{trigger: string}>}>('dispute-queue', desk5);
  const d1q5 = queue5.disputes.find(d => d.id === d1.id)!;
  assert.ok(d1q5.amounts.includes('2150.00'));
  assert.ok(queue5.rechecks.some(r => r.trigger === 'new-notice'));

  // 旧批次交接单试图让迟来回单覆盖 C，被专门规则拦截
  const sel2 = join(folder, 'sel2.json');
  await writeJson(sel2, {batch: 'h2-stale', issuedAt: '2026-05-25', disputeIds: [d1.id]});
  const sheet2Path = join(folder, 'sheet2.json');
  run('dispute-manifest', desk5, sel2, '--out', sheet2Path);
  const sheet2 = await readJson(sheet2Path) as {batch: string; digest: string; entries: Array<{id: string; document: string}>};
  const cEntry = sheet2.entries.find(e => e.document === 'notice-mist-monthly-c')!;
  assert.ok(cEntry);
  const retLatePath = join(folder, 'ret-late.json');
  await writeJson(retLatePath, {
    batch: sheet2.batch, manifest: sheet2.digest, receivedAt: '2026-09-12',
    decisions: [{candidate: cEntry.id, decision: 'approve', reviewer: '迟回编辑', reason: '旧回单覆盖裁定后候选'}]
  });
  const lateError = runFail('dispute-receive', desk5, sheet2Path, retLatePath);
  assert.equal(lateError.error, 'receipt-late-candidate');
  assert.match(lateError.message, /迟来的回单/);

  // 同一份裁定重发（同 id）不产生重复裁定
  const demo = await readJson('fixtures/dispute-demo.json') as {materials: Array<Record<string, unknown>>};
  const resendPath = join(folder, 'resend.json');
  await writeJson(resendPath, {materials: [demo.materials.find(m => m.id === 'ruling-mist-monthly')]});
  const desk6 = join(folder, 'desk6.json');
  const resend = run<{duplicates: number}>('dispute-ingest', desk5, resendPath, '--out', desk6);
  assert.equal(resend.duplicates, 1);

  const showQ = join(folder, 'show6.json');
  await writeJson(showQ, {dispute: d1.id, date: '2026-12-08'});
  const show6 = run<{dispute: {
    decisions: Array<{material: string}>;
    candidates: Array<{material: string}>;
    referenceOnly: Array<{material: string; reason: string}>;
  }}>('dispute-show', desk6, showQ);
  assert.equal(show6.dispute.decisions.filter(d => d.material === 'ruling-mist-monthly').length, 1);
  assert.ok(show6.dispute.candidates.some(c => c.material === 'notice-mist-monthly-c'));
  assert.ok(show6.dispute.referenceOnly.some(r => r.material === 'relay-mist-monthly-opinion' && r.reason === 'relay-no-ruling'));
  assert.ok(show6.dispute.referenceOnly.some(r => r.material === 'statement-agent-monthly' && r.reason === 'outside-authority'));

  // D2 按日期回查：委托授权 → 撤回后争议 → 未来裁定生效
  const histQ = join(folder, 'hist-d2.json');
  await writeJson(histQ, {dispute: d2.id, from: '2026-10-25', through: '2026-12-25'});
  const hist = run<{disputes: Array<{periods: Array<{status: string}>}>}>('dispute-history', desk6, histQ);
  assert.deepEqual(hist.disputes[0].periods.map(p => p.status), ['authorized', 'open', 'ruled']);

  process.stdout.write(JSON.stringify({
    completed: '受理来源、争议形成、联合签发/受托/撤回识别、确认与异议、迟来回单拦截、增量补核、按日期回查',
    disputes: queue.counts.disputes,
    approvedRidge: caliber.rate.chosen?.cents,
    lateReceiptBlocked: lateError.error,
    d2Timeline: hist.disputes[0].periods.map(p => p.status)
  }) + '\n');
} finally {
  await rm(folder, {recursive: true, force: true});
}
