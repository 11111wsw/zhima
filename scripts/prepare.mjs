// 本地准备脚本：确保离线资源就位
// 1) KaTeX 样式与字体（只留 woff2，动态加载）
// 2) better-sqlite3 的 Electron 预编译二进制（避免本地编译，机器可能没有 VS 工具链）
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { genKatex } from './gen-katex.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

genKatex()

const BS_VERSION = '11.10.0'
const ELECTRON_ABI = '130' // Electron 33
const PREBUILD_DIR = path.join(root, '.prebuild')
const MARKER = path.join(PREBUILD_DIR, `better-sqlite3-electron-v${ELECTRON_ABI}.ok`)

// 纯 Node 解包 tar.gz：不依赖系统 tar，避免 Git Bash / 精简系统上 -C 路径解析失败
function extractTarGz(tgzPath, destDir) {
  const data = zlib.gunzipSync(fs.readFileSync(tgzPath))
  let off = 0
  let count = 0
  while (off + 512 <= data.length) {
    const header = data.subarray(off, off + 512)
    if (header.every((b) => b === 0)) break
    const rawName = header.toString('utf8', 0, 100).replace(/\0[\s\S]*$/, '')
    const prefix = header.toString('utf8', 345, 500).replace(/\0[\s\S]*$/, '')
    const size = parseInt(header.toString('utf8', 124, 136).replace(/\0[\s\S]*$/, '').trim(), 8) || 0
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156])
    const name = prefix ? `${prefix}/${rawName}` : rawName
    off += 512
    if ((type === '0' || type === '\0') && name && !name.endsWith('/')) {
      const dest = path.join(destDir, name)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, data.subarray(off, off + size))
      count++
    }
    off += Math.ceil(size / 512) * 512
  }
  return count
}

function findBetterSqliteDir() {
  const candidates = [
    path.join(root, 'node_modules', '.pnpm', `better-sqlite3@${BS_VERSION}`, 'node_modules', 'better-sqlite3'),
    path.join(root, 'node_modules', 'better-sqlite3')
  ]
  return candidates.find((p) => fs.existsSync(path.join(p, 'package.json')))
}

function downloadPrebuild(target) {
  const name = `better-sqlite3-v${BS_VERSION}-electron-v${ELECTRON_ABI}-win32-x64.tar.gz`
  const urls = [
    `https://registry.npmmirror.com/-/binary/better-sqlite3/v${BS_VERSION}/${name}`,
    `https://github.com/WiseLibs/better-sqlite3/releases/download/v${BS_VERSION}/${name}`
  ]
  fs.mkdirSync(PREBUILD_DIR, { recursive: true })

  for (const url of urls) {
    try {
      console.log(`[prepare] 下载预编译二进制：${url}`)
      execFileSync('curl', ['-sL', '-m', '180', '-o', target, url], { stdio: 'inherit' })
      if (fs.existsSync(target) && fs.statSync(target).size > 10000) return true
    } catch {
      console.warn(`[prepare] 下载失败：${url}`)
    }
  }
  return false
}

function ensureBetterSqlite() {
  const bsDir = findBetterSqliteDir()
  if (!bsDir) {
    console.error('[prepare] 未找到 better-sqlite3，请先执行 pnpm install（或 npm install）')
    return
  }

  const nodeFile = path.join(bsDir, 'build', 'Release', 'better_sqlite3.node')

  // 只有确认装过 Electron ABI 的二进制才跳过。否则 pnpm 触发过 better-sqlite3 自带的
  // 编译/预编译流程（Node ABI 127）时，会被本项目沿用，运行时抛 ERR_DLOPEN_FAILED。
  if (fs.existsSync(nodeFile) && fs.existsSync(MARKER)) {
    console.log('[prepare] better-sqlite3 二进制已就位（Electron ABI 130）')
    return
  }

  const name = `better-sqlite3-v${BS_VERSION}-electron-v${ELECTRON_ABI}-win32-x64.tar.gz`
  const tgz = path.join(PREBUILD_DIR, name)

  let ok = fs.existsSync(tgz) && fs.statSync(tgz).size > 10000
  if (!ok) ok = downloadPrebuild(tgz)

  if (!ok) {
    console.error('[prepare] 无法获取预编译二进制（网络不可用？）')
    console.error('[prepare] 可手动下载后放到 .prebuild/ 目录，再执行：node scripts/prepare.mjs')
    if (fs.existsSync(nodeFile)) {
      console.error('[prepare] 注意：当前 better_sqlite3.node 可能是 Node ABI 版本，运行时会出现 NODE_MODULE_VERSION 130 报错')
    }
    return
  }

  try {
    const n = extractTarGz(tgz, bsDir)
    if (!fs.existsSync(nodeFile)) throw new Error('解包后未找到 build/Release/better_sqlite3.node')
    fs.writeFileSync(MARKER, new Date().toISOString())
    console.log(`[prepare] better-sqlite3 二进制已就位（Electron ABI 130，解出 ${n} 个文件）`)
  } catch (e) {
    console.error(`[prepare] 解包失败：${e.message}`)
    console.error('[prepare] 可执行 pnpm rebuild better-sqlite3；若本机装有 VS 生成工具也可本机编译')
  }
}

ensureBetterSqlite()
