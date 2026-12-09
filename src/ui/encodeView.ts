import { DENSITY_PROFILES, PAGE_SIZES, estimateEncodePlan, computeTileRobustness } from "../core/density";
import { encodeDocument, estimateEnvelopeSize, type ContentInput } from "../core/encode";
import { renderPage, mmToPx, type Canvas2DLike } from "../core/render";
import { renderCalibrationPage, CALIBRATION_DPI } from "../core/calibration";
import { buildPdf } from "../core/pdfExport";
import { ENCRYPTION_OVERHEAD_BYTES } from "../core/crypto";
import { parseHex, parseBase64 } from "../core/binaryEncodings";
import type { DensityProfile, PageSizeMm } from "../core/types";

type Mode = "text" | "hex" | "base64" | "file";

interface ModeConfig {
  label: string;
  placeholder: string;
  hint: string;
}

const MODE_CONFIG: Record<Exclude<Mode, "file">, ModeConfig> = {
  text: { label: "Text to back up", placeholder: "Paste or type the text you want on paper\u2026", hint: "" },
  hex: {
    label: "Hex to back up",
    placeholder: "e.g. 48656c6c6f2c20776f726c6421",
    hint: "Whitespace/newlines are ignored. Must be an even number of 0-9/a-f digits - e.g. the output of `xxd -p`.",
  },
  base64: {
    label: "Base64 to back up",
    placeholder: "e.g. SGVsbG8sIHdvcmxkIQ==",
    hint: "Whitespace/newlines are ignored. Standard base64 alphabet (A-Z a-z 0-9 + /) with = padding.",
  },
};

type ContentResult = { content: ContentInput; byteLength: number } | { error: string | null };

