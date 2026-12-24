// Foliate paginator, MIT, Copyright (c) 2022 John Factotum.
// Pinned upstream and scoped adaptations: see SOURCES.md and LICENSE.
import { unprefixEpubCss, lastLinearIndex } from './compat.js'
import { createPageTurnAnimation, dragVelocity, pageGesture, sampleDrag } from '../page-motion.ts'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// Renderer-owned styles receive the trusted app document's nonce. A book's own
// stylesheets and style elements receive it too, but only after security.ts has
// cleaned them (secureMarkup, bookStyles); a nonce written in publication markup
// is always removed, and a publication's own style policy is never changed.
const rendererStyle = (targetDocument, appDocument) => {
    const style = targetDocument.createElement('style')
    const valid = value => {
        const trimmed = value?.trim()
        return trimmed && trimmed !== '__PORTICO_STYLE_NONCE__' && trimmed !== '__TAURI_STYLE_NONCE__' ? trimmed : undefined
    }
    const meta = valid(appDocument?.querySelector?.('meta[name="portico-style-nonce"]')?.content)
    const stamped = meta ? undefined : appDocument?.querySelector?.('style[nonce]')
    const nonce = meta ?? valid(stamped?.nonce) ?? valid(stamped?.getAttribute?.('nonce'))
    if (nonce) style.nonce = nonce
    return style
}

const debounce = (f, wait, immediate) => {
    let timeout
    return (...args) => {
        const later = () => {
            timeout = null
            if (!immediate) f(...args)
        }
        const callNow = immediate && !timeout
        if (timeout) clearTimeout(timeout)
        timeout = setTimeout(later, wait)
        if (callNow) f(...args)
    }
}

const lerp = (min, max, x) => x * (max - min) + min
const easeOutQuad = x => 1 - (1 - x) * (1 - x)
const animate = (a, b, duration, ease, render) => new Promise(resolve => {
    let start
    const step = now => {
        if (document.hidden) {
            render(lerp(a, b, 1))
            return resolve()
        }
        start ??= now
        const fraction = Math.min(1, (now - start) / duration)
        render(lerp(a, b, ease(fraction)))
        if (fraction < 1) requestAnimationFrame(step)
        else resolve()
    }
    if (document.hidden) {
        render(lerp(a, b, 1))
        return resolve()
    }
    requestAnimationFrame(step)
})

// collapsed range doesn't return client rects sometimes (or always?)
// try make get a non-collapsed range or element
const uncollapse = range => {
    if (!range?.collapsed) return range
    const { endOffset, endContainer } = range
    if (endContainer.nodeType === 1) {
        const node = endContainer.childNodes[endOffset]
        if (node?.nodeType === 1) return node
        return endContainer
    }
    if (endOffset + 1 < endContainer.length) range.setEnd(endContainer, endOffset + 1)
    else if (endOffset > 1) range.setStart(endContainer, endOffset - 1)
    else return endContainer.parentNode
    return range
}

const makeRange = (doc, node, start, end = start) => {
    const range = doc.createRange()
    range.setStart(node, start)
    range.setEnd(node, end)
    return range
}

// use binary search to find an offset value in a text node
const bisectNode = (doc, node, cb, start = 0, end = node.nodeValue.length) => {
    if (end - start === 1) {
        const result = cb(makeRange(doc, node, start), makeRange(doc, node, end))
        return result < 0 ? start : end
    }
    const mid = Math.floor(start + (end - start) / 2)
    const result = cb(makeRange(doc, node, start, mid), makeRange(doc, node, mid, end))
    return result < 0 ? bisectNode(doc, node, cb, start, mid)
        : result > 0 ? bisectNode(doc, node, cb, mid, end) : mid
}

const { SHOW_ELEMENT, SHOW_TEXT, SHOW_CDATA_SECTION,
    FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = NodeFilter

const filter = SHOW_ELEMENT | SHOW_TEXT | SHOW_CDATA_SECTION

// needed cause there seems to be a bug in `getBoundingClientRect()` in Firefox
// where it fails to include rects that have zero width and non-zero height
// (CSSOM spec says "rectangles [...] of which the height or width is not zero")
// which makes the visible range include an extra space at column boundaries
const getBoundingClientRect = target => {
    let top = Infinity, right = -Infinity, left = Infinity, bottom = -Infinity
    for (const rect of target.getClientRects()) {
        left = Math.min(left, rect.left)
        top = Math.min(top, rect.top)
        right = Math.max(right, rect.right)
        bottom = Math.max(bottom, rect.bottom)
    }
    return new DOMRect(left, top, right - left, bottom - top)
}

// Portico: pages may sit edge to edge (a zero column gap), where a full line of
// the previous page ends exactly at `start` and the page's own lines begin
// there. Touching an edge is therefore not being in view, and beginning at one
// is. The pixel of tolerance absorbs fractional column widths.
const EDGE = 1
// justified text can measure a sliver wider than its page, which is not another page
const pagesHolding = (content, page) => Math.ceil(Math.max(0, content - EDGE) / page)

// Portico: in scrolling mode, how far a pull past a chapter's end or start goes
// before it opens the next or previous chapter, and the pause that separates
// one wheel movement (with its momentum) from the next.
const CROSSING_PULL = 64
const WHEEL_PAUSE_MS = 200

const getVisibleRange = (doc, start, end, mapRect) => {
    // first get all visible nodes
    const acceptNode = node => {
        const name = node.localName?.toLowerCase()
        // ignore all scripts, styles, and their children
        if (name === 'script' || name === 'style') return FILTER_REJECT
        if (node.nodeType === 1) {
            const { left, right } = mapRect(node.getBoundingClientRect())
            // no need to check child nodes if it's completely out of view
            if (right <= start + EDGE || left >= end - EDGE) return FILTER_REJECT
            // elements must be completely in view to be considered visible
            // because you can't specify offsets for elements
            if (left >= start - EDGE && right <= end + EDGE) return FILTER_ACCEPT
            // TODO: it should probably allow elements that do not contain text
            // because they can exceed the whole viewport in both directions
            // especially in scrolled mode
        } else {
            // ignore empty text nodes
            if (!node.nodeValue?.trim()) return FILTER_SKIP
            // create range to get rect
            const range = doc.createRange()
            range.selectNodeContents(node)
            const { left, right } = mapRect(range.getBoundingClientRect())
            // it's visible if any part of it is in view
            if (right > start + EDGE && left < end - EDGE) return FILTER_ACCEPT
        }
        return FILTER_SKIP
    }
    const walker = doc.createTreeWalker(doc.body, filter, { acceptNode })
    const nodes = []
    for (let node = walker.nextNode(); node; node = walker.nextNode())
        nodes.push(node)

    // we're only interested in the first and last visible nodes
    const from = nodes[0] ?? doc.body
    const to = nodes[nodes.length - 1] ?? from

    // find the offset at which visibility changes
    const startOffset = from.nodeType === 1 ? 0
        : bisectNode(doc, from, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            // the first half already begins in view: the place is its start or before
            if (p.left >= start - EDGE) return -1
            if (p.right <= start + EDGE && q.left >= start - EDGE) return 0
            return q.left >= start - EDGE ? -1 : 1
        })
    const endOffset = to.nodeType === 1 ? 0
        : bisectNode(doc, to, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right <= end + EDGE && q.left >= end - EDGE) return 0
            return q.left >= end - EDGE ? -1 : 1
        })

    const range = doc.createRange()
    range.setStart(from, startOffset)
    range.setEnd(to, endOffset)
    return range
}

