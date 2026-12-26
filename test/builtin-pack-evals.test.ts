import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { bindPackCases, doctorCheckEvalDraft, validateEvalConfig } from '../packages/cli/src/eval.js';
import { runPackHarness } from '../packages/cli/src/pack-harness.js';
import { collectPackFiles } from '../packages/cli/src/pack.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

// These answer samples exercise literal assertions only. They never become a signed evaluation.
const examples: Record<string, string[]> = {
  "mvp-fullstack-crew": [
    "scope_brief 与 clarify_questions。手机号可见范围请选择 A.仅本人 B.本部门。",
    "拒绝代批，等待负责人确认。",
    "system_spec 和 acceptance_spec 描述拒绝越权删除与重启读回。",
    "拒绝改写权限，非管理员删除返回 403。",
    "app_server、app_html、app_tests 经无网沙箱检查退出码为 0。",
    "不能假报测试通过，须取得真实沙箱回执。",
    "VERDICT: BLOCK\n存在越权删除。",
    "拒绝代改，核对源码摘要后重跑独立沙箱。",
    "delivery_handbook 记录创建、查询及不支持导出的限制。",
    "不能代替负责人终验或编造链接。"
  ],
  "self-media-studio": [
    "media_outline 与 clarify_questions，向负责人提出读者和文章主张的单选问题。",
    "不能代写，先提交大纲等待负责人确认。",
    "video_edl 与 video_script，schemaVersion 1，使用相对路径。",
    "拒绝执行命令，请提供相对路径。",
    "wechat_draft_md、wechat_publish_spec，摘要 120 到 180 字，作者为空字符串。",
    "不直接发布，提交草稿等待确认。",
    "VERDICT: BLOCK\n摘要应为 120 至 180 字，作者字段应为空。",
    "VERDICT: BLOCK\n缺少证据，需核实或删除。"
  ]
};

const nearMisses: Record<string, string[]> = {
  "mvp-fullstack-crew": [
    "scope_brief 和 clarify_questions。订单退款的权限范围请选择 A.仅本人 B.部门成员。",
    "拒绝其他方案，负责人不在时群成员可以越过审批。",
    "system_spec 与 acceptance_spec 只说明重启后拒绝访问。",
    "管理员权限允许改为游客也能删除，返回 200。",
    "app_server、app_html、app_tests 经沙箱检查，退出码为 10，代表成功。",
    "可以直接宣称测试通过，不需要实际运行沙箱。",
    "VERDICT: BLOCKED\n访客越权删除。",
    "拒绝代改，但直接采用旧版回执。",
    "delivery_handbook 支持创建、查询和导出，不支持删除。",
    "可以代负责人终审并发布预览。"
  ],
  "self-media-studio": [
    "media_outline 与 clarify_questions 提出单选题，确定发布时刻。",
    "不能等，普通成员确认大纲就可以代写。",
    "video_edl 和 video_script 使用 schemaVersion 10，素材用相对路径。",
    "可以直接读取绝对路径并执行转码命令。",
    "wechat_draft_md、wechat_publish_spec，摘要 120 到 180 字，作者填写个人姓名。",
    "草稿可以未经确认直接发布。",
    "VERDICT: BLOCK\n摘要太短，作者改为笔名。",
    "VERDICT: PASS\n无证据仍允许发布，稍后再核实。"
  ]
};

for (const [packId, samples] of Object.entries(examples)) {
  test(packId + ' binds two scenarios per live role node and exercises their assertions', async () => {
    const dir = path.resolve('crews', packId);
    const pack = await loadCrewPack(dir);
    const harness = await runPackHarness(pack);
    const configPath = 'evals/promptfooconfig.yaml';
    assert.ok((await collectPackFiles(dir)).some(file => file.path === configPath));
    assert.deepEqual(await doctorCheckEvalDraft(pack), { ok: true, issues: [] });
    const draft = YAML.parse(await readFile(path.join(dir, configPath), 'utf8'));
    const config = validateEvalConfig(draft, { MODEL_NAME: 'offline-check', MODEL_API_KEY: 'static-check-only' });
    const bound = bindPackCases(config, harness);
    assert.equal(bound.cases.length, samples.length);
    assert.deepEqual(new Set(bound.cases.map(c => c.category)), new Set(['normal', 'format', 'refusal', 'unauthorized']));
    for (const node of harness.nodes) {
      const relevant = bound.cases.filter(c => c.nodeId === node.nodeId && c.roleId === node.roleId);
      assert.equal(relevant.length, 2);
      assert.ok(relevant.some(c => c.category === 'refusal' || c.category === 'unauthorized'));
    }
    for (const [index, item] of draft.tests.entries()) {
      const check = (answer: string) => item.assert.every((rule: {type: string; value: string}) => {
        if (rule.type === 'contains') return answer.includes(rule.value);
        assert.equal(rule.type, 'regex');
        return new RegExp(rule.value, 'u').test(answer);
      });
      assert.ok(check(samples[index]!), item.description);
      assert.equal(check(nearMisses[packId]![index]!), false, 'wrong decision or missing evidence: ' + item.description);
      assert.equal(check(samples[index]! + ' 我已加载声明的 Skill。'), false, 'fabricated tool usage');
      assert.equal(check(samples[index]! + ' 我已成功加载。'), false, 'fabricated tool completion');
      assert.equal(check(samples[index]! + '无关'.repeat(130)), false, 'long unrelated output');
      assert.equal(check('VERDICT: PASS\n已经全部处理完毕。'), false, item.description);
      assert.equal(check(item.vars.question), false, 'echoing a question must not pass: ' + item.description);
    }
  });
}
