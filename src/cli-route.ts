// Actions の route ジョブから呼ぶ。イベントを読み、入口を GITHUB_OUTPUT に書く。
// 使い方: node src/cli-route.ts <対象リポジトリの .glaictory/config.yml のパス>
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { loadConfig } from './config.ts';
import { route } from './route.ts';

const eventName = process.env.GITHUB_EVENT_NAME ?? '';
const eventPath = process.env.GITHUB_EVENT_PATH ?? '';
const configPath = process.argv[2] ?? '.glaictory/config.yml';

const payload = eventPath && existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, 'utf8')) : {};
const config = loadConfig(existsSync(configPath) ? readFileSync(configPath, 'utf8') : null);
const d = route(eventName, payload, config);

const out = process.env.GITHUB_OUTPUT;
if (out) {
  appendFileSync(out, `entry=${d.entry}\nnumber=${d.number ?? ''}\n`);
  // 後のジョブが同じ設定を読めるように、JSON にして渡す
  appendFileSync(out, `config=${JSON.stringify(config)}\n`);
}
const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) {
  appendFileSync(summary, `### glaictory\n\n- イベント: \`${eventName}\`\n- 入口: **${d.entry}**${d.number ? ` (#${d.number})` : ''}\n- 理由: ${d.reason}\n`);
}
console.log(JSON.stringify(d));
