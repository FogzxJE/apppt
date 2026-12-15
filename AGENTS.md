<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

## Classroom regression guardrails

- Keep `tldraw@2.4.6` and `.npmrc` with `legacy-peer-deps=true`.
- Do not modify WebRTC signaling or media code.
- Do not change the teacher slide navigation positioning; it must remain `bottom-[76px]`.
- Keep tldraw's `DefaultToolbar` mounted at all times. Hide the student's toolbar only with `[data-student-locked="true"] .tlui-layout__bottom { display: none !important; }`.
- Before finishing any change, run `npx tsc --noEmit` and `npm run build`.
