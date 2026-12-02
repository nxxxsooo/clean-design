---
name: screenshots-marketing
description: |
  Generate marketing screenshots with installed Google Chrome over CDP. Useful for landing-page hero shots, App Store screenshots, and changelog visuals.
triggers:
  - "marketing screenshot"
  - "chrome screenshot"
  - "hero shot"
  - "app store screenshot"
od:
  mode: image
  category: screenshots
  upstream: "https://github.com/Shpigford/screenshots"
---

# screenshots-marketing

> Curated from @Shpigford.

## What it does

Generate marketing screenshots with installed Google Chrome over CDP. Useful for landing-page hero shots, App Store screenshots, and changelog visuals.

## Source

- Upstream: https://github.com/Shpigford/screenshots
- Category: `screenshots`

## How to use

Open the target in installed Google Chrome using an isolated headless profile.
Use Chrome DevTools MCP or a CDP script to set the requested viewport, wait for
fonts and images, and save the screenshot in the project. The upstream link is
a reference for composition ideas.