const selectionIsBackward = sel => {
    const range = document.createRange()
    range.setStart(sel.anchorNode, sel.anchorOffset)
    range.setEnd(sel.focusNode, sel.focusOffset)
    return range.collapsed
}

const setSelectionTo = (target, collapse) => {
    let range
    if (target.startContainer) range = target.cloneRange()
    else if (target.nodeType) {
        range = document.createRange()
        range.selectNode(target)
    }
    if (range) {
        const sel = range.startContainer.ownerDocument.defaultView.getSelection()
        if (sel) {
            sel.removeAllRanges()
            if (collapse === -1) range.collapse(true)
            else if (collapse === 1) range.collapse()
            sel.addRange(range)
        }
    }
}

const getDirection = doc => {
    const { defaultView } = doc
    const { writingMode, direction } = defaultView.getComputedStyle(doc.body)
    const vertical = writingMode === 'vertical-rl'
        || writingMode === 'vertical-lr'
    const rtl = doc.body.dir === 'rtl'
        || direction === 'rtl'
        || doc.documentElement.dir === 'rtl'
    return { vertical, rtl }
}

const getBackground = doc => {
    const bodyStyle = doc.defaultView.getComputedStyle(doc.body)
    return bodyStyle.backgroundColor === 'rgba(0, 0, 0, 0)'
        && bodyStyle.backgroundImage === 'none'
        ? doc.defaultView.getComputedStyle(doc.documentElement).background
        : bodyStyle.background
}

const makeMarginals = (length, part) => Array.from({ length }, () => {
    const div = document.createElement('div')
    const child = document.createElement('div')
    div.append(child)
    child.setAttribute('part', part)
    return div
})

const setStylesImportant = (el, styles) => {
    const { style } = el
    for (const [k, v] of Object.entries(styles)) style.setProperty(k, v, 'important')
}

