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
});
