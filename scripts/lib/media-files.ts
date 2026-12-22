// Reads what the media gate needs out of a file's own bytes: its size in pixels, and whether
// it says where it was taken. Header parsing only, so the gate needs no image library.
// Anything it cannot parse throws: a file whose metadata is unreadable must not pass as clean.

export interface MediaFileInfo {
  width: number
  height: number
  /** Sized by its viewBox, so only the shape can be compared. */
  vector: boolean
  hasLocation: boolean
}

const latin1 = new TextDecoder('latin1')
const ascii = (bytes: Uint8Array, start: number, end: number) =>
  latin1.decode(bytes.subarray(start, end))
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

const ORIENTATION = 0x0112
const GPS_IFD = 0x8825

/** The two EXIF facts that matter here, from a TIFF block (with or without its `Exif` prefix). */
function readExif(block: Uint8Array): { orientation: number; hasGps: boolean } {
  const tiff = ascii(block, 0, 4) === 'Exif' ? block.subarray(6) : block
  const data = view(tiff)
  const order = ascii(tiff, 0, 2)
  if (order !== 'II' && order !== 'MM') throw new Error('unreadable EXIF block')
  const little = order === 'II'
  const ifd = data.getUint32(4, little)
  let orientation = 1
  let hasGps = false
  for (let i = 0; i < data.getUint16(ifd, little); i++) {
    const entry = ifd + 2 + i * 12
    const tag = data.getUint16(entry, little)
    if (tag === ORIENTATION) orientation = data.getUint16(entry + 8, little)
    // Strippers can leave the pointer behind with an empty table under it.
    if (tag === GPS_IFD) hasGps = data.getUint16(data.getUint32(entry + 8, little), little) > 0
  }
  return { orientation, hasGps }
}

/** XMP repeats the coordinates as text, and survives tools that only strip EXIF. */
const hasXmpLocation = (bytes: Uint8Array) => latin1.decode(bytes).includes('GPSLatitude')

function jpegInfo(bytes: Uint8Array): MediaFileInfo {
  const data = view(bytes)
  let size: { width: number; height: number } | null = null
  let turned = false
  let hasLocation = hasXmpLocation(bytes)
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) throw new Error('unreadable JPEG')
    const marker = bytes[at + 1]!
    if (marker === 0xff) {
      at += 1 // fill byte
      continue
    }
    if (marker === 0xda || marker === 0xd9) break
    const length = data.getUint16(at + 2)
    const segment = bytes.subarray(at + 4, at + 2 + length)
    if (marker === 0xe1 && ascii(segment, 0, 4) === 'Exif') {
      const exif = readExif(segment)
      hasLocation ||= exif.hasGps
      turned = exif.orientation >= 5
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (isFrame) size = { height: data.getUint16(at + 5), width: data.getUint16(at + 7) }
    at += 2 + length
  }
  if (!size) throw new Error('JPEG has no frame header')
  // Browsers apply the EXIF rotation, so the size on the page is the turned one.
  const { width, height } = turned ? { width: size.height, height: size.width } : size
  return { width, height, vector: false, hasLocation }
}

function pngInfo(bytes: Uint8Array): MediaFileInfo {
  const data = view(bytes)
  let hasLocation = hasXmpLocation(bytes)
  for (let at = 8; at + 8 <= bytes.length; at += 12 + data.getUint32(at)) {
    if (ascii(bytes, at + 4, at + 8) !== 'eXIf') continue
    hasLocation ||= readExif(bytes.subarray(at + 8, at + 8 + data.getUint32(at))).hasGps
  }
  return { width: data.getUint32(16), height: data.getUint32(20), vector: false, hasLocation }
}

