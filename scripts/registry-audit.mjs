#!/usr/bin/env node
// Registry drift check: compares every package we publish on crates.io, npm,
// JSR and PyPI against the repository it actually lives in today.
// Read-only.
//
// Usage: node scripts/registry-audit.mjs [--json]
// Settings (env, required): REGISTRY_AUDIT_CRATES_USER_ID (numeric crates.io user id),
//   REGISTRY_AUDIT_NPM_MAINTAINER (npm user), REGISTRY_AUDIT_SCOPE (the npm/JSR publishing scope),
//   REGISTRY_AUDIT_GITHUB_USER (personal GitHub account listed besides its organizations),
//   REGISTRY_AUDIT_CONTACT (contact address for the User-Agent).
// Optional: REGISTRY_AUDIT_RESERVED (comma separated name reservations without source).
// Optional env: CRATES_TOKEN (reads crates.io trusted-publisher rules).
// Needs `gh` logged in (lists our GitHub organizations).
import { execFileSync } from 'node:child_process';

const setting = (name) => {
  const v = process.env[name];
  if (!v) { console.error(`registry-audit: set ${name}`); process.exit(2); }
  return v;
};
const CRATES_USER_ID = Number(setting('REGISTRY_AUDIT_CRATES_USER_ID'));
const NPM_MAINTAINER = setting('REGISTRY_AUDIT_NPM_MAINTAINER');
const SCOPE = setting('REGISTRY_AUDIT_SCOPE'); // the one npm/JSR publishing scope
const GITHUB_USER = setting('REGISTRY_AUDIT_GITHUB_USER');
const RESERVED = new Set((process.env.REGISTRY_AUDIT_RESERVED || '').split(',').map((x) => x.trim()).filter(Boolean)); // name reservations, no source
const UA = { 'User-Agent': `corbet-registry-audit (${setting('REGISTRY_AUDIT_CONTACT')})` };

const findings = [];
const add = (level, pkg, code, detail) => findings.push({ level, pkg, code, detail });

async function json(url, headers = {}) {
  const r = await fetch(url, { headers: { ...UA, ...headers } });
  if (!r.ok) return { _status: r.status };
  return r.json();
}

// Our GitHub organizations and the non-archived repositories in each.
function githubHomes() {
  const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 << 20 });
  const owners = [...gh('api', 'user/orgs', '--paginate', '-q', '.[].login').split('\n').filter(Boolean), GITHUB_USER];
  const homes = new Map();
  for (const o of owners) {
    const out = gh('repo', 'list', o, '--limit', '1000', '--no-archived', '--json', 'nameWithOwner,isFork', '-q', '.[] | select(.isFork|not) | .nameWithOwner');
    for (const full of out.split('\n').filter(Boolean)) {
      const name = full.split('/')[1];
      if (!homes.has(name)) homes.set(name, []);
      homes.get(name).push(full);
    }
  }
  return { owners: new Set(owners), homes };
}

function repoOf(url) {
  const m = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/#?].*)?$/.exec(url || '');
  return m ? { owner: m[1], name: m[2], full: `${m[1]}/${m[2]}` } : null;
}

const linkCache = new Map();
async function linkStatus(full) {
  if (!linkCache.has(full)) {
    const r = await fetch(`https://github.com/${full}`, { method: 'HEAD', redirect: 'manual', headers: UA });
    linkCache.set(full, { status: r.status, to: r.headers.get('location') });
  }
  return linkCache.get(full);
}

