#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(readFileSync(join(root, 'indexnow.config.json'), 'utf8'));
const args = process.argv.slice(2);
const submit = args.includes('--submit');
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};
const before = valueAfter('--before');
const after = valueAfter('--after');
const endpoint = valueAfter('--endpoint') || config.endpoint;

function locations(xml) {
  return [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map((match) => match[1].trim());
}

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
  return response.text();
}

async function liveSitemapUrls() {
  const indexUrl = `https://${config.host}/sitemap-index.xml`;
  const index = await fetchText(indexUrl);
  const sitemaps = locations(index).filter((url) => url.endsWith('.xml'));
  const pages = new Set();
  for (const sitemap of sitemaps) {
    for (const url of locations(await fetchText(sitemap))) {
      if (url.startsWith(`https://${config.host}/`) && !url.endsWith('.xml')) pages.add(url);
    }
  }
  return [...pages].sort();
}

function changedUrls() {
  if (!before || !after || /^0+$/.test(before)) return { all: true, files: [] };
  const files = execFileSync(
    'git',
    ['diff', '--name-only', before, after, '--', 'src/content/docs', 'src/styles', 'src/assets', 'astro.config.mjs', 'src/content.config.ts', 'package.json', 'package-lock.json', 'public/robots.txt'],
    { cwd: root, encoding: 'utf8' },
  ).split('\n').filter(Boolean);
  const all = files.some((file) => !/^src\/content\/docs\/[^/]+\.(md|mdx)$/.test(file));
  const urls = files.flatMap((file) => {
    if (!/^src\/content\/docs\/[^/]+\.(md|mdx)$/.test(file)) return [];
    const slug = file.split('/').pop().replace(/\.(md|mdx)$/, '').toLowerCase();
    return [slug === 'index' ? `https://${config.host}/` : `https://${config.host}/${slug}/`];
  });
  return { all, files, urls: [...new Set(urls)].sort() };
}

const changed = changedUrls();
const urls = changed.all ? await liveSitemapUrls() : changed.urls;
const report = { before, after, mode: changed.all ? 'full-sitemap' : 'changed-urls', count: urls.length, urls };
if (submit && urls.length) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      host: config.host,
      key: config.key,
      keyLocation: config.keyLocation,
      urlList: urls,
    }),
    signal: AbortSignal.timeout(20000),
  });
  report.status = response.status;
  if (![200, 202].includes(response.status)) {
    throw new Error(`IndexNow returned HTTP ${response.status}`);
  }
  report.submitted = true;
} else {
  report.submitted = false;
}
console.log(JSON.stringify(report, null, 2));
