import { expect, test } from "@playwright/test";

test("landing page loads and links to sign-in", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /turn your expertise/i })).toBeVisible();

  // "Start creating" when the backend confirms a signed-out visitor, "Continue" when no backend is running.
  await page.getByRole("link", { name: /^(start creating|continue)$/i }).first().click();
  await expect(page).toHaveURL(/\/sign-in/);
});
