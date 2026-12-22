// What happens when. Times come from the storyboard (`film.at('pile')`), so moving a shot in
// film.json moves its animation, its music and its checks together.

import type { Scene } from '#layers/demo/scripts/lib/film-moves'

const scene: Scene = (film) => {
  const { vertical, beat, timeline } = film
  const { width, height } = film.data
  const place = (selector: string, style: Partial<CSSStyleDeclaration>) =>
    Object.assign(document.querySelector<HTMLElement>(selector)!.style, style)

  const middle = (lines: number) => `${height / 2 - (lines * (vertical ? 150 : 230)) / 2}px`
  place('#hook', { top: middle(2) })
  place('#done', { top: middle(1) })
  place('#end', { top: vertical ? '760px' : '430px' })

  // The first line is there on frame 0: it is the thumbnail.
  timeline.fromTo('#hook', { x: -24 }, { x: 0, duration: 0.5, ease: 'expo.out' }, 0)

  // Six cards, one per beat, in the grid the page itself uses.
  const columns = vertical ? 2 : 3
  const card = vertical ? 490 : 560
  const gap = vertical ? 30 : 40
  const names = ['auth', 'billing', 'edge', 'email', 'design', 'agents']
  const cards = [...document.querySelectorAll<HTMLElement>('.card')]
  const heights = names.map(
    (n) => (film.data.pieces[n]!.height * card) / film.data.pieces[n]!.width,
  )
  const row = Math.max(...heights) + gap
  const left = (width - columns * card - (columns - 1) * gap) / 2
  const top = (height - Math.ceil(cards.length / columns) * row + gap) / 2
  const spots = cards.map((_, i) => ({
    x: left + (i % columns) * (card + gap),
    y: top + Math.floor(i / columns) * row,
    width: card,
  }))
  cards.forEach((element, i) => {
    const spot = spots[i]!
    Object.assign(element.style, {
      left: `${spot.x}px`,
      top: `${spot.y}px`,
      width: `${spot.width}px`,
    })
    film.land(element, { y: height, rotation: i % 2 ? 4 : -4 }, film.at('pile', i * beat))
  })

  // In on the second card.
  const billing = { ...spots[1]!, height: heights[1]! }
  film.camera('#world', billing, film.at('read'), { fill: vertical ? 0.9 : 0.72 })
  film.underline('#pen', film.mark('billing', 'title', billing), film.at('read', 2 * beat), 4)

  film.words('done')

  // The page's own button, pressed on the third beat.
  const size = vertical ? 620 : 760
  const tall = (film.data.pieces.start!.height * size) / film.data.pieces.start!.width
  const button = { x: (width - size) / 2, y: (height - tall) / 2, width: size, height: tall }
  place('#button', { left: `${button.x}px`, top: `${button.y}px`, width: `${size}px` })
  film.land('#button', { y: height }, film.at('press', 0.12))
  film.press('#cursor', button, film.at('press', 3 * beat))
  film.flood('#fill', button, film.at('press', 3 * beat))

  film.words('end', beat)
}

export default scene
