<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import {
  state, goTo, rotate, toggleCut, toggleDelete, setZoom, addRedact, removeRedact, resizeRedact, setRedactText, addStroke, removeLastStroke, rotPt, fitFont, undoRedact, restyleRedact, copyRedactToAll, moveRedact, movePage, readPdf, getPdfPage, rotRect
} from '../store'

const MAX_PIXELS = 16e6
const CUTLINE_SPACE = 56   // hauteur réservée sous la page pour la ligne de coupure

const stage = ref(null)
const canvas = ref(null)
const insertFile = ref(null)
const size = ref({ w: 0, h: 0 })   // taille d'affichage (px CSS) de la page

const entry = computed(() => state.pages[state.cur - 1])
const last = computed(() => state.cur === state.pages.length)

/* ---------- Rendu de la page courante ---------- */

let task = 0
async function renderMain() {
  const e = entry.value
  if (!e || !canvas.value) return
  const t = ++task
  const page = await getPdfPage(state.sources[e.src], e.num)
  const rotation = (page.rotate + e.rot) % 360
  const base = page.getViewport({ scale: 1, rotation })
  const st = stage.value
  const fit = Math.max(0.05, Math.min(
    (st.clientWidth - 32) / base.width,
    (st.clientHeight - 32 - CUTLINE_SPACE) / base.height
  ))
  const css = fit * state.zoom
  const dpr = window.devicePixelRatio || 1
  let scale = css * dpr
  const area = base.width * base.height * scale * scale
  if (area > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / area)
  const vp = page.getViewport({ scale, rotation })
  const off = document.createElement('canvas')
  off.width = Math.floor(vp.width)
  off.height = Math.floor(vp.height)
  await page.render({ canvasContext: off.getContext('2d'), viewport: vp }).promise
  if (t !== task || !canvas.value) return
  const c = canvas.value
  c.width = off.width
  c.height = off.height
  c.getContext('2d').drawImage(off, 0, 0)
  size.value = { w: base.width * css, h: base.height * css }
}

watch(() => [state.cur, entry.value?.id, entry.value?.rot, state.zoom, state.pages.length], renderMain)

let ro, timer
onMounted(() => {
  renderMain()
  ro = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(renderMain, 150) })
  ro.observe(stage.value)
})
onBeforeUnmount(() => { ro?.disconnect(); clearTimeout(timer) })

function onWheel(e) {
  if (!e.ctrlKey) return
  e.preventDefault()
  setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1))
}

/* ---------- Zones masquées ---------- */

// Zones affichées : orientation d'origine -> orientation courante
const shown = computed(() => (entry.value?.redacts || []).map(r => rotRect(r, entry.value.rot)))
const draft = ref(null)   // zone en cours de tracé (fractions 0-1 de la page affichée)
let origin = null

function frac(ev) {
  const b = ev.currentTarget.getBoundingClientRect()
  return [Math.min(1, Math.max(0, (ev.clientX - b.left) / b.width)), Math.min(1, Math.max(0, (ev.clientY - b.top) / b.height))]
}
function dragStart(ev) {
  if (!state.redactMode || ev.button !== 0) return
  ev.preventDefault()
  ev.currentTarget.setPointerCapture(ev.pointerId)
  origin = frac(ev)
  draft.value = { x: origin[0], y: origin[1], w: 0, h: 0 }
}
function dragMove(ev) {
  if (!origin) return
  const [x, y] = frac(ev)
  draft.value = { x: Math.min(x, origin[0]), y: Math.min(y, origin[1]), w: Math.abs(x - origin[0]), h: Math.abs(y - origin[1]) }
}
function dragEnd() {
  if (!origin) return
  const r = draft.value
  origin = null
  draft.value = null
  if (r && r.w * size.value.w > 4 && r.h * size.value.h > 4) addRedact(state.cur, r)
}
let moving = null
function moveStart(ev, k) {
  const layer = ev.currentTarget.closest('.redact-layer')
  ev.currentTarget.setPointerCapture(ev.pointerId)
  const r = entry.value.redacts[k]
  moving = { k, layer, cx: ev.clientX, cy: ev.clientY, from: { x: r.x, y: r.y } }
}
function moveMove(ev) {
  if (!moving) return
  const b = moving.layer.getBoundingClientRect()
  moveRedact(state.cur, moving.k, (ev.clientX - moving.cx) / b.width, (ev.clientY - moving.cy) / b.height, moving.from)
}
const moveEnd = () => { moving = null; sizing = null }

