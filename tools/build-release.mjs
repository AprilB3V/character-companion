import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { bundledAllow } from './plugins-allow.mjs';
import { findReleaseFindings, loadLocalTerms } from './redact.mjs';

if (process.argv[2] === '--zip-only') {
    if (process.argv.length !== 5) throw new Error('Usage: node tools/build-release.mjs --zip-only <source-directory> <output.zip>');
    createReleaseZip(resolve(process.argv[3]), resolve(process.argv[4]));
    process.exit(0);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = '0.1.0-rc.7';
const NODE_VERSION = '26.7.0';
const COHOST = 'vendor/CharacterLife-VideoCohost';
const CORE = COHOST + '/vendor/characterlife';
const require = createRequire(join(ROOT, COHOST, 'package.json'));
const ts = require('typescript');
const outputDir = join(ROOT, 'out', 'releases', VERSION + '-' + Date.now());
const packageName = 'CharacterCompanion-' + VERSION + '-win-x64';
const packageDir = join(outputDir, packageName);
const archiveDir = join(outputDir, 'sources');
const localTerms = loadLocalTerms(join(ROOT, 'tools/redact.local.json'));

function git(directory, args) {
    return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

function archiveCommand(command, env) {
    const prefix = '$ErrorActionPreference = "Stop"; $env:PSModulePath = [IO.Path]::Combine($PSHOME, "Modules") + [IO.Path]::PathSeparator + $env:PSModulePath';
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', prefix + '\n' + command], { env: { ...process.env, ...env } });
}

function createReleaseZip(sourceDir, zipPath) {
    archiveCommand(String.raw`[AppContext]::SetSwitch('Switch.System.IO.Compression.ZipFile.UseBackslash', $false)
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($env:CC_SOURCE, $env:CC_ZIP, [IO.Compression.CompressionLevel]::Optimal, $true)
$archive = [IO.Compression.ZipFile]::OpenRead($env:CC_ZIP)
try {
    foreach ($entry in $archive.Entries) {
        if ($entry.FullName.Contains('\')) {
            throw "ZIP entry contains a backslash: $($entry.FullName)"
        }
    }
} finally {
    $archive.Dispose()
}`, { CC_SOURCE: sourceDir, CC_ZIP: zipPath });
}

async function extract(zipPath, destination) {
    await mkdir(destination, { recursive: true });
    archiveCommand('Add-Type -AssemblyName System.IO.Compression.FileSystem\n[IO.Compression.ZipFile]::ExtractToDirectory($env:CC_ARCHIVE, $env:CC_DESTINATION)',
        { CC_ARCHIVE: zipPath, CC_DESTINATION: destination });
}

async function snapshot(relativePath, name, include) {
    const directory = join(ROOT, relativePath);
    const commit = git(directory, ['rev-parse', 'HEAD']);
    const zipPath = join(outputDir, name + '.zip');
    git(directory, ['archive', '--format=zip', '--output=' + zipPath, 'HEAD', '--', ...include]);
    const destination = join(archiveDir, name);
    await extract(zipPath, destination);
    return { commit, destination };
}

async function copy(relativePath, destination = relativePath) {
    await mkdir(dirname(join(packageDir, destination)), { recursive: true });
    await cp(join(archiveDir, 'companion', relativePath), join(packageDir, destination), { recursive: true });
}

async function compileCore(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            await compileCore(path);
        } else if (entry.name.endsWith('.ts')) {
            const source = await readFile(path, 'utf8');
            const result = ts.transpileModule(source, {
                fileName: path,
                compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, rewriteRelativeImportExtensions: true },
            });
            await writeFile(path.slice(0, -3) + '.js', result.outputText);
        }
    }
}

// Upstream runtime archives carry old timestamps (Electron's are 1980-01-01). Temp cleaners such as
// Windows Storage Sense delete "old" files, so stamp the bundled runtimes with the build time.
async function stampTree(directory, time) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await stampTree(path, time);
        await utimes(path, time, time);
    }
}

async function inventory(directory, prefix = '') {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const relativePath = prefix + entry.name;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...await inventory(path, relativePath + '/'));
        } else {
            const bytes = await readFile(path);
            const runtimeNotice = /(?:^|\/)(?:LICENSE|LICENSES\.chromium\.html)$/.test(relativePath);
            if (!runtimeNotice && /\.(?:json|m?js|cjs|ts|html|md|txt|ps1|cmd)$/i.test(entry.name)) {
                const findings = findReleaseFindings(relativePath, bytes.toString('utf8'), localTerms);
                if (findings.length) throw new Error('Sensitive content detected in ' + relativePath + ': ' + findings.map(finding => finding.rule).join(', '));
            }
            if (/(?:^|\/)(?:\.git|\.env[^/]*|local\.ps1|running-processes\.json)$/.test(relativePath)
                || /\.(?:db|sqlite|log)$/.test(relativePath)) throw new Error('Local state in package: ' + relativePath);
            files.push({ path: relativePath, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        }
    }
    return files;
}