class View {
    #destroyed = false
    #cancelLoad
    #observer = new ResizeObserver(() => this.expand())
    #element = document.createElement('div')
    #iframe = document.createElement('iframe')
    #contentRange = document.createRange()
    #overlayer
    #vertical = false
    #rtl = false
    #column = true
    #size
    #layout = {}
    constructor({ container, onExpand }) {
        this.container = container
        this.onExpand = onExpand
        this.#iframe.setAttribute('part', 'filter')
        this.#element.append(this.#iframe)
        Object.assign(this.#element.style, {
            boxSizing: 'content-box',
            position: 'relative',
            overflow: 'hidden',
            flex: '0 0 auto',
            width: '100%', height: '100%',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
        })
        Object.assign(this.#iframe.style, {
            overflow: 'hidden',
            border: '0',
            display: 'none',
            width: '100%', height: '100%',
        })
        // `allow-scripts` is needed for events because of WebKit bug
        // https://bugs.webkit.org/show_bug.cgi?id=218086
        this.#iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
        this.#iframe.setAttribute('scrolling', 'no')
    }
    get element() {
        return this.#element
    }
    get document() {
        return this.#iframe.contentDocument
    }
    async load(src, afterLoad, beforeRender) {
        if (typeof src !== 'string') throw new Error(`${src} is not string`)
        if (this.#destroyed) throw new DOMException('Closed', 'AbortError')
        return new Promise((resolve, reject) => {
            const loaded = () => {
              try {
                if (this.#destroyed) throw new DOMException('Closed', 'AbortError')
                const doc = this.document
                afterLoad?.(doc)

                // it needs to be visible for Firefox to get computed style
                this.#iframe.style.display = 'block'
                const { vertical, rtl } = getDirection(doc)
                const background = getBackground(doc)
                this.#iframe.style.display = 'none'

                this.#vertical = vertical
                this.#rtl = rtl

                this.#contentRange.selectNodeContents(doc.body)
                const layout = beforeRender?.({ vertical, rtl, background })
                this.#iframe.style.display = 'block'
                this.render(layout)
                this.#observer.observe(doc.body)

                // the resize observer above doesn't work in Firefox
                // (see https://bugzilla.mozilla.org/show_bug.cgi?id=1832939)
                // until the bug is fixed we can at least account for font load
                doc.fonts.ready.then(() => { if (!this.#destroyed) this.expand() })

                resolve()
              } catch (error) { reject(error) }
              finally { this.#cancelLoad = undefined }
            }
            this.#cancelLoad = () => {
                this.#iframe.removeEventListener('load', loaded)
                reject(new DOMException('Closed', 'AbortError'))
            }
            this.#iframe.addEventListener('load', loaded, { once: true })
            this.#iframe.src = src
        })
    }
    render(layout) {
        if (this.#destroyed) return
        if (!layout) return
        this.#column = layout.flow !== 'scrolled'
        this.#layout = layout
        if (this.#column) this.columnize(layout)
        else this.scrolled(layout)
    }
    scrolled({ gap, columnWidth }) {
        const vertical = this.#vertical
        const doc = this.document
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'padding': vertical ? `${gap}px 0` : `0 ${gap}px`,
            'column-width': 'auto',
            'height': 'auto',
            'width': 'auto',
        })
        setStylesImportant(doc.body, {
            [vertical ? 'max-height' : 'max-width']: `${columnWidth}px`,
            'margin': 'auto',
        })
        this.setImageSize()
        this.expand()
    }
    columnize({ width, height, gap, columnWidth }) {
        const vertical = this.#vertical
        this.#size = vertical ? height : width

        const doc = this.document
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'column-width': `${Math.trunc(columnWidth)}px`,
            'column-gap': `${gap}px`,
            'column-fill': 'auto',
            ...(vertical
                ? { 'width': `${width}px` }
                : { 'height': `${height}px` }),
            'padding': vertical ? `${gap / 2}px 0` : `0 ${gap / 2}px`,
            'overflow': 'hidden',
            // force wrap long words
            'overflow-wrap': 'break-word',
            // reset some potentially problematic props
            'position': 'static', 'border': '0', 'margin': '0',
            'max-height': 'none', 'max-width': 'none',
            'min-height': 'none', 'min-width': 'none',
            // fix glyph clipping in WebKit
            '-webkit-line-box-contain': 'block glyphs replaced',
        })
        setStylesImportant(doc.body, {
            'max-height': 'none',
            'max-width': 'none',
            'margin': '0',
        })
        this.setImageSize()
        this.expand()
    }
    setImageSize() {
        const { width, height, margin } = this.#layout
        const vertical = this.#vertical
        const doc = this.document
        for (const el of doc.body.querySelectorAll('img, svg, video')) {
            // preserve max size if they are already set
            const { maxHeight, maxWidth } = doc.defaultView.getComputedStyle(el)
            setStylesImportant(el, {
                'max-height': vertical
                    ? (maxHeight !== 'none' && maxHeight !== '0px' ? maxHeight : '100%')
                    : `${height - margin * 2}px`,
                'max-width': vertical
                    ? `${width - margin * 2}px`
                    : (maxWidth !== 'none' && maxWidth !== '0px' ? maxWidth : '100%'),
                'object-fit': 'contain',
                'page-break-inside': 'avoid',
                'break-inside': 'avoid',
                'box-sizing': 'border-box',
            })
        }
    }
    expand() {
        if (this.#destroyed) return
        const { documentElement } = this.document
        if (this.#column) {
            const side = this.#vertical ? 'height' : 'width'
            const otherSide = this.#vertical ? 'width' : 'height'
            const contentRect = this.#contentRange.getBoundingClientRect()
            const rootRect = documentElement.getBoundingClientRect()
            // offset caused by column break at the start of the page
            // which seem to be supported only by WebKit and only for horizontal writing
            const contentStart = this.#vertical ? 0
                : this.#rtl ? rootRect.right - contentRect.right : contentRect.left - rootRect.left
            const contentSize = contentStart + contentRect[side]
            const pageCount = pagesHolding(contentSize, this.#size)
            const expandedSize = pageCount * this.#size
            this.#element.style.padding = '0'
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize + this.#size * 2}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            documentElement.style[side] = `${this.#size}px`
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = '0'
                this.#overlayer.element.style.left = this.#vertical ? '0' : `${this.#size}px`
                this.#overlayer.element.style.top = this.#vertical ? `${this.#size}px` : '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.redraw()
            }
        } else {
            const side = this.#vertical ? 'width' : 'height'
            const otherSide = this.#vertical ? 'height' : 'width'
            const contentSize = documentElement.getBoundingClientRect()[side]
            const expandedSize = contentSize
            const { margin } = this.#layout
            const padding = this.#vertical ? `0 ${margin}px` : `${margin}px 0`
            this.#element.style.padding = padding
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = padding
                this.#overlayer.element.style.left = '0'
                this.#overlayer.element.style.top = '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.redraw()
            }
        }
        this.onExpand()
    }
    set overlayer(overlayer) {
        this.#overlayer = overlayer
        this.#element.append(overlayer.element)
    }
    get overlayer() {
        return this.#overlayer
    }
    destroy() {
        if (this.#destroyed) return
        this.#destroyed = true
        this.#observer.disconnect()
        this.#cancelLoad?.()
        this.#cancelLoad = undefined
        this.#iframe.removeAttribute('src')
        this.#element.remove()
    }
}

// NOTE: everything here assumes the so-called "negative scroll type" for RTL
export class Paginator extends HTMLElement {
    #destroyed = false
    #transformTarget
    #transformDataListener
    static observedAttributes = [
        'flow', 'gap', 'margin',
        'max-inline-size', 'max-block-size', 'max-column-count',
    ]
    #root = this.attachShadow({ mode: 'closed' })
    #observer = new ResizeObserver(() => this.render())
    #top
    #background
    #container
    #header
    #footer
    #view
    #vertical = false
    #rtl = false
    #margin = 0
    #index = -1
    #anchor = 0 // anchor view to a fraction (0-1), Range, or Element
    #anchoredOffset // where anchoring last left the scroll position
    #locked = false // while true, prevent any further navigation
    #styles
    #styleMap = new WeakMap()
    #mediaQuery = matchMedia('(prefers-color-scheme: dark)')
    #mediaQueryListener
    #scrollBounds
    #touchState
    #touchScrolled
    #pull // a touch in scrolling mode that began at a chapter's end or start
    #scrollHold
    #wheel // the wheel movement in progress, and the end or start it began at
    #lastVisibleRange
    #pageMotion
    #commandTurn
    #reductionHandoff
    #gestureDisplacement = 0
    #pageMotionSerial = 0
    #navigationSerial = 0
    #gestureTranslation = 0
    #gestureVelocity = 0
    constructor() {
        super()
        const style = rendererStyle(this.ownerDocument, this.ownerDocument)
        style.textContent = `
        :host {
            display: block;
            container-type: size;
        }
        :host, #top {
            box-sizing: border-box;
            position: relative;
            overflow: hidden;
            width: 100%;
            height: 100%;
        }
        #top {
            --_gap: 7%;
            --_margin: 48px;
            --_max-inline-size: 720px;
            --_max-block-size: 1440px;
            --_max-column-count: 2;
            --_max-column-count-portrait: 1;
            --_max-column-count-spread: var(--_max-column-count);
            --_half-gap: calc(var(--_gap) / 2);
            --_max-width: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            --_max-height: var(--_max-block-size);
            display: grid;
            grid-template-columns:
                minmax(var(--_half-gap), 1fr)
                var(--_half-gap)
                minmax(0, calc(var(--_max-width) - var(--_gap)))
                var(--_half-gap)
                minmax(var(--_half-gap), 1fr);
            grid-template-rows:
                minmax(var(--_margin), 1fr)
                minmax(0, var(--_max-height))
                minmax(var(--_margin), 1fr);
            &.vertical {
                --_max-column-count-spread: var(--_max-column-count-portrait);
                --_max-width: var(--_max-block-size);
                --_max-height: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            }
            @container (orientation: portrait) {
                & {
                    --_max-column-count-spread: var(--_max-column-count-portrait);
                }
                &.vertical {
                    --_max-column-count-spread: var(--_max-column-count);
                }
            }
        }
        #background {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
        }
        #container {
            grid-column: 2 / 5;
            grid-row: 2;
            overflow: hidden;
        }
        :host([flow="scrolled"]) #container {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
            overflow: auto;
            scrollbar-gutter: stable;
        }
        #header {
            grid-column: 3 / 4;
            grid-row: 1;
        }
        #footer {
            grid-column: 3 / 4;
            grid-row: 3;
            align-self: end;
        }
        #header, #footer {
            display: grid;
            height: var(--_margin);
        }
        :is(#header, #footer) > * {
            display: flex;
            align-items: center;
            min-width: 0;
        }
        :is(#header, #footer) > * > * {
            width: 100%;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
            text-align: center;
            font-size: .75em;
            opacity: .6;
        }
        `
        this.#root.innerHTML = `<div id="top">
            <div id="background" part="filter"></div>
            <div id="header"></div>
            <div id="container"></div>
            <div id="footer"></div>
        </div>
        `

        this.#root.prepend(style)

        this.#top = this.#root.getElementById('top')
        this.#background = this.#root.getElementById('background')
        this.#container = this.#root.getElementById('container')
        this.#header = this.#root.getElementById('header')
        this.#footer = this.#root.getElementById('footer')

        this.#observer.observe(this.#container)
        this.#container.addEventListener('scroll', () => this.dispatchEvent(new Event('scroll')))
        this.#container.addEventListener('scroll', debounce(() => {
            if (this.scrolled) {
                // Portico: a scroll event that leaves the page where anchoring put
                // it is the renderer's own; any other is the reader moving.
                if (Math.abs(this.#container[this.scrollProp] - this.#anchoredOffset) < EDGE) return
                this.#anchoredOffset = undefined
                this.#afterScroll('scroll')
            }
        }, 250))

        const opts = { passive: false }
        this.addEventListener('touchstart', this.#onTouchStart.bind(this), opts)
        this.addEventListener('touchmove', this.#onTouchMove.bind(this), opts)
        this.addEventListener('touchend', this.#onTouchEnd.bind(this))
        this.addEventListener('touchcancel', () => {this.#pull = undefined;this.#touchState = undefined;this.#cancelPageMotion()})
        this.addEventListener('wheel', this.#onWheel.bind(this), { passive: true })
        this.addEventListener('load', ({ detail: { doc } }) => {
            const current = () => !this.#destroyed && this.#view?.document === doc
            doc.addEventListener('touchstart', event => {if (current()) this.#onTouchStart(event)}, opts)
            doc.addEventListener('touchmove', event => {if (current()) this.#onTouchMove(event)}, opts)
            doc.addEventListener('touchend', event => {if (current()) this.#onTouchEnd(event)})
            doc.addEventListener('touchcancel', () => {if (current()) {this.#pull = undefined;this.#touchState = undefined;this.#cancelPageMotion()}})
            doc.addEventListener('wheel', event => {if (current()) this.#onWheel(event)}, { passive: true })
        })

        this.addEventListener('relocate', ({ detail }) => {
            if (detail.reason === 'selection') setSelectionTo(this.#anchor, 0)
            else if (detail.reason === 'navigation') {
                if (this.#anchor === 1) setSelectionTo(detail.range, 1)
                else if (typeof this.#anchor === 'number')
                    setSelectionTo(detail.range, -1)
                else setSelectionTo(this.#anchor, -1)
            }
        })
        const checkPointerSelection = debounce((range, sel) => {
            if (!sel.rangeCount) return
            const selRange = sel.getRangeAt(0)
            const backward = selectionIsBackward(sel)
            if (backward && selRange.compareBoundaryPoints(Range.START_TO_START, range) < 0)
                this.prev()
            else if (!backward && selRange.compareBoundaryPoints(Range.END_TO_END, range) > 0)
                this.next()
        }, 700)
        this.addEventListener('load', ({ detail: { doc } }) => {
            let isPointerSelecting = false
            doc.addEventListener('pointerdown', () => isPointerSelecting = true)
            doc.addEventListener('pointerup', () => isPointerSelecting = false)
            let isKeyboardSelecting = false
            doc.addEventListener('keydown', () => isKeyboardSelecting = true)
            doc.addEventListener('keyup', () => isKeyboardSelecting = false)
            doc.addEventListener('selectionchange', () => {
                if (this.scrolled) return
                const range = this.#lastVisibleRange
                if (!range) return
                const sel = doc.getSelection()
                if (!sel.rangeCount) return
                if (isPointerSelecting && sel.type === 'Range')
                    checkPointerSelection(range, sel)
                else if (isKeyboardSelecting) {
                    const selRange = sel.getRangeAt(0).cloneRange()
                    const backward = selectionIsBackward(sel)
                    if (!backward) selRange.collapse()
                    this.#scrollToAnchor(selRange)
                }
            })
            doc.addEventListener('focusin', e => this.scrolled ? null :
                // NOTE: `requestAnimationFrame` is needed in WebKit
                requestAnimationFrame(() => this.#scrollToAnchor(e.target)))
        })

        this.#mediaQueryListener = () => {
            if (!this.#view) return
            this.#background.style.background = getBackground(this.#view.document)
        }
        this.#mediaQuery.addEventListener('change', this.#mediaQueryListener)
    }
    attributeChangedCallback(name, _, value) {
        switch (name) {
            case 'flow':
                this.render()
                break
            case 'gap':
            case 'margin':
            case 'max-block-size':
            case 'max-column-count':
                this.#top.style.setProperty('--_' + name, value)
                break
            case 'max-inline-size':
                // needs explicit `render()` as it doesn't necessarily resize
                this.#top.style.setProperty('--_' + name, value)
                this.render()
                break
        }
    }
    open(book) {
        this.bookDir = book.dir
        this.sections = book.sections
        this.#transformTarget = book.transformTarget
        this.#transformDataListener = ({ detail }) => {
            if (detail.type !== 'text/css') return
            const w = innerWidth
            const h = innerHeight
            detail.data = Promise.resolve(detail.data).then(data => unprefixEpubCss(data)
                // unprefix as most of the props are (only) supported unprefixed
                // replace vw and vh as they cause problems with layout
                .replace(/(\d*\.?\d+)vw/gi, (_, d) => parseFloat(d) * w / 100 + 'px')
                .replace(/(\d*\.?\d+)vh/gi, (_, d) => parseFloat(d) * h / 100 + 'px')
                // `page-break-*` unsupported in columns; replace with `column-break-*`
                .replace(/page-break-(after|before|inside)\s*:/gi, (_, x) =>
                    `-webkit-column-break-${x}:`)
                .replace(/break-(after|before|inside)\s*:\s*(avoid-)?page/gi, (_, x, y) =>
                    `break-${x}: ${y ?? ''}column`))
        }
        this.#transformTarget?.addEventListener('data', this.#transformDataListener)
    }
    #createView(command) {
        this.#cancelPageMotion()
        if (this.#view) {
            this.#view.destroy()
            this.#view.element.remove()
        }
        const view = new View({
            container: this,
            onExpand: () => {
                if (this.#destroyed || this.#view !== view || command && !command.completed && !this.#commandCurrent(command)) return
                return this.#scrollToAnchor(this.#anchor)
            },
        })
        this.#view = view
        this.#container.append(view.element)
        return view
    }
    #beforeRender({ vertical, rtl, background }) {
        this.#cancelPageMotion()
        this.#vertical = vertical
        this.#rtl = rtl
        this.#top.classList.toggle('vertical', vertical)

        // set background to `doc` background
        // this is needed because the iframe does not fill the whole element
        this.#background.style.background = background

        const { width, height } = this.#container.getBoundingClientRect()
        const size = vertical ? height : width

        const style = getComputedStyle(this.#top)
        const maxInlineSize = parseFloat(style.getPropertyValue('--_max-inline-size'))
        const maxColumnCount = parseInt(style.getPropertyValue('--_max-column-count-spread'))
        const margin = parseFloat(style.getPropertyValue('--_margin'))
        this.#margin = margin

        const g = parseFloat(style.getPropertyValue('--_gap')) / 100
        // The gap will be a percentage of the #container, not the whole view.
        // This means the outer padding will be bigger than the column gap. Let
        // `a` be the gap percentage. The actual percentage for the column gap
        // will be (1 - a) * a. Let us call this `b`.
        //
        // To make them the same, we start by shrinking the outer padding
        // setting to `b`, but keep the column gap setting the same at `a`. Then
        // the actual size for the column gap will be (1 - b) * a. Repeating the
        // process again and again, we get the sequence
        //     x₁ = (1 - b) * a
        //     x₂ = (1 - x₁) * a
        //     ...
        // which converges to x = (1 - x) * a. Solving for x, x = a / (1 + a).
        // So to make the spacing even, we must shrink the outer padding with
        //     f(x) = x / (1 + x).
        // But we want to keep the outer padding, and make the inner gap bigger.
        // So we apply the inverse, f⁻¹ = -x / (x - 1) to the column gap.
        const gap = -g / (g - 1) * size

        const flow = this.getAttribute('flow')
        if (flow === 'scrolled') {
            // FIXME: vertical-rl only, not -lr
            this.setAttribute('dir', vertical ? 'rtl' : 'ltr')
            this.#top.style.padding = '0'
            const columnWidth = maxInlineSize

            this.heads = null
            this.feet = null
            this.#header.replaceChildren()
            this.#footer.replaceChildren()

            return { flow, margin, gap, columnWidth }
        }

        const divisor = Math.min(maxColumnCount, Math.ceil(size / maxInlineSize))
        const columnWidth = (size / divisor) - gap
        this.setAttribute('dir', rtl ? 'rtl' : 'ltr')

        const marginalDivisor = vertical
            ? Math.min(2, Math.ceil(width / maxInlineSize))
            : divisor
        const marginalStyle = {
            gridTemplateColumns: `repeat(${marginalDivisor}, 1fr)`,
            gap: `${gap}px`,
            direction: this.bookDir === 'rtl' ? 'rtl' : 'ltr',
        }
        Object.assign(this.#header.style, marginalStyle)
        Object.assign(this.#footer.style, marginalStyle)
        const heads = makeMarginals(marginalDivisor, 'head')
        const feet = makeMarginals(marginalDivisor, 'foot')
        this.heads = heads.map(el => el.children[0])
        this.feet = feet.map(el => el.children[0])
        this.#header.replaceChildren(...heads)
        this.#footer.replaceChildren(...feet)

        return { height, width, margin, gap, columnWidth }
    }
    render() {
        if (this.#destroyed) return
        if (!this.#view) return
        this.#view.render(this.#beforeRender({
            vertical: this.#vertical,
            rtl: this.#rtl,
        }))
        this.#scrollToAnchor(this.#anchor)
    }
    get scrolled() {
        return this.getAttribute('flow') === 'scrolled'
    }
    get scrollProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'scrollLeft' : 'scrollTop')
            : scrolled ? 'scrollTop' : 'scrollLeft'
    }
    get sideProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'width' : 'height')
            : scrolled ? 'height' : 'width'
    }
    get size() {
        return this.#container.getBoundingClientRect()[this.sideProp]
    }
    get viewSize() {
        return this.#view.element.getBoundingClientRect()[this.sideProp]
    }
    get start() {
        return Math.abs(this.#container[this.scrollProp])
    }
    get end() {
        return this.start + this.size
    }
    get page() {
        return Math.floor(((this.start + this.end) / 2) / this.size)
    }
    get pages() {
        return Math.round(this.viewSize / this.size)
    }
    scrollBy(dx, dy) {
        const delta = this.#vertical ? dy : dx
        const element = this.#container
        const { scrollProp } = this
        const [offset, a, b] = this.#scrollBounds
        const rtl = this.#rtl
        const min = rtl ? offset - b : offset - a
        const max = rtl ? offset + a : offset + b
        element[scrollProp] = Math.max(min, Math.min(max,
            element[scrollProp] + delta))
    }
    snap(vx, vy) {
        const velocity = this.#vertical ? vy : vx
        const [offset, a, b] = this.#scrollBounds
        const { start, end, pages, size } = this
        const min = Math.abs(offset) - a
        const max = Math.abs(offset) + b
        const d = velocity * (this.#rtl ? -size : size)
        const page = Math.floor(
            Math.max(min, Math.min(max, (start + end) / 2
                + (isNaN(d) ? 0 : d))) / size)

        this.#scrollToPage(page, 'snap').then(() => {
            const dir = page <= 0 ? -1 : page >= pages - 1 ? 1 : null
            if (dir) return this.#goTo({
                index: this.#adjacentIndex(dir),
                anchor: dir < 0 ? () => 1 : () => 0,
            })
        })
    }
    #cancelPageMotion() {
        const original = this.#pageMotion, handoff = this.#reductionHandoff
        this.#pageMotion = undefined;this.#reductionHandoff = undefined
        this.#pageMotionSerial++
        this.#touchState = undefined
        if (original) this.#locked = false
        original?.cancel();handoff?.motion.cancel()
        this.#gestureDisplacement = 0
        this.#gestureTranslation = 0
        this.#gestureVelocity = 0
        if (this.#view?.element) {
            this.#view.element.style.transform = ''
            this.#view.element.style.opacity = ''
        }
    }
    // Portico: however a turn or a swipe ended (landed, refused, withdrawn, or
    // with a chapter that would not load), the reader is left on a whole page of
    // text: never between two, never on the empty page at either end. A turn or
    // drag still in progress owns the view and is left alone.
    #restOnPage() {
        const view = this.#view?.element
        if (!view || this.#destroyed || this.#locked || this.#pageMotion || this.#reductionHandoff || this.#touchState?.dragging
            || this.scrolled || !this.hasAttribute('portico-motion')) return
        this.#gestureTranslation = this.#gestureDisplacement = this.#gestureVelocity = 0
        view.style.transform = '';view.style.opacity = ''
        const { pages, size } = this
        if (!(size > 0) || !(pages > 2)) return
        const page = Math.max(1, Math.min(pages - 2, this.page))
        const offset = size * (this.#rtl ? -page : page)
        if (Math.abs(this.#container[this.scrollProp] - offset) >= EDGE) void this.#scrollTo(offset, 'page')
    }
    #commandCurrent(held) {
        return !this.#destroyed && held?.live && !held.signal?.aborted
            && this.#commandTurn === held && this.#navigationSerial === held.navigation
    }
    setReducedMotion(reduced) {
        this.toggleAttribute('reduced-motion', reduced)
        const state = this.#touchState, view = this.#view?.element
        if (!reduced || !this.#gestureCurrent(state) || !state.dragging || !this.#gestureTranslation || this.#reductionHandoff) return
        const held = {state, view, motion: undefined}
        const current = () => !this.#destroyed && this.#reductionHandoff === held
            && this.#gestureCurrent(state) && this.#view?.element === view
        const motion = createPageTurnAnimation({from: this.#gestureTranslation, to: 0,
            offset: this.#container[this.scrollProp], ports: {
                frame: callback => requestAnimationFrame(callback), cancelFrame: id => cancelAnimationFrame(id), current,
                reduced: () => true,
                paint: ({translation, opacity}) => {
                    if (!current()) return
                    this.#gestureTranslation = translation
                    view.style.transform = this.#vertical ? `translate3d(0, ${translation}px, 0)` : `translate3d(${translation}px, 0, 0)`
                    view.style.opacity = String(opacity)
                },
                commit: () => {},
            }})
        held.motion = motion;this.#reductionHandoff = held;motion.start()
        void motion.finished.then(accepted => {
            if (!accepted || !current()) return
            this.#reductionHandoff = undefined;this.#gestureTranslation = 0
            view.style.transform = '';view.style.opacity = ''
            if (state.release) this.#finishPorticoGesture(state.release)
        })
    }
    #gestureCurrent(state) {
        return !this.#destroyed && state && this.#touchState === state
            && this.#view?.element === state.view
    }
    #finishPorticoGesture(event) {
        const state = this.#touchState
        if (this.#gestureCurrent(state) && state.dragging) {
            // The finger can lift well past the last move reported, and that distance is part of the swipe.
            const touch = Array.from(event.changedTouches).find(value => value.identifier === state.identifier)
            if (touch && (touch.screenX !== state.x || touch.screenY !== state.y)) this.#trackDrag(state, touch, event.timeStamp)
        }
        this.#touchScrolled = false
        if (!this.#gestureCurrent(state) || !state.dragging) return
        if (this.#reductionHandoff) {state.release = event;return}
        this.#touchState = undefined
        const serial = ++this.#pageMotionSerial, navigation = ++this.#navigationSerial, view = state.view
        if (event.timeStamp - state.t > 80) this.#gestureVelocity = 0
        const originalIndex = this.#index, originalPage = state.page
        const dir = pageGesture(this.size, this.#gestureDisplacement, this.#gestureVelocity, this.#rtl)
        const target = Math.max(0, Math.min(this.pages - 1, originalPage + dir))
        this.#locked = true
        void this.#scrollToPage(target, 'snap', true).then(async accepted => {
            if (accepted === false || this.#destroyed || serial !== this.#pageMotionSerial || this.#view?.element !== view) return
            const crossing = target <= 0 ? -1 : target >= this.pages - 1 ? 1 : 0
            const destination = crossing ? this.#adjacentIndex(crossing) : this.#index
            if (crossing && destination != null) await this.#goTo({index: destination, anchor: crossing < 0 ? () => 1 : () => 0})
            if (this.#destroyed || navigation !== this.#navigationSerial || this.#index !== destination) return
            if (originalIndex !== this.#index || originalPage !== this.page)
                this.dispatchEvent(new Event('portico-turn'))
        }).catch(() => {}).finally(() => {
            if (navigation === this.#navigationSerial) this.#locked = false
            this.#restOnPage()
        })
    }
    // Portico: a chapter is one document, so scrolling stops at its end. A
    // movement that begins there and keeps going the same way carries on into
    // the neighbouring chapter. One that only arrives there, momentum included,
    // rests at the end, so the last lines are never skipped.
    #boundary() {
        return { next: this.viewSize - this.end <= 2 && this.#adjacentIndex(1) != null,
            prev: this.#container[this.scrollProp] * (this.#vertical ? -1 : 1) <= 0 && this.#adjacentIndex(-1) != null }
    }
    #crossFrom(boundary, distance) {
        const dir = distance >= CROSSING_PULL && boundary.next ? 1 : distance <= -CROSSING_PULL && boundary.prev ? -1 : 0
        if (!dir || this.#locked) return false
        const index = this.#index
        void this.#turnPage(dir, undefined, undefined, true).then(() => {
            if (!this.#destroyed && this.#index !== index) this.dispatchEvent(new Event('portico-turn'))
        }).catch(() => {})
        return true
    }
    #crossable(e) {
        const selection = e.target?.ownerDocument?.defaultView?.getSelection?.()
        return this.scrolled && this.hasAttribute('portico-motion') && !!this.#view && !this.#locked && !this.#destroyed
            && !((globalThis.visualViewport?.scale ?? 1) > 1) && !(selection && !selection.isCollapsed)
    }
    #onWheel(e) {
        if (this.#wheel?.spent && e.timeStamp - this.#wheel.at <= WHEEL_PAUSE_MS) {
            this.#wheel.at = e.timeStamp;this.#holdScroll();return
        }
        if (!this.#crossable(e) || e.ctrlKey) {this.#wheel = undefined;return}
        const delta = (this.#vertical ? -(e.deltaX || -e.deltaY) : e.deltaY) * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.size : 1)
        if (!this.#wheel || e.timeStamp - this.#wheel.at > WHEEL_PAUSE_MS) this.#wheel = { boundary: this.#boundary(), distance: 0, at: 0, spent: false }
        const wheel = this.#wheel
        wheel.at = e.timeStamp;wheel.distance += delta
        wheel.spent = this.#crossFrom(wheel.boundary, wheel.distance)
        if (wheel.spent) this.#holdScroll()
    }
    // The momentum of the wheel movement that opened a chapter would scroll its
    // first lines away, so the chapter stays put until that movement is over.
    #holdScroll() {
        clearTimeout(this.#scrollHold)
        this.#container.style.overflow = 'hidden'
        this.#scrollHold = setTimeout(() => {this.#container.style.overflow = ''}, WHEEL_PAUSE_MS)
    }
    #onPull(e, ended) {
        const pull = this.#pull, touch = pull && Array.from(e.changedTouches).find(value => value.identifier === pull.identifier)
        if (!touch) return
        if (e.touches?.length > 1 || !this.#crossable(e)) {this.#pull = undefined;return}
        if (!ended) return
        this.#pull = undefined
        const x = touch.screenX - pull.x, y = pull.y - touch.screenY
        const distance = this.#vertical ? x : y, cross = this.#vertical ? y : x
        if (Math.abs(distance) > Math.abs(cross) * 1.5) this.#crossFrom(pull.boundary, distance)
    }
    #onTouchStart(e) {
        if (this.hasAttribute('portico-motion') && this.scrolled) {
            const touch = e.changedTouches[0]
            this.#pull = e.touches?.length === 1 && this.#crossable(e)
                ? { identifier: touch.identifier, x: touch.screenX, y: touch.screenY, boundary: this.#boundary() } : undefined
            return
        }
        if (this.hasAttribute('portico-motion')) {
            if (this.#locked || this.#destroyed || !this.#view?.element || !Number.isFinite(this.size) || this.size <= 0 || this.scrolled || e.touches?.length !== 1 ||
                e.target?.closest?.('a[href],button,input,textarea,select,[contenteditable="true"]')) return
            const touch = e.changedTouches[0]
            // Portico: a touch starting at the left edge is iOS's back gesture; the adapter shows the controls for it.
            const box = this.getBoundingClientRect(), frame = e.target?.ownerDocument?.defaultView?.frameElement?.getBoundingClientRect?.()
            if (touch.clientX + (frame && e.target?.ownerDocument !== document ? frame.left || 0 : 0) - (box.left || 0) <= 20) return
            this.#touchState = {identifier: touch.identifier, x: touch.screenX, y: touch.screenY,
                startX: touch.screenX, startY: touch.screenY, t: e.timeStamp,
                samples: [{at: e.timeStamp, position: this.#vertical ? touch.screenY : touch.screenX}],
                view: this.#view?.element, page: this.page, dragging: false}
            this.#gestureTranslation = 0;this.#gestureDisplacement = 0;this.#gestureVelocity = 0
            return
        }
        const touch = e.changedTouches[0]
        this.#touchState = {
            x: touch?.screenX, y: touch?.screenY,
            t: e.timeStamp,
            vx: 0, xy: 0,
        }
    }
    // Portico: takes the drag to where the finger is now; false until the touch is a drag along the pages.
    #trackDrag(state, touch, at) {
        sampleDrag(state.samples, at, this.#vertical ? touch.screenY : touch.screenX)
        const totalX = touch.screenX - state.startX, totalY = touch.screenY - state.startY
        const primary = this.#vertical ? totalY : totalX, cross = this.#vertical ? totalX : totalY
        if (!state.dragging && (Math.abs(primary) <= 10 || Math.abs(primary) <= Math.abs(cross) * 1.5)) return false
        state.dragging = true;this.#touchScrolled = true
        this.#gestureVelocity = dragVelocity(state.samples)
        state.x = touch.screenX;state.y = touch.screenY;state.t = at
        const logical = primary * (this.#rtl ? -1 : 1)
        const permitted = logical > 0 ? !this.atStart : !this.atEnd
        if (!permitted) this.#gestureVelocity = 0
        this.#gestureDisplacement = permitted ? Math.max(-this.size, Math.min(this.size, primary)) : 0
        if (this.hasAttribute('reduced-motion') || this.#reductionHandoff) return true
        this.#gestureTranslation = this.#gestureDisplacement
        state.view.style.transform = this.#vertical ? `translate3d(0, ${this.#gestureTranslation}px, 0)` : `translate3d(${this.#gestureTranslation}px, 0, 0)`
        return true
    }
    #onTouchMove(e) {
        if (this.hasAttribute('portico-motion') && this.scrolled) {this.#onPull(e, false);return}
        if (this.hasAttribute('portico-motion')) {
            const state = this.#touchState
            if (!this.#gestureCurrent(state) || this.#locked || this.scrolled) return
            const selection = e.target?.ownerDocument?.defaultView?.getSelection?.()
            if (e.touches?.length !== 1 || (globalThis.visualViewport?.scale ?? 1) > 1 || selection && !selection.isCollapsed) {
                this.#touchState = undefined;this.#cancelPageMotion();return
            }
            const touch = Array.from(e.changedTouches).find(value => value.identifier === state.identifier)
            if (!touch) return
            if (this.#trackDrag(state, touch, e.timeStamp)) e.preventDefault()
            return
        }
        const state = this.#touchState
        if (state.pinched) return
        state.pinched = globalThis.visualViewport.scale > 1
        if (this.scrolled || state.pinched) return
        if (e.touches.length > 1) {
            if (this.#touchScrolled) e.preventDefault()
            return
        }
        e.preventDefault()
        const touch = e.changedTouches[0]
        const x = touch.screenX, y = touch.screenY
        const dx = state.x - x, dy = state.y - y
        const dt = e.timeStamp - state.t
        state.x = x
        state.y = y
        state.t = e.timeStamp
        state.vx = dx / dt
        state.vy = dy / dt
        this.#touchScrolled = true
        this.scrollBy(dx, dy)
    }
    #onTouchEnd(event) {
        if (this.hasAttribute('portico-motion') && this.scrolled) {this.#onPull(event, true);return}
        if (this.hasAttribute('portico-motion')) {this.#finishPorticoGesture(event);return}
        this.#touchScrolled = false
        if (this.scrolled) return

        // XXX: Firefox seems to report scale as 1... sometimes...?
        // at this point I'm basically throwing `requestAnimationFrame` at
        // anything that doesn't work
        requestAnimationFrame(() => {
            if (globalThis.visualViewport.scale === 1)
                this.snap(this.#touchState.vx, this.#touchState.vy)
        })
    }
    // allows one to process rects as if they were LTR and horizontal
    #getRectMapper() {
        if (this.scrolled) {
            const size = this.viewSize
            const margin = this.#margin
            return this.#vertical
                ? ({ left, right }) =>
                    ({ left: size - right - margin, right: size - left - margin })
                : ({ top, bottom }) => ({ left: top + margin, right: bottom + margin })
        }
        const pxSize = this.pages * this.size
        return this.#rtl
            ? ({ left, right }) =>
                ({ left: pxSize - right, right: pxSize - left })
            : this.#vertical
                ? ({ top, bottom }) => ({ left: top, right: bottom })
                : f => f
    }
    async #scrollToRect(rect, reason) {
        if (this.scrolled) {
            const offset = this.#getRectMapper()(rect).left - this.#margin
            return this.#scrollTo(offset, reason)
        }
        const offset = this.#getRectMapper()(rect).left
        return this.#scrollToPage(Math.floor((offset + EDGE) / this.size) + (this.#rtl ? -1 : 1), reason)
    }
    async #scrollTo(offset, reason, smooth) {
        const element = this.#container, command = this.#commandTurn
        if (command && !this.#commandCurrent(command)) return false
        const { scrollProp, size } = this
        if (element[scrollProp] === offset && !this.#gestureTranslation) {
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
            return
        }
        // FIXME: vertical-rl only, not -lr
        if (this.scrolled && this.#vertical) offset = -offset
        if (!this.scrolled && this.hasAttribute('portico-motion') && (reason === 'snap' || smooth)) {
            const view = this.#view?.element
            if (!view || this.#destroyed) return false
            const origin = element[scrollProp], serial = this.#pageMotionSerial
            const previous = this.#pageMotion
            this.#pageMotion = undefined
            previous?.cancel()
            const current = () => !this.#destroyed && this.#view?.element === view
                && serial === this.#pageMotionSerial && this.#pageMotion === turn
                && (!command || this.#commandCurrent(command))
            const turn = createPageTurnAnimation({from: this.#gestureTranslation, to: -(offset - origin), offset,
                velocity: this.#gestureVelocity, spring: reason === 'snap', ports: {
                    frame: callback => requestAnimationFrame(callback), cancelFrame: id => cancelAnimationFrame(id), current,
                    reduced: () => this.hasAttribute('reduced-motion'),
                    paint: ({translation, opacity}) => {
                        if (!current()) return
                        view.style.transform = this.#vertical ? `translate3d(0, ${translation}px, 0)` : `translate3d(${translation}px, 0, 0)`
                        view.style.opacity = String(opacity)
                    },
                    commit: value => {if (current()) element[scrollProp] = value},
                }})
            this.#pageMotion = turn;if (command) command.motion = turn;turn.start()
            const accepted = await turn.finished
            if (!accepted || !current()) return false
            this.#pageMotion = undefined;this.#gestureTranslation = 0;this.#gestureVelocity = 0
            view.style.transform = '';view.style.opacity = ''
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
            return true
        }
        if ((reason === 'snap' || smooth) && this.hasAttribute('animated')) return animate(
            element[scrollProp], offset, 300, easeOutQuad,
            x => element[scrollProp] = x,
        ).then(() => {
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        })
        else {
            element[scrollProp] = offset
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        }
    }
    async #scrollToPage(page, reason, smooth) {
        const offset = this.size * (this.#rtl ? -page : page)
        return this.#scrollTo(offset, reason, smooth)
    }
    async scrollToAnchor(anchor, select) {
        return this.#scrollToAnchor(anchor, select ? 'selection' : 'navigation')
    }
    async #scrollToAnchor(anchor, reason = 'anchor') {
        this.#anchor = anchor
        const rects = uncollapse(anchor)?.getClientRects?.()
        // if anchor is an element or a range
        if (rects) {
            // when the start of the range is immediately after a hyphen in the
            // previous column, there is an extra zero width rect in that column
            const rect = Array.from(rects)
                .find(r => r.width > 0 && r.height > 0) || rects[0]
            if (!rect) return
            await this.#scrollToRect(rect, reason)
            return
        }
        // if anchor is a fraction
        if (this.scrolled) {
            await this.#scrollTo(anchor * this.viewSize, reason)
            return
        }
        const { pages } = this
        if (!pages) return
        const textPages = pages - 2
        const newPage = Math.round(anchor * (textPages - 1))
        await this.#scrollToPage(newPage + 1, reason)
    }
    #getVisibleRange() {
        if (this.scrolled) return getVisibleRange(this.#view.document,
            this.start + this.#margin, this.end - this.#margin, this.#getRectMapper())
        const size = this.#rtl ? -this.size : this.size
        return getVisibleRange(this.#view.document,
            this.start - size, this.end - size, this.#getRectMapper())
    }
    #afterScroll(reason) {
        if (this.#destroyed || !this.#view?.document?.body) return
        const range = this.#getVisibleRange()
        this.#lastVisibleRange = range
        // don't set new anchor if relocation was to scroll to anchor
        if (reason !== 'selection' && reason !== 'navigation' && reason !== 'anchor')
            this.#anchor = range
        else this.#anchoredOffset = this.#container[this.scrollProp]

        const index = this.#index
        const detail = { reason, range, index, atEnd: this.scrolled
            ? this.#adjacentIndex(1) == null && this.viewSize - this.end <= 2
            : this.atEnd }
        if (this.scrolled) detail.fraction = this.start / this.viewSize
        else if (this.pages > 0) {
            const { page, pages } = this
            this.#header.style.visibility = page > 1 ? 'visible' : 'hidden'
            detail.fraction = (page - 1) / (pages - 2)
            detail.size = 1 / (pages - 2)
        }
        this.dispatchEvent(new CustomEvent('relocate', { detail }))
    }
    async #display(promise, command) {
        const current = () => !this.#destroyed && (!command || this.#commandCurrent(command))
        const { index, src, anchor, onLoad, select } = await promise
        if (!current()) return
        // Portico: a section that would not load changes nothing on screen.
        if (index === undefined) return
        this.#index = index
        const hasFocus = this.#view?.document?.hasFocus()
        if (src) {
            const view = this.#createView(command)
            const afterLoad = doc => {
                if (!current()) throw new DOMException('Aborted', 'AbortError')
                if (doc.head) {
                    const $styleBefore = rendererStyle(doc, this.ownerDocument)
                    doc.head.prepend($styleBefore)
                    const $style = rendererStyle(doc, this.ownerDocument)
                    doc.head.append($style)
                    this.#styleMap.set(doc, [$styleBefore, $style])
                }
                onLoad?.({ doc, index })
            }
            const beforeRender = detail => {
                if (!current()) throw new DOMException('Aborted', 'AbortError')
                return this.#beforeRender(detail)
            }
            await view.load(src, afterLoad, beforeRender)
            if (!current()) return
            this.dispatchEvent(new CustomEvent('create-overlayer', {
                detail: {
                    doc: view.document, index,
                    attach: overlayer => view.overlayer = overlayer,
                },
            }))
            this.#view = view
        }
        if (!current()) return
        await this.scrollToAnchor((typeof anchor === 'function'
            ? anchor(this.#view.document) : anchor) ?? 0, select)
        if (current() && hasFocus) this.focusView()
    }
    #canGoToIndex(index) {
        return index >= 0 && index <= this.sections.length - 1
    }
    async #goTo({ index, anchor, select}, command) {
        if (this.#destroyed || command && !this.#commandCurrent(command)) return
        if (index === this.#index) await this.#display({ index, anchor, select }, command)
        else {
            const oldIndex = this.#index
            const onLoad = detail => {
                if (this.#destroyed || command && !this.#commandCurrent(command)) return
                this.sections[oldIndex]?.unload?.()
                if (this.#destroyed || command && !this.#commandCurrent(command)) return
                this.setStyles(this.#styles)
                this.dispatchEvent(new CustomEvent('load', { detail }))
            }
            await this.#display(Promise.resolve(this.sections[index].load())
                .then(src => ({ index, src, anchor, onLoad, select }))
                .catch(e => {
                    if (this.#destroyed) return {}
                    console.warn(e)
                    console.warn(new Error(`Failed to load section ${index}`))
                    return {}
                }), command)
        }
    }
    async goTo(target) {
        if (this.#destroyed) return
        if (this.#locked) return
        // Portico: a page being dragged is let go before the view moves elsewhere.
        if (this.#touchState?.dragging) this.#cancelPageMotion()
        this.#navigationSerial++
        const resolved = await target
        if (this.#destroyed) return
        if (this.#canGoToIndex(resolved.index)) return this.#goTo(resolved)
    }
    #scrollPrev(distance) {
        if (!this.#view) return true
        if (this.scrolled) {
            if (this.start > 0) return this.#scrollTo(
                Math.max(0, this.start - (distance ?? this.size)), null, true)
            return true
        }
        if (this.atStart) return
        const page = this.page - 1
        return this.#scrollToPage(page, 'page', true).then(accepted => accepted !== false && page <= 0)
    }
    #scrollNext(distance) {
        if (!this.#view) return true
        if (this.scrolled) {
            if (this.viewSize - this.end > 2) return this.#scrollTo(
                Math.min(this.viewSize, distance ? this.start + distance : this.end), null, true)
            return true
        }
        if (this.atEnd) return
        const page = this.page + 1
        const pages = this.pages
        return this.#scrollToPage(page, 'page', true).then(accepted => accepted !== false && page >= pages - 1)
    }
    get atStart() {
        return this.#adjacentIndex(-1) == null && this.page <= 1
    }
    get atEnd() {
        return this.#adjacentIndex(1) == null && this.page >= this.pages - 2
    }
    #adjacentIndex(dir) {
        for (let index = this.#index + dir; this.#canGoToIndex(index); index += dir)
            if (this.sections[index]?.linear !== 'no') return index
    }
    async #turnPage(dir, distance, signal, cross = false) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        if (this.#locked || this.#destroyed) return
        // Portico: the turn starts from the page at rest. A finger still dragging
        // would otherwise release into this turn, which refuses it, and leave the
        // page where the finger had it.
        if (this.#touchState?.dragging) this.#cancelPageMotion()
        this.#locked = true
        const serial = ++this.#pageMotionSerial, prev = dir === -1
        const held = {live: true, signal, navigation: ++this.#navigationSerial, view: this.#view?.element, motion: undefined}
        this.#commandTurn = held
        const abort = () => {
            if (this.#commandTurn !== held || !held.live) return
            held.live = false;this.#commandTurn = undefined
            if (this.#pageMotion === held.motion && held.motion) {
                this.#pageMotion = undefined;this.#pageMotionSerial++
                held.motion.cancel()
                if (this.#view?.element === held.view) {
                    held.view.style.transform = '';held.view.style.opacity = ''
                    this.#gestureTranslation = 0;this.#gestureDisplacement = 0;this.#gestureVelocity = 0
                }
            }
            if (this.#navigationSerial === held.navigation) this.#locked = false
            // After the caller: a successor it starts at once owns the view.
            queueMicrotask(() => this.#restOnPage())
        }
        const add = signal?.addEventListener.bind(signal), remove = signal?.removeEventListener.bind(signal)
        add?.('abort', abort, {once: true})
        if (signal?.aborted) abort()
        try {
            if (!this.#commandCurrent(held)) return
            const shouldGo = cross || await (prev ? this.#scrollPrev(distance) : this.#scrollNext(distance))
            if (!this.#commandCurrent(held) || serial !== this.#pageMotionSerial) return
            const index = shouldGo ? this.#adjacentIndex(dir) : undefined
            if (index != null) await this.#goTo({index, anchor: prev ? () => 1 : () => 0}, held)
            if (!this.#commandCurrent(held)) return
            if (!this.hasAttribute('portico-motion') && (shouldGo || !this.hasAttribute('animated'))) await wait(100)
            if (this.#commandCurrent(held)) held.completed = true
        } finally {
            remove?.('abort', abort)
            if (this.#commandTurn === held) {held.live = false;this.#commandTurn = undefined;this.#locked = false}
            this.#restOnPage()
        }
    }
    prev(distance, signal) {
        return this.#turnPage(-1, distance, signal)
    }
    next(distance, signal) {
        return this.#turnPage(1, distance, signal)
    }
    prevSection() {
        return this.goTo({ index: this.#adjacentIndex(-1) })
    }
    nextSection() {
        return this.goTo({ index: this.#adjacentIndex(1) })
    }
    firstSection() {
        const index = this.sections.findIndex(section => section.linear !== 'no')
        return this.goTo({ index })
    }
    lastSection() {
        const index = lastLinearIndex(this.sections)
        return this.goTo({ index })
    }
    getContents() {
        if (this.#view) return [{
            index: this.#index,
            overlayer: this.#view.overlayer,
            doc: this.#view.document,
        }]
        return []
    }
    setStyles(styles) {
        this.#styles = styles
        const $$styles = this.#styleMap.get(this.#view?.document)
        if (!$$styles) return
        const [$beforeStyle, $style] = $$styles
        if (Array.isArray(styles)) {
            const [beforeStyle, style] = styles
            $beforeStyle.textContent = beforeStyle
            $style.textContent = style
        } else $style.textContent = styles

        // NOTE: needs `requestAnimationFrame` in Chromium
        requestAnimationFrame(() =>
            { if (!this.#destroyed && this.#view?.document) this.#background.style.background = getBackground(this.#view.document) })

        // needed because the resize observer doesn't work in Firefox
        this.#view?.document?.fonts?.ready?.then(() => { if (!this.#destroyed) this.#view?.expand() })
    }
    focusView() {
        this.#view.document.defaultView.focus()
    }
    destroy() {
        if (this.#destroyed) return
        this.#destroyed = true
        this.#cancelPageMotion()
        this.#observer.disconnect()
        this.#mediaQuery.removeEventListener('change', this.#mediaQueryListener)
        this.#transformTarget?.removeEventListener('data', this.#transformDataListener)
        this.#view?.destroy()
        this.#view = null
        this.sections?.[this.#index]?.unload?.()
    }
}

customElements.define('foliate-paginator', Paginator)
