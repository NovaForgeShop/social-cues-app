import { expect, test, type Page } from '@playwright/test';
import { fillOptionalOnboardingWebsite, waitForCompletedOnboarding } from '../scripts/browser-onboarding-helpers.mjs';

const reconnectPlatforms = [
  { id: 'instagram', name: 'Instagram', providerAccountId: '178414000000001', patch: { lastTokenError: 'token invalid' } },
  { id: 'youtube', name: 'YouTube', providerAccountId: 'UCreconnectyt01', patch: { refreshError: 'invalid_grant' } },
  { id: 'x', name: 'X', providerAccountId: '441122334455', patch: { refreshError: 'refresh failed' } },
  { id: 'tiktok', name: 'TikTok', providerAccountId: 'tiktok-reconnect-1', patch: { tokenExpiresAt: '2020-01-01T00:00:00.000Z' } },
  { id: 'bluesky', name: 'Bluesky', providerAccountId: 'did:plc:reconnect1', patch: { needsReconnect: true } },
  { id: 'mastodon', name: 'Mastodon', providerAccountId: 'mastodon-reconnect-1', patch: { needsReconnect: true } },
  { id: 'etsy', name: 'Etsy', providerAccountId: '123456789', patch: { refreshError: 'refresh failed' } },
  { id: 'patreon', name: 'Patreon', providerAccountId: 'patreon-reconnect-1', patch: { tokenValid: false } },
  { id: 'linkedin', name: 'LinkedIn', providerAccountId: 'linkedin-reconnect-1', patch: { status: 'deauthorized', connectedAt: '2026-01-01T00:00:00.000Z', tokenStored: false } },
  { id: 'woocommerce', name: 'WooCommerce', providerAccountId: 'https://reconnect.example', patch: { refreshError: 'refresh failed' } }
];

async function signInFreshWorkspace(page: Page, stamp: number) {
  await page.goto('/portal?mode=create&stay=1');
  await page.locator('#nameInput').fill(`Reconnect ${stamp}`);
  await page.locator('#emailInput').fill(`barton.cory.m+reconnect-${stamp}@gmail.com`);
  await page.locator('#passwordInput').fill(`Reconnect-${stamp}!`);
  await Promise.all([
    page.waitForURL(/\/app(?:[?#]|$)/, { timeout: 10_000 }),
    page.locator('#createBtn').click()
  ]);
  await expect(page.locator('#onboarding')).toBeVisible();
  await page.locator('#businessNameInput').fill('Reconnect Test Brand');
  await fillOptionalOnboardingWebsite(page, 'https://socialcuesapp.com');
  for (const platform of ['facebook', 'instagram', 'youtube', 'x', 'tiktok', 'bluesky', 'mastodon']) {
    const box = page.locator(`[data-onboarding-platform][value="${platform}"]`);
    if (await box.count()) await box.check();
  }
  await page.locator('#completeOnboarding').click();
  await waitForCompletedOnboarding(page);
}

test('reconnect recovery, OAuth return, empty states, and provider outages stay actionable', async ({ page }) => {
  test.skip(!process.env.E2E_USE_LOCAL_SERVER, 'Reconnect recovery runs against the isolated local alpha only.');
  const stamp = Date.now();
  await signInFreshWorkspace(page, stamp);

  await page.locator('#nav [data-view="accounts"]').click();
  await expect(page.locator('#accounts')).toBeVisible();
  await expect(page.locator('[data-account-lane="facebook"]').first()).toContainText(/Connect/i);
  await expect(page.locator('[data-account-lane="instagram"]').first()).toContainText(/Connect/i);
  await expect(page.locator('[data-account-lane="facebook"]').first()).not.toContainText(/needs reconnect|Reconnect Meta|instagram_business_basic/i);
  await expect(page.locator('[data-account-lane="instagram"]').first()).not.toContainText(/instagram_business_basic|instagram_business_content_publish/i);
  await page.locator('#nav [data-view="dashboard"]').click();
  await expect(page.locator('#dashboardAudienceDigest')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect an account' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect a store' })).toBeVisible();
  await page.locator('#nav [data-view="responses"]').click();
  await expect(page.locator('#responsesEmptyState [data-empty-connect="responses"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect an account' })).toBeVisible();

  await page.evaluate(platforms => {
    const now = new Date().toISOString();
    model.connectedAccounts = platforms.map((platform, index) => ({
      id: `reconnect-${platform.id}-${index + 1}`,
      platform: platform.id,
      name: `${platform.name} saved`,
      handle: `${platform.id}-saved`,
      providerAccountId: platform.providerAccountId,
      status: platform.patch.status || 'connected',
      connectedAt: platform.patch.connectedAt || now,
      tokenStored: platform.patch.tokenStored !== false,
      credential: platform.patch.tokenStored === false ? null : { stored: true },
      identityVerified: true,
      ...platform.patch
    }));
    render();
  }, reconnectPlatforms);

  await page.locator('#nav [data-view="accounts"]').click();
  for (const platform of reconnectPlatforms) {
    const card = page.locator(`[data-account-lane="${platform.id}"]`).first();
    await expect(card).toBeVisible();
    const button = card.getByRole('button', { name: new RegExp(`Reconnect ${platform.name}`) });
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    await expect(button).toHaveAttribute('data-route', /\/api\/oauth\/.+\/start/);
  }
  const accountsText = await page.locator('#accounts').innerText();
  expect(accountsText).not.toMatch(/missing-token|needs-reconnect|invalid_grant|Missing env|_SECRET|_APP_ID/);

  await page.locator('#nav [data-view="dashboard"]').click();
  await expect(page.locator('#connectionAttention')).toBeVisible();
  await expect(page.locator('#connectionAttention')).toContainText(/need to be reconnected/i);
  await page.locator('#connectionAttention').getByRole('button', { name: 'Reconnect YouTube' }).click();
  await expect(page.locator('#accounts')).toBeVisible();
  await expect(page.locator('[data-account-lane="youtube"][data-reconnect-focus="true"]')).toBeVisible();

  await page.goto('/app?oauth_provider=x&oauth_status=error');
  await expect(page.locator('#appResult')).toBeVisible();
  await expect(page.locator('#appResult')).toContainText(/wasn't connected/i);
  await expect(page.locator('#appResultAction')).toBeVisible();
  await expect(page.locator('#appResultAction')).toContainText(/Reconnect X/i);

  await page.goto('/app?oauth_provider=x&oauth_status=connected');
  await expect(page.locator('#appResult')).toContainText(/X connected/i);

  await page.route('**/api/youtube/comments/reply', async route => {
    await route.fulfill({
      status: 429,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'X API 429', status: 429 })
    });
  });
  await page.evaluate(() => {
    showFriendlyProviderResult('YouTube reply failed', 429, { error: 'X API 429', status: 429 }, 'YouTube');
  });
  await expect(page.locator('#appResult')).toContainText(/limiting requests right now/i);
  expect(await page.locator('body').innerText()).not.toMatch(/\b429\b|API 5\d\d/);

  await page.evaluate(() => {
    showFriendlyProviderResult('YouTube reply failed', 503, { error: 'YouTube API 503', status: 503 }, 'YouTube');
  });
  await expect(page.locator('#appResult')).toContainText(/isn't responding right now/i);
  expect(await page.locator('body').innerText()).not.toMatch(/\b429\b|API 5\d\d/);
});
