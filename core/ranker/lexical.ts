import type { Db } from "../db";

export interface LexicalHit {
  doc_id: string;
  entity: string;
  entity_id: string;
  title: string;
  text: string;
  /** Higher is better. FTS5 bm25() is negated so callers can sort descending. */
  score: number;
}

// Chinese, Japanese and Korean script. These languages do not put spaces between words, and
// FTS5's default tokenizer keeps a whole run of these characters as ONE token, so neither a
// word inside a title nor a two-character word could be found. Each run is also indexed as
// its single characters and overlapping character pairs; a query is matched by its pairs.
const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const CJK_RUN = new RegExp(`[${CJK}]+`, "gu");
const CJK_EDGE = new RegExp(`(?<=[${CJK}])(?=[^${CJK}\\s])|(?<=[^${CJK}\\s])(?=[${CJK}])`, "gu");

function cjkGrams(run: string): string[] {
  const chars = [...run];
  if (chars.length === 1) return chars;
  const pairs: string[] = [];
  for (let i = 0; i + 1 < chars.length; i += 1) pairs.push(chars[i]! + chars[i + 1]!);
  return pairs;
}

/**
 * Text as written to the search index (search_docs keeps the original). Adds a space where
 * Chinese meets other text, so "修复queue" still yields "queue", and appends every run's single
 * characters and pairs. Text with none of these scripts is returned unchanged.
 */
export function indexText(text: string): string {
  const runs = text.match(CJK_RUN);
  if (!runs) return text;
  const grams = new Set<string>();
  for (const run of runs) {
    for (const char of run) grams.add(char);
    for (const pair of cjkGrams(run)) grams.add(pair);
  }
  return `${text.replace(CJK_EDGE, " ")}\n${[...grams].join(" ")}`;
}

export function hasCjk(text: string): boolean {
  return new RegExp(`[${CJK}]`, "u").test(text);
}

/** Quote tokens and AND them. Operators in the raw query are not passed through. */
export function ftsQuery(query: string): string | null {
  const lower = query.toLowerCase();
  const tokens = lower
    .replace(CJK_RUN, " ")
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length >= 2);
  for (const run of lower.match(CJK_RUN) ?? []) tokens.push(...cjkGrams(run));
  if (tokens.length === 0) return null;
  return [...new Set(tokens)].map((token) => `"${token}"`).join(" AND ");
}

export function searchLexical(db: Db, query: string, limit: number): LexicalHit[] {
  const match = ftsQuery(query);
  if (!match) return [];
  const rows = db.exec<{
    doc_id: string;
    entity: string;
    entity_id: string;
    title: string;
    text: string;
    rank: number;
  }>(
    // Ranking scores every matching document: measured at about 2 rows read per match
    // (selecting rowid alone does not change it). Tokens are ANDed, so multi-word queries
    // match few documents; a single very common word is the expensive case.
    `SELECT doc_id, entity, entity_id, title, text, bm25(search_fts) AS rank
     FROM search_fts
     WHERE search_fts MATCH ?
     ORDER BY rank
     LIMIT ?`,
    match,
    limit,
  );
  return rows.map((row) => ({
    doc_id: row.doc_id,
    entity: row.entity,
    entity_id: row.entity_id,
    title: row.title,
    text: row.text,
    score: Number((-row.rank).toFixed(6)),
  }));
}
