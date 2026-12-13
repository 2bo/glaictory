// 設定ファイル用の小さな YAML 読み取り。依存を増やさないために自前で持つ。
// 対応: コメント、入れ子のマップ (インデント)、`- 値` のリスト、`[a, b]` のインラインリスト、
// 引用符つき文字列、数値、真偽値、null。アンカー・複数行文字列・リスト内のマップは非対応。

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

type Line = { indent: number; text: string; no: number };

function stripComment(raw: string): string {
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(raw[i - 1] ?? ''))) {
      return raw.slice(0, i);
    }
  }
  return raw;
}

export function parseScalar(raw: string): YamlValue {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (inner === '') return [];
    return splitTopLevel(inner).map(parseScalar);
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let quote: string | null = null;
  let cur = '';
  for (const c of s) {
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

function splitKey(text: string, no: number): [string, string] {
  const m = /^("[^"]*"|'[^']*'|[^:]+?):(\s+|$)(.*)$/.exec(text);
  if (!m) throw new Error(`YAML ${no} 行目: "key: value" の形ではありません: ${text}`);
  const key = String(parseScalar(m[1] ?? ''));
  return [key, m[3] ?? ''];
}

function parseBlock(lines: Line[], start: number, indent: number): [YamlValue, number] {
  const first = lines[start];
  if (!first) return [null, start];
  if (first.text.startsWith('- ') || first.text === '-') {
    const list: YamlValue[] = [];
    let i = start;
    while (i < lines.length) {
      const l = lines[i] as Line;
      if (l.indent !== indent || !(l.text.startsWith('- ') || l.text === '-')) break;
      const rest = l.text.slice(1).trim();
      if (rest !== '' && /^[^"'[][^:]*:(\s|$)/.test(rest)) {
        throw new Error(`YAML ${l.no} 行目: リストの中のマップには対応していません`);
      }
      list.push(parseScalar(rest));
      i++;
    }
    return [list, i];
  }
  const map: { [key: string]: YamlValue } = {};
  let i = start;
  while (i < lines.length) {
    const l = lines[i] as Line;
    if (l.indent < indent) break;
    if (l.indent > indent) throw new Error(`YAML ${l.no} 行目: インデントがずれています`);
    const [key, rest] = splitKey(l.text, l.no);
    i++;
    if (rest.trim() === '') {
      const next = lines[i];
      if (next && next.indent > indent) {
        const [value, end] = parseBlock(lines, i, next.indent);
        map[key] = value;
        i = end;
      } else if (next && next.indent === indent && next.text.startsWith('- ')) {
        const [value, end] = parseBlock(lines, i, next.indent);
        map[key] = value;
        i = end;
      } else {
        map[key] = null;
      }
    } else {
      map[key] = parseScalar(rest);
    }
  }
  return [map, i];
}

export function parseYaml(src: string): YamlValue {
  const lines: Line[] = [];
  src.split(/\r?\n/).forEach((raw, idx) => {
    if (raw.includes('\t')) throw new Error(`YAML ${idx + 1} 行目: タブは使えません`);
    const text = stripComment(raw).trimEnd();
    if (text.trim() === '' || text.trim() === '---') return;
    const indent = text.length - text.trimStart().length;
    lines.push({ indent, text: text.trim(), no: idx + 1 });
  });
  if (lines.length === 0) return {};
  const [value] = parseBlock(lines, 0, (lines[0] as Line).indent);
  return value;
}
