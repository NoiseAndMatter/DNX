/**
 * The `.dnx` backup format in the browser: core's packer with the browser's compressor bound.
 *
 * What a `.dnx` is, and why, is in `packages/core/src/project/dnxfile.ts` and `docs/dnx-backup-format.md`.
 */

import {
  type DeviceBackup,
  packBackup as packWith,
  projectFile as projectFileWith,
} from "@noiseandmatter/dnx-core/project/dnxfile.js";
import { deflateRaw } from "./zip.js";

/*
 * The format, the packer and the project-file builder are in `packages/core/src/project/dnxfile.ts`, and take the
 * compressor as a parameter so an Android host packs with the same code. Re-exported here, with the
 * browser's compressor bound, so every reader and writer of a backup keeps the import it had.
 */
export {
  DNX_VERSION,
  backupFileName,
  projectExtensionFor,
  type BackupEntry,
  type BackupManifest,
  type DeviceBackup,
} from "@noiseandmatter/dnx-core/project/dnxfile.js";

export function projectFile(name: string, firmwareVersion: string, payload: Uint8Array): Promise<Uint8Array> {
  return projectFileWith(name, firmwareVersion, payload, deflateRaw);
}

/** Pack a backup into one `.dnx`. */
export function packBackup(backup: DeviceBackup): Promise<Uint8Array> {
  return packWith(backup, deflateRaw);
}
