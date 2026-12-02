# Design

The marketplace uses a trade fair hall plan. Domains are halls, capabilities are aisles, products are stands and owners are exhibitors. The plan aggregates product counts by aisle; the directory lists individual products. Selecting an aisle, owner or filter updates both views.

The invented taxonomy has five families, two domains per family and three capabilities per domain. Aisle 00 holds global domain products. Stand codes use middle dots, such as `C1·03·01`, with compact chips and tabular digits.

Fira Sans carries body text, Fira Sans Condensed carries compact labels and Fira Mono carries identifiers and code. Fonts are local WOFF2 assets. Body text stays readable at desktop, tablet and phone sizes; long identifiers can wrap or scroll in their own container.

| Family | Label | Hall colour |
| --- | --- | --- |
| A | Customer and market | `#3a6fb0` |
| B | Products and services | `#2f8f6b` |
| C | Operations | `#d2553b` |
| D | Finance and risk | `#e0a526` |
| E | Enabling functions | `#7a5ca8` |

Yellow marks a selection or match. Text, chips and explicit labels carry meaning alongside colour. Focus indicators, accessible names, keyboard navigation and reduced-motion behavior are part of the prototype. The browser smoke checks overflow and clipping at 1440, 1024 and 390 pixels, including the architecture canvas.

Product tabs separate overview, contracts, KPIs, graph, quality, use and versions. Domain products add their parts. Request and change panels keep the selected product in context. State failures appear near the action, and every simulated request or change says so.

### Night set

The Group view is the one dark screen: the marketplace seen from a control tower, with every business unit as a row and every domain hall as a column. **The Tower Rule:** these tokens belong to the Group view and nothing else.

| Token | Value | Use |
|---|---|---|
| `tower-ground` | `#08262b` | Page ground of the Group view |
| `tower-panel` | `#0e3b43` | Panels and the departure-board line |
| `tower-rule` | `#1f4d55` | Hairlines and empty cells |
| `tower-ink` | `#e6efee` | Text and focus rings |
| `tower-secondary` | `#9fb7b4` | Labels and secondary text |

Tiles use the hall colours at three brightness steps by product count and print their count; empty cells are dots. Lit yellow keeps its one meaning, the selection.
