import assert from 'node:assert/strict';
import { LiteratureSearch, parsePubmed, parseArxiv, xmlText } from '../lib/literature.mjs';
import { MeetingAi } from '../lib/ai.mjs';

const pubmed = `<PubmedArticleSet>
<PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Trial of <i>wound</i> care &amp; healing</ArticleTitle>
<Journal><Title>Example Journal</Title><JournalIssue><PubDate><Year>2024</Year></PubDate></JournalIssue></Journal>
<Abstract><AbstractText Label="RESULTS">Risk did not increase.</AbstractText><AbstractText>Small sample.</AbstractText></Abstract>
<PublicationTypeList><PublicationType>Randomized Controlled Trial</PublicationType></PublicationTypeList></Article></MedlineCitation></PubmedArticle>
<PubmedArticle><MedlineCitation><PMID>456</PMID><Article><ArticleTitle>Retracted article</ArticleTitle>
<PublicationTypeList><PublicationType>Retracted Publication</PublicationType></PublicationTypeList></Article></MedlineCitation></PubmedArticle>
</PubmedArticleSet>`;
const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2401.12345v2</id>
<title>Graph learning</title><published>2024-01-01T00:00:00Z</published><author><name>A. Example</name></author>
<summary>A benchmark with limitations.</summary></entry></feed>`;
assert.equal(xmlText('x &lt; y &#x3b1; &#946;'), 'x < y α β');
assert.equal(parsePubmed(pubmed)[0].year, '2024');
assert.match(parsePubmed(pubmed)[0].snippet, /did not increase.*Small sample/);
assert.equal(parsePubmed(pubmed)[1].retracted, true);
assert.equal(parseArxiv(atom)[0].preprint, true);
assert.equal(parseArxiv(atom)[0].url, 'https://arxiv.org/abs/2401.12345v2');
assert.equal(parseArxiv(atom.replace('http://arxiv.org', 'https://malicious.example')).length, 0);

const fetched = [];
const literature = new LiteratureSearch(async (url) => {
  fetched.push(new URL(url));
  if (String(url).includes('esearch')) return new Response(JSON.stringify({ esearchresult: { idlist: ['123', '456', 'bad-id'] } }));
  return new Response(String(url).includes('efetch') ? pubmed : atom);
});
const papers = await literature.search('pubmed', 'wound care');
assert.equal(papers.length, 1, 'retracted studies excluded from ordinary queries');
assert.equal(papers[0].pmid, '123');
assert.equal(fetched[0].searchParams.get('sort'), 'relevance');
assert.equal(fetched[1].searchParams.get('id'), '123,456');
await literature.search('pubmed', 'wound care');
assert.equal(fetched.length, 2, 'repeat query reuses cached metadata');
const arxiv = await literature.search('arxiv', 'graph neural networks');
assert.equal(arxiv[0].provider, 'arxiv');
assert.equal(fetched.at(-1).searchParams.get('search_query'), 'all:"graph" AND all:"neural" AND all:"networks"');
await literature.search('pubmed', 'wound care', undefined, { recent: true });
assert.equal(fetched.at(-2).searchParams.get('sort'), 'pub_date');
const abort = new AbortController(); abort.abort();
await assert.rejects(literature.search('pubmed', 'wound care', abort.signal), { code: 'ABORTED' });

const webRequests = [];
const ai = new MeetingAi({ get(name) { return name === 'web' ? { async search(request, signal) {
  webRequests.push({ ...request, signal });
  return { sources: [{ title: 'Web reference', url: 'https://example.org/reference', snippet: 'Relevant text.' }] };
} } : undefined; } });
let plans = 0;
ai.stream = async (request) => { plans += 1; assert.equal(request.purpose, 'meeting-search-query'); return { text: 'wound healing clinical trial' }; };
const databaseRequests = [];
ai.literature.search = async (provider, query) => { databaseRequests.push({ provider, query }); return provider === 'pubmed' ? papers : arxiv; };
assert.equal((await ai.search('创面修复有什么证据？', { domain: 'medical' })).provider, 'pubmed');
assert.equal((await ai.search('创面修复有什么证据？', { domain: 'medical' })).provider, 'pubmed');
assert.equal(plans, 1, 'repeated scholarly query does not repeat query planning');
assert.equal((await ai.search('图神经网络', { domain: 'tech' })).provider, 'arxiv');
assert.equal((await ai.search('比较两个市场', { domain: 'finance' })).provider, 'web');
assert.equal(webRequests.length, 1);
assert.equal(databaseRequests[0].query, 'wound healing clinical trial');
ai.msd.search = async () => ({ sources: [{ title: 'MSD clinical reference', url: 'https://www.msdmanuals.com/professional/a/b/c', provider: 'msd', snippet: 'Clinical reference excerpt.' }] });
const combined = await ai.search('医学参考资料综合', { domain: 'medical' });
assert.deepEqual(combined.sources.map((source) => source.provider), ['pubmed', 'msd']);
ai.msd.search = async () => ({ sources: [] });
ai.literature.search = async () => [];
const fallback = await ai.search('新的医学问题', { domain: 'medical' });
assert.match(fallback.error, /pubmed.*回退/);
assert.equal(fallback.provider, 'web');
ai.literature.search = async () => { throw new Error('network unavailable'); };
assert.match((await ai.search('不同的医学问题', { domain: 'medical' })).error, /network unavailable/);
ai.stream = async () => ({ text: '[NO_QUERY]' });
const beforeUnclear = webRequests.length;
assert.match((await ai.search('这个呢？', { domain: 'medical' })).error, /对象不明确/);
assert.equal(webRequests.length, beforeUnclear, 'ambiguous queries must not trigger broad fallback');
const beforeAbort = webRequests.length;
await assert.rejects(ai.search('取消检索', { domain: 'medical', signal: abort.signal }), { code: 'ABORTED' });
assert.equal(webRequests.length, beforeAbort);

// Retain publication metadata in the LLM request rather than disguising a
// preprint or a citation-only hit as reviewed full-text evidence.
let answerRequest;
ai.stream = async (request) => { answerRequest = request; return { text: '有范围限制的回答。' }; };
await ai.answer({ question: '证据是什么？', sources: arxiv, lines: [], domain: 'tech' });
assert.match(JSON.stringify(answerRequest.messages), /preprint.*true/);
assert.match(answerRequest.system, /不能宣称已经同行评审/);
console.log('literature-selftest: database routing, XML/Atom metadata, query planning/cache, retractions, fallback and cancellation passed');