let sizing = null
function sizeStart(ev, k) {
  const layer = ev.currentTarget.closest('.redact-layer')
  ev.currentTarget.setPointerCapture(ev.pointerId)
  sizing = { k, layer, cx: ev.clientX, cy: ev.clientY, from: rotRect(entry.value.redacts[k], entry.value.rot) }
}
function sizeMove(ev) {
  if (!sizing) return
  const b = sizing.layer.getBoundingClientRect()
  resizeRedact(state.cur, sizing.k, (ev.clientX - sizing.cx) / b.width, (ev.clientY - sizing.cy) / b.height, sizing.from)
}

const flash = ref('')
let flashTimer
function copyToAll(k) {
  const n = copyRedactToAll(state.cur, k)
  flash.value = n ? `Zone copiée sur ${n} page${n > 1 ? 's' : ''}` : 'Déjà présente sur toutes les pages'
  clearTimeout(flashTimer)
  flashTimer = setTimeout(() => { flash.value = '' }, 2500)
}

/* Texte et dessin dans une zone */
const editing = ref(-1)   // zone dont on saisit le texte
const pen = ref(-1)       // zone dans laquelle on dessine
const stroke = ref(null)  // trait en cours : points en fractions de la zone affichée
const PEN_W = 0.005       // épaisseur du trait (fraction de la largeur de la page)
watch(() => [state.cur, state.redactMode], () => { editing.value = -1; pen.value = -1 })

const zonePx = r => ({ w: r.w * size.value.w, h: r.h * size.value.h })
const fontPx = r => { const z = zonePx(r); return fitFont(r.text || 'Texte', z.w, z.h) }
const pts = (st, rot) => st.pts.map(([u, v]) => rotPt(u, v, rot).join(',')).join(' ')
const livePts = () => (stroke.value || []).map(p => p.join(',')).join(' ')

function penStart(ev) {
  ev.currentTarget.setPointerCapture(ev.pointerId)
  stroke.value = [relPt(ev)]
}
function penMove(ev) {
  if (stroke.value) stroke.value.push(relPt(ev))
}
function penEnd(k) {
  const s = stroke.value
  stroke.value = null
  if (!s) return
  if (s.length === 1) s.push([s[0][0] + 0.001, s[0][1]])
  addStroke(state.cur, k, s, PEN_W)
}
function relPt(ev) {
  const b = ev.currentTarget.getBoundingClientRect()
  return [Math.min(1, Math.max(0, (ev.clientX - b.left) / b.width)), Math.min(1, Math.max(0, (ev.clientY - b.top) / b.height))]
}
const togglePen = k => { editing.value = -1; pen.value = pen.value === k ? -1 : k }
const toggleText = k => { pen.value = -1; editing.value = editing.value === k ? -1 : k }

const box = r => ({
  left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%',
  ...(r.kind === 'note' || r.mode === 'blur' ? {} : { background: r.color || '#000000' })
})

/* ---------- Barre d'outils ---------- */

function onPageInput(e) {
  goTo(parseInt(e.target.value, 10) || state.cur)
  e.target.value = state.cur
}

async function onInsertFile() {
  const f = insertFile.value.files[0]
  insertFile.value.value = ''
  if (!f) return
  try {
    state.incoming = await readPdf(f)
  } catch (err) {
    alert(err.message)
  }
}
</script>

