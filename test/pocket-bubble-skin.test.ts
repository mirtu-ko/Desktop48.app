import { Buffer } from 'node:buffer'
import { crc32, deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { parseBubbleSkinZip, parseRoomBubbleSkinZip } from '../src/main/pocket48/pocket-bubble-skin'

/** 假 PNG 头 + 负载：解析器只嗅探 magic，不解码像素 */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
const WEBP_MAGIC = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1')

function png(name: string, width?: number, height?: number): Buffer {
  if (width !== undefined && height !== undefined) {
    const ihdr = Buffer.alloc(16)
    ihdr.writeUInt32BE(13, 0)
    ihdr.write('IHDR', 4, 'latin1')
    ihdr.writeUInt32BE(width, 8)
    ihdr.writeUInt32BE(height, 12)
    return Buffer.concat([PNG_MAGIC, ihdr, Buffer.from(name)])
  }
  return Buffer.concat([PNG_MAGIC, Buffer.from(name)])
}

interface ZipInput {
  name: string
  data: Buffer
  method?: 'store' | 'deflate'
}

/** 造最小 ZIP（stored / deflate 两法，供解析器用例自给自足） */
function buildZip(files: ZipInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const raw = file.data
    const deflate = file.method !== 'store'
    const body = deflate ? deflateRawSync(raw) : raw
    const crc = crc32(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034B50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(deflate ? 8 : 0, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    localParts.push(local, name, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014B50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(deflate ? 8 : 0, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)
    offset += local.length + name.length + body.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054B50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralBuf, eocd])
}

/** 抓包 skinA-ios 真实 config.json 内容 */
function iosConfig(overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({
    leftTextColor: 'ffffff',
    leftNickNameColor: 'ffffff',
    leftImagName: 'live_bubble_ default',
    leftTopImagName: '',
    leftBottomImagName: '',
    rightTopImagName: '',
    rightBottomImagName: '',
    leftTopLeftFrame: '{{0, 0}, {19, 19.5}}',
    leftInsets: '{12,22,15,20}',
    bubbleMinSize: '{60,57}',
    senheLeftInsets: '{8,22,8,20}',
    ...overrides,
  }))
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'latin1')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

/** 造带 IHDR + npTc + IEND 的已编译 Android .9.png */
function ninePatchPng(
  width: number,
  height: number,
  xDivs: [number, number],
  yDivs: [number, number],
  pad: { left: number, right: number, top: number, bottom: number },
): Buffer {
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(width, 0)
  ihdrData.writeUInt32BE(height, 4)
  ihdrData[8] = 8
  ihdrData[9] = 6

  const nptcData = Buffer.alloc(32 + 16)
  nptcData[1] = 2 // numXDivs
  nptcData[2] = 2 // numYDivs
  nptcData[3] = 9 // numColors
  nptcData.writeInt32BE(pad.left, 12)
  nptcData.writeInt32BE(pad.right, 16)
  nptcData.writeInt32BE(pad.top, 20)
  nptcData.writeInt32BE(pad.bottom, 24)
  nptcData.writeInt32BE(xDivs[0], 32)
  nptcData.writeInt32BE(xDivs[1], 36)
  nptcData.writeInt32BE(yDivs[0], 40)
  nptcData.writeInt32BE(yDivs[1], 44)

  return Buffer.concat([
    PNG_MAGIC,
    makePngChunk('IHDR', ihdrData),
    makePngChunk('npTc', nptcData),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

describe('pocket-bubble-skin.parseBubbleSkinZip', () => {
  it('解析 iOS 皮肤包：@3x 优先、senheLeftInsets 作内容内边距、按底图中心点推九宫格切片、忽略 __MACOSX 杂质', () => {
    const x3 = png('x3', 135, 95)
    const zip = buildZip([
      { name: 'config.json', data: iosConfig(), method: 'store' },
      { name: '__MACOSX/._config.json', data: Buffer.from('junk') },
      { name: 'live_bubble_ default@2x.png', data: png('x2', 90, 63) },
      { name: 'live_bubble_ default@3x.png', data: x3 },
    ])
    const skin = parseBubbleSkinZip(zip)
    expect(skin).toEqual({
      image: `data:image/png;base64,${x3.toString('base64')}`,
      scale: 3,
      textColor: 'ffffff',
      nickColor: 'ffffff',
      insets: { top: 8, left: 22, bottom: 8, right: 20 },
      slice: { top: 46, right: 67, bottom: 47, left: 66 },
      imageSize: { width: 135, height: 95 },
      minSize: { width: 60, height: 57 },
    })
  })

  it('缺少 senheLeftInsets 时回退到 leftInsets', () => {
    const zip = buildZip([
      { name: 'config.json', data: iosConfig({ senheLeftInsets: undefined }) },
      { name: 'live_bubble_ default@3x.png', data: png('x3', 149, 102) },
    ])
    const skin = parseBubbleSkinZip(zip)
    expect(skin?.insets).toEqual({ top: 12, left: 22, bottom: 15, right: 20 })
    expect(skin?.slice).toEqual({ top: 50, right: 74, bottom: 50, left: 73 })
    expect(skin?.imageSize).toEqual({ width: 149, height: 102 })
  })

  it('只有 @2x 时倍率为 2；leftImagName 命名不符时按包内位图兜底', () => {
    const x2 = png('x2')
    const zip = buildZip([
      { name: 'config.json', data: iosConfig({ leftImagName: 'missing-name' }) },
      { name: 'liveqix@2x.png', data: x2 },
    ])
    const skin = parseBubbleSkinZip(zip)
    expect(skin?.scale).toBe(2)
    expect(skin?.image).toBe(`data:image/png;base64,${x2.toString('base64')}`)
  })

  it('图片格式按字节嗅探：内容是 WebP 时 data URL 用 image/webp', () => {
    const webp = Buffer.concat([WEBP_MAGIC, Buffer.from('x')])
    const zip = buildZip([
      { name: 'config.json', data: iosConfig() },
      { name: 'live_bubble_ default@3x.png', data: webp, method: 'store' },
    ])
    expect(parseBubbleSkinZip(zip)?.image.startsWith('data:image/webp;base64,')).toBe(true)
  })

  it('insets / bubbleMinSize 缺失或非法时回落全 0', () => {
    const zip = buildZip([
      { name: 'config.json', data: iosConfig({ senheLeftInsets: undefined, leftInsets: 'garbage', bubbleMinSize: '{60}' }) },
      { name: 'live_bubble_ default@3x.png', data: png('x3') },
    ])
    const skin = parseBubbleSkinZip(zip)
    expect(skin?.insets).toEqual({ top: 0, left: 0, bottom: 0, right: 0 })
    expect(skin?.minSize).toEqual({ width: 0, height: 0 })
  })

  it('解析 Android 已编译 .9.png（npTc 块）：提取官方九宫格切片与内容内边距（冰雪蓝与紫色皮肤回归）', () => {
    const winterImg = ninePatchPng(170, 93, [76, 88], [39, 48], { left: 18, right: 16, top: 7, bottom: 8 })
    const winterZip = buildZip([
      {
        name: 'config.json',
        data: Buffer.from(JSON.stringify({
          leftBubble: 'bubble.9.png',
          leftTextColor: '#2C92E0',
          leftNickNameColor: '#2C92E0',
          left: [18, 7, 16, 8],
        })),
      },
      { name: 'bubble.9.png', data: winterImg },
    ])
    expect(parseBubbleSkinZip(winterZip)).toEqual({
      image: `data:image/png;base64,${winterImg.toString('base64')}`,
      scale: 3,
      textColor: '#2C92E0',
      nickColor: '#2C92E0',
      insets: { top: 7, left: 18, bottom: 8, right: 16 },
      slice: { top: 39, right: 82, bottom: 45, left: 76 },
      imageSize: { width: 170, height: 93 },
      minSize: { width: 0, height: 0 },
    })

    // 紫色皮肤：config.left 上下为 0 时回落 npTc.pad / 3，且忽略子目录内的 ._ 杂质
    const vipImg = ninePatchPng(120, 75, [13, 107], [15, 60], { left: 13, right: 13, top: 12, bottom: 11 })
    const vipZip = buildZip([
      { name: 'defaultvip/._config.json', data: Buffer.from('junk') },
      {
        name: 'defaultvip/config.json',
        data: Buffer.from(JSON.stringify({
          leftBubble: 'defaultvip.9.png',
          leftTextColor: '#fffbd1',
          leftNickNameColor: '#fffbd1',
          left: [5, 0, 5, 0],
        })),
      },
      { name: 'defaultvip/defaultvip.9.png', data: vipImg },
    ])
    expect(parseBubbleSkinZip(vipZip)).toEqual({
      image: `data:image/png;base64,${vipImg.toString('base64')}`,
      scale: 3,
      textColor: '#fffbd1',
      nickColor: '#fffbd1',
      insets: { top: 4, left: 5, bottom: 3.7, right: 5 },
      slice: { top: 15, right: 13, bottom: 15, left: 13 },
      imageSize: { width: 120, height: 75 },
      minSize: { width: 0, height: 0 },
    })
  })

  it('未编译的 Android .9.png（无 npTc 块）返回 null，避免渲染 1px 黑线', () => {
    const zip = buildZip([
      { name: 'default/config.json', data: Buffer.from(JSON.stringify({ leftBubble: 'mycustom.9.png', left: [10, 5, 10, 5] })) },
      { name: 'default/mycustom.9.png', data: png('9patch', 120, 75) },
    ])
    expect(parseBubbleSkinZip(zip)).toBeNull()
  })

  it('官方默认灰底皮肤（default.9.png）标记 isDefault，不回退 iOS 默认包', () => {
    const zip = buildZip([
      { name: 'default/config.json', data: Buffer.from(JSON.stringify({ leftBubble: 'default.9.png', leftTextColor: '#FFFFFF', leftNickNameColor: '#FFFFFF', left: [10, 5, 10, 5] })) },
      { name: 'default/default.9.png', data: png('9patch', 120, 75) },
    ])
    expect(parseBubbleSkinZip(zip)).toEqual({
      image: '',
      scale: 1,
      textColor: '',
      nickColor: '',
      insets: { top: 0, left: 0, bottom: 0, right: 0 },
      minSize: { width: 0, height: 0 },
      isDefault: true,
    })
  })

  it('坏包 / 非 zip / CRC 不符 / config 非 JSON 均返回 null，不抛错', () => {
    const good = buildZip([
      { name: 'config.json', data: iosConfig() },
      { name: 'live_bubble_ default@3x.png', data: png('x3'), method: 'store' },
    ])
    expect(parseBubbleSkinZip(Buffer.from('not a zip'))).toBeNull()
    expect(parseBubbleSkinZip(good.subarray(0, 10))).toBeNull()

    const corrupted = Buffer.from(good)
    const payload = corrupted.indexOf(PNG_MAGIC, 30)
    corrupted[payload + 10] ^= 0xFF
    expect(parseBubbleSkinZip(corrupted)).toBeNull()

    const badConfig = buildZip([
      { name: 'config.json', data: Buffer.from('{bad') },
      { name: 'live_bubble_ default@3x.png', data: png('x3') },
    ])
    expect(parseBubbleSkinZip(badConfig)).toBeNull()
  })

  it('缺少位图或 config.json 返回 null', () => {
    expect(parseBubbleSkinZip(buildZip([{ name: 'config.json', data: iosConfig() }]))).toBeNull()
    expect(parseBubbleSkinZip(buildZip([{ name: 'live_bubble_ default@3x.png', data: png('x3') }]))).toBeNull()
  })
})

describe('pocket-bubble-skin.parseRoomBubbleSkinZip', () => {
  const roomConfig = (overrides: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({
    leftBubble: 'images/left.9.png',
    rightBubble: 'images/right.9.png',
    leftTextColor: '#ff00ff',
    leftNickNameColor: 'ffffff',
    rightTextColor: '#00ff00',
    rightNickNameColor: '#000000',
    leftCorner: [{ type: 2, image: 'images/corner.png', width: 12, height: 14, marginTop: 1, marginBottom: 2, marginStart: 3, marginEnd: 4 }],
    topLeft: 'images/tl.png',
    topRight: 'images/tr.png',
    bottomLeft: 'images/bl.png',
    bottomRight: 'images/br.png',
    ...overrides,
  }))

  it('解析左右底板 .9.png：npTc 切片、pad/3 内边距、颜色、角标与 GIF 四角', () => {
    const left = ninePatchPng(90, 60, [20, 70], [15, 45], { left: 15, right: 12, top: 9, bottom: 9 })
    const right = ninePatchPng(60, 45, [10, 50], [10, 35], { left: 6, right: 6, top: 6, bottom: 6 })
    const corner = png('corner')
    const zip = buildZip([
      { name: 'config.json', data: roomConfig(), method: 'store' },
      { name: 'images/left.9.png', data: left },
      { name: 'images/right.9.png', data: right },
      { name: 'images/corner.png', data: corner },
      { name: 'images/tl.png', data: png('tl') },
      { name: 'images/tr.png', data: png('tr') },
      { name: 'images/bl.png', data: png('bl') },
      { name: 'images/br.png', data: png('br') },
    ])
    const skin = parseRoomBubbleSkinZip(zip, '42')
    expect(skin?.bubbleId).toBe('42')
    expect(skin?.isDefault).toBeUndefined()
    expect(skin?.left).toEqual({
      image: `data:image/png;base64,${left.toString('base64')}`,
      scale: 3,
      textColor: '#ff00ff',
      nickColor: 'ffffff',
      insets: { top: 3, left: 5, bottom: 3, right: 4 },
      slice: { top: 15, right: 20, bottom: 15, left: 20 },
      imageSize: { width: 90, height: 60 },
      minSize: { width: 0, height: 0 },
      corners: [{
        type: 2,
        image: `data:image/png;base64,${corner.toString('base64')}`,
        width: 12,
        height: 14,
        marginTop: 1,
        marginBottom: 2,
        marginStart: 3,
        marginEnd: 4,
      }],
      gifCorners: {
        topLeft: `data:image/png;base64,${png('tl').toString('base64')}`,
        topRight: `data:image/png;base64,${png('tr').toString('base64')}`,
        bottomLeft: `data:image/png;base64,${png('bl').toString('base64')}`,
        bottomRight: `data:image/png;base64,${png('br').toString('base64')}`,
      },
    })
    expect(skin?.right?.insets).toEqual({ top: 2, left: 2, bottom: 2, right: 2 })
  })

  it('解析 GIF 四角边距 gifTopLeftMargin 等为 4/6 元素数组（保留宽高）', () => {
    const left = ninePatchPng(90, 60, [20, 70], [15, 45], { left: 15, right: 12, top: 9, bottom: 9 })
    const zip = buildZip([
      { name: 'config.json', data: roomConfig({
        rightBubble: '',
        gifTopLeftMargin: [1, 2, 3, 4],
        gifBottomRightMargin: ['5', '6', '7', '8', '90', '60'],
        gifTopRightMargin: [1, 2],
      }), method: 'store' },
      { name: 'images/left.9.png', data: left },
    ])
    const skin = parseRoomBubbleSkinZip(zip, '42')
    expect(skin?.left?.gifMargins).toEqual({
      topLeft: [1, 2, 3, 4],
      bottomRight: [5, 6, 7, 8, 90, 60],
    })
  })

  it('遵循 isGif / isSplite / isCorner 开关，拒绝未编译 .9.png', () => {
    const left = ninePatchPng(90, 60, [20, 70], [15, 45], { left: 15, right: 12, top: 9, bottom: 9 })
    const gifOnlyZip = buildZip([
      { name: 'config.json', data: roomConfig({ rightBubble: '', isGif: true, isCorner: true }), method: 'store' },
      { name: 'images/left.9.png', data: left },
      { name: 'images/corner.png', data: png('corner') },
      { name: 'images/tl.png', data: png('tl') },
    ])
    const gifSkin = parseRoomBubbleSkinZip(gifOnlyZip, '42')
    expect(gifSkin?.left?.gifCorners?.topLeft).toBeTruthy()
    expect(gifSkin?.left?.corners).toBeUndefined()

    const cornerOnlyZip = buildZip([
      { name: 'config.json', data: roomConfig({ rightBubble: '', isGif: false, isSplite: true }), method: 'store' },
      { name: 'images/left.9.png', data: left },
      { name: 'images/corner.png', data: png('corner') },
      { name: 'images/tl.png', data: png('tl') },
    ])
    const cornerSkin = parseRoomBubbleSkinZip(cornerOnlyZip, '42')
    expect(cornerSkin?.left?.corners).toHaveLength(1)
    expect(cornerSkin?.left?.gifCorners).toBeUndefined()

    const rawNinePatchZip = buildZip([
      { name: 'config.json', data: roomConfig({ leftBubble: 'images/raw.9.png', rightBubble: '' }), method: 'store' },
      { name: 'images/raw.9.png', data: png('raw', 90, 60) },
    ])
    expect(parseRoomBubbleSkinZip(rawNinePatchZip, '42')).toBeNull()
  })

  it('仅 default.9.png 标记 isDefault；缺 config / 坏包返回 null', () => {
    const zip = buildZip([
      { name: 'config.json', data: roomConfig({ leftBubble: 'default.9.png', rightBubble: '' }) },
      { name: 'default.9.png', data: png('9patch', 90, 60) },
    ])
    expect(parseRoomBubbleSkinZip(zip, '7')?.isDefault).toBe(true)
    expect(parseRoomBubbleSkinZip(buildZip([{ name: 'config.json', data: Buffer.from('{bad') }]), '7')).toBeNull()
    expect(parseRoomBubbleSkinZip(Buffer.from('not a zip'), '7')).toBeNull()
    expect(parseRoomBubbleSkinZip(buildZip([{ name: 'config.json', data: roomConfig() }]), '7')).toBeNull()
  })
})
