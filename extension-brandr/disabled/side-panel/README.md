# Side panel (disabled)

This folder holds the Chrome side-panel code that was removed in R41 when
the extension was simplified to two layouts: sticky right sidebar and minimized
edge tab.

The code is kept here inert for reference. It is **not** referenced from
`manifest.json` or any active script.

To re-enable it you would need to:
1. Add `"side_panel": { "default_path": "sidepanel.html" }` to `manifest.json`.
2. Add `"sidePanel"` to the `permissions` array.
3. Copy `sidepanel.html` and `sidepanel.js` back to `extension-brandr/`.
4. Restore the `OPEN_SIDE_PANEL` message handler in `background.js`.
