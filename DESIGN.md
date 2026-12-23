# Deepglot dashboard

Reference: subscription overview, German and English. Read on 2026-12-23
from the local app at 375 and 1440 CSS pixels with Chromium computed styles,
`src/app/globals.css` and the subscription overview source.

## Existing style

Keep the account area compact. Use the existing plan panel and the page's
language. Address the reader directly, using informal German.

| Role | Existing value |
| --- | --- |
| Background and panels | Warm white (#fbfaf7), white panels |
| Main text and heading | #071521, gray-900 |
| Supporting text and list items | gray-600, gray-700 |
| Plan, links and active badge | Brand 600 (#d92f19), white text on filled badges |
| Borders and separators | gray-200, gray-100 |
| Page heading | Manrope 24/32 px, bold |
| Plan name | Manrope 18/28 px, bold |
| Notes and list items | Manrope 14/20 px, regular |
| Status badge | Manrope 12/16 px, medium, pill shape |

## Layout

Use the existing single-column plan panel. The observed panel widths were
327 px on mobile and 880 px on desktop. The panel has a thin border, 12 px
corner radius and 32 px padding. Keep the plan and status on one row.
Use the page's existing 12 px gap for supporting text and 20 px between
sections. Keep natural wrapping on small screens.
