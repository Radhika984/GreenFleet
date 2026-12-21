/** Waits until the e2e back end's live pipeline is running (not only its HTTP port) and Vite has bundled the app. */
export default async function globalSetup(): Promise<void> {
  const api = 'http://127.0.0.1:4100/api/health';
  const end = Date.now() + 180_000;
  for (;;) {
    try {
      const r = await fetch(api);
      const b = (await r.json()) as { pipeline?: { simulator?: string } | null };
      if (r.ok && b.pipeline?.simulator === 'online') break;
    } catch {
      // not up yet
    }
    if (Date.now() > end) throw new Error('e2e back end did not come up within 180 s');
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  // Start-up is busy (the simulator catches up its 30 vans); start when the API answers quickly three times in a row.
  let quick = 0;
  while (quick < 3) {
    const t0 = Date.now();
    const ok = await fetch('http://127.0.0.1:4100/api/auth/providers').then((r) => r.ok, () => false);
    quick = ok && Date.now() - t0 < 500 ? quick + 1 : 0;
    if (Date.now() > end) throw new Error('e2e back end stayed slow for 180 s');
    await new Promise((ok2) => setTimeout(ok2, 1000));
  }
  // The first page load makes Vite pre-bundle the dependencies; do it before the first test.
  await fetch('http://127.0.0.1:5174/src/main.tsx').catch(() => undefined);
}
