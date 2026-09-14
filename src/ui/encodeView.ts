import { DENSITY_PROFILES, PAGE_SIZES, estimateEncodePlan } from "../core/density";
import { encodeDocument } from "../core/encode";
import { renderPage, mmToPx, type Canvas2DLike } from "../core/render";
import { buildPdf } from "../core/pdfExport";
import { ENCRYPTION_OVERHEAD_BYTES } from "../core/crypto";
import type { DensityProfile, PageSizeMm } from "../core/types";

export function renderEncodeView(container: HTMLElement): void {
  container.innerHTML = `
    <div class="panel">
      <div class="field">
        <label for="enc-title">Document title</label>
        <input type="text" id="enc-title" placeholder="Untitled document" maxlength="80" />
        <span class="hint">Printed on every page so a loose sheet can be identified later.</span>
      </div>

      <div class="field">
        <label for="enc-text">Text to back up</label>
        <textarea id="enc-text" placeholder="Paste or type the text you want on paper&hellip;"></textarea>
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

      <div class="button-row">
        <button class="primary" id="enc-generate">Generate pages</button>
      </div>

      <div id="enc-status"></div>
      <div class="pages-gallery" id="enc-gallery"></div>
    </div>
  `;

  const titleInput = container.querySelector<HTMLInputElement>("#enc-title")!;
  const textArea = container.querySelector<HTMLTextAreaElement>("#enc-text")!;
  const encryptCheckbox = container.querySelector<HTMLInputElement>("#enc-encrypt")!;
  const passphraseField = container.querySelector<HTMLDivElement>("#enc-passphrase-field")!;
  const passphraseInput = container.querySelector<HTMLInputElement>("#enc-passphrase")!;
  const profileOptionsEl = container.querySelector<HTMLDivElement>("#enc-profile-options")!;
  const pageSizeSelect = container.querySelector<HTMLSelectElement>("#enc-pagesize")!;
  const estimateEl = container.querySelector<HTMLDivElement>("#enc-estimate")!;
  const generateBtn = container.querySelector<HTMLButtonElement>("#enc-generate")!;
  const statusEl = container.querySelector<HTMLDivElement>("#enc-status")!;
  const galleryEl = container.querySelector<HTMLDivElement>("#enc-gallery")!;

  // -- build profile radio options --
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

  function updateEstimate(): void {
    const plaintextBytes = new TextEncoder().encode(textArea.value).length;
    const overhead = encryptCheckbox.checked ? ENCRYPTION_OVERHEAD_BYTES : 0;
    const totalPayloadLength = plaintextBytes + overhead;
    const plan = estimateEncodePlan(totalPayloadLength, selectedProfile(), selectedPage());

    const redundancyPct = plan.totalDataShards > 0 ? Math.round((plan.totalParityShards / plan.totalDataShards) * 100) : 0;

    estimateEl.innerHTML = `
      <div class="stat"><span class="value">${plaintextBytes.toLocaleString()} B</span><span class="label">input text</span></div>
      <div class="stat"><span class="value">${plan.pageCount}</span><span class="label">page${plan.pageCount === 1 ? "" : "s"}</span></div>
      <div class="stat"><span class="value">${plan.totalShards}</span><span class="label">QR tiles (${plan.totalDataShards} data + ${plan.totalParityShards} parity)</span></div>
      <div class="stat"><span class="value">${redundancyPct}%</span><span class="label">redundancy</span></div>
    `;
    generateBtn.disabled = plaintextBytes === 0;
  }

  encryptCheckbox.addEventListener("change", () => {
    passphraseField.hidden = !encryptCheckbox.checked;
    updateEstimate();
  });
  textArea.addEventListener("input", updateEstimate);
  pageSizeSelect.addEventListener("change", updateEstimate);
  profileOptionsEl.addEventListener("change", updateEstimate);
  updateEstimate();

  generateBtn.addEventListener("click", async () => {
    statusEl.innerHTML = "";
    galleryEl.innerHTML = "";

    if (encryptCheckbox.checked && !passphraseInput.value) {
      statusEl.innerHTML = `<div class="status-box error">Enter a passphrase, or uncheck "Encrypt with a passphrase".</div>`;
      return;
    }

    generateBtn.disabled = true;
    generateBtn.textContent = "Generating\u2026";
    try {
      const profile = selectedProfile();
      const page = selectedPage();

      const result = await encodeDocument(textArea.value, {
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
      pdfLink.setAttribute("style", "display:inline-block;padding:0.65rem 1.2rem;border-radius:5px;background:var(--signal);color:#fff;text-decoration:none;font-weight:600;");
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
}

function escapeHtml(s: string): string {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}
