// A stable, anonymous id for this machine: a hash of the id the OS keeps, so the raw id never
// leaves the machine. Trial keys are bound to it (the key's `mid`), one trial per machine.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The hash a raw OS machine id gives; what a key's `mid` holds. */
export function machineHash(rawId: string): string {
  return createHash('sha256').update(`paneherd-machine:${rawId.trim().toLowerCase()}`).digest('hex').slice(0, 32);
}

async function rawMachineId(platform: NodeJS.Platform): Promise<string | null> {
  try {
    if (platform === 'win32') {
      const { stdout } = await run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { windowsHide: true, timeout: 5000 });
      return /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(stdout)?.[1] ?? null;
    }
    if (platform === 'darwin') {
      const { stdout } = await run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 5000 });
      return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout)?.[1] ?? null;
    }
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      const id = (await readFile(file, 'utf8').catch(() => '')).trim();
      if (id) return id;
    }
    return null;
  } catch {
    return null;
  }
}

let cached: Promise<string | null> | undefined;

/** This machine's hash, or null when the OS keeps no id the CLI can read. */
export function machineId(platform: NodeJS.Platform = process.platform): Promise<string | null> {
  cached ??= rawMachineId(platform).then((id) => (id ? machineHash(id) : null));
  return cached;
}
