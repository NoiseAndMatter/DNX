/**
 * Opening a `.dnx` in the browser.
 *
 * The opener is `@noiseandmatter/dnx-core/project/dnxopen.js`, which takes the decompressor as a
 * parameter. This binds the browser's, so every page keeps the import it had.
 */

import { openBackup as openWith, type OpenedBackup } from "@noiseandmatter/dnx-core/project/dnxopen.js";
import { inflateRaw } from "./zip.js";

export {
  DnxError,
  type DamagedEntry,
  type OpenedBackup,
  type OpenedEntry,
} from "@noiseandmatter/dnx-core/project/dnxopen.js";

/** Open a `.dnx`. See the core module for what is refused and what is reported. */
export function openBackup(file: Uint8Array): Promise<OpenedBackup> {
  return openWith(file, inflateRaw);
}
