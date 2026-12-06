import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);

test('source window ownership accepts its recorded .NET start time with full precision', {
    skip: process.platform !== 'win32',
}, async () => {
    const command = String.raw`
        $ErrorActionPreference = 'Stop'
        . .\launcher\processes.ps1
        $petDir = (Get-Location).Path
        $start = (Get-Process -Id $PID).StartTime.ToUniversalTime()
        $record = @{ devRoot = $petDir; window = $PID; windowStartedAt = $start.ToString('o')
            installed = $true; dataRoot = $petDir; relay = $PID; relayStartedAt = $start.ToString('o') }
        $details = [pscustomobject]@{ ProcessId = $PID; CreationDate = $start.AddTicks(-1); CommandLine = 'shell\main.cjs'
            ExecutablePath = (Join-Path $petDir 'node_modules\electron\dist\electron.exe') }
        function Get-CimInstance($ClassName, $Filter) {
            if ($ClassName -ne 'Win32_Process' -or $Filter -ne "ProcessId=$PID") { throw 'Unexpected process query.' }
            return $details
        }
        if (!(Get-CompanionProcess $record 'window' $null $petDir)) { throw 'Source window was not recognized.' }
        if (Get-CompanionProcess $record 'window' $petDir $petDir) { throw 'Installed window accepted the fallback.' }
        $record.windowStartedAt = $start.AddTicks(1).ToString('o')
        if (Get-CompanionProcess $record 'window' $null $petDir) { throw 'One tick of difference must reject a stale PID.' }
        $record.windowStartedAt = $start.ToString('o')
        $details.CommandLine = 'relay.mjs'
        if (Get-CompanionProcess $record 'window' $null $petDir) { throw 'Incorrect window command was accepted.' }
        if (Get-CompanionProcess $record 'relay' $null $petDir) { throw 'A relay accepted the window fallback.' }
    `;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
        { cwd: new URL('../', import.meta.url), windowsHide: true });
});

test('source startup identifies foreign listeners on each configured port before launching services', {
    skip: process.platform !== 'win32',
}, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'companion-port-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'launcher'));
    await copyFile(new URL('../start.ps1', import.meta.url), join(dir, 'start.ps1'));
    await copyFile(new URL('../launcher/processes.ps1', import.meta.url), join(dir, 'launcher/processes.ps1'));
    const cohost = join(dir, 'cohost');
    await mkdir(join(cohost, 'examples/video-cohost'), { recursive: true });
    await writeFile(join(cohost, 'examples/video-cohost/start-server.ts'), '');

    const servers = [];
    t.after(async () => {
        for (const server of servers) {
            if (server.listening) await new Promise(resolve => server.close(resolve));
        }
    });
    for (let i = 0; i < 3; i++) {
        const server = createServer();
        servers.push(server);
        await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    }
    const [occupied, firstFree, secondFree] = servers.map(server => server.address().port);
    for (const server of servers.slice(1)) await new Promise(resolve => server.close(resolve));

    // The same PID in a record from another checkout must not authorize reuse or restart.
    const record = JSON.stringify({ devRoot: join(dir, 'another-checkout'), cl: process.pid,
        relay: process.pid, clStartedAt: new Date().toISOString(), relayStartedAt: new Date().toISOString() });
    const stateFile = join(dir, 'running-processes.json');
    await writeFile(stateFile, record);
    const variables = ['CHARACTERLIFE_PORT', 'CHARACTERLIFE_CONSOLE_PORT', 'PORT'];
    const command = [
        '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
        'try { & .\\start.ps1 -NoWindow -Demo } catch {',
        '    [Console]::WriteLine((@($env:CL_URL, $env:CHARACTERLIFE_CONSOLE_URL, $env:JINGJING_RELAY_ORIGIN) | ConvertTo-Json -Compress))',
        '    [Console]::Error.WriteLine($_.Exception.Message)',
        '    exit 1',
        '}',
    ].join('\n');
    for (const setting of variables) {
        const freePorts = [firstFree, secondFree];
        const ports = Object.fromEntries(variables.map(name => [name, String(name === setting ? occupied : freePorts.shift())]));
        const env = { ...process.env, ...ports, JINGJING_TEXT_ONLY: '1', CHARACTERLIFE_DIR: dir, JINGJING_COHOST_DIR: cohost };
        await assert.rejects(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
            { cwd: dir, env, windowsHide: true }), error => {
            assert.equal(error.code, 1);
            assert.match(error.stderr, new RegExp('端口 ' + occupied + ' .*node.*PID ' + process.pid + '.*占用', 'i'));
            assert.match(error.stderr, new RegExp('环境变量 ' + setting + ' '));
            assert.deepEqual(JSON.parse(error.stdout), variables.map(name => 'http://127.0.0.1:' + ports[name]));
            return true;
        });
        assert.equal(await readFile(stateFile, 'utf8'), record);
    }
});
