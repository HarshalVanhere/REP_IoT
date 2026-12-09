import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { installAcceptance } from './installAcceptance.mjs';

// Verification only unless --apply is explicitly provided. The caller must
// supply the same environment as the service; a mismatch blocks installation.
const values = {};
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (key === '--apply') { if (values.apply) throw Error('Duplicate --apply'); values.apply = true; continue; }
  if (!['--machine','--candidate','--key','--target','--backup','--source','--env'].includes(key) || values[key])
    throw Error('Unknown or duplicate argument: ' + key);
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw Error('Missing value for ' + key);
  values[key] = args[++i];
}
for (const key of ['--machine','--candidate','--key','--target','--backup','--source','--env'])
  if (!values[key]) throw Error('Missing argument: ' + key);
for (const key of ['--candidate','--key','--target','--backup','--source','--env'])
  if (!isAbsolute(values[key])) throw Error('Absolute path required: ' + key);
const require = createRequire(new URL('../backend/package.json', import.meta.url));
const result = require('dotenv').config({ path: values['--env'] });
if (result.error) throw result.error;
try {
  const installed = await installAcceptance({ machineId: values['--machine'], candidatePath: values['--candidate'],
    publicKeyPath: values['--key'], targetDir: values['--target'], backupDir: values['--backup'],
    sourceRoot: values['--source'], apply: !!values.apply });
  console.log(JSON.stringify(installed));
} catch (error) {
  console.error('STOP:', error.message, 'Check whether the record changed before retrying.');
  process.exitCode = 1;
}
