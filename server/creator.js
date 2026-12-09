// Create new servers: version lists and downloads from each project's official API,
// installers for Forge/NeoForge, Geyser+Floodgate for Bedrock (no BDS build exists for macOS).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const java = require('./java');
const zipmeta = require('./zipmeta');
const { run, httpError, safeResolve } = require('./util');

const UA = { 'User-Agent': 'SquidPanel (github.com/siddhjagani/SquidPanel)' };
const TYPES = ['vanilla', 'paper', 'fabric', 'forge', 'neoforge', 'bedrock', 'modpack'];
const SOFTWARE = { vanilla: 'Vanilla', paper: 'Paper', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', bedrock: 'Paper', modpack: 'Modpack' };

async function json(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw httpError(502, `${new URL(url).host} returned ${r.status}`);
  return r.json();
}

async function download(url, dest) {
  // Abort if no bytes arrive for 60s; slow-but-moving downloads are fine.
  const ac = new AbortController();
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(new Error(`Download stalled: ${url}`)), 60000); };
  arm();
  try {
    const r = await fetch(url, { headers: UA, signal: ac.signal });
    if (!r.ok || !r.body) throw new Error(`Download failed (${r.status}): ${url}`);
    const body = Readable.fromWeb(r.body);
    body.on('data', arm);
    await pipeline(body, fs.createWriteStream(dest + '.part'));
    fs.renameSync(dest + '.part', dest);
  } finally {
    clearTimeout(timer);
  }
}

const cmp = (a, b) => {
  const pa = a.split(/[.-]/).map(Number), pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  return 0;
};

// NeoForge 21.1.77 -> MC 1.21.1; 26.1.2.5 -> MC 26.1.2 (year-based versions).
function neoToMc(v) {
  const [a, b, c] = v.split('.').map(Number);
  if (a >= 26) return [a, b, c].join('.').replace(/\.0$/, '');
  return b ? `1.${a}.${b}` : `1.${a}`;
}

// Returns [{ id, label, loader? }] newest first. `id` is always the Minecraft version.
const cache = new Map();
async function versions(type, project) {
  if (!TYPES.includes(type)) throw httpError(400, 'Unknown server type');
  if (type === 'modpack' && !project) return [];
  if (type === 'modpack' && !/^[\w-]{2,64}$/.test(project)) throw httpError(400, 'Invalid modpack');
  const key = `${type}:${project || ''}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 15 * 60000) return hit.list;
  let list;
  if (type === 'modpack') {
    const vs = await json(`https://api.modrinth.com/v2/project/${project}/version`);
    list = vs.filter(v => v.files.some(f => f.filename.endsWith('.mrpack')))
      .map(v => ({ id: v.id, label: `${v.version_number} · MC ${v.game_versions.join(', ')} · ${v.loaders.join('/')}` }));
  } else if (type === 'vanilla') {
    const m = await json('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
    list = m.versions.filter(v => v.type === 'release').map(v => ({ id: v.id, url: v.url }));
  } else if (type === 'paper' || type === 'bedrock') {
    const p = await json('https://fill.papermc.io/v3/projects/paper');
    list = Object.values(p.versions).flat().filter(v => !v.includes('-')).sort(cmp).map(id => ({ id }));
  } else if (type === 'fabric') {
    const [games, loaders] = await Promise.all([json('https://meta.fabricmc.net/v2/versions/game'), json('https://meta.fabricmc.net/v2/versions/loader')]);
    const loader = loaders.find(l => l.stable)?.version;
    list = games.filter(g => g.stable).map(g => ({ id: g.version, loader }));
  } else if (type === 'forge') {
    const { promos } = await json('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
    const byMc = {};
    for (const [k, v] of Object.entries(promos)) {
      const [mc, kind] = k.split('-');
      if (kind === 'recommended' || !byMc[mc]) byMc[mc] = v;
    }
    list = Object.keys(byMc).sort(cmp).map(id => ({ id, loader: byMc[id] }));
  } else if (type === 'neoforge') {
    const { versions: all } = await json('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge');
    const byMc = {};
    for (const v of all) if (!v.includes('beta') && !v.startsWith('0.')) byMc[neoToMc(v)] = v; // list is ascending: last wins
    list = Object.keys(byMc).sort(cmp).map(id => ({ id, loader: byMc[id] }));
  }
  const label = { forge: 'Forge', neoforge: 'NeoForge', fabric: 'Fabric loader' }[type];
  list = list.map(v => ({ ...v, label: v.label || (v.loader && label ? `${v.id} · ${label} ${v.loader}` : v.id) }));
  cache.set(key, { at: Date.now(), list });
  return list;
}

// Uploaded archives are untrusted: a symlink in one could point writes outside the server folder.
// Walks by hand: readdirSync's `recursive` follows linked folders, so it can't be used to find links.
function noLinks(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) throw httpError(400, 'The archive contains symbolic links, which are not allowed');
    if (e.isDirectory()) noLinks(path.join(dir, e.name));
  }
}

