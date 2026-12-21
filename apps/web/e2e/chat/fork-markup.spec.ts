import { expect, test } from "@playwright/test";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

test("marking the second image prepares an unsent reply", async ({ page }, testInfo) => {
  test.skip(process.env.VITE_FORK_MARKUP !== "1", "Enable markup in the web build and test lane");
  await signup(page, `markup-${Date.now()}@rakazo.test`, "password12", "Image Viewer");
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /Message/ });
  await expect(composer).toBeVisible();
  const images = await page.evaluate(() =>
    ["lightblue", "wheat"].map((color) => {
      const canvas = document.createElement("canvas");
      canvas.width = 800;
      canvas.height = 480;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 800, 480);
      ctx.fillStyle = "midnightblue";
      ctx.fillRect(300, 160, 200, 160);
      return canvas.toDataURL().split(",")[1]!;
    }),
  );
  await page.locator('input[type="file"]').setInputFiles(
    images.map((data, index) => ({
      name: `picture-${index}.png`,
      mimeType: "image/png",
      buffer: Buffer.from(data, "base64"),
    })),
  );
  await expect(page.getByRole("button", { name: "Remove picture-1.png" })).toBeVisible();
  await composer.fill("Two pictures");
  await composer.press("Enter");
  await page.getByRole("button", { name: "Show picture-0.png" }).waitFor();
  await composer.fill("Keep this draft");
  await page.getByRole("button", { name: "Show picture-0.png" }).click();
  await page.getByRole("button", { name: "Next image" }).click();
  await page.getByRole("button", { name: "Markup" }).click();
  await page.getByRole("button", { name: "Arrow", exact: true }).click();
  const box = await page.getByRole("dialog").locator("canvas").boundingBox();
  if (!box) throw new Error("Missing canvas");
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.38, box.y + box.height * 0.4);
  await page.mouse.up();
  await captureScreenshot(page, testInfo, "fork-markup");
  await page.getByRole("button", { name: "Reply with markup" }).click();
  await expect(page.getByRole("button", { name: "Remove picture-1-markup.png" })).toBeVisible();
  await expect(page.getByTestId("reply-chip")).toContainText("Two pictures");
  await expect(composer).toHaveValue("Keep this draft");
});
