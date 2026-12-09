import { Duplex } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
let negotiated;
export const negotiatedWire = new Promise(resolve => { negotiated = resolve; });

// Only loaded by the disposable HTTP fixture's Node loader.
export class SerialPort extends Duplex {
  open(callback) {
    if (process.env.SERIAL_PORT !== 'fixture-wire') throw Error('Unexpected serial fixture');
    this.wire = spawn(fileURLToPath(new URL('../../build-check/production_wire.exe', import.meta.url)), [], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.wire.stdout.on('data', chunk => this.push(chunk));
    this.wire.once('spawn', () => { this.isOpen = true; callback(); });
    process.once('disconnect', () => this.wire.kill());
  }
  _read() {}
  _write(chunk, encoding, callback) {
    this.wire.stdin.write(chunk, encoding, err => {
      if (!err && chunk.toString().includes('"productionReady":true')) negotiated();
      callback(err);
    });
  }
}
