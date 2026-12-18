import { PIXEL_PNG } from './fixtures/local-server.js';
import { expect, test } from './fixtures/extension.js';

const BING_API_PATTERN = /^https:\/\/cn\.bing\.com\/HPImageArchive\.aspx(?:\?|$)/;
const BING_IMAGE_PATTERN = /^https:\/\/cn\.bing\.com\/th\?/;

test('reuses the first-paint cache across new tabs before the gallery loads', async ({ extension }) => {
  const { anchorPage, controlPage, context, extensionUrl } = extension;
  const date = new Date().toISOString().split('T')[0];
  const cached = { id: 'EchoFirstPaint', date, desc: 'First-paint fixture' };
  await extension.setStorage('local', {
    echo_ntp_trending: false,
    echo_ntp_wallpaper_v2: { mode: 'daily', blankMode: false, quality: '4k' }
  });
  await context.route('https://**/*', route => route.abort('internetdisconnected'));
  await controlPage.evaluate(async ({ cached, bytes }) => {
    localStorage.setItem('echo_bing_api_cache', JSON.stringify({ timestamp: Date.now(), data: [cached] }));
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('echo_wallpaper_cache', 1);
      request.onerror = () => reject(request.error);
      request.onupgradeneeded = () => request.result.createObjectStore('images', { keyPath: 'url' });
      request.onsuccess = () => {
        const database = request.result;
        const transaction = database.transaction('images', 'readwrite');
        transaction.objectStore('images').put({
          url: `https://cn.bing.com/th?id=OHR.${cached.id}_UHD.jpg&rf=LaDigue_UHD.jpg&pid=hp&w=3840&h=2160&rs=1&c=4`,
          blob: new Blob([new Uint8Array(bytes)], { type: 'image/png' }), timestamp: Date.now()
        });
        transaction.oncomplete = () => { database.close(); resolve(); };
        transaction.onerror = () => reject(transaction.error);
      };
    });
  }, { cached, bytes: [...PIXEL_PNG] });
  await anchorPage.goto(extensionUrl('ntp/ntp.html'));
  await expect(anchorPage.locator('#wallpaperBg img')).toHaveAttribute('alt', cached.desc);
  await expect.poll(() => anchorPage.evaluate(() => JSON.parse(localStorage.getItem('echo_ntp_first_paint_v1'))?.wallpaper.id))
    .toBe(cached.id);

  await context.addInitScript(() => {
    if (!location.pathname.endsWith('/ntp/ntp.html')) return;
    const fetchOriginal = window.fetch.bind(window);
    const gate = new Promise(resolve => { window.releaseGallery = resolve; });
    window.fetch = async (...args) => {
      if (String(args[0]).includes('website/wallpaper-data.json')) {
        window.galleryHeld = true;
        await gate;
      }
      return fetchOriginal(...args);
    };
  });
  const newPages = [];
  try {
    for (let index = 0; index < 3; index += 1) {
      const page = await context.newPage();
      newPages.push(page);
      await page.goto(extensionUrl('ntp/ntp.html'));
      await expect(page.locator('#wallpaperBg img')).toBeVisible();
      await expect(page.locator('#wallpaperBg img')).toHaveAttribute('alt', cached.desc);
      expect(await page.evaluate(() => ({
        held: window.galleryHeld, history: wallpaperState.history.length,
        lowPoly: window.LowPolyBg.isInitialized
      }))).toEqual({ held: true, history: 0, lowPoly: false });
      if (index === 2) {
        await page.locator('#wpSetWallpaper').click();
        await expect.poll(() => page.evaluate(() => wallpaperState.settings.pinnedDate)).toBe(cached.date);
      }
      await page.evaluate(() => window.releaseGallery());
      await expect.poll(() => page.evaluate(() => wallpaperState.history.length)).toBeGreaterThan(0);
      await expect(page.locator('#wallpaperBg img')).toHaveAttribute('alt', cached.desc);
    }

    // An old pointer must not flash a wallpaper after the authoritative mode changes.
    await extension.setStorage('local', {
      echo_ntp_wallpaper_v2: { mode: 'off', blankMode: false, quality: '4k' }
    });
    const offPage = await context.newPage();
    newPages.push(offPage);
    await offPage.goto(extensionUrl('ntp/ntp.html'));
    await expect.poll(() => offPage.evaluate(() => window.galleryHeld)).toBe(true);
    await expect(offPage.locator('#wallpaperBg img')).toHaveCount(0);
    expect(await offPage.evaluate(() => window.LowPolyBg.isInitialized)).toBe(true);
    await offPage.evaluate(() => window.releaseGallery());
  } finally {
    for (const page of newPages) {
      if (!page.isClosed()) {
        await page.evaluate(() => window.releaseGallery?.()).catch(() => {});
        await page.close();
      }
    }
  }
});

