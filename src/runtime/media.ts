/**
 * Image attachment staging for Codex `localImage` inputs, with TTL cleanup.
 * @module dsh-codex-link/runtime/media
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_MEDIA_TTL_MS } from '../common/constants.ts'

export interface ImageRef {
  readonly attachmentId: string
  readonly mediaType: string
  readonly name?: string
}

export type ReadImageFn = (ref: ImageRef, signal?: AbortSignal) => Promise<{ data: Uint8Array }>

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
}

export async function stageImageToDisk(
  mediaDir: string,
  ref: ImageRef,
  readImage: ReadImageFn,
  signal?: AbortSignal,
): Promise<string> {
  await mkdir(mediaDir, { recursive: true, mode: 0o700 })
  const { data } = await readImage(ref, signal)
  const ext = MIME_EXT[ref.mediaType.toLowerCase()] ?? 'png'
  const filePath = join(mediaDir, `${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`)
  await writeFile(filePath, data, { mode: 0o600 })
  return filePath
}

export async function sweepStaleMedia(mediaDir: string, ttlMs = DEFAULT_MEDIA_TTL_MS): Promise<number> {
  let removed = 0
  try {
    const entries = await readdir(mediaDir)
    const cutoff = Date.now() - ttlMs
    for (const name of entries) {
      const full = join(mediaDir, name)
      try {
        const st = await stat(full)
        if (st.isFile() && st.mtimeMs < cutoff) {
          await unlink(full)
          removed++
        }
      } catch {
        // ignore race
      }
    }
  } catch {
    // directory does not exist yet
  }
  return removed
}
