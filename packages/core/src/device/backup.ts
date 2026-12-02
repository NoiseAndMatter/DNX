/**
 * Reading a whole instrument into a `.dnx`.
 *
 * The format itself, and everything about it that needs no instrument, is in `dnxfile.ts`. This is
 * the half that talks to a device.
 *
 * ## What a `.dnx` is
 *
 * A zip. Rename it and every file inside opens in DNX, in Elektron Transfer, or in anything that
 * reads a zip. That is deliberate: a backup format nobody but its author can open is a way of
 * losing music slowly, and this one degrades into a folder of ordinary `.dn2prj` files the moment
 * somebody needs it to.
 *
 * ```
 * manifest.json          what was read, from which instrument, and where each file belongs
 * projects/01 PRESETS.dn2prj
 * projects/02 COREVAULT.dn2prj
 * ...
 * ```
 *
 * ## The manifest is what makes a restore possible
 *
 * A `.dn2prj` does not know which slot it came from. The device addresses projects by index and
 * `/projects/PRESETS` is refused, so a folder of files alone cannot be put back. `manifest.json`
 * carries the slot for each entry, plus the instrument and firmware it came off, so a restore can
 * say what it is about to overwrite and refuse a backup taken from a different machine.
 *
 * ## Stored form, and why a raw backup is not a backup
 *
 * Every read here asks for the form that route stores. The device answers the same path two ways: the stored
 * payload, or the expanded image. **Only the stored form can be written back** — `refuseWrongForm`
 * rejects the other at the door.
 *
 * This is not a precaution against a hypothetical. The first overwrite run on hardware, 2026-08-15,
 * backed up a slot in raw form: 12.9 MB, no container header, saved under a `.dn2prj` name it had
 * no right to, and unwritable by the very function that produced it.
 *
 * It is also the difference between a backup that takes minutes and one that takes an hour. A DN2
 * project is **12,889,647 bytes raw and about 90 KB stored**, 6,294 chunks against roughly 40.
 *
 * ## Empty slots are skipped, and that is load-bearing
 *
 * A +Drive has 128 project slots. The instrument this was built against uses 18. Reading all 128
 * would spend most of an hour on slots holding nothing.
 *
 * ## What a whole instrument turned out to be
 *
 * The +Drive root holds **three** directories, not the two `device-storage.md` recorded:
 *
 * ```
 * /projects            128 slots
 * /soundbanks/A..H     256 sounds per bank    2,048
 * /kits/A..H           128 kits per bank      1,024
 * ```
 *
 * Sounds and kits open the same way projects do, by index under their bank: `/soundbanks/A/1`
 * reads in two chunks, `/kits/A/1` in three. Measured on a Digitone II, 2026-09-07. That was the
 * open question, and `0x54` did not freeze anything.
 *
 * **Unnamed entries are skipped**, the same rule projects use. A listing gives a name for anything
 * that exists, so an empty one costs nothing to leave out.
 */

import { wholeListing } from "./storage.js";
import { readFormOption } from "./storagewrite.js";
import { fileLengthFromHead } from "../project/container.js";
import { BANKS } from "../project/naming.js";
import { readStoredFile } from "./storagesession.js";
import { listProjects, type DriveProject } from "./drive.js";
import { projectPath } from "../project/driveslot.js";
import { listRequest, parseListing } from "./storage.js";
import type { ApiTransport } from "./storagesession.js";
import { type ConnectedDevice } from "./identify.js";
import { IDS_FOR, type MessageIds } from "./messageids.js";
import { extensionsFor } from "../project/objectextensions.js";
import { DNX_VERSION, type BackupEntry, type DeviceBackup } from "../project/dnxfile.js";
import { listInPages } from "./pagedlisting.js";
import { readStoreListing } from "./wavepoolread.js";
import { WAVERIDER, slotPath } from "./waveriderwrite.js";
import { WAVEPOOL, poolPath } from "./wavepoolwrite.js";
import { MODINFO_PATH } from "../waverider/modinfo.js";

