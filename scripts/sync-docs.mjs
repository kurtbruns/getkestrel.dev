#!/usr/bin/env node
/*
 * Docs ingestion (issue #3).
 *
 * Kestrel's setup guide is the single source of truth — it's also rendered
 * read-only inside the app. Rather than fork it into this repo, we sync it at
 * build time into a GITIGNORED content/docs/ tree, so no copy of that Markdown
 * is ever committed here.
 *
 * Two layouts, by the kestrel release pinned:
 *   - Sections (docs/README.md): the README is the landing page and the table of
 *     contents. Its H1 and intro head the /docs/ landing; each `##` heading is a
 *     section, with the paragraph under it as the section's blurb and a list of
 *     its pages, numbered when they are steps taken in order. Pages live in the
 *     section folders the README links (docs/get-started/deploy.md), and their
 *     slug is the file name, unique across sections. Releases before the one
 *     after v1.22.0 number the files (docs/get-started/02-deploy.md); the slug
 *     drops that NN- prefix, so both namings give the same URLs. Order comes
 *     only from the README's lists, never from a number in a file name, and a
 *     file no README lists is never a page.
 *     From kestrel 1.10.0 the docs are two sets, each with a README like that:
 *     Self-hosting (docs/README.md) at /docs/, and Publishing
 *     (docs/publishing/README.md, its pages beside it) at /docs/publishing/. A
 *     release without docs/publishing/ syncs Self-hosting alone.
 *   - Flat (docs/setup/NN-*.md): releases up to v1.2.0. Kept until the pin moves
 *     past them, so a sync of an older release still builds.
 *
 * The kestrel docs carry no Hugo front matter and derive their title from the
 * first `# H1`. This adds a light front-matter shim (title from the H1, weight
 * for order, the section and step for the landing) and strips the now-duplicated
 * H1, and it points the pages' relative links (`deploy.md#check-it`) at the
 * site's URLs — without editing the source Markdown. This shim is why we ingest
 * with a script rather than a Hugo Modules mount: a mount would carry the raw
 * Markdown, not this transform.
 *
 *   Source:  $KESTREL_DOCS_SRC (a kestrel checkout), default ~/Git/kestrel.
 *   Output:  content/docs/, and content/docs/publishing/  (gitignored)
 *            static/docs/, static/docs.md, static/llms*.txt, for agents  (gitignored)
 *   Also reads: assets/llms-intro.md, the pitch that heads llms.txt  (committed)
 *
 * For agents (issue #66), the same sync writes a Markdown copy of each page at its
 * URL plus .md (/docs/deploy/ → /docs/deploy.md, a set's landing /docs/publishing/
 * → /docs/publishing.md), with links between pages pointing at the other copies,
 * and an /llms.txt that lists them (and /llms-full.txt, all of them in one file).
 * llms.txt follows the READMEs: a `## Set: Section` per README section, with its
 * blurb and its list, numbered as the README numbers it (issue #100).
 * Hugo copies static/ into public/ as it is, so they move with the pin like the
 * HTML does, with no step of their own.
 *
 * Which kestrel to point at is decided outside this script, and the two paths
 * differ on purpose: CI/prod (ci.yml, deploy.yml) clone the release tag pinned
 * in .kestrel-version, so the live site only moves when that file is
 * bumped; local dev reads a local checkout (default ~/Git/kestrel, override
 * with $KESTREL_DOCS_SRC) so you can preview against uncommitted doc changes.
 *
 * If the source isn't present, this no-ops so the site still builds — just
 * without the /docs/ section. The Docs nav falls back to GitHub in that case
 * (see layouts/partials/header.html).
 *
 * If the source is present but the sync can't read the pages its READMEs list,
 * it exits non-zero, naming what it expected (see checkSets), so CI and deploy
 * fail instead of building a /docs/ with no pages.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = process.env.KESTREL_DOCS_SRC || join(homedir(), "Git", "kestrel");
const DOCS_DIR = join(SRC, "docs");
const INDEX = join(DOCS_DIR, "README.md");
const SETUP_DIR = join(DOCS_DIR, "setup");
const OUT = join(process.cwd(), "content", "docs");
// The Markdown copies and llms*.txt: static files Hugo copies into public/ as they are.
const STATIC = join(process.cwd(), "static");
const MD_OUT = join(STATIC, "docs");
const MD_FILES = ["docs.md", "llms.txt", "llms-full.txt"];

// The site's address and the release the docs document, from this repo (not the cwd, which
// gather-delta.mjs points at a scratch dir): the byline names the pin in .kestrel-version,
// as layouts/partials/docs-release.html does on the HTML pages.
const REPO = fileURLToPath(new URL("..", import.meta.url));
const readRepo = (name) => (existsSync(join(REPO, name)) ? readFileSync(join(REPO, name), "utf8") : "");
const tomlString = (key) => readRepo("hugo.toml").match(new RegExp(`^\\s*${key}\\s*=\\s*['"]([^'"]+)['"]`, "m"))?.[1];
const SITE = (tomlString("baseURL") ?? "https://getkestrel.dev/").replace(/\/$/, "");
const REPO_APP = tomlString("repoApp") ?? "https://github.com/kurtbruns/kestrel";
const TAG = readRepo(".kestrel-version").trim();
const BYLINE = TAG ? `*[Kestrel version ${TAG.replace(/^v/, "")}](${REPO_APP}/releases/tag/${TAG})*` : "";

if (!existsSync(INDEX) && !existsSync(SETUP_DIR)) {
  console.warn(`[sync-docs] no kestrel docs at ${DOCS_DIR} — skipping. Set KESTREL_DOCS_SRC to a checkout, or ignore (the site builds without /docs/).`);
  process.exit(0);
}

// content/docs is gitignored and fully owned by this script — rebuild it clean.
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
// So are the Markdown copies and llms*.txt; only the sections layout writes them again.
rmSync(MD_OUT, { recursive: true, force: true });
for (const name of MD_FILES) { rmSync(join(STATIC, name), { force: true }); }

const yamlEscape = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const firstH1 = (md, fallback) => {
  const m = md.match(/^\s{0,3}#\s+(.+?)\s*$/m);
  return m ? m[1].trim() : fallback;
};
// Drop the first H1 (it becomes the page title) and demote any remaining H1
// to H2, so a doc that uses `# Appendix` mid-body doesn't leave stray H1s that
// break the heading tree / Contents rail. Fence-aware: never touches a `#`
// comment inside a ``` / ~~~ code block.
function normalizeHeadings(md) {
  const out = [];
  let inFence = false, droppedTitle = false;
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; out.push(line); continue; }
    if (!inFence && /^\s{0,3}#\s+/.test(line)) {
      if (!droppedTitle) { droppedTitle = true; continue; }
      out.push(line.replace(/^(\s{0,3})#\s+/, "$1## "));
      continue;
    }
    out.push(line);
  }
  return out.join("\n").replace(/^\s+/, "");
}

// The first real paragraph, flattened to plain text — the blurb the /docs/
// index shows under each doc's title. Skips the title, headings, code fences,
// and any leading list/table/quote.
function firstPara(md) {
  const body = md.replace(/^\s{0,3}#\s+.*(\r?\n)+/, "");
  const para = [];
  let started = false, inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { if (started) break; inFence = !inFence; continue; }
    if (inFence) { continue; }
    if (/^\s*$/.test(line)) { if (started) break; else continue; }
    if (/^\s{0,3}#|^\s*[-*>|]/.test(line)) { if (started) break; else continue; }
    started = true; para.push(line.trim());
  }
  let text = para.join(" ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/\*([^*]*)\*/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  // It's also the page's meta description, so keep whole sentences that fit: a
  // search snippet that stops mid-thought reads as cut off. Only a first sentence
  // too long on its own gets an ellipsis.
  if (text.length > 160) {
    const ends = [...text.matchAll(/[.!?](?=\s+[A-Z]|$)/g)].map((m) => m.index + 1).filter((i) => i <= 160);
    text = ends.length ? text.slice(0, ends.at(-1)) : text.slice(0, 158).replace(/\s+\S*$/, "") + "…";
  }
  return text;
}