for (const pinDuringDownload of [false, true]) {
  test(`shows the cached wallpaper first and ${pinDuringDownload ? 'preserves a new pin' : 'replaces it only after the new image loads'}`, async ({ extension }, testInfo) => {
    const { anchorPage, controlPage, context, extensionUrl } = extension;
    await extension.setStorage('local', {
      echo_ntp_trending: false,
      echo_ntp_wallpaper_v2: { mode: 'daily', blankMode: false, quality: '4k' }
    });
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const dateString = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const cached = { id: 'EchoCached', date: dateString(yesterday), desc: 'Cached fixture' };
    await controlPage.evaluate(async ({ cached, bytes }) => {
      localStorage.setItem('echo_bing_api_cache', JSON.stringify({ timestamp: 1, data: [cached] }));
      localStorage.setItem('echo_remote_wallpaper_cache', JSON.stringify({ timestamp: Date.now(), data: [] }));
      await new Promise((resolve, reject) => {
        const request = indexedDB.open('echo_wallpaper_cache', 1);
        request.onerror = () => reject(request.error);
        request.onupgradeneeded = () => request.result.createObjectStore('images', { keyPath: 'url' });
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction('images', 'readwrite');
          transaction.objectStore('images').put({
            url: `https://cn.bing.com/th?id=OHR.${cached.id}_UHD.jpg&rf=LaDigue_UHD.jpg&pid=hp&w=3840&h=2160&rs=1&c=4`,
            blob: new Blob([new Uint8Array(bytes)], { type: 'image/png' }),
            timestamp: Date.now()
          });
          transaction.oncomplete = () => { database.close(); resolve(); };
          transaction.onerror = () => reject(transaction.error);
        };
      });
    }, { cached, bytes: [...PIXEL_PNG] });
    let releaseApi;
    let releaseImage;
    let imageRequested = false;
    let apiRequested = false;
    const imageRequests = [];
    const apiGate = new Promise(resolve => { releaseApi = resolve; });
    const imageGate = new Promise(resolve => { releaseImage = resolve; });
    const pageErrors = [];
    anchorPage.on('pageerror', error => pageErrors.push(error.message));
    await context.route('**/website/wallpaper-data.json', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify([cached])
    }));
    await context.route('https://**/*', route => route.abort('internetdisconnected'));
    await context.route(BING_API_PATTERN, async route => {
      apiRequested = true;
      await apiGate;
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ images: [{ urlbase: '/th?id=OHR.EchoLatest', enddate: dateString(now).replaceAll('-', '') }] })
      });
    });
    await context.route(BING_IMAGE_PATTERN, async route => {
      imageRequests.push(route.request().url());
      if (!route.request().url().includes('EchoLatest')) return route.abort('internetdisconnected');
      imageRequested = true;
      await imageGate;
      await route.fulfill({ body: PIXEL_PNG, contentType: 'image/png' });
    });

    try {
      await anchorPage.addInitScript(() => {
        if (!location.pathname.endsWith('/ntp/ntp.html')) return;
        const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        let held = false;
        Object.defineProperty(HTMLImageElement.prototype, 'src', {
          ...descriptor,
          set(value) {
            if (!held && String(value).startsWith('blob:')) {
              held = true;
              window.releaseCachedDecode = () => descriptor.set.call(this, value);
            } else descriptor.set.call(this, value);
          }
        });
      });
      await anchorPage.goto(extensionUrl('ntp/ntp.html'));
      await expect.poll(() => anchorPage.evaluate(() => typeof window.releaseCachedDecode)).toBe('function');
      await expect.poll(() => apiRequested).toBe(true);
      await expect(anchorPage.locator('#wallpaperBg img')).toHaveCount(0);
      expect(imageRequests).toEqual([]);
      await anchorPage.evaluate(() => window.releaseCachedDecode());
      const image = anchorPage.locator('#wallpaperBg img');
      await expect(image).toBeVisible();
      await expect(image).toHaveAttribute('alt', cached.desc);
      await expect(anchorPage.locator('#wallpaperTitle')).toHaveText(cached.desc);
      await expect(anchorPage.locator('#sourceDailyCurrent')).toHaveText(cached.desc);
      await expect(anchorPage.locator('#sourceDailyCurrent')).toHaveClass(/visible/);
      const cachedSrc = await image.getAttribute('src');
      expect(imageRequests).toEqual([]);
      await anchorPage.screenshot({ path: testInfo.outputPath('cached-first.png') });

      releaseApi();
      await expect.poll(() => imageRequested).toBe(true);
      await expect(image).toHaveAttribute('src', cachedSrc);
      if (pinDuringDownload) {
        await anchorPage.locator('#wpSetWallpaper').click();
        await expect.poll(() => anchorPage.evaluate(() => wallpaperState.settings.pinnedDate)).toBe(cached.date);
      }
      releaseImage();
      await expect.poll(() => anchorPage.evaluate(() => wallpaperState.isWallpaperLoading)).toBe(false);
      await expect.poll(() => anchorPage.evaluate(() => wallpaperState.current?.id))
        .toBe(pinDuringDownload ? cached.id : 'EchoLatest');
      await expect(image).toBeVisible();
      expect(await image.evaluate(element => element.naturalWidth)).toBeGreaterThan(0);
      if (pinDuringDownload) await expect(image).toHaveAttribute('src', cachedSrc);
      else expect(await image.getAttribute('src')).not.toBe(cachedSrc);
      await expect(anchorPage.locator('#wallpaperTitle'))
        .toHaveText(pinDuringDownload ? cached.desc : '必应每日壁纸');
      if (!pinDuringDownload) {
        await expect(anchorPage.locator('#sourceDailyCurrent')).toHaveText('必应每日壁纸');
      }
      await anchorPage.screenshot({ path: testInfo.outputPath('refresh-finished.png') });
      expect(pageErrors).toEqual([]);
    } finally {
      releaseApi();
      releaseImage();
    }
  });
}

