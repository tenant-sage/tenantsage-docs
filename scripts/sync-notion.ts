/**
 * sync-notion.ts
 * ---------------
 * Pulls documentation pages from Notion and writes them as MDX files
 * into the content/ directory for Next.js static generation.
 *
 * Usage:
 *   NOTION_TOKEN=xxx yarn sync-notion
 *
 * Environment variables (set as GitHub Actions secrets / repo vars):
 *   NOTION_TOKEN          — Notion integration token
 *   NOTION_DB_<SECTION>   — Notion database ID per section (PLATFORM,
 *                           GOVERNANCE, TECHNOLOGY, DEVELOPERS, RESOURCES).
 *                           Sections without an ID are skipped.
 *
 * Behaviour:
 *   - Fetches ALL Published pages (paginated, not just the first 100).
 *   - Renders every page in memory first; files on disk are only touched
 *     after a section has fetched and rendered successfully, so a failed
 *     sync never leaves a half-written or wiped section.
 *   - Removes stale files (unpublished / renamed / deleted in Notion), but
 *     ONLY files this script created (identified by a notionId in their
 *     frontmatter). Hand-written MDX in content/ is never deleted.
 *   - Exits non-zero on any error so CI fails instead of deploying stale docs.
 */

import * as fs from 'fs';
import * as path from 'path';
import { notion, n2m } from '../lib/notion';

const CONTENT_DIR = path.resolve(__dirname, '../content');

/** Map slug → Notion database ID (set these as repo vars or env vars) */
const DATABASES: Record<string, string | undefined> = {
  platform:   process.env.NOTION_DB_PLATFORM,
  governance: process.env.NOTION_DB_GOVERNANCE,
  technology: process.env.NOTION_DB_TECHNOLOGY,
  developers: process.env.NOTION_DB_DEVELOPERS,
  resources:  process.env.NOTION_DB_RESOURCES,
};

const slugify = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

/** Query every page of results, following Notion's 100-item pagination. */
async function fetchPublishedPages(databaseId: string): Promise<any[]> {
  const pages: any[] = [];
  let cursor: string | undefined;
  do {
    const res: any = await notion.databases.query({
      database_id: databaseId,
      start_cursor: cursor,
      page_size: 100,
      filter: { property: 'Status', select: { equals: 'Published' } },
      sorts: [{ property: 'Order', direction: 'ascending' }],
    });
    pages.push(...res.results.filter((r: any) => r.object === 'page'));
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
  } while (cursor);
  return pages;
}

async function syncSection(section: string, databaseId: string) {
  console.log(`\nSyncing: ${section} (db: ${databaseId})`);
  const dir = path.join(CONTENT_DIR, section);

  const pages = await fetchPublishedPages(databaseId);
  console.log(`  ${pages.length} published page(s)`);

  // 1. Render everything in memory. Any failure throws before disk is touched.
  const rendered = new Map<string, string>(); // filename → file contents
  for (const p of pages) {
    const title: string =
      (p.properties?.Name?.title ?? []).map((t: any) => t.plain_text).join('').trim() || p.id;
    const shortId = String(p.id).replace(/-/g, '').slice(0, 8);

    // Non-Latin titles (e.g. Thai) slugify to '' → fall back to the page id.
    // Duplicate titles get the id suffix so one page can't overwrite another.
    let slug = slugify(title) || shortId;
    if (rendered.has(`${slug}.mdx`)) slug = `${slug}-${shortId}`;

    const mdBlocks = await n2m.pageToMarkdown(p.id);
    const md = n2m.toMarkdownString(mdBlocks).parent;

    // JSON.stringify yields a valid double-quoted YAML string, so quotes or
    // backslashes in a title can't break the frontmatter.
    const frontmatter = [
      '---',
      `title: ${JSON.stringify(title)}`,
      `notionId: ${JSON.stringify(p.id)}`,
      `lastEdited: ${JSON.stringify(p.last_edited_time)}`,
      `version: ${JSON.stringify(p.properties?.Version?.rich_text?.[0]?.plain_text ?? '')}`,
      `status: ${JSON.stringify(p.properties?.Status?.select?.name ?? '')}`,
      '---',
    ].join('\n');

    rendered.set(`${slug}.mdx`, `${frontmatter}\n\n${md}`);
  }

  // 2. Write new/updated files.
  fs.mkdirSync(dir, { recursive: true });
  for (const [filename, contents] of rendered) {
    fs.writeFileSync(path.join(dir, filename), contents);
    console.log(`  ✓ ${filename}`);
  }

  // 3. Remove stale synced files (only ones this script created).
  for (const filename of fs.readdirSync(dir)) {
    if (!filename.endsWith('.mdx') || rendered.has(filename)) continue;
    const filepath = path.join(dir, filename);
    if (/^notionId:\s*"/m.test(fs.readFileSync(filepath, 'utf8'))) {
      fs.unlinkSync(filepath);
      console.log(`  ✗ removed stale ${filename}`);
    }
  }
}

async function main() {
  console.log('TenantSage Docs — Notion Sync');
  for (const [section, dbId] of Object.entries(DATABASES)) {
    if (!dbId) {
      console.log(`  Skipping ${section} (no NOTION_DB_${section.toUpperCase()} set)`);
      continue;
    }
    await syncSection(section, dbId);
  }
  console.log('\n✓ Sync complete.');
}

main().catch((err) => { console.error(err); process.exit(1); });