function webpInfo(bytes: Uint8Array): MediaFileInfo {
  const data = view(bytes)
  const uint24 = (at: number) => data.getUint16(at, true) | (bytes[at + 2]! << 16)
  let size: { width: number; height: number } | null = null
  let hasLocation = hasXmpLocation(bytes)
  for (let at = 12; at + 8 <= bytes.length;) {
    const chunk = ascii(bytes, at, at + 4)
    const length = data.getUint32(at + 4, true)
    const body = at + 8
    if (chunk === 'VP8X') size = { width: uint24(body + 4) + 1, height: uint24(body + 7) + 1 }
    if (chunk === 'VP8 ')
      size ??= {
        width: data.getUint16(body + 6, true) & 0x3fff,
        height: data.getUint16(body + 8, true) & 0x3fff,
      }
    if (chunk === 'VP8L') {
      const bits = data.getUint32(body + 1, true)
      size ??= { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'EXIF') hasLocation ||= readExif(bytes.subarray(body, body + length)).hasGps
    at = body + length + (length % 2)
  }
  if (!size) throw new Error('WebP has no image chunk')
  return { ...size, vector: false, hasLocation }
}

function svgInfo(bytes: Uint8Array): MediaFileInfo {
  const root = /<svg\b[^>]*>/i.exec(new TextDecoder().decode(bytes))?.[0] ?? ''
  const viewBox = /\sviewBox\s*=\s*["']([^"']+)["']/i.exec(root)?.[1]
  const [, , boxWidth, boxHeight] = (viewBox ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  const attribute = (name: string) =>
    Number(new RegExp(`\\s${name}\\s*=\\s*["']([\\d.]+)(?:px)?["']`, 'i').exec(root)?.[1])
  const width = boxWidth || attribute('width')
  const height = boxHeight || attribute('height')
  if (!width || !height) throw new Error('SVG has neither a viewBox nor a width and height')
  return { width, height, vector: true, hasLocation: false }
}

interface Box {
  type: string
  body: Uint8Array
}

function mp4Boxes(bytes: Uint8Array): Box[] {
  const data = view(bytes)
  const boxes: Box[] = []
  for (let at = 0; at + 8 <= bytes.length;) {
    let header = 8
    let size = data.getUint32(at)
    if (size === 1) {
      size = Number(data.getBigUint64(at + 8))
      header = 16
    } else if (size === 0) size = bytes.length - at // runs to the end of the file
    if (size < header) throw new Error('unreadable MP4')
    boxes.push({ type: ascii(bytes, at + 4, at + 8), body: bytes.subarray(at + header, at + size) })
    at += size
  }
  return boxes
}

function mp4Info(bytes: Uint8Array): MediaFileInfo {
  const moov = mp4Boxes(bytes).find((box) => box.type === 'moov')?.body
  if (!moov) throw new Error('MP4 has no moov box')
  const metadata = latin1.decode(moov)
  // The three places coordinates are written: QuickTime's `©xyz` atom, the 3GPP `loci` box
  // (Android, ffmpeg), and a metadata key such as `com.apple.quicktime.location.ISO6709`.
  const hasLocation = /\u00a9xyz|loci|location/.test(metadata)
  for (const trak of mp4Boxes(moov)) {
    if (trak.type !== 'trak') continue
    const tkhd = mp4Boxes(trak.body).find((box) => box.type === 'tkhd')?.body
    if (!tkhd) continue
    const data = view(tkhd)
    const matrix = tkhd[0] === 1 ? 52 : 40
    // 16.16 fixed point; audio tracks say 0.
    const width = Math.round(data.getUint32(matrix + 36) / 65536)
    const height = Math.round(data.getUint32(matrix + 40) / 65536)
    if (!width || !height) continue
    // Phones film sideways and record a quarter turn: matrix a is 0 and b is not.
    const turned = data.getInt32(matrix) === 0 && data.getInt32(matrix + 4) !== 0
    return turned
      ? { width: height, height: width, vector: false, hasLocation }
      : { width, height, vector: false, hasLocation }
  }
  throw new Error('MP4 has no video track')
}

/** Goes by content, not extension, so a PNG renamed to .webp is caught by the caller. */
export function mediaFormat(bytes: Uint8Array): 'jpg' | 'png' | 'webp' | 'mp4' | 'svg' | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === 'PNG') return 'png'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp'
  if (ascii(bytes, 4, 8) === 'ftyp') return 'mp4'
  if (/<svg\b/i.test(ascii(bytes, 0, 4096))) return 'svg'
  return null
}

const READERS = { jpg: jpegInfo, png: pngInfo, webp: webpInfo, mp4: mp4Info, svg: svgInfo }

export function readMediaFile(bytes: Uint8Array): MediaFileInfo {
  const format = mediaFormat(bytes)
  if (!format) throw new Error('not a JPEG, PNG, WebP, SVG or MP4 file')
  return READERS[format](bytes)
}
