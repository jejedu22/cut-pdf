// État partagé de l'application et actions (document ouvert, pages, coupures, export).
import { reactive, computed, markRaw } from 'vue'
import { PDFDocument, degrees } from 'pdf-lib'
import JSZip from 'jszip'
import pdfjsLib from './lib/pdfjs'
import { optimizeImages } from './lib/optimize'
import { rangesLabel, saveBlob } from './lib/utils'

export const state = reactive({
  sources: [],     // documents ouverts (0 = document principal)
  pages: [],       // pages du document courant : { id, src, num, rot, deleted, cut, redacts } — redacts = zones masquées (fractions 0-1 de la page, orientation d'origine) ; cut = coupure après cette page
  cur: 1,          // page courante (1-based)
  zoom: 1,         // relatif à « ajusté à la fenêtre »
  srcName: '',
  optLevel: 0,
  sizes: {},       // poids (octets) des parties déjà calculées, par `${niveau}|${signature}`
  redactColor: '#000000', // couleur des prochaines zones (aplat)
  redactStyle: 'fill',    // 'fill' = aplat de couleur, 'blur' = flou
  zoneKind: 'mask',       // type des prochaines zones : 'mask' (masquage plein / flou) ou 'note' (texte et dessin)
  inkColor: '#000000',    // couleur du texte et des traits dessinés dans les zones de texte / dessin
  redactMode: false, // mode « masquer une zone » actif dans le visualiseur
  incoming: null   // document en cours d'insertion (fenêtre de choix des pages)
})

const bytesCache = new Map()
let nextId = 1

const newPage = (src, num) => ({ id: nextId++, src, num, rot: 0, deleted: false, cut: false, redacts: [] })
const newSource = (name, pdf, bytes) => markRaw({ name, pdf, bytes, doc: null, cache: new Map() })

export const loaded = computed(() => state.pages.length > 0)
export const fileInfo = computed(() => `${state.srcName}.pdf — ${state.pages.length} page${state.pages.length > 1 ? 's' : ''}`)

/* ---------- Ouverture ---------- */

export async function readPdf(file) {
  if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) throw new Error('Veuillez choisir un fichier PDF.')
  const bytes = new Uint8Array(await file.arrayBuffer())
  let doc
  try {
    doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise
  } catch {
    throw new Error('Impossible de lire ce PDF (fichier corrompu ou protégé par mot de passe).')
  }
  return newSource(file.name, doc, bytes)
}

export async function openFile(file) {
  const src = await readPdf(file)
  bytesCache.clear()
  state.sizes = {}
  state.sources = [src]
  state.srcName = file.name.replace(/\.pdf$/i, '')
  state.pages = Array.from({ length: src.pdf.numPages }, (_, k) => newPage(0, k + 1))
  state.cur = 1
  state.zoom = 1
}

export function getPdfPage(source, num) {
  if (!source.cache.has(num)) source.cache.set(num, source.pdf.getPage(num))
  return source.cache.get(num)
}

/* ---------- Parties ---------- */

export const parts = computed(() => {
  const out = []
  let group = []
  state.pages.forEach((p, idx) => {
    if (!p.deleted) group.push(idx + 1)
    if (p.cut && group.length) { out.push(group); group = [] }
  })
  if (group.length) out.push(group)
  return out
})

export const partOf = computed(() => {
  const m = new Map()
  parts.value.forEach((g, k) => g.forEach(p => m.set(p, k)))
  return m
})

/* ---------- Actions sur les pages ---------- */

export function goTo(i) {
  state.cur = Math.min(Math.max(1, i | 0), state.pages.length)
}

export function rotate(i, d) {
  const p = state.pages[i - 1]
  p.rot = (p.rot + d + 360) % 360
}

export function rotateAll(d) {
  for (let i = 1; i <= state.pages.length; i++) rotate(i, d)
}

export function toggleCut(i) {
  if (i < 1 || i >= state.pages.length) return
  state.pages[i - 1].cut = !state.pages[i - 1].cut
}

export function toggleDelete(i) {
  state.pages[i - 1].deleted = !state.pages[i - 1].deleted
}

/* ---------- Zones masquées (anonymisation) ---------- */

// Rectangle {x,y,w,h} (fractions 0-1) tourné de `rot` degrés dans le sens horaire.
export const isMask = r => r.kind !== 'note'
export const isNote = r => r.kind === 'note'

export function rotPt(u, v, rot) {
  return rot === 90 ? [1 - v, u] : rot === 180 ? [1 - u, 1 - v] : rot === 270 ? [v, 1 - u] : [u, v]
}

export function rotRect(r, rot) {
  const [x1, y1] = rotPt(r.x, r.y, rot)
  const [x2, y2] = rotPt(r.x + r.w, r.y + r.h, rot)
  return { ...r, x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) }
}

