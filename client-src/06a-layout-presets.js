    // ── Built-in layout presets ──────────────────────────────────────────────
    //
    // These presets only rewrite card layouts. Data, titles, provenance and
    // card order stay untouched, and the server applies the result through the
    // normal revision/history path so one undo returns to the previous canvas.
    const LAYOUT_PRESET_IDS = ['overview', 'split', 'kpi-band', 'grid', 'compare', 'board', 'report']
    const LAYOUT_GAP_X = 2
    const LAYOUT_GAP_Y = 1

    const layoutOrder = cards => [...cards].sort((a, b) =>
      (a.layout?.y ?? 0) - (b.layout?.y ?? 0) || (a.layout?.x ?? 0) - (b.layout?.x ?? 0))

    const layoutHeight = card => Math.max(MIN_H, Math.min(32, Math.round(card.layout?.h ?? 8)))

    /** Equal columns for a row; a short last row expands to use the full width. */
    function evenLayoutWidths (count, colBound = COLS) {
      if (count === 1) return [{ x: 0, w: colBound }]
      const width = Math.max(MIN_W, Math.floor((colBound - LAYOUT_GAP_X * (count - 1)) / count))
      return Array.from({ length: count }, (_, index) => ({ x: index * (width + LAYOUT_GAP_X), w: width }))
    }

    /**
     * KPI tiles stay compact at 24 columns when a set has four or more cards.
     * With one to three KPIs, sharing the full row avoids a dead top-right area.
     */
    function kpiLayoutWidths (count, colBound = COLS, fillRow = false) {
      const cap = fillRow ? colBound : 24
      const width = Math.max(MIN_W, Math.min(cap, Math.floor((colBound - LAYOUT_GAP_X * (count - 1)) / count)))
      return Array.from({ length: count }, (_, index) => ({ x: index * (width + LAYOUT_GAP_X), w: width }))
    }

    function placeLayoutRows (layouts, cards, { cols, startY, colBound = COLS, widthFor, heightFor = layoutHeight }) {
      let y = startY
      for (let i = 0; i < cards.length; i += cols) {
        const row = cards.slice(i, i + cols)
        const widths = widthFor(row.length)
        const rowHeight = Math.max(...row.map(card => heightFor(card)))
        row.forEach((card, index) => {
          layouts.set(card.id, { x: widths[index].x, y, w: widths[index].w, h: rowHeight, grid_v: 5 })
        })
        y += rowHeight + LAYOUT_GAP_Y
      }
      return y
    }

    function placeKpiRows (layouts, cards, startY, colBound) {
      if (!cards.length) return startY
      return placeLayoutRows(layouts, cards, {
        cols: 5, startY, colBound,
        widthFor: count => kpiLayoutWidths(count, colBound, cards.length <= 3),
      })
    }

    /**
     * Return new { id, layout } entries for a preset. The input is never
     * mutated; callers send the entries through the ordinary layout API.
     */
    function layoutPreset (cards, presetId, colBound = COLS) {
      if (!LAYOUT_PRESET_IDS.includes(presetId)) throw new Error(`unknown layout preset: ${presetId}`)
      if (!Array.isArray(cards) || cards.length === 0) return []
      const ordered = layoutOrder(cards)
      const layouts = new Map()

      if (presetId === 'report') {
        let y = 0
        for (const card of ordered) {
          const height = layoutHeight(card)
          layouts.set(card.id, { x: 0, y, w: colBound, h: height, grid_v: 5 })
          y += height + LAYOUT_GAP_Y
        }
      } else if (presetId === 'grid' || presetId === 'board') {
        placeLayoutRows(layouts, ordered, {
          cols: presetId === 'board' ? 3 : 2,
          startY: 0,
          colBound,
          widthFor: count => evenLayoutWidths(count, colBound),
        })
      } else if (presetId === 'compare') {
        if (ordered.length === 1) {
          const card = ordered[0]
          layouts.set(card.id, { x: 0, y: 0, w: colBound, h: layoutHeight(card), grid_v: 5 })
        } else {
          const columns = evenLayoutWidths(2, colBound)
          const bottoms = [0, 0]
          for (const card of ordered) {
            const index = bottoms[0] <= bottoms[1] ? 0 : 1
            const height = layoutHeight(card)
            layouts.set(card.id, {
              x: columns[index].x, y: bottoms[index], w: columns[index].w, h: height, grid_v: 5,
            })
            bottoms[index] += height + LAYOUT_GAP_Y
          }
        }
      } else {
        const kpis = ordered.filter(card => card.type === 'kpi')
        let y = placeKpiRows(layouts, kpis, 0, colBound)
        if (presetId === 'overview') {
          const charts = ordered.filter(card => card.type === 'chart')
          if (charts.length) {
            y = placeLayoutRows(layouts, charts, {
              cols: 2, startY: y, colBound, widthFor: count => evenLayoutWidths(count, colBound),
            })
          }
          const tables = ordered.filter(card => card.type === 'table')
          for (const card of tables) {
            const height = layoutHeight(card)
            layouts.set(card.id, { x: 0, y, w: colBound, h: height, grid_v: 5 })
            y += height + LAYOUT_GAP_Y
          }
          const prose = ordered.filter(card => card.type === 'text' || card.type === 'code')
          if (prose.length) {
            y = placeLayoutRows(layouts, prose, {
              cols: 2, startY: y, colBound, widthFor: count => evenLayoutWidths(count, colBound),
            })
          }
          const others = ordered.filter(card => !layouts.has(card.id))
          if (others.length) {
            placeLayoutRows(layouts, others, {
              cols: 2, startY: y, colBound, widthFor: count => evenLayoutWidths(count, colBound),
            })
          }
        } else {
          const rest = ordered.filter(card => !layouts.has(card.id))
          if (presetId === 'kpi-band') {
            if (rest.length) {
              placeLayoutRows(layouts, rest, {
                cols: 2, startY: y, colBound, widthFor: count => evenLayoutWidths(count, colBound),
              })
            }
          } else if (rest.length) {
            const main = rest.find(card => card.type === 'chart')
              ?? rest.find(card => card.type === 'table')
              ?? rest[0]
            const others = rest.filter(card => card.id !== main.id)
            const side = others.find(card => card.type === 'table')
              ?? others.find(card => card.type === 'text' || card.type === 'code')
              ?? others.find(card => card.type === 'chart')
              ?? others[0]
            if (side) {
              const height = Math.max(layoutHeight(main), layoutHeight(side))
              const mainWidth = Math.max(MIN_W, colBound - 34)
              const sideWidth = colBound - mainWidth - LAYOUT_GAP_X
              layouts.set(main.id, { x: 0, y, w: mainWidth, h: height, grid_v: 5 })
              layouts.set(side.id, { x: mainWidth + LAYOUT_GAP_X, y, w: sideWidth, h: height, grid_v: 5 })
              y += height + LAYOUT_GAP_Y
              const remaining = rest.filter(card => card.id !== main.id && card.id !== side.id)
              if (remaining.length) {
                placeLayoutRows(layouts, remaining, {
                  cols: 2, startY: y, colBound, widthFor: count => evenLayoutWidths(count, colBound),
                })
              }
            } else {
              layouts.set(main.id, { x: 0, y, w: colBound, h: layoutHeight(main), grid_v: 5 })
            }
          }
        }
      }

      return ordered.filter(card => layouts.has(card.id)).map(card => ({ id: card.id, layout: layouts.get(card.id) }))
    }
