// The two processes everything here runs: ffmpeg and ffprobe.

import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'

import type { Probe } from './presets'

/** Run ffmpeg; returns what it logged, which is where the measuring filters write. */
export function ffmpeg(args: string[], loglevel = 'error'): string {
  const out = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', loglevel, '-nostats', '-y', ...args],
    {
      encoding: 'utf8',
    },
  )
  if (out.error) throw new Error('ffmpeg is not on PATH: brew install ffmpeg')
  if (out.status !== 0) throw new Error(`ffmpeg failed:\n${out.stderr.slice(-1500)}`)
  return out.stderr
}

export function probe(file: string): Probe {
  const out = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,width,height:format=duration',
      '-of',
      'json',
      file,
    ],
    {
      encoding: 'utf8',
    },
  )
  if (out.status !== 0) throw new Error(`ffprobe failed on ${file}: ${out.stderr}`)
  const json = JSON.parse(out.stdout) as {
    streams: { codec_type: string; codec_name: string; width?: number; height?: number }[]
    format: { duration?: string }
  }
  const video = json.streams.find((s) => s.codec_type === 'video')
  return {
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    codec: video?.codec_name ?? 'none',
    seconds: Number(json.format.duration ?? 0),
    bytes: statSync(file).size,
    audio: json.streams.some((s) => s.codec_type === 'audio'),
  }
}
