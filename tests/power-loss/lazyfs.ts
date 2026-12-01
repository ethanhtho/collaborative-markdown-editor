// Mounts LazyFS for one test. Built by scripts/setup-lazyfs.sh.
//
// LazyFS is a FUSE filesystem with its own page cache: written data stays in that cache until the
// program calls fsync/fdatasync on the file. clearCache() throws away everything not yet synced,
// which is what a power cut does to the OS page cache. Metadata operations (mkdir, rename of a
// directory) pass straight through to the backing directory, so only file data can be lost.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ROOT, waitFor } from '../helpers'

export const LAZYFS_BIN = path.join(ROOT, '.lazyfs/src/lazyfs/build/lazyfs')

export interface LazyFs {
  /** The mounted directory. Use it as DATA_DIR. */
  dir: string
  /** Drops all data that was written but not synced, like a power cut. Resolves once LazyFS confirms. */
  clearCache(): Promise<void>
}

interface Mount extends LazyFs {
  unmount(): Promise<void>
}

const live = new Set<Mount>()

export function requireLazyFs(): void {
  if (!fs.existsSync(LAZYFS_BIN)) {
    throw new Error(`LazyFS is not built (${LAZYFS_BIN} missing). Run scripts/setup-lazyfs.sh first.`)
  }
}

function isMounted(dir: string): boolean {
  return fs
    .readFileSync('/proc/self/mountinfo', 'utf8')
    .split('\n')
    .some((line) => line.split(' ')[4] === dir)
}

export async function mountLazyFs(): Promise<LazyFs> {
  requireLazyFs()
  // os.tmpdir() is ext4 in WSL, which is the backing filesystem LazyFS is tested on.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cme-lazyfs-'))
  const backing = path.join(base, 'backing')
  const dir = path.join(base, 'mnt')
  const fifo = path.join(base, 'faults.fifo')
  const config = path.join(base, 'lazyfs.toml')
  fs.mkdirSync(backing)
  fs.mkdirSync(dir)
  fs.writeFileSync(
    config,
    [
      '[faults]',
      `fifo_path="${fifo}"`,
      '[cache]',
      'apply_eviction=false',
      '[cache.simple]',
      'custom_size="256mb"',
      'blocks_per_page=1',
      '[filesystem]',
      'log_all_operations=false',
      'logfile=""',
      ''
    ].join('\n')
  )

  const proc: ChildProcess = spawn(
    LAZYFS_BIN,
    [dir, '--config-path', config, '-o', 'modules=subdir', '-o', `subdir=${backing}`, '-f', '-s'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let output = ''
  proc.stdout!.on('data', (chunk) => (output += chunk))
  proc.stderr!.on('data', (chunk) => (output += chunk))
  let exited = false
  const exit = new Promise<void>((resolve) =>
    proc.on('exit', () => {
      exited = true
      resolve()
    })
  )

  try {
    await waitFor(() => exited || (isMounted(dir) && output.includes('waiting for fault commands')), 15_000, 'LazyFS to mount')
  } catch (err) {
    proc.kill('SIGKILL')
    throw new Error(`${(err as Error).message}\n${output}`)
  }
  if (exited) throw new Error(`LazyFS exited during mount\n${output}`)

  const cleared = () => output.split('cache is cleared').length - 1
  const mount: Mount = {
    dir,
    async clearCache() {
      const before = cleared()
      fs.writeFileSync(fifo, 'lazyfs::clear-cache\n')
      await waitFor(() => cleared() > before, 10_000, 'LazyFS to clear its cache')
    },
    async unmount() {
      live.delete(mount)
      spawnSync('fusermount3', ['-u', dir])
      const timer = setTimeout(() => proc.kill('SIGKILL'), 10_000)
      await exit
      clearTimeout(timer)
      if (isMounted(dir)) spawnSync('fusermount3', ['-uz', dir])
      fs.rmSync(base, { recursive: true, force: true })
    }
  }
  live.add(mount)
  return mount
}

/** Call from afterEach, after the servers using the mount are gone. */
export async function unmountAll(): Promise<void> {
  await Promise.all([...live].map((mount) => mount.unmount()))
}