async function readCachedBingEntries(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('echo_wallpaper_cache', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('images', 'readonly');
      const getAll = transaction.objectStore('images').getAll();
      getAll.onerror = () => reject(getAll.error);
      getAll.onsuccess = () => resolve(getAll.result
        .filter(item => item.url?.startsWith('https://cn.bing.com/th?'))
        .map(item => ({ size: item.blob?.size || 0, url: item.url })));
    };
  }));
}

test('keeps warm random changes ready while metadata and one historical image are slow', async ({ extension }) => {
  const { controlPage, context } = extension;
  await extension.setStorage('local', {
    echo_ntp_trending: false,
    echo_ntp_wallpaper_v2: { mode: 'daily', blankMode: false, quality: '4k' }
  });
  const current = { id: 'WarmCurrent', date: '2099-01-01', desc: 'Current daily fixture' };
  await controlPage.evaluate(async ({ current, bytes }) => {
    localStorage.setItem('echo_bing_api_cache', JSON.stringify({ timestamp: Date.now(), data: [current] }));
    localStorage.setItem('echo_remote_wallpaper_cache', JSON.stringify({ timestamp: Date.now(), data: [] }));
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('echo_wallpaper_cache', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('images', { keyPath: 'url' });
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const transaction = database.transaction('images', 'readwrite');
        transaction.objectStore('images').put({
          url: `https://cn.bing.com/th?id=OHR.${current.id}_UHD.jpg&rf=LaDigue_UHD.jpg&pid=hp&w=3840&h=2160&rs=1&c=4`,
          blob: new Blob([new Uint8Array(bytes)], { type: 'image/png' }), timestamp: Date.now()
        });
        transaction.oncomplete = () => { database.close(); resolve(); };
        transaction.onerror = () => reject(transaction.error);
      };
    });
  }, { current, bytes: [...PIXEL_PNG] });
  let releaseApi;
  let releaseSlow;
  let slowUrl;
  let apiRequested = false;
  let cancelledSlow = false;
  const apiGate = new Promise(resolve => { releaseApi = resolve; });
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  const foregroundFetches = [];
  context.on('request', request => {
    if (BING_IMAGE_PATTERN.test(request.url()) && request.resourceType() === 'fetch') foregroundFetches.push(request.url());
  });
  context.on('requestfailed', request => {
    if (request.url() === slowUrl) cancelledSlow = true;
  });
  await context.route('https://**/*', route => route.abort('internetdisconnected'));
  await context.route(BING_API_PATTERN, async route => {
    apiRequested = true;
    await apiGate;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      images: [{ urlbase: '/th?id=OHR.WarmCurrent', enddate: '20990101' }]
    }) });
  });
  await context.route(BING_IMAGE_PATTERN, async route => {
    if (!slowUrl) {
      slowUrl = route.request().url();
      await slowGate;
    }
    await route.fulfill({ contentType: 'image/png', body: PIXEL_PNG });
  });
  try {
    const page = await extension.openExtensionPage('ntp/ntp.html');
    const themeWarnings = [];
    page.on('console', message => {
      if (/无法提取壁纸主题|无法计算壁纸亮度/.test(message.text())) themeWarnings.push(message.text());
    });
    await expect(page.locator('#wallpaperBg img')).toHaveAttribute('alt', current.desc);
    await expect.poll(() => apiRequested).toBe(true);
    await expect.poll(() => page.evaluate(() => [...wallpaperState.preloadedImages.values()]
      .filter(image => image.complete && image.naturalWidth > 0).length)).toBeGreaterThanOrEqual(4);
    const slowImage = await page.evaluateHandle(url => wallpaperState.preloadedImages.get(url), slowUrl);
    expect(await slowImage.evaluate(image => image.complete)).toBe(false);
    for (let index = 0; index < 4; index += 1) {
      const ready = await page.evaluate(() => [...wallpaperState.preloadedImages.entries()]
        .find(([, image]) => image.complete && image.naturalWidth > 0)?.[1].wpData.id);
      expect(ready).toBeTruthy();
      await page.locator('#wpRandom').click();
      if (index === 0) {
        expect(await page.locator('#wallpaperInfoWrapper').evaluate(element =>
          element.classList.contains('expanded'))).toBe(true);
      }
      await expect.poll(() => page.evaluate(() => wallpaperState.current.id)).toBe(ready);
      const description = await page.evaluate(() => wallpaperState.current.desc);
      await expect(page.locator('#wallpaperTitle')).toHaveText(description);
      await expect(page.locator('#sourceDailyCurrent')).toHaveText(description);
      expect(await slowImage.evaluate((image, url) => image === wallpaperState.preloadedImages.get(url), slowUrl)).toBe(true);
    }
    expect(foregroundFetches).toEqual([]);
    expect(cancelledSlow).toBe(false);
    expect(themeWarnings).toEqual([]);
  } finally {
    releaseApi();
    releaseSlow();
  }
});

