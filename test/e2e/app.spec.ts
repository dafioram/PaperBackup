import { test, expect } from "@playwright/test";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs/promises";

const SAMPLE_TEXT = "The paper backup survives a torn corner or a lost page, as long as enough tiles are readable.";

test.describe("Paper Backup app (real browser, real UI)", () => {
  test("encode -> download PNG -> decode round trip through the actual UI", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("h1")).toHaveText("Paper Backup");

    // --- Encode ---
    await page.fill("#enc-title", "E2E test document");
    await page.fill("#enc-text", SAMPLE_TEXT);

    // Robust profile keeps this test fast (fewer, larger tiles).
    await page.locator('input[name="enc-profile"][value="robust"]').check();

    await expect(page.locator("#enc-estimate .stat .value").first()).not.toHaveText("0 B");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      (async () => {
        await page.click("#enc-generate");
        await page.waitForSelector(".page-card img");
        await page.click(".page-card-footer a");
      })(),
    ]);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper-backup-e2e-"));
    const pngPath = path.join(tmpDir, "page.png");
    await download.saveAs(pngPath);

    // --- Decode ---
    await page.click("#tab-decode");
    await page.setInputFiles("#dec-files", pngPath);
    await page.click("#dec-decode");

    await expect(page.locator("#dec-status")).toContainText("Decoded successfully", { timeout: 15_000 });
    await expect(page.locator("#dec-result-text")).toHaveText(SAMPLE_TEXT);
  });

  test("encrypted document round trip, and wrong passphrase is rejected", async ({ page }) => {
    await page.goto("/");

    await page.fill("#enc-title", "Encrypted E2E test");
    await page.fill("#enc-text", SAMPLE_TEXT);
    await page.locator('input[name="enc-profile"][value="robust"]').check();
    await page.check("#enc-encrypt");
    await page.fill("#enc-passphrase", "correct-horse-battery-staple");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      (async () => {
        await page.click("#enc-generate");
        await page.waitForSelector(".page-card img");
        await page.click(".page-card-footer a");
      })(),
    ]);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper-backup-e2e-"));
    const pngPath = path.join(tmpDir, "page.png");
    await download.saveAs(pngPath);

    await page.click("#tab-decode");
    await page.setInputFiles("#dec-files", pngPath);

    // wrong passphrase first
    await page.fill("#dec-passphrase", "not-the-right-passphrase");
    await page.click("#dec-decode");
    await expect(page.locator("#dec-status")).toContainText("Wrong passphrase", { timeout: 15_000 });

    // correct passphrase
    await page.fill("#dec-passphrase", "correct-horse-battery-staple");
    await page.click("#dec-decode");
    await expect(page.locator("#dec-status")).toContainText("Decoded successfully", { timeout: 15_000 });
    await expect(page.locator("#dec-result-text")).toHaveText(SAMPLE_TEXT);
  });

  test("PDF download also decodes correctly", async ({ page }) => {
    await page.goto("/");
    await page.fill("#enc-text", SAMPLE_TEXT);
    await page.locator('input[name="enc-profile"][value="robust"]').check();

    const [pdfDownload] = await Promise.all([
      page.waitForEvent("download"),
      (async () => {
        await page.click("#enc-generate");
        await page.waitForSelector('a[download$=".pdf"]');
        await page.click('a[download$=".pdf"]');
      })(),
    ]);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper-backup-e2e-"));
    const pdfPath = path.join(tmpDir, "doc.pdf");
    await pdfDownload.saveAs(pdfPath);

    await page.click("#tab-decode");
    await page.setInputFiles("#dec-files", pdfPath);
    await page.click("#dec-decode");

    await expect(page.locator("#dec-status")).toContainText("Decoded successfully", { timeout: 20_000 });
    await expect(page.locator("#dec-result-text")).toHaveText(SAMPLE_TEXT);
  });

  test("hex input mode round-trips back to the exact same bytes, shown as hex on decode", async ({ page }) => {
    await page.goto("/");

    const hexInput = "48656c6c6f2c20776f726c642100ff7f80"; // arbitrary bytes, including 0x00 and non-UTF8-safe values
    await page.locator('input[name="enc-mode"][value="hex"]').check();
    await expect(page.locator("#enc-text-label")).toHaveText("Hex to back up");
    await page.fill("#enc-text", hexInput);
    await page.locator('input[name="enc-profile"][value="robust"]').check();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      (async () => {
        await page.click("#enc-generate");
        await page.waitForSelector(".page-card img");
        await page.click(".page-card-footer a");
      })(),
    ]);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper-backup-e2e-"));
    const pngPath = path.join(tmpDir, "page.png");
    await download.saveAs(pngPath);

    await page.click("#tab-decode");
    await page.setInputFiles("#dec-files", pngPath);
    await page.click("#dec-decode");

    await expect(page.locator("#dec-status")).toContainText("Decoded successfully", { timeout: 15_000 });
    // Binary content with no filename decodes to a hex readout, not the text box.
    await expect(page.locator("#dec-result-hex")).toHaveText(hexInput);
  });

  test("a real file upload round-trips with its filename intact, offered as a download", async ({ page }) => {
    await page.goto("/");

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paper-backup-e2e-"));
    const uploadPath = path.join(tmpDir, "notes.bin");
    const fileBytes = Buffer.from([1, 2, 3, 4, 250, 251, 252, 0, 0, 42]);
    await fs.writeFile(uploadPath, fileBytes);

    await page.locator('input[name="enc-mode"][value="file"]').check();
    await page.setInputFiles("#enc-file", uploadPath);
    await page.locator('input[name="enc-profile"][value="robust"]').check();
    await expect(page.locator("#enc-estimate .stat .value").first()).toHaveText(`${fileBytes.length} B`);

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      (async () => {
        await page.click("#enc-generate");
        await page.waitForSelector(".page-card img");
        await page.click(".page-card-footer a");
      })(),
    ]);
    const pngPath = path.join(tmpDir, "page.png");
    await download.saveAs(pngPath);

    await page.click("#tab-decode");
    await page.setInputFiles("#dec-files", pngPath);
    await page.click("#dec-decode");

    await expect(page.locator("#dec-status")).toContainText("Decoded successfully", { timeout: 15_000 });
    await expect(page.locator("#dec-download")).toHaveText('Download as "notes.bin"');
  });
});
