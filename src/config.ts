// .glaictory/config.yml の読み込みと初期値。
import { parseYaml, type YamlValue } from './yaml.ts';

export type Labels = {
  design: string;
  build: string;
  buildOnly: string;
  review: string;
  reviewOnly: string;
};

export type Config = {
  labels: Labels;
  allowedActors: string[];
  fixHumanPrs: 'suggest' | 'push';
  executor: 'actions';
  models: { design: string; build: string; review: string };
  limits: { dailyJobs: number; reviewRounds: number; waitingForYouMax: number };
  autoMerge: {
    mode: 'observe' | 'on' | 'off';
    sizes: string[];
    maxLines: number;
    maxFiles: number;
    privateRepos: { maxLines: number; maxFiles: number };
    observeWeeks: number;
    maxReverts7d: number; // 直近 7 日で工場の PR の revert がこの数に達したら、自動マージを止める
  };
  denyPaths: string[];
  checks: string[];
};

export const DEFAULT_CONFIG: Config = {
  labels: {
    design: 'glaictory',
    build: 'glaictory:build',
    buildOnly: 'glaictory:build-only',
    review: 'glaictory:review',
    reviewOnly: 'glaictory:review-only',
  },
  allowedActors: [],
  fixHumanPrs: 'suggest',
  executor: 'actions',
  models: { design: 'sonnet', build: 'sonnet', review: 'opus' },
  limits: { dailyJobs: 4, reviewRounds: 3, waitingForYouMax: 3 },
  autoMerge: {
    mode: 'observe',
    sizes: ['S'],
    maxLines: 200,
    maxFiles: 10,
    privateRepos: { maxLines: 100, maxFiles: 5 },
    observeWeeks: 4,
    maxReverts7d: 2,
  },
  denyPaths: ['.github/**', '.glaictory/**', '**/*.lock', '**/migrations/**', '**/.env*'],
  checks: [],
};

type Obj = { [key: string]: YamlValue };

function obj(v: YamlValue | undefined): Obj {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function str(v: YamlValue | undefined, d: string): string {
  return typeof v === 'string' && v !== '' ? v : d;
}
function num(v: YamlValue | undefined, d: number): number {
  return typeof v === 'number' ? v : d;
}
function strs(v: YamlValue | undefined, d: string[]): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : d;
}
function oneOf<T extends string>(v: YamlValue | undefined, allowed: readonly T[], d: T, name: string): T {
  if (v === undefined || v === null) return d;
  if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
  throw new Error(`config: ${name} は ${allowed.join(' / ')} のどれかにしてください (今は ${String(v)})`);
}

export function loadConfig(src: string | null): Config {
  if (src === null || src.trim() === '') return DEFAULT_CONFIG;
  const root = obj(parseYaml(src));
  const d = DEFAULT_CONFIG;
  const labels = obj(root.labels);
  const review = obj(root.review);
  const models = obj(root.models);
  const limits = obj(root.limits);
  const am = obj(root.auto_merge);
  const pr = obj(am.private_repos);
  const executor = root.executor;
  if (executor !== undefined && executor !== null && executor !== 'actions') {
    throw new Error(`config: executor は今は actions だけです (今は ${String(executor)})`);
  }
  return {
    labels: {
      design: str(labels.design, d.labels.design),
      build: str(labels.build, d.labels.build),
      buildOnly: str(labels.build_only, d.labels.buildOnly),
      review: str(labels.review, d.labels.review),
      reviewOnly: str(labels.review_only, d.labels.reviewOnly),
    },
    allowedActors: strs(root.allowed_actors, d.allowedActors),
    fixHumanPrs: oneOf(review.fix_human_prs, ['suggest', 'push'] as const, d.fixHumanPrs, 'review.fix_human_prs'),
    executor: 'actions',
    models: {
      design: str(models.design, d.models.design),
      build: str(models.build, d.models.build),
      review: str(models.review, d.models.review),
    },
    limits: {
      dailyJobs: num(limits.daily_jobs, d.limits.dailyJobs),
      reviewRounds: num(limits.review_rounds, d.limits.reviewRounds),
      waitingForYouMax: num(limits.waiting_for_you_max, d.limits.waitingForYouMax),
    },
    autoMerge: {
      mode: oneOf(am.mode, ['observe', 'on', 'off'] as const, d.autoMerge.mode, 'auto_merge.mode'),
      sizes: strs(am.sizes, d.autoMerge.sizes),
      maxLines: num(am.max_lines, d.autoMerge.maxLines),
      maxFiles: num(am.max_files, d.autoMerge.maxFiles),
      privateRepos: {
        maxLines: num(pr.max_lines, d.autoMerge.privateRepos.maxLines),
        maxFiles: num(pr.max_files, d.autoMerge.privateRepos.maxFiles),
      },
      observeWeeks: num(am.observe_weeks, d.autoMerge.observeWeeks),
      maxReverts7d: num(am.max_reverts_7d, d.autoMerge.maxReverts7d),
    },
    denyPaths: strs(root.deny_paths, d.denyPaths),
    checks: strs(root.checks, d.checks),
  };
}
