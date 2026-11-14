import type { Logger } from "pino";
import { addLearned, hasFeedback, isSeen, learnedItems, record, recordFeedback, reviseLearned } from "./db";
import { get, strip } from "./fetch";
import { hasFullApiCredentials, InstapaperClient, type Bookmark } from "./instapaper";
import { learn } from "./llm";

export type FeedbackConfig = { recommendFolder?: string; rejectFolder?: string };

const MAX_PER_RUN = 25;

async function articleText(client: InstapaperClient, b: Bookmark): Promise<string> {
  let html = "";
  try { html = await client.getText(b.bookmark_id); } catch {}
  if (strip(html).length < 200) {
    try { html = await get(b.url); } catch {}
  }
  return strip(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")).slice(0, 12_000);
}

/**
 * Reads feedback from Instapaper and updates learned topics automatically:
 *  - "Recommend" folder  -> add/revise topics, store as positive example, archive
 *  - "Not interested"    -> add exclusion, store as negative example, archive
 *  - starred             -> positive example only (no topic edits)
 */
export async function learnFromInstapaper(
  cfg: FeedbackConfig,
  model: string | undefined,
  log: Logger,
  dryRun: boolean,
) {
  if (!hasFullApiCredentials()) {
    log.info("feedback: INSTAPAPER_CONSUMER_KEY/SECRET not set; skipping");
    return;
  }
  const client = await InstapaperClient.login();
  const folders: { title: string; kind: "recommend" | "reject" }[] = [
    { title: cfg.recommendFolder ?? "Recommend", kind: "recommend" },
    { title: cfg.rejectFolder ?? "Not interested", kind: "reject" },
  ];

  for (const f of folders) {
    const id = await client.ensureFolder(f.title);
    const items = await client.list(id, MAX_PER_RUN);
    if (!items.length) continue;
    log.info(`feedback: ${items.length} in "${f.title}"`);
    for (const b of items) {
      try {
        const topics = [
          ...cfgTopics.map((t, i) => ({ id: `C${i + 1}`, text: t })),
          ...learnedItems("topic").map((t) => ({ id: `L${t.id}`, text: t.text })),
        ];
        const exclusions = learnedItems("exclude").map((t) => ({ id: `X${t.id}`, text: t.text }));
        const body = await articleText(client, b);
        const lesson = await learn(f.kind, { title: b.title, url: b.url, body }, topics, exclusions, model);
        const text = lesson.text?.trim();
        let applied = lesson.action;
        if (lesson.action === "add" && text) {
          log.info(`TOPIC ${dryRun ? "WOULD ADD" : "ADDED"}: ${text}  (from ${b.url})`);
          if (!dryRun) addLearned("topic", text, b.url);
        } else if (lesson.action === "exclude" && text) {
          log.info(`EXCLUSION ${dryRun ? "WOULD ADD" : "ADDED"}: ${text}  (from ${b.url})`);
          if (!dryRun) addLearned("exclude", text, b.url);
        } else if (lesson.action === "revise" && text && lesson.id?.startsWith("L")) {
          const old = topics.find((t) => t.id === lesson.id)?.text;
          log.info(`TOPIC ${dryRun ? "WOULD REVISE" : "REVISED"}: "${old}" -> "${text}"  (from ${b.url})`);
          if (!dryRun) reviseLearned(Number(lesson.id.slice(1)), text);
        } else {
          applied = lesson.action === "covered" ? "covered" : "none";
          log.info(`feedback: no topic change for ${b.title} (${applied})`);
        }
        if (dryRun) continue;
        recordFeedback(b, f.kind, lesson.gist, applied);
        if (!isSeen(b.url)) record({ url: b.url, source: "feedback", title: b.title }, "baseline");
        await client.archive(b.bookmark_id);
      } catch (e) {
        log.error({ err: e, url: b.url }, "feedback failed"); // stays in folder; retried next run
      }
    }
  }

  // Starred articles: weak positive signal, used as few-shot examples only.
  const starred = (await client.list("starred", MAX_PER_RUN)).filter((b) => !hasFeedback(b.url));
  if (starred.length) log.info(`feedback: ${starred.length} new starred`);
  for (const b of starred) {
    if (dryRun) continue;
    recordFeedback(b, "star");
    if (!isSeen(b.url)) record({ url: b.url, source: "feedback", title: b.title }, "baseline");
  }
}

let cfgTopics: string[] = [];
export const setConfigTopics = (t: string[]) => { cfgTopics = t; };
