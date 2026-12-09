import { createHash, randomBytes } from 'node:crypto';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run inside a restricted staging directory. Generate credentials only for a
// new station. Existing pilot credentials are enrolled separately.
export async function prepareStation(spec, firmware, out) {
  const { machineId, serialPort, controlUrl, centralUrl, firmwareSha256, firmwareBuildId } = spec;
  if (typeof machineId !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(machineId) ||
      /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(machineId) ||
      typeof serialPort !== 'string' || !/^\/dev\/[A-Za-z0-9_./:-]+$/.test(serialPort) ||
      serialPort.split('/').includes('..')) throw Error('Invalid station or serial port');
  for (const origin of [controlUrl, centralUrl]) {
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.origin !== origin || u.username || u.password) throw Error('Expected a canonical HTTPS origin');
  }
  const image = await readFile(firmware);
  const sha = data => createHash('sha256').update(data).digest('hex');
  if (sha(image) !== firmwareSha256 || !/^[a-f0-9]{64}$/.test(firmwareBuildId) ||
      image[0] !== 0xe9 || !image.includes(Buffer.from(firmwareBuildId))) throw Error('Firmware identity mismatch');
  const dest = join(resolve(out), machineId);
  await mkdir(dest, { mode: 0o700 });
  const stage = join(dest, 'partial');
  await mkdir(stage, { mode: 0o700 });
  const sync = randomBytes(32).toString('hex');
  const key = randomBytes(32).toString('hex');
  const save = (name, data) => writeFile(join(stage, name), data, { mode: 0o600, flag: 'wx' });
  await save(machineId + '.json', JSON.stringify({ machineId, controlUrl, controlKey: key, syncSha256: sha(sync) }, null, 2));
  await save('edge.env.fragment', [
    'IS_EDGE_GATEWAY=true', 'GATEWAY_MACHINE_ID=' + machineId, 'SERIAL_PORT=' + serialPort,
    'CLOUD_BACKEND_URL=' + centralUrl, 'SYNC_API_KEY=' + sync, 'GATEWAY_CONTROL_KEY=' + key,
    'GATEWAY_CONTROL_ENABLE=false', 'PULSE_V2_EVENT_INGEST_ENABLE=true',
    'PULSE_V2_PRODUCTION_ENABLE=false', 'PULSE_V2_LIVE_WATCHDOG_ENABLE=false', ''
  ].join('\n'));
  await save('application.bin', image);
  await save('installation.json', JSON.stringify(spec, null, 2));
  await rename(stage, join(dest, 'prepared'));
  return join(dest, 'prepared');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [spec, firmware, out] = process.argv.slice(2);
  if (!out) throw Error('Usage: node prepare-station.mjs station.json approved-application.bin protected-output-directory');
  console.log(await prepareStation(JSON.parse(await readFile(spec, 'utf8')), firmware, out));
}