export class BackupError extends Error {}

/** How a slot read reports itself while it runs. */
/** One kind of thing, and how far through it the read has got. */
export interface BackupStage {
  /** `projects`, `soundbanks`, `kits`, `waverider`, `wavepool` or `modinfo`. */
  kind: string;
  done: number;
  total: number;
  state: "pending" | "reading" | "done";
}

export interface BackupProgress {
  /** Items finished, out of `total`. Both are known before the first read. */
  done: number;
  total: number;
  /** What is being read now. */
  name: string;
  /** `projects`, `soundbanks` or `kits`, so a caller can say which stage it is in. */
  kind: string;
  /** Bytes of the current item so far. Reported for projects, which are the slow ones. */
  bytes: number;
  /**
   * Every kind, in read order, each with its own count.
   *
   * **One bar cannot say what a backup is doing.** 1,835 sounds and 18 projects share a total, so a
   * bar at 40% is somewhere in the sounds and gives no clue which parts are safely read. A row per
   * kind says that at a glance, and says which is still pending.
   */
  stages: BackupStage[];
}

/**
 * What a backup needs from its host, beyond the instrument itself.
 *
 * Both exist because core owns neither. `ids` is the host's one numbering space, since an
 * allocator per caller is the collision this codebase has paid for twice. `wrapProject` is a zip,
 * and a zip needs a compression codec the browser and Android each supply their own way; the
 * archive module took the same shape in item 6.
 */
export interface BackupHost {
  ids: MessageIds;
  /**
   * Put a project payload inside a real project file, or leave it as it came.
   *
   * **Omitted means the payloads are written raw**, under a name that does not claim to be a
   * project file, which is also what happens when the instrument did not say what firmware it is
   * running. A container with a made-up firmware in it is the plausible-looking wrong field this
   * codebase keeps paying for.
   */
  wrapProject?: (name: string, firmwareVersion: string, payload: Uint8Array) => Promise<Uint8Array>;
}

export interface BackupOptions {
  /** Which slots to read. Omitted means every occupied one. */
  slots?: readonly number[];
  /**
   * What to read. Omitted means everything the instrument holds.
   *
   * Sounds and kits are 3,072 small reads against 18 large ones, so a person who wants their
   * projects back in under a minute can ask for those alone.
   */
  kinds?: readonly string[];
  onProgress?: (progress: BackupProgress) => void;
  /** Called once, before the listing, which takes a moment and looks like nothing happening. */
  onList?: () => void;
  /** Cooperative cancellation, checked between slots rather than mid-file. */
  shouldStop?: () => boolean;
  /**
   * When the backup was taken, for the manifest. Defaults to now.
   *
   * A parameter so a test can assert on a manifest without matching a timestamp, and so nothing
   * platform-free reads a clock it was not handed.
   */
  now?: () => Date;
}

/** A file name that survives a zip, a file system and a round trip through either. */
function safeName(slot: number, name: string, extension: string): string {
  // The slot leads, because it is what addresses the project and what the instrument's own screen
  // shows. Two projects on one +Drive may share a name; two cannot share a slot.
  return `projects/${String(slot).padStart(3, "0")} ${safeLeaf(name)}${extension}`;
}

/**
 * Reads that fail in a row before the backup takes the instrument to have gone.
 *
 * A cable pulled at item 30 of 1,869 used to cost every remaining item an open timeout and a close
 * timeout, about five hours, with nothing saved until the end. Three in a row is past what a
 * single bad slot does, and well short of what a lost connection costs.
 */
const GIVE_UP_AFTER = 3;

/** One readable thing on the +Drive, wherever it lives. */
interface DriveItem {
  path: string;
  file: string;
  name: string;
  slot: number;
  /** `projects`, `soundbanks` or `kits`. Decides whether the bytes need wrapping. */
  kind: string;
}

