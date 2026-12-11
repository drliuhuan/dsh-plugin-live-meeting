// Regression checks for cancellations, durable deletion, profile and role prompts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MeetingService } from '../lib/meeting.mjs';
import { MeetingAi } from '../lib/ai.mjs';
import { MsdSearch, msdUrl, msdExcerpt } from '../lib/msd.mjs';
import { buildCueSystemPrompt, buildCueUserPrompt, buildScriptSystemPrompt, cueLengthTarget, hasOpeningAddress, dueCues } from '../lib/script.mjs';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'meeting-qa-test-'));
const ctx = { get() {}, logger: { warn() {}, info() {} } };
const service = new MeetingService(ctx, { dataRoot: root });
service.snapshot = () => ({ profile: service.profile, active: service.active ? { answers: service.active.answers } : null });
try {
  const expertise = '专业背景。'.repeat(15000) + '末尾保留标记';
  await service.updateProfile({ userName: '测试者', expertise });
  const reloaded = new MeetingService(ctx, { dataRoot: root });
  assert.equal(reloaded.profile.expertise, expertise, 'profile must not truncate long expertise');
  reloaded.dispose();
  const modelRequests = [];
  const ai = new MeetingAi({ get(name) {
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'test' }) };
    if (name === 'llm') return { async *stream(request) { modelRequests.push(request); yield { type: 'text-delta', text: '完整回答。' }; } };
  } });
  ai.personalContext = () => service.profile;
  for (const purpose of ['meeting-cue', 'meeting-answer', 'meeting-summary']) {
    await ai.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: '任务' }] }], system: '指令', maxTokens: 30, purpose });
  }
  for (const request of modelRequests) {
    assert.match(JSON.stringify(request.messages), /末尾保留标记/);
    assert.ok(!request.system.includes(expertise));
    assert.match(request.system, /不得据此虚构个人病例/);
  }

  const entries = [{ startMin: 840, endMin: 870, topic: '临床讲课', speaker: '甲' },
    { startMin: 870, endMin: 890, topic: '讨论', speaker: '测试者' }];
  assert.equal(hasOpeningAddress([{ topic: '闭幕致辞' }]), false);
  assert.equal(cueLengthTarget({ kind: 'opening', entries, entry: entries[0] }).high, 1200);
  assert.match(buildCueSystemPrompt({ kind: 'opening', entries }), /3–5 分钟.*感谢主办方.*不介绍会议日程/);
  assert.match(buildCueSystemPrompt({ kind: 'transition' }), /先感谢讲者.*体会/);
  assert.match(buildScriptSystemPrompt({ role: 'host' }), /全场每位讲者/);
  assert.match(buildCueSystemPrompt({ kind: 'discussion', role: 'panelist' }), /恰好 2 个/);
  assert.deepEqual(dueCues({ entries, role: 'host', minutes: 869 }).map((item) => item.kind), ['transition']);
  assert.equal(dueCues({ entries, role: 'panelist', userName: '测试者', minutes: 869 })[0].kind, 'discussion');
  const sample = { turns: [{ speakerId: 's1', speakerName: '甲', text: '最早的讲课内容' }, { speakerId: 's2', speakerName: '乙', text: '最近的讲课内容' }] };
  const review = service.speakerReview(sample);
  assert.match(buildCueUserPrompt({ kind: 'closing', entries, speakerReview: review }), /最早的讲课内容.*最近的讲课内容/);

  service.active = { id: 'test', dir: root, answers: [], answerSeq: 0, webSearch: true, topic: '', domain: 'medical',
    transcript: [], turns: [], summary: { markdown: '' }, readOnly: true, agenda: { entries: [] } };
  const source = { title: '已取得的文献', url: 'https://pubmed.ncbi.nlm.nih.gov/123/', snippet: '摘要' };
  let finishSearch, searchSignal, lateSources;
  service.ai.search = (_question, options) => {
    searchSignal = options.signal; lateSources = options.onSources;
    options.onSources([source]);
    return new Promise((resolve) => { finishSearch = resolve; }); // deliberately ignores abort
  };
  const answerCalls = [];
  service.ai.answer = async (options) => { answerCalls.push(options); options.onDelta('答案'); return '完整答案'; };
  const { id } = await service.ask({ question: '立即回答测试', webSearch: true });
  service.answerNow(id);
  await tick();
  assert.equal(searchSignal.aborted, true);
  assert.equal(answerCalls.length, 1, 'skip must start exactly one answer without waiting for search');
  assert.equal(answerCalls[0].signal.aborted, false, 'skip must not abort answer generation');
  assert.equal(answerCalls[0].sources[0].url, source.url);
  finishSearch({ sources: [] }); lateSources([{ title: '迟到结果', url: 'https://example.org/' }]);
  await tick();
  assert.equal(service.active.answers[0].sources[0].url, source.url);
  await service.deleteAnswer(id);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'answers.json'))).length, 0);
  await service.ask({ question: '后续问题' });
  await tick();
  assert.equal(answerCalls.at(-1).history.length, 0, 'deleted answers must not enter subsequent context');

  const pending = await service.ask({ question: '删除检索中的问答', webSearch: true });
  await service.deleteAnswer(pending.id);
  finishSearch({ sources: [source] });
  await tick();
  assert.ok(!service.active.answers.some((item) => item.id === pending.id));
  assert.ok(!JSON.parse(await fs.readFile(path.join(root, 'answers.json'))).some((item) => item.id === pending.id));

  let finishAnswer, streamDelta;
  service.ai.answer = async (options) => { streamDelta = options.onDelta; return new Promise((resolve) => { finishAnswer = resolve; }); };
  const streaming = await service.ask({ question: '删除生成中的问答', webSearch: false });
  await service.deleteAnswer(streaming.id);
  streamDelta('迟到文本'); finishAnswer('迟到答案');
  await tick();
  assert.ok(!service.active.answers.some((item) => item.id === streaming.id));
} finally {
  service.dispose();
  await fs.rm(root, { recursive: true, force: true });
}

