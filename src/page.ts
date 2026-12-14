// 設計ページ: issue artifact (embedded_html) として issue に付ける 1 枚の HTML。
// GitHub は HTML artifact を制限つきのサンドボックスで表示するので、外部を読まない単体の HTML にする。
// CSS は中に書き、図は Mermaid を SVG にして埋め込む。JS は使わない。
import type { CardData } from './design.ts';

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// `code` だけをコードにする。ほかは全部エスケープした文字
export function inline(s: string): string {
  return s
    .split(/(`[^`]*`)/)
    .map((p, i) => (i % 2 === 1 ? `<code>${esc(p.slice(1, -1))}</code>` : esc(p)))
    .join('');
}

// mermaid-cli の SVG は信用するが、念のため script と on* 属性と外部参照を落とす
export function safeSvg(svg: string): string {
  return svg
    .replace(/<\?xml[^>]*>/g, '')
    // mermaid-cli がアイコン用に埋め込む @font-face (base64 で 150KB 超) は図に要らない
    .replace(/@font-face\s*\{[^}]*\}/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, '')
    .replace(/(href|xlink:href)\s*=\s*("(?!#)[^"]*"|'(?!#)[^']*')/gi, '')
    .trim();
}

const STATE: Record<string, string> = { awaiting: '設計の確認待ち', approved: '承認済み', split: '大きすぎるので分割の提案' };
const LETTERS = ['A', 'B', 'C', 'D'];

export type PageMeta = { repo: string; number: number; title: string; svg?: string; cardUrl?: string };

export function renderPage(data: CardData, meta: PageMeta): string {
  const d = data.design;
  const li = (xs: string[]) => xs.map((x) => `<li>${inline(x)}</li>`).join('');
  const issueUrl = `https://github.com/${meta.repo}/issues/${meta.number}`;
  const section = (title: string, body: string) => `<section><h2>${title}</h2>${body}</section>`;
  const parts: string[] = [];

  if (d.questions.length > 0) {
    parts.push(
      section(
        '決めてほしいこと',
        d.questions
          .map(
            (q, i) =>
              `<div class="q"><h3>Q${i + 1}. ${inline(q.question)}</h3><ol class="opts">${q.options
                .map((o, j) => `<li${j === q.recommended ? ' class="rec"' : ''}><b>${LETTERS[j]}</b> ${inline(o)}${j === q.recommended ? ' <span class="tag">おすすめ</span>' : ''}</li>`)
                .join('')}</ol>${q.why ? `<p class="why">${inline(q.why)}</p>` : ''}</div>`,
          )
          .join(''),
      ),
    );
  }
  if (data.state === 'split' && d.split.length > 0) parts.push(section('分け方の案', `<ol>${li(d.split)}</ol>`));
  parts.push(section('受け入れ条件', `<ul class="check">${li(d.acceptance_criteria)}</ul>`));
  if (meta.svg) parts.push(section('図', `<figure class="fig">${safeSvg(meta.svg)}</figure>`));
  else if (d.mermaid) parts.push(section('図 (Mermaid)', `<pre>${esc(d.mermaid)}</pre>`));
  if (d.approach.length > 0) parts.push(section('手順', `<ol>${li(d.approach)}</ol>`));
  if (d.files.length > 0) parts.push(section('触るファイル', `<ul class="files">${d.files.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul>`));
  if (d.verify_commands.length > 0) parts.push(section('検証コマンド', `<pre>${esc(d.verify_commands.join('\n'))}</pre>`));
  if (d.risks.length > 0) parts.push(section('気をつけること', `<ul>${li(d.risks)}</ul>`));

  const reply =
    data.state === 'approved'
      ? `<p>${esc(data.approvedBy ?? '')} が ${esc(data.approvedAt ?? '')} に承認。受け入れ条件は固定した。</p>`
      : `<p>返事は <a href="${esc(meta.cardUrl ?? issueUrl)}">issue のコメント</a>で:</p><ul class="cmd">${
          data.state === 'awaiting' ? '<li><code>/glaictory approve</code> この設計で進める</li>' : ''
        }<li><code>/glaictory revise 直してほしいこと</code> やり直す</li></ul>`;

  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>#${meta.number} ${esc(meta.title)} の設計</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--ink:#1f2328;--mute:#59636e;--line:#d1d9e0;--soft:#f6f8fa;--acc:#0969da;--rec:#fff8c5}
@media(prefers-color-scheme:dark){:root{--bg:#0d1117;--ink:#e6edf3;--mute:#9198a1;--line:#3d444d;--soft:#151b23;--acc:#4493f8;--rec:#3a3000}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 -apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP","Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:20px 16px 48px}
header{border-bottom:1px solid var(--line);padding-bottom:14px;margin-bottom:8px}
.crumb{color:var(--mute);font-size:14px;margin:0}.crumb a{color:var(--acc)}
h1{font-size:clamp(22px,4vw,30px);line-height:1.3;margin:6px 0 10px}
.state{display:inline-block;font-size:13px;font-weight:600;padding:2px 10px;border-radius:999px;background:var(--acc);color:#fff;margin-right:6px}
.meta{color:var(--mute);font-size:14px}
.summary{font-size:17px;background:var(--soft);border-left:4px solid var(--acc);padding:12px 14px;border-radius:6px;margin:14px 0}
section{margin-top:26px}h2{font-size:19px;margin:0 0 8px;padding-bottom:4px;border-bottom:1px solid var(--line)}h3{font-size:16px;margin:12px 0 6px}
ul,ol{padding-left:1.4em;margin:6px 0}li{margin:4px 0}
.check{list-style:none;padding-left:0}.check li::before{content:"☐ ";color:var(--mute)}
.opts{list-style:none;padding-left:0}.opts li{border:1px solid var(--line);border-radius:6px;padding:8px 10px;margin:6px 0}.opts li.rec{background:var(--rec);border-color:#d4a72c}
.tag{font-size:12px;font-weight:700;color:#9a6700}.why{color:var(--mute);font-size:14px;margin:4px 0 0}
code{font:13.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}
pre{background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:12px;overflow-x:auto;font:13.5px/1.5 ui-monospace,Menlo,monospace}
.fig{margin:0;overflow-x:auto;background:#fff;border:1px solid var(--line);border-radius:6px;padding:10px}.fig svg{max-width:100%;height:auto;display:block;margin:0 auto}
.reply{margin-top:12px}.cmd{list-style:none;padding-left:0}.cmd li{margin:4px 0}
footer{margin-top:36px;color:var(--mute);font-size:13px}
</style></head><body><main>
<header>
<p class="crumb"><a href="${esc(issueUrl)}">${esc(meta.repo)}#${meta.number}</a> · glaictory 設計ページ</p>
<h1>${esc(meta.title)}</h1>
<span class="state">${STATE[data.state] ?? data.state}</span><span class="meta">大きさ ${d.size} · 設計 ${data.round} 回目</span>
<p class="summary">${inline(d.summary)}</p>
<div class="reply">${reply}</div>
</header>
${parts.join('\n')}
<footer>glaictory が設計役 (Claude) の出力から作ったページ。中身は issue の工場カードと同じ。</footer>
</main></body></html>
`;
}