/** List a directory, keeping only the entries that hold something. */
async function listNamed(
  transport: ApiTransport, ids: MessageIds, path: string,
): Promise<{ index: number; name: string }[]> {
  const id = ids.reserve(IDS_FOR.oneMessage);
  const reply = await transport.request(listRequest(id, path), id, 10_000);
  return wholeListing(reply, path).entries
    .filter((entry) => entry.name.trim().length > 0)
    .map((entry) => ({ index: entry.index, name: entry.name }));
}

/**
 * The directories this +Drive actually has, by name.
 *
 * A Digitone II root holds `projects`, `soundbanks` and `kits`. A **Digitone 1 holds the first two
 * and answers `Invalid path` for `/kits`** — measured 2026-09-07, where it took the whole backup
 * down with it. Every project and every sound had already been listed; the run ended with nothing
 * saved because one directory the instrument never had was asked for anyway.
 *
 * Asking the root costs one message, and it is also right for a firmware that adds a fourth
 * directory. Deciding from the product id would not be.
 */
async function driveKinds(transport: ApiTransport, ids: MessageIds): Promise<Set<string>> {
  return new Set((await listNamed(transport, ids, "/")).map((entry) => entry.name));
}

/**
 * Everything on the +Drive worth reading, in the order it will be read.
 *
 * Projects first, because they are the thing somebody is most afraid of losing and a backup that
 * is interrupted should have them. Sounds and kits follow, then the roots a Waverider build adds.
 */
/**
 * The roots a Waverider build adds, read in this order. `samples` is not here: core on `main` has
 * no reader for it, so it stays in `skipped`.
 */
const MOD_ROOTS = ["waverider", "wavepool", "modinfo"] as const;

/** Every kind a backup reads when the caller does not choose. */
const ALL_KINDS = ["projects", "soundbanks", "kits", ...MOD_ROOTS];

/**
 * The +Drive directories this backup knows how to read.
 *
 * Anything else on the drive is reported rather than ignored — see `skipped` below.
 */
const HANDLED = new Set(["projects", "soundbanks", "kits", ...MOD_ROOTS]);

async function everything(
  transport: ApiTransport, ids: MessageIds, kinds: readonly string[], sound: string,
): Promise<{ items: DriveItem[]; contents: string[]; skipped: string[]; failed: ListFailure[] }> {
  const items: DriveItem[] = [];
  const contents: string[] = [];
  const present = await driveKinds(transport, ids);

  /*
   * **A directory this code has never heard of.**
   *
   * `driveKinds` asks the instrument what is on its drive rather than deciding from the product
   * id, which is right and is what stopped a Digitone 1 backup dying on `/kits`. But everything
   * below handles three names, so a fourth would have been found and then quietly passed over: the
   * backup would finish, report success, and be missing something nobody could name.
   *
   * A backup that is silently incomplete is the worst kind, because the omission surfaces at
   * restore time. So an unhandled directory is carried into the manifest and said out loud. DNX
   * still cannot read it — that would need the format — but the reader learns it exists.
   */
  const skipped = [...present].filter((name) => !HANDLED.has(name)).sort();


  if (kinds.includes("soundbanks") && present.has("soundbanks")) {
    let any = false;
    for (const bank of BANKS) {
      for (const entry of await listNamed(transport, ids, `/soundbanks/${bank}`)) {
        any = true;
        items.push({
          path: `/soundbanks/${bank}/${entry.index}`,
          file: `soundbanks/${bank}/${String(entry.index).padStart(3, "0")} ${safeLeaf(entry.name)}${sound}`,
          name: entry.name,
          slot: entry.index,
          kind: "soundbanks",
        });
      }
    }
    if (any) contents.push("soundbanks");
  }

  if (kinds.includes("kits") && present.has("kits")) {
    let any = false;
    for (const bank of BANKS) {
      for (const entry of await listNamed(transport, ids, `/kits/${bank}`)) {
        any = true;
        items.push({
          path: `/kits/${bank}/${entry.index}`,
          // Only a Digitone II has kits, so this one extension is not the instrument's to choose.
          file: `kits/${bank}/${String(entry.index).padStart(3, "0")} ${safeLeaf(entry.name)}.dn2kit`,
          name: entry.name,
          slot: entry.index,
          kind: "kits",
        });
      }
    }
    if (any) contents.push("kits");
  }

  /*
   * **The Waverider roots go last.** Three reads failing in a row end the run, and a route that
   * refuses on some build must not cost the sounds and kits after it.
   */
  const mod = await modItems(transport, ids, kinds, present);
  items.push(...mod.items);
  contents.push(...mod.contents);

  return { items, contents, skipped, failed: mod.failed };
}

