Provider logos as the web app draws them (`apps/web/src/components/chat/ProviderInstanceIcon.tsx`):
the bundled marks in `apps/web/src/components/Icons.tsx` and each provider package's client `icon`
(`packages/provider-*/src/client.ts`). One SVG per color scheme with its fills baked in, because
GPUI's `svg()` paints a single tint; `img()` keeps the colors. Re-export them when a logo changes.
