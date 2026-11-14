import type { Candidate } from "./fetch";

export type Verdict = { id: number; match: boolean; summary?: string };

const DEFAULT_MODEL = "anthropic/claude-haiku-5-5";

export async function runPi(prompt: string, model?: string): Promise<string> {
  const args = [
    "pi", "-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills",
    "--no-prompt-templates", "--no-context-files", "--no-mcp", "--thinking", "off",
    "--model", model ?? DEFAULT_MODEL,
    prompt,
  ];
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`pi exited ${code}: ${err.slice(0, 500)}`);
  return out;
}

export type JudgeContext = {
  exclusions?: string[];
  positives?: { title: string; gist: string | null }[];
  negatives?: { title: string; gist: string | null }[];
};

const ex = (e: { title: string; gist: string | null }) => `- ${e.title}${e.gist ? ` — ${e.gist}` : ""}`;

export async function judge(
  topics: string[],
  items: Candidate[],
  model?: string,
  ctx: JudgeContext = {},
): Promise<Verdict[]> {
  const list = items
    .map((c, i) => `[${i}] ${c.title}${c.snippet ? ` — ${c.snippet}` : ""}\n    ${c.url}`)
    .join("\n");
  const extra = [
    ctx.exclusions?.length ? `Do NOT match articles that fall under these exclusions:\n${ctx.exclusions.map((t) => `- ${t}`).join("\n")}\n` : "",
    ctx.positives?.length ? `Articles the reader liked (similar articles should match):\n${ctx.positives.map(ex).join("\n")}\n` : "",
    ctx.negatives?.length ? `Articles the reader rejected (similar articles should NOT match):\n${ctx.negatives.map(ex).join("\n")}\n` : "",
  ].join("\n");
  const prompt = `You curate a reading list. Decide which articles are worth saving based ONLY on these topics of interest:
${topics.map((t) => `- ${t}`).join("\n")}

${extra}
Be selective: match only articles clearly relevant to a topic. You only see titles/snippets, so do not invent details.

Articles:
${list}

Respond with ONLY a JSON array (no prose, no code fences), one object per article:
{"id": <number>, "match": <boolean>, "summary": "<for matches only: 2-3 sentence summary of what the article likely covers and why it matches, in plain text>"}`;
  const raw = await runPi(prompt, model);
  const json = raw.match(/\[[\s\S]*\]/)?.[0];
  if (!json) throw new Error(`No JSON in LLM output: ${raw.slice(0, 300)}`);
  return JSON.parse(json) as Verdict[];
}

export type Lesson = {
  gist: string;
  action: "covered" | "add" | "revise" | "exclude" | "none";
  id?: string; // e.g. "L3" for revise
  text?: string;
};

export async function learn(
  kind: "recommend" | "reject",
  article: { title: string; url: string; body: string },
  topics: { id: string; text: string }[],
  exclusions: { id: string; text: string }[],
  model?: string,
): Promise<Lesson> {
  const rules =
    kind === "recommend"
      ? `The reader RECOMMENDED this article: they want more articles like it to be matched.
Choose one action:
- "covered": an existing topic already clearly matches it. No change.
- "revise": a LEARNED topic (id starting with "L") is close but too narrow; give "id" and a broadened "text" that still covers its old scope.
- "add": no topic covers it; give "text" for a new topic. (Also use "add" if the closest match is a CONFIG topic, id starting with "C", since those cannot be edited.)
Topic wording: one short phrase or sentence describing a theme, specific enough to filter but general enough that similar articles match. Do NOT use the article title or narrow details.`
      : `The reader REJECTED this article: they do not want articles like it.
Choose one action:
- "exclude": an existing topic is too broad and lets this kind of article through; give "text" for a short exclusion rule (e.g. "generic career advice listicles").
- "none": the topics already would not match it, or the rejection is not generalizable.`;
  const prompt = `You maintain the topic list for an automated reading-list curator.

Topics:
${topics.map((t) => `[${t.id}] ${t.text}`).join("\n") || "(none)"}

Exclusions:
${exclusions.map((t) => `[${t.id}] ${t.text}`).join("\n") || "(none)"}

${rules}

Article: ${article.title}
URL: ${article.url}
Text (may be truncated):
${article.body}

Respond with ONLY a JSON object (no prose, no code fences):
{"gist": "<one sentence on what the article is about>", "action": "<action>", "id": "<only for revise>", "text": "<only for add/revise/exclude>"}`;
  const raw = await runPi(prompt, model);
  const json = raw.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error(`No JSON in LLM output: ${raw.slice(0, 300)}`);
  return JSON.parse(json) as Lesson;
}