async function main() {
  const { owners, homes } = githubHomes();
  const byRepo = new Map(); // repo name -> [{registry, name, version, link}]
  const note = (repo, e) => { if (!byRepo.has(repo)) byRepo.set(repo, []); byRepo.get(repo).push(e); };

  // crates.io
  const crates = [];
  for (let page = 1; ; page++) {
    const d = await json(`https://crates.io/api/v1/crates?user_id=${CRATES_USER_ID}&per_page=100&page=${page}`);
    crates.push(...(d.crates || []));
    if (!d.crates || d.crates.length < 100) break;
  }
  for (const c of crates) {
    const r = repoOf(c.repository);
    note(r?.name ?? c.name, { registry: 'crates', name: c.name, version: c.max_version, link: r });
  }

  // npm
  const npm = await json(`https://registry.npmjs.org/-/v1/search?text=maintainer:${NPM_MAINTAINER}&size=250`);
  for (const { package: p } of npm.objects || []) {
    if (!p.name.startsWith(`@${SCOPE}/`) && !RESERVED.has(p.name)) add('WARN', `npm ${p.name}`, 'SCOPE', `not under @${SCOPE}`);
    const r = repoOf(p.links?.repository);
    note(r?.name ?? p.name.split('/').pop(), { registry: 'npm', name: p.name, version: p.version, link: r });
  }

  // JSR
  const jsr = await json(`https://api.jsr.io/scopes/${SCOPE}/packages?limit=100`);
  for (const listed of jsr.items || []) {
    // The list endpoint lags behind; the per-package endpoint is current.
    const p = await json(`https://api.jsr.io/scopes/${SCOPE}/packages/${listed.name}`);
    if (p._status) { add('WARN', `jsr @${SCOPE}/${listed.name}`, 'UNREADABLE', `HTTP ${p._status}`); continue; }
    const g = p.githubRepository;
    const r = g ? { owner: g.owner, name: g.name, full: `${g.owner}/${g.name}` } : null;
    note(p.name, { registry: 'jsr', name: `@${SCOPE}/${p.name}`, version: p.latestVersion, link: r, jsrLinked: !!g });
  }

  // PyPI: only names we already publish elsewhere, and only if the project points at us.
  for (const repo of [...byRepo.keys()]) {
    for (const name of new Set(byRepo.get(repo).map((e) => e.name.split('/').pop()))) {
      const d = await json(`https://pypi.org/pypi/${name}/json`);
      if (d._status) continue;
      const r = repoOf(Object.values(d.info.project_urls || {}).find((u) => /github\.com/.test(u)));
      if (!r || !(owners.has(r.owner) || r.owner === SCOPE)) continue;
      note(repo, { registry: 'pypi', name, version: d.info.version, link: r });
    }
  }

  // Compare each package family with its current home.
  for (const [repo, entries] of [...byRepo].sort()) {
    const home = homes.get(repo);
    const label = entries.map((e) => e.name).sort()[0];
    if (entries.every((e) => RESERVED.has(e.name))) continue;
    if (!home) { add('ERROR', label, 'NO_HOME', `no live repository named ${repo} in our organizations`); continue; }
    if (home.length > 1) add('ERROR', label, 'TWO_HOMES', home.join(', '));
    const want = home[0];
    for (const e of entries) {
      const tag = `${e.registry} ${e.name}`;
      if (e.registry === 'jsr' && !e.jsrLinked) { add('WARN', tag, 'JSR_UNLINKED', `link to ${want} for CI publishing`); continue; }
      if (!e.link) { add('WARN', tag, 'NO_LINK', 'no repository URL in latest release'); continue; }
      if (e.link.full === want) continue;
      const s = await linkStatus(e.link.full);
      if (s.status === 404) add('ERROR', tag, 'LINK_DEAD', `${e.link.full} is gone; home is ${want} (fix: new release)`);
      else add('WARN', tag, 'LINK_MOVED', `${e.link.full} redirects; home is ${want} (fix: new release)`);
    }
    const versions = new Map(entries.map((e) => [e.registry, e.version]));
    if (new Set(versions.values()).size > 1) {
      add('WARN', label, 'VERSION_DRIFT', [...versions].map(([k, v]) => `${k} ${v}`).join(', '));
    }
    // crates.io trusted-publisher rules (needs a token to read)
    if (process.env.CRATES_TOKEN) {
      for (const e of entries.filter((x) => x.registry === 'crates')) {
        const d = await json(`https://crates.io/api/v1/trusted_publishing/github_configs?crate=${e.name}`, { Authorization: process.env.CRATES_TOKEN });
        const rules = (d.github_configs || []).map((g) => `${g.repository_owner}/${g.repository_name}`);
        if (!rules.length) add('INFO', `crates ${e.name}`, 'NO_CI_RULE', 'no trusted-publisher rule yet');
        for (const r of rules) if (r !== want) add('ERROR', `crates ${e.name}`, 'CI_RULE_STALE', `rule names ${r}; home is ${want}`);
      }
    }
  }

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(findings, null, 1));
  } else {
    const order = { ERROR: 0, WARN: 1, INFO: 2 };
    findings.sort((a, b) => order[a.level] - order[b.level] || a.pkg.localeCompare(b.pkg));
    for (const f of findings) console.log(`${f.level.padEnd(5)} ${f.code.padEnd(14)} ${f.pkg.padEnd(28)} ${f.detail}`);
    const n = (l) => findings.filter((f) => f.level === l).length;
    console.log(`\n${byRepo.size} package families: ${n('ERROR')} errors, ${n('WARN')} warnings, ${n('INFO')} notes`);
    if (!process.env.CRATES_TOKEN) console.log('(crates.io CI rules not checked: CRATES_TOKEN unset)');
  }
  process.exit(findings.some((f) => f.level === 'ERROR') ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
