import { getModelStatus } from './model-status.mjs';

import { prepareInstalledModel } from './companion-model.mjs';
import { prepareHostConsole } from './launcher/owner-console.mjs';

const modelStatus = await prepareInstalledModel() || getModelStatus();
if (!modelStatus.ready) {
    throw new Error('Model configuration is required. Run Configure.cmd, save the settings, and start again.');
}
if (modelStatus.mode === 'demo') {
    // Explicit demo runs must remain offline even if real credentials exist.
    process.env.DEEPSEEK_API_KEY = '';
    process.env.JINGJING_THINKING = '0';
    process.env.CHARACTERLIFE_THINK_API_KEY = '';
}
if (process.env.CL_COMPANION_INSTALLED === '1') await prepareHostConsole(modelStatus.mode === 'demo');
if (process.env.CL_COMPANION_PACK || process.env.CL_COMPANION_CHARACTER_ID || process.env.CL_COMPANION_TEMPLATE_ID) {
    const { startDesktopKernel } = await import('./desktop-character.mjs');
    await startDesktopKernel(modelStatus);
} else {
    await import('../vendor/CharacterLife-VideoCohost/examples/video-cohost/start-server.ts');
}
