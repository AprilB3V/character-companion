import { prepareInstalledModel } from './companion-model.mjs';
import { getModelStatus } from './model-status.mjs';

const status = await prepareInstalledModel() || getModelStatus();
console.log(JSON.stringify(status));
process.exitCode = status.ready ? 0 : 2;
