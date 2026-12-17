// 入口になるジョブの先頭で呼ぶ。イベントを読んで入口を決め、このジョブが受け持つ入口なら go=true を書く。
// 使い方: node src/cli-route.ts <既定ブランチから取った config.yml のパス> <受け持つ入口をカンマ区切りで>
// (前は route という専用のジョブだったが、1 ジョブごとに 1 分切り上げで課金されるので、各ジョブの 1 ステップにした)
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { loadConfig } from './config.ts';
import { route } from './route.ts';

const eventName = process.env.GITHUB_EVENT_NAME ?? '';
const eventPath = process.env.GITHUB_EVENT_PATH ?? '';
const configPath = process.argv[2] ?? '.glaictory/config.yml';
const accept = (process.argv[3] ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const payload = eventPath && existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8')) : {};
const config = loadConfig(existsSync(configPath) ? readFileSync(configPath, 'utf8') : null);
const d = route(eventName, payload, config);
const go = d.entry !== 'skip' && (accept.length === 0 || accept.includes(d.entry));

const out = process.env.GITHUB_OUTPUT;
if (out) {
  appendFileSync(out, `entry=${d.entry}\nnumber=${d.number ?? ''}\ngo=${go}\n`);
  // 後のジョブが同じ設定を読めるように、JSON にして渡す
  appendFileSync(out, `config=${JSON.stringify(config)}\n`);
}
const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) {
  appendFileSync(
    summary,
    `### glaictory\n\n- イベント: \`${eventName}\`\n- 入口: **${d.entry}**${d.number ? ` (#${d.number})` : ''}\n- 理由: ${d.reason}\n- このジョブ: ${go ? '進む' : '何もしない'}\n`,
  );
}
console.log(JSON.stringify({ ...d, go }));
