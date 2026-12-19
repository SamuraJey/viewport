---
name: Viewport
description: Calm, presentation-first gallery delivery for photographers.
colors:
  viewfinder-blue: "rgb(31 144 255)"
  viewfinder-blue-dark: "rgb(48 120 175)"
  gallery-sky: "rgb(56 189 248)"
  cool-canvas: "rgb(255 255 255)"
  cool-canvas-soft: "rgb(248 250 252)"
  cool-canvas-muted: "rgb(241 245 249)"
  slate-ink: "rgb(15 23 36)"
  slate-muted: "rgb(100 116 139)"
  slate-border: "rgb(203 213 225)"
  darkroom: "rgb(24 24 27)"
  darkroom-raised: "rgb(39 39 42)"
  darkroom-high: "rgb(63 63 70)"
  darkroom-ink: "rgb(243 244 246)"
  darkroom-muted: "rgb(186 195 210)"
  darkroom-border: "rgb(113 113 122)"
  success: "rgb(16 185 129)"
  warning: "rgb(245 158 11)"
  info: "rgb(56 189 248)"
  danger: "rgb(239 68 68)"
typography:
  display:
    fontFamily: "Oswald, sans-serif"
    fontSize: "4.5rem"
    fontWeight: 700
    lineHeight: 0.92
    letterSpacing: "0.05em"
  headline:
    fontFamily: "Oswald, sans-serif"
    fontSize: "2.25rem"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.025em"
  title:
    fontFamily: "PT Sans, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  body:
    fontFamily: "PT Sans, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "normal"
  label:
    fontFamily: "PT Sans, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "0.16em"
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.5
    letterSpacing: "normal"
rounded:
  control: "0.75rem"
  action: "1rem"
  panel: "1.5rem"
  drawer: "1.75rem"
  pill: "9999px"
spacing:
  "1": "0.25rem"
  "2": "0.5rem"
  "3": "0.75rem"
  "4": "1rem"
  "5": "1.25rem"
  "6": "1.5rem"
  "8": "2rem"
  "18": "4.5rem"
  "88": "22rem"
components:
  button-primary:
    backgroundColor: "{colors.viewfinder-blue}"
    textColor: "{colors.cool-canvas}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0.625rem 1rem"
  button-primary-dark:
    backgroundColor: "{colors.viewfinder-blue-dark}"
    textColor: "{colors.cool-canvas}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0.625rem 1rem"
  button-secondary:
    backgroundColor: "{colors.cool-canvas-soft}"
    textColor: "{colors.slate-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0.625rem 1rem"
  input:
    backgroundColor: "{colors.cool-canvas}"
    textColor: "{colors.slate-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.action}"
    padding: "0.75rem 1rem"
    height: "3rem"
  card:
    backgroundColor: "{colors.cool-canvas}"
    textColor: "{colors.slate-ink}"
    rounded: "{rounded.action}"
    padding: "1rem"
  badge-subtle:
    backgroundColor: "{colors.cool-canvas-muted}"
    textColor: "{colors.slate-muted}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0.25rem 0.625rem"
  nav-active:
    backgroundColor: "{colors.viewfinder-blue}"
    textColor: "{colors.cool-canvas}"
    typography: "{typography.label}"
    rounded: "{rounded.control}"
    padding: "0 0.5rem"
    height: "2.75rem"
---

# Design System: Viewport

<!-- impeccable:design-map -->
Name: Viewport
Colors: primary: viewfinder-blue rgb(31 144 255); secondary: gallery-sky rgb(56 189 248); tertiary: success rgb(16 185 129); neutral: cool-canvas rgb(255 255 255) (+15 more in the sidecar)
Fonts: Oswald (display, headline); PT Sans (title, body, label); ui-monospace (mono)
Type sizes: display 4.5rem, headline 2.25rem, title 1.25rem, body 1rem, label 0.75rem, mono 0.75rem
Spacing: 1 0.25rem, 2 0.5rem, 3 0.75rem, 4 1rem, 5 1.25rem, 6 1.5rem, 8 2rem, 18 4.5rem, 88 22rem
Radius: control 0.75rem, action 1rem, panel 1.5rem, drawer 1.75rem, pill 9999px
North Star: "The Modern Proofing Room"
Rules:
- The Viewfinder Signal Rule. Blue marks actions, focus, selected states, and meaningful information.
- The Photographer's Scheme Rule. A public gallery's scoped light or dark appearance overrides the viewer's shell theme.
- The Semantic State Rule. Green, amber, sky, and red communicate state; they are not decorative substitutes for the primary accent.
- The Uppercase Hierarchy Rule. Preserve the casing of project and gallery names.
- The Interface Type Rule. Use PT Sans for interface text and Oswald for branding and display headings.
- The Ambient Layering Rule. Surfaces are structured by tone and border first.
- The Theme-Parity Rule. Use semantic borders and shadow utilities in both themes.
Elevation:
- Card: 0 10px 28px rgb(var(--shadow-color-rgb) / 0.08)
- Control: 0 5px 16px rgb(var(--shadow-color-rgb) / 0.06)
Don't:
- Don't create corporate SaaS noise with widget walls, excessive cards, or several competing accents.
- Don't use blue as a decorative page wash or replace semantic status colors with it.
- Don't introduce a new type family, palette hue, or radius language in an isolated component.
- Don't add white glows in dark mode or override focus rings with global shadows.
- Don't crop uniform public-gallery images; preserve the complete photograph with containment.
- Don't recreate focus traps, tab ARIA, dialog behavior, or drawer mechanics outside the shared primitives.
- Don't let motion obscure content or ignore `prefers-reduced-motion`.
Do:
- Do let photography dominate public surfaces and cover moments.
- Do use Viewfinder Blue as a precise signal for action, focus, selection, and active state.
- Do preserve semantic theme parity across Cool Canvas and Darkroom surfaces.
- Do use 12px, 16px, 24px, and 28px radii according to component scale.
- (+3 more)
Components (14): Buttons, Chips, Navigation, Dialogs and Drawers, Public Gallery Hero, Photo Cards, Primary Button, Secondary Button, Text Field, Active Navigation Item, Subtle Status Badge, Collection Card, Drawer Section, Public Photo Card
Full: .impeccable/design-full.md (read a section when you need its detail)
