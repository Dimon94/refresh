import * as NodeModule from "node:module";

const unavailableLockModule = 69;
const lockModuleVersion = "3.3.6";

export function resolveLegacyDatabase(fs, entry) {
  if (fs.lstatSync(entry, { throwIfNoEntry: false }) === undefined) {
    if (
      ["-wal", "-journal"].some((suffix) => fs.lstatSync(entry + suffix, { throwIfNoEntry: false }))
    ) {
      throw new Error(
        `The legacy database is missing while its journal is still present: ${entry}.`,
      );
    }
    return null;
  }
  const path = fs.realpathSync.native(entry);
  const stat = fs.statSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error(`Expected a database at ${entry}.`);
  return { path, identity: `${stat.dev}:${stat.ino}` };
}

function snapshotLegacyDatabases(
  { files, rawDir, moduleFrom },
  require,
  version,
  unavailable,
  resolveDatabase,
) {
  const fs = require("node:fs");
  const { ENOENT, ELOOP } = require("node:os").constants.errno;
  const path = require("node:path");
  const { platform, arch } = require("node:process");
  const { DatabaseSync } = require("node:sqlite");
  const { getSystemErrorName } = require("node:util");
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    throw new Error("SQLite snapshot locking is unavailable on this platform.");
  }

  let koffi;
  try {
    const from = require("node:module").createRequire(moduleFrom);
    koffi = from("koffi");
    if (koffi.version !== version) throw new Error("Expected Koffi " + version);
  } catch (error) {
    console.error("Could not load the SQLite snapshot lock module:", error.message);
    process.exitCode = unavailable;
    return;
  }

  const buffer = Buffer.alloc(64 * 1024);
  const journalSuffixes = ["-wal", "-journal"];
  const identify = ({ dev, ino }) => `${dev}:${ino}`;
  const copyOpened = (target, read) => {
    const fd = fs.openSync(target, "wx", 0o600);
    try {
      let size;
      while ((size = read(buffer)) > 0) fs.writeFileSync(fd, buffer.subarray(0, size));
    } finally {
      fs.closeSync(fd);
    }
  };
  function windowsLock() {
    const library = koffi.load("kernel32.dll");
    const open = library.func(
      "void * __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)",
    );
    const read = library.func(
      "int __stdcall ReadFile(void *, void *, uint32_t, _Out_ uint32_t *, void *)",
    );
    const close = library.func("int __stdcall CloseHandle(void *)");
    const error = library.func("uint32_t __stdcall GetLastError()");
    const openGuard = (name, sharing, flags) => {
      const handle = open(name, 0x80000000, sharing, null, 3, flags, null);
      if (BigInt.asIntN(64, koffi.address(handle)) === -1n) {
        throw new Error(`Could not guard ${name} (Windows error ${error()}).`);
      }
      return handle;
    };
    return (source) => {
      // Keep the directory name bound and deny all sharing on the database.
      const directory = openGuard(path.dirname(source), 3, 0x02000000);
      const journals = [];
      let handle;
      const release = () => {
        for (const [, file] of journals) close(file);
        if (handle !== undefined) close(handle);
        close(directory);
      };
      try {
        handle = openGuard(source, 0, 0x80);
        for (const suffix of journalSuffixes) {
          if (fs.lstatSync(source + suffix, { throwIfNoEntry: false })) {
            journals.push([suffix, openGuard(source + suffix, 0, 0x80)]);
          }
        }
      } catch (failure) {
        release();
        throw failure;
      }
      const bytes = [0];
      const readFrom = (file, buffer) => {
        if (!read(file, buffer, buffer.length, bytes, null)) {
          throw new Error(`Could not read ${source} (Windows error ${error()}).`);
        }
        return bytes[0];
      };
      return {
        read: (buffer) => readFrom(handle, buffer),
        copyJournals(target) {
          for (const [suffix, file] of journals) {
            copyOpened(target + suffix, (buffer) => readFrom(file, buffer));
          }
        },
        close: release,
      };
    };
  }

  function posixLock() {
    const darwin = platform === "darwin";
    const flock = koffi.struct(
      darwin
        ? {
            start: "int64_t",
            length: "int64_t",
            pid: "int32_t",
            type: "int16_t",
            whence: "int16_t",
          }
        : {
            type: "int16_t",
            whence: "int16_t",
            start: "int64_t",
            length: "int64_t",
            pid: "int32_t",
          },
    );
    const lib = koffi.load(null);
    const fcntl = lib.func("int fcntl(int fd, int cmd, ...)");
    const openat = lib.func("int openat(int dirfd, str name, int flags, ...)");
    const lock = (fd, file, exclusive, start, length) => {
      const type = exclusive ? (darwin ? 3 : 1) : darwin ? 1 : 0;
      if (
        fcntl(fd, darwin ? 8 : 6, koffi.pointer(flock), { start, length, type, whence: 0, pid: 0 })
      ) {
        throw new Error(`Could not lock ${file} (errno ${koffi.errno()}).`);
      }
      const opened = fs.fstatSync(fd, { bigint: true });
      const current = fs.statSync(file, { bigint: true });
      if (identify(opened) !== identify(current)) {
        throw new Error(`The file changed while acquiring its snapshot lock: ${file}.`);
      }
    };
    return (source, identity) => {
      const shm = source + "-shm";
      const directory = fs.openSync(path.dirname(source), "r");
      const descriptors = [directory];
      const filename = path.basename(source);
      const openRelative = (name, flags, optional = false) => {
        let fd = openat(directory, name, flags | fs.constants.O_NOFOLLOW);
        if (fd < 0) {
          const firstError = koffi.errno();
          if (optional && firstError === ENOENT) return;
          if (firstError === ELOOP) fd = openat(directory, name, flags);
          if (fd < 0) {
            const code = getSystemErrorName(-koffi.errno());
            throw new Error(
              `Could not read legacy SQLite file ${path.join(path.dirname(source), name)} (${code}).`,
            );
          }
        }
        descriptors.push(fd);
        return fd;
      };
      const journals = [];
      const close = () => {
        for (const fd of descriptors.reverse()) fs.closeSync(fd);
      };
      try {
        const index = openRelative(filename + "-shm", fs.constants.O_RDONLY, true);
        // fcntl needs a writable descriptor for an exclusive lock. Only read through it.
        const main = openRelative(
          filename,
          index === undefined ? fs.constants.O_RDWR : fs.constants.O_RDONLY,
        );
        if (identify(fs.fstatSync(main, { bigint: true })) !== identity) {
          throw new Error(`The legacy database was replaced at ${source}.`);
        }
        lock(main, source, index === undefined, 0x40000000, 512);
        if (index !== undefined) {
          // SQLite's WAL index reserves byte 128 for its lifetime lock and 120–122 for
          // writes, checkpoints, and recovery. Holding read locks freezes durable data.
          lock(index, shm, false, 128, 1);
          lock(index, shm, false, 120, 3);
        }
        // Pin the journals through the same directory as the guarded database.
        for (const suffix of journalSuffixes) {
          const fd = openRelative(filename + suffix, fs.constants.O_RDONLY, true);
          if (fd !== undefined) journals.push([suffix, fd]);
        }
        return {
          read: (buffer) => fs.readSync(main, buffer),
          copyJournals(target) {
            for (const [suffix, fd] of journals) {
              copyOpened(target + suffix, (buffer) => fs.readSync(fd, buffer));
            }
          },
          close,
        };
      } catch (error) {
        close();
        throw error;
      }
    };
  }

  function rejectSuperJournal(raw) {
    const journal = raw + "-journal";
    const size = fs.statSync(journal, { throwIfNoEntry: false })?.size;
    if (size === undefined || size < 16) return;
    const fd = fs.openSync(journal, "r");
    const footer = Buffer.alloc(16);
    try {
      if (fs.readSync(fd, footer, 0, footer.length, size - footer.length) !== footer.length) {
        throw new Error(`Could not read the staged journal footer at ${journal}.`);
      }
    } finally {
      fs.closeSync(fd);
    }
    // A super-journal names a source file that recovery can delete, even on a private copy.
    const length = footer.readUInt32BE(0);
    if (
      length > 0 &&
      length <= size - 16 &&
      footer.subarray(8).toString("hex") === "d9d505f920a163d7"
    ) {
      throw new Error(
        "Recover the pending multi-database transaction in the legacy instance before retrying.",
      );
    }
  }

  const lockDatabase = platform === "win32" ? windowsLock() : posixLock();
  const snapshots = new Map();
  const present = files.filter(({ source }) => source !== null);
  const checkInventory = () => {
    for (const { entry, source, identity } of files) {
      const current = resolveDatabase(fs, entry);
      if ((current?.path ?? null) !== source || (current?.identity ?? null) !== identity) {
        throw new Error(`The legacy database inventory changed at ${entry}.`);
      }
    }
  };
  fs.mkdirSync(rawDir, { mode: 0o700 });
  try {
    for (const { source, identity } of present) {
      if (!snapshots.has(source)) {
        const raw = path.join(rawDir, snapshots.size + ".sqlite");
        snapshots.set(source, { raw, lock: lockDatabase(source, identity) });
      }
    }
    checkInventory();
    for (const { raw, lock } of snapshots.values()) {
      copyOpened(raw, lock.read);
      lock.copyJournals(raw);
      rejectSuperJournal(raw);
    }
    checkInventory();
  } finally {
    for (const { lock } of snapshots.values()) lock.close();
  }
  for (const { source, target } of present) {
    const { raw } = snapshots.get(source);
    const database = new DatabaseSync(raw);
    try {
      fs.closeSync(fs.openSync(target, "wx", 0o600));
      database.prepare("VACUUM INTO ?").run(target);
    } finally {
      database.close();
    }
  }
}

export const snapshotWorkerSource =
  `(${snapshotLegacyDatabases.toString()})(JSON.parse(process.argv[1]), require, ` +
  `${JSON.stringify(lockModuleVersion)}, ${unavailableLockModule}, ${resolveLegacyDatabase.toString()})`;

export { lockModuleVersion, unavailableLockModule };

export function runSnapshotWorker(args) {
  snapshotLegacyDatabases(
    JSON.parse(args),
    NodeModule.createRequire(import.meta.url),
    lockModuleVersion,
    unavailableLockModule,
    resolveLegacyDatabase,
  );
}