// Unzip a world archive into `dest` (the folder holding level.dat may be the zip root or one level down).
async function extractWorld(zipPath, dest, tmpRoot) {
  const tmp = path.join(tmpRoot, `world-${Date.now()}`);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const r = await run('unzip', ['-q', zipPath, '-d', tmp]);
    if (r.code > 1) throw httpError(400, 'Could not read that zip file');
    noLinks(tmp);
    let src = fs.existsSync(path.join(tmp, 'level.dat')) ? tmp : null;
    if (!src) for (const e of fs.readdirSync(tmp, { withFileTypes: true })) if (e.isDirectory() && fs.existsSync(path.join(tmp, e.name, 'level.dat'))) { src = path.join(tmp, e.name); break; }
    if (!src) throw httpError(400, 'No level.dat found — is this a Minecraft world?');
    fs.renameSync(src, dest);
  } finally {
    fs.rm(tmp, { recursive: true, force: true }, () => {});
  }
}

// Download/install the server software into `dir`. `log` streams progress to the console.
async function install({ dir, type, version, maxRam, port, loader }, log) {
  const found = (await versions(type)).find(x => x.id === version);
  if (!found) throw new Error(`Unknown ${type} version ${version}`);
  if (loader && !/^[\w.+-]{1,40}$/.test(loader)) throw new Error(`Invalid loader version: ${loader}`);
  const v = { ...found, loader: loader || found.loader };
  const jar = path.join(dir, 'server.jar');
  if (type === 'vanilla') {
    const meta = await json(v.url);
    if (!meta.downloads?.server) throw new Error(`Mojang has no server download for ${version}`);
    log(`Downloading Minecraft ${version} server…`);
    await download(meta.downloads.server.url, jar);
  } else if (type === 'paper' || type === 'bedrock') {
    const b = await json(`https://fill.papermc.io/v3/projects/paper/versions/${encodeURIComponent(version)}/builds/latest`);
    log(`Downloading Paper ${version} build ${b.id}…`);
    await download(b.downloads['server:default'].url, jar);
    if (type === 'bedrock') {
      fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
      for (const p of ['geyser', 'floodgate']) {
        log(`Downloading ${p === 'geyser' ? 'Geyser' : 'Floodgate'} (lets Bedrock players join)…`);
        await download(`https://download.geysermc.org/v2/projects/${p}/versions/latest/builds/latest/downloads/spigot`, path.join(dir, 'plugins', `${p}-spigot.jar`));
      }
      // Bedrock (UDP) on the same number as Java (TCP), like SquidServers does; Geyser fills in the rest.
      fs.mkdirSync(path.join(dir, 'plugins/Geyser-Spigot'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'plugins/Geyser-Spigot/config.yml'), `bedrock:\n  port: ${port}\n`);
    }
  } else if (type === 'fabric') {
    const inst = (await json('https://meta.fabricmc.net/v2/versions/installer')).find(i => i.stable).version;
    log(`Downloading Fabric ${v.loader} for ${version}…`);
    await download(`https://meta.fabricmc.net/v2/versions/loader/${version}/${v.loader}/${inst}/server/jar`, jar);
  } else {
    const url = type === 'forge'
      ? `https://maven.minecraftforge.net/net/minecraftforge/forge/${version}-${v.loader}/forge-${version}-${v.loader}-installer.jar`
      : `https://maven.neoforged.net/releases/net/neoforged/neoforge/${v.loader}/neoforge-${v.loader}-installer.jar`;
    const installer = path.join(dir, 'installer.jar');
    log(`Downloading ${SOFTWARE[type]} ${v.loader} installer…`);
    await download(url, installer);
    const { runtime } = await java.pick(version);
    if (!runtime) throw new Error(`No Java ${java.requiredJava(version)}+ installed — install it to run the ${SOFTWARE[type]} installer`);
    log(`Running the ${SOFTWARE[type]} installer with Java ${runtime.major} (this can take a few minutes)…`);
    const r = await run(runtime.path, ['-jar', installer, '--installServer'], { cwd: dir, timeout: 20 * 60000 });
    if (r.code !== 0) throw new Error(`Installer failed:\n${(r.stdout + r.stderr).trim().split('\n').slice(-15).join('\n')}`);
    fs.rmSync(installer, { force: true });
    // Modern Forge/NeoForge read the heap size from user_jvm_args.txt.
    const args = path.join(dir, 'user_jvm_args.txt');
    if (fs.existsSync(args)) fs.appendFileSync(args, `\n-Xms1G\n-Xmx${maxRam}\n`);
  }
  // Detection can't tell a never-started server's type/version from its files alone.
  fs.writeFileSync(path.join(dir, '.squidpanel.json'), JSON.stringify({ software: SOFTWARE[type], mcVersion: version }));
}

