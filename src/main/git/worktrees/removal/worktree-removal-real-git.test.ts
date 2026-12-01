// Real Git verifies deletion/refusal behavior.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installRealWorkerThreadChildProcesses } from '../../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import { removeTree } from '../../../../shared/file-write/windows-transient-lock-removal'

import { listWorktreesStrict } from '../catalog/worktree-listing'
import { addWorktree } from '../creation/worktree-add'
import { finishUnregisteredWorktreeRemoval, removeWorktree } from './worktree-removal'
import {
  _queuedWorktreeDeletesForTests,
  runUnderWorktreeDeleteLimit,
  WORKTREE_DELETE_CONCURRENCY
} from './worktree-delete-limit'
import { assertWorktreeCleanForRemoval } from './worktree-removal-preflight'
import { areWorktreePathsEqual } from '../catalog/worktree-path-comparison'
import { isPrunableGitFileWorktree } from '../../../workspaces/removal/worktree-prunable-git-file'
import { removeStaleLocalWorktreeRegistration } from '../../../workspaces/removal/local-worktree-removal-recovery'
import { buildDetectedGitWorktrees } from '../../../ipc/worktrees/listing/ssh-worktree-fallback'
import { ProfileStateSqliteAuthority } from '../../../persistence/profile-state/profile-state-sqlite-authority'
import { Store } from '../../../persistence/loading-store/store'
import type { Repo } from '../../../../shared/repository/repo-types'
import * as windowsWorktreeRemoval from './windows-worktree-removal'

vi.mock('./windows-worktree-removal', { spy: true })
import {
  sweepStaleWorktreeTrash,
  WORKTREE_TRASH_DIR_NAME
} from '../../../workspaces/removal/worktree-trash'

const execFileAsync = promisify(execFile)

installRealWorkerThreadChildProcesses()

let scratchDir = ''
let repoPath = ''
let workspaceRoot = ''
let worktreePath = ''

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout
}

// Git prints forward slashes on Windows, so compare parsed paths.
async function isRegistered(path: string): Promise<boolean> {
  return (await listWorktreesStrict(repoPath)).some((worktree) =>
    areWorktreePathsEqual(worktree.path, path)
  )
}

