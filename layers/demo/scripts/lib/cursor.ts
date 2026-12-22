// A visible pointer for browser-mode recordings. Headless Chromium draws no
// cursor, and a demo where buttons press themselves reads as faked. This
// script, added to every page before its own scripts run, draws an arrow that
// follows Playwright's mouse and a ring where it clicks.
//
// Built with DOM calls and CSSOM properties only: no innerHTML (Trusted Types)
// and no style attribute strings (a strict style-src CSP blocks those, not
// CSSOM). pointer-events: none, so it never takes a click meant for the page.

export function cursorScript(): void {
  const NS = 'http://www.w3.org/2000/svg'
  const install = () => {
    if (document.getElementById('__demo-cursor')) return
    const cursor = document.createElementNS(NS, 'svg')
    cursor.id = '__demo-cursor'
    // What stills.ts hides while it takes a picture.
    cursor.setAttribute('data-demo-overlay', '')
    cursor.setAttribute('width', '28')
    cursor.setAttribute('height', '28')
    cursor.setAttribute('viewBox', '0 0 28 28')
    const arrow = document.createElementNS(NS, 'path')
    arrow.setAttribute('d', 'M3 2 L3 22 L8.5 16.8 L12.2 25 L15.8 23.4 L12.2 15.4 L19.5 15.4 Z')
    arrow.setAttribute('fill', '#111')
    arrow.setAttribute('stroke', '#fff')
    arrow.setAttribute('stroke-width', '1.6')
    arrow.setAttribute('stroke-linejoin', 'round')
    cursor.appendChild(arrow)
    Object.assign(cursor.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      zIndex: '2147483647',
      pointerEvents: 'none',
      transform: 'translate(-100px, -100px)',
      filter: 'drop-shadow(0 1px 2px rgba(0,0,0,.35))',
    })
    document.documentElement.appendChild(cursor)

    const ring = (x: number, y: number) => {
      const el = document.createElement('div')
      el.setAttribute('data-demo-overlay', '')
      Object.assign(el.style, {
        position: 'fixed',
        left: `${x - 18}px`,
        top: `${y - 18}px`,
        width: '36px',
        height: '36px',
        borderRadius: '50%',
        border: '3px solid rgba(59,130,246,.9)',
        background: 'rgba(59,130,246,.18)',
        zIndex: '2147483646',
        pointerEvents: 'none',
        transition: 'transform .45s ease-out, opacity .45s ease-out',
        transform: 'scale(.4)',
        opacity: '1',
      })
      document.documentElement.appendChild(el)
      requestAnimationFrame(() => {
        el.style.transform = 'scale(1.3)'
        el.style.opacity = '0'
      })
      setTimeout(() => el.remove(), 600)
    }

    // Cast rather than typed listeners: the typecheck project that sees this
    // file has Workers types, whose global addEventListener hands out Event.
    const options = { capture: true, passive: true }
    addEventListener(
      'mousemove',
      (event) => {
        const { clientX, clientY } = event as MouseEvent
        cursor.style.transform = `translate(${clientX - 3}px, ${clientY - 2}px)`
      },
      options,
    )
    addEventListener(
      'mousedown',
      (event) => ring((event as MouseEvent).clientX, (event as MouseEvent).clientY),
      options,
    )
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install)
  else install()
}
