export async function openOptionalOnboardingDetails(page) {
  const details = page.locator("#onboardingMoreDetails");
  if (!(await details.evaluate(element => element.open))) {
    await details.locator("summary").click();
  }
  await page.locator("#websiteInput").waitFor({ state: "visible" });
}

export async function fillOptionalOnboardingWebsite(page, website) {
  await openOptionalOnboardingDetails(page);
  await page.locator("#websiteInput").fill(website);
}

export async function reloadHydrated(page) {
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForFunction(() => hostedModelHydrated);
  await page.evaluate(async () => { await Promise.resolve(hostedModelSaveChain).catch(() => {}); });
}

export async function waitForCompletedOnboarding(page) {
  try {
    await page.waitForFunction(() => Boolean(model?.onboarding?.complete)
      && !document.body.classList.contains("onboarding-scene"), null, { timeout: 15000 });
  } catch {
    await reloadHydrated(page);
  }
  await page.waitForFunction(() => Boolean(model?.onboarding?.complete)
    && !document.body.classList.contains("onboarding-scene"));
  await page.evaluate(async () => { await Promise.resolve(hostedModelSaveChain).catch(() => {}); });
}