await mkdir(outputDir, { recursive: true });
console.log('Snapshotting committed application sources.');
const rootSnapshot = await snapshot('.', 'companion', ['pet', 'plugins', 'worlds', 'CharacterCompanion.cmd', 'tools/portable-setup.ps1', 'tools/install-public.ps1', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'docs/releases', 'dsh-plugin']);
const cohostSnapshot = await snapshot(COHOST, 'cohost', ['examples', 'package.json']);
const expectedCohost = git(ROOT, ['rev-parse', 'HEAD:' + COHOST]);
if (cohostSnapshot.commit !== expectedCohost) throw new Error('VideoCohost differs from the pinned revision.');
const coreSnapshot = await snapshot(CORE, 'core', ['src', ':(exclude)src/**/tests/**', 'examples/characters', 'examples/dsh/bound.ts', 'examples/dsh/chat.ts', 'examples/dsh/common.ts', 'examples/dsh/install.ts', 'integrations/dsh', 'characters/jingjing', 'package.json']);
const expectedCore = git(join(ROOT, COHOST), ['rev-parse', 'HEAD:vendor/characterlife']);
if (coreSnapshot.commit !== expectedCore) throw new Error('CharacterLife differs from the pinned revision.');
const jingjingAsset = JSON.parse(await readFile(join(coreSnapshot.destination, 'characters/jingjing/character.json'), 'utf8'));
if (jingjingAsset.version < 2) throw new Error('The desktop character library requires the Jingjing v2 OC asset in the pinned CharacterLife release.');

await bundledAllow(rootSnapshot.destination);
await mkdir(packageDir, { recursive: true });
const petFiles = (await readdir(join(archiveDir, 'companion', 'pet'))).filter(name => /\.(?:mjs|html)$/.test(name));
for (const name of petFiles) await copy('pet/' + name);
for (const path of ['pet/shell', 'pet/launcher', 'pet/companion', 'pet/observe', 'pet/observe-relay', 'plugins/bundled', 'plugins/bundled.allow.json', 'worlds', 'pet/knowledge', 'pet/data/asr-glossary.json', 'pet/start.ps1', 'pet/stop.ps1', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'tools/portable-setup.ps1']) await copy(path);
await copy('CharacterCompanion.cmd');
await copy('pet/start.cmd');
await writeFile(join(packageDir, 'Configure.cmd'), '@echo off\r\ncall "%~dp0CharacterCompanion.cmd" setup\r\n');
await writeFile(join(packageDir, 'Stop.cmd'), '@echo off\r\ncall "%~dp0CharacterCompanion.cmd" stop\r\n');
await copy('docs/releases/quickstart.txt', 'READ-ME.txt');
await copy('docs/releases/characterlife-notice.txt', 'CHARACTERLIFE-NOTICE.txt');
// dsh edition: the plugin plus agent-readable install steps, so a user's dsh agent can install it on request.
await copy('dsh-plugin');
await copy('docs/releases/dsh-edition-agents.md', 'AGENTS.md');
await mkdir(join(packageDir, 'pet/assets/jingjing'), { recursive: true });
await copy('pet/assets/jingjing-avatar.png');
for (const name of await readdir(join(archiveDir, 'companion', 'pet/assets/jingjing'))) {
    if (name.endsWith('.png')) await copy('pet/assets/jingjing/' + name);
}
await cp(cohostSnapshot.destination, join(packageDir, COHOST), {
    recursive: true,
    filter: source => !/(?:^|[/\\])(?:replay|console-demo\.ts|review-cli\.ts)$/.test(source),
});
await cp(coreSnapshot.destination, join(packageDir, CORE), { recursive: true });
const dependencyDir = join(packageDir, COHOST, 'node_modules/characterlife');
await cp(coreSnapshot.destination, dependencyDir, { recursive: true });
await compileCore(join(dependencyDir, 'src'));
await compileCore(join(dependencyDir, 'examples'));
const corePackage = JSON.parse(await readFile(join(dependencyDir, 'package.json'), 'utf8'));
for (const key of Object.keys(corePackage.exports)) corePackage.exports[key] = corePackage.exports[key].replace(/\.ts$/, '.js');
await writeFile(join(dependencyDir, 'package.json'), JSON.stringify(corePackage, null, 4));
const petLock = JSON.parse(await readFile(join(rootSnapshot.destination, 'pet/package-lock.json'), 'utf8'));
const electronVersion = petLock.packages['node_modules/electron'].version;
const electronName = 'electron-v' + electronVersion + '-win32-x64.zip';
const electronBase = 'https://github.com/electron/electron/releases/download/v' + electronVersion + '/';
console.log('Verifying the pinned Electron runtime.');
if (electronVersion !== '45.2.1') throw new Error('Update the verified Electron archive digest for this version.');
const electronSha256 = '7c342aee45d5b4ccafe5dfe9037028796b082735a576e21e2b4e2d8422ebb727';
let electronZip;
for (const cacheDir of [
    process.env.ELECTRON_RELEASE_CACHE,
    join(ROOT, 'pet/electron-data/install-smoke/electron/Cache'),
    join(process.env.LOCALAPPDATA ?? '', 'electron/Cache'),
].filter(Boolean)) {
    for (const entry of await readdir(cacheDir, { withFileTypes: true }).catch(() => [])) {
        const candidate = join(cacheDir, entry.name, electronName);
        if (entry.isDirectory() && await stat(candidate).catch(() => null)) { electronZip = candidate; break; }
    }
    if (electronZip) break;
}
if (!electronZip) {
    electronZip = join(outputDir, electronName);
    const electronResponse = await fetch(electronBase + electronName, { signal: AbortSignal.timeout(600000) });
    if (!electronResponse.ok || !electronResponse.body) throw new Error('Cannot download Electron.');
    await pipeline(electronResponse.body, createWriteStream(electronZip));
}
if (createHash('sha256').update(await readFile(electronZip)).digest('hex') !== electronSha256) throw new Error('Electron checksum mismatch.');
await extract(electronZip, join(packageDir, 'pet/node_modules/electron/dist'));

