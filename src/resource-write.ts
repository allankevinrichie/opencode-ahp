import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, link, lstat, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface ResourceWriteRequest {
  data: Buffer;
  createOnly: boolean;
  mode: "truncate" | "append" | "insert";
  position: number;
  ifMatch?: string;
}

export function resourceEtag(size: number, mtime: number): string {
  return `W/"${size}-${mtime}"`;
}

function fsError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function targetStat(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameVersion(left: Stats | undefined, right: Stats | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameIdentity(left, right) && left.size === right.size && left.mode === right.mode &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function checkFilename(name: string): void {
  if (!name || name === "." || name === ".." || name.includes("\0")) {
    throw fsError("EINVAL", "resourceWrite requires a file name");
  }
  // A Win32 stream, device, or normalized alias is not an ordinary file entry.
  if (process.platform === "win32" && (
    /[:<>"|?*]/.test(name) || /[ .]$/.test(name) ||
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:[ .]|$)/i.test(name)
  )) {
    throw fsError("EINVAL", "resourceWrite requires an ordinary Windows file name");
  }
}

async function readCurrentBytes(path: string, expected: Stats): Promise<Buffer> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags);
  try {
    if (!sameVersion(expected, await handle.stat())) {
      throw fsError("ECONFLICT", "file changed before it could be read");
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function replacementBytes(path: string, current: Stats | undefined, request: ResourceWriteRequest): Promise<Buffer> {
  if (current === undefined || (request.mode === "truncate" && request.position === 0)) return request.data;
  return spliceResourceBytes(await readCurrentBytes(path, current), request);
}

/** Applies offsets to raw bytes and clamps them to the available file length. */
export function spliceResourceBytes(existing: Buffer, request: Pick<ResourceWriteRequest, "data" | "mode" | "position">): Buffer {
  const offset = request.mode === "append"
    ? Math.max(0, existing.length - request.position)
    : Math.min(request.position, existing.length);
  const prefix = existing.subarray(0, offset);
  return request.mode === "truncate"
    ? Buffer.concat([prefix, request.data])
    : Buffer.concat([prefix, request.data, existing.subarray(offset)]);
}

/** Stages complete contents beside the target before atomically replacing its directory entry. */
export function createResourceWriter() {
  const pending = new Map<string, Promise<void>>();

  return async function writeResource(
    absolutePath: string,
    request: ResourceWriteRequest,
    authorizeCanonicalPath: (path: string) => Promise<boolean>,
  ): Promise<void> {
    const name = basename(absolutePath);
    checkFilename(name);
    const requestedParent = dirname(absolutePath);
    const parent = await realpath(requestedParent);
    const target = join(parent, name);
    if (!(await authorizeCanonicalPath(target))) throw fsError("EACCES", "path is not permitted by host policy");

    const key = process.platform === "win32" ? target.toLowerCase() : target;
    const previous = pending.get(key);
    let release!: () => void;
    const reservation = new Promise<void>((resolve) => { release = resolve; });
    pending.set(key, reservation);
    try {
      await previous;
      const parentState = await stat(parent);
      if (!parentState.isDirectory()) throw fsError("ENOTDIR", "target parent is not a directory");
      if (await realpath(requestedParent) !== parent) throw fsError("ECONFLICT", "target parent changed");

      const current = await targetStat(target);
      if (request.ifMatch !== undefined && (current === undefined || request.ifMatch !== resourceEtag(current.size, current.mtimeMs))) {
        throw fsError("ECONFLICT", "file version does not match ifMatch");
      }
      if (request.createOnly && current !== undefined) throw fsError("EEXIST", "target already exists");
      if (current !== undefined) {
        if (!current.isFile()) throw fsError("EACCES", "only regular files may be overwritten");
        await access(target, constants.W_OK);
      }

      const data = await replacementBytes(target, current, request);
      const temporary = join(parent, `.opencode-ahp-${randomUUID()}.tmp`);
      const staged = await open(temporary, "wx", current === undefined ? 0o666 : 0o600);
      try {
        try {
          await staged.writeFile(data);
          if (current !== undefined) await staged.chmod(current.mode & 0o777);
          await staged.sync();
        } finally {
          await staged.close();
        }

        if (await realpath(requestedParent) !== parent || !sameIdentity(parentState, await stat(parent))) {
          throw fsError("ECONFLICT", "target parent changed");
        }
        // A hard link publishes a complete new file without replacing an entry that appeared concurrently.
        if (current === undefined) {
          await link(temporary, target);
        } else {
          if (!sameVersion(current, await targetStat(target))) throw fsError("ECONFLICT", "target file changed");
          await rename(temporary, target);
        }
      } finally {
        await unlink(temporary).catch(() => {});
      }
    } finally {
      release();
      if (pending.get(key) === reservation) pending.delete(key);
    }
  };
}