function write(name, { title, weight, body, extra = "" }) {
  const fm = [`title: "${yamlEscape(title)}"`, `weight: ${weight}`, extra].filter(Boolean).join("\n");
  writeFileSync(join(OUT, name), `---\n${fm}\n---\n\n${normalizeHeadings(body)}\n`);
}

// Flat layout (docs/setup/NN-*.md, releases up to v1.2.0). /docs/ is an index:
// each numbered step is its own page, with a `title` and a plain-text
// `description` (for the index card) in the front matter.
function syncFlat() {
  // /docs/ is an index: the overview becomes the section landing (_index) that
  // lists the docs, and each numbered step + the spec is its own page. A `title`
  // and a plain-text `description` (for the index card) go in the front matter.
  // The /docs/ landing: a short lede over the doc cards (the overview doc
  // itself becomes the first card, not the whole landing).
  writeFileSync(join(OUT, "_index.md"),
    `---\ntitle: "Documentation"\n---\n\nHow to take Kestrel from a cloned repo to a live newsletter — the run-once, out-of-band steps against your own Cloudflare account, DNS, and email provider.\n`);

  let count = 1;
  for (const file of readdirSync(SETUP_DIR).filter((f) => f.endsWith(".md")).sort()) {
    const md = readFileSync(join(SETUP_DIR, file), "utf8");
    const m = file.match(/^(\d+)-(.+)\.md$/);
    // +1 so the overview (00) isn't weight 0, which Hugo treats as unset and
    // sorts last. Numbering then runs 01…07 across the setup docs.
    const weight = m ? parseInt(m[1], 10) + 1 : 50;
    const slug = m ? m[2] : basename(file, ".md");
    const title = firstH1(md, slug);
    write(`${slug}.md`, { title, weight, body: md, extra: `description: "${yamlEscape(firstPara(md))}"` });
    count++;
  }
  return count;
}