/** A directory whose listing failed, so nothing in it was read. */
interface ListFailure { source: string; name: string; why: string }

/**
 * The Waverider roots: the wavetable store, each project's pool and the build record.
 *
 * **All three are raw**, which `readFormOption` already knows per route, so the read loop needs
 * nothing new. The manifest then says `"mixed"`, and a reader that only knows `"stored"` refuses
 * the file. The owner accepted that on 2026-12-02: the page always serves the current DNX.
 *
 * **Copy only.** Nothing restores these yet. `modinfo` never will, because the session refuses a
 * write to it: it is a record of which build was installed when the backup was taken.
 *
 * **A listing that fails costs that root, never the projects.** It is recorded the way a slot
 * that fails to read is, and the backup goes on.
 *
 * Which slots are read:
 * - `/waverider`: the occupied slots of a 256-slot listing, as the Library's store pane lists them.
 * - `/wavepool`: project slots 0..128 that hold a stored record. The firmware's listing sets the
 *   used flag for exactly those (`wp_list_fill`, `csrc/wrstore/poolroute.c`). A slot with no
 *   record reads as a pool that follows the store, which a backup has no reason to keep.
 * - `/modinfo/0`: the one record.
 */
async function modItems(
  transport: ApiTransport, ids: MessageIds, kinds: readonly string[], present: Set<string>,
): Promise<{ items: DriveItem[]; contents: string[]; failed: ListFailure[] }> {
  const items: DriveItem[] = [];
  const contents: string[] = [];
  const failed: ListFailure[] = [];
  const wanted = (root: string): boolean => kinds.includes(root) && present.has(root);
  const pad = (n: number): string => String(n).padStart(3, "0");

  const listed = async (root: string, list: () => Promise<DriveItem[]>): Promise<void> => {
    try {
      const found = await list();
      items.push(...found);
      if (found.length > 0) contents.push(root);
    } catch (error) {
      failed.push({ source: `/${root}`, name: root, why: `not listed: ${String(error)}` });
    }
  };

  if (wanted("waverider")) {
    await listed("waverider", async () =>
      (await readStoreListing(transport, ids)).filter((s) => s.occupied).map((s) => ({
        path: slotPath(s.slot),
        file: `waverider/${pad(s.slot)} ${safeLeaf(s.name ?? "")}.bin`,
        name: s.name ?? `slot ${s.slot}`,
        slot: s.slot,
        kind: "waverider",
      })));
  }

  if (wanted("wavepool")) {
    await listed("wavepool", async () =>
      (await listInPages(transport, WAVEPOOL, () => ids.reserve(IDS_FOR.oneMessage), 10_000))
        .filter((e) => e.occupied === true)
        .map((e) => ({
          path: poolPath(e.index),
          file: `wavepool/${pad(e.index)} ${safeLeaf(e.name)}.bin`,
          name: e.name.trim() || `pool ${e.index}`,
          slot: e.index,
          kind: "wavepool",
        })));
  }

  if (wanted("modinfo")) {
    items.push({ path: MODINFO_PATH, file: "modinfo/000 modinfo.bin", name: "modinfo", slot: 0, kind: "modinfo" });
    contents.push("modinfo");
  }

  return { items, contents, failed };
}

/**
 * A single path segment a file system will accept.
 *
 * The backslash too: a Windows archive tool reads `A\B` as a folder `A` holding `B`, so a sound
 * named that way came out of a hand-extracted backup in the wrong place.
 */
