import { mkdirSync, readFileSync } from "node:fs";
import pino from "pino";
import { addToInstapaper } from "./instapaper";
import { isSeen, learnedItems, recentExamples, isSourceInitialized, markSourceInitialized, record } from "./db";
import { fetchCandidates } from "./fetch";
import { judge } from "./llm";
import { learnFromInstapaper, setConfigTopics, type FeedbackConfig } from "./learn";

type Config = {
  topics: string[];
  model?: string;
  maxCandidatesPerSource?: number;
  feedback?: FeedbackConfig;
  sources: { name: string; url: string }[];
};

// Hard-paywalled sites whose articles can't be read in Instapaper; never judged or added.
const PAYWALLED_DOMAINS = ["ft.com", "bloomberg.com"];
const isPaywalled = (url: string) => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return PAYWALLED_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
};

mkdirSync("logs", { recursive: true });
const dryRun = process.argv.includes("--dry-run");
// Dry runs print to stdout only; they never touch the log file, DB or Instapaper.
const logger = pino(
  { timestamp: pino.stdTimeFunctions.isoTime },
  dryRun
    ? pino.destination(1)
    : pino.multistream([{ stream: process.stdout }, { stream: pino.destination({ dest: "logs/curator.log", sync: true }) }]),
);
const config = Bun.YAML.parse(readFileSync("config.yaml", "utf8")) as Config;
const max = config.maxCandidatesPerSource ?? 40;
let added = 0;

logger.info(`run start${dryRun ? " (dry run)" : ""}: ${config.sources.length} sources`);

setConfigTopics(config.topics);
try {
  await learnFromInstapaper(config.feedback ?? {}, config.model, logger, dryRun);
} catch (e) {
  logger.error({ err: e }, "feedback failed");
}
const topics = [...config.topics, ...learnedItems("topic").map((t) => t.text)];
const judgeCtx = {
  exclusions: learnedItems("exclude").map((t) => t.text),
  positives: recentExamples(true),
  negatives: recentExamples(false),
};

for (const src of config.sources) {
  try {
    const all = await fetchCandidates(src.url);
    if (!all.length) { logger.warn({ source: src.name }, "no articles found (JS-rendered or unparseable page?)"); continue; }
    let fresh = all.filter((c) => !isSeen(c.url) && !(c.legacyUrl && isSeen(c.legacyUrl)));

    if (!isSourceInitialized(src.url)) {
      if (!dryRun) {
        for (const c of all) record({ ...c, source: src.name }, "baseline");
        markSourceInitialized(src.url);
        logger.info(`[${src.name}] first run: marked ${all.length} existing articles as seen`);
        continue;
      }
      logger.info(`[${src.name}] not yet baselined; previewing against current articles`);
    }
    const paywalled = fresh.filter((c) => isPaywalled(c.url));
    if (paywalled.length) {
      if (!dryRun) for (const c of paywalled) record({ ...c, source: src.name }, "skipped", "paywalled domain");
      logger.info(`[${src.name}] skipped ${paywalled.length} paywalled articles`);
      fresh = fresh.filter((c) => !isPaywalled(c.url));
    }
    if (!fresh.length) { logger.info(`[${src.name}] no new articles`); continue; }

    // Newest first (stable: undated items keep feed order, which is usually newest first).
    fresh.sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
    const batch = fresh.slice(0, max);
    logger.info(`[${src.name}] ${fresh.length} new, judging ${batch.length}`);
    const verdicts = await judge(topics, batch, config.model, judgeCtx);
    const byId = new Map(verdicts.map((v) => [v.id, v]));

    for (const [i, c] of batch.entries()) {
      const v = byId.get(i);
      const item = { ...c, source: src.name };
      if (!v?.match) { if (!dryRun) record(item, "skipped"); continue; }
      const summary = v.summary?.trim() ?? "";
      try {
        if (dryRun) {
          logger.info({ source: src.name, title: c.title, url: c.url, summary }, "WOULD ADD");
        } else {
          await addToInstapaper(c.url, c.title, summary);
          record(item, "added", undefined, summary);
          logger.info({ source: src.name, title: c.title, url: c.url, summary }, "ADDED");
        }
        added++;
      } catch (e) {
        if (!dryRun) record(item, "error", String(e));
        logger.error({ err: e, source: src.name, url: c.url }, "failed to add article");
      }
    }
    // Articles beyond the cap stay unseen and are judged next run.
  } catch (e) {
    logger.error({ err: e, source: src.name }, "source failed");
  }
}
logger.info(`run end: ${added} ${dryRun ? "would be added (dry run)" : "added"}`);