// A page's path as its set's README links it: its section's folder, if the set
// has them, then the file (get-started/deploy.md, or name-your-publication.md in
// Publishing). Releases up to v1.22.0 number the file (get-started/02-deploy.md);
// the slug drops that optional NN- prefix, so both namings give the same slug, which
// is unique across both sets.
const PAGE_PATH = /^(?:[a-z0-9-]+\/)?(?:\d{2}-)?[a-z0-9-]+\.md$/;
const slugOf = (path) => basename(path, ".md").replace(/^\d{2}-/, "");
// A list item's link to a Markdown file in the set's own folder: what an index lists a
// page by. One that isn't a PAGE_PATH fails the sync rather than being dropped quietly.
// A set's README (a link to the other set's landing) isn't a page, and isn't flagged.
const LOCAL_MD = /^(?![a-z][a-z0-9+.-]*:|\/|\.\.\/)(?!(?:.*\/)?README\.md$)[^#?]+\.md$/i;

// The two sets of kestrel 1.10.0 and later, each with its own README: Self-hosting
// (docs/README.md) is the /docs/ landing, and Publishing (docs/publishing/README.md)
// is a section under it at /docs/publishing/. `name` labels the set's tab.
const SETS = [
  { name: "Self-hosting", dir: "", url: "/docs/" },
  { name: "Publishing", dir: "publishing", url: "/docs/publishing/" },
];

// A heading's anchor, as GitHub (and kestrel's API) make it: a section's id.
const anchor = (s) => s.toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");

/** Read a README: its title, its intro, and each section with its blurb, its
 *  numbering, and the pages it lists, in order. A section's `items` are every
 *  entry of its list, linked or not, as { text, href }: an index may list a step
 *  with no page of its own (href ""), and llms.txt keeps it, so its numbers match
 *  the README's. */
function readIndex(md) {
  let title = "";
  const intro = [];
  const sections = [];
  let inFence = false;
  // Whether the current section's list has begun. Its blurb ends there, at the first
  // item, linked or not: an index may list a step with no page of its own, and that
  // step is part of the list, not of the paragraph above it.
  let listed = false;
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; }
    if (inFence) { continue; }
    const cur = sections[sections.length - 1];
    let m;
    if (!title && (m = line.match(/^#\s+(.+?)\s*$/))) { title = m[1]; continue; }
    if ((m = line.match(/^##\s+(.+?)\s*$/))) {
      sections.push({ title: m[1], id: anchor(m[1]), blurb: [], numbered: false, pages: [], unread: [], items: [] });
      listed = false;
      continue;
    }
    const entry = cur && line.match(/^\s*(\d+\.|[-*])\s+(.*?)\s*$/);
    if (entry) {
      listed = true;
      cur.numbered = /\d/.test(entry[1]);
      const link = entry[2].match(/^\[([^\]]+)\]\(([^)]+)\)/);
      cur.items.push(link ? { text: link[1], href: link[2] } : { text: entry[2], href: "" });
    }
    const item = line.match(/^\s*(\d+\.|[-*])\s+.*?\]\(([^)]+)\)/);
    if (cur && item) {
      if (PAGE_PATH.test(item[2])) { cur.pages.push(item[2]); }
      else if (LOCAL_MD.test(item[2])) { cur.unread.push(item[2]); }
      continue;
    }
    if (cur) {
      if (!listed && (line.trim() || cur.blurb.length)) { cur.blurb.push(line); }
    } else if (title) {
      intro.push(line);
    }
  }
  const text = (lines) => lines.join("\n").trim();
  return { title, intro: text(intro), sections: sections.map((sec) => ({ ...sec, blurb: text(sec.blurb) })) };
}

