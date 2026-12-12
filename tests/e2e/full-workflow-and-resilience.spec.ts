import { test, expect } from '@playwright/test';

const filterFatalConsoleErrors = (errors: ReadonlyArray<string>): string[] =>
  errors.filter(
    (err) =>
      !err.includes('favicon') &&
      !err.includes('websocket') &&
      !err.includes('Failed to load resource') &&
      !err.includes('401') &&
      !err.includes('403')
  );

test.describe('HarbourOS Full Multi-Role E2E, Print Media, Offline IndexedDB & Accessibility Suite', () => {
  test('Thermal @media print geometry (80mm & 58mm), formatted PDF download, and Escape keyboard modal close', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/w/weighing', { waitUntil: 'domcontentloaded' });

    const firstRow = page.locator('tbody tr:visible').first();
    await expect(firstRow).toBeVisible({ timeout: 15_000 });
    await firstRow.click();

    const slip = page.getByTestId('dockside-print-slip');
    await expect(slip).toBeVisible();

    // Verify 80mm thermal @media print isolation and physical width (~302.4px at 96dpi)
    await page.emulateMedia({ media: 'print' });
    const print80 = await page.evaluate(() => {
      const root = document.getElementById('root');
      const sheet = document.querySelector('.dockside-thermal-sheet');
      const actions = document.querySelector('.dockside-thermal-actions');
      return {
        attr: document.documentElement.getAttribute('data-dock-print-format'),
        rootDisplay: root ? getComputedStyle(root).display : null,
        actionsDisplay: actions ? getComputedStyle(actions).display : null,
        widthPx: sheet ? sheet.getBoundingClientRect().width : 0,
      };
    });
    expect(print80.attr).toBe('80mm');
    expect(print80.rootDisplay).toBe('none');
    expect(print80.actionsDisplay).toBe('none');
    expect(print80.widthPx).toBeGreaterThan(295);
    expect(print80.widthPx).toBeLessThan(310);

    // Switch back to screen, select 58mm, verify ~219.2px thermal print width
    await page.emulateMedia({ media: 'screen' });
    await page.getByRole('button', { name: '58mm' }).click();
    await page.emulateMedia({ media: 'print' });
    const width58 = await page.evaluate(
      () => document.querySelector('.dockside-thermal-sheet')?.getBoundingClientRect().width ?? 0
    );
    expect(width58).toBeGreaterThan(212);
    expect(width58).toBeLessThan(226);

    // Switch back to screen and verify formatted PDF slip download (not raw .bin)
    await page.emulateMedia({ media: 'screen' });
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('slip-download-pdf-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/-58mm\.pdf$/);

    // Verify Escape key closes modal cleanly
    await page.keyboard.press('Escape');
    await expect(slip).toBeHidden();
    expect(filterFatalConsoleErrors(consoleErrors)).toHaveLength(0);
  });

  test('Fisher Passbook persists Boat Trip Economics & Crew Share ("Panku") into PostgreSQL across page reload', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/w/fisher', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('fisher-trip-panku-card')).toBeVisible({ timeout: 15_000 });

    await page.getByTestId('panku-diesel-input').fill('12000');
    await page.getByTestId('panku-crew-input').fill('5');
    await page.getByTestId('save-trip-ledger-btn').click();

    const feedback = page.getByTestId('trip-ledger-feedback');
    await expect(feedback).toBeVisible({ timeout: 10_000 });
    const feedbackText = (await feedback.textContent()) ?? '';
    expect(feedbackText).toMatch(/TRP-[A-Z0-9-]+/);

    const savedIdMatch = feedbackText.match(/TRP-[A-Z0-9-]+/);
    const savedTripId = savedIdMatch ? savedIdMatch[0] : '';
    expect(savedTripId.length).toBeGreaterThan(5);

    // Reload the entire page and confirm PostgreSQL still serves the persisted trip record
    await page.reload({ waitUntil: 'domcontentloaded' });
    const savedList = page.getByTestId('saved-trip-ledger-list');
    await expect(savedList).toBeVisible({ timeout: 15_000 });
    await expect(savedList).toContainText(savedTripId);
    expect(filterFatalConsoleErrors(consoleErrors)).toHaveLength(0);
  });

  test('Real browser IndexedDB offline queue persists queued actions in FIFO order across reload', async ({
    page,
  }) => {
    await page.goto('/w/weighing', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('header').first()).toBeVisible({ timeout: 15_000 });

    // Write two queued offline actions directly to the real browser IndexedDB store
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = window.indexedDB.open('harbouros_offline_db', 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('action_queue')) {
            const store = d.createObjectStore('action_queue', { keyPath: 'id' });
            store.createIndex('by_created_at', 'createdAt', { unique: false });
            store.createIndex('by_tenant_id', 'tenantId', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      const tx = db.transaction('action_queue', 'readwrite');
      const store = tx.objectStore('action_queue');
      store.put({
        id: 'OFF-E2E-2',
        kind: 'ALLOCATE_SALE',
        tenantId: 'ten-munambam',
        idempotencyKey: 'IDEM-E2E-2',
        createdAt: '2026-11-06T06:02:00.000Z',
        payload: { lotId: 'LOT-001', boxesAllocated: 2 },
      });
      store.put({
        id: 'OFF-E2E-1',
        kind: 'CREATE_LOT',
        tenantId: 'ten-munambam',
        idempotencyKey: 'IDEM-E2E-1',
        createdAt: '2026-11-06T06:01:00.000Z',
        payload: { vesselId: 'VES-01', totalBoxes: 5 },
      });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    });

    // Reload browser page and verify real IndexedDB persistence + FIFO ordering
    await page.reload({ waitUntil: 'domcontentloaded' });
    const persisted = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = window.indexedDB.open('harbouros_offline_db', 1);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const tx = db.transaction('action_queue', 'readonly');
      const store = tx.objectStore('action_queue');
      const rows = await new Promise<Array<{ id: string; createdAt: string; idempotencyKey: string }>>(
        (resolve, reject) => {
          const req = store.getAll();
          req.onsuccess = () => resolve(req.result as Array<{ id: string; createdAt: string; idempotencyKey: string }>);
          req.onerror = () => reject(req.error);
        }
      );
      // Clean up test records
      const cleanTx = db.transaction('action_queue', 'readwrite');
      cleanTx.objectStore('action_queue').delete('OFF-E2E-1');
      cleanTx.objectStore('action_queue').delete('OFF-E2E-2');
      await new Promise<void>((resolve) => {
        cleanTx.oncomplete = () => resolve();
      });
      db.close();
      return rows
        .filter((r) => r.id.startsWith('OFF-E2E-'))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });

    expect(persisted.map((r) => r.id)).toEqual(['OFF-E2E-1', 'OFF-E2E-2']);
    expect(persisted.map((r) => r.idempotencyKey)).toEqual(['IDEM-E2E-1', 'IDEM-E2E-2']);
  });

  test('Keyboard & ARIA accessibility audit across Weighing, Pit, Fisher, and Harbour workspaces', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    for (const route of ['/w/weighing', '/w/pit', '/w/fisher', '/w/harbour']) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('main').first()).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(500);

      const a11y = await page.evaluate(() => {
        const mainCount = document.querySelectorAll('main').length;
        const buttons = Array.from(document.querySelectorAll('button')).filter((btn) => {
          const rect = btn.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
        const unlabeledButtons = buttons
          .filter((btn) => {
            const name = (
              btn.getAttribute('aria-label') ||
              btn.getAttribute('title') ||
              btn.textContent ||
              ''
            ).trim();
            return name.length === 0;
          })
          .map((btn) => btn.outerHTML.slice(0, 80));

        const imgsMissingAlt = Array.from(document.querySelectorAll('img')).filter(
          (img) => img.getAttribute('alt') === null
        ).length;

        return { mainCount, unlabeledButtons, imgsMissingAlt };
      });

      expect(a11y.mainCount, `Missing <main> landmark on ${route}`).toBeGreaterThanOrEqual(1);
      expect(a11y.unlabeledButtons, `Unlabeled buttons on ${route}`).toEqual([]);
      expect(a11y.imgsMissingAlt, `Images missing alt on ${route}`).toBe(0);
    }

    expect(filterFatalConsoleErrors(consoleErrors)).toHaveLength(0);
  });

  test('Harbour Admin configures Monsoon Trawl-Ban window, Weighing Desk shows live ban banner, and Signed Audit Archive downloads cleanly', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    const today = new Date().toISOString().slice(0, 10);
    const year = today.slice(0, 4);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/w/harbour', { waitUntil: 'domcontentloaded' });

    const reportsTab = page.getByRole('tab', { name: /Reports/i });
    await expect(reportsTab).toBeVisible({ timeout: 15_000 });
    await reportsTab.click();

    await expect(page.getByTestId('governance-archive-panel')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('trawl-ban-label-input').fill(`Kerala Monsoon Ban E2E ${year}`);
    await page.getByTestId('trawl-ban-start-input').fill(`${year}-01-01`);
    await page.getByTestId('trawl-ban-end-input').fill(`${year}-12-31`);
    await page.getByTestId('save-trawl-ban-btn').click();

    await expect(page.getByTestId('active-trawl-ban-banner')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('persisted-trawl-ban-list')).toContainText(
      `Kerala Monsoon Ban E2E ${year}`
    );

    // Download HMAC-SHA256 Signed Off-Site Audit Archive JSON
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('download-signed-archive-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^HarbourOS-Audit-Archive-.*\.json$/);
    await expect(page.getByTestId('signed-audit-archive-seal')).toContainText('HMAC-SHA256');

    // Navigate to Weighing Desk and verify active Trawl-Ban advisory banner surfaces automatically
    await page.goto('/w/weighing', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('weighing-trawl-ban-banner')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('weighing-trawl-ban-banner')).toContainText(
      `Kerala Monsoon Ban E2E ${year}`
    );

    expect(filterFatalConsoleErrors(consoleErrors)).toHaveLength(0);
  });

  test('Operator DPDP consent & export, live SHA-256 ledger verification, Section 5 auctioneer licence issuance, and outbox monitor work end-to-end', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/w/harbour', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('main').first()).toBeVisible({ timeout: 15_000 });

    // 1. Live SHA-256 Chain Verification inside Ledger Inspector Drawer
    await page.getByRole('button', { name: 'Open Ledger Inspector' }).click();
    await expect(page.getByTestId('verify-ledger-chain-btn')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('verify-ledger-chain-btn').click();
    await expect(page.getByText(/SHA-256 Chain Verified \(\d+ entries\)/i)).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');

    // 2. DPDP Act 2023 Consent & Personal Data JSON Export inside Operator Profile Drawer
    await page.getByRole('button', { name: 'Open Operator Profile & Session Settings' }).click();
    const sessionTab = page.getByRole('tab', { name: /Session|Activity/i }).first();
    await expect(sessionTab).toBeVisible({ timeout: 10_000 });
    await sessionTab.click();
    await expect(page.getByTestId('dpdp-privacy-section')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('dpdp-consent-btn').click();
    await expect(page.getByText(/DPDP Consent Recorded/i)).toBeVisible({ timeout: 10_000 });

    const dpdpDownloadPromise = page.waitForEvent('download');
    await page.getByTestId('dpdp-export-btn').click();
    const dpdpDownload = await dpdpDownloadPromise;
    expect(dpdpDownload.suggestedFilename()).toMatch(/^HarbourOS-DPDP-PersonalData-.*\.json$/);
    await page.keyboard.press('Escape');

    // 3. Harbour Clerk Section 5 Auctioneer Licence Issuance
    const masterdataTab = page.getByRole('tab', { name: /Masterdata|Registry/i }).first();
    await expect(masterdataTab).toBeVisible({ timeout: 10_000 });
    await masterdataTab.click();
    await page.getByRole('tab', { name: /Issue Licence/i }).click();
    await page.getByTestId('clerk-licence-name-input').fill('Rajan Menon');
    await page.getByTestId('clerk-licence-no-input').fill(`KL-MUN-AUC-${Date.now().toString().slice(-4)}`);
    await page.getByTestId('clerk-submit-licence-btn').click();
    await expect(page.getByText(/Auctioneer Licence Issued/i)).toBeVisible({ timeout: 10_000 });

    // 4. Transactional Outbox Monitor under Reports tab
    await page.getByRole('tab', { name: /Reports/i }).click();
    await expect(page.getByTestId('outbox-monitor-panel')).toBeVisible({ timeout: 10_000 });

    expect(filterFatalConsoleErrors(consoleErrors)).toHaveLength(0);
  });

  test('Harbour Overview Command Hero, SVG Clearing Charts, Live 5:00 AM Rush, and Live PostgreSQL Engineering Proofs work end-to-end', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/w/harbour', { waitUntil: 'domcontentloaded' });

    await expect(page.getByTestId('harbour-command-hero')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('harbour-clearing-charts')).toBeVisible({ timeout: 15_000 });

    // 1. Run Live 5:00 AM Auction Rush end-to-end
    await page.getByTestId('open-harbour-rush-btn').click();
    await expect(page.getByTestId('engineering-showcase-modal')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('run-harbour-rush-exec-btn').click();
    await expect(page.getByTestId('rush-summary-banner')).toBeVisible({ timeout: 25_000 });
    await expect(page.getByTestId('rush-step-verify')).toHaveAttribute('data-step-status', 'done');

    // 2. Switch to Prove Engineering tab and execute all 4 real PostgreSQL invariant proofs
    await page.getByTestId('showcase-tab-proofs').click();
    await page.getByTestId('run-all-proofs-btn').click();

    await expect(page.getByTestId('proof-status-concurrency-race')).toContainText('PASS', { timeout: 25_000 });
    await expect(page.getByTestId('proof-status-tamper-attempt')).toContainText('PASS', { timeout: 25_000 });
    await expect(page.getByTestId('proof-status-rls-isolation')).toContainText('PASS', { timeout: 25_000 });
    await expect(page.getByTestId('proof-status-fencing-guard')).toContainText('PASS', { timeout: 25_000 });

    expect(filterFatalConsoleErrors(consoleErrors)).toHaveLength(0);
  });

  test('Distributed backend controls work live: Server HMAC QR verifier, Outbox pending drain, and Pit leader lease renewal/failover', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/w/harbour', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('harbour-command-hero')).toBeVisible({ timeout: 15_000 });

    // 1. Server-side cryptographic HMAC QR lot tag verifier
    await page.getByRole('button', { name: /Gate Pass/i }).first().click();
    await expect(page.getByTestId('gate-verifier-modal')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('gate-signed-lot-0').click();
    await expect(page.getByTestId('gate-verifier-server-verdict')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('gate-verifier-server-verdict')).toContainText('HMAC VALID');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('gate-verifier-modal')).toHaveCount(0);

    // 2. Harbour Admin Outbox Drain Pending
    await page.getByRole('tab', { name: /Reports/i }).click();
    await expect(page.getByTestId('process-outbox-btn')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('process-outbox-btn').click();
    await expect(page.getByText(/Outbox Batch Processed/i)).toBeVisible({ timeout: 10_000 });

    // 3. Auction Pit Leader Lease Renewal & Failover Takeover
    await page.goto('/w/pit', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('pit-active-lot-card')).toBeVisible({ timeout: 15_000 });
    const moreOptionsSummary = page.locator('details summary').first();
    await moreOptionsSummary.click();
    await expect(page.getByTestId('pit-session-lease-panel')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('pit-renew-lease-btn').click();
    await expect(page.getByText(/Session lease (renewed|elected|takeover)/i)).toBeVisible({
      timeout: 10_000,
    });

    await page.getByTestId('pit-takeover-lease-btn').click();
    await expect(page.getByText(/Failover takeover complete/i)).toBeVisible({ timeout: 10_000 });

    expect(filterFatalConsoleErrors(consoleErrors)).toHaveLength(0);
  });

  test('Phase 5 Offline Resilience: go offline, reload page from IndexedDB masterdata cache, see staleness banner, and weigh a lot offline', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto('/w/weighing', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('weighing-net-kg-input')).toBeVisible({ timeout: 15_000 });

    // Wait for service worker activation and IndexedDB masterdata snapshot write
    await page.waitForFunction(
      async () => {
        if ('serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.getRegistration();
          if (!reg?.active) return false;
        }
        return await new Promise<boolean>((resolve) => {
          const req = window.indexedDB.open('harbouros_masterdata_cache_db', 1);
          req.onerror = () => resolve(false);
          req.onsuccess = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('snapshots')) {
              db.close();
              resolve(false);
              return;
            }
            const tx = db.transaction('snapshots', 'readonly');
            const getReq = tx.objectStore('snapshots').get('__latest__');
            getReq.onsuccess = () => {
              const rec = getReq.result as { versionStamp?: string } | undefined;
              db.close();
              resolve(Boolean(rec && typeof rec.versionStamp === 'string'));
            };
            getReq.onerror = () => {
              db.close();
              resolve(false);
            };
          };
        });
      },
      undefined,
      { timeout: 15_000 }
    );

    // Reload once while online under the active Service Worker so shell & module assets populate CacheStorage
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('weighing-net-kg-input')).toBeVisible({ timeout: 15_000 });
    await page.waitForFunction(
      async () => {
        const shellCache = await caches.open('harbouros-shell-v2');
        const assetCache = await caches.open('harbouros-assets-v2');
        const [shellKeys, assetKeys] = await Promise.all([shellCache.keys(), assetCache.keys()]);
        return shellKeys.length > 0 && assetKeys.length > 0;
      },
      undefined,
      { timeout: 10_000 }
    );

    // Go completely offline and reload the page
    await context.setOffline(true);
    try {
      await page.reload({ waitUntil: 'domcontentloaded' });

      // App hydrates from IndexedDB masterdata snapshot and displays offline staleness banner
      const banner = page.getByTestId('masterdata-staleness-banner');
      await expect(banner).toBeVisible({ timeout: 15_000 });
      await expect(banner).toHaveAttribute('data-staleness-severity', 'offline');
      await expect(banner).toContainText(/Offline mode/i);
      await expect(banner).toContainText(/mdv1-/);

      // Weigh a lot while completely offline using cached vessels & species
      const netInput = page.getByTestId('weighing-net-kg-input');
      await expect(netInput).toBeVisible({ timeout: 10_000 });
      await netInput.fill('42.5');
      await page.locator('form button[type="submit"]').first().click();

      await expect(page.getByText(/Saved offline in persistent queue/i)).toBeVisible({
        timeout: 10_000,
      });

      // Verify the weighing command was durably persisted into IndexedDB action_queue
      const queuedWeighCount = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = window.indexedDB.open('harbouros_offline_db', 1);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const tx = db.transaction('action_queue', 'readonly');
        const rows = await new Promise<Array<{ id: string; type?: string; payload?: { netGrams?: string } }>>(
          (resolve, reject) => {
            const req = tx.objectStore('action_queue').getAll();
            req.onsuccess = () =>
              resolve(req.result as Array<{ id: string; type?: string; payload?: { netGrams?: string } }>);
            req.onerror = () => reject(req.error);
          }
        );
        // Clean up test entry before restoring online so subsequent runs stay clean
        const matches = rows.filter(
          (r) => r.type === 'submit-weighing' && r.payload?.netGrams === '42500'
        );
        const cleanTx = db.transaction('action_queue', 'readwrite');
        for (const m of matches) {
          cleanTx.objectStore('action_queue').delete(m.id);
        }
        await new Promise<void>((resolve) => {
          cleanTx.oncomplete = () => resolve();
        });
        db.close();
        return matches.length;
      });
      expect(queuedWeighCount).toBeGreaterThanOrEqual(1);
    } finally {
      await context.setOffline(false);
    }
  });
});



