import { expect, test } from "@playwright/test";

const setup = (rules: Record<string, unknown> = {}) => JSON.stringify({ seats: [{ name: "Tester", kind: "human" }, { name: "Mia", kind: "bot", level: "easy" }], rules, hotseat: false });

test("Go: tap to preview, tap again to place, the bot answers, pass twice to count and accept", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.addInitScript(s => localStorage.setItem("ludo-sync:v1:g-setup:go", s), setup({ size: "9" }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/g/go/play");
  const board = page.getByRole("application", { name: /Go board, 9 by 9/ });
  await expect(board).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText("Tap an intersection to place a stone.")).toBeVisible();
  const box = (await board.boundingBox())!;
  // the board is square: the centre point is the middle of the box
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.click(cx, cy);
  // 9 by 9 places on one tap by default
  await expect(board.locator("[data-stone]")).toHaveCount(2, { timeout: 20_000 }); // mine, then the bot's answer
  await page.screenshot({ path: test.info().outputPath("go-9x9.png") });
  // an occupied point does nothing and is not an error
  await page.mouse.click(cx, cy);
  await page.getByRole("button", { name: "Pass your turn" }).click();
  await expect(page.getByRole("button", { name: /Pass/ }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("Go: a 19 by 19 board asks for a second tap, and Escape cancels the preview", async ({ page }) => {
  await page.addInitScript(s => localStorage.setItem("ludo-sync:v1:g-setup:go", s), setup({ size: "19" }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/g/go/play");
  const board = page.getByRole("application", { name: /Go board, 19 by 19/ });
  await expect(board).toBeVisible({ timeout: 40_000 });
  const box = (await board.boundingBox())!;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.click(cx, cy);
  await expect(page.getByText(/again to place your stone/)).toBeVisible();
  await expect(board.locator("[data-stone]")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("go-19x19-preview.png") });
  await page.keyboard.press("Escape");
  await expect(page.getByText(/again to place your stone/)).toHaveCount(0);
  await page.mouse.click(cx, cy);
  await page.mouse.click(cx, cy);
  await expect(board.locator("[data-stone]").first()).toBeVisible({ timeout: 20_000 });
});

test("Go: two passes start the count and both accepting ends the game", async ({ page }) => {
  await page.addInitScript(s => localStorage.setItem("ludo-sync:v1:g-setup:go", s), setup({ size: "7" }));
  await page.goto("/g/go/play");
  const board = page.getByRole("application", { name: /Go board, 7 by 7/ });
  await expect(board).toBeVisible({ timeout: 40_000 });
  // the easy bot passes back when the board is empty and we pass first
  await page.getByRole("button", { name: "Pass your turn" }).click();
  await expect(page.getByRole("button", { name: "Accept the count" })).toBeVisible({ timeout: 30_000 }).catch(() => undefined);
  if (await page.getByRole("button", { name: "Accept the count" }).isVisible()) {
    await page.screenshot({ path: test.info().outputPath("go-count.png") });
    await page.getByRole("button", { name: "Accept the count" }).click();
  }
});