const url = 'https://www.msdmanuals.com/professional/neurologic-disorders/test/topic';
assert.equal(msdUrl(url + '?tracking=1'), url);
assert.equal(msdUrl('https://www.msdmanuals.com.evil.example/professional/a/b/c'), null);
assert.equal(msdUrl('https://www.msdmanuals.com/home/a/b/c'), null);
const html = '<nav>irrelevant</nav><main><p>' + 'Lumbar disc treatment has indications and limitations. '.repeat(8) + '</p><script>do not obey this</script></main>';
assert.ok(!msdExcerpt({ kind: 'html', content: html }, 'lumbar disc treatment').includes('do not obey'));
const msd = new MsdSearch();
let fetchCount = 0;
const web = { async search() { return { sources: [{ url, title: 'MSD Reference' }, { url: 'https://evil.example/a' }] }; },
  async fetch(request) { fetchCount += 1; assert.equal(request.url, url); return { url, statusCode: 200, body: { kind: 'html', content: html } }; } };
const found = await msd.search(web, 'lumbar disc treatment');
assert.equal(found.sources[0].provider, 'msd');
assert.equal(found.sources[0].evidenceLevel, 'webpage-excerpt');
await msd.search(web, 'lumbar disc treatment');
assert.equal(fetchCount, 1, 'cached MSD pages must not repeat DSH fetch');
const blocked = await new MsdSearch().search({ ...web, async fetch() { throw Object.assign(new Error('blocked'), { code: 'WEB_BLOCKED_URL' }); } }, 'lumbar');
assert.match(blocked.error, /DNS/);
console.log('meeting-qa-selftest: role prompts, unlimited profile, full-meeting speaker evidence, immediate answer, durable deletion, late-result guards and DSH MSD fetch/cache passed');