async function modpacks(q) {
  const facets = JSON.stringify([['project_type:modpack'], ['server_side:required', 'server_side:optional']]);
  const d = await json(`https://api.modrinth.com/v2/search?${new URLSearchParams({ query: q || '', limit: '12', index: q ? 'relevance' : 'downloads', facets })}`);
  return d.hits.map(h => ({ id: h.project_id, title: h.title, description: h.description, icon: h.icon_url, downloads: h.downloads }));
}

async function pool(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: n }, async () => { while (queue.length) await fn(queue.shift()); }));
}

// Read an .mrpack's index and loader without unzipping, so a bad upload fails before a server folder is made.
function readMrpack(file) {
  let index;
  try { index = JSON.parse(zipmeta.readEntries(file, ['modrinth.index.json'])['modrinth.index.json']); } catch { index = null; }
  if (!index || !index.dependencies?.minecraft) throw httpError(400, 'That is not a Modrinth .mrpack (no modrinth.index.json inside)');
  const deps = index.dependencies;
  const type = deps.neoforge ? 'neoforge' : deps.forge ? 'forge' : deps['fabric-loader'] ? 'fabric' : null;
  if (!type) throw httpError(400, deps['quilt-loader'] ? 'Quilt modpacks are not supported yet' : 'This modpack does not use a supported loader');
  return { index, type, mcVersion: deps.minecraft, loader: deps[type === 'fabric' ? 'fabric-loader' : type], name: index.name || 'Modpack' };
}

// The .mrpack spec only allows downloads from these hosts; an uploaded pack must not make the panel fetch anything else.
const PACK_HOSTS = /^https:\/\/(cdn\.modrinth\.com|github\.com|raw\.githubusercontent\.com|gitlab\.com)\//;

// Install a Modrinth .mrpack (a Modrinth `version` id, or an uploaded `file`) as a new server:
// its exact Minecraft + loader, then its server-side files and overrides.
async function installModpack({ dir, project, version, file, maxRam, port, tmpRoot }, log) {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, 'pack-'));
  try {
    let mrpack = file;
    if (!mrpack) {
      const ver = await json(`https://api.modrinth.com/v2/version/${encodeURIComponent(version)}`);
      if (ver.project_id !== project) throw new Error('That version does not belong to the chosen modpack');
      log(`Downloading modpack ${ver.name}…`);
      mrpack = path.join(tmp, 'pack.mrpack');
      await download(ver.files.find(f => f.filename.endsWith('.mrpack')).url, mrpack);
    }
    const pack = readMrpack(mrpack);
    await install({ dir, type: pack.type, version: pack.mcVersion, maxRam, port, loader: pack.loader }, log);
    await applyMrpack(dir, mrpack, pack, tmp, log);
    return { software: SOFTWARE[pack.type], mcVersion: pack.mcVersion, name: pack.name };
  } finally {
    fs.rm(tmp, { recursive: true, force: true }, () => {});
  }
}

// Download an .mrpack's server-side files and copy its overrides into `dir` (new or existing server).
async function applyMrpack(dir, mrpack, pack, tmpRoot, log) {
  const tmp = fs.mkdtempSync(path.join(tmpRoot, 'mrpack-'));
  try {
    const r = await run('unzip', ['-q', '-o', mrpack, '-d', tmp]);
    if (r.code > 1) throw new Error('Could not read the modpack archive');
    noLinks(tmp);
    const into = rel => {
      let p;
      try { p = safeResolve(dir, rel); } catch { /* refused below */ }
      if (!p || p === fs.realpathSync(dir)) throw new Error(`Unsafe path in modpack: ${rel}`);
      return p;
    };
    const files = (pack.index.files || []).filter(f => f.env?.server !== 'unsupported');
    log(`Downloading ${files.length} mods and files…`);
    let done = 0;
    await pool(files, 6, async f => {
      // The index is third-party input: never let a path leave the server folder.
      const dest = into(f.path);
      const url = (f.downloads || []).find(u => PACK_HOSTS.test(u));
      if (!url) throw new Error(`No allowed download for ${f.path}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await download(url, dest);
      const sha1 = crypto.createHash('sha1').update(fs.readFileSync(dest)).digest('hex');
      if (f.hashes?.sha1 && sha1 !== f.hashes.sha1) throw new Error(`Checksum mismatch for ${f.path}`);
      if (++done % 25 === 0) log(`  ${done}/${files.length} downloaded`);
    });
    for (const o of ['overrides', 'server-overrides']) {
      const src = path.join(tmp, o);
      if (!fs.existsSync(src)) continue;
      for (const e of fs.readdirSync(src, { recursive: true, withFileTypes: true })) {
        if (!e.isFile()) continue;
        const from = path.join(e.parentPath, e.name);
        const to = into(path.relative(src, from));
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    }
  } finally {
    fs.rm(tmp, { recursive: true, force: true }, () => {});
  }
}

module.exports = { TYPES, SOFTWARE, versions, install, installModpack, readMrpack, applyMrpack, modpacks, extractWorld, neoToMc, download };