<template>
  <section id="viewer">
    <div class="toolbars">
      <div class="toolbar" role="toolbar" aria-label="Outils de la page">
        <div class="grp">
          <button id="prev" class="btn" type="button" title="Page précédente (←)" :disabled="state.cur <= 1" @click="goTo(state.cur - 1)">◀</button>
          <input id="pageNum" type="number" min="1" :max="state.pages.length" :value="state.cur" aria-label="Numéro de page" @change="onPageInput">
          <span id="pageTotal">/ {{ state.pages.length }}</span>
          <button id="next" class="btn" type="button" title="Page suivante (→)" :disabled="last" @click="goTo(state.cur + 1)">▶</button>
        </div>
        <div class="grp">
          <button id="rotL" class="btn" type="button" title="Pivoter à gauche (Maj+R)" @click="rotate(state.cur, -90)">⟲</button>
          <button id="rotR" class="btn" type="button" title="Pivoter à droite (R)" @click="rotate(state.cur, 90)">⟳</button>
          <button id="moveUp" class="btn" type="button" title="Monter la page : la déplacer avant (Alt+←)" :disabled="state.cur <= 1" aria-label="Monter la page" @click="movePage(state.cur, state.cur - 1)">⬆</button>
          <button id="moveDown" class="btn" type="button" title="Descendre la page : la déplacer après (Alt+→)" :disabled="last" aria-label="Descendre la page" @click="movePage(state.cur, state.cur + 1)">⬇</button>
        </div>
        <div class="grp">
          <button id="cutBtn" class="btn" :class="{ on: entry.cut && !last }" type="button" title="Couper après cette page (C)" :disabled="last" @click="toggleCut(state.cur)">✂ Couper ici</button>
          <button id="delBtn" class="btn" :class="{ on: entry.deleted }" type="button" title="Supprimer / restaurer cette page (Suppr)" @click="toggleDelete(state.cur)">{{ entry.deleted ? '↩ Restaurer' : '🗑 Supprimer' }}</button>
          <button id="insertBtn" class="btn" type="button" title="Insérer des pages d'un autre PDF" @click="insertFile.click()">➕ Insérer…</button>
          <input id="insertFile" ref="insertFile" type="file" accept="application/pdf" hidden @change="onInsertFile">
        </div>
        <div class="grp">
          <button id="zoomOut" class="btn" type="button" title="Zoom arrière (−)" @click="setZoom(state.zoom / 1.25)">−</button>
          <button id="zoomFit" class="btn" type="button" title="Ajuster à la fenêtre (0)" @click="setZoom(1)"><span id="zoomLabel">{{ Math.round(state.zoom * 100) }} %</span></button>
          <button id="zoomIn" class="btn" type="button" title="Zoom avant (+)" @click="setZoom(state.zoom * 1.25)">+</button>
        </div>
      </div>

      <div class="toolbar zonebar" role="toolbar" aria-label="Outils de zones">
        <div class="grp">
          <button id="redactBtn" class="btn" :class="{ on: state.redactMode }" type="button" title="Ajouter / modifier des zones (M) : tracez un rectangle sur la page" @click="state.redactMode = !state.redactMode">▮ Zones</button>
        </div>
        <template v-if="state.redactMode">
          <div class="grp seg" role="group" aria-label="Type de zone">
            <button id="kindMask" class="btn" :class="{ on: state.zoneKind === 'mask' }" type="button" title="Masquer du contenu (aplat ou flou) pour anonymiser" @click="state.zoneKind = 'mask'">Masquage</button>
            <button id="kindNote" class="btn" :class="{ on: state.zoneKind === 'note' }" type="button" title="Ajouter du texte ou un dessin par-dessus la page" @click="state.zoneKind = 'note'">Texte / dessin</button>
          </div>
          <div v-if="state.zoneKind === 'mask'" class="grp seg" role="group" aria-label="Style du masquage">
            <button id="styleFill" class="btn" :class="{ on: state.redactStyle === 'fill' }" type="button" title="Aplat de couleur" @click="state.redactStyle = 'fill'">Aplat</button>
            <button id="styleBlur" class="btn" :class="{ on: state.redactStyle === 'blur' }" type="button" title="Flou irréversible" @click="state.redactStyle = 'blur'">Flou</button>
            <input v-if="state.redactStyle === 'fill'" id="redactColor" v-model="state.redactColor" type="color" title="Couleur de l'aplat" aria-label="Couleur de l'aplat">
          </div>
          <div v-else class="grp">
            <label class="inkpick" title="Couleur du texte et du dessin">Couleur <input id="inkColor" v-model="state.inkColor" type="color" aria-label="Couleur du texte et du dessin"></label>
          </div>
          <div class="grp">
            <button id="undoRedact" class="btn" type="button" title="Annuler la dernière zone de cette page" :disabled="!entry.redacts.length" @click="undoRedact(state.cur)">↶ Annuler la zone</button>
            <span v-if="flash" id="flash" class="flash" role="status">{{ flash }}</span>
          </div>
        </template>
        <span v-else class="hint zonehint">Masquer, flouter, écrire ou dessiner sur la page (M)</span>
      </div>
    </div>

    <div id="stage" ref="stage" class="stage" @wheel="onWheel">
      <div id="sheet" class="sheet">
        <div id="pageWrap" class="pagewrap" :class="{ del: entry.deleted }">
          <canvas ref="canvas" :style="{ width: size.w + 'px', height: size.h + 'px' }" />
          <div
            class="redact-layer" :class="{ drawing: state.redactMode }" :style="{ width: size.w + 'px', height: size.h + 'px' }"
            @pointerdown="dragStart" @pointermove="dragMove" @pointerup="dragEnd" @pointercancel="dragEnd"
          >
            <div v-for="(r, k) in shown" :key="k" class="redact" :class="{ blur: r.kind !== 'note' && r.mode === 'blur', note: r.kind === 'note' }" :style="box(r)">
              <svg v-if="r.kind === 'note'" class="redact-ink" viewBox="0 0 1 1" preserveAspectRatio="none">
                <polyline
                  v-for="(st, n) in r.strokes || []" :key="n" :points="pts(st, entry.rot)" fill="none" :stroke="st.color"
                  :stroke-width="st.w * size.w" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"
                />
                <polyline
                  v-if="pen === k && stroke" :points="livePts()" fill="none" :stroke="state.inkColor"
                  :stroke-width="PEN_W * size.w" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"
                />
              </svg>
              <input
                v-if="editing === k" class="redact-input" :style="{ fontSize: fontPx(r) + 'px', color: state.inkColor }" :value="r.text" placeholder="Texte"
                @vue:mounted="$event.el.focus()" @pointerdown.stop @keydown.stop @input="setRedactText(state.cur, k, $event.target.value)"
                @keydown.enter="editing = -1" @keydown.esc="editing = -1" @blur="editing = -1"
              >
              <div v-else-if="r.text && r.kind === 'note'" class="redact-text" :style="{ fontSize: fontPx(r) + 'px', color: r.textColor }">{{ r.text }}</div>
              <div
                v-if="state.redactMode && pen === k" class="redact-pen" @pointerdown.stop.prevent="penStart"
                @pointermove="penMove" @pointerup="penEnd(k)" @pointercancel="penEnd(k)"
              />
              <button v-if="state.redactMode" class="redact-x sizer" type="button" title="Redimensionner cette zone (glisser)" @pointerdown.stop.prevent="sizeStart($event, k)" @pointermove="sizeMove" @pointerup="moveEnd" @pointercancel="moveEnd">◢</button>
              <div v-if="state.redactMode" class="redact-tools" :class="{ up: r.y + r.h > 0.9 }">
                <button class="redact-x mover" type="button" title="Déplacer cette zone (glisser)" @pointerdown.stop.prevent="moveStart($event, k)" @pointermove="moveMove" @pointerup="moveEnd" @pointercancel="moveEnd">✥</button>
                <button v-if="r.kind === 'note'" class="redact-x tool" :class="{ act: editing === k }" type="button" title="Écrire du texte dans cette zone" @pointerdown.stop @click="toggleText(k)">T</button>
                <button v-if="r.kind === 'note'" class="redact-x tool" :class="{ act: pen === k }" type="button" title="Dessiner à main levée dans cette zone" @pointerdown.stop @click="togglePen(k)">✏</button>
                <button v-if="r.kind === 'note' && pen === k && (r.strokes || []).length" class="redact-x tool" type="button" title="Effacer le dernier trait" @pointerdown.stop @click="removeLastStroke(state.cur, k)">⌫</button>
                <button class="redact-x tool" type="button" title="Copier cette zone sur toutes les pages" @pointerdown.stop @click="copyToAll(k)">⧉</button>
                <button class="redact-x restyle" type="button" title="Appliquer le réglage choisi à cette zone (aplat / flou / couleur de l'aplat, ou couleur du texte et du dessin)" @pointerdown.stop @click="restyleRedact(state.cur, k)">🎨</button>
                <button class="redact-x" type="button" title="Retirer cette zone" @pointerdown.stop @click="removeRedact(state.cur, k)">×</button>
              </div>
            </div>
            <div v-if="draft" class="redact draft" :class="{ note: state.zoneKind === 'note' }" :style="box({ ...draft, kind: state.zoneKind, mode: state.redactStyle, color: state.redactColor })" />
          </div>
        </div>
        <button
          v-if="!last" id="cutLine" class="cutline" :class="{ on: entry.cut }" type="button"
          @click="toggleCut(state.cur)"
        >{{ entry.cut ? `✂ Coupure après la page ${state.cur} (cliquer pour retirer)` : `✂ Couper après la page ${state.cur}` }}</button>
      </div>
    </div>
  </section>
</template>
