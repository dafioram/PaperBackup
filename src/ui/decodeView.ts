import { DecodeSession, finishDecode, HashMismatchError, type DiagnosticsReport, type TileVisual } from "../core/decode";
import { analyzeCalibrationImage, type CalibrationReport } from "../core/calibration";
import { WrongPassphraseError } from "../core/crypto";
import { unitSquareToQuad } from "../core/homography";
import { ContentType, InvalidEnvelopeError } from "../core/envelope";
import { bytesToHex, bytesToBase64 } from "../core/binaryEncodings";

export function renderDecodeView(container: HTMLElement): void {
  container.innerHTML = `
    <div class="panel">
      <div class="field">
        <label for="dec-files">Photo, scan, or PDF</label>
        <input type="file" id="dec-files" accept="image/*,application/pdf" multiple />
        <span class="hint">Select document pages, retry photos, or a photo/scan of the density test sheet.</span>
      </div>

      <div class="button-row">
        <button class="secondary" id="dec-camera-toggle">Use camera instead</button>
      </div>

      <div id="dec-camera-wrap" hidden>
        <div class="camera-panel">
          <video id="dec-video" autoplay playsinline muted></video>
          <div class="camera-overlay" id="dec-camera-overlay">Point the camera at a page&hellip;</div>
        </div>
        <div class="button-row" style="margin-top:0.6rem;">
          <button class="secondary" id="dec-camera-stop">Stop camera</button>
        </div>
      </div>

      <div class="field">
        <label for="dec-passphrase">Passphrase (only if this document was encrypted)</label>
        <input type="password" id="dec-passphrase" autocomplete="current-password" />
      </div>

      <div class="button-row">
        <button class="primary" id="dec-decode">Decode</button>
        <button class="secondary" id="dec-reset">Start over</button>
      </div>

      <div id="dec-progress"></div>
      <div id="dec-status"></div>
      <div id="dec-diagnostics"></div>
      <div id="dec-result"></div>
    </div>
  `;

  const filesInput = container.querySelector<HTMLInputElement>("#dec-files")!;
  const cameraToggleBtn = container.querySelector<HTMLButtonElement>("#dec-camera-toggle")!;
  const cameraWrap = container.querySelector<HTMLDivElement>("#dec-camera-wrap")!;
  const video = container.querySelector<HTMLVideoElement>("#dec-video")!;
  const cameraOverlay = container.querySelector<HTMLDivElement>("#dec-camera-overlay")!;
  const cameraStopBtn = container.querySelector<HTMLButtonElement>("#dec-camera-stop")!;
  const passphraseInput = container.querySelector<HTMLInputElement>("#dec-passphrase")!;
  const decodeBtn = container.querySelector<HTMLButtonElement>("#dec-decode")!;
  const resetBtn = container.querySelector<HTMLButtonElement>("#dec-reset")!;
  const progressEl = container.querySelector<HTMLDivElement>("#dec-progress")!;
  const statusEl = container.querySelector<HTMLDivElement>("#dec-status")!;
  const diagnosticsEl = container.querySelector<HTMLDivElement>("#dec-diagnostics")!;
  const resultEl = container.querySelector<HTMLDivElement>("#dec-result")!;

  let session = new DecodeSession();
  let lastCalibration: CalibrationReport | null = null;
  let cameraStream: MediaStream | null = null;
  let cameraLoopHandle: ReturnType<typeof setInterval> | null = null;
  const scratchCanvas = document.createElement("canvas");

  function resetAll(): void {
    session = new DecodeSession();
    lastCalibration = null;
    filesInput.value = "";
    passphraseInput.value = "";
    progressEl.innerHTML = "";
    statusEl.innerHTML = "";
    diagnosticsEl.innerHTML = "";
    resultEl.innerHTML = "";
    stopCamera();
  }
  resetBtn.addEventListener("click", resetAll);

  function renderProgress(): void {
    const p = session.progress();
    if (p.status === "empty") {
      progressEl.innerHTML = "";
      return;
    }
    const pct = p.blocksTotal > 0 ? Math.round((p.blocksComplete / p.blocksTotal) * 100) : 0;
    const ready = p.blocksComplete === p.blocksTotal;
    const diag = session.getDiagnostics();
    const errorNote =
      diag && diag.tilesWithBitErrors > 0
        ? ` &middot; ${diag.tilesWithBitErrors} tile${diag.tilesWithBitErrors === 1 ? "" : "s"} needed error correction so far`
        : "";
    progressEl.innerHTML = `
      <div class="status-box ${ready ? "ok" : ""}">
        ${p.tilesCollected} tile${p.tilesCollected === 1 ? "" : "s"} read &middot; ${p.blocksComplete} of ${p.blocksTotal} block${p.blocksTotal === 1 ? "" : "s"} complete${errorNote}
        <div class="progress-bar"><div style="width:${pct}%"></div></div>
      </div>
    `;
    if (ready) {
      cameraOverlay.textContent = "Enough tiles captured - decoding\u2026";
    } else {
      cameraOverlay.textContent = `${p.tilesCollected} tiles read, ${p.blocksTotal - p.blocksComplete} block(s) still needed`;
    }
  }

  function feedPixels(data: Uint8ClampedArray, width: number, height: number, allowCalibration: boolean): number {
    const added = session.addImage(data, width, height);
    if (allowCalibration && session.progress().status === "empty") {
      const cal = analyzeCalibrationImage(data, width, height);
      if (cal && (!lastCalibration || cal.totalDecoded > lastCalibration.totalDecoded)) {
        lastCalibration = cal;
      }
    }
    return added;
  }

  async function feedImageElement(
    source: CanvasImageSource,
    width: number,
    height: number,
    allowCalibration = false,
  ): Promise<number> {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
    const ctx = scratchCanvas.getContext("2d")!;
    ctx.drawImage(source, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return feedPixels(imageData.data, width, height, allowCalibration);
  }

  async function handleFiles(files: FileList): Promise<void> {
    lastCalibration = null;
    for (const file of Array.from(files)) {
      if (file.type === "application/pdf") {
        const { rasterizePdf } = await import("../core/pdfImport");
        const buf = await file.arrayBuffer();
        const pages = await rasterizePdf(buf);
        for (const p of pages) {
          feedPixels(p.data, p.width, p.height, true);
        }
      } else {
        const bitmap = await createImageBitmap(file);
        await feedImageElement(bitmap, bitmap.width, bitmap.height, true);
        bitmap.close();
      }
    }

    if (session.progress().status === "empty" && lastCalibration) {
      progressEl.innerHTML = "";
      statusEl.innerHTML = "";
      resultEl.innerHTML = "";
      renderCalibrationPanel(diagnosticsEl, lastCalibration);
    } else {
      diagnosticsEl.innerHTML = "";
      renderProgress();
    }
  }

  async function stopCamera(): Promise<void> {
    if (cameraLoopHandle) {
      clearInterval(cameraLoopHandle);
      cameraLoopHandle = null;
    }
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
    cameraWrap.hidden = true;
    cameraToggleBtn.textContent = "Use camera instead";
  }

  async function startCamera(): Promise<void> {
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    } catch {
      statusEl.innerHTML = `<div class="status-box error">Couldn't access the camera. You can still upload a photo or PDF above.</div>`;
      return;
    }
    video.srcObject = cameraStream;
    cameraWrap.hidden = false;
    cameraToggleBtn.textContent = "Hide camera";

    cameraLoopHandle = setInterval(async () => {
      if (!video.videoWidth || !video.videoHeight) return;
      if (session.isReadyToReconstruct()) return;
      await feedImageElement(video, video.videoWidth, video.videoHeight, false);
      renderProgress();
      if (session.isReadyToReconstruct()) {
        await stopCamera();
        void runDecode();
      }
    }, 600);
  }

  cameraToggleBtn.addEventListener("click", () => {
    if (cameraStream) {
      void stopCamera();
    } else {
      void startCamera();
    }
  });
  cameraStopBtn.addEventListener("click", () => void stopCamera());

  filesInput.addEventListener("change", () => {
    if (filesInput.files && filesInput.files.length > 0) {
      statusEl.innerHTML = `<div class="status-box">Reading ${filesInput.files.length} file(s)\u2026</div>`;
      handleFiles(filesInput.files)
        .then(() => {
          if (!lastCalibration) statusEl.innerHTML = "";
        })
        .catch((err) => {
          statusEl.innerHTML = `<div class="status-box error">Couldn't read one of those files: ${escapeHtml(String(err))}</div>`;
        });
    }
  });

  async function runDecode(): Promise<void> {
    resultEl.innerHTML = "";
    diagnosticsEl.innerHTML = "";

    if (session.progress().status === "empty" && lastCalibration) {
      renderCalibrationPanel(diagnosticsEl, lastCalibration);
      return;
    }

    if (!session.isReadyToReconstruct()) {
      const p = session.progress();
      if (p.status === "empty") {
        statusEl.innerHTML = `<div class="status-box error">No tiles found yet. Upload a photo, scan, or PDF, or use the camera.</div>`;
      } else {
        statusEl.innerHTML = `<div class="status-box error">Not enough tiles yet: ${p.blocksComplete} of ${p.blocksTotal} blocks complete. Add another photo covering the missing area.</div>`;
      }
      return;
    }

    decodeBtn.disabled = true;
    try {
      const result = await finishDecode(session, passphraseInput.value || null);
      const compNote = result.compressed ? " (decompressed)" : "";
      statusEl.innerHTML = `<div class="status-box ok">Decoded successfully${compNote} - checksum verified.</div>`;

      const diag = session.getDiagnostics();
      if (diag) {
        renderDiagnosticsPanel(diagnosticsEl, diag, session.getWorstTiles(6));
      }

      if (result.contentType === ContentType.TEXT) {
        const text = new TextDecoder().decode(result.content);
        resultEl.innerHTML = `
          <div class="field">
            <label>Recovered text</label>
            <div class="result-text" id="dec-result-text"></div>
          </div>
          <div class="button-row" style="margin-top:0.5rem;">
            <button class="secondary" id="dec-copy">Copy to clipboard</button>
          </div>
        `;
        container.querySelector<HTMLDivElement>("#dec-result-text")!.textContent = text;
        container.querySelector<HTMLButtonElement>("#dec-copy")!.addEventListener("click", () => {
          void navigator.clipboard.writeText(text);
        });
      } else {
        const hex = bytesToHex(result.content);
        const base64 = bytesToBase64(result.content);
        const filename = result.filename ?? "recovered-data.bin";
        const blob = new Blob([result.content as unknown as BlobPart]);
        const url = URL.createObjectURL(blob);

        resultEl.innerHTML = `
          <div class="field">
            <label>Recovered binary data${result.filename ? ` &mdash; ${escapeHtml(result.filename)}` : ""} (${result.content.length.toLocaleString()} bytes)</label>
            <div class="result-text" id="dec-result-hex"></div>
          </div>
          <div class="button-row" style="margin-top:0.5rem;">
            <a id="dec-download" class="secondary" style="display:inline-block;padding:0.65rem 1.2rem;border-radius:5px;border:1px solid var(--rule-strong);text-decoration:none;color:var(--ink);font-weight:600;"></a>
            <button class="secondary" id="dec-copy-hex">Copy as hex</button>
            <button class="secondary" id="dec-copy-b64">Copy as base64</button>
          </div>
        `;
        container.querySelector<HTMLDivElement>("#dec-result-hex")!.textContent = hex;
        const downloadLink = container.querySelector<HTMLAnchorElement>("#dec-download")!;
        downloadLink.href = url;
        downloadLink.download = filename;
        downloadLink.textContent = `Download as "${filename}"`;
        container.querySelector<HTMLButtonElement>("#dec-copy-hex")!.addEventListener("click", () => {
          void navigator.clipboard.writeText(hex);
        });
        container.querySelector<HTMLButtonElement>("#dec-copy-b64")!.addEventListener("click", () => {
          void navigator.clipboard.writeText(base64);
        });
      }
    } catch (err) {
      if (err instanceof WrongPassphraseError) {
        statusEl.innerHTML = `<div class="status-box error">Wrong passphrase (or the data is corrupted beyond recovery). Double-check it and try again.</div>`;
      } else if (err instanceof HashMismatchError) {
        statusEl.innerHTML = `<div class="status-box error">${escapeHtml(err.message)}</div>`;
      } else if (err instanceof InvalidEnvelopeError) {
        statusEl.innerHTML = `<div class="status-box error">${escapeHtml(err.message)}</div>`;
      } else {
        const message = err instanceof Error ? err.message : String(err);
        statusEl.innerHTML = `<div class="status-box error">Couldn't decode: ${escapeHtml(message)}</div>`;
      }
    } finally {
      decodeBtn.disabled = false;
    }
  }

  decodeBtn.addEventListener("click", () => void runDecode());
}

