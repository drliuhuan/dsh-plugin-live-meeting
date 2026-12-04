// Public scholarly APIs. Only the compact search query is transmitted; never
// send meeting transcripts, participant lists or credentials to these services.
import { sleep } from './util.mjs';

const lanes = new Map();
async function scheduled(provider, signal, work) {
  const lane = lanes.get(provider) || { tail: Promise.resolve(), last: 0 };
  lanes.set(provider, lane);
  const task = lane.tail.catch(() => {}).then(async () => {
    await sleep(Math.max(0, (provider === 'arxiv' ? 3100 : 350) - (Date.now() - lane.last)), signal);
    lane.last = Date.now();
    return work();
  });
  lane.tail = task.catch(() => {});
  return task;
}

export function xmlText(value = '') {
  return value.replace(/<[^>]+>/g, ' ').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity) => {
    if (entity[0] === '#') {
      const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity.toLowerCase()];
  }).replace(/\s+/g, ' ').trim();
}
const field = (xml, tag) => xmlText(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(xml)?.[1] || '');

export function parsePubmed(xml) {
  return [...xml.matchAll(/<PubmedArticle(?:\s[^>]*)?>([\s\S]*?)<\/PubmedArticle>/gi)].flatMap((match) => {
    const article = match[1], pmid = field(article, 'PMID'), title = field(article, 'ArticleTitle');
    if (!/^\d+$/.test(pmid) || !title) return [];
    const abstract = [...article.matchAll(/<AbstractText(?:\s[^>]*)?>([\s\S]*?)<\/AbstractText>/gi)].map((item) => xmlText(item[1])).join(' ');
    const year = field(article, 'PubDate').match(/\b(?:19|20)\d{2}\b/)?.[0] || '';
    const types = [...article.matchAll(/<PublicationType(?:\s[^>]*)?>([\s\S]*?)<\/PublicationType>/gi)].map((item) => xmlText(item[1]));
    const retracted = types.some((type) => /retracted publication/i.test(type)) || /RefType=["']RetractionIn["']/i.test(article);
    return [{ title, url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`, pmid, year, provider: 'pubmed', evidenceLevel: abstract ? 'abstract' : 'citation',
      journal: field(article, 'Title'), publicationTypes: types, retracted,
      snippet: (abstract || '数据库未提供摘要；仅有题录信息，不能据此推断研究结果。').slice(0, 2400) }];
  });
}

export function parseArxiv(xml) {
  return [...xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)].flatMap((match) => {
    const entry = match[1], id = field(entry, 'id'), title = field(entry, 'title');
    const parsed = /^https?:\/\/(?:export\.)?arxiv\.org\/abs\/([\w.\/-]+)$/.exec(id);
    if (!parsed || !title || parsed[1] === 'errors') return [];
    return [{ title, url: `https://arxiv.org/abs/${parsed[1]}`, arxivId: parsed[1], provider: 'arxiv', preprint: true, evidenceLevel: 'abstract',
      year: field(entry, 'published').slice(0, 4), snippet: field(entry, 'summary').slice(0, 2400),
      authors: [...entry.matchAll(/<author>([\s\S]*?)<\/author>/gi)].map((item) => field(item[1], 'name')).slice(0, 4) }];
  });
}

export class LiteratureSearch {
  constructor(fetcher = globalThis.fetch) { this.fetcher = fetcher; this.cache = new Map(); }
  async request(provider, url, signal) {
    return scheduled(provider, signal, async () => {
      const response = await this.fetcher(url, { signal: AbortSignal.any([AbortSignal.timeout(12000), ...(signal ? [signal] : [])]),
        headers: { 'user-agent': 'dsh-plugin-live-meeting literature-search', accept: 'application/json, application/xml, text/xml' } });
      if (!response.ok) throw new Error(`${provider} HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > 2 * 1024 * 1024) throw new Error(`${provider} 响应过大`);
      return text;
    });
  }
  async search(provider, query, signal, options = {}) {
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
    const key = `${provider}:${Boolean(options.recent)}:${query}`, cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < 300000) return cached.sources.map((source) => ({ ...source }));
    let sources;
    if (provider === 'pubmed') {
      const url = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi');
      url.search = new URLSearchParams({ db: 'pubmed', term: query, retmode: 'json', retmax: '6', sort: options.recent ? 'pub_date' : 'relevance', tool: 'dsh-live-meeting' });
      const result = JSON.parse(await this.request(provider, url, signal));
      if (result.error || result.esearchresult?.ERROR) throw new Error('PubMed 检索请求无效');
      const ids = (result.esearchresult?.idlist || []).filter((id) => /^\d+$/.test(id)).slice(0, 6);
      if (!ids.length) return [];
      const fetchUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi');
      fetchUrl.search = new URLSearchParams({ db: 'pubmed', id: ids.join(','), retmode: 'xml', tool: 'dsh-live-meeting' });
      sources = parsePubmed(await this.request(provider, fetchUrl, signal));
      if (!/retract|撤稿/i.test(query)) sources = sources.filter((source) => !source.retracted);
    } else if (provider === 'arxiv') {
      const url = new URL('https://export.arxiv.org/api/query');
      // Quote only search terms; do not interpret model/user input as API syntax.
      const terms = query.match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu)?.slice(0, 14) || [];
      if (!terms.length) return [];
      url.search = new URLSearchParams({ search_query: terms.map((term) => `all:"${term}"`).join(' AND '), max_results: '6', sortBy: options.recent ? 'submittedDate' : 'relevance', sortOrder: 'descending' });
      const xml = await this.request(provider, url, signal);
      if (/<id>https?:\/\/arxiv\.org\/api\/errors/i.test(xml)) throw new Error('arXiv 检索请求无效');
      sources = parseArxiv(xml);
    } else throw new Error('未知文献数据库');
    const unique = [...new Map(sources.map((source) => [source.url, source])).values()].slice(0, 5);
    this.cache.set(key, { at: Date.now(), sources: unique });
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value);
    return unique.map((source) => ({ ...source }));
  }
}