function safeLeaf(name: string): string {
  return name.replace(/[^ -~]/g, "").replace(/[\\\/:*?"<>|]/g, "-").trim() || "UNNAMED";
}

/**
 * Read every occupied project slot off an instrument.
 *
 * Slots that fail are **reported and skipped**, never silently dropped: a backup missing one
 * project is worth having, and a backup that quietly lost one is not.
 */
export async function backupDevice(
  device: ConnectedDevice,
  host: BackupHost,
  options: BackupOptions = {},
): Promise<{ backup: DeviceBackup; failed: { slot: number; name: string; source: string; why: string }[] }> {
  const kinds = options.kinds ?? ALL_KINDS;
  const transport = device.api;
  // A backup's file names are the only thing saying which instrument the bytes came off once the
  // zip is open somewhere else.
  const extension = extensionsFor(device.productId);

  /*
   * **Everything is listed before anything is read.** A progress bar needs a denominator, and one
   * that arrives after the projects are done would jump from "18 of 18" to "18 of 1,869" halfway
   * through. Listing costs 17 messages against 1,869 reads, so knowing the total up front is
   * effectively free.
   */
  options.onList?.();
  const listed = await listProjects(transport, { msgId: host.ids.reserve(IDS_FOR.oneMessage) });
  const occupied = listed.filter((p) => p.name.trim().length > 0);
  const chosen = options.slots
    ? occupied.filter((p) => options.slots!.includes(p.index))
    : occupied;

  const items: DriveItem[] = [];
  const contents: string[] = [];

  /*
   * Projects lead. A backup interrupted halfway should hold the thing somebody is most afraid of
   * losing, and 3,072 small reads take longer than 18 large ones.
   */
  if (kinds.includes("projects") && chosen.length > 0) {
    contents.push("projects");
    for (const project of chosen) {
      items.push({
        path: projectPath(project.index),
        file: safeName(project.index, project.name, extension.project),
        name: project.name,
        slot: project.index,
        kind: "projects",
      });
    }
  }

  const rest = await everything(transport, host.ids, kinds, extension.sound);
  items.push(...rest.items);
  contents.push(...rest.contents);

  const listFailed = rest.failed;

  if (items.length === 0) {
    throw new BackupError(
      listed.length === 0
        ? "The +Drive listing came back empty, so there is nothing to back up."
        : "Everything on this +Drive is empty. There is nothing to back up.",
    );
  }

  const files: { path: string; bytes: Uint8Array }[] = [];
  const entries: BackupEntry[] = [];
  const failed: { slot: number; name: string; source: string; why: string }[] =
    listFailed.map((f) => ({ slot: 0, ...f }));
  const total = items.length;
  let inARow = 0;
  /** The items from `from` on, recorded as not read, and why. */
  const notRead = (from: number, why: string): void => {
    for (const item of items.slice(from)) {
      failed.push({ slot: item.slot, name: item.name, source: item.path, why });
    }
  };

  /*
   * Counted per kind as well as overall. The totals come from the listing, so every row is complete
   * before the first read and a pending kind shows its size rather than a blank.
   */
  const stages: BackupStage[] = contents.map((kind) => ({
    kind,
    done: 0,
    total: items.filter((i) => i.kind === kind).length,
    state: "pending" as const,
  }));
  const stageOf = (kind: string): BackupStage | undefined => stages.find((g) => g.kind === kind);
  const snapshot = (): BackupStage[] => stages.map((g) => ({ ...g }));

  for (const [at, item] of items.entries()) {
    if (options.shouldStop?.()) {
      notRead(at, "the backup was stopped before it was read");
      break;
    }
    const stage = stageOf(item.kind);
    if (stage) stage.state = "reading";
    options.onProgress?.({
      done: at, total, name: item.name, kind: item.kind, bytes: 0, stages: snapshot(),
    });

    try {
      const read = await readStoredFile(item.path, {
        transport,
        // The whole reason this is a minute rather than an hour, and the form a write accepts on
        // this route. **Per item, not per backup**: this walks whatever the device lists, so a
        // modded instrument puts routes here that store a different form, and a backup taken in
        // the wrong one holds a file the write path refuses. See `readFormOption`.
        ...readFormOption(item.path),
        msgId: host.ids.reserve(IDS_FOR.wholeProject),
        totalFromHead: fileLengthFromHead,
        ...(item.kind === "projects"
          ? {
              onProgress: (_chunks: number, bytes: number) => {
                options.onProgress?.({
                  done: at, total, name: item.name, kind: item.kind, bytes, stages: snapshot(),
                });
              },
            }
          : {}),
      });

      /*
       * **A project is wrapped into a real project file; a sound and a kit are already objects.**
       *
       * The device sends a project as a payload, and a `.dn2prj` — or a `.dnprj` off a Digitone 1 —
       * is that payload inside a container. The first backup written here saved payloads under a `.dn2prj` name and not one
       * of the eighteen files parsed. Sounds and kits arrive carrying the Elektron object magic
       * already, so they are written through untouched.
       *
       * Wrapping needs the instrument's firmware, which it may not have answered. With no firmware
       * there is nothing honest to put in the container, so the payload keeps a name that does not
       * claim to be a project file.
       */
      const wrap = item.kind === "projects" && host.wrapProject ? device.firmwareVersion : undefined;
      const file = item.kind === "projects" && !wrap
        ? safeName(item.slot, item.name, ".payload")
        : item.file;
      const bytes = wrap ? await host.wrapProject!(item.name, wrap, read.bytes) : read.bytes;

      files.push({ path: file, bytes });
      entries.push({
        file, source: item.path, slot: item.slot, name: item.name, bytes: bytes.length,
        // Recorded per entry because the form is the route's, and a restore writes back per entry.
        form: readFormOption(item.path).form === undefined ? "raw" : "stored",
      });
      inARow = 0;
    } catch (error) {
      failed.push({ slot: item.slot, name: item.name, source: item.path, why: String(error) });
      inARow++;
    }

    /*
     * The count moves whether the read succeeded or failed, because it is a count of what has been
     * attempted. A row that stalls on a failure would say the backup had stopped when it had not.
     */
    if (stage) {
      stage.done++;
      if (stage.done >= stage.total) stage.state = "done";
    }

    // Gone, not one bad slot. What was read is kept, and saved like any other backup.
    if (inARow >= GIVE_UP_AFTER) {
      notRead(at + 1, `not read: the instrument stopped answering (${GIVE_UP_AFTER} reads in a row failed)`);
      break;
    }
  }

  for (const stage of stages) if (stage.done >= stage.total) stage.state = "done";
  options.onProgress?.({
    done: entries.length, total, name: "", kind: "", bytes: 0, stages: snapshot(),
  });

  return {
    backup: {
      manifest: {
        dnx: DNX_VERSION,
        taken: (options.now?.() ?? new Date()).toISOString(),
        device: {
          name: device.name,
          productId: device.productId,
          ...(device.firmwareVersion === undefined ? {} : { firmwareVersion: device.firmwareVersion }),
        },
        contents,
        // `samples` on a Bloom build, empty on a stock one. Present so a restore can tell "nothing else was
        // there" from "something else was there and this file does not have it".
        skipped: rest.skipped,
        ...(failed.length === 0
          ? {}
          : { failed: failed.map(({ source, name, why }) => ({ source, name, why })) }),
        // `"mixed"` the moment two routes disagree, which only a custom route can cause today.
        // Derived rather than declared: a constant here was true until `/waverider` stored the raw
        // form, and a manifest that states the wrong form is worse than one that omits it, because
        // a restore acts on it.
        form: entries.every((e) => e.form === "stored") ? "stored" : "mixed",
        entries,
      },
      files,
    },
    failed,
  };
}