/** Fail loudly when a set's README lists pages the sync can't make. Each of these
 *  would otherwise build a /docs/ quietly short of pages (as the rename of kestrel's
 *  docs files from NN-slug.md to slug.md did, when only the numbered names were read):
 *    - a list item links a Markdown file in the set's folder that isn't a page path;
 *    - a listed page's file is missing;
 *    - a section that lists pages, or a whole set, ends up with none;
 *    - two pages share a slug, so one would take the other's URL. */
function checkSets(sets) {
  const errors = [];
  const slugs = new Map();
  for (const set of sets) {
    const readme = posix.join("docs", set.dir, "README.md");
    for (const sec of set.index.sections) {
      for (const link of sec.unread) {
        errors.push(`${readme} lists ${link} under "${sec.title}", which isn't a page file name the sync reads (section/slug.md or section/NN-slug.md, lowercase).`);
      }
      const listed = sec.pages.length + sec.unread.length;
      const kept = set.pages.filter((p) => p.section === sec).length;
      if (listed && !kept) {
        errors.push(`${readme}: section "${sec.title}" lists ${listed} page(s) but none was synced.`);
      }
    }
    if (!set.pages.length) {
      errors.push(`${readme} (${set.name}) gave no pages: expected the pages its sections list.`);
    }
    for (const { path, slug } of set.pages) {
      if (!existsSync(join(DOCS_DIR, path))) {
        errors.push(`${readme} lists ${path}, but docs/${path} doesn't exist.`);
      }
      if (slugs.has(slug)) {
        errors.push(`docs/${path} and docs/${slugs.get(slug)} both have the slug "${slug}".`);
      }
      slugs.set(slug, path);
    }
  }
  if (errors.length) {
    for (const e of errors) { console.error(`[sync-docs] ${e}`); }
    console.error(`[sync-docs] failed: ${errors.length} problem(s) reading the docs at ${DOCS_DIR}.`);
    process.exit(1);
  }
}

/** Point relative links to another guide page or a set's README at the site's
 *  URLs, keeping any anchor: Hugo's heading ids follow GitHub's, as the app's do.
 *  `urls` maps a file's path under docs/ to its URL; `from` is the linking file's
 *  folder under docs/, so `../get-started/ses.md` from Publishing resolves. A link to
 *  a file no index lists (a stub kept under an old name, say) is left as it is. */
function rewriteLinks(md, urls, from) {
  return md.replace(/\]\(([^)#\s:]+\.md)(#[^)]*)?\)/g, (whole, target, hash) => {
    const url = urls.get(posix.normalize(posix.join(from, target)));
    return url ? `](${url}${hash ?? ""})` : whole;
  });
}

