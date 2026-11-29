import { spawn } from 'node:child_process';

/** Run a PowerShell script and collect the tail of its output. Mirrors config-app.mjs. */
export function runPowerShell(script, scriptArgs, { cwd, env = process.env, timeoutMs }) {
    return new Promise(resolvePromise => {
        const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...scriptArgs], {
            cwd, windowsHide: true, env,
        });
        let output = '';
        const collect = chunk => { output = (output + chunk.toString()).slice(-4000); };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        const timer = setTimeout(() => child.kill(), timeoutMs);
        child.on('error', error => { clearTimeout(timer); resolvePromise({ ok: false, output: error.message }); });
        // Use 'exit', not 'close': services started by the script inherit the pipes and keep them open.
        child.on('exit', code => {
            clearTimeout(timer);
            setTimeout(() => {
                child.stdout.destroy();
                child.stderr.destroy();
                resolvePromise({ ok: code === 0, code, output: output.trim() });
            }, 300);
        });
    });
}