// Taille de police (px) pour qu'un texte d'une ligne tienne dans une zone de w × h px.
const meas = document.createElement('canvas').getContext('2d')
export function fitFont(text, w, h) {
  if (!text) return 0
  meas.font = 'bold 100px Arial, Helvetica, sans-serif'
  const tw = meas.measureText(text).width || 1
  return Math.max(4, Math.min(h * 0.7, 100 * w * 0.92 / tw))
}

// `r` est exprimé dans l'orientation affichée (rotation de la page comprise) : on le ramène à l'orientation d'origine.
export function addRedact(i, r) {
  const p = state.pages[i - 1]
  p.redacts.push({ ...rotRect(r, (360 - p.rot) % 360), color: state.redactColor, mode: state.redactStyle, kind: state.zoneKind, text: '', textColor: state.inkColor, strokes: [] })
}

// Applique le style courant (couleur / flou, ou couleur du texte pour une zone de texte / dessin) à une zone existante.
export function restyleRedact(i, k) {
  const r = state.pages[i - 1].redacts[k]
  if (r.kind === 'note') r.textColor = state.inkColor
  else Object.assign(r, { color: state.redactColor, mode: state.redactStyle })
}

// Déplace la zone k de (dx, dy), exprimés en fractions de la page affichée ; la zone reste dans la page.
export function moveRedact(i, k, dx, dy, from) {
  const p = state.pages[i - 1]
  const r = p.redacts[k]
  const rot = (360 - p.rot) % 360   // ramène le vecteur dans l'orientation d'origine
  const [bx, by] = rot === 90 ? [-dy, dx] : rot === 180 ? [-dx, -dy] : rot === 270 ? [dy, -dx] : [dx, dy]
  r.x = Math.min(1 - r.w, Math.max(0, from.x + bx))
  r.y = Math.min(1 - r.h, Math.max(0, from.y + by))
}

// Redimensionne la zone k par son coin bas-droit (dans l'orientation affichée) ; `from` = zone affichée au départ.
export function resizeRedact(i, k, dw, dh, from) {
  const p = state.pages[i - 1]
  const d = {
    x: from.x, y: from.y,
    w: Math.min(1 - from.x, Math.max(0.01, from.w + dw)),
    h: Math.min(1 - from.y, Math.max(0.01, from.h + dh))
  }
  const b = rotRect(d, (360 - p.rot) % 360)
  Object.assign(p.redacts[k], { x: b.x, y: b.y, w: b.w, h: b.h })
}

export function setRedactText(i, k, text) {
  const r = state.pages[i - 1].redacts[k]
  r.text = text
  r.textColor = state.inkColor
}

// Ajoute un trait à main levée : `pts` en fractions (0-1) de la zone affichée, `w` en fraction de la largeur de la page.
export function addStroke(i, k, pts, w) {
  const p = state.pages[i - 1]
  const inv = (360 - p.rot) % 360
  p.redacts[k].strokes.push({ color: state.inkColor, w, pts: pts.map(([u, v]) => rotPt(u, v, inv)) })
}

export function removeLastStroke(i, k) {
  state.pages[i - 1].redacts[k].strokes.pop()
}

// Copie la zone k de la page i sur toutes les autres pages (sauf celles qui ont déjà la même zone).
// Renvoie le nombre de pages auxquelles la zone a été ajoutée.
export function copyRedactToAll(i, k) {
  const json = JSON.stringify(state.pages[i - 1].redacts[k])
  let n = 0
  state.pages.forEach((q, idx) => {
    if (idx === i - 1 || q.redacts.some(z => JSON.stringify(z) === json)) return
    q.redacts.push(JSON.parse(json))
    n++
  })
  return n
}

export function removeRedact(i, k) {
  state.pages[i - 1].redacts.splice(k, 1)
}

export function undoRedact(i) {
  state.pages[i - 1].redacts.pop()
}

export function clearRedacts() {
  state.pages.forEach(p => { p.redacts = [] })
}

export function setZoom(z) {
  state.zoom = Math.min(4, Math.max(0.25, z))
}

export function cutAll() {
  state.pages.forEach((p, k) => { p.cut = k < state.pages.length - 1 })
}

export function cutEvery(n) {
  n = Math.max(1, n | 0)
  state.pages.forEach((p, k) => { p.cut = (k + 1) % n === 0 && k < state.pages.length - 1 })
}

export function clearCuts() {
  state.pages.forEach(p => { p.cut = false })
}

export function restoreDeleted() {
  state.pages.forEach(p => { p.deleted = false })
}