// Sections layout (docs/README.md, and docs/publishing/README.md from kestrel
// 1.10.0). Each README is its set's landing: its title and intro, and its sections
// (with blurb and numbering) in the landing's front matter. Each page carries its
// section and, in a numbered section, its step.
function syncSections() {
  // A page belongs to the set whose folder it's in. Self-hosting's folder is docs/
  // itself, so a link there to publishing/your-list.md must not make that page
  // Self-hosting's too: it would be written twice, and take over the other's URL.
  const owner = (path) => SETS.filter((set) => !set.dir || path.startsWith(`${set.dir}/`)).at(-1);
  const sets = SETS.filter((set) => existsSync(join(DOCS_DIR, set.dir, "README.md"))).map((set) => {
    const index = readIndex(readFileSync(join(DOCS_DIR, set.dir, "README.md"), "utf8"));
    const pages = index.sections.flatMap((sec) =>
      sec.pages.map((path) => posix.join(set.dir, path)).filter((path) => {
        if (owner(path) === set) { return true; }
        console.warn(`[sync-docs] ${posix.join(set.dir, "README.md")} lists ${path}, a ${owner(path).name} page — skipping it in ${set.name}.`);
        return false;
      }).map((path, i) => ({ path, slug: slugOf(path), section: sec, step: sec.numbered ? i + 1 : 0 })));
    return { ...set, index, pages };
  });
  checkSets(sets);
  // Every file a link can name, across both sets, by its path under docs/: its page's URL,
  // and its Markdown copy's (the URL without its trailing slash, plus .md).
  const urls = new Map();
  const mdUrls = new Map();
  for (const set of sets) {
    urls.set(posix.join(set.dir, "README.md"), set.url);
    for (const p of set.pages) { urls.set(p.path, `${set.url}${p.slug}/`); }
  }
  for (const [path, url] of urls) { mdUrls.set(path, `${SITE}${url.replace(/\/$/, "")}.md`); }
  let count = 0;
  for (const set of sets) {
    const out = join(OUT, set.dir);
    mkdirSync(out, { recursive: true });
    const sectionsYaml = set.index.sections.map((sec) => [
      `  - id: "${yamlEscape(sec.id)}"`,
      `    title: "${yamlEscape(sec.title)}"`,
      `    blurb: "${yamlEscape(rewriteLinks(sec.blurb, urls, set.dir).replace(/\s+/g, " "))}"`,
      `    numbered: ${sec.numbered}`,
    ].join("\n")).join("\n");
    writeFileSync(join(out, "_index.md"),
      `---\ntitle: "${yamlEscape(set.index.title)}"\ndescription: "${yamlEscape(firstPara(set.index.intro))}"\ndocset: "${set.name}"\nsections:\n${sectionsYaml}\n---\n\n${rewriteLinks(set.index.intro, urls, set.dir)}\n`);
    set.pages.forEach(({ path, slug, section, step }, i) => {
      const md = readFileSync(join(DOCS_DIR, path), "utf8");
      const extra = [
        `description: "${yamlEscape(firstPara(md))}"`,
        `docsection: "${yamlEscape(section.id)}"`,
        step ? `step: ${step}` : "",
      ].filter(Boolean).join("\n");
      write(join(set.dir, `${slug}.md`), { title: firstH1(md, slug), weight: i + 1, body: rewriteLinks(md, urls, posix.dirname(path)), extra });
    });
    count += set.pages.length;
  }
  writeForAgents(sets, mdUrls);
  return count;
}

/** The Markdown copies, and the llms.txt that lists them (issue #66). Each copy is the page's
 *  source as kestrel wrote it, its title, then the byline, with links between pages pointing
 *  at the other copies, so an agent can follow them without the HTML. */