function renderCalibrationPanel(container: HTMLElement, report: CalibrationReport): void {
  const statusClass = report.recommendedProfile ? "ok" : "error";
  const rowsHtml = report.rows
    .map((row) => {
      const cells = row.tiles
        .map((t) => {
          if (!t.verified) return `<span style="color:var(--alert)">FAIL</span>`;
          const pct = t.errorRate !== null ? `${(t.errorRate * 100).toFixed(2)}%` : "OK";
          return `<span style="color:var(--signal)">${pct}</span>`;
        })
        .join(" / ");
      const badgeColor =
        row.status === "pass" ? "var(--signal)" : row.status === "marginal" ? "#8a5a00" : "var(--alert)";
      return `
        <tr style="border-top:1px solid var(--rule);">
          <td style="padding:0.4rem 0.5rem;font-weight:600;">Row ${row.spec.rowIndex + 1} (${escapeHtml(row.spec.label)})</td>
          <td style="padding:0.4rem 0.5rem;font-family:var(--font-mono);font-size:0.82rem;">V${row.spec.qrVersion}/${row.spec.qrEcc} &middot; ${row.moduleSizeMm.toFixed(2)}mm</td>
          <td style="padding:0.4rem 0.5rem;font-family:var(--font-mono);font-size:0.82rem;">${cells}</td>
          <td style="padding:0.4rem 0.5rem;font-weight:600;color:${badgeColor};text-transform:uppercase;font-size:0.78rem;">${row.status}</td>
        </tr>
      `;
    })
    .join("");

  container.innerHTML = `
    <div class="status-box ${statusClass}">
      <strong>Density Test Sheet Detected</strong> (${report.totalDecoded}/${report.totalTiles} tiles verified${report.rectified ? ", perspective rectified via corner markers" : ""})
      <div style="margin-top:0.35rem;">${escapeHtml(report.summary)}</div>
    </div>
    <table style="width:100%;border-collapse:collapse;margin-top:0.75rem;font-size:0.86rem;">
      <thead>
        <tr style="text-align:left;color:var(--ink-soft);font-size:0.78rem;">
          <th style="padding:0.35rem 0.5rem;">Row</th>
          <th style="padding:0.35rem 0.5rem;">Density</th>
          <th style="padding:0.35rem 0.5rem;">L / C / R bit error rate</th>
          <th style="padding:0.35rem 0.5rem;">Result</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
}

function renderTileVisualCanvas(visual: TileVisual & { errorRate: number }): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = visual.crop.width;
  canvas.height = visual.crop.height;
  const ctx = canvas.getContext("2d")!;
  const imageData = new ImageData(new Uint8ClampedArray(visual.crop.data), visual.crop.width, visual.crop.height);
  ctx.putImageData(imageData, 0, 0);

  const homography = unitSquareToQuad(visual.quad);
  ctx.fillStyle = "rgba(220, 38, 38, 0.7)";
  for (const pos of visual.mismatchPositions) {
    const u0 = pos.col / visual.moduleCount;
    const u1 = (pos.col + 1) / visual.moduleCount;
    const v0 = pos.row / visual.moduleCount;
    const v1 = (pos.row + 1) / visual.moduleCount;
    const p00 = homography.map(u0, v0);
    const p10 = homography.map(u1, v0);
    const p11 = homography.map(u1, v1);
    const p01 = homography.map(u0, v1);
    ctx.beginPath();
    ctx.moveTo(p00.x, p00.y);
    ctx.lineTo(p10.x, p10.y);
    ctx.lineTo(p11.x, p11.y);
    ctx.lineTo(p01.x, p01.y);
    ctx.closePath();
    ctx.fill();
  }
  return canvas;
}

function blockStatusLabel(status: string): string {
  switch (status) {
    case "perfect":
      return "read cleanly, no recovery needed";
    case "recovered":
      return "recovered using redundancy";
    case "at-limit":
      return "recovered right at the limit - zero shards to spare";
    case "incomplete":
      return "not enough tiles yet";
    default:
      return status;
  }
}

function renderDiagnosticsPanel(
  container: HTMLElement,
  diag: DiagnosticsReport,
  worstTiles: (TileVisual & { errorRate: number })[],
): void {
  const headline = diag.perfectScan
    ? `Perfect scan: every tile read directly, 0 errors, no redundancy needed.`
    : `Recovered using redundancy: ${diag.worstBlockMarginUsedPct.toFixed(0)}% of the tightest block's error-tolerance budget was used.`;
  const headlineClass = diag.perfectScan ? "ok" : diag.blocks.some((b) => b.status === "at-limit") ? "error" : "ok";

  const blockRows =
    diag.blocks.length > 1
      ? diag.blocks
          .map(
            (b) =>
              `<div class="hint">Block ${b.blockIndex + 1}: ${b.received}/${b.n} tiles read (needed ${b.k}) - ${blockStatusLabel(b.status)}${
                b.m > 0 ? ` (${((b.dataShardsMissing / b.m) * 100).toFixed(0)}% of ${b.m} redundancy shards used)` : ""
              }</div>`,
          )
          .join("")
      : "";

  const bitErrorLine =
    diag.tilesWithBitErrorStats > 0
      ? `<div class="hint">Bit-level check: ${diag.tilesWithBitErrors} of ${diag.tilesWithBitErrorStats} tiles had camera/print noise QR's own error correction fixed (average ${(diag.averageBitErrorRate * 100).toFixed(3)}% of modules, worst tile ${(diag.worstTileBitErrorRate * 100).toFixed(2)}%).</div>`
      : "";

  container.innerHTML = `
    <div class="status-box ${headlineClass}" style="margin-top:0.75rem;">
      ${headline}
      ${blockRows}
      ${bitErrorLine}
    </div>
  `;

  if (worstTiles.length > 0) {
    const gallery = document.createElement("div");
    gallery.className = "pages-gallery";
    gallery.style.marginTop = "0.75rem";
    const heading = document.createElement("div");
    heading.className = "hint";
    heading.textContent = "Tiles with the most corrected errors (red = module disagreed with its known-correct value):";
    gallery.appendChild(heading);

    const row = document.createElement("div");
    row.style.display = "flex";
    row.style.flexWrap = "wrap";
    row.style.gap = "0.6rem";
    row.style.marginTop = "0.4rem";
    for (const tile of worstTiles) {
      const card = document.createElement("div");
      card.className = "page-card";
      card.style.width = "140px";
      const canvas = renderTileVisualCanvas(tile);
      canvas.style.width = "140px";
      canvas.style.height = "140px";
      canvas.style.imageRendering = "pixelated";
      const caption = document.createElement("div");
      caption.className = "page-card-footer";
      caption.style.fontSize = "0.72rem";
      caption.textContent = `${tile.mismatchPositions.length} modules (${(tile.errorRate * 100).toFixed(2)}%)`;
      card.append(canvas, caption);
      row.appendChild(card);
    }
    gallery.appendChild(row);
    container.appendChild(gallery);
  }
}

function escapeHtml(s: string): string {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}