export function renderEncodeView(container: HTMLElement): void {
  container.innerHTML = `
    <div class="panel">
      <div class="field">
        <label for="enc-title">Document title</label>
        <input type="text" id="enc-title" placeholder="Untitled document" maxlength="80" />
        <span class="hint">Printed on every page so a loose sheet can be identified later.</span>
      </div>

      <div class="field">
        <label>Content type</label>
        <div class="button-row" id="enc-mode-row">
          <label class="mode-option"><input type="radio" name="enc-mode" value="text" checked /> Text</label>
          <label class="mode-option"><input type="radio" name="enc-mode" value="hex" /> Hex</label>
          <label class="mode-option"><input type="radio" name="enc-mode" value="base64" /> Base64</label>
          <label class="mode-option"><input type="radio" name="enc-mode" value="file" /> File</label>
        </div>
      </div>

      <div class="field" id="enc-text-field">
        <label for="enc-text" id="enc-text-label">Text to back up</label>
        <textarea id="enc-text" placeholder="Paste or type the text you want on paper&hellip;"></textarea>
        <span class="hint" id="enc-text-hint"></span>
      </div>

      <div class="field" id="enc-file-field" hidden>
        <label for="enc-file">File to back up</label>
        <input type="file" id="enc-file" />
        <span class="hint">Any file type. Larger files need more pages - check the estimate below before printing.</span>
      </div>

      <div class="checkbox-row">
        <input type="checkbox" id="enc-encrypt" />
        <label for="enc-encrypt">Encrypt with a passphrase</label>
      </div>
      <div class="field" id="enc-passphrase-field" hidden>
        <label for="enc-passphrase">Passphrase</label>
        <input type="password" id="enc-passphrase" autocomplete="new-password" />
        <span class="hint">There is no password recovery. If you lose this passphrase, the pages can't be decrypted.</span>
      </div>

      <div class="field">
        <label>Print quality</label>
        <div class="profile-options" id="enc-profile-options"></div>
      </div>

      <div class="row">
        <div class="field">
          <label for="enc-pagesize">Page size</label>
          <select id="enc-pagesize"></select>
        </div>
      </div>

      <div class="estimate" id="enc-estimate"></div>
      <div id="enc-robustness" class="hint" style="line-height:1.6;"></div>

      <div class="button-row">
        <button class="primary" id="enc-generate">Generate pages</button>
        <button class="secondary" id="enc-calibration">Generate density test sheet</button>
      </div>

      <div id="enc-status"></div>
      <div class="pages-gallery" id="enc-gallery"></div>
    </div>
  `;

  const titleInput = container.querySelector<HTMLInputElement>("#enc-title")!;
  const modeRow = container.querySelector<HTMLDivElement>("#enc-mode-row")!;
  const textField = container.querySelector<HTMLDivElement>("#enc-text-field")!;
  const textLabel = container.querySelector<HTMLLabelElement>("#enc-text-label")!;
  const textArea = container.querySelector<HTMLTextAreaElement>("#enc-text")!;
  const textHint = container.querySelector<HTMLSpanElement>("#enc-text-hint")!;
  const fileField = container.querySelector<HTMLDivElement>("#enc-file-field")!;
  const fileInput = container.querySelector<HTMLInputElement>("#enc-file")!;
  const encryptCheckbox = container.querySelector<HTMLInputElement>("#enc-encrypt")!;
  const passphraseField = container.querySelector<HTMLDivElement>("#enc-passphrase-field")!;
  const passphraseInput = container.querySelector<HTMLInputElement>("#enc-passphrase")!;
  const profileOptionsEl = container.querySelector<HTMLDivElement>("#enc-profile-options")!;
  const pageSizeSelect = container.querySelector<HTMLSelectElement>("#enc-pagesize")!;
  const estimateEl = container.querySelector<HTMLDivElement>("#enc-estimate")!;
  const robustnessEl = container.querySelector<HTMLDivElement>("#enc-robustness")!;
  const generateBtn = container.querySelector<HTMLButtonElement>("#enc-generate")!;
  const calibrationBtn = container.querySelector<HTMLButtonElement>("#enc-calibration")!;
  const statusEl = container.querySelector<HTMLDivElement>("#enc-status")!;
  const galleryEl = container.querySelector<HTMLDivElement>("#enc-gallery")!;

  let selectedFile: { bytes: Uint8Array; name: string } | null = null;
  let estimateSeq = 0;

  for (const profile of Object.values(DENSITY_PROFILES)) {
    const label = document.createElement("label");
    label.className = "profile-option";
    label.innerHTML = `
      <input type="radio" name="enc-profile" value="${profile.id}" ${profile.id === "standard" ? "checked" : ""} />
      <span>
        <span class="name">${profile.label}</span>
        <span class="desc">${profile.description}</span>
      </span>
    `;
    profileOptionsEl.appendChild(label);
  }

  for (const page of Object.values(PAGE_SIZES)) {
    const opt = document.createElement("option");
    opt.value = page.id;
    opt.textContent = page.label;
    pageSizeSelect.appendChild(opt);
  }

  function selectedProfile(): DensityProfile {
    const value = container.querySelector<HTMLInputElement>('input[name="enc-profile"]:checked')!.value;
    return DENSITY_PROFILES[value as DensityProfile["id"]];
  }
  function selectedPage(): PageSizeMm {
    return PAGE_SIZES[pageSizeSelect.value as PageSizeMm["id"]];
  }
  function selectedMode(): Mode {
    return container.querySelector<HTMLInputElement>('input[name="enc-mode"]:checked')!.value as Mode;
  }

  function updateModeUI(): void {
    const mode = selectedMode();
    if (mode === "file") {
      textField.hidden = true;
      fileField.hidden = false;
    } else {
      textField.hidden = false;
      fileField.hidden = true;
      const cfg = MODE_CONFIG[mode];
      textLabel.textContent = cfg.label;
      textArea.placeholder = cfg.placeholder;
      textHint.textContent = cfg.hint;
    }
    void updateEstimate();
  }
  modeRow.addEventListener("change", updateModeUI);

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) {
      selectedFile = null;
    } else {
      const buf = await file.arrayBuffer();
      selectedFile = { bytes: new Uint8Array(buf), name: file.name };
    }
    void updateEstimate();
  });

  function tryGetContent(): ContentResult {
    const mode = selectedMode();
    if (mode === "file") {
      if (!selectedFile) return { error: null };
      return {
        content: { kind: "binary", bytes: selectedFile.bytes, filename: selectedFile.name },
        byteLength: selectedFile.bytes.length,
      };
    }
    if (mode === "text") {
      const text = textArea.value;
      return { content: { kind: "text", text }, byteLength: new TextEncoder().encode(text).length };
    }
    const raw = textArea.value;
    if (raw.trim().length === 0) return { error: null };
    try {
      const bytes = mode === "hex" ? parseHex(raw) : parseBase64(raw);
      return { content: { kind: "binary", bytes }, byteLength: bytes.length };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  async function updateEstimate(): Promise<void> {
    const seq = ++estimateSeq;
    const parsed = tryGetContent();
    if ("error" in parsed) {
      estimateEl.innerHTML = "";
      robustnessEl.innerHTML = parsed.error ? `<span style="color:var(--alert)">${escapeHtml(parsed.error)}</span>` : "";
      generateBtn.disabled = true;
      return;
    }

    const { envelopeBytes, stats } = await estimateEnvelopeSize(parsed.content, true);
    if (seq !== estimateSeq) return; // superseded by newer keystroke

    const overhead = encryptCheckbox.checked ? ENCRYPTION_OVERHEAD_BYTES : 0;
    const totalPayloadLength = envelopeBytes + overhead;
    const plan = estimateEncodePlan(totalPayloadLength, selectedProfile(), selectedPage());
    const redundancyPct = plan.totalDataShards > 0 ? Math.round((plan.totalParityShards / plan.totalDataShards) * 100) : 0;

    const savedPct =
      stats.compressed && stats.rawBytes > 0
        ? Math.round(((stats.rawBytes - stats.storedBytes) / stats.rawBytes) * 100)
        : 0;
    const sizeStat = stats.compressed
      ? `<div class="stat"><span class="value">${stats.storedBytes.toLocaleString()} B</span><span class="label">compressed from ${stats.rawBytes.toLocaleString()} B (${savedPct}% saved)</span></div>`
      : `<div class="stat"><span class="value">${parsed.byteLength.toLocaleString()} B</span><span class="label">input data</span></div>`;

    estimateEl.innerHTML = `
      ${sizeStat}
      <div class="stat"><span class="value">${plan.pageCount}</span><span class="label">page${plan.pageCount === 1 ? "" : "s"}</span></div>
      <div class="stat"><span class="value">${plan.totalShards}</span><span class="label">QR tiles (${plan.totalDataShards} data + ${plan.totalParityShards} parity)</span></div>
      <div class="stat"><span class="value">${redundancyPct}%</span><span class="label">redundancy</span></div>
    `;
    generateBtn.disabled = parsed.byteLength === 0;

    const profile = selectedProfile();
    const r = computeTileRobustness(profile);
    const largeDocWarning =
      plan.pageCount > 50
        ? ` <strong style="color:var(--alert)">${plan.pageCount} pages is a lot to print and re-scan - consider whether all of this needs to be on paper.</strong>`
        : "";
    robustnessEl.innerHTML = `
      Each tile: <strong>${r.moduleCount}&times;${r.moduleCount}</strong> modules, about <strong>${r.moduleSizeMm.toFixed(2)}mm</strong>
      (~${r.modulePx.toFixed(1)}px at ${profile.dpi} DPI) per module.
      Error correction level ${profile.qrEcc} tolerates roughly <strong>${r.eccTolerancePct}%</strong> scattered module damage per tile
      before that tile fails on its own - beyond that, the ${redundancyPct}% cross-tile redundancy above is the real safety net,
      tolerating a whole tile or page being unreadable as long as enough others come through.${largeDocWarning}
    `;
  }

  encryptCheckbox.addEventListener("change", () => {
    passphraseField.hidden = !encryptCheckbox.checked;
    void updateEstimate();
  });
  textArea.addEventListener("input", () => void updateEstimate());
  pageSizeSelect.addEventListener("change", () => void updateEstimate());
  profileOptionsEl.addEventListener("change", () => void updateEstimate());
  void updateEstimate();

  generateBtn.addEventListener("click", async () => {
    statusEl.innerHTML = "";
    galleryEl.innerHTML = "";

    if (encryptCheckbox.checked && !passphraseInput.value) {
      statusEl.innerHTML = `<div class="status-box error">Enter a passphrase, or uncheck "Encrypt with a passphrase".</div>`;
      return;
    }

    const parsed = tryGetContent();
    if ("error" in parsed) {
      statusEl.innerHTML = `<div class="status-box error">${
        parsed.error ? escapeHtml(parsed.error) : "Enter some content, or choose a file, before generating."
      }</div>`;
      return;
    }

    generateBtn.disabled = true;
    generateBtn.textContent = "Generating\u2026";
    try {
      const profile = selectedProfile();
      const page = selectedPage();

      const result = await encodeDocument(parsed.content, {
        title: titleInput.value,
        passphrase: encryptCheckbox.checked ? passphraseInput.value : null,
        profile,
        page,
      });

      const widthPx = mmToPx(page.widthMm, profile.dpi);
      const heightPx = mmToPx(page.heightMm, profile.dpi);
      const pagePngs: Uint8Array[] = [];

      for (const encodedPage of result.pages) {
        const canvas = document.createElement("canvas");
        canvas.width = widthPx;
        canvas.height = heightPx;
        const ctx = canvas.getContext("2d")!;
        renderPage(ctx as unknown as Canvas2DLike, encodedPage.tiles, profile, page, encodedPage.meta);

        const blob: Blob = await new Promise((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("canvas.toBlob failed"))), "image/png"),
        );
        const pngBytes = new Uint8Array(await blob.arrayBuffer());
        pagePngs.push(pngBytes);

        const card = document.createElement("div");
        card.className = "page-card";
        const img = document.createElement("img");
        img.src = URL.createObjectURL(blob);
        img.alt = `Page ${encodedPage.meta.pageIndex + 1} of ${encodedPage.meta.pageCount}`;
        const footerRow = document.createElement("div");
        footerRow.className = "page-card-footer";
        const label = document.createElement("span");
        label.textContent = `Page ${encodedPage.meta.pageIndex + 1} of ${encodedPage.meta.pageCount}`;
        const downloadLink = document.createElement("a");
        downloadLink.href = img.src;
        downloadLink.download = `paper-backup-${result.docIdHex}-page-${encodedPage.meta.pageIndex + 1}.png`;
        downloadLink.textContent = "Download PNG";
        footerRow.append(label, downloadLink);
        card.append(img, footerRow);
        galleryEl.appendChild(card);
      }

      const pdfBytes = await buildPdf(pagePngs, page);
      const pdfBlob = new Blob([pdfBytes as unknown as BlobPart], { type: "application/pdf" });
      const pdfUrl = URL.createObjectURL(pdfBlob);

      statusEl.innerHTML = `<div class="status-box ok">Generated ${result.pages.length} page${result.pages.length === 1 ? "" : "s"}. When printing, choose "Actual size" (not "Fit to page") so the tile spacing matches this format's expectations.</div>`;
      const pdfRow = document.createElement("div");
      pdfRow.className = "button-row";
      pdfRow.style.marginTop = "0.75rem";
      const pdfLink = document.createElement("a");
      pdfLink.href = pdfUrl;
      pdfLink.download = `paper-backup-${result.docIdHex}.pdf`;
      pdfLink.className = "primary";
      pdfLink.setAttribute(
        "style",
        "display:inline-block;padding:0.65rem 1.2rem;border-radius:5px;background:var(--signal);color:#fff;text-decoration:none;font-weight:600;",
      );
      pdfLink.textContent = `Download all ${result.pages.length} pages as PDF`;
      pdfRow.appendChild(pdfLink);
      statusEl.appendChild(pdfRow);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      statusEl.innerHTML = `<div class="status-box error">Couldn't generate pages: ${escapeHtml(message)}</div>`;
    } finally {
      generateBtn.disabled = false;
      generateBtn.textContent = "Generate pages";
    }
  });

  calibrationBtn.addEventListener("click", async () => {
    statusEl.innerHTML = "";
    galleryEl.innerHTML = "";
    calibrationBtn.disabled = true;
    calibrationBtn.textContent = "Generating test sheet\u2026";
    try {
      const page = selectedPage();
      const canvas = document.createElement("canvas");
      canvas.width = mmToPx(page.widthMm, CALIBRATION_DPI);
      canvas.height = mmToPx(page.heightMm, CALIBRATION_DPI);
      const ctx = canvas.getContext("2d")!;
      renderCalibrationPage(ctx as unknown as Canvas2DLike, page);

      const blob: Blob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("canvas.toBlob failed"))), "image/png"),
      );
      const pngBytes = new Uint8Array(await blob.arrayBuffer());
      const pngUrl = URL.createObjectURL(blob);

      const pdfBytes = await buildPdf([pngBytes], page);
      const pdfBlob = new Blob([pdfBytes as unknown as BlobPart], { type: "application/pdf" });
      const pdfUrl = URL.createObjectURL(pdfBlob);

      statusEl.innerHTML = `<div class="status-box ok">Density test sheet ready (${page.label}, 600 DPI). Print at <strong>Actual Size</strong>, photograph or scan the printout, and upload it in the <strong>Decode</strong> tab to measure your printer &amp; camera's exact limit.</div>`;
      const pdfRow = document.createElement("div");
      pdfRow.className = "button-row";
      pdfRow.style.marginTop = "0.75rem";
      const pdfLink = document.createElement("a");
      pdfLink.href = pdfUrl;
      pdfLink.download = `paper-backup-density-test-${page.id}.pdf`;
      pdfLink.setAttribute(
        "style",
        "display:inline-block;padding:0.65rem 1.2rem;border-radius:5px;background:var(--signal);color:#fff;text-decoration:none;font-weight:600;",
      );
      pdfLink.textContent = "Download test sheet PDF";
      pdfRow.appendChild(pdfLink);
      statusEl.appendChild(pdfRow);

      const card = document.createElement("div");
      card.className = "page-card";
      const img = document.createElement("img");
      img.src = pngUrl;
      img.alt = "Density calibration test sheet";
      const footerRow = document.createElement("div");
      footerRow.className = "page-card-footer";
      const label = document.createElement("span");
      label.textContent = "Density test sheet (6 rows × 3 columns)";
      const downloadLink = document.createElement("a");
      downloadLink.href = pngUrl;
      downloadLink.download = `paper-backup-density-test-${page.id}.png`;
      downloadLink.textContent = "Download PNG";
      footerRow.append(label, downloadLink);
      card.append(img, footerRow);
      galleryEl.appendChild(card);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      statusEl.innerHTML = `<div class="status-box error">Couldn't generate test sheet: ${escapeHtml(message)}</div>`;
    } finally {
      calibrationBtn.disabled = false;
      calibrationBtn.textContent = "Generate density test sheet";
    }
  });
}

function escapeHtml(s: string): string {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}