function writeForAgents(sets, mdUrls) {
  const copy = (path) => {
    const md = rewriteLinks(readFileSync(join(DOCS_DIR, path), "utf8"), mdUrls, posix.dirname(path)).trim();
    const withByline = BYLINE ? md.replace(/^(\s{0,3}#\s+.+)$/m, `$1\n\n${BYLINE}`) : md;
    const file = join(STATIC, new URL(mdUrls.get(path)).pathname);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${withByline}\n`);
    return withByline;
  };
  const link = (path, title, about) => `[${title}](${mdUrls.get(path)}): ${about}`;
  const lines = [];
  const full = [];
  for (const set of sets) {
    const readme = posix.join(set.dir, "README.md");
    full.push(copy(readme));
    lines.push(`## ${set.name}`, "", `- ${link(readme, set.index.title, `the index of these pages. ${firstPara(set.index.intro)}`)}`, "");
    const pages = new Map(set.pages.map((p) => [p.path, p]));
    for (const { path } of set.pages) { full.push(copy(path)); }
    // Each README section is its own llms.txt section (issue #100), so an agent reading only
    // this file sees what the landing shows: the steps in one section, numbered as the README
    // numbers them, and the guides and the reference each in their own. A step with no page
    // stays in its list as plain text, so the numbers still match. The README's blurb says
    // what the section is. Its link text labels each page, since it names the step (Write
    // your first post) where the page's own title may cover more (Write and send a post),
    // and the page's first paragraph follows.
    for (const sec of set.index.sections) {
      const entries = sec.items.map(({ text, href }, i) => {
        const marker = sec.numbered ? `${i + 1}.` : "-";
        const path = href && posix.join(set.dir, href);
        const page = path && pages.get(path);
        if (page) {
          const md = readFileSync(join(DOCS_DIR, path), "utf8");
          return `${marker} ${link(path, text, firstPara(md))}`;
        }
        // No page of its own: a link to another set's page, or plain text, whose own links
        // (Do this, as [Deploy](deploy.md) describes) still have to land on the copies.
        return `${marker} ${path && mdUrls.has(path) ? `[${text}](${mdUrls.get(path)})` : rewriteLinks(text, mdUrls, set.dir)}`;
      });
      if (!entries.length) { continue; }
      const blurb = rewriteLinks(sec.blurb, mdUrls, set.dir).replace(/\s+/g, " ").trim();
      lines.push(`## ${set.name}: ${sec.title}`, "", ...(blurb ? [blurb, ""] : []), ...entries, "");
    }
  }
  // The pitch, from assets/llms-intro.md: what Kestrel is and when it fits, written from
  // the landing page's copy (layouts/index.html), so the refresh-from-kestrel skill checks
  // it with the landing. Then how to read the docs, which names the pinned release.
  const intro = readRepo("assets/llms-intro.md").trim() || "# Kestrel";
  const release = TAG ? ` They document Kestrel version ${TAG.replace(/^v/, "")} ([release notes](${REPO_APP}/releases/tag/${TAG})).` : "";
  const head = [
    intro,
    "",
    "## Reading these docs",
    "",
    `Kestrel's docs are two sets: Self-hosting, for the developer who deploys and runs an instance, and Publishing, for the publisher who writes and sends the newsletter. Each page below is Markdown; its HTML is at the same address with a trailing slash in place of \`.md\`, which also answers with the Markdown to a request that sends \`Accept: text/markdown\`.${release}`,
    "",
    "Each Kestrel instance serves the same docs, for its own release, and its API reference as Markdown: a page at `/api/docs/<slug>.md`, a set's index at `/api/docs/self-hosting.md` and `/api/docs/publishing.md`, and the API at `/api/reference.md`. They are behind Cloudflare Access, so sign in as the person you work for, or send a service token; the instance's own `/llms.txt` says how.",
    "",
  ];
  const tail = [
    "## Optional",
    "",
    `- [All of these docs in one file](${SITE}/llms-full.txt): every page above, in order.`,
    `- [Source code](${REPO_APP}): the kestrel repository, where these docs are written and each release's changelog is kept.`,
    "",
  ];
  writeFileSync(join(STATIC, "llms.txt"), [...head, ...lines, ...tail].join("\n"));
  writeFileSync(join(STATIC, "llms-full.txt"), `${full.join("\n\n---\n\n")}\n`);
}

const count = existsSync(INDEX) ? syncSections() : syncFlat();

// The SPEC is intentionally not ingested — it lives in the (soon public)
// kestrel repo, and doesn't belong on the getkestrel.dev docs index.

console.log(`[sync-docs] wrote ${count} doc pages to content/docs/ from ${SRC}`);