beforeEach(async () => {
  // Canonicalize macOS /var temp paths to match Git's /private/var output.
  scratchDir = await realpath(await mkdtemp(join(tmpdir(), 'orca-worktree-removal-')))
  repoPath = join(scratchDir, 'repo')
  workspaceRoot = join(scratchDir, 'workspaces')
  worktreePath = join(workspaceRoot, 'repo', 'feature')
  await mkdir(repoPath, { recursive: true })
  await mkdir(join(workspaceRoot, 'repo'), { recursive: true })
  await git(['init', '-q'], repoPath)
  await git(['config', 'user.email', 'removal@example.invalid'], repoPath)
  await git(['config', 'user.name', 'Worktree Removal'], repoPath)
  // Disable detached maintenance that could race fixture teardown.
  await git(['config', 'maintenance.auto', 'false'], repoPath)
  await git(['config', 'gc.auto', '0'], repoPath)
  await writeFile(join(repoPath, 'seed.txt'), 'seed\n')
  // Committed before the worktree exists so its branch stays merged and branch cleanup can run.
  await mkdir(join(repoPath, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(repoPath, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
  await git(['add', '-A'], repoPath)
  await git(['commit', '-qm', 'seed'], repoPath)
  await git(['worktree', 'add', '-q', worktreePath, '-b', 'feature'], repoPath)
})

afterEach(async () => {
  await removeTree(scratchDir)
})

describe('worktree removal against the real Git binary', () => {
  it('keeps the checkout when the pre-delete check refuses', async () => {
    await expect(
      removeWorktree(repoPath, worktreePath, true, {
        beforeCheckoutDelete: async () => {
          throw new Error('different checkout')
        }
      })
    ).rejects.toThrow('different checkout')

    expect(existsSync(worktreePath)).toBe(true)
    expect(await isRegistered(worktreePath)).toBe(true)
  })

  it('checks identity only after a queued delete acquires its slot', async () => {
    let releaseSlots!: () => void
    const held = new Promise<void>((resolve) => {
      releaseSlots = resolve
    })
    const holders = Array.from({ length: WORKTREE_DELETE_CONCURRENCY }, () =>
      runUnderWorktreeDeleteLimit(() => held)
    )
    let replaced = false
    const removal = removeWorktree(repoPath, worktreePath, true, {
      beforeCheckoutDelete: async () => {
        if (replaced) {
          throw new Error('different checkout')
        }
      }
    })
    try {
      await vi.waitFor(() => expect(_queuedWorktreeDeletesForTests()).toBe(1))
    } finally {
      // Swapped while the request queued for a slot; always free the slots so a failed wait cannot starve later tests.
      replaced = true
      releaseSlots()
    }
    await Promise.all(holders)

    await expect(removal).rejects.toThrow('different checkout')
    expect(existsSync(worktreePath)).toBe(true)
  })

  it('preserves a branch whose only unmerged commit is empty', async () => {
    await git(['commit', '--allow-empty', '-qm', 'unique empty commit'], worktreePath)
    const head = (await git(['rev-parse', 'HEAD'], worktreePath)).trim()

    const result = await removeWorktree(repoPath, worktreePath, false)

    expect(existsSync(worktreePath)).toBe(false)
    expect(await isRegistered(worktreePath)).toBe(false)
    expect(result).toEqual({ preservedBranch: { branchName: 'feature', head } })
    expect((await git(['rev-parse', 'refs/heads/feature'], repoPath)).trim()).toBe(head)
  })

  it('preserves unmerged commits that cancel out their file changes', async () => {
    await writeFile(join(worktreePath, 'seed.txt'), 'temporary change\n')
    await git(['commit', '-qam', 'change seed'], worktreePath)
    await git(['revert', '--no-edit', 'HEAD'], worktreePath)
    const head = (await git(['rev-parse', 'HEAD'], worktreePath)).trim()

    const result = await removeWorktree(repoPath, worktreePath, false)

    expect(result).toEqual({ preservedBranch: { branchName: 'feature', head } })
    expect((await git(['rev-parse', 'refs/heads/feature'], repoPath)).trim()).toBe(head)
  })

  it('still deletes a squash-merged branch with net file changes', async () => {
    await writeFile(join(worktreePath, 'seed.txt'), 'feature change\n')
    await git(['commit', '-qam', 'change seed'], worktreePath)
    await git(['merge', '--squash', 'feature'], repoPath)
    await git(['commit', '-qm', 'squash feature'], repoPath)

    expect(await removeWorktree(repoPath, worktreePath, false)).toEqual({})
    expect(await git(['branch', '--list', 'feature'], repoPath)).toBe('')
  })

  async function addSubmoduleCheckoutWithLocalCommit(): Promise<{
    subWorktreePath: string
    vendorPath: string
    localCommit: string
  }> {
    const emptyCommit = ['-c', 'user.name=o', '-c', 'user.email=o@example.invalid', 'commit']
    const originPath = join(scratchDir, 'origin')
    await mkdir(originPath)
    await git(['init', '-q'], originPath)
    await git([...emptyCommit, '-q', '--allow-empty', '-m', 'origin'], originPath)
    await git(
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', originPath, 'vendor'],
      repoPath
    )
    await git(['commit', '-qm', 'add vendor'], repoPath)
    const subWorktreePath = join(workspaceRoot, 'repo', 'with-sub')
    await git(['worktree', 'add', '-q', subWorktreePath, '-b', 'with-sub'], repoPath)
    await git(
      ['-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init'],
      subWorktreePath
    )
    const vendorPath = join(subWorktreePath, 'vendor')
    await git([...emptyCommit, '-q', '--allow-empty', '-m', 'local only'], vendorPath)
    const localCommit = (await git(['rev-parse', 'HEAD'], vendorPath)).trim()
    return { subWorktreePath, vendorPath, localCommit }
  }

  it('preserves a submodule commit until forced deletion', async () => {
    // Force deletion can destroy submodule-only commits; preserve Git's refusal.
    const { subWorktreePath, vendorPath, localCommit } = await addSubmoduleCheckoutWithLocalCommit()
    // Recorded by the parent so its status stays clean.
    await git(['commit', '-qam', 'bump vendor'], subWorktreePath)

    const refusal = await removeWorktree(repoPath, subWorktreePath, false).catch((error) => error)
    expect(refusal).toBeInstanceOf(Error)
    expect(await isRegistered(subWorktreePath)).toBe(true)
    expect((await git(['cat-file', '-t', localCommit], vendorPath)).trim()).toBe('commit')

    await removeWorktree(repoPath, subWorktreePath, true)
    expect(await isRegistered(subWorktreePath)).toBe(false)
  })

  // Builds a ~48k-entry real Git index (>10 MiB of ls-files output), which is slow on Windows runners.
  it('finds a checked-out submodule in an index listing larger than the Git output buffer', async () => {
    const blob = (await git(['hash-object', '-w', 'seed.txt'], worktreePath)).trim()
    const head = (await git(['rev-parse', 'HEAD'], worktreePath)).trim()
    const entries = Array.from(
      { length: 48_000 },
      (_, i) => `100644 ${blob}\t${'nested-directory/'.repeat(12)}file-${i}.txt\n`
    )
    // Sorts last, so the gitlink is only seen after more than 10 MiB of listing.
    entries.push(`160000 ${head}\tzz-vendor\n`)
    const indexInfo = execFileAsync('git', ['update-index', '--index-info'], { cwd: worktreePath })
    indexInfo.child.stdin?.end(entries.join(''))
    await indexInfo
    await mkdir(join(worktreePath, 'zz-vendor', '.git'), { recursive: true })

    await expect(
      assertWorktreeCleanForRemoval(
        worktreePath,
        false,
        {},
        join(repoPath, '.git', 'worktrees', 'feature')
      )
    ).rejects.toThrow('Worktree has uncommitted or untracked changes, and it contains submodules.')
  }, 60_000)

  it('refuses a malformed registration whose path exists on disk and keeps checkout files, branch and admin record', async () => {
    const markerPath = join(worktreePath, '.git')
    const marker = await readFile(markerPath, 'utf8')
    const adminPath = marker.trim().replace(/^gitdir: /, '')
    // Git strips literal "/.git" from admin gitdir entries, even on Windows.
    await writeFile(join(adminPath, 'gitdir'), `${markerPath.replaceAll('\\', '/')}/.git\n`)
    await writeFile(join(worktreePath, 'untracked.txt'), 'keep this work\n')
    const row = (await listWorktreesStrict(repoPath)).find((entry) =>
      areWorktreePathsEqual(entry.path, markerPath)
    )
    if (!row) {
      throw new Error('Missing malformed registration')
    }
    expect(await isPrunableGitFileWorktree(row)).toBe(true)

    await expect(
      removeStaleLocalWorktreeRegistration({
        canonicalWorktreePath: row.path,
        repoPath,
        localWorktreeGitOptions: {},
        registeredWorktree: row,
        deleteBranch: true
      })
    ).rejects.toThrow(/git worktree repair.*git worktree prune/)

    expect(await readFile(markerPath, 'utf8')).toBe(marker)
    expect(await readFile(join(worktreePath, 'untracked.txt'), 'utf8')).toBe('keep this work\n')
    expect(await git(['rev-parse', 'refs/heads/feature'], repoPath)).toBe(`${row.head}\n`)
    expect(await isRegistered(markerPath)).toBe(true)
    expect(existsSync(adminPath)).toBe(true)
  })

  it('hides a removed missing worktree without pruning another unreachable worktree record', async () => {
    const otherWorktreePath = join(workspaceRoot, 'repo', 'other-feature')
    await git(['worktree', 'add', '-q', otherWorktreePath, '-b', 'other-feature'], repoPath)
    const otherAdminPath = (await readFile(join(otherWorktreePath, '.git'), 'utf8'))
      .trim()
      .replace(/^gitdir: /, '')

    await removeTree(otherWorktreePath)
    await removeTree(worktreePath)

    const listed = await listWorktreesStrict(repoPath)
    const row = listed.find((entry) => areWorktreePathsEqual(entry.path, worktreePath))
    if (!row) {
      throw new Error('Missing stale registration')
    }

    const result = await removeStaleLocalWorktreeRegistration({
      canonicalWorktreePath: row.path,
      repoPath,
      localWorktreeGitOptions: {},
      registeredWorktree: row,
      deleteBranch: true
    })

    expect(result).toEqual({ preservedBranch: { branchName: 'feature', head: row.head } })
    expect(await isRegistered(otherWorktreePath)).toBe(true)
    expect(existsSync(otherAdminPath)).toBe(true)

    const repo: Repo = {
      id: 'repo-1',
      path: repoPath,
      displayName: 'repo',
      badgeColor: '#000',
      addedAt: 0
    }
    const authority = new ProfileStateSqliteAuthority(
      join(scratchDir, 'profile-state.db'),
      'worktree-removal-real-git-test'
    )
    try {
      const store = new Store({
        dataFile: join(scratchDir, 'orca-data.json'),
        profileStateAuthority: authority
      })
      store.addRepo(repo)
      const visible = buildDetectedGitWorktrees(store, repo, await listWorktreesStrict(repoPath))
      expect(visible.some((entry) => areWorktreePathsEqual(entry.path, worktreePath))).toBe(false)
      expect(visible.some((entry) => areWorktreePathsEqual(entry.path, repoPath))).toBe(true)
    } finally {
      authority.close()
    }
  })

  it('keeps files when a clean checkout reappears during missing-worktree cleanup', async () => {
    const head = (await git(['rev-parse', 'HEAD'], worktreePath)).trim()
    const sentinelPath = join(worktreePath, 'seed.txt')
    expect(existsSync(sentinelPath)).toBe(true)

    await finishUnregisteredWorktreeRemoval(
      repoPath,
      worktreePath,
      { name: 'feature', head },
      async () => {
        // Simulate a clean checkout already back at the path by the time cleanup runs.
      }
    )

    expect(existsSync(worktreePath)).toBe(true)
    expect(await readFile(sentinelPath, 'utf8')).toBe('seed\n')
    expect(await isRegistered(worktreePath)).toBe(true)
  })

  it('keeps dirty files when a checkout reappears after Windows native removal', async () => {
    const dirtyFile = join(worktreePath, 'uncommitted.txt')
    const usesNativeSpy = vi
      .spyOn(windowsWorktreeRemoval, 'usesNativeWindowsRemoval')
      .mockReturnValue(true)
    const removeWindowsSpy = vi
      .spyOn(windowsWorktreeRemoval, 'removeWindowsCheckout')
      .mockImplementation(async () => {
        // Simulate a dirty checkout reappearing at the same path right after native removal finishes.
        await writeFile(dirtyFile, 'do not lose\n')
      })
    try {
      await removeWorktree(repoPath, worktreePath, false, { deleteBranch: false })
    } finally {
      removeWindowsSpy.mockRestore()
      usesNativeSpy.mockRestore()
    }

    expect(existsSync(dirtyFile)).toBe(true)
    expect(await readFile(dirtyFile, 'utf8')).toBe('do not lose\n')
    expect(await isRegistered(worktreePath)).toBe(true)
  })

  it('restores a missing registration with worktree add --force and refuses if a checkout reappeared', async () => {
    await removeTree(worktreePath)
    expect(existsSync(worktreePath)).toBe(false)
    expect(await isRegistered(worktreePath)).toBe(true)

    await addWorktree(repoPath, worktreePath, 'feature', undefined, false, false, {
      checkoutExistingBranch: true,
      force: true
    })
    expect(existsSync(join(worktreePath, 'seed.txt'))).toBe(true)
    expect(await isRegistered(worktreePath)).toBe(true)

    // If a checkout is already present at the path, `--force` refuses and keeps its files intact.
    await expect(
      addWorktree(repoPath, worktreePath, 'feature', undefined, false, false, {
        checkoutExistingBranch: true,
        force: true
      })
    ).rejects.toThrow(/already exists/i)
    expect(await readFile(join(worktreePath, 'seed.txt'), 'utf8')).toBe('seed\n')
  })

  it('sweeps trash an older release left behind', async () => {
    const stalePath = join(
      workspaceRoot,
      'repo',
      WORKTREE_TRASH_DIR_NAME,
      'wt-1700000000000-deadbeef'
    )
    await mkdir(join(stalePath, 'node_modules'), { recursive: true })

    await sweepStaleWorktreeTrash([workspaceRoot])

    expect(existsSync(stalePath)).toBe(false)
    expect(existsSync(worktreePath)).toBe(true)
  })
})