// Déplace la page `from` pour qu'elle devienne la page `to` (1-based).
// Les coupures restent attachées aux emplacements (entre deux positions), pas aux pages :
// une page déplacée au-delà d'une coupure change donc de partie.
export function movePage(from, to) {
  if (from === to || to < 1 || to > state.pages.length) return
  const cuts = state.pages.map(p => p.cut)
  const [moved] = state.pages.splice(from - 1, 1)
  state.pages.splice(to - 1, 0, moved)
  state.pages.forEach((p, i) => { p.cut = cuts[i] })
  state.cur = to
}

// Insère les pages `nums` du document `src` après les `at` premières pages.
export function insertPages(src, nums, at) {
  const idx = state.sources.push(src) - 1
  const added = [...nums].sort((a, b) => a - b).map(n => newPage(idx, n))
  // Les pages insérées rejoignent la partie de la page qui les précède : la coupure éventuelle passe après elles.
  if (at > 0 && state.pages[at - 1].cut) {
    added[added.length - 1].cut = true
    state.pages[at - 1].cut = false
  }
  state.pages.splice(at, 0, ...added)
  state.cur = at + 1
}

/* ---------- Export ---------- */

async function sourceDoc(k) {
  const src = state.sources[k]
  src.doc ||= await PDFDocument.load(src.bytes, { ignoreEncryption: true })
  return src.doc
}

// Page contenant des zones masquées : elle est aplatie en image, zones noircies comprises.
// Le texte et les objets situés sous les zones sont ainsi réellement détruits (pas seulement recouverts).
// Flou irréversible : la zone est réduite à quelques pixels puis réagrandie avec lissage
// (un flou « gaussien » léger pourrait être partiellement inversé, pas celui-ci).
function pixelBlur(ctx, x, y, w, h) {
  if (w < 1 || h < 1) return
  const cell = Math.max(16, Math.min(w, h) / 2.5)
  const tw = Math.max(1, Math.round(w / cell)), th = Math.max(1, Math.round(h / cell))
  // Réduction par paliers (moyenne correcte des pixels) jusqu'à la taille cible.
  let src = document.createElement('canvas')
  src.width = w
  src.height = h
  src.getContext('2d').drawImage(ctx.canvas, x, y, w, h, 0, 0, w, h)
  while (src.width > tw || src.height > th) {
    const n = document.createElement('canvas')
    n.width = Math.max(tw, Math.ceil(src.width / 2))
    n.height = Math.max(th, Math.ceil(src.height / 2))
    const g = n.getContext('2d')
    g.imageSmoothingQuality = 'high'
    g.drawImage(src, 0, 0, n.width, n.height)
    src = n
  }
  const tiny = src
  ctx.save()
  ctx.beginPath()
  ctx.rect(x, y, w, h)
  ctx.clip()
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(tiny, 0, 0, tiny.width, tiny.height, x, y, w, h)
  ctx.restore()
}

// Texte et traits d'une zone (le texte reste horizontal, comme à l'écran).
function drawInk(ctx, r, q, W, H, rot) {
  const X = q.x * W, Y = q.y * H, w = q.w * W, h = q.h * H
  ctx.save()
  ctx.lineCap = ctx.lineJoin = 'round'
  for (const st of r.strokes || []) {
    ctx.strokeStyle = st.color
    ctx.lineWidth = Math.max(1, st.w * W)
    ctx.beginPath()
    st.pts.forEach(([u, v], n) => {
      const [a, b] = rotPt(u, v, rot)
      n ? ctx.lineTo(X + a * w, Y + b * h) : ctx.moveTo(X + a * w, Y + b * h)
    })
    ctx.stroke()
  }
  const fs = fitFont(r.text, w, h)
  if (fs) {
    ctx.font = `bold ${fs}px Arial, Helvetica, sans-serif`
    ctx.fillStyle = r.textColor || '#ffffff'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(r.text, X + w / 2, Y + h / 2)
  }
  ctx.restore()
}

async function addRedactedPage(doc, e) {
  const src = state.sources[e.src]
  const page = await getPdfPage(src, e.num)
  const rotation = (page.rotate + e.rot) % 360
  const base = page.getViewport({ scale: 1, rotation })
  const scale = Math.min(2.5, Math.sqrt(16e6 / (base.width * base.height)))
  const vp = page.getViewport({ scale, rotation })
  const c = document.createElement('canvas')
  c.width = Math.floor(vp.width)
  c.height = Math.floor(vp.height)
  const ctx = c.getContext('2d')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, c.width, c.height)
  await page.render({ canvasContext: ctx, viewport: vp }).promise
  // Les zones de masquage d'abord, puis les textes / dessins par-dessus.
  for (const r of [...e.redacts.filter(isMask), ...e.redacts.filter(isNote)]) {
    const q = rotRect(r, e.rot)
    const x = Math.floor(q.x * c.width), y = Math.floor(q.y * c.height)
    const w = Math.min(c.width - x, Math.ceil(q.w * c.width) + 1), h = Math.min(c.height - y, Math.ceil(q.h * c.height) + 1)
    if (isNote(r)) { /* pas de fond */ } else if (r.mode === 'blur') pixelBlur(ctx, x, y, w, h)
    else { ctx.fillStyle = r.color || '#000000'; ctx.fillRect(x, y, w, h) }
    drawInk(ctx, r, q, c.width, c.height, e.rot)
  }
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.88))
  const img = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()))
  const pg = doc.addPage([base.width, base.height])
  pg.drawImage(img, { x: 0, y: 0, width: base.width, height: base.height })
}