const nodeFileName = 'node-v' + NODE_VERSION + '-win-x64.zip';
console.log('Downloading and verifying the pinned Node.js runtime.');
const nodeBase = 'https://nodejs.org/dist/v' + NODE_VERSION + '/';
const nodeSha256 = 'd3bd72755141ed32bbcd841228ee81897c8a98d50dfa7dae2179399a0a7c90f8';
const nodeZip = process.env.NODE_RELEASE_ARCHIVE ?? join(outputDir, nodeFileName);
if (!process.env.NODE_RELEASE_ARCHIVE) {
    const response = await fetch(nodeBase + nodeFileName, { signal: AbortSignal.timeout(180000) });
    if (!response.ok || !response.body) throw new Error('Cannot download pinned Node runtime.');
    await pipeline(response.body, createWriteStream(nodeZip));
}
if (createHash('sha256').update(await readFile(nodeZip)).digest('hex') !== nodeSha256) throw new Error('Node checksum mismatch.');
await mkdir(join(packageDir, 'runtime/node'), { recursive: true });
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$archive = [IO.Compression.ZipFile]::OpenRead($env:CC_ARCHIVE)',
    'try { foreach ($name in @("node.exe", "LICENSE")) {',
    '$entry = $archive.GetEntry($env:CC_NODE_PREFIX + "/" + $name)',
    '[IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $env:CC_DESTINATION $name))',
    '} } finally { $archive.Dispose() }',
].join('\n')], {
    env: { ...process.env, CC_ARCHIVE: nodeZip, CC_DESTINATION: join(packageDir, 'runtime/node'), CC_NODE_PREFIX: 'node-v' + NODE_VERSION + '-win-x64' },
});
const buildTime = new Date();
for (const runtimeDir of ['pet/node_modules', 'runtime']) await stampTree(join(packageDir, runtimeDir), buildTime);
const manifest = {
    version: VERSION, platform: 'win-x64', nodeVersion: NODE_VERSION,
    electronVersion: (await readFile(join(packageDir, 'pet/node_modules/electron/dist/version'), 'utf8')).trim(),
    commits: { companion: rootSnapshot.commit, cohost: cohostSnapshot.commit, core: coreSnapshot.commit },
    runtimeArchives: { nodeSha256, electronSha256 },
    workshopId: '3835039157', files: await inventory(packageDir),
};
await writeFile(join(packageDir, 'release-manifest.json'), JSON.stringify(manifest, null, 4));
const zipPath = join(outputDir, packageName + '.zip');
createReleaseZip(packageDir, zipPath);
const checksum = createHash('sha256').update(await readFile(zipPath)).digest('hex');
await writeFile(join(outputDir, 'SHA256SUMS.txt'), checksum + '  ' + packageName + '.zip\n');
await cp(join(rootSnapshot.destination, 'tools/install-public.ps1'), join(outputDir, 'Install-Local.ps1'));
await writeFile(join(outputDir, 'Install.cmd'), '@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Local.ps1" -ArchivePath "%~dp0' + packageName + '.zip" -ChecksumPath "%~dp0SHA256SUMS.txt" %*\r\nexit /b %errorlevel%\r\n');
console.log(JSON.stringify({ outputDir, zipPath, bytes: (await stat(zipPath)).size, sha256: checksum }, null, 4));
