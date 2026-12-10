import * as NodeModule from "node:module";

const unavailableLockModule = 69;
const lockModuleVersion = "3.3.6";

function snapshotLegacyDatabases({ files, rawDir, moduleFrom }, require, version, unavailable) {
  const fs = require("node:fs");
  const path = require("node:path");
  const { platform, arch } = require("node:process");
  const { DatabaseSync } = require("node:sqlite");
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
  const copyOpened = (target, read) => {
    const fd = fs.openSync(target, "wx", 0o600);
    try {
      let size;
      while ((size = read(buffer)) > 0) fs.writeFileSync(fd, buffer.subarray(0, size));
    } finally {
      fs.closeSync(fd);
    }
  };
  const copyJournals = (source, target) => {
    for (const suffix of ["-wal", "-journal"]) {
      if (fs.statSync(source + suffix, { throwIfNoEntry: false })) {
        fs.copyFileSync(source + suffix, target + suffix, fs.constants.COPYFILE_EXCL);
      }
    }
  };

  function windowsCapture() {
    const library = koffi.load("kernel32.dll");
    const open = library.func(
      "void * __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)",
    );
    const read = library.func(
      "int __stdcall ReadFile(void *, void *, uint32_t, _Out_ uint32_t *, void *)",
    );
    const close = library.func("int __stdcall CloseHandle(void *)");
    const error = library.func("uint32_t __stdcall GetLastError()");
    return (source, target) => {
      // Deny all sharing for the main file while copying it and its journals.
      const handle = open(source, 0x80000000, 0, null, 3, 0x80, null);
      if (BigInt.asIntN(64, koffi.address(handle)) === -1n) {
        throw new Error(`Could not exclusively open ${source} (Windows error ${error()}).`);
      }
      try {
        const bytes = [0];
        copyOpened(target, (buffer) => {
          if (!read(handle, buffer, buffer.length, bytes, null)) {
            throw new Error(`Could not read ${source} (Windows error ${error()}).`);
          }
          return bytes[0];
        });
        copyJournals(source, target);
      } finally {
        close(handle);
      }
    };
  }

  function posixCapture() {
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
    const fcntl = koffi.load(null).func("int fcntl(int fd, int cmd, ...)");
    const lock = (fd, file, exclusive, start, length) => {
      const type = exclusive ? (darwin ? 3 : 1) : darwin ? 1 : 0;
      if (
        fcntl(fd, darwin ? 8 : 6, koffi.pointer(flock), { start, length, type, whence: 0, pid: 0 })
      ) {
        throw new Error(`Could not lock ${file} (errno ${koffi.errno()}).`);
      }
      const opened = fs.fstatSync(fd, { bigint: true });
      const current = fs.statSync(file, { bigint: true });
      if (opened.dev !== current.dev || opened.ino !== current.ino) {
        throw new Error(`The file changed while acquiring its snapshot lock: ${file}.`);
      }
    };
    return (source, target) => {
      const shm = source + "-shm";
      let index;
      try {
        try {
          index = fs.openSync(shm, "r");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        // fcntl needs a writable descriptor for an exclusive lock. Only read through it.
        const main = fs.openSync(source, index === undefined ? "r+" : "r");
        try {
          lock(main, source, index === undefined, 0x40000000, 512);
          if (index !== undefined) {
            // SQLite's WAL index reserves byte 128 for its lifetime lock and 120–122 for
            // writes, checkpoints, and recovery. Holding read locks freezes durable data.
            lock(index, shm, false, 128, 1);
            lock(index, shm, false, 120, 3);
          }
          copyOpened(target, (buffer) => fs.readSync(main, buffer));
          copyJournals(source, target);
        } finally {
          fs.closeSync(main);
        }
      } finally {
        if (index !== undefined) fs.closeSync(index);
      }
    };
  }

  const capture = platform === "win32" ? windowsCapture() : posixCapture();
  fs.mkdirSync(rawDir, { mode: 0o700 });
  for (const [source, target] of files) {
    const raw = path.join(rawDir, path.basename(target));
    capture(source, raw);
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
  `${JSON.stringify(lockModuleVersion)}, ${unavailableLockModule})`;

export { lockModuleVersion, unavailableLockModule };

export function runSnapshotWorker(args) {
  snapshotLegacyDatabases(
    JSON.parse(args),
    NodeModule.createRequire(import.meta.url),
    lockModuleVersion,
    unavailableLockModule,
  );
}