async function waitForWallpaper(page, diagnostics) {
  try {
    await expect(page.locator('#wallpaperBg img')).toBeVisible({ timeout: 15_000 });
  } catch (error) {
    const state = await page.evaluate(() => {
      try {
        return {
          bodyClass: document.body.className,
          current: typeof wallpaperState === 'undefined' ? null : wallpaperState.current,
          historyLength: typeof wallpaperState === 'undefined' ? null : wallpaperState.history.length,
          loading: typeof wallpaperState === 'undefined' ? null : wallpaperState.isWallpaperLoading,
          mode: typeof wallpaperState === 'undefined' ? null : wallpaperState.settings.mode
        };
      } catch (stateError) {
        return { stateError: stateError.message };
      }
    });
    throw new Error(`${error.message}\nNTP state: ${JSON.stringify(state)}\nDiagnostics: ${diagnostics.join('\n')}`);
  }
}

test('restores a wallpaper from IndexedDB while external requests are offline', async ({ extension }) => {
  const { anchorPage, context, extensionUrl } = extension;
  await extension.setStorage('local', {
    echo_ntp_trending: false,
    echo_ntp_wallpaper_v2: { mode: 'daily', blankMode: false, quality: '4k' }
  });
  let imageRequests = 0;
  const diagnostics = [];
  anchorPage.on('console', message => diagnostics.push(`console:${message.type()}:${message.text()}`));
  anchorPage.on('pageerror', error => diagnostics.push(`pageerror:${error.message}`));
  anchorPage.on('requestfailed', request => diagnostics.push(
    `requestfailed:${request.url()}:${request.failure()?.errorText || 'unknown'}`
  ));

  await context.route(BING_API_PATTERN, route => route.fulfill({
    body: JSON.stringify({ images: [] }),
    contentType: 'application/json',
    status: 200
  }));
  await context.route('https://www.echoextension.com/**', route => route.abort('internetdisconnected'));
  await context.route(BING_IMAGE_PATTERN, route => {
    imageRequests += 1;
    return route.fulfill({
      body: PIXEL_PNG,
      headers: { 'Cache-Control': 'no-store' },
      contentType: 'image/png',
      status: 200
    });
  });

  await anchorPage.goto(extensionUrl('ntp/ntp.html'));
  await waitForWallpaper(anchorPage, diagnostics);
  await expect.poll(async () => (await readCachedBingEntries(anchorPage)).length, {
    message: '等待网络壁纸写入 IndexedDB'
  }).toBeGreaterThan(0);
  expect(imageRequests).toBeGreaterThan(0);
  const cached = await readCachedBingEntries(anchorPage);
  expect(cached[0].size).toBeGreaterThan(0);

  await context.unroute(BING_IMAGE_PATTERN);
  await context.setOffline(true);
  const offlinePage = await context.newPage();
  try {
    await offlinePage.goto(extensionUrl('ntp/ntp.html'));
    await waitForWallpaper(offlinePage, diagnostics);
    await expect.poll(async () => (await readCachedBingEntries(offlinePage)).length).toBe(cached.length);
  } finally {
    await context.setOffline(false);
  }
});