// Page sans zone de masquage mais avec des textes / dessins : la page d'origine est conservée telle quelle
// (texte sélectionnable) et les annotations sont posées dessus sous forme d'image transparente.
async function addNoteOverlay(doc, pg, e) {
  const R = pg.getRotation().angle % 360
  const box = pg.getCropBox()
  const dw = R % 180 ? box.height : box.width
  const dh = R % 180 ? box.width : box.height
  const scale = Math.min(3, Math.sqrt(16e6 / (dw * dh)))
  const c = document.createElement('canvas')
  c.width = Math.ceil(dw * scale)
  c.height = Math.ceil(dh * scale)
  const ctx = c.getContext('2d')
  for (const r of e.redacts.filter(isNote)) drawInk(ctx, r, rotRect(r, e.rot), c.width, c.height, e.rot)
  const blob = await new Promise(r => c.toBlob(r, 'image/png'))
  const img = await doc.embedPng(new Uint8Array(await blob.arrayBuffer()))
  const at = {
    0: { x: box.x, y: box.y },
    90: { x: box.x + box.width, y: box.y },
    180: { x: box.x + box.width, y: box.y + box.height },
    270: { x: box.x, y: box.y + box.height }
  }[R]
  pg.drawImage(img, { ...at, width: dw, height: dh, rotate: degrees(R) })
}

async function buildPart(group, level) {
  const doc = await PDFDocument.create()
  // Copie par séries de pages consécutives issues du même document (évite de dupliquer les ressources).
  for (let i = 0; i < group.length;) {
    const first = state.pages[group[i] - 1]
    if (first.redacts.some(isMask)) {
      await addRedactedPage(doc, first)
      i++
      continue
    }
    const k = first.src
    let j = i
    while (j < group.length && state.pages[group[j] - 1].src === k && !state.pages[group[j] - 1].redacts.some(isMask)) j++
    const run = group.slice(i, j)
    const copied = await doc.copyPages(await sourceDoc(k), run.map(p => state.pages[p - 1].num - 1))
    for (const [n, pg] of copied.entries()) {
      const e = state.pages[run[n] - 1]
      if (e.rot) pg.setRotation(degrees((pg.getRotation().angle + e.rot) % 360))
      doc.addPage(pg)
      if (e.redacts.length) await addNoteOverlay(doc, pg, e)
    }
    i = j
  }
  await optimizeImages(doc, level)
  return doc.save()
}

const signature = g => g.map(p => { const e = state.pages[p - 1]; return `${e.src}.${e.num}.${e.rot}.${JSON.stringify(e.redacts)}` }).join(',')
const keyOf = (g, level) => `${level}|${signature(g)}`

// PDF d'une partie au niveau d'optimisation demandé (mis en cache tant que la partie ne change pas)
export async function getPart(group, level = state.optLevel) {
  const key = keyOf(group, level)
  if (!bytesCache.has(key)) {
    const bytes = await buildPart(group, level)
    bytesCache.set(key, bytes)
    state.sizes[key] = bytes.length
  }
  return bytesCache.get(key)
}

export const sizeOf = (g, level) => state.sizes[keyOf(g, level)]

export const partName = g => `${state.srcName}_p${rangesLabel(g, '+')}.pdf`

export async function downloadPart(g) {
  saveBlob(new Blob([await getPart(g)], { type: 'application/pdf' }), partName(g))
}

export async function downloadZip() {
  const zip = new JSZip()
  for (const g of parts.value) zip.file(partName(g), await getPart(g))
  saveBlob(await zip.generateAsync({ type: 'blob' }), `${state.srcName}_decoupe.zip`)
}

// Calcule le poids de chaque partie sans optimisation et au niveau choisi
export async function estimateSizes(onProgress) {
  const list = parts.value.slice()
  for (let k = 0; k < list.length; k++) {
    onProgress?.(k + 1, list.length)
    await getPart(list[k], 0)
    if (state.optLevel) await getPart(list[k], state.optLevel)
  }
}
