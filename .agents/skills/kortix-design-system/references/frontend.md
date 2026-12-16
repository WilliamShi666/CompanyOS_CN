# Frontend checks and design references

## Frontend type/lint gate

- Typecheck `apps/web` with `pnpm --filter Kortix-Computer-Frontend typecheck`
  (tsgo, incremental). Never run raw `tsc --noEmit` there. Measured on
  2026-10-21 on a 24 GB Mac: raw `tsc` ran 817 s, held 3.18 GB, and was
  killed before it finished. Cold `tsgo` takes 12.1 s at 5.0 GB peak. A warm
  incremental run takes 1.1 s at 1.7 GB.
- On 2026-10-21 the tsgo script reported 0 errors on `dev`. The bar is
  relative: a branch adds no type error to the files it touches. Compare against the project base (`custom/dev` here, upstream uses `origin/dev`) with the same command, not
  against a number in this file.
  The old ~1500 `TS2786` / `IntrinsicAttributes` noise from a React 19↔18
  types mismatch (two copies of `@types/react` in one program — `packages/sdk`
  had its own) is gone as of the Next 16 upgrade. If `TS2786` appears again,
  treat it as a genuine duplicate-`@types/react` regression and investigate —
  do not wave it through.
- `npx eslint <files>` should be clean of errors. `eslint .` across the whole
  app currently reports ~455 warnings, mostly `react-hooks/*` React Compiler
  rules pending a dedicated audit — expected until that audit lands.

## Frontend design standard

Before creating or modifying any internal app or Kortix App UI, load and apply
`packages/starter/templates/managed/skills/kortix-design/SKILL.md`. In a Kortix
session, load the managed `kortix-design` skill instead. This includes delegated
app builders: put this requirement in their brief before UI work starts.
Preserve user-requested styling and the existing `kortix-ui`, brand and
design-system rules below.

### Canonical design references

| Surface | Read before changing UI | Implemented source |
|---|---|---|
| Web (`apps/web`) | `.agents/skills/kortix-brand/SKILL.md` (the router: values, voice, claims, decision history), then `.agents/skills/kortix-design-system/SKILL.md` for components | `apps/web/src/app/globals.css` tokens (generated from `.agents/skills/kortix-brand/references/visual/visual-system.json`), `packages/ui/src/primitives/` (apps/web imports each one as `@kortix/ui/<name>`; apps/web has no re-export shims, `tests/unit/web-no-ui-shims.test.ts` enforces it), the live `/design-system` route |
| `@kortix/ui` hosts (Kortix Apps, `apps/white-label/reskin`, `apps/white-label/lumen`, `apps/white-label/team-console`, SDK customer apps) | `packages/ui/skills/kortix-ui/SKILL.md` (setup, which component, white-label theming, the `SessionThread` chat), then the web row for Kortix-owned surfaces | `packages/ui/src/` (components, `session/` for the `SessionThread` chat, `styles/tokens.css` + `theme.css`, prebuilt `dist/styles.css`); white-label = CSS variable overrides, never a forked component |
| Desktop (Electron shell) | The web row — the shell renders `apps/web` — plus `apps/desktop-electron/README.md` for the shell boundary, then the parity gate below | `apps/web` rendered by the shell; native window geometry in the shell's titlebar classes |
| Mobile (`apps/mobile`) | `apps/mobile/design.md` for screens, `apps/mobile/AGENTS.md` for primitives | `apps/mobile/global.css` colors, `apps/mobile/components/ui/`; stock Tailwind spacing for touch targets |

### Desktop parity is a UI gate

The Electron app loads `apps/web`. Keep product components, routes, tokens,
and data behavior shared. Put native window geometry in the shell's explicit
titlebar classes. Never apply titlebar height or drag rules to generic ARIA
roles, all sidebars, or page content.

For every shared UI change, verify the affected controls on web and in Electron
before handoff. Check the outgoing request or route and the visible result.
Check both themes, the minimum supported window (720 × 480), sidebar collapse,
fullscreen overlays, and browser zoom. Window controls must not overlap app
controls. Lists must not overlap or clip their last row. Keyboard focus and
scrolling must remain usable.

Add regressions to the existing Playwright journeys. The desktop journey runs
in `pnpm test -- --browser-only` and supports the actual Electron shell:
`E2E_DESKTOP_NATIVE=1 E2E_GREP='27 — desktop parity' pnpm test -- --browser-only`.
Run the native journey when changing shell CSS, navigation, settings, agents,
or connectors. A desktop user-agent test does not prove native hit testing.
Report any unverified desktop behavior explicitly. Do not promise that tests
prevent every future regression.

When touching any visual surface in `apps/web`, brand fit is a release gate.
Load `.agents/skills/kortix-brand/SKILL.md` for values and copy, then follow the
Workflow in `.agents/skills/kortix-design-system/SKILL.md`: it names the recipe,
the `audit.sh` command, the typecheck and the self-check. The rules live in
those skills only; do not restate them here. Control sizes, variants and radii
come from the primitives on your branch
(`node .agents/skills/kortix-design-system/scripts/controls.mjs`), not from
memory rules: memory holds the unmerged `design-system-v2` ladder. A clean
screen is the bar, not a full one: before handoff, do the delete pass and run
`node .agents/skills/kortix-design-system/scripts/clutter.mjs <changed .tsx files>`
(one filled button, one close control, no box in a box, no always-on alert).
If the result does not look native beside the existing product UI, keep iterating
before shipping.
