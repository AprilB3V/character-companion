// Load only the services that belong to the selected character.
if (process.env.CL_COMPANION_PACK || process.env.CL_COMPANION_CHARACTER_ID || process.env.CL_COMPANION_TEMPLATE_ID) {
    const { startDesktopRelay } = await import('./desktop-relay.mjs');
    await startDesktopRelay();
} else {
    await import('./jingjing-relay.mjs');
}
