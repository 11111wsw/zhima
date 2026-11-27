/**
 * 生成第三方组件清单（third-party-licenses.json）。
 * 只统计**实际打包进产物**的包（读 app.asar 的 node_modules 清单 + .pnpm 里的 license 字段），
 * 避免把开发依赖算进来。
 *
 * 跑法：node scripts/gen-licenses.cjs
 * 换输出目录时：ASAR=release-slim/win-unpacked/resources/app.asar node scripts/gen-licenses.cjs
 */
const fs = require('fs')
const path = require('path')

const ASAR = process.env.ASAR || 'release/win-unpacked/resources/app.asar'
const OUT = 'src/shared/third-party-licenses.json'

function asarHeader(file) {
  const fd = fs.openSync(file, 'r')
  const b = Buffer.alloc(16)
  fs.readSync(fd, b, 0, 16, 0)
  const hs = b.readUInt32LE(12)
  const hb = Buffer.alloc(hs)
  fs.readSync(fd, hb, 0, hs, 16)
  fs.closeSync(fd)
  return JSON.parse(hb.toString('utf8').replace(/\0+$/g, ''))
}

function namesInAsar(file) {
  const h = asarHeader(file)
  const nm = h.files?.node_modules
  if (!nm) return []
  const out = []
  for (const [k, v] of Object.entries(nm.files || {})) {
    if (k.startsWith('@')) for (const s of Object.keys(v.files || {})) out.push(`${k}/${s}`)
    else out.push(k)
  }
  return out.sort()
}

function norm(pkg) {
  let l = pkg.license
  if (!l && Array.isArray(pkg.licenses)) l = pkg.licenses.map((x) => x.type || x).join(' OR ')
  if (typeof l === 'object' && l) l = l.type
  return String(l || 'UNKNOWN')
}

const names = namesInAsar(ASAR)
const store = 'node_modules/.pnpm'
const info = new Map()
for (const e of fs.readdirSync(store)) {
  const nm = path.join(store, e, 'node_modules')
  if (!fs.existsSync(nm)) continue
  for (const want of names) {
    const p = path.join(nm, want, 'package.json')
    if (fs.existsSync(p) && !info.has(want)) {
      const pkg = JSON.parse(fs.readFileSync(p, 'utf-8'))
      info.set(want, { name: want, version: pkg.version, license: norm(pkg), homepage: pkg.homepage || '' })
    }
  }
}

const GROUPS = {
  runtime: {
    label: '运行时直接依赖',
    note: '打包进应用、运行时会加载的库',
    pkgs: ['adm-zip', 'better-sqlite3', 'jieba-wasm', 'katex', 'pdfjs-dist', 'wink-lemmatizer']
  },
  pdfRender: {
    label: 'PDF 渲染（可选）',
    note: 'pdfjs 在需要把 PDF 页渲成图时使用（原生模块，MIT）',
    pkgs: ['@napi-rs/canvas', '@napi-rs/canvas-win32-x64-msvc']
  },
  tokenizer: {
    label: '分词 / 词形还原的词库',
    note: '英文词形还原所需的词典与词干算法',
    pkgs: ['wink-lexicon', 'wink-porter2-stemmer']
  },
  native: {
    label: '原生模块的传递依赖',
    note: 'better-sqlite3 与 pdfjs 生效所需的构建/运行传递依赖（非本项目直接引用）',
    pkgs: [
      'bindings', 'file-uri-to-path', 'prebuild-install', 'node-abi', 'detect-libc', 'tar-fs', 'tar-stream',
      'chownr', 'end-of-stream', 'fs-constants', 'bl', 'buffer', 'base64-js', 'ieee754', 'inherits',
      'readable-stream', 'safe-buffer', 'string_decoder', 'util-deprecate', 'once', 'wrappy', 'mimic-response',
      'decompress-response', 'simple-get', 'simple-concat', 'strip-json-comments', 'minimist', 'deep-extend',
      'ini', 'rc', 'github-from-package', 'expand-template', 'napi-build-utils', 'mkdirp-classic', 'pump',
      'commander', 'semver', 'tunnel-agent'
    ]
  }
}

// 空分组（比如排除掉 @napi-rs 之后的「PDF 渲染（可选）」）不要留在清单里
const groups = Object.entries(GROUPS)
  .map(([id, g]) => ({
    id,
    label: g.label,
    note: g.note,
    packages: g.pkgs.map((n) => info.get(n)).filter(Boolean)
  }))
  .filter((g) => g.packages.length > 0)
const listed = new Set(groups.flatMap((g) => g.packages.map((p) => p.name)))
const rest = names.filter((n) => !listed.has(n)).map((n) => info.get(n)).filter(Boolean)
if (rest.length) groups.push({ id: 'other', label: '其他', note: '', packages: rest })

const dist = {}
for (const g of groups) for (const p of g.packages) dist[p.license] = (dist[p.license] || 0) + 1

const result = {
  generatedAt: new Date().toISOString(),
  total: names.length,
  distribution: dist,
  groups
}
fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf-8')
console.log(`OK ${OUT}：${names.length} 个包`)
console.log('许可分布：', JSON.stringify(dist))
