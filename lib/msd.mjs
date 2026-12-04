import { xmlText } from './literature.mjs';

// Only human-medicine professional articles on the publisher's own site.
export function msdUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['msdmanuals.com', 'www.msdmanuals.com'].includes(url.hostname)
      || url.username || url.password || (url.port && url.port !== '443')) return null;
    const path = decodeURIComponent(url.pathname);
    if (!/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?professional\/.+\/.+/i.test(path)
      || /\/(resourcespages|pages-with-widgets|content|news)\//i.test(path)) return null;
    url.hash = ''; url.search = '';
    return url.href;
  } catch { return null; }
}

export function msdExcerpt(body, query) {
  if (!body || !['html', 'text'].includes(body.kind)) return '';
  let text = String(body.content || '');
  if (body.kind === 'html') {
    text = text.replace(/<(script|style|nav|header|footer|aside|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    text = /<(?:article|main)\b[^>]*>([\s\S]*?)<\/(?:article|main)>/i.exec(text)?.[1] || text;
    text = text.replace(/<\/(?:p|div|li|h[1-6]|section)>/gi, '\n');
  }
  const paragraphs = text.split(/\n+/).map((line) => xmlText(line)).filter((line) => line.length >= 25);
  const terms = [...new Set(String(query).toLowerCase().match(/[a-z][a-z-]{3,}/g) || [])];
  const scored = paragraphs.map((line, index) => ({ line, index, score: terms.filter((term) => line.toLowerCase().includes(term)).length }));
  const relevant = scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 8).sort((a, b) => a.index - b.index);
  // Never pass an unrelated navigation page off as clinical evidence.
  return relevant.map((item) => item.line).join('\n').slice(0, 2400);
}

export class MsdSearch {
  constructor() { this.cache = new Map(); }
  async search(web, query, signal) {
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
    if (typeof web?.search !== 'function' || typeof web?.fetch !== 'function') return { sources: [], error: 'MSD 检索需要 DSH 搜索和 fetch 服务' };
    const cached = this.cache.get(query);
    if (cached && Date.now() - cached.at < 300000) return { sources: cached.sources };
    const timeout = AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]);
    try {
      const found = await web.search({ query: `site:msdmanuals.com professional ${query}`, maxResults: 5 }, timeout);
      const hits = [...new Map((found?.sources || []).flatMap((source) => {
        const url = msdUrl(source?.url);
        return url ? [[url, { url, title: String(source.title || 'MSD 诊疗手册').slice(0, 200) }]] : [];
      })).values()].slice(0, 2);
      const results = await Promise.allSettled(hits.map(async (hit) => {
        const page = await web.fetch({ url: hit.url }, timeout);
        const url = msdUrl(page.url);
        if (!url || page.statusCode < 200 || page.statusCode >= 300) throw new Error('MSD 页面不可用');
        const snippet = msdExcerpt(page.body, query);
        if (snippet.length < 120) throw new Error('MSD 页面未抽取到足够相关正文');
        return { ...hit, url, snippet, provider: 'msd', evidenceLevel: 'webpage-excerpt', partial: true, fetchedAt: new Date().toISOString() };
      }));
      if (signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
      const sources = results.filter((item) => item.status === 'fulfilled').map((item) => item.value);
      const blocked = results.some((item) => item.status === 'rejected' && item.reason?.code === 'WEB_BLOCKED_URL');
      if (!sources.length) return { sources, error: blocked ? 'DSH fetch 拒绝 MSD 地址，请检查 DNS 是否解析为非公网 IP' : 'MSD 未取得可用专业版正文' };
      this.cache.set(query, { at: Date.now(), sources });
      if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value);
      return { sources };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { sources: [], error: `MSD 检索不可用：${error.message}` };
    }
  }
}
